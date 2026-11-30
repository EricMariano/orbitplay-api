import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type {
  MultipartPart,
  StorageObjectMeta,
  StoragePort,
} from '../../shared/ports/storage.port';

/** Part size for `putObjectStream` — the S3 minimum (every part but the last must reach it). */
const STREAM_PART_BYTES = 5 * 1024 * 1024;

/**
 * MinIO storage adapter — the StoragePort implementation used in ALL
 * environments. MinIO speaks the S3 protocol, so we use @aws-sdk/client-s3 as
 * the protocol client only (no AWS coupling; note the config uses STORAGE_*,
 * not S3_*, on purpose). path-style addressing stays on for MinIO.
 */
@Injectable()
export class MinioStorageAdapter implements StoragePort {
  private readonly logger = new Logger(MinioStorageAdapter.name);
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(private readonly config: ConfigService) {
    this.bucket = this.config.get<string>('storage.bucket')!;
    this.client = new S3Client({
      endpoint: this.config.get<string>('storage.endpoint'),
      region: 'us-east-1', // MinIO ignores region; any value satisfies the SDK
      forcePathStyle: this.config.get<boolean>('storage.forcePathStyle'),
      credentials: {
        accessKeyId: this.config.get<string>('storage.accessKey')!,
        secretAccessKey: this.config.get<string>('storage.secretKey')!,
      },
    });
  }

  async createUploadUrl(
    key: string,
    contentType: string,
    sizeBytes: number,
    expiresInSeconds = 900,
  ): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: sizeBytes,
    });
    return getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
  }

  async createDownloadUrl(
    key: string,
    expiresInSeconds = 900,
    attachmentFileName?: string,
  ): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ...(attachmentFileName !== undefined && {
        ResponseContentType: 'application/octet-stream',
        ResponseContentDisposition: attachmentDisposition(attachmentFileName),
      }),
    });
    return getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
  }

  async createMultipartUpload(key: string, contentType: string): Promise<string> {
    const out = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!out.UploadId) {
      throw new Error(`MinIO did not return UploadId for key ${key}`);
    }
    return out.UploadId;
  }

  async createUploadPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
    sizeBytes: number,
    expiresInSeconds = 900,
  ): Promise<string> {
    const command = new UploadPartCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
      ContentLength: sizeBytes,
    });
    return getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: MultipartPart[],
  ): Promise<void> {
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts
            .slice()
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((p) => ({ ETag: normalizeEtag(p.etag), PartNumber: p.partNumber })),
        },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      );
    } catch (err) {
      this.logger.warn(`abortMultipartUpload failed for ${key}: ${String(err)}`);
    }
  }

  async copyObject(sourceKey: string, destKey: string): Promise<void> {
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: destKey,
        CopySource: `${this.bucket}/${encodeURIComponent(sourceKey).replace(/%2F/g, '/')}`,
      }),
    );
  }

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: body.length,
      }),
    );
  }

  async putObjectStream(key: string, body: Readable, contentType: string): Promise<void> {
    // A plain PUT needs the length up front, so the body is cut into
    // multipart parts as it arrives; a body smaller than one part is a single PUT.
    let part: Buffer[] = [];
    let partBytes = 0;
    let uploadId: string | undefined;
    const parts: MultipartPart[] = [];
    const flush = async () => {
      uploadId ??= await this.createMultipartUpload(key, contentType);
      const partNumber = parts.length + 1;
      const chunk = Buffer.concat(part);
      part = [];
      partBytes = 0;
      const out = await this.client.send(
        new UploadPartCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
          Body: chunk,
          ContentLength: chunk.length,
        }),
      );
      if (!out.ETag)
        throw new Error(`MinIO did not return an ETag for part ${partNumber} of ${key}`);
      parts.push({ partNumber, etag: out.ETag });
    };
    try {
      // Pulling the next chunk only after the previous part went out is the backpressure.
      for await (const chunk of body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        part.push(buf);
        partBytes += buf.length;
        if (partBytes >= STREAM_PART_BYTES) await flush();
      }
      if (!uploadId) {
        await this.putObject(key, Buffer.concat(part), contentType);
        return;
      }
      if (partBytes > 0) await flush();
      await this.completeMultipartUpload(key, uploadId, parts);
    } catch (err) {
      if (uploadId) await this.abortMultipartUpload(key, uploadId);
      body.destroy();
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== null;
  }

  async stat(key: string): Promise<StorageObjectMeta | null> {
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return {
        contentType: head.ContentType,
        sizeBytes: head.ContentLength ?? 0,
      };
    } catch {
      return null;
    }
  }

  async getObjectStream(key: string): Promise<Readable> {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!(out.Body instanceof Readable)) {
      throw new Error(`MinIO did not return a readable stream for key ${key}`);
    }
    return out.Body;
  }

  async remove(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async removePrefix(prefix: string): Promise<void> {
    // An empty prefix would match the whole bucket.
    if (!prefix) throw new Error('removePrefix requires a non-empty prefix');
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
      if (keys.length > 0) {
        await this.client.send(
          new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys, Quiet: true } }),
        );
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async healthCheck(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }
}

function normalizeEtag(etag: string): string {
  const trimmed = etag.trim();
  return trimmed.startsWith('"') ? trimmed : `"${trimmed}"`;
}

/**
 * `Content-Disposition: attachment` for an uploader-chosen file name (RFC 6266):
 * a plain-ASCII `filename` every client understands, and the exact name in
 * `filename*`. Nothing in it can break out of the header.
 */
export function attachmentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^A-Za-z0-9._-]/g, '_') || 'download';
  const exact = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${exact}`;
}
