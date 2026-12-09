import { z } from 'zod';

/**
 * Environment schema — the single source of truth for what the API needs to
 * boot. Every variable is REQUIRED — none of them carry a default. The app
 * validates process.env against this on boot (see configuration.ts) and fails
 * fast, pointing at the offending variable, instead of blowing up on the first
 * request or silently running with a wrong value.
 */
/** Split a comma-separated list, trimming blanks. */
export function splitList(input: string): string[] {
  return input
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

const isUrl = (value: string): boolean => z.string().url().safeParse(value).success;

/**
 * A duration like "15m", "30d" or "900s". The template literal type is a
 * subset of the `StringValue` from the `ms` package, so values validated here
 * can be handed to jsonwebtoken / @nestjs/jwt (`expiresIn`) without a cast.
 */
export type DurationString = `${number}${'ms' | 's' | 'm' | 'h' | 'd'}`;

const DURATION_PATTERN = /^(\d+)(ms|s|m|h|d)$/;

export function isDurationString(value: string): value is DurationString {
  return DURATION_PATTERN.test(value);
}

const durationString = z.custom<DurationString>(
  (value) => typeof value === 'string' && isDurationString(value),
  'must be a duration like "15m", "30d", "900s"',
);

const DURATION_UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * Milliseconds for a duration string already matched by `durationString`.
 * Kept here (not in configuration.ts) so the schema can reason about a
 * duration's size without a circular import; configuration.ts has its own
 * `durationToMs` for the richer config object.
 */
function durationToMsLocal(input: string): number {
  const match = DURATION_PATTERN.exec(input);
  if (!match) return NaN;
  return Number(match[1]) * DURATION_UNIT_MS[match[2]];
}

const MIN_PRODUCTION_SECRET_LENGTH = 32;

/** Longest access-token lifetime allowed in production (B-02). */
const MAX_PRODUCTION_ACCESS_TOKEN_MS = durationToMsLocal('15m');

/** Default root credential of the local MinIO (docker/compose.yml) — never valid in production. */
const DEV_STORAGE_CREDENTIAL = 'minioadmin';

/**
 * True when the connection string carries the throwaway dev credential shape
 * (see .env.example): no password, or a password equal to the user name.
 * A string that does not parse as a URL is left to the driver to reject.
 */
function hasWeakDatabaseCredentials(databaseUrl: string): boolean {
  try {
    const { username, password } = new URL(databaseUrl);
    return password === '' || password === username;
  } catch {
    return false;
  }
}

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().positive(),

    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

    /**
     * Postgres connection pool for the API process. All three are optional
     * with defaults that reproduce the previous hard-coded behaviour, so an
     * existing `.env` keeps booting unchanged (same pattern as `TRUST_PROXY`).
     *   - DATABASE_POOL_MAX: max connections in the pool (was a fixed 10).
     *   - DATABASE_POOL_IDLE_TIMEOUT: seconds an idle connection is kept before
     *     it is closed (was a fixed 30).
     *   - DATABASE_POOL_MAX_LIFETIME: seconds a connection may live before it is
     *     recycled, regardless of activity. `0` means no ceiling — the previous
     *     behaviour (postgres-js never force-recycled). A positive value caps
     *     how long a stale connection (e.g. after a failover) can linger.
     */
    DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
    DATABASE_POOL_IDLE_TIMEOUT: z.coerce.number().int().positive().default(30),
    DATABASE_POOL_MAX_LIFETIME: z.coerce.number().int().nonnegative().default(0),

    JWT_ACCESS_SECRET: z.string().min(1, 'JWT_ACCESS_SECRET is required'),
    JWT_REFRESH_SECRET: z.string().min(1, 'JWT_REFRESH_SECRET is required'),
    /**
     * HMAC key for the public web-build play token (`/builds/:id/play/...`).
     * Dedicated so rotating a JWT secret doesn't invalidate every live play
     * link, and leaking it can't touch sessions. Must differ from the JWT
     * secrets (checked below).
     */
    BUILD_PLAY_TOKEN_SECRET: z.string().min(1, 'BUILD_PLAY_TOKEN_SECRET is required'),
    ACCESS_TOKEN_TTL: durationString,
    REFRESH_TOKEN_TTL: durationString,

    /**
     * Fixed `iss`/`aud` claims, set on every token this API signs and required
     * on every token it verifies (access + refresh). Pinning them — alongside
     * the HS256 algorithm — means a token minted by another service or
     * environment that happens to share the secret is still rejected, instead
     * of relying on the shared secret alone.
     */
    JWT_ISSUER: z.string().min(1, 'JWT_ISSUER is required'),
    JWT_AUDIENCE: z.string().min(1, 'JWT_AUDIENCE is required'),

    STORAGE_ENDPOINT: z.string().url('STORAGE_ENDPOINT must be a URL'),
    STORAGE_BUCKET: z.string().min(1, 'STORAGE_BUCKET is required'),
    STORAGE_ACCESS_KEY: z.string().min(1, 'STORAGE_ACCESS_KEY is required'),
    STORAGE_SECRET_KEY: z.string().min(1, 'STORAGE_SECRET_KEY is required'),
    STORAGE_FORCE_PATH_STYLE: z.enum(['true', 'false']).transform((v) => v === 'true'),

    SMTP_HOST: z.string().min(1, 'SMTP_HOST is required'),
    SMTP_PORT: z.coerce.number().int().positive(),
    MAIL_FROM: z.string().min(1, 'MAIL_FROM is required'),

    /**
     * Comma-separated web front origins allowed by CORS (HTTP + Socket.IO).
     * The FIRST one is canonical: it's the base for links sent by e-mail.
     * Stays a string here (split in configuration.ts): @nestjs/config copies the
     * validated values back into process.env, which drops non-scalar values.
     */
    WEB_ORIGIN: z.string().refine((v) => {
      const origins = splitList(v);
      return origins.length > 0 && origins.every(isUrl);
    }, 'WEB_ORIGIN must be one or more comma-separated URLs'),

    AUTH_THROTTLE_TTL: z.coerce.number().int().positive(),
    AUTH_THROTTLE_LIMIT: z.coerce.number().int().positive(),

    /** Stricter IP throttle for signup email-availability checks (anti-enumeration). */
    AUTH_AVAILABILITY_THROTTLE_TTL: z.coerce.number().int().positive(),
    AUTH_AVAILABILITY_THROTTLE_LIMIT: z.coerce.number().int().positive(),

    /**
     * Global API throttle (every HTTP route without its own limit): at most
     * LIMIT requests per TTL seconds, counted per route and per caller — the
     * user id when authenticated, the IP otherwise.
     */
    API_THROTTLE_TTL: z.coerce.number().int().positive(),
    API_THROTTLE_LIMIT: z.coerce.number().int().positive(),
    /** Stricter tier for the upload-URL routes (build, game assets, session recordings). */
    UPLOAD_URL_THROTTLE_TTL: z.coerce.number().int().positive(),
    UPLOAD_URL_THROTTLE_LIMIT: z.coerce.number().int().positive(),
    /** Stricter tier for requesting a report export (each one enqueues a job). */
    REPORT_EXPORT_THROTTLE_TTL: z.coerce.number().int().positive(),
    REPORT_EXPORT_THROTTLE_LIMIT: z.coerce.number().int().positive(),
    /** Public web-build play route (per IP: the iframe sends no token). */
    PLAY_THROTTLE_TTL: z.coerce.number().int().positive(),
    PLAY_THROTTLE_LIMIT: z.coerce.number().int().positive(),
    /** POST /auth/refresh (per IP: it authenticates by cookie, not bearer). */
    AUTH_REFRESH_THROTTLE_TTL: z.coerce.number().int().positive(),
    AUTH_REFRESH_THROTTLE_LIMIT: z.coerce.number().int().positive(),
    /** /health and /health/ready (per IP) — loose enough for probes and monitoring. */
    HEALTH_THROTTLE_TTL: z.coerce.number().int().positive(),
    HEALTH_THROTTLE_LIMIT: z.coerce.number().int().positive(),

    /**
     * Login failures per (e-mail, IP): after THRESHOLD consecutive failures
     * the pair waits BASE seconds, doubling at each further failure up to
     * MAX. WINDOW is how long a failure is remembered without a new one.
     */
    LOGIN_BACKOFF_THRESHOLD: z.coerce.number().int().positive(),
    LOGIN_BACKOFF_BASE_SECONDS: z.coerce.number().int().positive(),
    LOGIN_BACKOFF_MAX_SECONDS: z.coerce.number().int().positive(),
    LOGIN_BACKOFF_WINDOW_SECONDS: z.coerce.number().int().positive(),

    /** Lifetime of a password-reset token (raw value lives only in the e-mail). */
    PASSWORD_RESET_TTL: durationString,

    /**
     * Express `trust proxy`: how many reverse proxies (load balancer, ingress)
     * sit in front of the API, so `req.ip` — the per-IP login throttle and the
     * audit log — is the client's address from `X-Forwarded-For`, not the
     * proxy's. `false` (default) trusts no header: right when the API is
     * exposed directly, since a client could otherwise spoof its IP. `true`
     * ("trust every hop") is refused for the same reason — give the count.
     * Optional with a safe default, like `BUILD_MALWARE_SCAN_BYPASS`, so an
     * existing `.env` keeps booting.
     */
    TRUST_PROXY: z
      .string()
      .trim()
      .regex(/^(false|\d+)$/, 'TRUST_PROXY must be "false" or a hop count like 1')
      .default('false')
      .transform((v) => (v === 'false' || Number(v) === 0 ? false : Number(v))),

    /** Flood control for chat messages: at most LIMIT per TTL seconds, per user. */
    CHAT_MESSAGE_THROTTLE_TTL: z.coerce.number().int().positive(),
    CHAT_MESSAGE_THROTTLE_LIMIT: z.coerce.number().int().positive(),

    /**
     * How many `build.validate` jobs one worker process runs at once. Each one
     * streams the build, unpacks web zips and waits on ClamAV, so memory and
     * CPU grow with this number — keep it low.
     */
    BUILD_VALIDATE_CONCURRENCY: z.coerce.number().int().positive(),

    /**
     * Dev-only: mark the build malware scan as skipped instead of failing it
     * (no scanner is integrated yet). Refused in production by `buildConfig`.
     */
    BUILD_MALWARE_SCAN_BYPASS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),

    /** ClamAV daemon (clamd) used by the build validation worker. Host is mandatory in production. */
    CLAMD_HOST: z.string().min(1).optional(),
    CLAMD_PORT: z.coerce.number().int().positive().default(3310),
    /** Socket inactivity timeout while scanning (clamd is silent during the post-upload scan). */
    CLAMD_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
    /** Largest object sent to clamd; bigger ones fail as unscannable. Must match clamd's own limits. */
    CLAMD_MAX_SCAN_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(1024 * 1024 * 1024),
  })
  .superRefine((env, ctx) => {
    // Distinct secrets: with a shared one a refresh token would verify as an
    // access token.
    if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_REFRESH_SECRET'],
        message: 'JWT_REFRESH_SECRET must differ from JWT_ACCESS_SECRET',
      });
    }

    // B-01: the play token is its own key. Sharing it with a JWT secret ties
    // a play link's lifetime to a JWT rotation and spreads the blast radius of
    // a leak to the sessions.
    if (
      env.BUILD_PLAY_TOKEN_SECRET === env.JWT_ACCESS_SECRET ||
      env.BUILD_PLAY_TOKEN_SECRET === env.JWT_REFRESH_SECRET
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['BUILD_PLAY_TOKEN_SECRET'],
        message:
          'BUILD_PLAY_TOKEN_SECRET must differ from JWT_ACCESS_SECRET and JWT_REFRESH_SECRET',
      });
    }

    // B-02: an access token lives on until it expires (revocation aside), so a
    // long TTL keeps a stale role/membership alive. Capped in production; dev
    // and test stay permissive.
    if (env.NODE_ENV === 'production') {
      const accessTtlMs = durationToMsLocal(env.ACCESS_TOKEN_TTL);
      if (accessTtlMs > MAX_PRODUCTION_ACCESS_TOKEN_MS) {
        ctx.addIssue({
          code: 'custom',
          path: ['ACCESS_TOKEN_TTL'],
          message: 'ACCESS_TOKEN_TTL must not exceed 15m in production',
        });
      }
    }

    // The failure count must outlive the longest wait: otherwise it expires
    // during the backoff and the next attempt starts over with no delay.
    if (env.LOGIN_BACKOFF_BASE_SECONDS > env.LOGIN_BACKOFF_MAX_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['LOGIN_BACKOFF_BASE_SECONDS'],
        message: 'LOGIN_BACKOFF_BASE_SECONDS must not exceed LOGIN_BACKOFF_MAX_SECONDS',
      });
    }
    if (env.LOGIN_BACKOFF_WINDOW_SECONDS <= env.LOGIN_BACKOFF_MAX_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['LOGIN_BACKOFF_WINDOW_SECONDS'],
        message: 'LOGIN_BACKOFF_WINDOW_SECONDS must be greater than LOGIN_BACKOFF_MAX_SECONDS',
      });
    }

    // Dev throwaway values (see .env.example) stay valid outside production.
    if (env.NODE_ENV !== 'production') return;
    for (const name of [
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'BUILD_PLAY_TOKEN_SECRET',
    ] as const) {
      const value = env[name];
      if (value.length < MIN_PRODUCTION_SECRET_LENGTH || /change-me/i.test(value)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: `${name} must be a random secret of at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`,
        });
      }
    }

    // The JWT secrets are not the only dev throwaways in .env.example: booting
    // production with the MinIO / Postgres defaults would expose the bucket and
    // the database to anyone who knows the (public) example values.
    for (const name of ['STORAGE_ACCESS_KEY', 'STORAGE_SECRET_KEY'] as const) {
      if (env[name] === DEV_STORAGE_CREDENTIAL) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: `${name} must not be the dev default "${DEV_STORAGE_CREDENTIAL}" in production`,
        });
      }
    }
    if (hasWeakDatabaseCredentials(env.DATABASE_URL)) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message:
          'DATABASE_URL must carry a real password (not empty and not equal to the user name) in production',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Parse & validate raw env. Throws a readable, multi-line error naming every
 * missing/invalid variable. Used as the ConfigModule `validate` hook so the
 * failure happens at boot.
 */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(
      `Invalid environment configuration. Fix your .env (see .env.example):\n${issues}`,
    );
  }
  return result.data;
}
