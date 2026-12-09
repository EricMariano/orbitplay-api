import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefreshTokenRow } from '../../infra/database/schema/refresh-tokens';
import type { UserRow } from '../../infra/database/schema/users';
import { drainAuditDrafts } from '../../shared/audit/audit-context';
import { AuthRepository, EmailAlreadyTakenError } from './auth.repository';
import { AuthService, REFRESH_REUSE_GRACE_MS } from './auth.service';
import { IdentifierRateLimiter } from './identifier-rate-limiter';
import type { InviteService } from './invite.service';
import type { PasswordResetService } from './password-reset.service';
import type { PasswordService } from './password.service';
import type { TokenService } from './token.service';

/** Collaborators extracted in B-15; the remaining AuthService specs don't exercise them. */
const stubbedExtracted = () => ({
  passwordReset: {} as unknown as PasswordResetService,
  invite: {} as unknown as InviteService,
});

const USER_ID = '01920000-0000-7000-8000-0000000000c3';
const ORG_ID = '01920000-0000-7000-8000-0000000000a9';

function makeUser(overrides: Partial<UserRow> = {}): UserRow {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: USER_ID,
    email: 'studio@orbitplay.dev',
    passwordHash: 'argon2-hash',
    displayName: 'Studio',
    birthdate: null,
    isActive: true,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

function makeRes(): Response {
  return { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;
}

const OTHER_ORG_ID = '01920000-0000-7000-8000-0000000000b7';

/** Small numbers so the doubling and the cap show up in a few attempts. */
const LOGIN_BACKOFF = { threshold: 3, baseSeconds: 2, maxSeconds: 10, windowSeconds: 3600 };

describe('AuthService login', () => {
  let repo: {
    findUserByEmail: ReturnType<typeof vi.fn>;
    findActiveMemberships: ReturnType<typeof vi.fn>;
    insertRefreshToken: ReturnType<typeof vi.fn>;
  };
  let password: {
    verify: ReturnType<typeof vi.fn>;
    verifyDummy: ReturnType<typeof vi.fn>;
  };
  let token: {
    signAccessToken: ReturnType<typeof vi.fn>;
    createRefreshToken: ReturnType<typeof vi.fn>;
  };
  let config: { get: ReturnType<typeof vi.fn> };
  let redis: {
    incr: ReturnType<typeof vi.fn>;
    ttl: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
    pttl: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
  };
  let service: AuthService;
  let req: Request;
  let res: Response;

  beforeEach(() => {
    repo = {
      findUserByEmail: vi.fn().mockResolvedValue(makeUser()),
      findActiveMemberships: vi.fn(),
      insertRefreshToken: vi.fn().mockResolvedValue(undefined),
    };
    password = {
      verify: vi.fn().mockResolvedValue(true),
      verifyDummy: vi.fn().mockResolvedValue(undefined),
    };
    token = {
      signAccessToken: vi.fn().mockResolvedValue('access-token'),
      createRefreshToken: vi.fn().mockResolvedValue({
        token: 'refresh-raw',
        tokenId: 'token-id',
        familyId: 'family-id',
        tokenHash: 'hash:refresh-raw',
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      }),
    };
    config = {
      get: vi.fn((key: string) => {
        if (key === 'authThrottle.limit') return 5;
        if (key === 'authThrottle.ttl') return 60;
        if (key === 'loginBackoff') return LOGIN_BACKOFF;
        if (key === 'jwt.refreshTtlMs') return 7 * 24 * 60 * 60 * 1000;
        if (key === 'isProduction') return false;
        return undefined;
      }),
    };
    redis = {
      incr: vi.fn().mockResolvedValue(1),
      ttl: vi.fn().mockResolvedValue(60),
      expire: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockResolvedValue(1),
      pttl: vi.fn().mockResolvedValue(-2),
      set: vi.fn().mockResolvedValue('OK'),
    };
    service = new AuthService(
      repo as unknown as AuthRepository,
      password as unknown as PasswordService,
      token as unknown as TokenService,
      config as unknown as ConfigService,
      redis as unknown as Redis,
      new IdentifierRateLimiter(redis as unknown as Redis, config as unknown as ConfigService),
      stubbedExtracted().passwordReset,
      stubbedExtracted().invite,
    );
    req = { headers: {} } as Request;
    res = makeRes();
  });

  it('401s with no active membership at all', async () => {
    repo.findActiveMemberships.mockResolvedValue([]);

    await expect(
      service.login({ email: 'studio@orbitplay.dev', password: 'x' }, req, res),
    ).rejects.toMatchObject({ status: 401 });
    expect(repo.insertRefreshToken).not.toHaveBeenCalled();
  });

  it('logs straight in when there is exactly one active membership', async () => {
    repo.findActiveMemberships.mockResolvedValue([
      { organizationId: ORG_ID, organizationName: 'Studio A', roleKey: 'owner' },
    ]);

    const result = await service.login({ email: 'studio@orbitplay.dev', password: 'x' }, req, res);

    expect('accessToken' in result && result.accessToken).toBe('access-token');
    expect('user' in result && result.user.organizationId).toBe(ORG_ID);
    expect(repo.insertRefreshToken).toHaveBeenCalledTimes(1);
    // I-02: no PII in the (only base64-encoded) access token.
    expect(token.signAccessToken).toHaveBeenCalledWith({
      sub: expect.any(String),
      org: ORG_ID,
      role: 'owner',
    });
  });

  it('asks the client to pick an org when more than one membership is active and none was specified', async () => {
    repo.findActiveMemberships.mockResolvedValue([
      { organizationId: ORG_ID, organizationName: 'Studio A', roleKey: 'owner' },
      { organizationId: OTHER_ORG_ID, organizationName: 'Studio B', roleKey: 'admin' },
    ]);

    const result = await service.login({ email: 'studio@orbitplay.dev', password: 'x' }, req, res);

    expect(result).toEqual({
      requiresOrganizationSelection: true,
      organizations: [
        { organizationId: ORG_ID, organizationName: 'Studio A', role: 'owner' },
        { organizationId: OTHER_ORG_ID, organizationName: 'Studio B', role: 'admin' },
      ],
    });
    expect(repo.insertRefreshToken).not.toHaveBeenCalled();
    expect(token.signAccessToken).not.toHaveBeenCalled();
  });

  it('logs into the specified org when organizationId matches one of the active memberships', async () => {
    repo.findActiveMemberships.mockResolvedValue([
      { organizationId: ORG_ID, organizationName: 'Studio A', roleKey: 'owner' },
      { organizationId: OTHER_ORG_ID, organizationName: 'Studio B', roleKey: 'admin' },
    ]);

    const result = await service.login(
      { email: 'studio@orbitplay.dev', password: 'x', organizationId: OTHER_ORG_ID },
      req,
      res,
    );

    expect('user' in result && result.user.organizationId).toBe(OTHER_ORG_ID);
    expect('user' in result && result.user.role).toBe('admin');
  });

  it('401s (generic) when organizationId does not match any active membership', async () => {
    repo.findActiveMemberships.mockResolvedValue([
      { organizationId: ORG_ID, organizationName: 'Studio A', roleKey: 'owner' },
    ]);

    await expect(
      service.login(
        { email: 'studio@orbitplay.dev', password: 'x', organizationId: OTHER_ORG_ID },
        req,
        res,
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(repo.insertRefreshToken).not.toHaveBeenCalled();
  });
});

/** The few Redis commands the login backoff uses, with real TTLs on the (faked) clock. */
class FakeRedis {
  private readonly store = new Map<string, { value: string; expiresAt: number | null }>();

  incr = vi.fn(async (key: string) => {
    const entry = this.live(key);
    const next = Number(entry?.value ?? 0) + 1;
    this.store.set(key, { value: String(next), expiresAt: entry?.expiresAt ?? null });
    return next;
  });

  expire = vi.fn(async (key: string, seconds: number) => {
    const entry = this.live(key);
    if (!entry) return 0;
    entry.expiresAt = Date.now() + seconds * 1000;
    return 1;
  });

  set = vi.fn(async (key: string, value: string, _mode: 'EX', seconds: number) => {
    this.store.set(key, { value, expiresAt: Date.now() + seconds * 1000 });
    return 'OK';
  });

  pttl = vi.fn(async (key: string) => {
    const entry = this.live(key);
    if (!entry) return -2;
    return entry.expiresAt === null ? -1 : entry.expiresAt - Date.now();
  });

  del = vi.fn(async (...keys: string[]) => keys.filter((key) => this.store.delete(key)).length);

  value(key: string): string | null {
    return this.live(key)?.value ?? null;
  }

  private live(key: string) {
    const entry = this.store.get(key);
    if (entry?.expiresAt != null && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }
}

describe('AuthService login backoff per (e-mail, IP) — M-06', () => {
  const VICTIM = 'studio@orbitplay.dev';
  const RIGHT = 'Orbit@Demo123';
  const IP_A = '203.0.113.10';
  const IP_B = '198.51.100.20';

  let redis: FakeRedis;
  let repo: {
    findUserByEmail: ReturnType<typeof vi.fn>;
    findActiveMemberships: ReturnType<typeof vi.fn>;
    insertRefreshToken: ReturnType<typeof vi.fn>;
  };
  let password: { verify: ReturnType<typeof vi.fn>; verifyDummy: ReturnType<typeof vi.fn> };
  let service: AuthService;

  const reqFrom = (ip: string) => ({ headers: {}, ip }) as unknown as Request;
  const login = (email: string, pass: string, ip: string) =>
    service.login({ email, password: pass }, reqFrom(ip), makeRes());
  const failuresOf = (email: string, ip: string) =>
    redis.value(`login-backoff:fail:${email}|${ip}`);
  const waitSecondsOf = async (email: string, ip: string) =>
    Math.round((await redis.pttl(`login-backoff:wait:${email}|${ip}`)) / 1000);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-30T12:00:00.000Z') });
    redis = new FakeRedis();
    repo = {
      findUserByEmail: vi.fn(async (email: string) => (email === VICTIM ? makeUser() : null)),
      findActiveMemberships: vi
        .fn()
        .mockResolvedValue([
          { organizationId: ORG_ID, organizationName: 'Studio A', roleKey: 'studio' },
        ]),
      insertRefreshToken: vi.fn().mockResolvedValue(undefined),
    };
    password = {
      verify: vi.fn(async (_hash: string, plain: string) => plain === RIGHT),
      verifyDummy: vi.fn().mockResolvedValue(undefined),
    };
    const token = {
      signAccessToken: vi.fn().mockResolvedValue('access-token'),
      createRefreshToken: vi.fn().mockResolvedValue({
        token: 'refresh-raw',
        tokenId: 'token-id',
        familyId: 'family-id',
        tokenHash: 'hash:refresh-raw',
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      }),
    };
    const config = {
      get: vi.fn((key: string) => {
        if (key === 'loginBackoff') return LOGIN_BACKOFF;
        if (key === 'jwt.refreshTtlMs') return 7 * 24 * 60 * 60 * 1000;
        if (key === 'isProduction') return false;
        return undefined;
      }),
    };
    service = new AuthService(
      repo as unknown as AuthRepository,
      password as unknown as PasswordService,
      token as unknown as TokenService,
      config as unknown as ConfigService,
      redis as unknown as Redis,
      new IdentifierRateLimiter(redis as unknown as Redis, config as unknown as ConfigService),
      stubbedExtracted().passwordReset,
      stubbedExtracted().invite,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts a failure only after the password check failed, never before', async () => {
    await expect(login(VICTIM, 'wrong', IP_A)).rejects.toMatchObject({ status: 401 });

    expect(failuresOf(VICTIM, IP_A)).toBe('1');
    expect(password.verify.mock.invocationCallOrder[0]).toBeLessThan(
      redis.incr.mock.invocationCallOrder[0],
    );

    // A right password counts nothing — and clears what was there.
    await login(VICTIM, RIGHT, IP_A);
    expect(redis.incr).toHaveBeenCalledTimes(1);
    expect(failuresOf(VICTIM, IP_A)).toBeNull();
  });

  it('grows the wait: none below the threshold, then base, doubling, up to the cap', async () => {
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      await expect(login(VICTIM, 'wrong', IP_A)).rejects.toMatchObject({ status: 401 });
      const wait = await waitSecondsOf(VICTIM, IP_A);
      waits.push(Math.max(wait, 0));
      vi.advanceTimersByTime(Math.max(wait, 0) * 1000 + 1);
    }

    // threshold 3, base 2 s, cap 10 s.
    expect(waits).toEqual([0, 0, 2, 4, 8, 10]);
  });

  it('answers 429 with Retry-After while waiting, without checking or counting the attempt', async () => {
    for (let i = 0; i < LOGIN_BACKOFF.threshold; i++) {
      await expect(login(VICTIM, 'wrong', IP_A)).rejects.toMatchObject({ status: 401 });
    }
    password.verify.mockClear();

    // Even the right password waits: the pair is in backoff, not the password.
    await expect(login(VICTIM, RIGHT, IP_A)).rejects.toMatchObject({
      status: 429,
      retryAfterSeconds: 2,
      response: { code: 'TOO_MANY_REQUESTS' },
    });
    expect(password.verify).not.toHaveBeenCalled();
    expect(failuresOf(VICTIM, IP_A)).toBe(String(LOGIN_BACKOFF.threshold));

    vi.advanceTimersByTime(2_001);
    await expect(login(VICTIM, RIGHT, IP_A)).resolves.toHaveProperty('accessToken');
  });

  it('never blocks the right password from another IP, however much one IP failed', async () => {
    for (let i = 0; i < 10; i++) {
      // Varying case and spaces still lands on the attacker's own pair.
      await login(i % 2 ? ` ${VICTIM.toUpperCase()} ` : VICTIM, 'wrong', IP_A).catch(() => {});
      vi.advanceTimersByTime(11_000);
    }
    await expect(login(VICTIM, 'wrong', IP_A)).rejects.toMatchObject({ status: 401 });
    await expect(login(VICTIM, 'wrong', IP_A)).rejects.toMatchObject({ status: 429 });

    await expect(login(VICTIM, RIGHT, IP_B)).resolves.toHaveProperty('accessToken');
    // Logging in from B did not clear A: the attacker is still waiting.
    await expect(login(VICTIM, RIGHT, IP_A)).rejects.toMatchObject({ status: 429 });
  });

  it('clears only the pair that logged in', async () => {
    await login(VICTIM, 'wrong', IP_A).catch(() => {});
    await login(VICTIM, 'wrong', IP_B).catch(() => {});

    await login(VICTIM, RIGHT, IP_A);

    expect(failuresOf(VICTIM, IP_A)).toBeNull();
    expect(failuresOf(VICTIM, IP_B)).toBe('1');
  });

  it('treats an unknown e-mail exactly like a wrong password (RN-02)', async () => {
    const GHOST = 'ghost@nowhere.dev';
    for (let i = 0; i < LOGIN_BACKOFF.threshold; i++) {
      const known = await login(VICTIM, 'wrong', IP_A).catch((e: unknown) => e);
      const unknown = await login(GHOST, 'wrong', IP_A).catch((e: unknown) => e);
      expect(unknown).toMatchObject({ status: 401, message: (known as Error).message });
    }

    expect(await waitSecondsOf(GHOST, IP_A)).toBe(await waitSecondsOf(VICTIM, IP_A));
    const known = await login(VICTIM, 'wrong', IP_A).catch((e: unknown) => e);
    const unknown = await login(GHOST, 'wrong', IP_A).catch((e: unknown) => e);
    expect(unknown).toMatchObject({ status: 429, retryAfterSeconds: 2 });
    expect((unknown as Error).message).toBe((known as Error).message);
  });
});

describe('AuthService refresh (rotation + reuse grace window)', () => {
  const TOKEN_ID = '01920000-0000-7000-8000-0000000000e1';
  const SUCCESSOR_ID = '01920000-0000-7000-8000-0000000000e2';
  const FAMILY_ID = '01920000-0000-7000-8000-0000000000f1';

  let repo: {
    findRefreshTokenByHash: ReturnType<typeof vi.fn>;
    findRefreshTokenById: ReturnType<typeof vi.fn>;
    findUserById: ReturnType<typeof vi.fn>;
    findActiveMembershipForOrg: ReturnType<typeof vi.fn>;
    rotateRefreshToken: ReturnType<typeof vi.fn>;
    insertRefreshTokenIfFamilyActive: ReturnType<typeof vi.fn>;
    revokeFamily: ReturnType<typeof vi.fn>;
  };
  let token: {
    verifyRefreshToken: ReturnType<typeof vi.fn>;
    hashToken: ReturnType<typeof vi.fn>;
    createRefreshToken: ReturnType<typeof vi.fn>;
    signAccessToken: ReturnType<typeof vi.fn>;
  };
  let service: AuthService;
  let req: Request;
  let res: Response;

  function storedToken(overrides: Partial<RefreshTokenRow> = {}): RefreshTokenRow {
    const now = new Date();
    return {
      id: TOKEN_ID,
      userId: USER_ID,
      organizationId: ORG_ID,
      familyId: FAMILY_ID,
      tokenHash: 'hash:presented',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      revokedAt: null,
      replacedByTokenId: null,
      ip: null,
      userAgent: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  /** Revoked `ageMs` ago — by rotation unless `replacedByTokenId` is overridden to null. */
  function rotatedToken(ageMs: number, overrides: Partial<RefreshTokenRow> = {}) {
    return storedToken({
      revokedAt: new Date(Date.now() - ageMs),
      replacedByTokenId: SUCCESSOR_ID,
      ...overrides,
    });
  }

  beforeEach(() => {
    repo = {
      findRefreshTokenByHash: vi.fn().mockResolvedValue(storedToken()),
      findRefreshTokenById: vi.fn(),
      findUserById: vi.fn().mockResolvedValue(makeUser()),
      findActiveMembershipForOrg: vi
        .fn()
        .mockResolvedValue({ organizationId: ORG_ID, roleKey: 'studio' }),
      rotateRefreshToken: vi.fn().mockResolvedValue(true),
      insertRefreshTokenIfFamilyActive: vi.fn().mockResolvedValue(true),
      revokeFamily: vi.fn().mockResolvedValue(undefined),
    };
    token = {
      verifyRefreshToken: vi.fn().mockResolvedValue({}),
      hashToken: vi.fn((raw: string) => `hash:${raw}`),
      createRefreshToken: vi.fn().mockResolvedValue({
        token: 'next-raw',
        tokenId: 'next-id',
        familyId: FAMILY_ID,
        tokenHash: 'hash:next-raw',
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      }),
      signAccessToken: vi.fn().mockResolvedValue('access-token'),
    };
    const config = {
      get: vi.fn((key: string) => {
        if (key === 'jwt.refreshTtlMs') return 7 * 24 * 60 * 60 * 1000;
        if (key === 'isProduction') return false;
        return undefined;
      }),
    };
    service = new AuthService(
      repo as unknown as AuthRepository,
      {} as unknown as PasswordService,
      token as unknown as TokenService,
      config as unknown as ConfigService,
      {} as unknown as Redis,
      new IdentifierRateLimiter({} as unknown as Redis, config as unknown as ConfigService),
      stubbedExtracted().passwordReset,
      stubbedExtracted().invite,
    );
    req = { headers: {}, cookies: { refresh_token: 'presented' } } as unknown as Request;
    res = makeRes();
  });

  const expectSession = (result: { accessToken: string }) => {
    expect(result.accessToken).toBe('access-token');
    expect(res.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'next-raw',
      expect.objectContaining({ httpOnly: true }),
    );
    expect(repo.revokeFamily).not.toHaveBeenCalled();
  };

  const expectFamilyRevoked = async () => {
    await expect(service.refresh(req, res)).rejects.toMatchObject({ status: 401 });
    expect(repo.revokeFamily).toHaveBeenCalledWith(FAMILY_ID);
    expect(res.clearCookie).toHaveBeenCalledWith('refresh_token', { path: '/' });
    expect(res.cookie).not.toHaveBeenCalled();
    expect(token.signAccessToken).not.toHaveBeenCalled();
  };

  it('rotates a live token within its family', async () => {
    const result = await service.refresh(req, res);

    expectSession(result);
    expect(repo.rotateRefreshToken).toHaveBeenCalledWith(
      TOKEN_ID,
      expect.objectContaining({ id: 'next-id', familyId: FAMILY_ID, tokenHash: 'hash:next-raw' }),
    );
    expect(repo.insertRefreshTokenIfFamilyActive).not.toHaveBeenCalled();
  });

  it('a token rotated moments ago (second tab / reload) gets a sibling, not a family revoke', async () => {
    repo.findRefreshTokenByHash.mockResolvedValue(rotatedToken(5_000));

    const result = await service.refresh(req, res);

    expectSession(result);
    expect(repo.rotateRefreshToken).not.toHaveBeenCalled();
    expect(repo.insertRefreshTokenIfFamilyActive).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'next-id', familyId: FAMILY_ID, userId: USER_ID }),
    );
    expect(token.createRefreshToken).toHaveBeenCalledWith(
      expect.objectContaining({ familyId: FAMILY_ID }),
    );
  });

  it('still checks the user and the membership inside the grace window', async () => {
    repo.findRefreshTokenByHash.mockResolvedValue(rotatedToken(1_000));
    repo.findActiveMembershipForOrg.mockResolvedValue(null);

    await expect(service.refresh(req, res)).rejects.toMatchObject({ status: 401 });
    expect(repo.insertRefreshTokenIfFamilyActive).not.toHaveBeenCalled();
    expect(token.signAccessToken).not.toHaveBeenCalled();
  });

  it(`revokes the family when a rotated token comes back after ${REFRESH_REUSE_GRACE_MS} ms`, async () => {
    repo.findRefreshTokenByHash.mockResolvedValue(rotatedToken(REFRESH_REUSE_GRACE_MS + 1_000));

    await expectFamilyRevoked();
    expect(repo.insertRefreshTokenIfFamilyActive).not.toHaveBeenCalled();
  });

  it('gives no grace to a token revoked by logout/password reset (no successor)', async () => {
    repo.findRefreshTokenByHash.mockResolvedValue(rotatedToken(1_000, { replacedByTokenId: null }));

    await expectFamilyRevoked();
    expect(repo.insertRefreshTokenIfFamilyActive).not.toHaveBeenCalled();
  });

  it('refuses the grace once the rest of the family was revoked (logout after the rotation)', async () => {
    repo.findRefreshTokenByHash.mockResolvedValue(rotatedToken(2_000));
    repo.insertRefreshTokenIfFamilyActive.mockResolvedValue(false);

    await expectFamilyRevoked();
  });

  it('losing the rotation race to a concurrent rotation joins the winner instead of revoking', async () => {
    repo.rotateRefreshToken.mockResolvedValue(false);
    repo.findRefreshTokenById.mockResolvedValue(rotatedToken(10));

    const result = await service.refresh(req, res);

    expectSession(result);
    expect(repo.findRefreshTokenById).toHaveBeenCalledWith(TOKEN_ID);
    expect(repo.insertRefreshTokenIfFamilyActive).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'next-id', familyId: FAMILY_ID }),
    );
  });

  it('losing the race to a logout (revoked without successor) still revokes the family', async () => {
    repo.rotateRefreshToken.mockResolvedValue(false);
    repo.findRefreshTokenById.mockResolvedValue(rotatedToken(10, { replacedByTokenId: null }));

    await expectFamilyRevoked();
    expect(repo.insertRefreshTokenIfFamilyActive).not.toHaveBeenCalled();
  });
});

