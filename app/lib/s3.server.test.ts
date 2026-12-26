import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import * as fc from "fast-check";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

let s3: typeof import("./s3.server");

beforeAll(async () => {
  vi.resetModules();
  vi.stubEnv("S3_ACCESS_KEY_ID", "test-access-key");
  vi.stubEnv("S3_SECRET_ACCESS_KEY", "test-secret-key");
  vi.stubEnv("S3_BUCKET", "test-bucket");
  vi.stubEnv("S3_REGION", "us-east-1");
  vi.stubEnv("S3_ENDPOINT", "");
  s3 = await import("./s3.server");
});

afterAll(() => {
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("sanitizeS3MetadataFileName", () => {
  it("normalizes filenames before they are included in signed S3 metadata", () => {
    expect(
      s3.sanitizeS3MetadataFileName(
        "TC 16280 Part Locating Fixture Insert PMAG 30 SquareBack 8.5.2025.STEP",
      ),
    ).toBe(
      "TC-16280-Part-Locating-Fixture-Insert-PMAG-30-SquareBack-8.5.2025.STEP",
    );
    expect(s3.sanitizeS3MetadataFileName("part   revision.step")).toBe(
      "part-revision.step",
    );
    expect(s3.sanitizeS3MetadataFileName("bracket—final.step")).toBe(
      "bracketfinal.step",
    );
    expect(s3.sanitizeS3MetadataFileName("零件.step")).toBe(".step");
    expect(s3.sanitizeS3MetadataFileName("零件")).toBe("file");
    expect(s3.sanitizeS3MetadataFileName("   ")).toBe("file");
  });
});

describe("uploadFile", () => {
  it("uses the sanitized filename in signed metadata and returns the original", async () => {
    const send = vi
      .spyOn(S3Client.prototype, "send")
      .mockResolvedValueOnce({} as never);
    const originalFileName = "part   revision—final.step";

    const result = await s3.uploadFile({
      key: "quote-parts/part/source/file.step",
      buffer: Buffer.from("cad"),
      contentType: "application/octet-stream",
      fileName: originalFileName,
    });

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect((command as PutObjectCommand).input.Metadata).toEqual({
      originalFileName: "part-revisionfinal.step",
    });
    expect(result.fileName).toBe(originalFileName);
  });
});

describe("uploadFile when S3 misbehaves", () => {
  const file = {
    key: "orders/1/drawing.pdf",
    buffer: Buffer.from("pdf"),
    contentType: "application/pdf",
    fileName: "drawing.pdf",
  };

  it.each(["read ECONNRESET", "connect ETIMEDOUT", "SSL routines: bad record mac"])(
    "tries again after a dropped connection (%s)",
    async (message) => {
      vi.useFakeTimers();
      const send = vi
        .spyOn(S3Client.prototype, "send")
        .mockRejectedValueOnce(new Error(message) as never)
        .mockRejectedValueOnce(new Error(message) as never)
        .mockResolvedValueOnce({} as never);
      const upload = s3.uploadFile(file);
      await vi.runAllTimersAsync();
      expect(await upload).toEqual({
        key: "orders/1/drawing.pdf",
        bucket: "test-bucket",
        fileName: "drawing.pdf",
        contentType: "application/pdf",
        size: 3,
      });
      expect(send).toHaveBeenCalledTimes(3);
    },
  );

  it("reports the failure when the connection never recovers", async () => {
    vi.useFakeTimers();
    const send = vi
      .spyOn(S3Client.prototype, "send")
      .mockRejectedValue(new Error("read ECONNRESET") as never);
    const upload = expect(s3.uploadFile(file)).rejects.toThrow("ECONNRESET");
    await vi.runAllTimersAsync();
    await upload;
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("does not repeat an upload S3 refused", async () => {
    const send = vi
      .spyOn(S3Client.prototype, "send")
      .mockRejectedValue(new Error("AccessDenied") as never);
    await expect(s3.uploadFile(file)).rejects.toThrow("AccessDenied");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("names the missing bucket", async () => {
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(
      Object.assign(new Error("nope"), { Code: "NoSuchBucket" }) as never,
    );
    await expect(s3.uploadFile(file)).rejects.toThrow("S3 bucket 'test-bucket' does not exist");
  });

  it("uploadToS3 answers null instead of a link to a file that is not there", async () => {
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(new Error("AccessDenied") as never);
    expect(await s3.uploadToS3(Buffer.from("x"), "parts/1/mesh/a.glb", "model/gltf-binary")).toBeNull();
  });
});

describe("generateFileKey", () => {
  it.each([
    ["Bracket rev 2.STEP", "Bracket_rev_2.STEP"],
    ["../../other-order/secret.pdf", ".._.._other-order_secret.pdf"],
    ["a\\b\nc?d#e%2F.pdf", "a_b_c_d_e_2F.pdf"],
    ["\u96f6\u4ef6.step", "__.step"],
  ])("keeps %j inside the order's own folder", (name, safe) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_772_442_000_000);
    expect(s3.generateFileKey(42, name)).toBe(`orders/42/1772442000000-${safe}`);
  });

  it("never lets a file name add a folder or a URL special character", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "binary" }), (name) => {
        expect(s3.generateFileKey(7, name)).toMatch(/^orders\/7\/\d+-[A-Za-z0-9._-]*$/);
      }),
    );
  });
});

