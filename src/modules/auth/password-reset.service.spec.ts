import type { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import type { Redis } from 'ioredis';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { drainAuditDrafts } from '../../shared/audit/audit-context';
import type { NotificationPort } from '../../shared/ports/notification.port';
import type { UserRow } from '../../infra/database/schema/users';
import { AuthRepository } from './auth.repository';
import { IdentifierRateLimiter } from './identifier-rate-limiter';
import { PasswordResetService } from './password-reset.service';
import type { PasswordService } from './password.service';
import type { TokenRevocationService } from './token-revocation.service';
import type { TokenService } from './token.service';

const USER_ID = '01920000-0000-7000-8000-0000000000c3';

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

describe('PasswordResetService', () => {
  let repo: {
    findUserByEmail: ReturnType<typeof vi.fn>;
    findUserById: ReturnType<typeof vi.fn>;
    invalidateUnusedTokens: ReturnType<typeof vi.fn>;
    insertPasswordResetToken: ReturnType<typeof vi.fn>;
    isPasswordResetTokenUsable: ReturnType<typeof vi.fn>;
    applyPasswordReset: ReturnType<typeof vi.fn>;
  };
  let password: { hash: ReturnType<typeof vi.fn> };
  let token: { hashToken: ReturnType<typeof vi.fn> };
  let config: { get: ReturnType<typeof vi.fn> };
  let redis: {
    incr: ReturnType<typeof vi.fn>;
    ttl: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
  };
  let mail: { sendEmail: ReturnType<typeof vi.fn> };
  let revocation: { revokeUserTokens: ReturnType<typeof vi.fn> };
  let service: PasswordResetService;
  let req: Request;

  beforeEach(() => {
    repo = {
      findUserByEmail: vi.fn(),
      findUserById: vi.fn(),
      invalidateUnusedTokens: vi.fn().mockResolvedValue(undefined),
      insertPasswordResetToken: vi.fn().mockResolvedValue(undefined),
      isPasswordResetTokenUsable: vi.fn().mockResolvedValue(true),
      applyPasswordReset: vi.fn(),
    };
    password = { hash: vi.fn().mockResolvedValue('new-argon2-hash') };
    token = { hashToken: vi.fn((raw: string) => `hash:${raw}`) };
    config = {
      get: vi.fn((key: string) => {
        if (key === 'authThrottle.limit') return 5;
        if (key === 'authThrottle.ttl') return 60;
        if (key === 'auth.passwordResetTtlMs') return 3_600_000;
        if (key === 'web.origin') return 'http://localhost:5173';
        return undefined;
      }),
    };
    redis = {
      incr: vi.fn().mockResolvedValue(1),
      ttl: vi.fn().mockResolvedValue(60),
      expire: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockResolvedValue(1),
    };
    mail = { sendEmail: vi.fn().mockResolvedValue(undefined) };
    revocation = { revokeUserTokens: vi.fn().mockResolvedValue(undefined) };
    const limiter = new IdentifierRateLimiter(
      redis as unknown as Redis,
      config as unknown as ConfigService,
    );
    service = new PasswordResetService(
      repo as unknown as AuthRepository,
      password as unknown as PasswordService,
      token as unknown as TokenService,
      revocation as unknown as TokenRevocationService,
      config as unknown as ConfigService,
      limiter,
      mail as unknown as NotificationPort,
    );
    req = {} as Request;
  });

  it('admin-triggered reset shares the per-e-mail limit of "forgot"', async () => {
    repo.findUserById.mockResolvedValue(makeUser());
    redis.incr.mockResolvedValue(6);

    await expect(service.triggerPasswordReset(USER_ID)).rejects.toMatchObject({ status: 429 });
    expect(redis.incr).toHaveBeenCalledWith('forgot:id:studio@orbitplay.dev');
    expect(repo.invalidateUnusedTokens).not.toHaveBeenCalled();
    expect(mail.sendEmail).not.toHaveBeenCalled();
  });

  it('forgot: unknown email returns the generic message and sends no mail', async () => {
    repo.findUserByEmail.mockResolvedValue(null);

    const result = await service.forgotPassword({ email: 'ghost@nowhere.dev' });

    expect(result.message).toBe('Se o e-mail existir, enviaremos instruções de recuperação.');
    expect(repo.insertPasswordResetToken).not.toHaveBeenCalled();
    expect(mail.sendEmail).not.toHaveBeenCalled();
    expect(redis.incr).toHaveBeenCalledWith('forgot:id:ghost@nowhere.dev');
  });

  it('forgot: known email issues a hashed token and mails the raw token', async () => {
    repo.findUserByEmail.mockResolvedValue(makeUser());

    const result = await service.forgotPassword({ email: 'Studio@Orbitplay.dev' });

    expect(result.message).toBe('Se o e-mail existir, enviaremos instruções de recuperação.');
    expect(repo.invalidateUnusedTokens).toHaveBeenCalledWith(USER_ID);
    expect(repo.insertPasswordResetToken).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        tokenHash: expect.stringMatching(/^hash:/),
        expiresAt: expect.any(Date),
      }),
    );
    expect(mail.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'studio@orbitplay.dev',
        text: expect.stringContaining('/reset-password?token='),
      }),
    );
    const mailed = mail.sendEmail.mock.calls[0]![0] as { text: string };
    const match = /token=([A-Za-z0-9_-]+)/.exec(mailed.text);
    expect(match?.[1]).toBeTruthy();
    expect(token.hashToken).toHaveBeenCalledWith(match![1]);
  });

  // B-06: argon2 costs ~64 MiB and tens of ms; a made-up token must not.
  it('reset: invalid/used/expired token → 422 before any argon2 hash, no audit', async () => {
    repo.isPasswordResetTokenUsable.mockResolvedValue(false);

    await expect(
      service.resetPassword({ token: 'bad-token', password: 'NewPass99' }, req),
    ).rejects.toMatchObject({
      status: 422,
      response: { fieldErrors: { token: expect.any(String) } },
    });

    expect(repo.isPasswordResetTokenUsable).toHaveBeenCalledWith('hash:bad-token');
    expect(password.hash).not.toHaveBeenCalled();
    expect(repo.applyPasswordReset).not.toHaveBeenCalled();
    expect(drainAuditDrafts(req)).toHaveLength(0);
  });

  it('reset: a token consumed between the check and the update → still 422, no audit', async () => {
    repo.isPasswordResetTokenUsable.mockResolvedValue(true);
    repo.applyPasswordReset.mockResolvedValue(null);

    await expect(
      service.resetPassword({ token: 'raced-token', password: 'NewPass99' }, req),
    ).rejects.toMatchObject({ status: 422 });

    expect(repo.applyPasswordReset).toHaveBeenCalledWith('hash:raced-token', 'new-argon2-hash');
    expect(drainAuditDrafts(req)).toHaveLength(0);
  });

  it('reset: success updates password, revokes sessions, and records audit', async () => {
    repo.applyPasswordReset.mockResolvedValue(USER_ID);

    const result = await service.resetPassword({ token: 'good-token', password: 'NewPass99' }, req);

    expect(result.message).toBe('Senha redefinida com sucesso.');
    expect(repo.applyPasswordReset).toHaveBeenCalledWith('hash:good-token', 'new-argon2-hash');
    // B-02: the access tokens already issued are revoked too, not just refresh.
    expect(revocation.revokeUserTokens).toHaveBeenCalledWith(USER_ID);
    const drafts = drainAuditDrafts(req);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      action: 'auth.password_reset',
      entity: 'users',
      entityId: USER_ID,
    });
  });
});
