import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import { afterEach, describe, expect, it } from 'vitest';
import { LOG_REDACT_PATHS, redactPlayToken, serializeRequest } from './log-redaction';

const BUILD = '01920000-0000-7000-8000-00000000beef';
const TOKEN = '1767225600.c2lnbmF0dXJl';

describe('redactPlayToken', () => {
  it.each([
    [`/builds/${BUILD}/play/${TOKEN}/index.html`, `/builds/${BUILD}/play/[REDACTED]/index.html`],
    [`/builds/${BUILD}/play/${TOKEN}/a/b.js?v=2`, `/builds/${BUILD}/play/[REDACTED]/a/b.js?v=2`],
    [`/api/builds/${BUILD}/play/${TOKEN}/x`, `/api/builds/${BUILD}/play/[REDACTED]/x`],
  ])('hides the token in %s', (url, expected) => {
    expect(redactPlayToken(url)).toBe(expected);
  });

  it.each([`/builds/${BUILD}`, `/builds/${BUILD}/download-url`, '/games?play=1', '/health'])(
    'leaves %s alone',
    (url) => {
      expect(redactPlayToken(url)).toBe(url);
    },
  );
});

describe('serializeRequest', () => {
  it('drops the route params of a play request, which repeat the token', () => {
    const out = serializeRequest({
      method: 'GET',
      url: `/builds/${BUILD}/play/${TOKEN}/index.html`,
      params: { id: BUILD, token: TOKEN, path: ['index.html'] },
    });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(out).toMatchObject({
      method: 'GET',
      url: `/builds/${BUILD}/play/[REDACTED]/index.html`,
    });
  });

  it('keeps every other request as it was', () => {
    const req = { method: 'GET', url: '/games/1', params: { id: '1' } };
    expect(serializeRequest(req)).toEqual(req);
  });
});

describe('request log line (pino-http with the app settings)', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

  async function logLineFor(path: string, headers: Record<string, string> = {}): Promise<string> {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, next) {
        lines.push(chunk.toString());
        next();
      },
    });
    const log = pinoHttp({
      logger: pino(sink),
      serializers: { req: serializeRequest },
      redact: LOG_REDACT_PATHS,
    });
    server = createServer((req, res) => {
      log(req, res);
      res.end('ok');
    });
    await new Promise<void>((ready) => server!.listen(0, '127.0.0.1', ready));
    const { port } = server.address() as AddressInfo;
    await fetch(`http://127.0.0.1:${port}${path}`, { headers });
    await new Promise((settle) => setImmediate(settle));
    return lines.join('');
  }

  it('never writes the play token', async () => {
    const line = await logLineFor(`/builds/${BUILD}/play/${TOKEN}/index.html?x=1`);
    expect(line).toContain('request completed');
    expect(line).not.toContain(TOKEN);
    expect(line).toContain(`/builds/${BUILD}/play/[REDACTED]/index.html?x=1`);
  });

  it('still hides the credential headers', async () => {
    const line = await logLineFor('/games', { authorization: 'Bearer abc.def', cookie: 'rt=xyz' });
    expect(line).toContain('"url":"/games"');
    expect(line).not.toContain('abc.def');
    expect(line).not.toContain('rt=xyz');
  });
});
