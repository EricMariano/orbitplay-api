import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../infra/redis/redis.tokens';
import { AppException } from '../../shared/errors/app.exception';

/**
 * Per-user access-token denylist (B-02 / ORB-184).
 *
 * Disabling a member, changing their role or resetting their password only
 * invalidates the refresh token; the access token already in the wild keeps
 * its old role/claims until it expires. This service records, per user, the
 * instant from which every access token issued earlier must be rejected. The
 * guard reads it on each request and 401s a token minted before that instant.
 *
 * Key: `auth:revoked-after:<userId>` → the revocation time in MILLISECONDS.
 * TTL equals the longest an access token can live in production (the env
 * schema caps ACCESS_TOKEN_TTL at 15m), plus a safety margin: once every token
 * that could predate the revocation has expired on its own, the entry is
 * useless and Redis drops it.
 *
 * Granularity: the stamp is milliseconds, compared against the token's own
 * `iatMs` claim — not the whole-second `iat` — so a fresh login in the SAME
 * second as the revoke (issued a few ms later) is NOT barred, while a token
 * issued just before the revoke still is.
 *
 * Redis down: the guard fails CLOSED (treats the token as revoked → 401). A
 * denylist that can't be read can't be trusted to have let a revoked token
 * through, and the client recovers with a cheap re-login; failing open would
 * keep honouring a token we were asked to kill.
 */
@Injectable()
export class TokenRevocationService {
  private readonly logger = new Logger(TokenRevocationService.name);

  /** Longest an access token may live (ACCESS_TOKEN_TTL cap, 15m) plus margin. */
  static readonly REVOCATION_TTL_SECONDS = 15 * 60 + 60;

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  private key(userId: string): string {
    return `auth:revoked-after:${userId}`;
  }

  /**
   * Revoke every access token this user holds that was issued at or before
   * now. Stamps the current millisecond time; a token issued strictly after
   * this call (a new login, a refresh) survives. Idempotent and monotonic:
   * a later revoke always moves the bar forward.
   */
  async revokeUserTokens(userId: string, nowMs: number = Date.now()): Promise<void> {
    await this.redis.set(
      this.key(userId),
      String(nowMs),
      'EX',
      TokenRevocationService.REVOCATION_TTL_SECONDS,
    );
  }

  /**
   * Assert the token (issued at `iatMs`) has not been revoked. Throws 401 when
   * it predates the user's revocation stamp, or when Redis is unreachable
   * (fail closed). A token issued after the stamp — or when there is no stamp —
   * passes.
   */
  async assertNotRevoked(userId: string, iatMs: number): Promise<void> {
    let raw: string | null;
    try {
      raw = await this.redis.get(this.key(userId));
    } catch (err) {
      this.logger.warn(
        `revocation check failed, denying token (fail closed): ${(err as Error).message}`,
      );
      throw AppException.unauthorized('Sessão inválida ou expirada');
    }
    if (raw === null) return;
    const revokedAtMs = Number(raw);
    // Issued at or before the revocation instant → revoked. A new login in the
    // same second is issued a few ms later, so iatMs > revokedAtMs and passes.
    if (Number.isFinite(revokedAtMs) && iatMs <= revokedAtMs) {
      throw AppException.unauthorized('Sessão inválida ou expirada');
    }
  }
}
