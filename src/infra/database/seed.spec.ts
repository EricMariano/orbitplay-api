import { describe, expect, it } from 'vitest';
import { assertLocalDatabaseUrl, resolveSeedPassword, SEED_PASSWORD_MIN_LENGTH } from './seed';

describe('seed guards (I-06)', () => {
  describe('assertLocalDatabaseUrl', () => {
    it.each([
      'postgres://orbitplay:orbitplay@localhost:5432/orbitplay',
      'postgres://orbitplay:orbitplay@127.0.0.1:5432/orbitplay',
      'postgres://orbitplay:orbitplay@[::1]:5432/orbitplay',
    ])('accepts a database on this machine: %s', (url) => {
      expect(() => assertLocalDatabaseUrl(url)).not.toThrow();
    });

    it.each([
      'postgres://app:secret@db.staging.orbitplay.dev:5432/orbitplay',
      'postgres://app:secret@10.0.0.12:5432/orbitplay',
      'postgres://app:secret@postgres:5432/orbitplay',
    ])('refuses any other host: %s', (url) => {
      expect(() => assertLocalDatabaseUrl(url)).toThrowError(/local database/);
    });

    it('refuses a DATABASE_URL that is not a URL', () => {
      expect(() => assertLocalDatabaseUrl('not a url')).toThrowError(/not a valid URL/);
    });
  });

  describe('resolveSeedPassword', () => {
    it('uses SEED_PASSWORD when set', () => {
      expect(resolveSeedPassword('a-long-enough-pass')).toEqual({
        password: 'a-long-enough-pass',
        generated: false,
      });
    });

    it('refuses a SEED_PASSWORD shorter than the minimum', () => {
      expect(() => resolveSeedPassword('x'.repeat(SEED_PASSWORD_MIN_LENGTH - 1))).toThrowError(
        /SEED_PASSWORD/,
      );
    });

    it('generates a different random password on each run when SEED_PASSWORD is missing', () => {
      const a = resolveSeedPassword(undefined);
      const b = resolveSeedPassword('');

      expect(a.generated).toBe(true);
      expect(b.generated).toBe(true);
      expect(a.password).not.toBe(b.password);
      expect(a.password.length).toBeGreaterThanOrEqual(SEED_PASSWORD_MIN_LENGTH);
    });
  });
});
