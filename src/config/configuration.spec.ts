import { describe, expect, it } from 'vitest';
import { buildConfig } from './configuration';
import { validateEnv } from './env.schema';

const baseEnv = {
  NODE_ENV: 'development',
  PORT: '3000',
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'a',
  JWT_REFRESH_SECRET: 'b',
  BUILD_PLAY_TOKEN_SECRET: 'p',
  ACCESS_TOKEN_TTL: '15m',
  REFRESH_TOKEN_TTL: '30d',
  JWT_ISSUER: 'orbitplay-api',
  JWT_AUDIENCE: 'orbitplay-web',
  STORAGE_ENDPOINT: 'http://localhost:9000',
  STORAGE_BUCKET: 'bucket',
  STORAGE_ACCESS_KEY: 'k',
  STORAGE_SECRET_KEY: 's',
  STORAGE_FORCE_PATH_STYLE: 'true',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  MAIL_FROM: 'no-reply@orbitplay.dev',
  WEB_ORIGIN: 'http://localhost:5173',
  AUTH_THROTTLE_TTL: '60',
  AUTH_THROTTLE_LIMIT: '5',
  AUTH_AVAILABILITY_THROTTLE_TTL: '60',
  AUTH_AVAILABILITY_THROTTLE_LIMIT: '3',
  PASSWORD_RESET_TTL: '1h',
  CHAT_MESSAGE_THROTTLE_TTL: '10',
  CHAT_MESSAGE_THROTTLE_LIMIT: '10',
  BUILD_VALIDATE_CONCURRENCY: '1',
  API_THROTTLE_TTL: '60',
  API_THROTTLE_LIMIT: '300',
  UPLOAD_URL_THROTTLE_TTL: '60',
  UPLOAD_URL_THROTTLE_LIMIT: '60',
  REPORT_EXPORT_THROTTLE_TTL: '60',
  REPORT_EXPORT_THROTTLE_LIMIT: '5',
  PLAY_THROTTLE_TTL: '60',
  PLAY_THROTTLE_LIMIT: '240',
  AUTH_REFRESH_THROTTLE_TTL: '60',
  AUTH_REFRESH_THROTTLE_LIMIT: '20',
  HEALTH_THROTTLE_TTL: '60',
  HEALTH_THROTTLE_LIMIT: '600',
  LOGIN_BACKOFF_THRESHOLD: '5',
  LOGIN_BACKOFF_BASE_SECONDS: '2',
  LOGIN_BACKOFF_MAX_SECONDS: '900',
  LOGIN_BACKOFF_WINDOW_SECONDS: '3600',
};

describe('buildConfig — build validation concurrency', () => {
  it('exposes BUILD_VALIDATE_CONCURRENCY to the worker', () => {
    expect(buildConfig(validateEnv({ ...baseEnv })).builds.validateConcurrency).toBe(1);
    expect(
      buildConfig(validateEnv({ ...baseEnv, BUILD_VALIDATE_CONCURRENCY: '2' })).builds
        .validateConcurrency,
    ).toBe(2);
  });
});

describe('buildConfig — BUILD_MALWARE_SCAN_BYPASS', () => {
  it('is off unless explicitly enabled', () => {
    expect(buildConfig(validateEnv({ ...baseEnv })).builds.malwareScanBypass).toBe(false);
  });

  it('can be enabled outside production', () => {
    const env = validateEnv({ ...baseEnv, BUILD_MALWARE_SCAN_BYPASS: 'true' });
    expect(buildConfig(env).builds.malwareScanBypass).toBe(true);
  });

  it('refuses to boot with the bypass in production', () => {
    const env = validateEnv({
      ...baseEnv,
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'x'.repeat(40),
      JWT_REFRESH_SECRET: 'y'.repeat(40),
      BUILD_PLAY_TOKEN_SECRET: 'z'.repeat(40),
      BUILD_MALWARE_SCAN_BYPASS: 'true',
    });
    expect(() => buildConfig(env)).toThrow(/not allowed in production/);
  });
});

describe('buildConfig — clamd', () => {
  const prodEnv = {
    ...baseEnv,
    NODE_ENV: 'production',
    JWT_ACCESS_SECRET: 'x'.repeat(40),
    JWT_REFRESH_SECRET: 'y'.repeat(40),
    BUILD_PLAY_TOKEN_SECRET: 'z'.repeat(40),
  };

  it('defaults to localhost:3310 outside production', () => {
    expect(buildConfig(validateEnv({ ...baseEnv })).builds.clamd).toMatchObject({
      host: 'localhost',
      port: 3310,
      maxScanBytes: 1024 * 1024 * 1024,
    });
  });

  it('requires CLAMD_HOST in production', () => {
    expect(() => buildConfig(validateEnv({ ...prodEnv }))).toThrow(/CLAMD_HOST/);
    expect(buildConfig(validateEnv({ ...prodEnv, CLAMD_HOST: 'clamav' })).builds.clamd.host).toBe(
      'clamav',
    );
  });
});

describe('buildConfig — database pool', () => {
  it('defaults to the previous fixed pool (10 / 30s / no lifetime)', () => {
    expect(buildConfig(validateEnv({ ...baseEnv })).database.pool).toEqual({
      max: 10,
      idleTimeout: 30,
      maxLifetime: 0,
    });
  });

  it('passes configured pool values through', () => {
    const env = validateEnv({
      ...baseEnv,
      DATABASE_POOL_MAX: '25',
      DATABASE_POOL_IDLE_TIMEOUT: '45',
      DATABASE_POOL_MAX_LIFETIME: '1800',
    });
    expect(buildConfig(env).database.pool).toEqual({
      max: 25,
      idleTimeout: 45,
      maxLifetime: 1800,
    });
  });
});

describe('buildConfig — trust proxy', () => {
  it('trusts no proxy unless TRUST_PROXY says how many hops', () => {
    expect(buildConfig(validateEnv({ ...baseEnv })).http.trustProxy).toBe(false);
    expect(buildConfig(validateEnv({ ...baseEnv, TRUST_PROXY: '1' })).http.trustProxy).toBe(1);
  });
});
