import { describe, expect, it } from 'vitest';
import { omitEmail } from './audit-context';

describe('omitEmail', () => {
  it('drops the e-mail and keeps every other field (I-02: audit stores the user id only)', () => {
    const member = { userId: 'u-1', email: 'ana@studio.dev', role: 'studio', name: 'Ana' };

    expect(omitEmail(member)).toEqual({ userId: 'u-1', role: 'studio', name: 'Ana' });
  });

  it('does not touch the original object', () => {
    const member = { userId: 'u-1', email: 'ana@studio.dev' };

    omitEmail(member);

    expect(member.email).toBe('ana@studio.dev');
  });

  it('keeps a null e-mail out too, so group and member entries look the same', () => {
    expect(omitEmail({ subjectId: 'g-1', email: null })).toEqual({ subjectId: 'g-1' });
  });
});
