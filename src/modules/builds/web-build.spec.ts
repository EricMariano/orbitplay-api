import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  corruptEntryData,
  forgeDeclaredSize,
  streamingZip,
} from '../../../test/helpers/sample-zip';
import {
  contentTypeFor,
  extractWebBuild,
  inspectWebBuild,
  normalizeWebPath,
  PLAY_LINK_TTL_SECONDS,
  readZipTail,
  signPlayToken,
  verifyPlayToken,
  WEB_BUILD_FAILURES,
  WEB_BUILD_MAX_FILES,
  WEB_BUILD_MAX_UNPACKED_BYTES,
  type WebBuildExtractOptions,
  type WebBuildPlan,
} from './web-build';

const zip = (files: Record<string, string>) =>
  zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));

describe('normalizeWebPath', () => {
  it.each([
    ['index.html', 'index.html'],
    ['./assets//app.js', 'assets/app.js'],
    ['a/./b/c.png', 'a/b/c.png'],
  ])('normalizes %s', (raw, expected) => {
    expect(normalizeWebPath(raw)).toBe(expected);
  });

  it.each(['../secret', 'a/../../b', '/etc/passwd', 'C:/win.ini', 'a\\b.js', 'a\0b', '', './'])(
    'rejects %j',
    (raw) => {
      expect(normalizeWebPath(raw)).toBeNull();
    },
  );
});

