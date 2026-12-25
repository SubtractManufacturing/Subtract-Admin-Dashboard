import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  boundingBoxFromStlBuffer,
  formatMeshBoundingBoxInches,
  loadPartMeshApproxSizeInches,
} from "./mesh-bounding-box.server";

type Point = [number, number, number];

/** A binary STL as CAD programs write it: 80 byte header, count, 50 bytes per triangle. */
function binaryStl(triangles: Point[][], header = "Exported by CAD") {
  const buffer = Buffer.alloc(84 + triangles.length * 50);
  buffer.write(header, 0, 80);
  buffer.writeUInt32LE(triangles.length, 80);
  triangles.forEach((triangle, t) =>
    triangle.forEach((point, v) =>
      point.forEach((value, axis) => buffer.writeFloatLE(value, 84 + t * 50 + 12 + v * 12 + axis * 4)),
    ),
  );
  return buffer;
}

/** Spans 10 x 20 x 40 mm, away from the origin and partly negative. */
const BLOCK: Point[][] = [
  [[-5, 100, 0], [5, 100, 0], [5, 120, 0]],
  [[-5, 100, -40], [5, 120, -40], [-5, 120, 0]],
];

/** One mesh whose node is scaled by 2, as GLB. */
function glb() {
  const positions = Buffer.alloc(36);
  [0, 0, 0, 10, 20, 0, 0, 0, 5].forEach((value, i) => positions.writeFloatLE(value, i * 4));
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, scale: [2, 2, 2] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [10, 20, 5] }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      buffers: [{ byteLength: 36 }],
    }),
  );
  const body = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, " ")]);
  const head = Buffer.alloc(20);
  head.write("glTF", 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(28 + body.length + positions.length, 8);
  head.writeUInt32LE(body.length, 12);
  head.write("JSON", 16);
  const chunk = Buffer.alloc(8);
  chunk.writeUInt32LE(positions.length, 0);
  chunk.write("BIN\0", 4);
  return Buffer.concat([head, body, chunk, positions]);
}

describe("mesh bounding box", () => {
  it("formats millimeter sizes as inches like the 3D viewer", () => {
    expect(formatMeshBoundingBoxInches({ x: 25.4, y: 50.8, z: 12.7 })).toBe(
      '1.00" × 2.00" × 0.50"',
    );
  });

  it("parses ASCII STL vertices", () => {
    const stl = `solid test
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex 25.4 0 0
      vertex 0 25.4 0
    endloop
  endfacet
  facet normal 0 0 1
    outer loop
      vertex 0 0 25.4
      vertex 25.4 0 0
      vertex 0 25.4 0
    endloop
  endfacet
endsolid test`;
    const size = boundingBoxFromStlBuffer(Buffer.from(stl, "utf8"));
    expect(size).toEqual({ x: 25.4, y: 25.4, z: 25.4 });
  });

  it("measures a binary STL wherever it sits in space", () => {
    expect(boundingBoxFromStlBuffer(binaryStl(BLOCK))).toEqual({ x: 10, y: 20, z: 40 });
  });

  it("reads scientific notation and negative numbers in ASCII files", () => {
    const text = "solid x\nvertex -1.5e1 0 0\nvertex 1.5E+1 .5 0\nvertex 0 -0.5 2e-1\nendsolid";
    expect(boundingBoxFromStlBuffer(Buffer.from(text))).toEqual({ x: 30, y: 1, z: 0.2 });
  });

  it.each([
    ["is empty", Buffer.alloc(0)],
    ["is cut off", binaryStl(BLOCK).subarray(0, 150)],
    ["has no triangles", binaryStl([])],
    ["claims billions of triangles", Buffer.concat([Buffer.alloc(80), Buffer.from([255, 255, 255, 255])])],
    ["is flat", binaryStl([[[0, 0, 0], [1, 0, 0], [0, 1, 0]]])],
    ["is text without vertices", Buffer.from("solid empty\nendsolid")],
  ])("gives no size for an STL that %s", (_name, buffer) => {
    expect(boundingBoxFromStlBuffer(buffer)).toBeNull();
  });

  it.fails("BUG: a binary STL whose header starts with 'solid' (SolidWorks writes these) gets no size", () => {
    expect(boundingBoxFromStlBuffer(binaryStl(BLOCK, "solid bracket"))).toEqual({ x: 10, y: 20, z: 40 });
  });
});

describe("loadPartMeshApproxSizeInches", () => {
  const stored = (body: Buffer) =>
    vi
      .spyOn(S3Client.prototype, "send")
      .mockResolvedValue({ Body: { transformToByteArray: async () => new Uint8Array(body) } } as never);
  afterEach(() => vi.restoreAllMocks());

  it("measures the mesh of a job board post, in inches", async () => {
    stored(binaryStl(BLOCK));
    expect(await loadPartMeshApproxSizeInches("parts/1/mesh/a.STL")).toBe('0.39" × 0.79" × 1.57"');
  });

  it("applies the scale stored in a GLB", async () => {
    stored(glb());
    // 20 x 40 x 10 mm after scaling.
    expect(await loadPartMeshApproxSizeInches("parts/1/mesh/a.glb")).toBe('0.79" × 1.57" × 0.39"');
  });

  it.each([
    ["the mesh is damaged", "a.glb", Buffer.from("not a glb")],
    ["the format has no reader", "a.obj", Buffer.from("v 0 0 0")],
  ])("posts without a size when %s", async (_name, file, body) => {
    stored(body);
    expect(await loadPartMeshApproxSizeInches(`parts/1/mesh/${file}`)).toBeNull();
  });

  it("posts without a size when S3 is down or there is no mesh", async () => {
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(new Error("down") as never);
    expect(await loadPartMeshApproxSizeInches("parts/1/mesh/a.stl")).toBeNull();
    expect(await loadPartMeshApproxSizeInches(null)).toBeNull();
    expect(await loadPartMeshApproxSizeInches("  ")).toBeNull();
  });
});
