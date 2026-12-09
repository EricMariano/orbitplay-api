/**
 * Detects a Postgres unique-violation (SQLSTATE 23505) on a SPECIFIC named
 * constraint/index, so a caller can turn exactly that race into a 409 — and
 * nothing else.
 *
 * Why a shared helper (B-14 / ORB-193): this check was copied across ~7
 * modules and the copies had diverged. Some matched any 23505 regardless of
 * which constraint fired, which can turn an UNRELATED unique violation into a
 * misleading 409. Requiring the expected constraint name makes every call site
 * match only its own collision.
 *
 * Why the `cause` walk: Drizzle wraps the driver error in a `DrizzleQueryError`
 * whose own `.code` is `undefined`; the real `PostgresError` (with `.code` and
 * `.constraint_name`) sits on `.cause` (DECISIONS.md §3). We therefore inspect
 * both the error and its cause chain.
 *
 * Why three ways to match the constraint: postgres-js exposes it as
 * `constraint_name`; some wrappers surface it as `constraint`; as a last
 * resort the driver message embeds it in quotes (… unique constraint "name").
 */
const UNIQUE_VIOLATION_CODE = '23505';
const MAX_CAUSE_DEPTH = 5;

interface PgLikeError {
  code?: string;
  constraint_name?: string;
  constraint?: string;
  message?: string;
}

export function isUniqueViolation(error: unknown, constraint: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth++) {
    if (current && typeof current === 'object') {
      const e = current as PgLikeError;
      if (e.code === UNIQUE_VIOLATION_CODE) {
        if (e.constraint_name === constraint || e.constraint === constraint) return true;
        if (typeof e.message === 'string' && e.message.includes(`"${constraint}"`)) return true;
      }
    }
    current = (current as { cause?: unknown } | null)?.cause;
  }
  return false;
}