describe('inspectWebBuild', () => {
  it('accepts index.html at the root', () => {
    expect(inspectWebBuild(zip({ 'index.html': '<html>', 'a.js': '' }))).toMatchObject({
      ok: true,
      fileCount: 2,
      root: '',
    });
  });

  it('accepts index.html inside a single top-level folder', () => {
    expect(inspectWebBuild(zip({ 'game/index.html': '', 'game/a.js': '' }))).toMatchObject({
      ok: true,
      root: 'game/',
    });
  });

  it('rejects a zip without an index.html to open', () => {
    expect(inspectWebBuild(zip({ 'a/index.html': '', 'b/x.js': '' }))).toMatchObject({ ok: false });
    expect(inspectWebBuild(zip({ 'game.exe': '' }))).toMatchObject({ ok: false });
  });

  it('rejects entries that would escape the build folder', () => {
    expect(inspectWebBuild(zip({ 'index.html': '', '../../evil.js': '' }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('caminhos inválidos'),
    });
  });

  it('rejects bytes that are not a zip', () => {
    expect(inspectWebBuild(strToU8('PK\u0003\u0004 not really a zip'))).toMatchObject({
      ok: false,
    });
  });

  it('rejects too many files', () => {
    const files: Record<string, string> = { 'index.html': '' };
    for (let i = 0; i < WEB_BUILD_MAX_FILES; i++) files[`f${i}.js`] = '';
    expect(inspectWebBuild(zip(files))).toMatchObject({ ok: false });
  });

  // GHSA-px8p-9vwx-vf98: fflate < 0.8.3 loops forever on this, freezing the worker.
  it('rejects a ZIP64 entry that declares a 0xFFFFFFFF size without the ZIP64 extra field', () => {
    expect(inspectWebBuild(zip64WithoutExtraField())).toMatchObject({ ok: false });
  });
});

/**
 * One stored `index.html` in a ZIP64 archive whose central-directory entry says
 * "the real size is in the ZIP64 extra field" (compressed size 0xFFFFFFFF)
 * but carries no extra field at all.
 */
function zip64WithoutExtraField(): Uint8Array {
  const name = strToU8('index.html');
  const body = strToU8('<html>');
  const local = 30 + name.length + body.length;
  const central = 46 + name.length;
  const out = new Uint8Array(local + central + 56 + 20 + 22);
  const v = new DataView(out.buffer);
  let o = 0;
  // local file header + data
  v.setUint32(o, 0x04034b50, true);
  v.setUint32(o + 18, body.length, true);
  v.setUint32(o + 22, body.length, true);
  v.setUint16(o + 26, name.length, true);
  out.set(name, o + 30);
  out.set(body, o + 30 + name.length);
  o += local;
  // central directory entry: compressed size 0xFFFFFFFF, extra field length 0
  v.setUint32(o, 0x02014b50, true);
  v.setUint32(o + 20, 0xffffffff, true);
  v.setUint32(o + 24, body.length, true);
  v.setUint16(o + 28, name.length, true);
  out.set(name, o + 46);
  o += central;
  // ZIP64 end-of-central-directory record: 1 entry, directory right after the file
  const zip64Eocd = o;
  v.setUint32(o, 0x06064b50, true);
  v.setBigUint64(o + 4, 44n, true);
  v.setBigUint64(o + 24, 1n, true);
  v.setBigUint64(o + 32, 1n, true);
  v.setBigUint64(o + 40, BigInt(central), true);
  v.setBigUint64(o + 48, BigInt(local), true);
  o += 56;
  // ZIP64 locator, then the classic EOCD pointing at it (0xFFFF / 0xFFFFFFFF)
  v.setUint32(o, 0x07064b50, true);
  v.setBigUint64(o + 8, BigInt(zip64Eocd), true);
  v.setUint32(o + 16, 1, true);
  o += 20;
  v.setUint32(o, 0x06054b50, true);
  v.setUint16(o + 8, 0xffff, true);
  v.setUint16(o + 10, 0xffff, true);
  v.setUint32(o + 12, 0xffffffff, true);
  v.setUint32(o + 16, 0xffffffff, true);
  return out;
}

describe('readZipTail', () => {
  it('keeps only the end of the stream, and inspecting it matches inspecting the whole zip', async () => {
    const files: Record<string, string> = { 'index.html': '<html>' };
    for (let i = 0; i < 50; i++) files[`assets/f${i}.js`] = 'x'.repeat(2_000 + i);
    const whole = zip(files);

    const tail = await readZipTail(chunked(whole, 1_000), 8_192);

    expect(tail.bytes.length).toBeLessThanOrEqual(8_192);
    expect(tail.offset).toBe(whole.length - tail.bytes.length);
    expect(inspectWebBuild(tail.bytes, tail.offset)).toEqual(inspectWebBuild(whole));
  });

  it('refuses a central directory that does not fit in the tail', async () => {
    const files: Record<string, string> = { 'index.html': '' };
    for (let i = 0; i < 200; i++) files[`f${i}.js`] = '';
    const tail = await readZipTail(chunked(zip(files), 4_096), 1_024);
    expect(inspectWebBuild(tail.bytes, tail.offset)).toMatchObject({
      ok: false,
      code: 'WEB_BUILD_ZIP_INVALID',
    });
  });
});

/** A Readable over `bytes` in fixed-size chunks, counting how many were pulled. */
function chunked(bytes: Uint8Array, size: number): Readable & { pulled: () => number } {
  let pulled = 0;
  const parts: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += size) parts.push(Buffer.from(bytes.subarray(i, i + size)));
  const stream = Readable.from(
    (function* () {
      for (const part of parts) {
        pulled++;
        yield part;
      }
    })(),
    { highWaterMark: 1 },
  );
  return Object.assign(stream, { pulled: () => pulled, total: parts.length });
}

