import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createE2EApp } from './helpers/e2e-app';

/**
 * Isolated in its own app instance (so its in-memory IP throttle store is fresh)
 * and hammering unique emails so it doesn't disturb other specs' counters.
 * Proves criterion #12: past the limit, auth returns a 429 envelope.
 */
describe('Rate limiting (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createE2EApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns a 429 envelope once the login limit is exceeded (criterion #12)', async () => {
    const email = 'ratelimit-victim@nowhere.dev';
    let last = { status: 0, body: {} as Record<string, unknown> };
    for (let i = 0; i < 30; i++) {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email, password: 'definitely-wrong' });
      last = { status: res.status, body: res.body };
      if (res.status === 429) break;
    }
    expect(last.status).toBe(429);
    expect(last.body.code).toBe('TOO_MANY_REQUESTS');
    expect(last.body.requestId).toBeTypeOf('string');
  });

  it('returns a 429 envelope once signup availability IP limit is exceeded (ORB-M1-04)', async () => {
    // Rotate emails so the per-email Redis limit does not fire first — this
    // asserts the dedicated IP `availability` throttler (default 3/60s).
    let last = { status: 0, body: {} as Record<string, unknown> };
    for (let i = 0; i < 10; i++) {
      const res = await request(app.getHttpServer())
        .get('/auth/signup/availability')
        .query({ email: `avail-rl-${i}@nowhere.dev` });
      last = { status: res.status, body: res.body };
      if (res.status === 429) break;
    }
    expect(last.status).toBe(429);
    expect(last.body.code).toBe('TOO_MANY_REQUESTS');
    expect(last.body.requestId).toBeTypeOf('string');
  });
});

/**
 * M-01: two API replicas behind a load balancer must share the per-IP limit.
 * A password spray (one IP, a new e-mail each time, so the per-e-mail limit
 * never fires) alternating between them is refused once the IP spent its
 * AUTH_THROTTLE_LIMIT (20/60s in vitest.config.e2e.ts) — not 2× that.
 */
describe('Rate limiting across replicas (e2e)', () => {
  let replicaA: INestApplication;
  let replicaB: INestApplication;

  beforeAll(async () => {
    replicaA = await createE2EApp();
    replicaB = await createE2EApp();
  });

  afterAll(async () => {
    await Promise.all([replicaA.close(), replicaB.close()]);
  });

  it('refuses the 21st login from one IP even when it lands on the other replica', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) {
      const replica = i % 2 === 0 ? replicaA : replicaB;
      const res = await request(replica.getHttpServer())
        .post('/auth/login')
        .send({ email: `spray-${i}@nowhere.dev`, password: 'definitely-wrong' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});
