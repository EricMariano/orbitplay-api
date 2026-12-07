import type { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import type { Redis } from 'ioredis';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { drainAuditDrafts } from '../../shared/audit/audit-context';
import { AuthRepository, type PendingInvite } from './auth.repository';
import { IdentifierRateLimiter } from './identifier-rate-limiter';
import { InviteService, INVITE_TOKEN_TTL_MS } from './invite.service';
import type { PasswordService } from './password.service';
import type { TokenService } from './token.service';

const ORG_ID = '01920000-0000-7000-8000-0000000000a9';
const MEMBERSHIP_ID = '01920000-0000-7000-8000-0000000000d7';
const INVITED_ID = '01920000-0000-7000-8000-0000000000c8';

describe('InviteService', () => {
  let repo: {
    replaceInviteToken: ReturnType<typeof vi.fn>;
    findPendingInviteByTokenHash: ReturnType<typeof vi.fn>;
    findActiveMemberships: ReturnType<typeof vi.fn>;
    acceptInvite: ReturnType<typeof vi.fn>;
  };
  let password: { hash: ReturnType<typeof vi.fn>; verify: ReturnType<typeof vi.fn> };
  let redis: {
    incr: ReturnType<typeof vi.fn>;
    ttl: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
  };
  let service: InviteService;
  let req: Request;

  function pendingInvite(overrides: Partial<PendingInvite> = {}): PendingInvite {
    return {
      inviteTokenId: 'invite-token-id',
      membershipId: MEMBERSHIP_ID,
      organizationId: ORG_ID,
      organizationName: 'Studio A',
      role: 'studio',
      userId: INVITED_ID,
      email: 'convidado@estudio.dev',
      passwordHash: 'stored-hash',
      birthdate: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    repo = {
      replaceInviteToken: vi.fn().mockResolvedValue(undefined),
      findPendingInviteByTokenHash: vi.fn().mockResolvedValue(pendingInvite()),
      findActiveMemberships: vi.fn().mockResolvedValue([]),
      acceptInvite: vi.fn().mockResolvedValue(true),
    };
    password = {
      hash: vi.fn().mockResolvedValue('new-hash'),
      verify: vi.fn().mockResolvedValue(true),
    };
    redis = {
      incr: vi.fn().mockResolvedValue(1),
      ttl: vi.fn().mockResolvedValue(60),
      expire: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockResolvedValue(1),
    };
    const config = {
      get: vi.fn((key: string) => {
        if (key === 'authThrottle.limit') return 5;
        if (key === 'authThrottle.ttl') return 60;
        return undefined;
      }),
    };
    const limiter = new IdentifierRateLimiter(
      redis as unknown as Redis,
      config as unknown as ConfigService,
    );
    service = new InviteService(
      repo as unknown as AuthRepository,
      password as unknown as PasswordService,
      { hashToken: vi.fn((raw: string) => `hash:${raw}`) } as unknown as TokenService,
      limiter,
    );
    req = {} as Request;
  });

  it('issues a random token valid for 7 days, storing only its hash', async () => {
    const before = Date.now();
    const raw = await service.issueInviteToken(MEMBERSHIP_ID, ORG_ID);

    expect(raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = repo.replaceInviteToken.mock.calls[0]![0] as {
      tokenHash: string;
      expiresAt: Date;
      membershipId: string;
      organizationId: string;
    };
    expect(stored).toMatchObject({
      membershipId: MEMBERSHIP_ID,
      organizationId: ORG_ID,
      tokenHash: `hash:${raw}`,
    });
    expect(stored.expiresAt.getTime()).toBeGreaterThanOrEqual(before + INVITE_TOKEN_TTL_MS);
    expect(INVITE_TOKEN_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('a resend shares the per-e-mail mail budget (429 past it)', async () => {
    redis.incr.mockResolvedValue(6);

    await expect(
      service.reissueInviteToken(MEMBERSHIP_ID, ORG_ID, 'Convidado@Estudio.dev'),
    ).rejects.toMatchObject({ status: 429 });
    expect(redis.incr).toHaveBeenCalledWith('forgot:id:convidado@estudio.dev');
    expect(repo.replaceInviteToken).not.toHaveBeenCalled();
  });

  describe('preview', () => {
    it('shows a new account (created by the invite) as needing password and birthdate', async () => {
      await expect(service.previewInvite('tok')).resolves.toEqual({
        organizationName: 'Studio A',
        role: 'studio',
        email: 'convidado@estudio.dev',
        accountExists: false,
        birthdateRequired: true,
      });
      expect(repo.findPendingInviteByTokenHash).toHaveBeenCalledWith('hash:tok');
    });

    it('treats an account with a birthdate (signed up) as existing', async () => {
      repo.findPendingInviteByTokenHash.mockResolvedValue(
        pendingInvite({ birthdate: '1990-01-01' }),
      );
      await expect(service.previewInvite('tok')).resolves.toMatchObject({
        accountExists: true,
        birthdateRequired: false,
      });
    });

    it('treats an account already active in another org as existing', async () => {
      repo.findActiveMemberships.mockResolvedValue([
        { organizationId: 'other', organizationName: 'Outra', roleKey: 'player' },
      ]);
      await expect(service.previewInvite('tok')).resolves.toMatchObject({
        accountExists: true,
        birthdateRequired: true,
      });
    });

    it('answers 422 (token) for an unknown, used or expired token', async () => {
      repo.findPendingInviteByTokenHash.mockResolvedValue(null);
      await expect(service.previewInvite('nope')).rejects.toMatchObject({ status: 422 });
    });
  });

  describe('accept — account created by the invite', () => {
    it('sets password + birthdate and activates the membership', async () => {
      const result = await service.acceptInvite(
        { token: 'tok', password: 'NovaSenha1', birthdate: '1995-06-15' },
        req,
      );

      expect(result).toMatchObject({
        email: 'convidado@estudio.dev',
        organizationName: 'Studio A',
      });
      expect(password.hash).toHaveBeenCalledWith('NovaSenha1');
      expect(repo.acceptInvite).toHaveBeenCalledWith({
        tokenHash: 'hash:tok',
        membershipId: MEMBERSHIP_ID,
        userId: INVITED_ID,
        passwordHash: 'new-hash',
        birthdate: '1995-06-15',
      });
      expect(drainAuditDrafts(req)[0]).toMatchObject({
        action: 'org.invite_accepted',
        entityId: INVITED_ID,
        after: { status: 'active', organizationId: ORG_ID, accountCreated: true },
      });
    });

    it('requires a birthdate and enforces 18+', async () => {
      await expect(
        service.acceptInvite({ token: 'tok', password: 'NovaSenha1' }, req),
      ).rejects.toMatchObject({ status: 422 });
      await expect(
        service.acceptInvite(
          { token: 'tok', password: 'NovaSenha1', birthdate: '2015-01-01' },
          req,
        ),
      ).rejects.toMatchObject({ status: 422 });
      expect(repo.acceptInvite).not.toHaveBeenCalled();
    });

    it('requires a password', async () => {
      await expect(
        service.acceptInvite({ token: 'tok', birthdate: '1995-06-15' }, req),
      ).rejects.toMatchObject({ status: 422 });
      expect(repo.acceptInvite).not.toHaveBeenCalled();
    });
  });

  describe('accept — existing account', () => {
    beforeEach(() => {
      repo.findPendingInviteByTokenHash.mockResolvedValue(
        pendingInvite({ birthdate: '1990-01-01' }),
      );
    });

    it('accepts with the CURRENT password and never changes it', async () => {
      await service.acceptInvite(
        { token: 'tok', currentPassword: 'Atual123', password: 'TentaTrocar1' },
        req,
      );

      expect(password.verify).toHaveBeenCalledWith('stored-hash', 'Atual123');
      expect(password.hash).not.toHaveBeenCalled();
      expect(repo.acceptInvite).toHaveBeenCalledWith(
        expect.objectContaining({ passwordHash: undefined, birthdate: undefined }),
      );
    });

    it('refuses a token holder who does not know the password — no takeover', async () => {
      password.verify.mockResolvedValue(false);

      await expect(
        service.acceptInvite({ token: 'tok', currentPassword: 'chute' }, req),
      ).rejects.toMatchObject({ status: 422 });
      await expect(
        service.acceptInvite({ token: 'tok', password: 'NovaSenha1' }, req),
      ).rejects.toMatchObject({ status: 422 });
      expect(repo.acceptInvite).not.toHaveBeenCalled();
      expect(redis.incr).toHaveBeenCalledWith('invite:id:convidado@estudio.dev');
    });

    it('throttles password guesses per e-mail', async () => {
      redis.incr.mockResolvedValue(6);
      await expect(
        service.acceptInvite({ token: 'tok', currentPassword: 'chute' }, req),
      ).rejects.toMatchObject({ status: 429 });
      expect(password.verify).not.toHaveBeenCalled();
    });

    it('still collects a missing birthdate (18+) from an existing account', async () => {
      repo.findPendingInviteByTokenHash.mockResolvedValue(pendingInvite({ birthdate: null }));
      repo.findActiveMemberships.mockResolvedValue([
        { organizationId: 'other', organizationName: 'Outra', roleKey: 'studio' },
      ]);

      await expect(
        service.acceptInvite({ token: 'tok', currentPassword: 'Atual123' }, req),
      ).rejects.toMatchObject({ status: 422 });

      await service.acceptInvite(
        { token: 'tok', currentPassword: 'Atual123', birthdate: '1990-02-02' },
        req,
      );
      expect(repo.acceptInvite).toHaveBeenCalledWith(
        expect.objectContaining({ birthdate: '1990-02-02', passwordHash: undefined }),
      );
    });
  });

  it('answers 422 when the token was consumed concurrently', async () => {
    repo.acceptInvite.mockResolvedValue(false);
    await expect(
      service.acceptInvite({ token: 'tok', password: 'NovaSenha1', birthdate: '1995-06-15' }, req),
    ).rejects.toMatchObject({ status: 422 });
    expect(drainAuditDrafts(req)).toHaveLength(0);
  });
});
