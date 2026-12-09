import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createE2EApp } from './helpers/e2e-app';

describe('Health (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createE2EApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health is a trivial liveness probe: 200 { status: ok }, no dependency detail', async () => {
    const res = await request(app.getHttpServer()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    // Liveness must not expose which dependencies exist or their state.
    expect(res.body.checks).toBeUndefined();
  });

  it('GET /health/ready is 200 { status: ok } when dependencies are up, without naming them', async () => {
    const res = await request(app.getHttpServer()).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    // Readiness must not advertise which dependency is down to anonymous callers.
    expect(res.body.checks).toBeUndefined();
  });

  it('GET /health/ready requires no authentication', async () => {
    const res = await request(app.getHttpServer()).get('/health/ready');
    expect(res.status).not.toBe(401);
  });
});
