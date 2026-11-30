import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorageService, type ThrottlerStorage } from '@nestjs/throttler';
import type { Redis } from 'ioredis';

type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

export const THROTTLE_KEY_PREFIX = 'throttle:';

/**
 * One atomic step per request, same rules as the built-in in-memory store:
 * while blocked a hit is not counted; otherwise it is counted in a window of
 * `ttl` ms, and the hit that passes `limit` blocks the key for
 * `blockDuration` ms. The window then ends with the block, so the first hit
 * after it starts from 1. Returns [hits, ms to expire, blocked 0/1, ms to unblock].
 */
const INCREMENT_SCRIPT = `
local blockTtl = redis.call('PTTL', KEYS[2])
if blockTtl > 0 then
  local hits = tonumber(redis.call('GET', KEYS[1]) or '0')
  return {hits, math.max(redis.call('PTTL', KEYS[1]), 0), 1, blockTtl}
end
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
if hits > tonumber(ARGV[2]) then
  redis.call('SET', KEYS[2], 1, 'PX', ARGV[3])
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  return {hits, tonumber(ARGV[3]), 1, tonumber(ARGV[3])}
end
return {hits, ttl, 0, 0}
`;

/**
 * `@nestjs/throttler` storage shared by every API replica through Redis, so
 * the per-IP limit holds behind a load balancer and survives restarts (the
 * built-in store lives in one process's memory).
 *
 * When Redis is unreachable it falls back to that in-memory store instead of
 * failing the request: signup, password reset and invites keep answering
 * during an outage, as they did before, limited per process.
 */
export class RedisThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private readonly memory = new ThrottlerStorageService();
  private degraded = false;

  constructor(private readonly redis: Redis) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    // Not connected: answer from memory now instead of waiting on a timeout.
    if (this.redis.status !== 'ready')
      return this.fallback(key, ttl, limit, blockDuration, throttlerName);
    const hitKey = `${THROTTLE_KEY_PREFIX}${throttlerName}:${key}`;
    try {
      const [totalHits, ttlMs, blocked, blockMs] = (await this.redis.eval(
        INCREMENT_SCRIPT,
        2,
        hitKey,
        `${hitKey}:blocked`,
        ttl,
        limit,
        blockDuration,
      )) as [number, number, number, number];
      if (this.degraded) {
        this.degraded = false;
        this.logger.log('Redis is back: rate limits are shared across replicas again');
      }
      return {
        totalHits,
        timeToExpire: Math.ceil(ttlMs / 1000),
        isBlocked: blocked === 1,
        timeToBlockExpire: Math.ceil(blockMs / 1000),
      };
    } catch (err) {
      return this.fallback(key, ttl, limit, blockDuration, throttlerName, err);
    }
  }

  onApplicationShutdown(): void {
    this.memory.onApplicationShutdown();
  }

  private fallback(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
    err?: unknown,
  ): Promise<ThrottlerStorageRecord> {
    if (!this.degraded) {
      this.degraded = true;
      this.logger.warn(
        `Redis unavailable (${err instanceof Error ? err.message : this.redis.status}): ` +
          'rate limits fall back to this process until it returns',
      );
    }
    return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
  }
}