describe("extractS3Key", () => {
  const KEY = "quote-parts/ab12/source/1700-bracket.step";

  it.each([
    ["a plain key", KEY],
    ["a key with the bucket in front", `test-bucket/${KEY}`],
    ["a path-style URL", `https://s3.us-east-1.amazonaws.com/test-bucket/${KEY}`],
    ["a signed path-style URL", `http://localhost:9090/test-bucket/${KEY}?X-Amz-Signature=abc&X-Amz-Expires=3600`],
    ["a bucket-host URL", `https://test-bucket.s3.us-east-1.amazonaws.com/${KEY}`],
    ["a Supabase storage URL", `https://x.supabase.co/storage/v1/s3/test-bucket/${KEY}`],
    ["a Supabase path", `/storage/v1/s3/test-bucket/${KEY}`],
    ["a Supabase URL with the prefix twice", `https://x.supabase.co/storage/v1/s3/test-bucket/storage/v1/s3/test-bucket/${KEY}`],
  ])("finds the key in %s", (_name, stored) => {
    expect(s3.extractS3Key(stored)).toBe(KEY);
  });

  it("does not drop a folder that only starts like the bucket name", () => {
    expect(s3.extractS3Key("test-bucket-old/file.step")).toBe("test-bucket-old/file.step");
  });

  it("reads back the key uploadToS3 stored, for the names our key builders produce", async () => {
    vi.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[A-Za-z0-9._-]{1,20}$/), async (name) => {
        const key = `parts/1/mesh/x${name}`;
        const url = await s3.uploadToS3(Buffer.from("x"), key, "model/gltf-binary");
        expect(s3.extractS3Key(url!)).toBe(key);
      }),
    );
  });

  it.each(["my part.glb", "bracket#2.glb", "pi\u00e8ce.glb", "50%25 off?.glb"])(
    "reads back the key of a stored mesh URL for %j",
    async (name) => {
      vi.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
      const key = `parts/1/mesh/${name}`;
      const url = await s3.uploadToS3(Buffer.from("x"), key, "model/gltf-binary");
      expect(s3.extractS3Key(url!)).toBe(key);
    },
  );

  it.each(["my part.glb", "bracket#2.glb", "pi\u00e8ce.glb", "50% off.glb"])(
    "finds the key in an older URL that holds %j unescaped",
    (name) => {
      expect(s3.extractS3Key(`https://s3.us-east-1.amazonaws.com/test-bucket/parts/1/mesh/${name}`)).toBe(`parts/1/mesh/${name}`);
    },
  );

  it("finds the key of CAD uploaded on the customer page (/attachments/s3/<key>)", () => {
    expect(s3.extractS3Key("/attachments/s3/orders/c1/1700-part-9-bracket.step")).toBe(
      "orders/c1/1700-part-9-bracket.step",
    );
  });
});

describe("missing configuration", () => {
  it("explains which variables to set instead of calling AWS without credentials", async () => {
    vi.resetModules();
    vi.stubEnv("S3_ACCESS_KEY_ID", "");
    const { clearEnvCache } = await import("./env.server");
    clearEnvCache();
    const unconfigured = await import("./s3.server");
    await expect(unconfigured.deleteFile("orders/1/a.pdf")).rejects.toThrow(
      "S3 credentials not configured",
    );
    vi.stubEnv("S3_ACCESS_KEY_ID", "test-access-key");
  });
});
