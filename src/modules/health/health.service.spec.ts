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

  it('is ok when database, Redis and storage answer', async () => {
    await expect(health.check()).resolves.toEqual({
      status: 'ok',
      checks: { database: 'up', redis: 'up', storage: 'up' },
    });
  });

  it('reports the failing dependency down, and the rest up', async () => {
    redis.ping.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(health.check()).resolves.toEqual({
      status: 'error',
      checks: { database: 'up', redis: 'down', storage: 'up' },
    });
  });

  // A probe must never hang: an orchestrator waiting on it can't tell "slow" from "dead".
  it('reports a dependency that never answers as down after 3 s', async () => {
    vi.useFakeTimers();
    db.execute.mockReturnValue(new Promise(() => {}));

    const report = health.check();
    await vi.advanceTimersByTimeAsync(2_999);
    let settled = false;
    void report.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(report).resolves.toEqual({
      status: 'error',
      checks: { database: 'down', redis: 'up', storage: 'up' },
    });
  });

  it('readiness also needs the job queue', async () => {
    await expect(health.checkReady()).resolves.toMatchObject({
      status: 'ok',
      checks: { queue: 'up' },
    });

    queue.healthCheck.mockRejectedValue(new Error('queue unreachable'));
    await expect(health.checkReady()).resolves.toEqual({
      status: 'error',
      checks: { database: 'up', redis: 'up', storage: 'up', queue: 'down' },
    });
    // Liveness doesn't look at the queue: a queue blip mustn't restart the API.
    await expect(health.check()).resolves.toMatchObject({ status: 'ok' });
  });
});
