import type { CallHandler, ExecutionContext } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { firstValueFrom, of } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IdempotencyInterceptor } from './idempotency.interceptor';

const USER = '01920000-0000-7000-8000-0000000000c1';
const ORG_A = '01920000-0000-7000-8000-0000000000a1';
const ORG_B = '01920000-0000-7000-8000-0000000000b1';
const KEY = '4b2a6d1e-8c3f-4e7a-9b1d-2f6c8e0a5d3b';

/** Redis GET / SET [EX] [NX] / DEL over a Map — enough for the interceptor. */
function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    }),
    del: vi.fn(async (k: string) => Number(store.delete(k))),
  };
}

describe('IdempotencyInterceptor', () => {
  let redis: ReturnType<typeof fakeRedis>;
  let interceptor: IdempotencyInterceptor;
  let runs: number;

  beforeEach(() => {
    redis = fakeRedis();
    interceptor = new IdempotencyInterceptor(redis as unknown as Redis);
    runs = 0;
  });

  function call(opts: { key?: string; org?: string; url?: string; body?: unknown }) {
    const req = {
      method: 'POST',
      path: '/games',
      originalUrl: opts.url ?? '/games',
      headers: opts.key === undefined ? {} : { 'idempotency-key': opts.key },
      body: opts.body ?? { title: 'Orbit' },
      user: { userId: USER, organizationId: opts.org ?? ORG_A, role: 'owner' },
    };
    const res = { statusCode: 201, status: vi.fn() };
    const context = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;
    const next: CallHandler = {
      handle: () => {
        runs += 1;
        return of({ id: `game-${runs}` });
      },
    };
    return firstValueFrom(interceptor.intercept(context, next));
  }

  it('replays the stored response for a retry in the same scope', async () => {
    const first = await call({ key: KEY });
    const retry = await call({ key: KEY });

    expect(retry).toEqual(first);
    expect(runs).toBe(1);
  });

  // B-08: a member of two orgs must not get back a response minted in the other one.
  it('never replays a response across organizations of the same user', async () => {
    const inA = await call({ key: KEY, org: ORG_A });
    const inB = await call({ key: KEY, org: ORG_B });

    expect(runs).toBe(2);
    expect(inB).not.toEqual(inA);
  });

  it.each([
    ['too short', 'abc'],
    ['too long', 'a'.repeat(129)],
    ['with spaces', 'not a valid key'],
    ['with other symbols', 'key:with:colons'],
  ])('422s a key that is %s, without running the handler', async (_label, key) => {
    await expect(call({ key })).rejects.toMatchObject({
      status: 422,
      response: { fieldErrors: { 'Idempotency-Key': expect.any(String) } },
    });
    expect(runs).toBe(0);
    expect(redis.store.size).toBe(0);
  });

  it('keeps the Redis key short whatever the URL length', async () => {
    await call({ key: KEY, url: `/games?${'q=1&'.repeat(4000)}` });

    const [stored] = [...redis.store.keys()];
    expect(stored.length).toBeLessThan(300);
    expect(stored).not.toContain('q=1');
  });

  it('leaves requests without the header alone', async () => {
    await call({});
    await call({});

    expect(runs).toBe(2);
    expect(redis.store.size).toBe(0);
  });
});
