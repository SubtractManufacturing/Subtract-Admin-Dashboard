import sharp from "sharp";
import { expect, it } from "vitest";

import { flattenJobBoardThumbnailOnWhite } from "./thumbnail-post-process.server";

const pixels = (buffer: Buffer) => sharp(buffer).raw().toBuffer({ resolveWithObject: true });

it("puts white behind the see-through part of a thumbnail and keeps the rest", async () => {
  const input = await sharp(Buffer.from([0, 0, 0, 0, 200, 10, 20, 255]), {
    raw: { width: 2, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();
  const { data, info } = await pixels(await flattenJobBoardThumbnailOnWhite(input));
  expect(info).toMatchObject({ width: 2, height: 1, channels: 3 });
  expect([...data]).toEqual([255, 255, 255, 200, 10, 20]);
});

it("turns other image types into PNG", async () => {
  const jpeg = await sharp({ create: { width: 3, height: 2, channels: 3, background: "#336699" } }).jpeg().toBuffer();
  const output = await flattenJobBoardThumbnailOnWhite(jpeg);
  expect(await sharp(output).metadata()).toMatchObject({ format: "png", width: 3, height: 2 });
});

it("fails on something that is not an image", async () => {
  await expect(flattenJobBoardThumbnailOnWhite(Buffer.from("<html>"))).rejects.toThrow();
});
