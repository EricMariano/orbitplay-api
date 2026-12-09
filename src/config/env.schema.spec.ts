import { describe, expect, it } from 'vitest';
import { splitList, validateEnv } from './env.schema';

const validEnv = {
  NODE_ENV: 'test',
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

describe('validateEnv', () => {
  it('accepts a complete environment and coerces/transforms values', () => {
    const env = validateEnv({ ...validEnv });
    expect(env.PORT).toBe(3000);
    expect(env.SMTP_PORT).toBe(1025);
    expect(env.ACCESS_TOKEN_TTL).toBe('15m');
    expect(env.PASSWORD_RESET_TTL).toBe('1h');
    expect(env.STORAGE_FORCE_PATH_STYLE).toBe(true);
    expect(env.AUTH_THROTTLE_LIMIT).toBe(5);
    expect(env.CHAT_MESSAGE_THROTTLE_LIMIT).toBe(10);
  });

  it('fails fast and names the missing variable', () => {
    const missing: Partial<typeof validEnv> = { ...validEnv };
    delete missing.JWT_ACCESS_SECRET;
    expect(() => validateEnv(missing)).toThrowError(/JWT_ACCESS_SECRET/);
  });

  it('rejects identical access and refresh secrets', () => {
    expect(() =>
      validateEnv({ ...validEnv, JWT_ACCESS_SECRET: 'same', JWT_REFRESH_SECRET: 'same' }),
    ).toThrowError(/JWT_REFRESH_SECRET must differ/);
  });

  // B-01: the play token must have its own key.
  describe('BUILD_PLAY_TOKEN_SECRET', () => {
    it('fails fast and names the variable when missing', () => {
      const missing: Partial<typeof validEnv> = { ...validEnv };
      delete missing.BUILD_PLAY_TOKEN_SECRET;
      expect(() => validateEnv(missing)).toThrowError(/BUILD_PLAY_TOKEN_SECRET/);
    });

    it('rejects a play secret equal to the access or refresh JWT secret', () => {
      expect(() =>
        validateEnv({ ...validEnv, BUILD_PLAY_TOKEN_SECRET: validEnv.JWT_ACCESS_SECRET }),
      ).toThrowError(/BUILD_PLAY_TOKEN_SECRET must differ/);
      expect(() =>
        validateEnv({ ...validEnv, BUILD_PLAY_TOKEN_SECRET: validEnv.JWT_REFRESH_SECRET }),
      ).toThrowError(/BUILD_PLAY_TOKEN_SECRET must differ/);
    });

    it('requires a long random play secret in production only', () => {
      const prod = {
        ...validEnv,
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'x'.repeat(40),
        JWT_REFRESH_SECRET: 'y'.repeat(40),
      };
      expect(() => validateEnv({ ...prod, BUILD_PLAY_TOKEN_SECRET: 'p' })).toThrowError(
        /BUILD_PLAY_TOKEN_SECRET/,
      );
      expect(() => validateEnv({ ...prod, BUILD_PLAY_TOKEN_SECRET: 'z'.repeat(40) })).not.toThrow();
      // Same short value stays valid outside production.
      expect(() => validateEnv({ ...validEnv, BUILD_PLAY_TOKEN_SECRET: 'p' })).not.toThrow();
    });
  });

  // B-02: production caps the access-token lifetime.
  describe('ACCESS_TOKEN_TTL', () => {
    const prod = {
      ...validEnv,
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'x'.repeat(40),
      JWT_REFRESH_SECRET: 'y'.repeat(40),
      BUILD_PLAY_TOKEN_SECRET: 'z'.repeat(40),
    };

    it('rejects a TTL above 15m in production', () => {
      expect(() => validateEnv({ ...prod, ACCESS_TOKEN_TTL: '365d' })).toThrowError(
        /ACCESS_TOKEN_TTL must not exceed 15m/,
      );
      expect(() => validateEnv({ ...prod, ACCESS_TOKEN_TTL: '16m' })).toThrowError(
        /ACCESS_TOKEN_TTL/,
      );
    });

    it('accepts 15m (and below) in production', () => {
      expect(() => validateEnv({ ...prod, ACCESS_TOKEN_TTL: '15m' })).not.toThrow();
      expect(() => validateEnv({ ...prod, ACCESS_TOKEN_TTL: '900s' })).not.toThrow();
    });

    it('stays permissive outside production', () => {
      expect(() => validateEnv({ ...validEnv, ACCESS_TOKEN_TTL: '365d' })).not.toThrow();
    });
  });

  it('requires long random JWT secrets in production only', () => {
    const strong = {
      JWT_ACCESS_SECRET: 'x'.repeat(40),
      JWT_REFRESH_SECRET: 'y'.repeat(40),
      BUILD_PLAY_TOKEN_SECRET: 'z'.repeat(40),
    };
    expect(() => validateEnv({ ...validEnv, NODE_ENV: 'production' })).toThrowError(
      /at least 32 characters/,
    );
    expect(() =>
      validateEnv({
        ...validEnv,
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'dev-access-secret-change-me-please-123456',
        JWT_REFRESH_SECRET: strong.JWT_REFRESH_SECRET,
      }),
    ).toThrowError(/JWT_ACCESS_SECRET/);
    expect(() => validateEnv({ ...validEnv, NODE_ENV: 'production', ...strong })).not.toThrow();
    expect(() => validateEnv({ ...validEnv, NODE_ENV: 'development' })).not.toThrow();
  });

  it('rejects the dev MinIO and Postgres credentials in production only', () => {
    const prod = {
      ...validEnv,
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'x'.repeat(40),
      JWT_REFRESH_SECRET: 'y'.repeat(40),
      BUILD_PLAY_TOKEN_SECRET: 'z'.repeat(40),
    };
    expect(() => validateEnv({ ...prod, STORAGE_ACCESS_KEY: 'minioadmin' })).toThrowError(
      /STORAGE_ACCESS_KEY/,
    );
    expect(() => validateEnv({ ...prod, STORAGE_SECRET_KEY: 'minioadmin' })).toThrowError(
      /STORAGE_SECRET_KEY/,
    );
    expect(() =>
      validateEnv({ ...prod, DATABASE_URL: 'postgres://orbitplay:orbitplay@db:5432/orbitplay' }),
    ).toThrowError(/DATABASE_URL/);
    expect(() =>
      validateEnv({ ...prod, DATABASE_URL: 'postgres://orbitplay@db:5432/orbitplay' }),
    ).toThrowError(/DATABASE_URL/);
    expect(() =>
      validateEnv({ ...prod, DATABASE_URL: 'postgres://orbitplay:s3cr3t-Pw@db:5432/orbitplay' }),
    ).not.toThrow();

    // Same values stay valid outside production (they are the documented dev setup).
    expect(() =>
      validateEnv({
        ...validEnv,
        STORAGE_ACCESS_KEY: 'minioadmin',
        STORAGE_SECRET_KEY: 'minioadmin',
        DATABASE_URL: 'postgres://orbitplay:orbitplay@localhost:5432/orbitplay',
      }),
    ).not.toThrow();
  });

  it('accepts a comma-separated WEB_ORIGIN list', () => {
    const env = validateEnv({
      ...validEnv,
      WEB_ORIGIN: 'http://localhost:5173, http://localhost:5199',
    });
    expect(splitList(env.WEB_ORIGIN)).toEqual(['http://localhost:5173', 'http://localhost:5199']);
  });

  it('rejects a WEB_ORIGIN entry that is not a URL', () => {
    expect(() =>
      validateEnv({ ...validEnv, WEB_ORIGIN: 'http://localhost:5173,nope' }),
    ).toThrowError(/WEB_ORIGIN/);
  });

  it.each(['0', '-1', '1.5', 'two'])('rejects BUILD_VALIDATE_CONCURRENCY=%s', (value) => {
    expect(() => validateEnv({ ...validEnv, BUILD_VALIDATE_CONCURRENCY: value })).toThrowError(
      /BUILD_VALIDATE_CONCURRENCY/,
    );
  });

  it('rejects an invalid duration format', () => {
    expect(() => validateEnv({ ...validEnv, ACCESS_TOKEN_TTL: '15minutes' })).toThrowError(
      /ACCESS_TOKEN_TTL/,
    );
    expect(() => validateEnv({ ...validEnv, REFRESH_TOKEN_TTL: '15 minutes' })).toThrowError(
      /REFRESH_TOKEN_TTL/,
    );
  });

  it('keeps a valid duration as the same string (handed to jsonwebtoken as expiresIn)', () => {
    expect(validateEnv({ ...validEnv, ACCESS_TOKEN_TTL: '900s' }).ACCESS_TOKEN_TTL).toBe('900s');
  });

  describe('TRUST_PROXY', () => {
    it('defaults to not trusting any proxy, so an existing .env keeps booting', () => {
      expect(validateEnv({ ...validEnv }).TRUST_PROXY).toBe(false);
      expect(validateEnv({ ...validEnv, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
      expect(validateEnv({ ...validEnv, TRUST_PROXY: '0' }).TRUST_PROXY).toBe(false);
    });

    it('takes a hop count', () => {
      expect(validateEnv({ ...validEnv, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
      expect(validateEnv({ ...validEnv, TRUST_PROXY: ' 2 ' }).TRUST_PROXY).toBe(2);
    });

    it.each(['true', 'yes', '-1', '1.5', 'loopback'])(
      'rejects %s (trusting every hop would let a client spoof its IP)',
      (value) => {
        expect(() => validateEnv({ ...validEnv, TRUST_PROXY: value })).toThrowError(/TRUST_PROXY/);
      },
    );
  });

  describe('DATABASE_POOL_*', () => {
    it('defaults to the previous hard-coded pool so an existing .env keeps booting', () => {
      const env = validateEnv({ ...validEnv });
      expect(env.DATABASE_POOL_MAX).toBe(10);
      expect(env.DATABASE_POOL_IDLE_TIMEOUT).toBe(30);
      expect(env.DATABASE_POOL_MAX_LIFETIME).toBe(0);
    });

    it('coerces configured values', () => {
      const env = validateEnv({
        ...validEnv,
        DATABASE_POOL_MAX: '25',
        DATABASE_POOL_IDLE_TIMEOUT: '60',
        DATABASE_POOL_MAX_LIFETIME: '1800',
      });
      expect(env.DATABASE_POOL_MAX).toBe(25);
      expect(env.DATABASE_POOL_IDLE_TIMEOUT).toBe(60);
      expect(env.DATABASE_POOL_MAX_LIFETIME).toBe(1800);
    });

    it.each(['0', '-1', '1.5', 'ten'])('rejects DATABASE_POOL_MAX=%s', (value) => {
      expect(() => validateEnv({ ...validEnv, DATABASE_POOL_MAX: value })).toThrowError(
        /DATABASE_POOL_MAX/,
      );
    });

    it('accepts DATABASE_POOL_MAX_LIFETIME=0 (no ceiling) but rejects a negative value', () => {
      expect(
        validateEnv({ ...validEnv, DATABASE_POOL_MAX_LIFETIME: '0' }).DATABASE_POOL_MAX_LIFETIME,
      ).toBe(0);
      expect(() => validateEnv({ ...validEnv, DATABASE_POOL_MAX_LIFETIME: '-1' })).toThrowError(
        /DATABASE_POOL_MAX_LIFETIME/,
      );
    });
  });

  describe('LOGIN_BACKOFF_*', () => {
    it('rejects a base delay above the cap', () => {
      expect(() =>
        validateEnv({
          ...validEnv,
          LOGIN_BACKOFF_BASE_SECONDS: '901',
          LOGIN_BACKOFF_WINDOW_SECONDS: '3600',
        }),
      ).toThrowError(/LOGIN_BACKOFF_BASE_SECONDS/);
    });

    it('requires the failure window to outlast the longest wait', () => {
      expect(() => validateEnv({ ...validEnv, LOGIN_BACKOFF_WINDOW_SECONDS: '900' })).toThrowError(
        /LOGIN_BACKOFF_WINDOW_SECONDS/,
      );
      expect(() => validateEnv({ ...validEnv, LOGIN_BACKOFF_WINDOW_SECONDS: '901' })).not.toThrow();
    });
  });

  // CFG-01 regression: every variable documented in .env.example is required.
  // None of them may carry a silent Zod default — deleting one must fail boot
  // naming that exact variable, never fall back unnoticed.
  const requiredVars = Object.keys(validEnv) as (keyof typeof validEnv)[];

  it.each(requiredVars)('fails fast when %s is missing', (key) => {
    const missing: Partial<typeof validEnv> = { ...validEnv };
    delete missing[key];
    expect(() => validateEnv(missing)).toThrowError(new RegExp(key));
  });
});
