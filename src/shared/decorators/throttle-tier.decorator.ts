import { SetMetadata } from '@nestjs/common';
import type { AppConfig } from '../../config/configuration';

export const THROTTLE_TIER_KEY = 'throttleTier';

/** Stricter limits for expensive routes; values come from env (`rateLimit.tiers`). */
export type ThrottleTier = keyof AppConfig['rateLimit']['tiers'];

/**
 * Swaps the global throttle's limit/window on a route (or controller) for a
 * tier's — see AppThrottlerGuard. A tier instead of `@Throttle({ ... })`
 * because `@Throttle` takes its numbers when the class is declared, before
 * ConfigService has validated the env; the guard resolves the tier at request
 * time. The counter stays per route and per caller.
 */
export const ThrottleTier = (tier: ThrottleTier) => SetMetadata(THROTTLE_TIER_KEY, tier);
