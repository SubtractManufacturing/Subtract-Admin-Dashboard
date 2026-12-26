import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, expect, it, vi } from "vitest";

import { getOriginalFilename } from "./file-download.server";

const UUID = "0a1b2c3d-0a1b-4c3d-8e4f-0a1b2c3d4e5f";
const s3Answers = (metadata: Record<string, string>) =>
  vi.spyOn(S3Client.prototype, "send").mockResolvedValue({ Metadata: metadata } as never);

afterEach(() => vi.restoreAllMocks());

it("uses the name staff uploaded, without asking S3", async () => {
  const send = s3Answers({ originalfilename: "other.pdf" });
  expect(await getOriginalFilename("orders/1/1700-x.pdf", "Drawing — rev B.pdf")).toBe("Drawing — rev B.pdf");
  expect(send).not.toHaveBeenCalled();
});

it.each(["originalFileName", "originalfilename"])("reads the name from the %s metadata", async (header) => {
  s3Answers({ [header]: "Bracket-rev-2.step" });
  expect(await getOriginalFilename("orders/1/1700-x.step", null)).toBe("Bracket-rev-2.step");
});

it.each([
  [`orders/c1/1700000000000-part-${UUID}-bracket.step`, "bracket.step"],
  [`orders/c1/1700000000000-quote-part-${UUID}-bracket-2.step`, "bracket-2.step"],
  [`orders/c1/1700000000000-${UUID}-bracket.step`, "bracket.step"],
  ["orders/1/1700000000000-Quote_Q-100.pdf", "Quote_Q-100.pdf"],
  ["parts/1/mesh/part.glb", "part.glb"],
])("falls back to the readable part of the key %s", async (key, name) => {
  s3Answers({});
  expect(await getOriginalFilename(key)).toBe(name);
});

it("answers null when S3 is down, so the caller can choose a name", async () => {
  vi.spyOn(S3Client.prototype, "send").mockRejectedValue(new Error("ECONNREFUSED") as never);
  expect(await getOriginalFilename("orders/1/1700-x.pdf")).toBeNull();
});
