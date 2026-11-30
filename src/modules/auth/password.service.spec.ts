import { describe, expect, it } from 'vitest';
import { PasswordService } from './password.service';

/** The real argon2: hashing rules are the point here, not a mock's. */
describe('PasswordService', () => {
  const passwords = new PasswordService();

  it('hashes with argon2id, salted: the same password never hashes the same twice', async () => {
    const [a, b] = await Promise.all([
      passwords.hash('Orbit@Demo123'),
      passwords.hash('Orbit@Demo123'),
    ]);

    expect(a).toMatch(/^\$argon2id\$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('Orbit@Demo123');
  });

  it('verifies the right password and refuses a wrong one', async () => {
    const hash = await passwords.hash('Orbit@Demo123');

    await expect(passwords.verify(hash, 'Orbit@Demo123')).resolves.toBe(true);
    await expect(passwords.verify(hash, 'orbit@demo123')).resolves.toBe(false);
    await expect(passwords.verify(hash, '')).resolves.toBe(false);
  });

  it('answers false, without throwing, for a stored value that is not an argon2 hash', async () => {
    await expect(passwords.verify('not-a-hash', 'anything')).resolves.toBe(false);
    await expect(passwords.verify('', 'anything')).resolves.toBe(false);
  });

  // Login runs this for an unknown e-mail so it costs what a wrong password does.
  it('runs a real argon2 verify for an unknown user, answering false', async () => {
    const hash = await passwords.hash('Orbit@Demo123');
    await passwords.verifyDummy('warm-up'); // the dummy hash is computed once, lazily

    const t0 = performance.now();
    const dummy = await passwords.verifyDummy('Orbit@Demo123');
    const dummyMs = performance.now() - t0;
    const t1 = performance.now();
    await passwords.verify(hash, 'wrong-password');
    const realMs = performance.now() - t1;

    expect(dummy).toBe(false);
    // Same algorithm and cost: far from the ~0 ms a skipped check would take.
    expect(dummyMs).toBeGreaterThan(realMs / 4);
  });
});
