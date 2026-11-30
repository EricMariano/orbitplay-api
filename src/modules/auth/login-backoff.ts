import type { AppConfig } from '../../config/configuration';

export type LoginBackoffConfig = AppConfig['loginBackoff'];

/** Every Redis key of the login backoff starts with this (e2e clears them per app). */
export const LOGIN_BACKOFF_KEY_PREFIX = 'login-backoff:';

/**
 * The pair a login failure is counted against. The e-mail is normalized the
 * same way as the old per-e-mail counter (`login:id:<email>`), so varying
 * case or spaces lands on the same key. An IP never contains `|`.
 */
export function loginBackoffPair(email: string, ip: string | undefined): string {
  return `${email.trim().toLowerCase()}|${ip ?? 'unknown'}`;
}

/** Consecutive failures of a pair, forgotten `windowSeconds` after the last one. */
export function loginFailuresKey(pair: string): string {
  return `${LOGIN_BACKOFF_KEY_PREFIX}fail:${pair}`;
}

/** Present (with a TTL) while the pair has to wait before trying again. */
export function loginWaitKey(pair: string): string {
  return `${LOGIN_BACKOFF_KEY_PREFIX}wait:${pair}`;
}

/**
 * Seconds a pair waits after its `failures`-th consecutive failure: nothing
 * below `threshold`, then `baseSeconds`, doubling at each further failure,
 * capped at `maxSeconds`.
 */
export function loginBackoffSeconds(
  failures: number,
  { threshold, baseSeconds, maxSeconds }: LoginBackoffConfig,
): number {
  if (failures < threshold) return 0;
  return Math.min(baseSeconds * 2 ** (failures - threshold), maxSeconds);
}
