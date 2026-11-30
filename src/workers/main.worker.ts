import 'dotenv/config';
import { Worker, type Job } from 'bullmq';
import { redisConnectionOptions } from '../infra/queue/connection';
import { attachRedisErrorLogging } from '../infra/redis/redis-error-logging';
import { withTimeout } from '../shared/util/with-timeout';
import { JobName, MAIN_QUEUE } from '../infra/queue/queue.constants';
import { closeWorkerDeps, createWorkerDeps } from './deps';
import { handleJob } from './handle-job';
import { workerLogger } from './logger';

/**
 * Standalone job worker — a SEPARATE process from the API (run with
 * `pnpm dev:worker` / `pnpm start:worker`). Consumes the main BullMQ queue.
 */
function connectionFromEnv() {
  return redisConnectionOptions(process.env.REDIS_URL ?? 'redis://localhost:6379');
}

const RECONCILE_JOB_ID = 'reconcile-stuck-jobs';
const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
/** Boot-time Redis calls fail after this long instead of waiting for Redis forever. */
const BOOT_REDIS_TIMEOUT_MS = 15_000;

async function main(): Promise<void> {
  const deps = await createWorkerDeps();
  const worker = new Worker(MAIN_QUEUE, (job: Job) => handleJob(job, deps), {
    connection: connectionFromEnv(),
  });

  worker.on('ready', () => workerLogger.info({ queue: MAIN_QUEUE }, 'worker ready'));
  worker.on('completed', (job) =>
    workerLogger.info({ jobId: job.id, job: job.name }, 'job completed'),
  );
  worker.on('failed', (job, err) =>
    workerLogger.error({ jobId: job?.id, job: job?.name, err }, 'job failed'),
  );
  // BullMQ: a Worker without an 'error' listener can stop processing on connection errors.
  attachRedisErrorLogging(worker, 'worker', (message) => workerLogger.error(message));

  // OPS-01: the reconciliation sweep is itself just a repeatable job on the
  // same queue — `upsertJobScheduler` makes registering it on every worker
  // boot idempotent (update, not duplicate) once it's already scheduled.
  // With Redis unreachable the producer connection never becomes ready and this call
  // would wait forever; fail the boot instead so the orchestrator restarts the worker.
  await withTimeout(
    deps.queue.upsertJobScheduler(
      RECONCILE_JOB_ID,
      { every: RECONCILE_INTERVAL_MS },
      { name: JobName.RECONCILE_STUCK_JOBS, data: {} },
    ),
    BOOT_REDIS_TIMEOUT_MS,
    'Redis (reconcile scheduler registration)',
  );

  async function shutdown(): Promise<void> {
    workerLogger.info('worker shutting down');
    await worker.close();
    await closeWorkerDeps(deps);
    process.exit(0);
  }
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error: unknown) => {
  workerLogger.fatal({ err: error }, 'worker failed to start');
  process.exit(1);
});
