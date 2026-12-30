import {
  GlobalWorkerOptions,
  getDocument,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

// Drawings often rely on fonts, character maps and scan codecs that are not
// embedded. Each one is a local asset, fetched only when a drawing needs it.
const assets = import.meta.glob<string>(
  [
    "/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
    "/node_modules/pdfjs-dist/cmaps/*.bcmap",
    "/node_modules/pdfjs-dist/wasm/{jbig2,openjpeg}.wasm",
  ],
  { eager: true, import: "default", query: "?url&no-inline" },
);

async function loadAsset(path: string) {
  const url = assets[`/node_modules/pdfjs-dist/${path}`];
  const response = url ? await fetch(url) : undefined;
  if (!response?.ok) throw new Error(`Could not load ${path}`);
  return new Uint8Array(await response.arrayBuffer());
}

class CMapReaderFactory {
  async fetch({ name }: { name: string }) {
    return {
      cMapData: await loadAsset(`cmaps/${name}.bcmap`),
      isCompressed: true,
    };
  }
}
class StandardFontDataFactory {
  fetch({ filename }: { filename: string }) {
    return loadAsset(`standard_fonts/${filename}`);
  }
}
class WasmFactory {
  fetch({ filename }: { filename: string }) {
    return loadAsset(`wasm/${filename}`);
  }
}

GlobalWorkerOptions.workerSrc = workerUrl;

/** Destroying the returned task also stops its worker. */
export function openPdf(data: ArrayBuffer) {
  return getDocument({
    data,
    isEvalSupported: false,
    useWorkerFetch: false,
    CMapReaderFactory,
    StandardFontDataFactory,
    WasmFactory,
  });
}
