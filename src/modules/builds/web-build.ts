import { createHmac, timingSafeEqual } from 'node:crypto';
import { PassThrough, type Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Unzip, UnzipInflate } from 'fflate';

/**
 * Web builds (`platform: 'web'`, `.zip`) run inside the player's browser: on
 * validation the worker unpacks them under `webBuildPrefix` and the API serves
 * those files to a sandboxed iframe (`GET /builds/:id/play/:token/*path`).
 * The zip rules live here so the worker, the service and the specs share them.
 */

/** A web zip bigger than this is still a valid download, just not playable in the browser. */
export const WEB_BUILD_MAX_ZIP_BYTES = 200 * 1024 * 1024;
/**
 * Ceiling on the bytes the inflater actually produces for one build — the
 * guard against zip bombs. The sizes the zip declares are checked against it
 * too, but only as an early reject: the studio writes them.
 */
export const WEB_BUILD_MAX_UNPACKED_BYTES = 500 * 1024 * 1024;
export const WEB_BUILD_MAX_FILES = 5_000;
export const WEB_BUILD_ENTRY_FILE = 'index.html';
/** The central directory is read from the zip's tail; a bigger directory is refused. */
export const WEB_BUILD_MAX_DIRECTORY_BYTES = 8 * 1024 * 1024;

/**
 * Compressed bytes handed to the inflater per step. Deflate expands at most
 * ~1032×, so one step never produces more than ~16 MB before the limit and
 * the backpressure checks run again.
 */
const INFLATE_STEP_BYTES = 16 * 1024;
/** Inflated bytes buffered per file before the extraction waits for its upload. */
const UPLOAD_BUFFER_BYTES = 1024 * 1024;

/** How long a play link stays valid — long enough for one gameplay session. */
export const PLAY_LINK_TTL_SECONDS = 4 * 60 * 60;

/** Stable failure codes (logged by the worker) and the message stored on the build. */
export const WEB_BUILD_FAILURES = {
  WEB_BUILD_ZIP_TOO_LARGE: 'Build web grande demais para rodar no navegador (máx. 200 MB)',
  WEB_BUILD_ZIP_INVALID: 'Arquivo .zip corrompido ou ilegível',
  WEB_BUILD_UNSAFE_PATH: 'O .zip contém caminhos inválidos (ex.: "../")',
  WEB_BUILD_TOO_MANY_FILES: `Build web com arquivos demais (máx. ${WEB_BUILD_MAX_FILES})`,
  WEB_BUILD_UNPACKED_TOO_LARGE: 'Build web grande demais depois de descompactada (máx. 500 MB)',
  WEB_BUILD_NO_ENTRY_FILE:
    'Build web precisa de um index.html na raiz do .zip (ou numa única pasta)',
  WEB_BUILD_PUBLISH_FAILED: 'Não foi possível publicar os arquivos da build web',
} as const;

export type WebBuildFailureCode = keyof typeof WEB_BUILD_FAILURES;
export type WebBuildFailure = { ok: false; code: WebBuildFailureCode; reason: string };

export function webBuildFailure(code: WebBuildFailureCode): WebBuildFailure {
  return { ok: false, code, reason: WEB_BUILD_FAILURES[code] };
}

/** One central-directory entry, in the order its local header appears in the file. */
export interface WebBuildEntry {
  /** Offset of the entry's local header. */
  offset: number;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  declaredSize: number;
  /** Path it is published under (re-rooted), or `null` for folders, OS junk and shadowed duplicates. */
  target: string | null;
}

export interface WebBuildPlan {
  root: string;
  fileCount: number;
  /** Sum of the DECLARED sizes — informative only, the extraction counts real bytes. */
  unpackedBytes: number;
  entries: WebBuildEntry[];
  /** Where the central directory starts: no file data lies past it. */
  dataEnd: number;
}

export type WebBuildInspection = ({ ok: true } & WebBuildPlan) | WebBuildFailure;

