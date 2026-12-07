import type { Redis } from 'ioredis';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenRevocationService } from './token-revocation.service';

const USER = '01920000-0000-7000-8000-0000000000c1';

/** In-memory stand-in for the GET / SET EX this service uses. */
function fakeRedis() {
  const values = new Map<string, string>();
  const ttls = new Map<string, number>();
  return {
    values,
    ttls,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, _ex: 'EX', seconds: number) => {
      values.set(key, value);
      ttls.set(key, seconds);
      return 'OK';
    }),
  };
}

describe('TokenRevocationService', () => {
  let redis: ReturnType<typeof fakeRedis>;
  let service: TokenRevocationService;

  beforeEach(() => {
    redis = fakeRedis();
    service = new TokenRevocationService(redis as unknown as Redis);
  });

  it('stores the revocation instant keyed by user, with the max-TTL expiry', async () => {
    await service.revokeUserTokens(USER, 1_000);

    expect(redis.values.get(`auth:revoked-after:${USER}`)).toBe('1000');
    expect(redis.ttls.get(`auth:revoked-after:${USER}`)).toBe(
      TokenRevocationService.REVOCATION_TTL_SECONDS,
    );
  });

  it('passes any token when the user was never revoked', async () => {
    await expect(service.assertNotRevoked(USER, 123)).resolves.toBeUndefined();
  });

  it('rejects a token issued before the revocation', async () => {
    await service.revokeUserTokens(USER, 5_000);
    await expect(service.assertNotRevoked(USER, 4_999)).rejects.toMatchObject({ status: 401 });
  });

  it('rejects a token issued in the same millisecond as the revocation', async () => {
    await service.revokeUserTokens(USER, 5_000);
    await expect(service.assertNotRevoked(USER, 5_000)).rejects.toMatchObject({ status: 401 });
  });

  // B-02 granularity: the revoke and a fresh login can land in the same whole
  // second. The millisecond stamp keeps them apart — a login a few ms later
  // survives, the token issued just before the revoke does not.
  it('keeps a new login issued the same second apart from an old token', async () => {
    const revokeAtMs = 1_700_000_000_123; // some instant with sub-second ms
    await service.revokeUserTokens(USER, revokeAtMs);

    // Old token issued earlier in the same second → barred.
    await expect(service.assertNotRevoked(USER, revokeAtMs - 50)).rejects.toMatchObject({
      status: 401,
    });
    // New login issued a few ms after the revoke, still the same second → passes.
    await expect(service.assertNotRevoked(USER, revokeAtMs + 5)).resolves.toBeUndefined();
  });

  it('fails closed (401) when Redis cannot be read', async () => {
    redis.get = vi.fn().mockRejectedValue(new Error('redis down'));
    await expect(service.assertNotRevoked(USER, Date.now())).rejects.toMatchObject({ status: 401 });
  });

  it('ignores a corrupt (non-numeric) stamp rather than locking everyone out', async () => {
    redis.values.set(`auth:revoked-after:${USER}`, 'not-a-number');
    await expect(service.assertNotRevoked(USER, Date.now())).resolves.toBeUndefined();
  });
});
