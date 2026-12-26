import { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand } from '@aws-sdk/client-s3'
import {
  RequestChecksumCalculation,
  ResponseChecksumValidation,
} from '@aws-sdk/middleware-flexible-checksums'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import https from 'https'
import { getEnv } from './env.server'

const S3_ENDPOINT = getEnv('S3_ENDPOINT')
const S3_REGION = getEnv('S3_REGION') || 'us-east-1'
const S3_ACCESS_KEY_ID = getEnv('S3_ACCESS_KEY_ID')
const S3_SECRET_ACCESS_KEY = getEnv('S3_SECRET_ACCESS_KEY')
const S3_BUCKET = getEnv('S3_BUCKET') || 'subtract-attachments'

// Create S3 client lazily to avoid initialization errors
let s3Client: S3Client | null = null

export interface S3ClientConfig {
  endpoint?: string
  region: string
  accessKeyId: string
  secretAccessKey: string
}

/** Builds an S3 client with the transport settings shared by every bucket the app talks to. */
export function createS3Client(config: S3ClientConfig): S3Client {
  const { endpoint } = config
  const useCustomEndpoint = Boolean(endpoint)
  return new S3Client({
    region: config.region,
    endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    forcePathStyle: useCustomEndpoint,
    // S3Mock and other local emulators do not implement SDK default CRC32 multipart checksums.
    ...(useCustomEndpoint
      ? {
          requestChecksumCalculation: RequestChecksumCalculation.WHEN_REQUIRED,
          responseChecksumValidation: ResponseChecksumValidation.WHEN_REQUIRED,
        }
      : {}),
    requestHandler: new NodeHttpHandler({
      httpsAgent: new https.Agent({
        maxSockets: 25,
        keepAlive: false, // Disable keep-alive to avoid stale connections
        rejectUnauthorized: !endpoint || !endpoint.includes('localhost'),
        secureProtocol: 'TLSv1_2_method',
        // Additional SSL options to handle edge cases
        ciphers: 'HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA',
        honorCipherOrder: true,
      }),
      connectionTimeout: 15000,
      socketTimeout: 120000,
    }),
    maxAttempts: 3,
    retryMode: 'adaptive',
  })
}

export function getS3Client() {
  if (!s3Client) {
    if (!S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
      throw new Error('S3 credentials not configured. Please set S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY environment variables.')
    }

    s3Client = createS3Client({
      endpoint: S3_ENDPOINT,
      region: S3_REGION,
      accessKeyId: S3_ACCESS_KEY_ID,
      secretAccessKey: S3_SECRET_ACCESS_KEY,
    })
  }
  return s3Client
}

/** Connection identity of the app bucket client, used to decide whether server-side copies are possible. */
export function getAppS3Identity() {
  return {
    endpoint: S3_ENDPOINT,
    region: S3_REGION,
    accessKeyId: S3_ACCESS_KEY_ID ?? '',
  }
}

export interface UploadParams {
  key: string
  buffer: Buffer
  contentType: string
  fileName: string
}

export interface UploadResult {
  key: string
  bucket: string
  fileName: string
  contentType: string
  size: number
}

/** Returns a stable ASCII filename for metadata included in signed S3 requests. */
export function sanitizeS3MetadataFileName(fileName: string): string {
  return (
    fileName
      .trim()
      .replace(/\s+/g, "-")
      .replace(/[^a-zA-Z0-9._-]/g, "") || "file"
  )
}

export async function uploadFile(params: UploadParams): Promise<UploadResult> {
  const { key, buffer, contentType, fileName } = params

  if (!S3_BUCKET) {
    throw new Error('S3_Bucket environment variable is not configured')
  }

  const command = new PutObjectCommand({
    Bucket: S3_BUCKET,
    Key: key,
    Body: buffer,
    ContentType: contentType,
    Metadata: {
      originalFileName: sanitizeS3MetadataFileName(fileName),
    },
  })

  // Retry logic for SSL errors
  let lastError: Error | undefined
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await getS3Client().send(command)
      
      // Success - return result
      return {
        key,
        bucket: S3_BUCKET,
        fileName,
        contentType,
        size: buffer.length,
      }
    } catch (error) {
      lastError = error as Error
      
      if (error instanceof Error && 'Code' in error && error.Code === 'NoSuchBucket') {
        throw new Error(`S3 bucket '${S3_BUCKET}' does not exist. Please create the bucket or update the S3_Bucket environment variable.`)
      }
      
      // Check for SSL errors
      if (error instanceof Error && (
        error.message.includes('SSL') || 
        error.message.includes('sslv3') ||
        error.message.includes('ECONNRESET') ||
        error.message.includes('ETIMEDOUT')
      )) {
        console.log(`S3 upload attempt ${attempt} failed with SSL error, retrying...`)
        
        // Reset the client to force a new connection
        if (attempt < 3) {
          s3Client = null
          // Wait before retry with exponential backoff
          await new Promise(resolve => setTimeout(resolve, attempt * 1000))
          continue
        }
      }
      
      // For non-SSL errors or last attempt, throw immediately
      throw error
    }
  }
  
  // If we get here, all retries failed
  throw lastError || new Error('Failed to upload to S3 after 3 attempts')
}

export async function deleteFile(key: string): Promise<void> {
  const command = new DeleteObjectCommand({
    Bucket: S3_BUCKET,
    Key: key,
  })

  await getS3Client().send(command)
}

/** Escapes a key for use in a URL path; the slashes between folders stay. */
export function encodeS3KeyForUrl(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/')
}

/**
 * Copy a file within S3 from source key to destination key
 */