/**
 * Normalizes a path from a zip entry or a request URL: forward slashes, no
 * empty/`.` segments, and anything that could climb out of the build root
 * (`..`, absolute paths, drive letters, NUL) rejected outright — `null`.
 */
export function normalizeWebPath(raw: string): string | null {
  if (raw.includes('\0') || raw.includes('\\')) return null;
  if (raw.startsWith('/') || /^[a-z]:/i.test(raw)) return null;
  const segments = raw.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0 || segments.some((s) => s === '..')) return null;
  return segments.join('/');
}

/** OS junk that zip tools add and nobody serves. */
function isJunk(path: string): boolean {
  return path.startsWith('__MACOSX/') || path.split('/').some((s) => s === '.DS_Store');
}

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const END_OF_DIRECTORY_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_END_OF_DIRECTORY_SIG = 0x06064b50;
/** General-purpose flag: sizes/CRC live in a data descriptor after the data. */
const DATA_DESCRIPTOR_FLAG = 0x0008;
const UTF8_NAME_FLAG = 0x0800;

const u16 = (d: Uint8Array, i: number): number => d[i] | (d[i + 1] << 8);
const u32 = (d: Uint8Array, i: number): number =>
  (d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24)) >>> 0;
const u64 = (d: Uint8Array, i: number): number => u32(d, i) + u32(d, i + 4) * 2 ** 32;

function asBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  return Buffer.from(chunk as string);
}

/**
 * Streams the whole object once and keeps only its last `maxBytes` — where the
 * central directory lives. Memory stays at `maxBytes` (plus one chunk) no
 * matter how big the zip is.
 */
export async function readZipTail(
  source: AsyncIterable<unknown>,
  maxBytes: number = WEB_BUILD_MAX_DIRECTORY_BYTES,
): Promise<{ bytes: Uint8Array; offset: number }> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let total = 0;
  for await (const raw of source) {
    const chunk = asBytes(raw);
    chunks.push(chunk);
    kept += chunk.length;
    total += chunk.length;
    while (chunks.length > 1 && kept - chunks[0].length >= maxBytes) {
      kept -= chunks.shift()!.length;
    }
  }
  const joined = Buffer.concat(chunks);
  const bytes = joined.length > maxBytes ? joined.subarray(joined.length - maxBytes) : joined;
  return { bytes, offset: total - bytes.length };
}

interface DirectoryEntry extends Omit<WebBuildEntry, 'target'> {
  name: string;
}

/** The ZIP64 extended-information extra field (id 1), as 8-byte values. */
function zip64Values(d: Uint8Array, start: number, length: number): number[] | null {
  for (let i = start; i + 4 <= start + length; i += 4 + u16(d, i + 2)) {
    if (u16(d, i) !== 1) continue;
    const values: number[] = [];
    for (let j = i + 4; j + 8 <= Math.min(i + 4 + u16(d, i + 2), start + length); j += 8) {
      values.push(u64(d, j));
    }
    return values;
  }
  return null;
}

/**
 * Parses the end-of-central-directory record (ZIP64 included) and the
 * directory itself out of the zip's tail. `base` is the absolute offset of
 * `tail[0]`. `null` when the bytes are not a readable zip.
 */
