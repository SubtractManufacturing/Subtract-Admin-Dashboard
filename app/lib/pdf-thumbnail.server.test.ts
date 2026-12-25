import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { generatePdfThumbnail, isPdfFile } from "./pdf-thumbnail.server";

/** One page per colour, filled edge to edge. */
function pdf(size: [number, number], colours: string[], pageExtra = "") {
  const kids = colours.map((_, i) => `${3 + i * 2} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${colours.length} >>`,
    ...colours.flatMap((colour, i) => {
      const content = `${colour} rg 0 0 ${size[0]} ${size[1]} re f`;
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size.join(" ")}] /Contents ${4 + i * 2} 0 R /Resources << >> ${pageExtra} >>`,
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      ];
    }),
  ];
  const body = objects.map((object, i) => `${i + 1} 0 obj\n${object}\nendobj\n`).join("");
  return Buffer.from(`%PDF-1.4\n${body}trailer << /Root 1 0 R /Size ${objects.length + 1} >>\n%%EOF`);
}

describe("generatePdfThumbnail", () => {
  it.each([
    ["Letter portrait", [612, 792], undefined, [155, 200]],
    ["landscape", [792, 612], undefined, [200, 155]],
    ["a D-size drawing", [2448, 1584], undefined, [200, 129]],
    ["a small label, enlarged", [50, 100], undefined, [100, 200]],
    ["a custom box", [612, 792], [100, 400], [100, 129]],
  ] as Array<[string, [number, number], [number, number] | undefined, [number, number]]>)(
    "fits %s in the box without stretching it",
    async (_name, size, box, [width, height]) => {
      const thumb = await generatePdfThumbnail(pdf(size, ["1 0 0"]), ...(box ?? []));
      expect(thumb).toMatchObject({ width, height });
      const png = await sharp(thumb.buffer).metadata();
      expect(png.format).toBe("png");
      expect(Math.abs(png.width! - width)).toBeLessThanOrEqual(1);
      expect(Math.abs(png.height! - height)).toBeLessThanOrEqual(1);
    },
  );

  it("shows the first page, on a solid background", async () => {
    const thumb = await generatePdfThumbnail(pdf([100, 100], ["1 0 0", "0 0 1"]));
    const { data, info } = await sharp(thumb.buffer).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(3);
    const middle = (info.width * (info.height >> 1) + (info.width >> 1)) * 3;
    expect([...data.subarray(middle, middle + 3)]).toEqual([255, 0, 0]);
  });

  it("turns a rotated scan the way a reader sees it", async () => {
    expect(await generatePdfThumbnail(pdf([612, 792], ["1 0 0"], "/Rotate 90"))).toMatchObject({ width: 200, height: 155 });
  });

  it.each([
    ["an empty file", Buffer.alloc(0)],
    ["a file cut off after its header", Buffer.from("%PDF-1.7\n")],
  ])("fails, instead of storing a blank image, for %s", async (_name, buffer) => {
    await expect(generatePdfThumbnail(buffer)).rejects.toThrow();
  });
});

describe("isPdfFile", () => {
  it.each([
    ["application/pdf", "scan", true],
    ["application/octet-stream", "Drawing.PDF", true],
    [null, "a.pdf", true],
    ["image/png", "a.pdf.png", false],
    [null, null, false],
  ])("type %j, name %j: %s", (type, name, expected) => {
    expect(isPdfFile(type, name)).toBe(expected);
  });
});
