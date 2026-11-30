import pino, { stdSerializers, type DestinationStream, type Logger } from 'pino';

/**
 * The worker's logger, set up like the API's request log: JSON lines from
 * `info` up in production, readable and down to `debug` in development,
 * silent in tests.
 */
export function createWorkerLogger(
  nodeEnv = process.env.NODE_ENV,
  destination?: DestinationStream,
): Logger {
  const options = {
    base: { svc: 'worker' },
    level: nodeEnv === 'test' ? 'silent' : nodeEnv === 'production' ? 'info' : 'debug',
    serializers: { err: serializeError },
  };
  if (destination) return pino(options, destination);
  return pino({
    ...options,
    transport:
      nodeEnv === 'production'
        ? undefined
        : { target: 'pino-pretty', options: { singleLine: true } },
  });
}

/**
 * Same rule as the API's error filter: drizzle puts a failed query's bound
 * values (e-mails, password hashes…) in its message, stack and `params`, so
 * log the SQL text and the driver's own error instead.
 */
function serializeError(err: unknown): unknown {
  if (isFailedQuery(err)) {
    const cause = err.cause instanceof Error ? err.cause : undefined;
    const why = cause ? ` — ${cause.name}: ${cause.message}` : '';
    return { type: err.name, message: `Failed query: ${err.query}${why}`, stack: cause?.stack };
  }
  return err instanceof Error ? stdSerializers.err(err) : err;
}

/** drizzle's `DrizzleQueryError`, recognized by shape (`query` + bound `params`). */
function isFailedQuery(err: unknown): err is Error & { query: string } {
  return (
    err instanceof Error &&
    typeof (err as { query?: unknown }).query === 'string' &&
    'params' in err
  );
}

export const workerLogger = createWorkerLogger();
