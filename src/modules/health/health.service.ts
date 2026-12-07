import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { DRIZZLE, type Database } from '../../infra/database/database.module';
import { REDIS_CLIENT } from '../../infra/redis/redis.module';
import { QUEUE_PORT, type QueuePort } from '../../shared/ports/queue.port';
import { STORAGE_PORT, type StoragePort } from '../../shared/ports/storage.port';
import { withTimeout } from '../../shared/util/with-timeout';

/** A dependency that doesn't answer in this time is reported `down` (probes must never hang). */
const HEALTH_CHECK_TIMEOUT_MS = 3_000;

/**
 * How long a readiness result is reused before the dependencies are probed
 * again. Keeps `/health/ready` from turning into a cheap amplifier: a burst of
 * anonymous probes costs at most one round of dependency checks per window,
 * not one per request. Short enough that a dependency coming back (or going
 * down) is reflected within a couple of seconds.
 */
const READINESS_CACHE_TTL_MS = 2_000;

export type CheckStatus = 'up' | 'down';

/** Per-dependency detail — logged server-side only, never returned to anonymous callers. */
export interface ReadinessChecks {
  database: CheckStatus;
  redis: CheckStatus;
  storage: CheckStatus;
  queue: CheckStatus;
}

export interface ReadinessResult {
  ready: boolean;
  checks: ReadinessChecks;
}

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);
  /** Last readiness result and when it was computed, for the short cache. */
  private cached?: { at: number; result: ReadinessResult };
  /** In-flight probe, so concurrent requests in the same window share one round. */
  private inFlight?: Promise<ReadinessResult>;

  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(QUEUE_PORT) private readonly queue: QueuePort,
  ) {}

  /**
   * Liveness: does the process itself answer? Touches NO dependency on purpose.
   * The orchestrator uses this to decide whether to restart the container, so a
   * downstream outage (Postgres, Redis, storage) must not make it kill every
   * replica — that's readiness' job (pull the instance out of the LB instead).
   */
  liveness(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * Readiness: can this instance actually serve traffic right now? Probes
   * Postgres, Redis, storage and the BullMQ queue. The result is cached for a
   * short window (see `READINESS_CACHE_TTL_MS`) so repeated probes don't each
   * open connections to every dependency. The returned per-dependency detail
   * is for logging only; the public endpoint reduces it to ready/not-ready so
   * it never advertises which dependency is currently down.
   */
  async readiness(): Promise<ReadinessResult> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < READINESS_CACHE_TTL_MS) {
      return this.cached.result;
    }
    // Collapse a burst within the window onto a single probe round.
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.probe()
      .then((result) => {
        this.cached = { at: Date.now(), result };
        return result;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  private async probe(): Promise<ReadinessResult> {
    const [database, redis, storage, queue] = await Promise.all([
      this.safe(() => this.db.execute(sql`SELECT 1`)),
      this.safe(() => this.redis.ping()),
      this.safe(() => this.storage.healthCheck()),
      this.safe(() => this.queue.healthCheck()),
    ]);

    const checks: ReadinessChecks = { database, redis, storage, queue };
    const ready = Object.values(checks).every((c) => c === 'up');
    if (!ready) {
      const down = Object.entries(checks)
        .filter(([, status]) => status === 'down')
        .map(([name]) => name);
      // Detail stays in the server log; the HTTP response does not leak it.
      this.logger.warn(`readiness not ready: ${down.join(', ')} down`);
    }
    return { ready, checks };
  }

  private async safe(fn: () => Promise<unknown>): Promise<CheckStatus> {
    try {
      await withTimeout(fn(), HEALTH_CHECK_TIMEOUT_MS, 'health check');
      return 'up';
    } catch {
      return 'down';
    }
  }
}
