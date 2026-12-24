import fs from 'node:fs';
import { S3Client, HeadBucketCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { randomId } from '../crypto.js';

/** Any S3-compatible bucket: Cloudflare R2, Backblaze B2, Wasabi, AWS, MinIO... */
export function createS3({ endpoint, region, bucket, accessKeyId, secretAccessKey, prefix = '' }) {
  const client = new S3Client({
    endpoint: endpoint || undefined,
    region: region || 'auto',
    forcePathStyle: Boolean(endpoint),
    credentials: { accessKeyId, secretAccessKey },
    // Newer SDK checksums are rejected by several S3-compatible services.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const root = prefix ? prefix.replace(/^\/+|\/+$/g, '') + '/' : '';
  return {
    async check() {
      await client.send(new HeadBucketCommand({ Bucket: bucket }));
    },
    // S3 has no quota API; the user can set a limit on the account instead.
    async quota() {
      return { total: null, free: null };
    },
    async put({ filePath, name, size, mime, onProgress, signal }) {
      const key = `${root}${randomId(6)}-${name}`;
      const upload = new Upload({
        client,
        partSize: Math.max(16 * 1024 * 1024, Math.ceil(size / 9000)), // S3 allows 10,000 parts
        queueSize: 3,
        params: { Bucket: bucket, Key: key, Body: fs.createReadStream(filePath), ContentType: mime },
      });
      upload.on('httpUploadProgress', (p) => onProgress(p.loaded ?? 0));
      const abort = () => upload.abort();
      signal?.addEventListener('abort', abort, { once: true });
      try {
        await upload.done();
      } finally {
        signal?.removeEventListener('abort', abort);
      }
      return key;
    },
    async open(remoteId, { start, end, signal }) {
      const res = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key: remoteId, Range: `bytes=${start}-${end}` }),
        { abortSignal: signal },
      );
      return res.Body;
    },
    async remove(remoteId) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: remoteId }));
    },
    close: () => client.destroy(),
  };
}
