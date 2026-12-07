import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../infra/database/database.module';
import type { QueuePort } from '../../shared/ports/queue.port';
import type { StoragePort } from '../../shared/ports/storage.port';
import { HealthService } from './health.service';

describe('HealthService', () => {
  let db: { execute: ReturnType<typeof vi.fn> };
  let redis: { ping: ReturnType<typeof vi.fn> };
  let storage: { healthCheck: ReturnType<typeof vi.fn> };
  let queue: { healthCheck: ReturnType<typeof vi.fn> };
  let health: HealthService;

  beforeEach(() => {
    db = { execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]) };
    redis = { ping: vi.fn().mockResolvedValue('PONG') };
    storage = { healthCheck: vi.fn().mockResolvedValue(undefined) };
    queue = { healthCheck: vi.fn().mockResolvedValue(undefined) };
    health = new HealthService(
      db as unknown as Database,
      redis as unknown as Redis,
      storage as unknown as StoragePort,
      queue as unknown as QueuePort,
    );
  });

  afterEach(() => vi.useRealTimers());

  describe('liveness', () => {
    it('is ok without touching any dependency', () => {
      expect(health.liveness()).toEqual({ status: 'ok' });
      expect(db.execute).not.toHaveBeenCalled();
      expect(redis.ping).not.toHaveBeenCalled();
      expect(storage.healthCheck).not.toHaveBeenCalled();
      expect(queue.healthCheck).not.toHaveBeenCalled();
    });
  });

  describe('readiness', () => {
    it('is ready when database, Redis, storage and the queue all answer', async () => {
      await expect(health.readiness()).resolves.toEqual({
        ready: true,
        checks: { database: 'up', redis: 'up', storage: 'up', queue: 'up' },
      });
    });

    it('is not ready when any dependency is down, and names it in the detail', async () => {
      redis.ping.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(health.readiness()).resolves.toEqual({
        ready: false,
        checks: { database: 'up', redis: 'down', storage: 'up', queue: 'up' },
      });
    });

    it('reports a dependency that never answers as down after 3 s', async () => {
      vi.useFakeTimers();
      db.execute.mockReturnValue(new Promise(() => {}));

      const result = health.readiness();
      await vi.advanceTimersByTimeAsync(2_999);
      let settled = false;
      void result.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toEqual({
        ready: false,
        checks: { database: 'down', redis: 'up', storage: 'up', queue: 'up' },
      });
    });

    it('caches the result so a burst of probes costs one dependency round', async () => {
      await health.readiness();
      await health.readiness();
      await health.readiness();

      // Each dependency probed once despite three readiness calls in the window.
      expect(db.execute).toHaveBeenCalledTimes(1);
      expect(redis.ping).toHaveBeenCalledTimes(1);
      expect(storage.healthCheck).toHaveBeenCalledTimes(1);
      expect(queue.healthCheck).toHaveBeenCalledTimes(1);
    });

    it('probes again after the cache window expires', async () => {
      vi.useFakeTimers();
      await health.readiness();
      expect(db.execute).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_001);
      await health.readiness();
      expect(db.execute).toHaveBeenCalledTimes(2);
    });
  });
});
