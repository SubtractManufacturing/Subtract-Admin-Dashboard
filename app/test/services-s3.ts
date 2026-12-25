/** Helpers for tests that look at real objects in S3Mock. */
import { CreateBucketCommand, HeadObjectCommand } from "@aws-sdk/client-s3";

import { getS3Client, uploadFile } from "~/lib/s3.server";

const bucket = () => process.env.S3_BUCKET!;

export async function ensureTestBucket(): Promise<void> {
  try {
    await getS3Client().send(new CreateBucketCommand({ Bucket: bucket() }));
  } catch (error) {
    const { name } = error as { name?: string };
    if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw error;
  }
}

/** Stores a small file and returns its key. */
export async function putObject(key: string, body = key): Promise<string> {
  await uploadFile({
    key,
    buffer: Buffer.from(body),
    contentType: "application/octet-stream",
    fileName: key.split("/").pop() || "file",
  });
  return key;
}

export async function objectExists(key: string): Promise<boolean> {
  try {
    await getS3Client().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return true;
  } catch (error) {
    if ((error as { name?: string }).name === "NotFound") return false;
    throw error;
  }
}
