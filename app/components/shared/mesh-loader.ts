import {
  BufferGeometry,
  LoadingManager,
  Mesh,
  Texture,
  type Object3D,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

// The viewers supply their own material. Bake transforms before combining
// primitives, including repeated instances of the same geometry.
function combine(root: Object3D) {
  const geometries: BufferGeometry[] = [];
  root.updateMatrixWorld(true);
  try {
    root.traverse((node) => {
      if (!(node instanceof Mesh)) return;
      const source: BufferGeometry = node.geometry;
      const geometry = source.index ? source.toNonIndexed() : source.clone();
      geometries.push(geometry);
      for (const name of Object.keys(geometry.attributes))
        if (name !== "position" && name !== "normal")
          geometry.deleteAttribute(name);
      geometry.morphAttributes = {};
      geometry.applyMatrix4(node.matrixWorld);
      if (!geometry.hasAttribute("normal")) geometry.computeVertexNormals();
    });
    const merged = geometries.length && mergeGeometries(geometries);
    if (!merged) throw new Error("No usable meshes");
    return merged;
  } finally {
    for (const geometry of geometries) geometry.dispose();
    root.traverse((node) => {
      if (!(node instanceof Mesh)) return;
      node.geometry.dispose();
      for (const material of [node.material].flat()) {
        for (const value of Object.values(material))
          if (value instanceof Texture) {
            value.image?.close?.();
            value.dispose();
          }
        material.dispose();
      }
    });
  }
}
export async function parseMesh(bytes: ArrayBuffer, format: string) {
  switch (format) {
    case "stl":
      return new STLLoader().parse(bytes);
    case "obj":
      return combine(new OBJLoader().parse(new TextDecoder().decode(bytes)));
    case "glb":
    case "gltf": {
      // Converter output is self-contained. A model cannot request other files.
      const manager = new LoadingManager().setURLModifier((url) => {
        if (!/^(data|blob):/i.test(url))
          throw new Error("External mesh reference");
        return url;
      });
      const model = await new GLTFLoader(manager).parseAsync(bytes, "");
      return combine(model.scene);
    }
    default:
      throw new Error("Unsupported mesh format");
  }
}

export async function loadMesh(
  url: string,
  signal: AbortSignal,
  format = new URL(url, document.baseURI).pathname
    .split(".")
    .pop()
    ?.toLowerCase(),
) {
  const response = await fetch(url, { signal });
  if (!response.ok || !format) throw new Error("Model unavailable");
  const geometry = await parseMesh(await response.arrayBuffer(), format);
  if (signal.aborted) {
    geometry.dispose();
    signal.throwIfAborted();
  }
  return geometry;
}
