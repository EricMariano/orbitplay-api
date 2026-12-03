import { ThrottlerStorageService, type ThrottlerStorage } from '@nestjs/throttler';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RedisThrottlerStorage,
  THROTTLE_KEY_PREFIX,
} from '../src/infra/redis/redis-throttler.storage';

/**
 * The Redis store must answer like the built-in in-memory one, against a real
 * Redis: same hits, same blocking and unblocking, same window expiry. Each
 * scenario runs the same timed sequence through both and compares.
 */
const TTL = 600;
const BLOCK = 400;
const LIMIT = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('RedisThrottlerStorage against Redis (e2e)', () => {
  let redis: Redis;
  let storage: RedisThrottlerStorage;
  const run = `${Date.now()}`;

  beforeAll(async () => {
    redis = new Redis(process.env.REDIS_URL ?? 'redis://:orbitplay-dev-redis@localhost:6379');
    await redis.ping();
    storage = new RedisThrottlerStorage(redis);
  });

  afterAll(async () => {
    const keys = await redis.keys(`${THROTTLE_KEY_PREFIX}*${run}*`);
    if (keys.length) await redis.del(...keys);
    storage.onApplicationShutdown();
    await redis.quit();
  });

  /** Runs `steps` (a hit, or a pause in ms) through a store; returns [hits, blocked] per hit. */
  async function trace(store: ThrottlerStorage, key: string, steps: (number | 'hit')[]) {
    const out: [number, boolean][] = [];
    for (const step of steps) {
      if (step === 'hit') {
        const r = await store.increment(key, TTL, LIMIT, BLOCK, 'default');
        out.push([r.totalHits, r.isBlocked]);
      } else {
        await sleep(step);
      }
    }
    return out;
  }

  async function bothStores(name: string, steps: (number | 'hit')[]) {
    const memory = new ThrottlerStorageService();
    const [fromRedis, fromMemory] = await Promise.all([
      trace(storage, `${name}-${run}`, steps),
      trace(memory, `${name}-${run}`, steps),
    ]);
    memory.onApplicationShutdown();
    return { fromRedis, fromMemory };
  }

  it('counts up to the limit, then blocks without counting the blocked hits', async () => {
    const { fromRedis, fromMemory } = await bothStores('block', Array(6).fill('hit'));
    expect(fromRedis).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, true],
      [4, true],
      [4, true],
    ]);
    expect(fromRedis).toEqual(fromMemory);
  });

  it('starts over from 1 once the block runs out', async () => {
    const steps: (number | 'hit')[] = ['hit', 'hit', 'hit', 'hit', BLOCK + 150, 'hit', 'hit'];
    const { fromRedis, fromMemory } = await bothStores('unblock', steps);
    expect(fromRedis.slice(4)).toEqual([
      [1, false],
      [2, false],
    ]);
    expect(fromRedis).toEqual(fromMemory);
  });

  it('forgets the hits once the window passes without a block', async () => {
    const { fromRedis, fromMemory } = await bothStores('window', ['hit', 'hit', TTL + 150, 'hit']);
    expect(fromRedis).toEqual([
      [1, false],
      [2, false],
      [1, false],
    ]);
    expect(fromRedis).toEqual(fromMemory);
  });

  it('keeps each key and each named throttler apart', async () => {
    await storage.increment(`a-${run}`, TTL, LIMIT, BLOCK, 'default');
    await storage.increment(`a-${run}`, TTL, LIMIT, BLOCK, 'default');
    const otherKey = await storage.increment(`b-${run}`, TTL, LIMIT, BLOCK, 'default');
    const otherName = await storage.increment(`a-${run}`, TTL, LIMIT, BLOCK, 'availability');
    expect(otherKey.totalHits).toBe(1);
    expect(otherName.totalHits).toBe(1);
  });

  it('reports the times the guard sends back, in seconds', async () => {
    const key = `times-${run}`;
    const first = await storage.increment(key, 60_000, 1, 30_000, 'default');
    expect(first).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    const blocked = await storage.increment(key, 60_000, 1, 30_000, 'default');
    expect(blocked).toMatchObject({ isBlocked: true, timeToBlockExpire: 30 });
  });
});
