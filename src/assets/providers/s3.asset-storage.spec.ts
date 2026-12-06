import { describe, expect, it, vi } from 'vitest';
import { S3AssetStorage, type GetObjectTransport, type PutObjectTransport } from './s3.asset-storage.js';

/**
 * The S3 backend serves both development (MinIO) and production (Backblaze B2): same code, different
 * environment. The upload is an injected transport, so this spec asserts the exact request that
 * would reach the bucket without any network access or credentials.
 */
const ENV = {
  S3_ENDPOINT: 'http://localhost:9000',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'citera',
  S3_ACCESS_KEY: 'access',
  S3_SECRET_KEY: 'secret',
  S3_PUBLIC_BASE_URL: 'http://localhost:9000/citera',
};

const BYTES = Buffer.from('89504e470d0a1a0a', 'hex');
const KEY = 'ws_1/hero/0f7c8a3e-1b2c-4d5e-8f90-a1b2c3d4e5f6.png';

describe('S3AssetStorage — public bucket, no signed URLs', () => {
  it('uploads with the bucket, key, bytes and content type, and returns the public url', async () => {
    const putObject = vi.fn<PutObjectTransport>(async () => undefined);
    const storage = new S3AssetStorage({ env: ENV, putObject });

    const result = await storage.put({ key: KEY, bytes: BYTES, contentType: 'image/png' });

    expect(putObject).toHaveBeenCalledWith({
      Bucket: 'citera',
      Key: KEY,
      Body: BYTES,
      ContentType: 'image/png',
    });
    expect(result.url).toBe(`${ENV.S3_PUBLIC_BASE_URL}/${KEY}`);
    // WordPress fetches this URL from its own server: it must be readable without credentials.
    expect(result.url).not.toContain('X-Amz-Signature');
  });

  it('removes an object by key, which is how a failed insert undoes its upload', async () => {
    const deleteObject = vi.fn(async () => undefined);
    const storage = new S3AssetStorage({ env: ENV, deleteObject });

    await storage.remove(KEY);

    expect(deleteObject).toHaveBeenCalledWith({ Bucket: 'citera', Key: KEY });
  });

  it('fails as misconfigured when the bucket is missing, before touching the transport', async () => {
    const putObject = vi.fn<PutObjectTransport>(async () => undefined);
    const storage = new S3AssetStorage({ env: { ...ENV, S3_BUCKET: undefined }, putObject });

    await expect(storage.put({ key: KEY, bytes: BYTES, contentType: 'image/png' })).rejects.toMatchObject({
      code: 'asset_storage_misconfigured',
    });
    expect(putObject).not.toHaveBeenCalled();
  });

  it('maps a transport failure to the typed storage error instead of leaking an SDK exception', async () => {
    const putObject = vi.fn<PutObjectTransport>(async () => {
      throw new Error('ECONNREFUSED');
    });
    const storage = new S3AssetStorage({ env: ENV, putObject });

    await expect(storage.put({ key: KEY, bytes: BYTES, contentType: 'image/png' })).rejects.toMatchObject({
      code: 'asset_storage_failed',
    });
  });
});

/**
 * WordPress is handed the bytes, never a URL, so the same seam has to read the object back. The
 * download is injected for the same reason the upload is: the request is what matters, not a bucket.
 */
describe('S3AssetStorage.get — the publisher reads the bytes it stored', () => {
  it('fetches by bucket and key and returns the bytes with their content type', async () => {
    const getObject = vi.fn<GetObjectTransport>(async () => ({
      bytes: BYTES,
      contentType: 'image/png',
    }));
    const storage = new S3AssetStorage({ env: ENV, getObject });

    const result = await storage.get(KEY);

    expect(getObject).toHaveBeenCalledWith({ Bucket: 'citera', Key: KEY });
    expect(result.bytes.equals(BYTES)).toBe(true);
    expect(result.contentType).toBe('image/png');
  });

  it('maps a missing object to the typed storage error instead of leaking the SDK exception', async () => {
    const getObject = vi.fn<GetObjectTransport>(async () => {
      throw new Error('NoSuchKey');
    });
    const storage = new S3AssetStorage({ env: ENV, getObject });

    await expect(storage.get(KEY)).rejects.toMatchObject({ code: 'asset_storage_failed' });
  });
});