function readCentralDirectory(
  tail: Uint8Array,
  base: number,
): { entries: DirectoryEntry[]; dataEnd: number } | 'too_many' | null {
  let e = tail.length - 22;
  for (; e >= 0 && u32(tail, e) !== END_OF_DIRECTORY_SIG; e--) {
    if (tail.length - e > 22 + 0xffff) return null;
  }
  if (e < 0) return null;
  let count = u16(tail, e + 10);
  let size = u32(tail, e + 12);
  let start = u32(tail, e + 16);
  let directoryEnd = e;
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) {
    const locator = e - 20;
    if (locator < 0 || u32(tail, locator) !== ZIP64_LOCATOR_SIG) return null;
    const record = u64(tail, locator + 8) - base;
    if (record < 0 || record + 56 > locator || u32(tail, record) !== ZIP64_END_OF_DIRECTORY_SIG) {
      return null;
    }
    count = u64(tail, record + 32);
    size = u64(tail, record + 40);
    start = u64(tail, record + 48);
    directoryEnd = record;
  }
  let p = start - base;
  if (p < 0) return count > WEB_BUILD_MAX_FILES ? 'too_many' : null;
  if (p + size > directoryEnd) return null;

  const entries: DirectoryEntry[] = [];
  for (let k = 0; k < count; k++) {
    if (p + 46 > directoryEnd || u32(tail, p) !== CENTRAL_HEADER_SIG) return null;
    const flags = u16(tail, p + 8);
    const nameLength = u16(tail, p + 28);
    const extraStart = p + 46 + nameLength;
    const extraLength = u16(tail, p + 30);
    const next = extraStart + extraLength + u16(tail, p + 32);
    if (next > directoryEnd) return null;
    let declaredSize = u32(tail, p + 24);
    let compressedSize = u32(tail, p + 20);
    let offset = u32(tail, p + 42);
    if (declaredSize === 0xffffffff || compressedSize === 0xffffffff || offset === 0xffffffff) {
      const values = zip64Values(tail, extraStart, extraLength);
      if (!values) return null;
      if (declaredSize === 0xffffffff) declaredSize = values.shift() ?? NaN;
      if (compressedSize === 0xffffffff) compressedSize = values.shift() ?? NaN;
      if (offset === 0xffffffff) offset = values.shift() ?? NaN;
      if ([declaredSize, compressedSize, offset].some(Number.isNaN)) return null;
    }
    entries.push({
      name: Buffer.from(tail.buffer, tail.byteOffset + p + 46, nameLength).toString(
        flags & UTF8_NAME_FLAG ? 'utf8' : 'latin1',
      ),
      offset,
      method: u16(tail, p + 10),
      flags,
      crc: u32(tail, p + 16),
      compressedSize,
      declaredSize,
    });
    p = next;
  }
  return { entries, dataEnd: start };
}

/**
 * Reads only the zip's central directory (no inflating) and decides where the
 * build root is: `index.html` at the top, or inside a single top-level folder
 * (what "compress this folder" produces). Rejects unsafe paths and too many
 * files, and the declared sizes as an early reject — the extraction enforces
 * the real size. `tail` is the end of the zip (`readZipTail`), `tailOffset`
 * where it starts; a whole zip is `inspectWebBuild(zip)`.
 */
export function inspectWebBuild(tail: Uint8Array, tailOffset = 0): WebBuildInspection {
  if (tailOffset + tail.length > WEB_BUILD_MAX_ZIP_BYTES) {
    return webBuildFailure('WEB_BUILD_ZIP_TOO_LARGE');
  }
  const directory = readCentralDirectory(tail, tailOffset);
  if (directory === 'too_many') return webBuildFailure('WEB_BUILD_TOO_MANY_FILES');
  if (!directory) return webBuildFailure('WEB_BUILD_ZIP_INVALID');

  // Read sequentially later, so every entry must sit, whole and in order,
  // before the directory — overlapping entries are a classic zip bomb.
  const ordered = [...directory.entries].sort((a, b) => a.offset - b.offset);
  for (const [i, entry] of ordered.entries()) {
    const nextStart = ordered[i + 1]?.offset ?? directory.dataEnd;
    if (entry.offset + 30 + entry.compressedSize > nextStart) {
      return webBuildFailure('WEB_BUILD_ZIP_INVALID');
    }
    if (entry.compressedSize > 0 && entry.method !== 0 && entry.method !== 8) {
      return webBuildFailure('WEB_BUILD_ZIP_INVALID');
    }
  }

  const files: { path: string; entry: DirectoryEntry }[] = [];
  let unsafe = false;
  for (const entry of directory.entries) {
    if (entry.name.endsWith('/')) continue;
    const path = normalizeWebPath(entry.name);
    if (!path) unsafe = true;
    else if (!isJunk(path)) files.push({ path, entry });
  }
  if (unsafe) return webBuildFailure('WEB_BUILD_UNSAFE_PATH');
  if (files.length > WEB_BUILD_MAX_FILES) return webBuildFailure('WEB_BUILD_TOO_MANY_FILES');
  const unpackedBytes = files.reduce((sum, f) => sum + f.entry.declaredSize, 0);
  if (unpackedBytes > WEB_BUILD_MAX_UNPACKED_BYTES) {
    return webBuildFailure('WEB_BUILD_UNPACKED_TOO_LARGE');
  }
  const root = findRoot(files.map((f) => f.path));
  if (root === null) return webBuildFailure('WEB_BUILD_NO_ENTRY_FILE');

  // A path listed twice is published once, from its last directory entry.
  const byTarget = new Map<string, DirectoryEntry>();
  for (const { path, entry } of files) {
    const relative = path.startsWith(root) ? path.slice(root.length) : '';
    if (relative) byTarget.set(relative, entry);
  }
  const targets = new Map([...byTarget].map(([target, entry]) => [entry, target]));
  return {
    ok: true,
    root,
    fileCount: files.length,
    unpackedBytes,
    dataEnd: directory.dataEnd,
    entries: ordered.map((entry) => ({
      offset: entry.offset,
      method: entry.method,
      flags: entry.flags,
      crc: entry.crc,
      compressedSize: entry.compressedSize,
      declaredSize: entry.declaredSize,
      target: targets.get(entry) ?? null,
    })),
  };
}

