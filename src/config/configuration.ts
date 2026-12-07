import { splitList, validateEnv, type Env } from './env.schema';

/**
 * Convert a duration string ("15m", "30d", "900s", "500ms") into milliseconds.
 * Kept tiny and local so we don't pull in an extra dependency for it.
 */
export function durationToMs(input: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(input);
  if (!match) throw new Error(`Invalid duration: ${input}`);
  const value = Number(match[1]);
  const unit = match[2];
  const factors: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  return value * factors[unit];
}

/**
 * The typed, structured configuration object derived from the validated env.
 * Registered under the ConfigService so the rest of the app never touches
 * process.env directly.
 */
export function buildConfig(env: Env) {
  if (env.BUILD_MALWARE_SCAN_BYPASS && env.NODE_ENV === 'production') {
    throw new Error('BUILD_MALWARE_SCAN_BYPASS=true is not allowed in production');
  }
  if (env.NODE_ENV === 'production' && !env.CLAMD_HOST) {
    throw new Error('CLAMD_HOST is required in production (build malware scanning)');
  }
  const webOrigins = splitList(env.WEB_ORIGIN);
  return {
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    port: env.PORT,
    http: {
      /** Express `trust proxy`: hops in front of the API, or false to ignore X-Forwarded-For. */
      trustProxy: env.TRUST_PROXY,
    },
    database: {
      url: env.DATABASE_URL,
      pool: {
        /** Max connections in the API pool. */
        max: env.DATABASE_POOL_MAX,
        /** Seconds an idle connection is kept before being closed. */
        idleTimeout: env.DATABASE_POOL_IDLE_TIMEOUT,
        /** Seconds a connection may live before it is recycled; 0 = no ceiling. */
        maxLifetime: env.DATABASE_POOL_MAX_LIFETIME,
      },
    },
    redis: {
      url: env.REDIS_URL,
    },
    jwt: {
      accessSecret: env.JWT_ACCESS_SECRET,
      refreshSecret: env.JWT_REFRESH_SECRET,
      accessTtl: env.ACCESS_TOKEN_TTL,
      refreshTtl: env.REFRESH_TOKEN_TTL,
      refreshTtlMs: durationToMs(env.REFRESH_TOKEN_TTL),
      /** Fixed iss/aud set on sign and required on verify (access + refresh). */
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    },
    storage: {
      endpoint: env.STORAGE_ENDPOINT,
      bucket: env.STORAGE_BUCKET,
      accessKey: env.STORAGE_ACCESS_KEY,
      secretKey: env.STORAGE_SECRET_KEY,
      forcePathStyle: env.STORAGE_FORCE_PATH_STYLE,
    },
    mail: {
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      from: env.MAIL_FROM,
    },
    web: {
      /** Canonical front origin — base for links in e-mails. */
      origin: webOrigins[0],
      /** Every front origin CORS accepts. */
      allowedOrigins: webOrigins,
    },
    authThrottle: {
      ttl: env.AUTH_THROTTLE_TTL,
      limit: env.AUTH_THROTTLE_LIMIT,
      availabilityTtl: env.AUTH_AVAILABILITY_THROTTLE_TTL,
      availabilityLimit: env.AUTH_AVAILABILITY_THROTTLE_LIMIT,
    },
    /** Global throttle and its stricter per-route tiers (ttl in seconds). */
    rateLimit: {
      global: { ttl: env.API_THROTTLE_TTL, limit: env.API_THROTTLE_LIMIT },
      tiers: {
        upload: { ttl: env.UPLOAD_URL_THROTTLE_TTL, limit: env.UPLOAD_URL_THROTTLE_LIMIT },
        export: { ttl: env.REPORT_EXPORT_THROTTLE_TTL, limit: env.REPORT_EXPORT_THROTTLE_LIMIT },
        play: { ttl: env.PLAY_THROTTLE_TTL, limit: env.PLAY_THROTTLE_LIMIT },
        refresh: { ttl: env.AUTH_REFRESH_THROTTLE_TTL, limit: env.AUTH_REFRESH_THROTTLE_LIMIT },
        health: { ttl: env.HEALTH_THROTTLE_TTL, limit: env.HEALTH_THROTTLE_LIMIT },
      },
    },
    /** Progressive delay after failed logins, per (e-mail, IP) pair (seconds). */
    loginBackoff: {
      threshold: env.LOGIN_BACKOFF_THRESHOLD,
      baseSeconds: env.LOGIN_BACKOFF_BASE_SECONDS,
      maxSeconds: env.LOGIN_BACKOFF_MAX_SECONDS,
      windowSeconds: env.LOGIN_BACKOFF_WINDOW_SECONDS,
    },
    auth: {
      passwordResetTtl: env.PASSWORD_RESET_TTL,
      passwordResetTtlMs: durationToMs(env.PASSWORD_RESET_TTL),
    },
    chat: {
      messageThrottleTtl: env.CHAT_MESSAGE_THROTTLE_TTL,
      messageThrottleLimit: env.CHAT_MESSAGE_THROTTLE_LIMIT,
    },
    builds: {
      /** Dedicated HMAC key for the public web-build play token (B-01). */
      playTokenSecret: env.BUILD_PLAY_TOKEN_SECRET,
      /** `build.validate` jobs one worker process runs at once. */
      validateConcurrency: env.BUILD_VALIDATE_CONCURRENCY,
      malwareScanBypass: env.BUILD_MALWARE_SCAN_BYPASS,
      clamd: {
        host: env.CLAMD_HOST ?? 'localhost',
        port: env.CLAMD_PORT,
        timeoutMs: env.CLAMD_TIMEOUT_MS,
        maxScanBytes: env.CLAMD_MAX_SCAN_BYTES,
      },
    },
  };
}

export type AppConfig = ReturnType<typeof buildConfig>;

/**
 * ConfigModule `load` factory: validate env and expose the nested config so the
 * app reads config.get('jwt.accessSecret') etc., never process.env directly.
 */
export function loadConfiguration(): AppConfig {
  return buildConfig(validateEnv(process.env));
}
