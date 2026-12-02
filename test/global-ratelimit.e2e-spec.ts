import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED_EMAILS } from '../src/infra/database/seed';
import { SEED_PASSWORD } from './helpers/seed-credentials';
import { createE2EApp } from './helpers/e2e-app';

async function bearer(app: INestApplication, email: string): Promise<string> {
  const res = await request(app.getHttpServer())
    .post('/auth/login')
    .send({ email, password: SEED_PASSWORD });
  return res.body.accessToken as string;
}

/**
 * M-02: global throttle, counted per route and per caller — `user:<id>` with
 * a token, `ip:<ip>` without. Limits from vitest.config.e2e.ts: report export
 * 5/60s, auth refresh 50/60s. The app trusts one proxy hop so each request
 * can claim its client IP through X-Forwarded-For, as behind a load balancer.
 */
describe('Global rate limit (e2e)', () => {
  const EXPORT_LIMIT = Number(process.env.REPORT_EXPORT_THROTTLE_LIMIT);
  const REFRESH_LIMIT = Number(process.env.AUTH_REFRESH_THROTTLE_LIMIT);

  let app: INestApplication;
  let studioToken: string;
  let adminToken: string;

  beforeAll(async () => {
    app = await createE2EApp();
    (app.getHttpAdapter().getInstance() as { set(name: string, value: unknown): void }).set(
      'trust proxy',
      1,
    );
    studioToken = await bearer(app, SEED_EMAILS.studio);
    adminToken = await bearer(app, SEED_EMAILS.admin);
  });

  afterAll(async () => {
    await app.close();
  });

  /** A test id no org owns: 404 until the limit, which runs before the handler. */
  const exportUrl = `/tests/${randomUUID()}/report/exports`;
  const requestExport = (token: string, ip: string) =>
    request(app.getHttpServer())
      .post(exportUrl)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', ip)
      .send({ format: 'csv' });

  it('429s an expensive route past its own limit, with the error envelope and Retry-After', async () => {
    for (let i = 0; i < EXPORT_LIMIT; i++) {
      const res = await requestExport(studioToken, '203.0.113.1');
      expect(res.status).toBe(404);
    }

    const over = await requestExport(studioToken, '203.0.113.1');
    expect(over.status).toBe(429);
    expect(over.body).toMatchObject({ statusCode: 429, code: 'TOO_MANY_REQUESTS' });
    expect(over.body.requestId).toBeTypeOf('string');
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('keys an authenticated caller by user: a new IP does not reset it, another user is not affected', async () => {
    // Same user (exhausted above) from another IP: still limited.
    const sameUser = await requestExport(studioToken, '198.51.100.7');
    expect(sameUser.status).toBe(429);

    // Another user from the very IP that was limited: its own fresh budget.
    const otherUser = await requestExport(adminToken, '203.0.113.1');
    expect(otherUser.status).toBe(404);
    expect(otherUser.headers['x-ratelimit-remaining-global']).toBe(String(EXPORT_LIMIT - 1));
  });

  it('keys an anonymous caller by IP', async () => {
    const refresh = (ip: string) =>
      request(app.getHttpServer()).post('/auth/refresh').set('X-Forwarded-For', ip).send();

    for (let i = 0; i < REFRESH_LIMIT; i++) {
      const res = await refresh('192.0.2.50');
      expect(res.status).toBe(401); // no refresh cookie
    }
    const over = await refresh('192.0.2.50');
    expect(over.status).toBe(429);
    expect(over.body.code).toBe('TOO_MANY_REQUESTS');
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);

    // Another anonymous client is not limited by the first one's hits.
    const otherIp = await refresh('192.0.2.51');
    expect(otherIp.status).toBe(401);
  });

  it('leaves login to its own limits: the global throttle does not count it', async () => {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .set('X-Forwarded-For', '192.0.2.60')
      .send({ email: SEED_EMAILS.studio, password: SEED_PASSWORD });

    expect(res.status).toBe(200);
    expect(res.headers['x-ratelimit-limit']).toBeDefined(); // the auth IP throttle
    expect(res.headers['x-ratelimit-limit-global']).toBeUndefined();
  });

  it('applies the global limit to an ordinary route and the health tier to /health', async () => {
    const games = await request(app.getHttpServer())
      .get('/games')
      .set('Authorization', `Bearer ${studioToken}`);
    expect(games.status).toBe(200);
    expect(games.headers['x-ratelimit-limit-global']).toBe(process.env.API_THROTTLE_LIMIT);

    const health = await request(app.getHttpServer()).get('/health');
    expect(health.headers['x-ratelimit-limit-global']).toBe(process.env.HEALTH_THROTTLE_LIMIT);
  });
});