function findRoot(paths: string[]): string | null {
  if (paths.includes(WEB_BUILD_ENTRY_FILE)) return '';
  const tops = new Set(paths.map((p) => p.split('/')[0]));
  if (tops.size !== 1) return null;
  const [top] = tops;
  return paths.includes(`${top}/${WEB_BUILD_ENTRY_FILE}`) ? `${top}/` : null;
}

interface HeaderPatch {
  at: number;
  bytes: Uint8Array;
  /** Compare instead of write: the local header signature must be where the directory says. */
  check: boolean;
}

function le(value: number, width: 2 | 4): number[] {
  return Array.from({ length: width }, (_, i) => (value >>> (8 * i)) & 0xff);
}

/**
 * The streaming parser reads each local header, but a header written with a
 * data descriptor has no sizes, and the parser then hunts the data for the
 * next signature — compressed bytes can contain one by chance. Rewriting each
 * local header with the directory's sizes (descriptor flag cleared) makes the
 * parser consume exactly the bytes the directory assigns to the entry.
 */
function headerPatches(entries: WebBuildEntry[]): HeaderPatch[] {
  return entries.flatMap((entry) => [
    { at: entry.offset, bytes: Uint8Array.from(le(LOCAL_HEADER_SIG, 4)), check: true },
    {
      at: entry.offset + 6,
      bytes: Uint8Array.from(le(entry.flags & ~DATA_DESCRIPTOR_FLAG, 2)),
      check: false,
    },
    {
      at: entry.offset + 14,
      bytes: Uint8Array.from([
        ...le(entry.crc, 4),
        ...le(entry.compressedSize, 4),
        ...le(entry.declaredSize, 4),
      ]),
      check: false,
    },
  ]);
}

/** Applies the patches overlapping `[start, start + slice.length)`; `null` on a signature mismatch. */
function patchSlice(
  slice: Uint8Array,
  start: number,
  patches: HeaderPatch[],
  cursor: { next: number },
): Uint8Array | null {
  const end = start + slice.length;
  while (
    cursor.next < patches.length &&
    patches[cursor.next].at + patches[cursor.next].bytes.length <= start
  ) {
    cursor.next++;
  }
  let out = slice;
  for (let k = cursor.next; k < patches.length && patches[k].at < end; k++) {
    const { at, bytes, check } = patches[k];
    for (let j = Math.max(0, start - at); j < bytes.length && at + j < end; j++) {
      const index = at + j - start;
      if (check) {
        if (out[index] !== bytes[j]) return null;
      } else {
        if (out === slice) out = new Uint8Array(slice);
        out[index] = bytes[j];
      }
    }
  }
  return out;
}

