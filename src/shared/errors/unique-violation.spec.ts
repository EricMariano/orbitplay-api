import { describe, expect, it } from 'vitest';
import { isUniqueViolation } from './unique-violation';

const CONSTRAINT = 'game_reviews_unique';

/** A raw postgres-js PostgresError shape. */
function raw(overrides: Record<string, unknown>): Error {
  return Object.assign(new Error('duplicate key'), { code: '23505', ...overrides });
}

/** How Drizzle actually throws it: top-level code undefined, PostgresError on `.cause`. */
function wrapped(overrides: Record<string, unknown>): Error {
  return Object.assign(new Error('Failed query'), {
    code: undefined,
    cause: Object.assign(new Error('duplicate key'), { code: '23505', ...overrides }),
  });
}

describe('isUniqueViolation', () => {
  it('matches a raw 23505 on the expected constraint (constraint_name)', () => {
    expect(isUniqueViolation(raw({ constraint_name: CONSTRAINT }), CONSTRAINT)).toBe(true);
  });

  it('matches a Drizzle-wrapped 23505 on the expected constraint', () => {
    expect(isUniqueViolation(wrapped({ constraint_name: CONSTRAINT }), CONSTRAINT)).toBe(true);
  });

  it('also accepts the alternative `constraint` field', () => {
    expect(isUniqueViolation(wrapped({ constraint: CONSTRAINT }), CONSTRAINT)).toBe(true);
  });

  it('falls back to the constraint name quoted in the message', () => {
    const err = wrapped({
      constraint_name: undefined,
      message: `duplicate key value violates unique constraint "${CONSTRAINT}"`,
    });
    expect(isUniqueViolation(err, CONSTRAINT)).toBe(true);
  });

  it('does NOT match a 23505 on a different constraint (no misleading 409)', () => {
    expect(isUniqueViolation(wrapped({ constraint_name: 'some_other_unique' }), CONSTRAINT)).toBe(
      false,
    );
  });

  it('does not match a non-unique error code', () => {
    expect(
      isUniqueViolation(wrapped({ code: '23503', constraint_name: CONSTRAINT }), CONSTRAINT),
    ).toBe(false);
  });

  it('is safe on null / non-object / cause-less errors', () => {
    expect(isUniqueViolation(null, CONSTRAINT)).toBe(false);
    expect(isUniqueViolation('nope', CONSTRAINT)).toBe(false);
    expect(isUniqueViolation(new Error('plain'), CONSTRAINT)).toBe(false);
  });
});
