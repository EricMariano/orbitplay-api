import type { Readable } from 'node:stream';

/** Metadata returned by a server-side HEAD of an object. */
export interface StorageObjectMeta {
  contentType?: string;
  sizeBytes: number;
}

export interface MultipartPart {
  partNumber: number;
  etag: string;
}
/**
 * Object storage capability. Implemented by the MinIO adapter in every
 * environment (MinIO speaks the S3 protocol — it is not an AWS coupling).
 */
export interface StoragePort {
  /**
   * Presigned URL a client can PUT bytes to directly. `sizeBytes` is signed
   * into the URL as `Content-Length` — S3/MinIO then rejects any PUT whose
   * actual `Content-Length` header doesn't match exactly, so the declared
   * size is a real, server-enforced ceiling instead of advisory metadata a
   * client can ignore (SEC-06).
   */
  createUploadUrl(
    key: string,
    contentType: string,
    sizeBytes: number,
    expiresInSeconds?: number,
  ): Promise<string>;
  /**
   * Presigned URL a client can GET bytes from directly. With
   * `attachmentFileName`, the response always comes as a file download
   * (`application/octet-stream`, `Content-Disposition: attachment`) under that
   * name, whatever type the object was stored with — for uploads whose type
   * the uploader chose (builds), so they never open as a page.
   */
  createDownloadUrl(
    key: string,
    expiresInSeconds?: number,
    attachmentFileName?: string,
  ): Promise<string>;
  /** Start a multipart upload; returns the storage `uploadId`. */
  createMultipartUpload(key: string, contentType: string): Promise<string>;
  /**
   * Presigned URL for a single multipart part (client PUTs bytes there).
   * `sizeBytes` is signed: the storage refuses a PUT of any other length.
   */
  createUploadPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
    sizeBytes: number,
    expiresInSeconds?: number,
  ): Promise<string>;
  /** Assemble previously uploaded parts into the final object. */
  completeMultipartUpload(key: string, uploadId: string, parts: MultipartPart[]): Promise<void>;
  /** Abort an in-flight multipart upload (best-effort). */
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
  /** Server-side copy of an existing object to a new key. */
  copyObject(sourceKey: string, destKey: string): Promise<void>;
  /**
   * Server-side upload of bytes the worker itself produced (thumbnails,
   * extracted audio) — never a client-facing presigned URL. Contrast with
   * `createUploadUrl`, which never sees the actual bytes.
   */
  putObject(key: string, body: Buffer, contentType: string): Promise<void>;
  /**
   * Server-side upload of a stream of unknown length the worker produces on
   * the fly (an unpacked web build file). Reads `body` only as fast as it
   * stores it and holds at most one part in memory, so the producer gets
   * backpressure. If `body` is destroyed before its end the upload is
   * aborted — nothing is stored — and the promise rejects.
   */
  putObjectStream(key: string, body: Readable, contentType: string): Promise<void>;
  /** Server-side object existence check. */
  exists(key: string): Promise<boolean>;
  /** HEAD an object; `null` when the key is absent. */
  stat(key: string): Promise<StorageObjectMeta | null>;
  /**
   * Open a read stream over an object's actual bytes for server-side
   * processing (checksum hashing, magic-byte format sniffing, future
   * malware scanning). Never exposed to clients — contrast with
   * `createDownloadUrl`, which hands a client a presigned URL.
   */
  getObjectStream(key: string): Promise<Readable>;
  /** Delete an object (no-op if absent). */
  remove(key: string): Promise<void>;
  /** Delete every object under a key prefix (no-op if none) — e.g. an unpacked web build. */
  removePrefix(prefix: string): Promise<void>;
  /** Liveness check for /health (e.g. HEAD the bucket). */
  healthCheck(): Promise<void>;
}

export const STORAGE_PORT = Symbol('STORAGE_PORT');
