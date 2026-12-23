import { expect, it } from "vitest";
import { parseMesh } from "./mesh-loader";
const bytes = (text: string) => new TextEncoder().encode(text).buffer;
it("keeps both objects in an OBJ", async () => {
  const geometry = await parseMesh(
    bytes(
      "o A\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\no B\nv 0 0 1\nv 1 0 1\nv 0 1 1\nf 4 5 6",
    ),
    "obj",
  );
  expect(geometry.getAttribute("position").count).toBe(6);
  geometry.dispose();
});
it("opens ASCII STL", async () => {
  const geometry = await parseMesh(
    bytes(
      "solid test\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid test",
    ),
    "stl",
  );
  expect(geometry.getAttribute("position").count).toBe(3);
  geometry.dispose();
});

it("bakes both node transforms of a shared GLB mesh", async () => {
  const json = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { mesh: 0, translation: [-3, 0, 0] },
      { mesh: 0, translation: [4, 0, 0] },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    buffers: [{ byteLength: 36 }],
  });
  const data = bytes(json.padEnd(Math.ceil(json.length / 4) * 4));
  const length = 28 + data.byteLength + 36;
  const buffer = new ArrayBuffer(length);
  new Uint32Array(buffer, 0, 5).set([
    0x46546c67,
    2,
    length,
    data.byteLength,
    0x4e4f534a,
  ]);
  new Uint8Array(buffer, 20, data.byteLength).set(new Uint8Array(data));
  new Uint32Array(buffer, 20 + data.byteLength, 2).set([36, 0x004e4942]);
  new Float32Array(buffer, length - 36).set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const geometry = await parseMesh(buffer, "glb");
  geometry.computeBoundingBox();
  expect(geometry.boundingBox?.min.x).toBe(-3);
  expect(geometry.boundingBox?.max.x).toBe(5);
  geometry.dispose();
});