async function readAll(body: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function planOf(bytes: Uint8Array): WebBuildPlan {
  const inspection = inspectWebBuild(bytes);
  if (!inspection.ok) throw new Error(inspection.reason);
  return inspection;
}

/** Runs the extraction into an in-memory "bucket". */
async function extractToMemory(
  bytes: Uint8Array,
  options: Partial<WebBuildExtractOptions> & { chunkSize?: number } = {},
) {
  const { chunkSize = 64 * 1024, ...overrides } = options;
  const stored = new Map<string, Buffer>();
  const source = chunked(bytes, chunkSize);
  const result = await extractWebBuild(source, planOf(bytes), {
    maxUnpackedBytes: WEB_BUILD_MAX_UNPACKED_BYTES,
    maxConcurrentUploads: 8,
    upload: async (path, body) => {
      stored.set(path, await readAll(body));
    },
    ...overrides,
  });
  return { result, stored, source };
}

describe('extractWebBuild', () => {
  it('uploads the files re-rooted, without junk or folders', async () => {
    const { result, stored } = await extractToMemory(
      zip({ 'g/index.html': 'hi', 'g/js/a.js': 'x', 'g/.DS_Store': '', '__MACOSX/g/._a': '' }),
    );
    expect(result).toEqual({ ok: true, fileCount: 2, unpackedBytes: 3 });
    expect([...stored.keys()].sort()).toEqual(['index.html', 'js/a.js']);
    expect(stored.get('index.html')?.toString()).toBe('hi');
  });

  it('reads zips written with data descriptors, even when the data contains zip signatures', async () => {
    // Stored + data descriptor: without the directory's sizes a streaming
    // parser has to hunt for the end of the entry and stops at these bytes.
    const tricky = Buffer.concat([
      Buffer.from('antes '),
      Buffer.from([0x50, 0x4b, 0x07, 0x08]),
      Buffer.from(' meio '),
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from(' fim'),
    ]);
    const bytes = streamingZip([
      { name: 'index.html', content: '<html>' },
      { name: 'data.bin', content: tricky, stored: true },
      { name: 'big.bin', zeros: 3 * 1024 * 1024 },
    ]);

    const { result, stored } = await extractToMemory(bytes, { chunkSize: 1_000 });

    expect(result).toMatchObject({ ok: true, fileCount: 3 });
    expect(stored.get('data.bin')?.equals(tricky)).toBe(true);
    expect(stored.get('big.bin')?.length).toBe(3 * 1024 * 1024);
  });

  it('aborts a zip bomb on the bytes actually inflated, not the declared size', async () => {
    const limit = 1024 * 1024;
    const bomb = forgeDeclaredSize(
      streamingZip([
        { name: 'index.html', content: '<html>' },
        { name: 'bomb.bin', zeros: 32 * 1024 * 1024 },
      ]),
      'bomb.bin',
      1024,
    );
    // The lie gets past the declared-size check…
    expect(planOf(bomb).unpackedBytes).toBeLessThan(limit);

    const { result, stored, source } = await extractToMemory(bomb, {
      maxUnpackedBytes: limit,
      chunkSize: 1_024,
    });

    expect(result).toEqual({
      ok: false,
      code: 'WEB_BUILD_UNPACKED_TOO_LARGE',
      reason: WEB_BUILD_FAILURES.WEB_BUILD_UNPACKED_TOO_LARGE,
    });
    // …but the extraction stopped right after the limit: most of the zip was never read,
    // and the bomb's upload was cut short instead of stored.
    expect(source.pulled()).toBeLessThan(bomb.length / 1_024 / 4);
    expect(stored.has('bomb.bin')).toBe(false);
  });

  it('fails a corrupt entry cleanly, after every upload has settled', async () => {
    const corrupt = corruptEntryData(
      zip({ 'index.html': '<html>', 'js/game.js': 'run()'.repeat(100) }),
      'js/game.js',
    );
    let inFlight = 0;
    const stored = new Set<string>();
    const { result } = await extractToMemory(corrupt, {
      upload: async (path, body) => {
        inFlight++;
        try {
          await readAll(body);
          stored.add(path);
        } finally {
          inFlight--;
        }
      },
    });
    expect(result).toMatchObject({ ok: false, code: 'WEB_BUILD_ZIP_INVALID' });
    // index.html (before the corrupt entry) may have been stored — the caller removes it;
    // the corrupt file never is, and nothing is still uploading.
    expect(stored.has('js/game.js')).toBe(false);
    expect(inFlight).toBe(0);
  });

  it('fails a truncated zip cleanly', async () => {
    const whole = zip({ 'index.html': '<html>', 'a.js': 'x'.repeat(10_000) });
    const plan = planOf(whole);
    const result = await extractWebBuild(chunked(whole.subarray(0, 100), 64), plan, {
      maxUnpackedBytes: WEB_BUILD_MAX_UNPACKED_BYTES,
      maxConcurrentUploads: 8,
      upload: async (_path, body) => {
        await readAll(body);
      },
    });
    expect(result).toMatchObject({ ok: false, code: 'WEB_BUILD_ZIP_INVALID' });
  });

  it('reports an upload failure and stops the other uploads', async () => {
    const files: Record<string, string> = { 'index.html': '<html>' };
    for (let i = 0; i < 20; i++) files[`f${i}.js`] = String(i);
    const { result } = await extractToMemory(zip(files), {
      upload: async (path, body) => {
        if (path === 'f3.js') throw new Error('minio down');
        await readAll(body);
      },
    });
    expect(result).toMatchObject({ ok: false, code: 'WEB_BUILD_PUBLISH_FAILED' });
  });

  it('pauses the source while an upload is not taking the inflated bytes (backpressure)', async () => {
    const bytes = streamingZip([
      { name: 'index.html', content: '<html>' },
      { name: 'big.bin', zeros: 16 * 1024 * 1024 },
    ]);
    const source = chunked(bytes, 512);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const extraction = extractWebBuild(source, planOf(bytes), {
      maxUnpackedBytes: WEB_BUILD_MAX_UNPACKED_BYTES,
      maxConcurrentUploads: 8,
      upload: async (path, body) => {
        if (path === 'big.bin') await released; // a stalled upload
        await readAll(body);
      },
    });

    for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve));
    const pulledWhileStalled = source.pulled();
    expect(pulledWhileStalled).toBeLessThan(bytes.length / 512 / 2);

    release();
    expect(await extraction).toMatchObject({ ok: true, unpackedBytes: 16 * 1024 * 1024 + 6 });
    expect(source.pulled()).toBeGreaterThan(pulledWhileStalled);
  });

  it('gives the event loop turns while inflating', async () => {
    const bytes = zipSync({
      'index.html': strToU8('<html>'),
      'noise.bin': randomBytes(1024 * 1024),
    });
    let ticks = 0;
    let running = true;
    const tick = () => {
      if (!running) return;
      ticks++;
      setImmediate(tick);
    };
    setImmediate(tick);

    const { result } = await extractToMemory(bytes, { chunkSize: 1024 * 1024 });
    running = false;

    expect(result).toMatchObject({ ok: true });
    // ~1 MiB of incompressible data is ~64 inflate steps, each followed by a turn.
    expect(ticks).toBeGreaterThan(32);
  });
});

