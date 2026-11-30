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

const durationString = z
  .string()
  .regex(/^\d+(ms|s|m|h|d)$/, 'must be a duration like "15m", "30d", "900s"');

const MIN_PRODUCTION_SECRET_LENGTH = 32;

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().positive(),

    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

    JWT_ACCESS_SECRET: z.string().min(1, 'JWT_ACCESS_SECRET is required'),
    JWT_REFRESH_SECRET: z.string().min(1, 'JWT_REFRESH_SECRET is required'),
    ACCESS_TOKEN_TTL: durationString,
    REFRESH_TOKEN_TTL: durationString,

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

    // Dev throwaway values (see .env.example) stay valid outside production.
    if (env.NODE_ENV !== 'production') return;
    for (const name of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const) {
      const value = env[name];
      if (value.length < MIN_PRODUCTION_SECRET_LENGTH || /change-me/i.test(value)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: `${name} must be a random secret of at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`,
        });
      }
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
