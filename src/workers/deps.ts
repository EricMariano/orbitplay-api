import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Redis } from 'ioredis';
import postgres from 'postgres';
import { buildConfig } from '../config/configuration';
import { validateEnv } from '../config/env.schema';
import type { Database } from '../infra/database/database.module';
import * as schema from '../infra/database/schema';
import { redisConnectionOptions } from '../infra/queue/connection';
import { BUILD_QUEUE, MAIN_QUEUE } from '../infra/queue/queue.constants';
import { attachRedisErrorLogging } from '../infra/redis/redis-error-logging';
import { ClamdScannerAdapter } from '../infra/scanner/clamd-scanner.adapter';
import { SkippedScannerAdapter } from '../infra/scanner/skipped-scanner.adapter';
import { MinioStorageAdapter } from '../infra/storage/minio-storage.adapter';
import type { MalwareScannerPort } from '../shared/ports/malware-scanner.port';
import type { StoragePort } from '../shared/ports/storage.port';
import { workerLogger } from './logger';

export interface WorkerDeps {
  db: Database;
  storage: StoragePort;
  sql: postgres.Sql;
  /** Lets a processor re-enqueue work (the reconciliation sweep, OPS-01). */
  queue: Queue;
  /** Same, for `build.validate` — it lives on its own queue (see `BUILD_QUEUE`). */
  buildQueue: Queue;
  /** Plain ioredis client — same store the API's heartbeat keys live in (see `heartbeat.store.ts`). */
  redis: Redis;
  /** ClamAV in real runs; the `skipped` no-op only with the dev bypass — see `processBuildValidate`. */
  scanner: MalwareScannerPort;
}

/**
 * Statement ceiling for the worker pool — deliberately well above the API's
 * 30 s: report exports read every session of a test in one unpaginated query
 * and the reconciliation sweeps scan whole tables, and a timed-out export just
 * fails the job. It still exists because the pool has only two connections: a
 * statement that never returns would otherwise take half the worker's database
 * capacity until a restart. The long non-SQL work (ffmpeg, ClamAV, uploads)
 * happens between statements, so it is not counted.
 */
export const WORKER_STATEMENT_TIMEOUT_MS = 5 * 60_000;

export async function createWorkerDeps(): Promise<WorkerDeps> {
  const config = buildConfig(validateEnv(process.env));
  const sql = postgres(config.database.url, {
    max: 2,
    connect_timeout: 10, // seconds
    idle_timeout: 30, // seconds
    connection: { statement_timeout: WORKER_STATEMENT_TIMEOUT_MS },
    onnotice: () => {},
  });
  const db = drizzle(sql, { schema, casing: 'snake_case' });
  const storage = new MinioStorageAdapter(
    new ConfigService({ storage: config.storage }) as ConfigService,
  );
  const queue = new Queue(MAIN_QUEUE, { connection: redisConnectionOptions(config.redis.url) });
  const buildQueue = new Queue(BUILD_QUEUE, {
    connection: redisConnectionOptions(config.redis.url),
  });
  const redis = new Redis(config.redis.url, { maxRetriesPerRequest: null });
  const logRedis = (message: string) => workerLogger.error(message);
  attachRedisErrorLogging(queue, 'redis queue', logRedis);
  attachRedisErrorLogging(buildQueue, 'redis build queue', logRedis);
  attachRedisErrorLogging(redis, 'redis client', logRedis);
  const scanner = config.builds.malwareScanBypass
    ? new SkippedScannerAdapter()
    : new ClamdScannerAdapter(config.builds.clamd);
  return { db, storage, sql, queue, buildQueue, redis, scanner };
}

export async function closeWorkerDeps(deps: WorkerDeps): Promise<void> {
  await deps.queue.close();
  await deps.buildQueue.close();
  await deps.redis.quit();
  await deps.sql.end({ timeout: 5 });
}
