import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../infra/redis/redis.module';
import { AppException } from '../../shared/errors/app.exception';
import { ErrorCode } from '../../shared/errors/error-envelope';

/** The flows that share the per-identifier (email) budget in Redis. */
export type IdentifierLimitKind = 'forgot' | 'availability' | 'invite';

/**
 * Per-identifier (email) rate limit, independent of IP — so a distributed
 * attack against ONE account is still throttled (the `ThrottlerGuard` covers
 * the per-IP dimension). Both are required; IP-only wouldn't stop it.
 *
 * Extracted from AuthService (B-15) so the auth, invite and password-reset
 * services share one limiter instead of each carrying a copy. The Redis key
 * shape (`<kind>:id:<email>`) is kept exactly as before so in-flight counters
 * survive a deploy.
 */
@Injectable()
export class IdentifierRateLimiter {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly config: ConfigService,
  ) {}

  async enforce(kind: IdentifierLimitKind, email: string): Promise<void> {
    const { limit, ttl } = this.limitConfig(kind);
    const key = this.key(kind, email);
    const count = await this.redis.incr(key);
    // INCR and EXPIRE are separate commands: also re-arm the TTL if a previous
    // attempt crashed in between, or the key would block this e-mail forever.
    if (count === 1 || (await this.redis.ttl(key)) === -1) await this.redis.expire(key, ttl);
    if (count > limit) {
      throw new AppException(
        HttpStatus.TOO_MANY_REQUESTS,
        ErrorCode.TOO_MANY_REQUESTS,
        'Muitas tentativas para esta conta. Tente novamente em instantes.',
      );
    }
  }

  async clear(kind: 'forgot' | 'invite', email: string): Promise<void> {
    await this.redis.del(this.key(kind, email));
  }

  private key(kind: IdentifierLimitKind, email: string): string {
    return `${kind}:id:${email}`;
  }

  private limitConfig(kind: IdentifierLimitKind): { limit: number; ttl: number } {
    if (kind === 'availability') {
      return {
        limit: this.config.get<number>('authThrottle.availabilityLimit')!,
        ttl: this.config.get<number>('authThrottle.availabilityTtl')!,
      };
    }
    return {
      limit: this.config.get<number>('authThrottle.limit')!,
      ttl: this.config.get<number>('authThrottle.ttl')!,
    };
  }
}
