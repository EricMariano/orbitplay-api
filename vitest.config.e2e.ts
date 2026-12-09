import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? 'postgres://orbitplay:orbitplay@localhost:5432/orbitplay_test';

// e2e tests: run serially against a dedicated test Postgres. globalSetup
// migrates the test database once before the suite.
export default defineConfig({
  test: {
    globals: true,
    root: './',
    include: ['test/**/*.e2e-spec.ts'],
    environment: 'node',
    globalSetup: ['test/setup-e2e.ts'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 60000,
    // Point the app at the separate test database and mark the env as test.
    // Other required vars (JWT secrets, storage, etc.) still come from .env,
    // which @nestjs/config loads without overriding these.
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl,
      // Fixed JWT iss/aud (B-11): set on sign, required on verify. Pinned here
      // so the e2e suite doesn't depend on them being present in a local .env.
      JWT_ISSUER: 'orbitplay-api',
      JWT_AUDIENCE: 'orbitplay-web',
      // B-01: dedicated play-token key, distinct from the JWT secrets in .env.
      // Set here so the suite doesn't depend on a freshly added .env line.
      BUILD_PLAY_TOKEN_SECRET: 'e2e-play-token-secret-distinct',
      // Higher limit so multi-login functional specs don't trip the throttle;
      // the dedicated ratelimit spec still exceeds it to prove the 429.
      AUTH_THROTTLE_LIMIT: '20',
      AUTH_THROTTLE_TTL: '60',
      // Low enough that the chat spec can prove the 429 in a few requests, with
      // a window long enough that it can't quietly roll over mid-assertion.
      CHAT_MESSAGE_THROTTLE_LIMIT: '15',
      CHAT_MESSAGE_THROTTLE_TTL: '60',
      // Global throttle (M-02): every spec calls from 127.0.0.1 and polls some
      // routes (build status, …), so the general limits sit far above what a
      // spec spends in a window. The ones global-ratelimit.e2e-spec.ts trips
      // stay low: export (5) and refresh (50 — auth.e2e refreshes ~20 times).
      API_THROTTLE_TTL: '60',
      API_THROTTLE_LIMIT: '1000',
      UPLOAD_URL_THROTTLE_TTL: '60',
      UPLOAD_URL_THROTTLE_LIMIT: '200',
      REPORT_EXPORT_THROTTLE_TTL: '60',
      REPORT_EXPORT_THROTTLE_LIMIT: '5',
      PLAY_THROTTLE_TTL: '60',
      PLAY_THROTTLE_LIMIT: '1000',
      AUTH_REFRESH_THROTTLE_TTL: '60',
      AUTH_REFRESH_THROTTLE_LIMIT: '50',
      HEALTH_THROTTLE_TTL: '60',
      HEALTH_THROTTLE_LIMIT: '1000',
      // Login backoff (M-06): same shape as production. Every app starts with
      // no failures counted (createE2EApp clears them, like the throttle keys).
      LOGIN_BACKOFF_THRESHOLD: '5',
      LOGIN_BACKOFF_BASE_SECONDS: '2',
      LOGIN_BACKOFF_MAX_SECONDS: '900',
      LOGIN_BACKOFF_WINDOW_SECONDS: '3600',
    },
  },
  plugins: [swc.vite()],
});