describe('AuthService signupStudio', () => {
  let repo: {
    createAccount: ReturnType<typeof vi.fn>;
    insertRefreshToken: ReturnType<typeof vi.fn>;
  };
  let password: { hash: ReturnType<typeof vi.fn> };
  let token: {
    signAccessToken: ReturnType<typeof vi.fn>;
    createRefreshToken: ReturnType<typeof vi.fn>;
  };
  let config: { get: ReturnType<typeof vi.fn> };
  let redis: {
    incr: ReturnType<typeof vi.fn>;
    ttl: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
  };
  let service: AuthService;
  let req: Request;
  let res: Response;

  const validDto = {
    displayName: 'Nova Studio',
    email: 'New.Studio@Example.com',
    password: 'SecurePass1',
    birthdate: '1995-06-15',
    organizationName: 'Nova Games',
  };

  beforeEach(() => {
    repo = {
      createAccount: vi.fn().mockResolvedValue({
        userId: USER_ID,
        email: 'new.studio@example.com',
        displayName: 'Nova Studio',
        organizationId: ORG_ID,
        organizationName: 'Nova Games',
        role: 'owner' as const,
      }),
      insertRefreshToken: vi.fn().mockResolvedValue(undefined),
    };
    password = {
      hash: vi.fn().mockResolvedValue('hashed-password'),
    };
    token = {
      signAccessToken: vi.fn().mockResolvedValue('access-token'),
      createRefreshToken: vi.fn().mockResolvedValue({
        token: 'refresh-raw',
        tokenId: 'token-id',
        familyId: 'family-id',
        tokenHash: 'hash:refresh-raw',
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      }),
    };
    config = {
      get: vi.fn((key: string) => {
        if (key === 'jwt.refreshTtlMs') return 7 * 24 * 60 * 60 * 1000;
        if (key === 'isProduction') return false;
        return undefined;
      }),
    };
    redis = {
      incr: vi.fn().mockResolvedValue(1),
      ttl: vi.fn().mockResolvedValue(60),
      expire: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockResolvedValue(1),
    };
    service = new AuthService(
      repo as unknown as AuthRepository,
      password as unknown as PasswordService,
      token as unknown as TokenService,
      config as unknown as ConfigService,
      redis as unknown as Redis,
      new IdentifierRateLimiter(redis as unknown as Redis, config as unknown as ConfigService),
      stubbedExtracted().passwordReset,
      stubbedExtracted().invite,
    );
    req = { headers: {} } as Request;
    res = makeRes();
  });

  it('rejects under-18 birthdate without touching the repository', async () => {
    await expect(
      service.signupStudio({ ...validDto, birthdate: '2015-01-01' }, req, res),
    ).rejects.toMatchObject({ status: 422 });

    expect(repo.createAccount).not.toHaveBeenCalled();
    expect(password.hash).not.toHaveBeenCalled();
  });

  it('maps EmailAlreadyTakenError to 409 conflict', async () => {
    repo.createAccount.mockRejectedValue(new EmailAlreadyTakenError());

    await expect(service.signupStudio(validDto, req, res)).rejects.toMatchObject({
      status: 409,
    });

    expect(password.hash).toHaveBeenCalledWith('SecurePass1');
  });

  it('creates the account with lowercased email, owner role, and issues a session', async () => {
    const result = await service.signupStudio(validDto, req, res);

    expect(repo.createAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'new.studio@example.com',
        displayName: 'Nova Studio',
        organizationName: 'Nova Games',
        birthdate: '1995-06-15',
        passwordHash: 'hashed-password',
        role: 'owner',
      }),
    );
    expect(result.accessToken).toBe('access-token');
    expect(result.user).toMatchObject({
      id: USER_ID,
      email: 'new.studio@example.com',
      displayName: 'Nova Studio',
      organizationId: ORG_ID,
      role: 'owner',
    });
    expect(res.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'refresh-raw',
      expect.objectContaining({ httpOnly: true }),
    );
    const drafts = drainAuditDrafts(req);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      action: 'auth.signup_studio',
      entity: 'organizations',
      entityId: ORG_ID,
    });
    // I-02: the audit trail keeps the user id, never the e-mail.
    expect(drafts[0].after).not.toHaveProperty('email');
  });
});

