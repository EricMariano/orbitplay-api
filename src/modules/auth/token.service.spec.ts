import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from './token.service';

const ACCESS_SECRET = 'access-secret-for-specs-0123456789abcdef';
const REFRESH_SECRET = 'refresh-secret-for-specs-0123456789abcdef';
const ISSUER = 'orbitplay-api';
const AUDIENCE = 'orbitplay-web';
const USER = '01920000-0000-7000-8000-0000000000c1';
const ORG = '01920000-0000-7000-8000-0000000000a1';
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The real JwtService: these are the API's signing rules, not a mock's. */
describe('TokenService', () => {
  const settings: Record<string, unknown> = {
    'jwt.accessSecret': ACCESS_SECRET,
    'jwt.accessTtl': '15m',
    'jwt.refreshSecret': REFRESH_SECRET,
    'jwt.refreshTtl': '30d',
    'jwt.refreshTtlMs': 30 * 24 * 3600 * 1000,
    'jwt.issuer': ISSUER,
    'jwt.audience': AUDIENCE,
  };
  const config = { get: (key: string) => settings[key] } as unknown as ConfigService;
  const jwt = new JwtService();
  let tokens: TokenService;

  beforeEach(() => {
    tokens = new TokenService(jwt, config);
  });

  it('signs access tokens with the access secret, lasting jwt.accessTtl', async () => {
    const token = await tokens.signAccessToken({
      sub: USER,
      org: ORG,
      role: 'owner',
    });

    const payload = await jwt.verifyAsync<{ sub: string; iat: number; exp: number }>(token, {
      secret: ACCESS_SECRET,
    });
    expect(payload).toMatchObject({ sub: USER, org: ORG, role: 'owner' });
    expect(payload.exp - payload.iat).toBe(15 * 60);
  });

  it('keeps the two kinds apart: a refresh token is no access token, and vice versa', async () => {
    const { token: refresh } = await tokens.createRefreshToken({
      userId: USER,
      organizationId: ORG,
    });
    const access = await tokens.signAccessToken({
      sub: USER,
      org: ORG,
      role: 'owner',
    });

    await expect(jwt.verifyAsync(refresh, { secret: ACCESS_SECRET })).rejects.toThrow();
    await expect(tokens.verifyRefreshToken(access)).rejects.toThrow();
    await expect(tokens.verifyRefreshToken(refresh)).resolves.toMatchObject({
      sub: USER,
      org: ORG,
    });
  });

  it('opens a new family by default and keeps a given one on rotation', async () => {
    const first = await tokens.createRefreshToken({ userId: USER, organizationId: ORG });
    const rotated = await tokens.createRefreshToken({
      userId: USER,
      organizationId: ORG,
      familyId: first.familyId,
    });

    expect(first.familyId).toMatch(UUID_V7);
    expect(rotated.familyId).toBe(first.familyId);
    expect(rotated.tokenId).not.toBe(first.tokenId);
    expect(await tokens.verifyRefreshToken(rotated.token)).toMatchObject({
      familyId: first.familyId,
      tokenId: rotated.tokenId,
    });
  });

  it('stores only a SHA-256 of the refresh token, expiring after jwt.refreshTtlMs', async () => {
    const before = Date.now();
    const issued = await tokens.createRefreshToken({ userId: USER, organizationId: ORG });

    expect(issued.tokenHash).toBe(createHash('sha256').update(issued.token).digest('hex'));
    expect(issued.tokenHash).not.toContain(issued.token);
    const ttl = issued.expiresAt.getTime() - before;
    expect(ttl).toBeGreaterThanOrEqual(30 * 24 * 3600 * 1000);
    expect(ttl).toBeLessThan(30 * 24 * 3600 * 1000 + 5_000);
  });

  it('refuses a tampered or expired refresh token', async () => {
    const { token } = await tokens.createRefreshToken({ userId: USER, organizationId: ORG });
    const [head, body, sig] = token.split('.');
    const forged = `${head}.${body}.${sig.slice(0, -2)}${sig.endsWith('AA') ? 'BB' : 'AA'}`;
    const expired = await jwt.signAsync(
      { sub: USER, org: ORG, familyId: 'f', tokenId: 't', exp: Math.floor(Date.now() / 1000) - 10 },
      { secret: REFRESH_SECRET },
    );

    await expect(tokens.verifyRefreshToken(forged)).rejects.toThrow();
    await expect(tokens.verifyRefreshToken(expired)).rejects.toThrow(/expired/);
  });

  it('signs both kinds of token with HS256', async () => {
    const access = await tokens.signAccessToken({
      sub: USER,
      org: ORG,
      role: 'owner',
    });
    const { token: refresh } = await tokens.createRefreshToken({
      userId: USER,
      organizationId: ORG,
    });

    for (const token of [access, refresh]) {
      expect(jwt.decode(token, { complete: true })?.header.alg).toBe('HS256');
    }
  });

  it('refuses another algorithm, even with the right secret, and unsigned tokens', async () => {
    const claims = { sub: USER, org: ORG, familyId: 'f', tokenId: 't' };
    const hs512 = await jwt.signAsync(claims, {
      secret: REFRESH_SECRET,
      algorithm: 'HS512',
      expiresIn: '1h',
    });
    const base64Url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${base64Url({ alg: 'none', typ: 'JWT' })}.${base64Url({
      ...claims,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.`;

    await expect(tokens.verifyRefreshToken(hs512)).rejects.toThrow();
    await expect(tokens.verifyRefreshToken(unsigned)).rejects.toThrow();
  });

  // B-11 (ORB-191): iss/aud are set on sign and required on verify, so a token
  // minted by another service that merely shares the secret is still rejected.
  describe('issuer / audience pinning', () => {
    it('stamps the configured iss and aud on both token kinds', async () => {
      const access = await tokens.signAccessToken({ sub: USER, org: ORG, role: 'owner' });
      const { token: refresh } = await tokens.createRefreshToken({
        userId: USER,
        organizationId: ORG,
      });

      for (const [token, secret] of [
        [access, ACCESS_SECRET],
        [refresh, REFRESH_SECRET],
      ] as const) {
        const claims = await jwt.verifyAsync<{ iss: string; aud: string }>(token, { secret });
        expect(claims.iss).toBe(ISSUER);
        expect(claims.aud).toBe(AUDIENCE);
      }
    });

    it('accepts a refresh token carrying the right iss and aud', async () => {
      const { token } = await tokens.createRefreshToken({ userId: USER, organizationId: ORG });
      await expect(tokens.verifyRefreshToken(token)).resolves.toMatchObject({
        sub: USER,
        org: ORG,
      });
    });

    it('rejects a refresh token with the wrong issuer, even with the right secret', async () => {
      const token = await jwt.signAsync(
        { sub: USER, org: ORG, familyId: 'f', tokenId: 't' },
        {
          secret: REFRESH_SECRET,
          algorithm: 'HS256',
          issuer: 'someone-else',
          audience: AUDIENCE,
          expiresIn: '1h',
        },
      );
      await expect(tokens.verifyRefreshToken(token)).rejects.toThrow(/jwt issuer invalid/);
    });

    it('rejects a refresh token with the wrong audience, even with the right secret', async () => {
      const token = await jwt.signAsync(
        { sub: USER, org: ORG, familyId: 'f', tokenId: 't' },
        {
          secret: REFRESH_SECRET,
          algorithm: 'HS256',
          issuer: ISSUER,
          audience: 'some-other-aud',
          expiresIn: '1h',
        },
      );
      await expect(tokens.verifyRefreshToken(token)).rejects.toThrow(/jwt audience invalid/);
    });

    it('rejects a token signed with the wrong algorithm (HS512), even with iss/aud set', async () => {
      const token = await jwt.signAsync(
        { sub: USER, org: ORG, familyId: 'f', tokenId: 't' },
        {
          secret: REFRESH_SECRET,
          algorithm: 'HS512',
          issuer: ISSUER,
          audience: AUDIENCE,
          expiresIn: '1h',
        },
      );
      await expect(tokens.verifyRefreshToken(token)).rejects.toThrow(/invalid algorithm/);
    });
  });
});
