import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";

import { ensureTestBucket } from "~/test/services-s3";

import {
  copyFile,
  deleteFile,
  downloadFile,
  downloadFromS3,
  extractS3Key,
  getDownloadUrl,
  getFileInfo,
  uploadFile,
  uploadToS3,
} from "./s3.server";

const PREFIX = `services-test/${randomUUID()}`;
const put = (key: string, body: string, contentType = "application/octet-stream") =>
  uploadFile({ key, buffer: Buffer.from(body), contentType, fileName: key.split("/").pop()! });

beforeAll(ensureTestBucket);

describe("S3 storage", () => {
  it("returns the exact bytes, type and name that were uploaded", async () => {
    const buffer = Buffer.from([0, 255, 13, 10, 128]);
    const key = `${PREFIX}/raw.step`;
    await uploadFile({ key, buffer, contentType: "model/step", fileName: "Bracket — rev 2.step" });

    expect(await downloadFile(key)).toEqual(buffer);
    const info = await getFileInfo(key);
    expect(info.contentType).toBe("model/step");
    expect(info.contentLength).toBe(5);
    expect(Object.values(info.metadata ?? {})).toEqual(["Bracket--rev-2.step"]);
    await deleteFile(key);
  });

  it("deletes one file and leaves its neighbours", async () => {
    await put(`${PREFIX}/a.pdf`, "a");
    await put(`${PREFIX}/a.pdf.thumb.png`, "thumb");
    await put(`${PREFIX}/b.pdf`, "b");
    await deleteFile(`${PREFIX}/a.pdf`);

    await expect(downloadFile(`${PREFIX}/a.pdf`)).rejects.toMatchObject({ name: "NoSuchKey" });
    expect((await downloadFile(`${PREFIX}/a.pdf.thumb.png`)).toString()).toBe("thumb");
    expect((await downloadFile(`${PREFIX}/b.pdf`)).toString()).toBe("b");
  });

  it("copies a file without touching the original", async () => {
    await put(`${PREFIX}/source.step`, "cad", "model/step");
    await copyFile(`${PREFIX}/source.step`, `${PREFIX}/copy.step`);
    await deleteFile(`${PREFIX}/source.step`);
    expect((await downloadFile(`${PREFIX}/copy.step`)).toString()).toBe("cad");
    expect((await getFileInfo(`${PREFIX}/copy.step`)).contentType).toBe("model/step");
  });

  it("downloads through the URL uploadToS3 stored on the part", async () => {
    const url = await uploadToS3(Buffer.from("mesh"), `${PREFIX}/mesh/part.glb`, "model/gltf-binary");
    expect(extractS3Key(url!)).toBe(`${PREFIX}/mesh/part.glb`);
    expect((await downloadFromS3(url!)).toString()).toBe("mesh");
  });

  it("gives out a link that works without credentials", async () => {
    await put(`${PREFIX}/quote.pdf`, "%PDF-");
    const url = await getDownloadUrl(`${PREFIX}/quote.pdf`, 60);
    expect(new URL(url).searchParams.get("X-Amz-Expires")).toBe("60");
    expect(await (await fetch(url)).text()).toBe("%PDF-");
  });

  it("fails when asked for nothing rather than reading the bucket root", async () => {
    await expect(downloadFromS3("")).rejects.toThrow("Could not extract S3 key");
  });

  // CopySource is a URL path: S3 decodes it, so "%25" and "+" must be escaped.
  it.fails("BUG: copying a file whose name contains an encoded character copies nothing", async () => {
    await put(`${PREFIX}/50%25-scale.step`, "cad");
    const copied = copyFile(`${PREFIX}/50%25-scale.step`, `${PREFIX}/copied.step`)
      .then(() => downloadFile(`${PREFIX}/copied.step`));
    await expect(copied.then(String)).resolves.toBe("cad");
  });
});