describe('AuthService signupPlayer', () => {
  let repo: {
    createAccount: ReturnType<typeof vi.fn>;
    insertRefreshToken: ReturnType<typeof vi.fn>;
  };
  let password: { hash: ReturnType<typeof vi.fn> };
  let token: {
    signAccessToken: ReturnType<typeof vi.fn>;
    createRefreshToken: ReturnType<typeof vi.fn>;
  };
  let config: { get: ReturnType<typeof vi.fn> };
  let redis: {
    incr: ReturnType<typeof vi.fn>;
    ttl: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
  };
  let service: AuthService;
  let req: Request;
  let res: Response;

  const validDto = {
    displayName: 'Nova Player',
    email: 'New.Player@Example.com',
    password: 'SecurePass1',
    birthdate: '1995-06-15',
  };

  beforeEach(() => {
    repo = {
      createAccount: vi.fn().mockResolvedValue({
        userId: USER_ID,
        email: 'new.player@example.com',
        displayName: 'Nova Player',
        organizationId: ORG_ID,
        organizationName: 'Conta de Nova Player',
        role: 'player' as const,
      }),
      insertRefreshToken: vi.fn().mockResolvedValue(undefined),
    };
    password = {
      hash: vi.fn().mockResolvedValue('hashed-password'),
    };
    token = {
      signAccessToken: vi.fn().mockResolvedValue('access-token'),
      createRefreshToken: vi.fn().mockResolvedValue({
        token: 'refresh-raw',
        tokenId: 'token-id',
        familyId: 'family-id',
        tokenHash: 'hash:refresh-raw',
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      }),
    };
    config = {
      get: vi.fn((key: string) => {
        if (key === 'jwt.refreshTtlMs') return 7 * 24 * 60 * 60 * 1000;
        if (key === 'isProduction') return false;
        return undefined;
      }),
    };
    redis = {
      incr: vi.fn().mockResolvedValue(1),
      ttl: vi.fn().mockResolvedValue(60),
      expire: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockResolvedValue(1),
    };
    service = new AuthService(
      repo as unknown as AuthRepository,
      password as unknown as PasswordService,
      token as unknown as TokenService,
      config as unknown as ConfigService,
      redis as unknown as Redis,
      new IdentifierRateLimiter(redis as unknown as Redis, config as unknown as ConfigService),
      stubbedExtracted().passwordReset,
      stubbedExtracted().invite,
    );
    req = { headers: {} } as Request;
    res = makeRes();
  });

  it('rejects under-18 birthdate without touching the repository', async () => {
    await expect(
      service.signupPlayer({ ...validDto, birthdate: '2015-01-01' }, req, res),
    ).rejects.toMatchObject({ status: 422 });

    expect(repo.createAccount).not.toHaveBeenCalled();
    expect(password.hash).not.toHaveBeenCalled();
  });

  it('maps EmailAlreadyTakenError to 409 conflict', async () => {
    repo.createAccount.mockRejectedValue(new EmailAlreadyTakenError());

    await expect(service.signupPlayer(validDto, req, res)).rejects.toMatchObject({
      status: 409,
    });

    expect(password.hash).toHaveBeenCalledWith('SecurePass1');
  });

  it('creates the account with lowercased email, player role, personal org, and issues a session', async () => {
    const result = await service.signupPlayer(validDto, req, res);

    expect(repo.createAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'new.player@example.com',
        displayName: 'Nova Player',
        organizationName: 'Conta de Nova Player',
        birthdate: '1995-06-15',
        passwordHash: 'hashed-password',
        role: 'player',
        organizationSlug: expect.stringMatching(/^player-[a-f0-9]{32}$/),
      }),
    );
    expect(result.accessToken).toBe('access-token');
    expect(result.user).toMatchObject({
      id: USER_ID,
      email: 'new.player@example.com',
      displayName: 'Nova Player',
      organizationId: ORG_ID,
      role: 'player',
    });
    expect(res.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'refresh-raw',
      expect.objectContaining({ httpOnly: true }),
    );
    const drafts = drainAuditDrafts(req);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      action: 'auth.signup_player',
      entity: 'users',
      entityId: USER_ID,
    });
    expect(drafts[0].after).not.toHaveProperty('email');
  });
});

