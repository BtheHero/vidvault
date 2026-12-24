import { AwsClient } from '../../vendor/aws4fetch.js';
import { randomId, robustFetch } from '../util.js';

const PART = 16 * 1024 * 1024;

/** Any S3-compatible bucket: Cloudflare R2, Backblaze B2, Wasabi, AWS, MinIO... */
export function createS3({ endpoint, region, bucket, accessKeyId, secretAccessKey, prefix }) {
  const folder = `${(prefix || 'vidvault').replace(/^\/+|\/+$/g, '')}/`;
  const place = region || 'auto';
  const base = endpoint ? `${endpoint.replace(/\/+$/, '')}/${bucket}` : `https://${bucket}.s3.${place === 'auto' ? 'us-east-1' : place}.amazonaws.com`;
  const aws = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: place === 'auto' && !endpoint ? 'us-east-1' : place });
  const address = (key, params = {}) => {
    const url = new URL(`${base}/${key.split('/').map(encodeURIComponent).join('/')}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url;
  };
  // Everything is signed in the address, which keeps request headers to what a simple CORS rule allows.
  async function sign(method, key, params, seconds = 3600) {
    const url = address(key, { ...params, 'X-Amz-Expires': String(seconds) });
    return (await aws.sign(url.href, { method, aws: { signQuery: true } })).url;
  }

  async function call(method, key, { params, body, headers, signal, onUpload, allow = [] } = {}) {
    let res;
    try {
      res = await robustFetch(await sign(method, key, params), { method, body, headers, signal, onUpload });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error('Could not reach the bucket. Check the endpoint, and that its CORS rules allow this site.');
    }
    if (res.ok || allow.includes(res.status)) return res;
    const text = await res.text();
    const code = /<Code>([^<]+)/.exec(text)?.[1] ?? '';
    const message = code === 'NoSuchBucket' ? 'That bucket does not exist.'
      : res.status === 403 ? 'The storage service refused these keys.' : /<Message>([^<]+)/.exec(text)?.[1] ?? `The storage service answered with an error (${res.status}).`;
    throw Object.assign(new Error(message), { status: res.status });
  }

  return {
    // S3 has no quota call; the person can set a limit on the account instead.
    async quota() {
      return { total: null, free: null };
    },
    async list() {
      const files = [];
      let token = '';
      do {
        const xml = await (await call('GET', '', { params: { 'list-type': '2', prefix: folder, 'encoding-type': 'url', ...(token && { 'continuation-token': token }) } })).text();
        for (const [, item] of xml.matchAll(/<Contents>(.*?)<\/Contents>/gs)) {
          const key = decodeURIComponent(/<Key>([^<]*)/.exec(item)[1].replace(/\+/g, ' '));
          files.push({ id: key, name: key.slice(folder.length), size: Number(/<Size>(\d+)/.exec(item)[1]) });
        }
        token = /<NextContinuationToken>([^<]+)/.exec(xml)?.[1].replace(/&amp;/g, '&') ?? '';
      } while (token);
      return files.filter((f) => f.name && !f.name.includes('/'));
    },
    async put(name, blob, { mime = blob.type, onProgress = () => {}, signal, replace } = {}) {
      const key = replace ?? folder + name;
      const headers = mime ? { 'Content-Type': mime } : {};
      if (blob.size <= PART) {
        await call('PUT', key, { body: blob, headers, signal, onUpload: (sent) => onProgress(Math.min(1, sent / blob.size)) });
        onProgress(1);
        return key;
      }
      const uploadId = /<UploadId>([^<]+)/.exec(await (await call('POST', key, { params: { uploads: '' }, headers, signal })).text())[1];
      try {
        const size = Math.max(PART, Math.ceil(blob.size / 9000)); // S3 allows 10,000 parts
        const parts = [];
        for (let offset = 0; offset < blob.size; offset += size) {
          const res = await call('PUT', key, { params: { partNumber: String(parts.length + 1), uploadId }, body: blob.slice(offset, offset + size), signal, onUpload: (sent) => onProgress(Math.min(1, (offset + sent) / blob.size)) });
          const etag = res.headers.get('etag');
          if (!etag) throw new Error('The bucket’s CORS rules must expose the ETag header.');
          parts.push(`<Part><PartNumber>${parts.length + 1}</PartNumber><ETag>${etag}</ETag></Part>`);
          onProgress(Math.min(1, (offset + size) / blob.size));
        }
        const done = await (await call('POST', key, { params: { uploadId }, body: `<CompleteMultipartUpload>${parts.join('')}</CompleteMultipartUpload>`, signal })).text();
        if (/<Error>/.test(done)) throw new Error(/<Message>([^<]+)/.exec(done)?.[1] ?? 'The bucket could not finish the upload.');
        return key;
      } catch (err) {
        await call('DELETE', key, { params: { uploadId } }).catch(() => {});
        throw err;
      }
    },
    async read(key, { start, end, signal } = {}) {
      const res = await call('GET', key, { headers: end === undefined ? {} : { Range: `bytes=${start}-${end}` }, signal });
      return new Uint8Array(await res.arrayBuffer());
    },
    /** Players and downloads can use the bucket directly. */
    url: (key, { filename } = {}) => sign('GET', key, filename ? { 'response-content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` } : {}, 12 * 3600),
    async remove(key) {
      await call('DELETE', key, { allow: [404] });
    },
    /** Writes and deletes a small file, so wrong permissions show up while connecting. */
    async check() {
      const name = `.check-${randomId()}`;
      const key = await this.put(name, new Blob(['ok']));
      await this.remove(key);
    },
  };
}
