import { DrizzleQueryError } from 'drizzle-orm';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createWorkerLogger } from './logger';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, next) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      next();
    },
  });
  return { lines, stream };
}

describe('createWorkerLogger', () => {
  it('writes one JSON line per event, with level, service and job context', () => {
    const { lines, stream } = capture();
    const log = createWorkerLogger('production', stream);

    log.info({ jobId: 'build.validate:1', job: 'build.validate' }, 'job completed');

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 30,
      svc: 'worker',
      jobId: 'build.validate:1',
      job: 'build.validate',
      msg: 'job completed',
    });
  });

  it('keeps the error message and stack of a failed job', () => {
    const { lines, stream } = capture();
    const log = createWorkerLogger('production', stream);

    log.error({ jobId: 'j1', err: new Error('scanner timed out') }, 'job failed');

    expect(lines[0]).toMatchObject({ level: 50, err: { message: 'scanner timed out' } });
    expect((lines[0].err as { stack: string }).stack).toContain('logger.spec.ts');
  });

  // drizzle puts a failed query's bound values (e-mails, hashes) in its message,
  // its stack and `params` — the API's error filter logs the SQL text instead.
  it('never writes the bound parameters of a failed query, only the SQL and the cause', () => {
    const { lines, stream } = capture();
    const log = createWorkerLogger('production', stream);
    const failed = new DrizzleQueryError(
      'update users set password_hash = $1 where email = $2',
      ['$argon2id$v=19$secret', 'someone@orbitplay.dev'],
      new Error('canceling statement due to statement timeout'),
    );

    log.error({ jobId: 'j2', err: failed }, 'job failed');

    const line = JSON.stringify(lines[0]);
    expect(line).not.toContain('someone@orbitplay.dev');
    expect(line).not.toContain('argon2id');
    expect(lines[0].err).toMatchObject({
      message: expect.stringContaining('update users set password_hash = $1 where email = $2'),
    });
    expect(line).toContain('canceling statement due to statement timeout');
  });

  it('only logs from info up in production, and nothing in tests', () => {
    const prod = capture();
    createWorkerLogger('production', prod.stream).debug('noise');
    expect(prod.lines).toHaveLength(0);

    const test = capture();
    createWorkerLogger('test', test.stream).error('even errors');
    expect(test.lines).toHaveLength(0);
  });
});