export async function copyFile(sourceKey: string, destinationKey: string): Promise<void> {
  if (!S3_BUCKET) {
    throw new Error('S3_Bucket environment variable is not configured')
  }

  const command = new CopyObjectCommand({
    Bucket: S3_BUCKET,
    // S3 decodes CopySource like a URL path.
    CopySource: `${S3_BUCKET}/${encodeS3KeyForUrl(sourceKey)}`,
    Key: destinationKey,
  })

  await getS3Client().send(command)
}

/** Accepts an S3 key or any stored form of it (see extractS3Key). */
export async function getDownloadUrl(keyOrUrl: string, expiresIn = 3600): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: S3_BUCKET,
    Key: extractS3Key(keyOrUrl),
  })

  return getSignedUrl(getS3Client(), command, { expiresIn })
}

export async function downloadFile(key: string): Promise<Buffer> {
  const command = new GetObjectCommand({
    Bucket: S3_BUCKET,
    Key: key,
  })

  const response = await getS3Client().send(command)
  if (!response.Body) {
    throw new Error(`Failed to download ${key} from S3`)
  }

  const bytes = await response.Body.transformToByteArray()
  return Buffer.from(bytes)
}

export async function getFileInfo(key: string) {
  const command = new HeadObjectCommand({
    Bucket: S3_BUCKET,
    Key: key,
  })

  const response = await getS3Client().send(command)
  
  return {
    contentType: response.ContentType,
    contentLength: response.ContentLength,
    lastModified: response.LastModified,
    metadata: response.Metadata,
  }
}

export function generateFileKey(orderId: number | string, fileName: string): string {
  const timestamp = Date.now()
  const sanitizedFileName = fileName.replace(/[^a-zA-Z0-9.-]/g, '_')
  return `orders/${orderId}/${timestamp}-${sanitizedFileName}`
}

/**
 * Upload a file to S3 and return the URL
 */
export async function uploadToS3(
  buffer: Buffer,
  key: string,
  contentType: string
): Promise<string | null> {
  try {
    const fileName = key.split('/').pop() || 'file';
    
    await uploadFile({
      key,
      buffer,
      contentType,
      fileName,
    });

    // Return the S3 URL
    const baseUrl = S3_ENDPOINT || `https://s3.${S3_REGION}.amazonaws.com`;
    return `${baseUrl}/${S3_BUCKET}/${encodeS3KeyForUrl(key)}`;
  } catch (error) {
    console.error('Error uploading to S3:', error);
    return null;
  }
}

/**
 * Supabase Storage exposes an S3-compatible API where objects live at:
 *   {endpoint}/storage/v1/s3/{bucket}/{objectKey}
 * The object key for GetObject must be `{objectKey}` only (e.g. `quote-parts/...`),
 * not `storage/v1/s3/...` — otherwise signed URLs duplicate the path and return 404.
 */
function stripSupabaseStoragePrefix(path: string): string {
  let p = path.replace(/^\/+/, '');
  const prefix = `storage/v1/s3/${S3_BUCKET}/`;
  while (p.startsWith(prefix)) {
    p = p.slice(prefix.length);
  }
  return p;
}

function stripLeadingBucketIfPresent(key: string): string {
  if (key.startsWith(`${S3_BUCKET}/`)) {
    return key.slice(S3_BUCKET.length + 1);
  }
  return key;
}

/** The customer page stores uploads as `/attachments/s3/{objectKey}`. */
const PROXY_PATH_PREFIX = 'attachments/s3/';

/**
 * The object key in the path of a stored URL. Signed URLs and URLs written by
 * uploadToS3 are percent-encoded; older rows hold the key unescaped, which shows
 * in characters an encoded URL cannot contain.
 */
function decodeStoredPath(path: string): string {
  if (/[^\x21-\x7e]|#/.test(path)) return path;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Extract S3 key from a URL or return as-is if already a key.
 * Handles presigned URLs, full S3 URLs, Supabase storage URLs, `/attachments/s3/` paths, and plain keys.
 */
export function extractS3Key(urlOrKey: string): string {
  const url = urlOrKey.match(/^https?:\/\/[^/?]+([^?]*)/s);
  let key = stripSupabaseStoragePrefix(url ? decodeStoredPath(url[1]) : urlOrKey);
  if ((url || urlOrKey.startsWith('/')) && key.startsWith(PROXY_PATH_PREFIX)) {
    key = key.slice(PROXY_PATH_PREFIX.length);
  }
  key = stripLeadingBucketIfPresent(key);
  // Part files stored as a URL of another bucket name, or with the folder repeated.
  return (url && key.match(/^.*\/((?:quote-)?parts\/.+)$/s)?.[1]) || key;
}

/** Whether S3 answered that the object does not exist, rather than failing to answer. */
export function isMissingObjectError(error: unknown): boolean {
  const { name, $metadata } = (error ?? {}) as { name?: string; $metadata?: { httpStatusCode?: number } };
  return name === 'NoSuchKey' || name === 'NotFound' || (name !== 'NoSuchBucket' && $metadata?.httpStatusCode === 404);
}

/**
 * Download a file from S3 and return as Buffer.
 * Accepts either an S3 key or a full URL (key is extracted automatically).
 */
export async function downloadFromS3(keyOrUrl: string): Promise<Buffer> {
  const key = extractS3Key(keyOrUrl);

  if (!key) {
    throw new Error(`Could not extract S3 key from: ${keyOrUrl}`);
  }

  const command = new GetObjectCommand({
    Bucket: S3_BUCKET,
    Key: key,
  });

  const response = await getS3Client().send(command);

  if (!response.Body) {
    throw new Error(`No content returned for S3 key: ${key}`);
  }

  const bytes = await response.Body.transformToByteArray();
  return Buffer.from(bytes);
}