describe('AuthService checkSignupAvailability', () => {
  let repo: { emailExists: ReturnType<typeof vi.fn> };
  let config: { get: ReturnType<typeof vi.fn> };
  let redis: {
    incr: ReturnType<typeof vi.fn>;
    ttl: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
  };
  let service: AuthService;

  beforeEach(() => {
    repo = { emailExists: vi.fn() };
    config = {
      get: vi.fn((key: string) => {
        if (key === 'authThrottle.availabilityLimit') return 3;
        if (key === 'authThrottle.availabilityTtl') return 60;
        return undefined;
      }),
    };
    redis = {
      incr: vi.fn().mockResolvedValue(1),
      ttl: vi.fn().mockResolvedValue(60),
      expire: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockResolvedValue(1),
    };
    service = new AuthService(
      repo as unknown as AuthRepository,
      {} as unknown as PasswordService,
      {} as unknown as TokenService,
      config as unknown as ConfigService,
      redis as unknown as Redis,
      new IdentifierRateLimiter(redis as unknown as Redis, config as unknown as ConfigService),
      stubbedExtracted().passwordReset,
      stubbedExtracted().invite,
    );
  });

  it('returns available:true for an unknown email and keys Redis by normalized email', async () => {
    repo.emailExists.mockResolvedValue(false);

    const result = await service.checkSignupAvailability('Ghost@Nowhere.DEV');

    expect(result).toEqual({ available: true });
    expect(redis.incr).toHaveBeenCalledWith('availability:id:ghost@nowhere.dev');
    expect(repo.emailExists).toHaveBeenCalledWith('ghost@nowhere.dev');
  });

  it('returns available:false for a known email (case-insensitive)', async () => {
    repo.emailExists.mockResolvedValue(true);

    const result = await service.checkSignupAvailability('Studio@Orbitplay.dev');

    expect(result).toEqual({ available: false });
    expect(repo.emailExists).toHaveBeenCalledWith('studio@orbitplay.dev');
  });

  it('throws 429 when the per-email availability limit is exceeded', async () => {
    redis.incr.mockResolvedValue(4);

    await expect(service.checkSignupAvailability('busy@example.com')).rejects.toMatchObject({
      status: 429,
    });
    expect(repo.emailExists).not.toHaveBeenCalled();
  });
});
