import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED_EMAILS } from '../src/infra/database/seed';
import { SEED_PASSWORD } from './helpers/seed-credentials';
import { createE2EApp } from './helpers/e2e-app';

/**
 * M-06: login failures are counted per (e-mail, IP), only after the password
 * failed, with a progressive wait (threshold 5, base 2 s in
 * vitest.config.e2e.ts). The app trusts one proxy hop so the attacker and the
 * victim can come from different client IPs through X-Forwarded-For.
 */
describe('Login backoff per (e-mail, IP) (e2e)', () => {
  const THRESHOLD = Number(process.env.LOGIN_BACKOFF_THRESHOLD);
  const ATTACKER_IP = '203.0.113.66';
  const VICTIM_IP = '198.51.100.77';
  const VICTIM = SEED_EMAILS.studio;

  let app: INestApplication;

  const login = (email: string, password: string, ip: string) =>
    request(app.getHttpServer())
      .post('/auth/login')
      .set('X-Forwarded-For', ip)
      .send({ email, password });

  beforeAll(async () => {
    app = await createE2EApp();
    (app.getHttpAdapter().getInstance() as { set(name: string, value: unknown): void }).set(
      'trust proxy',
      1,
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it("an attacker failing the victim's password from IP A does not stop the victim on IP B", async () => {
    for (let i = 0; i < THRESHOLD; i++) {
      // Varying the case is the same e-mail: every attempt lands on A's pair.
      const email = i % 2 ? VICTIM.toUpperCase() : VICTIM;
      const res = await login(email, 'not-the-password', ATTACKER_IP);
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('UNAUTHORIZED');
    }

    // A is now waiting — even with the right password, since it is the pair
    // (not the password) that is in backoff.
    const blocked = await login(VICTIM, SEED_PASSWORD, ATTACKER_IP);
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({
      statusCode: 429,
      code: 'TOO_MANY_REQUESTS',
      message: 'Muitas tentativas para esta conta. Tente novamente em instantes.',
    });
    expect(blocked.body.requestId).toBeTypeOf('string');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    const victim = await login(VICTIM, SEED_PASSWORD, VICTIM_IP);
    expect(victim.status).toBe(200);
    expect(victim.body.accessToken).toBeTypeOf('string');

    // The victim's success clears only its own pair: A keeps waiting.
    const stillBlocked = await login(VICTIM, 'not-the-password', ATTACKER_IP);
    expect(stillBlocked.status).toBe(429);
  });

  it('backs off an unknown e-mail the same way (RN-02: no hint the account is missing)', async () => {
    const ghost = 'ghost-backoff@nowhere.dev';
    const ip = '203.0.113.67';
    const statuses: number[] = [];
    for (let i = 0; i <= THRESHOLD; i++) {
      statuses.push((await login(ghost, 'not-the-password', ip)).status);
    }
    expect(statuses).toEqual([...Array<number>(THRESHOLD).fill(401), 429]);
  });
});
