import { useEffect, useState } from "react";

export function DrawingPreview({ url, name }: { url: string; name: string }) {
  const [preview, setPreview] = useState<{
    src: string;
    pdf: boolean;
  } | null>();
  useEffect(() => {
    const controller = new AbortController();
    let src: string | undefined;
    async function load() {
      const response = await fetch(url, {
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) throw Error();
      const file = await response.blob();
      const pdf = file.type === "application/pdf";
      if (!pdf && !/^image\/(png|jpeg|gif|webp|avif)$/.test(file.type))
        throw Error();
      if (controller.signal.aborted) return;
      src = URL.createObjectURL(file);
      setPreview({ src, pdf });
    }
    load().catch(() => {
      if (!controller.signal.aborted) setPreview(null);
    });
    return () => {
      controller.abort();
      if (src) URL.revokeObjectURL(src);
    };
  }, [url]);

  if (preview === undefined) return <p role="status">Loading drawing…</p>;
  if (!preview)
    return (
      <p role="status">Preview unavailable. Download the drawing below.</p>
    );
  return preview.pdf ? (
    <iframe
      className="absolute inset-0 w-full h-full"
      title={`Drawing for ${name}`}
      src={preview.src + "#navpanes=0&view=Fit"}
    />
  ) : (
    <img
      className="absolute inset-0 w-full h-full object-contain bg-white"
      alt={`Drawing for ${name}`}
      src={preview.src}
      onError={() => setPreview(null)}
    />
  );
}
