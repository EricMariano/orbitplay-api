import { ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import {
  ThrottlerGuard,
  type ThrottlerLimitDetail,
  type ThrottlerRequest,
} from '@nestjs/throttler';
import type { AppConfig } from '../../config/configuration';
import { RedisThrottlerStorage } from '../../infra/redis/redis-throttler.storage';
import { THROTTLE_TIER_KEY, type ThrottleTier } from '../decorators/throttle-tier.decorator';
import type { AuthUser } from '../auth/roles';

/** Name of the global throttler: `@SkipThrottle({ global: true })` opts a route out. */
export const GLOBAL_THROTTLER = 'global';

type RateLimitConfig = AppConfig['rateLimit'];

/**
 * Global rate limit (M-02), registered as APP_GUARD right after JwtAuthGuard
 * so `request.user` is already set: an authenticated caller is counted as
 * `user:<id>` (the token's subject, whichever org it is in), anyone else as
 * `ip:<ip>`. Counted per route, in the Redis store shared by every replica.
 *
 * It owns only the `global` throttler, with its own options — the auth
 * throttlers (`default`, `availability`) stay with the ThrottlerGuard on
 * AuthController, so no hit is ever counted twice. Routes with a limit of
 * their own skip this one with `@SkipThrottle({ global: true })`; expensive
 * routes swap in a stricter tier with `@ThrottleTier(...)`.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  private readonly tiers: RateLimitConfig['tiers'];

  // Explicit tokens: without them Nest inherits ThrottlerGuard's own
  // @Inject(THROTTLER_OPTIONS / storage) for these positions.
  constructor(
    @Inject(ConfigService) config: ConfigService,
    @Inject(RedisThrottlerStorage) storage: RedisThrottlerStorage,
    @Inject(Reflector) reflector: Reflector,
  ) {
    const rateLimit = config.get<RateLimitConfig>('rateLimit')!;
    super(
      {
        throttlers: [
          {
            name: GLOBAL_THROTTLER,
            ttl: rateLimit.global.ttl * 1000, // seconds → ms
            limit: rateLimit.global.limit,
          },
        ],
      },
      storage,
      reflector,
    );
    this.tiers = rateLimit.tiers;
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    // Sockets have no request/response to count or answer on; chat has its
    // own per-user flood control (DECISIONS.md, chat).
    if (context.getType() !== 'http') return true;
    return super.canActivate(context);
  }

  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    const user = req.user as AuthUser | undefined;
    return user?.userId ? `user:${user.userId}` : `ip:${String(req.ip)}`;
  }

  protected override async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    const tier = this.reflector.getAllAndOverride<ThrottleTier | undefined>(THROTTLE_TIER_KEY, [
      props.context.getHandler(),
      props.context.getClass(),
    ]);
    if (!tier) return super.handleRequest(props);
    const ttl = this.tiers[tier].ttl * 1000;
    return super.handleRequest({
      ...props,
      limit: this.tiers[tier].limit,
      ttl,
      blockDuration: ttl,
    });
  }

  /**
   * The base guard names the header after the throttler (`Retry-After-global`);
   * also send the standard `Retry-After`, which is what clients and proxies read.
   */
  protected override async throwThrottlingException(
    context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    const { res } = this.getRequestResponse(context);
    (res as { header(name: string, value: number): void }).header(
      'Retry-After',
      detail.timeToBlockExpire,
    );
    return super.throwThrottlingException(context, detail);
  }
}