describe('contentTypeFor', () => {
  it('maps common web assets and falls back to octet-stream', () => {
    expect(contentTypeFor('index.html')).toBe('text/html; charset=utf-8');
    expect(contentTypeFor('game.WASM')).toBe('application/wasm');
    expect(contentTypeFor('data.bin')).toBe('application/octet-stream');
  });
});

describe('play tokens', () => {
  const now = Date.UTC(2026, 10, 9, 12, 0, 0);

  it('round-trips for the same build until it expires', () => {
    const { token, expiresAt } = signPlayToken('s3cret', 'build-1', now);
    expect(expiresAt.getTime()).toBe(now + PLAY_LINK_TTL_SECONDS * 1000);
    expect(verifyPlayToken('s3cret', 'build-1', token, now + 1000)).toBe(true);
    expect(verifyPlayToken('s3cret', 'build-1', token, expiresAt.getTime())).toBe(false);
  });

  it('does not verify for another build, secret, or a tampered expiry', () => {
    const { token } = signPlayToken('s3cret', 'build-1', now);
    expect(verifyPlayToken('s3cret', 'build-2', token, now)).toBe(false);
    expect(verifyPlayToken('other', 'build-1', token, now)).toBe(false);
    const [exp, sig] = token.split('.');
    expect(verifyPlayToken('s3cret', 'build-1', `${Number(exp) + 3600}.${sig}`, now)).toBe(false);
  });
});
