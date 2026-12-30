import { useEffect, useState } from "react";
import { DrawingViewer, type Drawing } from "./DrawingViewer";
import "./drawing-preview.css";

export function DrawingPreview({
  url,
  name,
  onError,
}: {
  url: string;
  name: string;
  onError?: () => void;
}) {
  const [drawing, setDrawing] = useState<Drawing | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let release: (() => void) | undefined;
    async function load() {
      const response = await fetch(url, { signal, redirect: "error" });
      if (!response.ok) throw Error();
      const type = response.headers.get("Content-Type")?.split(";")[0].trim();
      if (type === "application/pdf") {
        const [{ openPdf }, data] = await Promise.all([
          import("./drawing-pdf.client"),
          response.arrayBuffer(),
        ]);
        if (signal.aborted) return;
        const task = openPdf(data);
        release = () => void task.destroy();
        const document = await task.promise;
        const page = await document.getPage(1);
        if (!signal.aborted) setDrawing({ document, page });
        return;
      }
      if (!type || !/^image\/(png|jpeg|gif|webp|avif)$/.test(type))
        throw Error();
      const file = await response.blob();
      if (signal.aborted) return;
      const src = URL.createObjectURL(file);
      release = () => URL.revokeObjectURL(src);
      const image = new Image();
      image.src = src;
      await image.decode();
      if (!signal.aborted)
        setDrawing({
          src,
          width: image.naturalWidth,
          height: image.naturalHeight,
        });
    }
    setDrawing(undefined);
    load().catch(() => {
      if (!signal.aborted) setDrawing(null);
    });
    return () => {
      controller.abort();
      release?.();
    };
  }, [url]);
  useEffect(() => {
    if (drawing === null) onError?.();
  }, [drawing, onError]);

  if (drawing === undefined) return <p role="status">Loading drawing…</p>;
  if (!drawing)
    return (
      <p role="status">Preview unavailable. Download the drawing to view it.</p>
    );
  return (
    <DrawingViewer
      drawing={drawing}
      name={name}
      onError={() => setDrawing(null)}
    />
  );
}
