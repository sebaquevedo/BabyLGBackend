import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  AssetStorageError,
  contentTypeForKey,
  type AssetStorage,
  type AssetStorageName,
  type AssetStoragePutInput,
} from '../asset-storage.js';

/**
 * S3-compatible backend for both MinIO (development, `docker-compose.yml`) and Backblaze B2
 * (production). `forcePathStyle` is required by MinIO and accepted by B2, so the same code works on
 * both; switching providers is changing the `S3_*` variables, never the code.
 *
 * The upload, download and delete calls are injected so the spec can assert the exact request
 * without network access or credentials; production uses the AWS client built lazily from the
 * environment.
 */

type Env = Record<string, string | undefined>;

export type PutObjectTransport = (input: {
  Bucket: string;
  Key: string;
  Body: Buffer;
  ContentType: string;
}) => Promise<void>;

export type DeleteObjectTransport = (input: { Bucket: string; Key: string }) => Promise<void>;

/**
 * The download, injected for the same reason the upload is: the request is what the spec asserts,
 * not a bucket. `contentType` is optional because a stored object may carry none, and the key's
 * extension is the truthful fallback.
 */
export type GetObjectTransport = (input: {
  Bucket: string;
  Key: string;
}) => Promise<{ bytes: Buffer; contentType?: string }>;

export interface S3AssetStorageOptions {
  env?: Env;
  putObject?: PutObjectTransport;
  getObject?: GetObjectTransport;
  deleteObject?: DeleteObjectTransport;
}

export class S3AssetStorage implements AssetStorage {
  readonly name: AssetStorageName = 's3';

  private readonly env: Env;
  private readonly injectedPut?: PutObjectTransport;
  private readonly injectedGet?: GetObjectTransport;
  private readonly injectedDelete?: DeleteObjectTransport;
  private client?: S3Client;

  constructor(options: S3AssetStorageOptions = {}) {
    this.env = options.env ?? process.env;
    this.injectedPut = options.putObject;
    this.injectedGet = options.getObject;
    this.injectedDelete = options.deleteObject;
  }

  async put(input: AssetStoragePutInput): Promise<{ url: string }> {
    const bucket = this.required('S3_BUCKET');
    const publicBaseUrl = this.required('S3_PUBLIC_BASE_URL').replace(/\/+$/, '');

    try {
      await this.putObject({
        Bucket: bucket,
        Key: input.key,
        Body: input.bytes,
        ContentType: input.contentType,
      });
    } catch (error) {
      throw new AssetStorageError('asset_storage_failed', `s3: cannot upload ${input.key}`, { cause: error });
    }

    return { url: `${publicBaseUrl}/${input.key}` };
  }

  async get(key: string): Promise<{ bytes: Buffer; contentType: string }> {
    // Misconfiguration has to stay itself, not become a download failure the publisher would read as
    // "this asset is gone": a missing bucket is a broken deployment, a missing object is not.
    const bucket = this.required('S3_BUCKET');

    let object: { bytes: Buffer; contentType?: string };
    try {
      object = await this.getObject({ Bucket: bucket, Key: key });
    } catch (error) {
      if (error instanceof AssetStorageError) throw error;
      throw new AssetStorageError('asset_storage_failed', `s3: cannot read ${key}`, { cause: error });
    }

    return { bytes: object.bytes, contentType: object.contentType || contentTypeForKey(key) };
  }

  async remove(key: string): Promise<void> {
    const bucket = this.required('S3_BUCKET');
    try {
      await this.deleteObject({ Bucket: bucket, Key: key });
    } catch (error) {
      throw new AssetStorageError('asset_storage_failed', `s3: cannot delete ${key}`, { cause: error });
    }
  }

  private required(name: string): string {
    const value = this.env[name]?.trim();
    if (!value) {
      throw new AssetStorageError('asset_storage_misconfigured', `s3: ${name} is not set`);
    }
    return value;
  }

  private putObject(input: Parameters<PutObjectTransport>[0]): Promise<void> {
    if (this.injectedPut) return this.injectedPut(input);
    return this.sdk().send(new PutObjectCommand(input)).then(() => undefined);
  }

  private async getObject(input: {
    Bucket: string;
    Key: string;
  }): Promise<{ bytes: Buffer; contentType?: string }> {
    if (this.injectedGet) return this.injectedGet(input);

    const response = await this.sdk().send(new GetObjectCommand(input));
    const body = response.Body as { transformToByteArray(): Promise<Uint8Array> } | undefined;
    if (!body) {
      throw new AssetStorageError('asset_storage_failed', `s3: ${input.Key} came back with no body`);
    }
    return {
      bytes: Buffer.from(await body.transformToByteArray()),
      ...(response.ContentType ? { contentType: response.ContentType } : {}),
    };
  }

  private deleteObject(input: Parameters<DeleteObjectTransport>[0]): Promise<void> {
    if (this.injectedDelete) return this.injectedDelete(input);
    return this.sdk().send(new DeleteObjectCommand(input)).then(() => undefined);
  }

  /** Built on first use: a missing endpoint or key must not crash the app at boot. */
  private sdk(): S3Client {
    if (!this.client) {
      const endpoint = this.required('S3_ENDPOINT');
      const accessKeyId = this.required('S3_ACCESS_KEY');
      const secretAccessKey = this.required('S3_SECRET_KEY');
      this.client = new S3Client({
        endpoint,
        region: this.env.S3_REGION?.trim() || 'us-east-1',
        forcePathStyle: true,
        credentials: { accessKeyId, secretAccessKey },
      });
    }
    return this.client;
  }
}
