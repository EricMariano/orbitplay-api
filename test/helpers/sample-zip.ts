import { strToU8, Zip, ZipDeflate, ZipPassThrough } from 'fflate';

/**
 * Builds zips for the web-build specs in memory — no binary fixtures, and the
 * big entries never exist uncompressed: they are pushed through fflate's
 * streaming `Zip`, which writes them the way streaming tools (macOS
 * "Compress", Java, archiver) do — sizes in a data descriptor after the data.
 */
export interface SampleZipEntry {
  name: string;
  /** Text or raw bytes, deflated. */
  content?: string | Uint8Array;
  /** Instead of `content`: this many zero bytes, deflated in 1 MiB pushes. */
  zeros?: number;
  /** Store instead of deflating. */
  stored?: boolean;
}

export function streamingZip(entries: SampleZipEntry[]): Buffer {
  const out: Uint8Array[] = [];
  const zip = new Zip((err, data) => {
    if (err) throw err;
    out.push(data);
  });
  for (const entry of entries) {
    const file = entry.stored ? new ZipPassThrough(entry.name) : new ZipDeflate(entry.name);
    zip.add(file);
    if (entry.zeros !== undefined) {
      const block = new Uint8Array(1024 * 1024);
      for (let left = entry.zeros; left > 0; left -= block.length) {
        file.push(left > block.length ? block : block.subarray(0, left), left <= block.length);
      }
      if (entry.zeros === 0) file.push(new Uint8Array(0), true);
    } else {
      const content = entry.content ?? '';
      file.push(typeof content === 'string' ? strToU8(content) : content, true);
    }
  }
  zip.end();
  return Buffer.concat(out);
}

interface DirectoryRecord {
  /** Offset of the record in the central directory. */
  at: number;
  name: string;
  localOffset: number;
  compressedSize: number;
}

function directory(zip: Buffer): DirectoryRecord[] {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('not a zip');
  const records: DirectoryRecord[] = [];
  let p = zip.readUInt32LE(eocd + 16);
  for (let k = zip.readUInt16LE(eocd + 10); k > 0; k--) {
    const nameLength = zip.readUInt16LE(p + 28);
    records.push({
      at: p,
      name: zip.toString('utf8', p + 46, p + 46 + nameLength),
      localOffset: zip.readUInt32LE(p + 42),
      compressedSize: zip.readUInt32LE(p + 20),
    });
    p += 46 + nameLength + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  return records;
}

function record(zip: Buffer, name: string): DirectoryRecord {
  const found = directory(zip).find((r) => r.name === name);
  if (!found) throw new Error(`${name} is not in the zip`);
  return found;
}

/** Rewrites the uncompressed size the central directory declares for `name` — the zip-bomb lie. */
export function forgeDeclaredSize(zip: Uint8Array, name: string, declaredSize: number): Buffer {
  const out = Buffer.from(zip);
  out.writeUInt32LE(declaredSize, record(out, name).at + 24);
  return out;
}

/** Overwrites the start of `name`'s compressed data with an invalid deflate block. */
export function corruptEntryData(zip: Uint8Array, name: string): Buffer {
  const out = Buffer.from(zip);
  const { localOffset, compressedSize } = record(out, name);
  const dataStart =
    localOffset + 30 + out.readUInt16LE(localOffset + 26) + out.readUInt16LE(localOffset + 28);
  out.fill(0xff, dataStart, dataStart + Math.min(8, compressedSize));
  return out;
}
