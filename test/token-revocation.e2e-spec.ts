import type { INestApplication } from '@nestjs/common';
import postgres from 'postgres';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED_EMAILS } from '../src/infra/database/seed';
import { CapturingMailAdapter, createE2EApp } from './helpers/e2e-app';
import { SEED_PASSWORD } from './helpers/seed-credentials';
import { TEST_DATABASE_URL } from './helpers/test-db';

/**
 * B-02 / ORB-184: disabling a member, changing their role or resetting their
 * password must invalidate the ACCESS token already in the wild, not only the
 * refresh token. Each case here holds a live access token, triggers the event,
 * then proves the old token now 401s while a fresh login still works.
 */

// A dedicated org so these revocations never disturb the seeded org other
// specs reuse.
const ORG = {
  orgId: '019a0000-0000-7000-8000-0000000000f1',
  owner: { id: '019a0000-0000-7000-8000-0000000000a1', email: 'owner@revoke-org.dev' },
  member: { id: '019a0000-0000-7000-8000-0000000000a2', email: 'membro@revoke-org.dev' },
  roleTarget: { id: '019a0000-0000-7000-8000-0000000000a3', email: 'papel@revoke-org.dev' },
  resetTarget: { id: '019a0000-0000-7000-8000-0000000000a4', email: 'reset@revoke-org.dev' },
};

async function login(app: INestApplication, email: string): Promise<string> {
  const res = await request(app.getHttpServer())
    .post('/auth/login')
    .send({ email, password: SEED_PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken as string;
}

function me(app: INestApplication, token: string) {
  return request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`);
}

async function seedUser(sql: postgres.Sql, person: { id: string; email: string }): Promise<void> {
  await sql`
    INSERT INTO users (id, email, password_hash, display_name)
    SELECT ${person.id}, ${person.email}, password_hash, ${person.email}
    FROM users WHERE email = ${SEED_EMAILS.studio}
    ON CONFLICT DO NOTHING`;
}

async function seedMembership(
  sql: postgres.Sql,
  orgId: string,
  userId: string,
  role: 'owner' | 'admin' | 'studio',
): Promise<void> {
  await sql`
    INSERT INTO memberships (id, organization_id, user_id, role_id, status)
    VALUES (gen_random_uuid(), ${orgId}, ${userId},
            (SELECT id FROM roles WHERE key = ${role}), 'active')
    ON CONFLICT (organization_id, user_id) DO UPDATE SET status = 'active', deleted_at = NULL`;
}

describe('Access token revocation (e2e)', () => {
  let app: INestApplication;
  let mail: CapturingMailAdapter;
  let sql: postgres.Sql;
  let ownerToken: string;

  beforeAll(async () => {
    mail = new CapturingMailAdapter();
    app = await createE2EApp({ mail });
    sql = postgres(TEST_DATABASE_URL, { max: 1 });

    // Users first (owner_user_id is a FK), then the org, then the memberships.
    for (const person of [ORG.owner, ORG.member, ORG.roleTarget, ORG.resetTarget]) {
      await seedUser(sql, person);
    }
    await sql`
      INSERT INTO organizations (id, name, slug, owner_user_id)
      VALUES (${ORG.orgId}, 'Revoke Org', 'revoke-org', ${ORG.owner.id})
      ON CONFLICT DO NOTHING`;
    await seedMembership(sql, ORG.orgId, ORG.owner.id, 'owner');
    await seedMembership(sql, ORG.orgId, ORG.member.id, 'studio');
    await seedMembership(sql, ORG.orgId, ORG.roleTarget.id, 'studio');
    await seedMembership(sql, ORG.orgId, ORG.resetTarget.id, 'studio');

    ownerToken = await login(app, ORG.owner.email);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
    await app.close();
  });

  it('a valid token works on a protected route before any revocation', async () => {
    const token = await login(app, ORG.member.email);
    expect((await me(app, token)).status).toBe(200);
  });

  it('disabling a member 401s their existing token, while a new login still works', async () => {
    const token = await login(app, ORG.member.email);
    expect((await me(app, token)).status).toBe(200);

    const disable = await request(app.getHttpServer())
      .patch(`/orgs/members/${ORG.member.id}/status`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ status: 'disabled', confirm: true });
    expect(disable.status).toBe(200);

    // The old access token is now rejected.
    expect((await me(app, token)).status).toBe(401);

    // Re-enable so the member can log in again, and prove a fresh token passes.
    const reenable = await request(app.getHttpServer())
      .patch(`/orgs/members/${ORG.member.id}/status`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ status: 'active', confirm: true });
    expect(reenable.status).toBe(200);

    const fresh = await login(app, ORG.member.email);
    expect((await me(app, fresh)).status).toBe(200);
  });

  it('changing a role 401s the old token (it still carried the old role)', async () => {
    const token = await login(app, ORG.roleTarget.email);
    expect((await me(app, token)).status).toBe(200);

    const change = await request(app.getHttpServer())
      .patch(`/orgs/members/${ORG.roleTarget.id}/role`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'admin', confirm: true });
    expect(change.status).toBe(200);

    expect((await me(app, token)).status).toBe(401);

    // A new login carries the new role and passes.
    const fresh = await login(app, ORG.roleTarget.email);
    const after = await me(app, fresh);
    expect(after.status).toBe(200);
    expect(after.body.role).toBe('admin');
  });

  it('resetting the password 401s tokens issued before the reset', async () => {
    const token = await login(app, ORG.resetTarget.email);
    expect((await me(app, token)).status).toBe(200);

    mail.clear();
    const forgot = await request(app.getHttpServer())
      .post('/auth/password/forgot')
      .send({ email: ORG.resetTarget.email });
    expect(forgot.status).toBe(200);
    const resetToken = mail.lastResetToken();
    expect(resetToken).toBeTruthy();

    const reset = await request(app.getHttpServer())
      .post('/auth/password/reset')
      .send({ token: resetToken, password: 'BrandNewPass9' });
    expect(reset.status).toBe(200);

    // The token minted before the reset no longer works.
    expect((await me(app, token)).status).toBe(401);

    // The new password logs in and the fresh token works.
    const fresh = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: ORG.resetTarget.email, password: 'BrandNewPass9' });
    expect(fresh.status).toBe(200);
    expect((await me(app, fresh.body.accessToken)).status).toBe(200);
  });

  // The revoke and a re-login can fall in the same whole second. The
  // millisecond stamp (iatMs) must still let the fresh token through — a login
  // issued right after the revoke is not barred, proving the 1s-granularity
  // handling, not just a lucky second boundary.
  it('a login in the same second as the revoke is not barred', async () => {
    const token = await login(app, ORG.member.email);

    const disable = await request(app.getHttpServer())
      .patch(`/orgs/members/${ORG.member.id}/status`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ status: 'disabled', confirm: true });
    expect(disable.status).toBe(200);
    expect((await me(app, token)).status).toBe(401);

    await request(app.getHttpServer())
      .patch(`/orgs/members/${ORG.member.id}/status`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ status: 'active', confirm: true });

    // Immediately (same second as the disable above) log in again: must pass.
    const fresh = await login(app, ORG.member.email);
    expect((await me(app, fresh)).status).toBe(200);
  });
});