/** Resolves once `body` takes more data (or is gone). */
function drained(body: PassThrough): Promise<void> {
  if (body.destroyed || !body.writableNeedDrain) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      body.off('drain', done);
      body.off('close', done);
      resolve();
    };
    body.on('drain', done);
    body.on('close', done);
  });
}

export interface WebBuildExtractOptions {
  /** Abort once this many bytes have come out of the inflater (all entries together). */
  maxUnpackedBytes: number;
  /** Files whose upload may still be in flight while the next ones inflate. */
  maxConcurrentUploads: number;
  /**
   * Stores one file. Must read `body` to the end before resolving, and reject
   * when `body` is destroyed before its end — that is how an abort stops it.
   */
  upload: (path: string, body: Readable) => Promise<void>;
}

export type WebBuildExtraction =
  { ok: true; fileCount: number; unpackedBytes: number } | WebBuildFailure;

/**
 * Streams the zip `inspectWebBuild` approved through `fflate.Unzip` and hands
 * every published file to `upload` as it inflates, re-rooted so `index.html`
 * sits at the top — nothing accumulates beyond the upload buffers.
 *
 * - Size: the bytes that actually leave the inflater are counted (per entry
 *   and in total); past `maxUnpackedBytes` the extraction aborts right away,
 *   whatever the zip declared.
 * - Backpressure: the source is pulled one chunk at a time and inflated in
 *   small steps; after each step it waits until the current file's upload
 *   has taken the buffered bytes, and while `maxConcurrentUploads` uploads
 *   are still in flight.
 * - Abort (size, corrupt zip, storage error): the source is destroyed, every
 *   unfinished upload body is destroyed (so its upload rejects), and the
 *   result comes back only once every upload has settled — the caller can
 *   then remove what was stored without racing an upload still running.
 *
 * Never throws for a bad zip or a storage failure: those are a `WebBuildFailure`.
 */
