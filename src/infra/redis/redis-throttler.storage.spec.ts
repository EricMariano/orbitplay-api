import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RedisThrottlerStorage } from './redis-throttler.storage';

/** The Redis path itself is covered against a real Redis in test/throttler-storage.e2e-spec.ts. */
describe('RedisThrottlerStorage fallback', () => {
  let storage: RedisThrottlerStorage | undefined;
  afterEach(() => storage?.onApplicationShutdown());

  const hit = (s: RedisThrottlerStorage) => s.increment('ip-hash', 60_000, 2, 60_000, 'default');

  it('counts in memory, without touching Redis, while the client is not connected', async () => {
    const evalFn = vi.fn();
    storage = new RedisThrottlerStorage({
      status: 'reconnecting',
      eval: evalFn,
    } as unknown as Redis);

    const hits = [await hit(storage), await hit(storage), await hit(storage)];

    expect(evalFn).not.toHaveBeenCalled();
    expect(hits.map((h) => [h.totalHits, h.isBlocked])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
  });

  it('counts in memory when a Redis command fails, instead of failing the request', async () => {
    const evalFn = vi.fn().mockRejectedValue(new Error('Command timed out'));
    storage = new RedisThrottlerStorage({ status: 'ready', eval: evalFn } as unknown as Redis);

    await expect(hit(storage)).resolves.toMatchObject({ totalHits: 1, isBlocked: false });
    expect(evalFn).toHaveBeenCalledTimes(1);
  });

  it('goes back to Redis as soon as it answers again', async () => {
    const evalFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('Connection is closed.'))
      .mockResolvedValue([7, 1500, 0, 0]);
    storage = new RedisThrottlerStorage({ status: 'ready', eval: evalFn } as unknown as Redis);

    await hit(storage);
    await expect(hit(storage)).resolves.toEqual({
      totalHits: 7,
      timeToExpire: 2,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
  });
});