export async function extractWebBuild(
  source: Readable,
  plan: WebBuildPlan,
  options: WebBuildExtractOptions,
): Promise<WebBuildExtraction> {
  const state = {
    failed: null as WebBuildFailureCode | null,
    /** Body of the file being inflated now — the one backpressure waits on. */
    current: null as PassThrough | null,
  };
  const fail = (code: WebBuildFailureCode) => {
    state.failed ??= code;
  };
  const open = new Set<PassThrough>();
  const pending = new Set<Promise<void>>();
  let nextEntry = 0;
  let finishedEntries = 0;
  let published = 0;
  let unpackedBytes = 0;

  const startUpload = (path: string): PassThrough => {
    const body = new PassThrough({ highWaterMark: UPLOAD_BUFFER_BYTES });
    open.add(body);
    const settled: Promise<void> = Promise.resolve()
      .then(() => options.upload(path, body))
      .then(
        () => {
          published++;
        },
        () => {
          fail('WEB_BUILD_PUBLISH_FAILED');
          body.destroy();
        },
      )
      .finally(() => pending.delete(settled));
    pending.add(settled);
    return body;
  };

  const unzip = new Unzip((file) => {
    const entry = plan.entries[nextEntry++];
    // More local headers than directory entries: not the zip we inspected.
    if (!entry || state.failed) return fail('WEB_BUILD_ZIP_INVALID');
    const body = entry.target === null ? null : startUpload(entry.target);
    state.current = body;
    let entryBytes = 0;
    file.ondata = (err, data, final) => {
      if (state.failed) return;
      if (err) return fail('WEB_BUILD_ZIP_INVALID');
      // Junk and folders are inflated too (their bytes still cost CPU) and
      // count toward the limit; only published files are uploaded.
      entryBytes += data.length;
      unpackedBytes += data.length;
      if (entryBytes > options.maxUnpackedBytes || unpackedBytes > options.maxUnpackedBytes) {
        file.terminate();
        return fail('WEB_BUILD_UNPACKED_TOO_LARGE');
      }
      if (body && data.length > 0) body.write(data);
      if (final) {
        finishedEntries++;
        if (body) {
          body.end();
          open.delete(body);
        }
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);

  const patches = headerPatches(plan.entries);
  const cursor = { next: 0 };
  let position = 0;
  try {
    for await (const raw of source) {
      const chunk = asBytes(raw);
      // Only the entries' data goes to the parser; the directory was read already.
      const usable = Math.max(0, Math.min(chunk.length, plan.dataEnd - position));
      for (let at = 0; at < usable && !state.failed; at += INFLATE_STEP_BYTES) {
        const slice = patchSlice(
          chunk.subarray(at, Math.min(usable, at + INFLATE_STEP_BYTES)),
          position + at,
          patches,
          cursor,
        );
        if (!slice) {
          fail('WEB_BUILD_ZIP_INVALID');
          break;
        }
        try {
          unzip.push(slice);
        } catch {
          fail('WEB_BUILD_ZIP_INVALID');
          break;
        }
        if (state.current) await drained(state.current);
        while (!state.failed && pending.size >= options.maxConcurrentUploads) {
          await Promise.race(pending);
        }
        // Inflating is synchronous: give the event loop a turn between steps.
        await nextTurn();
      }
      position += chunk.length;
      if (state.failed || position >= plan.dataEnd) break;
    }
    if (!state.failed && position < plan.dataEnd) fail('WEB_BUILD_ZIP_INVALID');
    if (!state.failed) {
      try {
        unzip.push(new Uint8Array(0), true);
      } catch {
        fail('WEB_BUILD_ZIP_INVALID');
      }
    }
    // Every entry the directory lists must have been read to its end.
    if (
      !state.failed &&
      (nextEntry !== plan.entries.length || finishedEntries !== plan.entries.length)
    ) {
      fail('WEB_BUILD_ZIP_INVALID');
    }
  } catch {
    // The source stream itself failed (storage read error).
    fail('WEB_BUILD_PUBLISH_FAILED');
  } finally {
    source.destroy();
    if (state.failed) for (const body of open) body.destroy();
  }
  while (pending.size > 0) await Promise.allSettled([...pending]);
  if (state.failed) return webBuildFailure(state.failed);
  return { ok: true, fileCount: published, unpackedBytes };
}

const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  wasm: 'application/wasm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
};

export function contentTypeFor(path: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return (ext && CONTENT_TYPES[ext]) || 'application/octet-stream';
}

function playSignature(secret: string, buildId: string, expiresAtSec: number): string {
  // Domain-separated from the JWTs signed with the same secret.
  return createHmac('sha256', secret)
    .update(`orbitplay:build-play:${buildId}:${expiresAtSec}`)
    .digest('base64url');
}

/**
 * The token lives in the URL path (`/builds/:id/play/<token>/index.html`), so
 * every relative asset the game loads carries it too — an iframe can't send
 * an `Authorization` header. Format: `<expiresAtSec>.<hmac>`.
 */
export function signPlayToken(
  secret: string,
  buildId: string,
  nowMs: number = Date.now(),
): { token: string; expiresAt: Date } {
  const expiresAtSec = Math.floor(nowMs / 1000) + PLAY_LINK_TTL_SECONDS;
  return {
    token: `${expiresAtSec}.${playSignature(secret, buildId, expiresAtSec)}`,
    expiresAt: new Date(expiresAtSec * 1000),
  };
}

export function verifyPlayToken(
  secret: string,
  buildId: string,
  token: string,
  nowMs: number = Date.now(),
): boolean {
  const match = /^(\d{1,12})\.([A-Za-z0-9_-]{1,128})$/.exec(token);
  if (!match) return false;
  const expiresAtSec = Number(match[1]);
  if (expiresAtSec * 1000 <= nowMs) return false;
  const expected = Buffer.from(playSignature(secret, buildId, expiresAtSec));
  const given = Buffer.from(match[2]);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
