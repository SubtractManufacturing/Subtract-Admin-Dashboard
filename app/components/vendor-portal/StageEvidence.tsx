import { useFetcher } from "@remix-run/react";
import { Camera, Check, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  checkDocuments,
  documentType,
  maxFiles,
} from "~/lib/vendor-portal/documents";
import { evidenceFields, type Evidence } from "~/lib/vendor-portal/stages";

// Bound camera uploads on mobile connections and remove GPS metadata.
async function phonePhoto(file: File) {
  if (documentType(file.name) === "application/pdf") return file;
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error();
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const image = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.9),
    );
    if (!image) throw new Error();
    return new File([image], file.name.replace(/\.[^.]+$/, "") + ".jpg", {
      type: "image/jpeg",
    });
  } finally {
    bitmap.close();
  }
}

export function StageEvidence({
  kind,
  ids = [],
  url,
}: {
  kind: Evidence;
  ids?: string[];
  url: string;
}) {
  const field = evidenceFields[kind];
  const camera = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState("");
  const fetcher = useFetcher<{ error?: string }>();
  const busy = preparing || fetcher.state !== "idle";
  async function upload(input: HTMLInputElement) {
    const selected = Array.from(input.files ?? []);
    input.value = "";
    if (busy || !selected.length) return;
    if (selected.length > maxFiles)
      return setError("Choose up to 10 files at once.");
    setPreparing(true);
    setError("");
    try {
      const files: File[] = [];
      for (const file of selected) {
        if (field.photo && documentType(file.name) === "application/pdf")
          return setError("Choose a photo.");
        files.push(await phonePhoto(file));
      }
      const issue = checkDocuments(files);
      if (issue) return setError(issue);
      const data = new FormData();
      data.set("intent", "upload-documents");
      for (const file of files) {
        data.append("files", file);
        data.append("tags", JSON.stringify([field.label]));
      }
      fetcher.submit(data, {
        method: "post",
        encType: "multipart/form-data",
        action: url,
      });
    } catch {
      setError("Could not read this file. Try a JPG or PNG photo.");
    } finally {
      setPreparing(false);
    }
  }
  return (
    <div className="job-evidence" role="group" aria-label={field.label}>
      <div>
        <strong>
          {field.label}
          {ids.length > 0 && <Check size={16} aria-label="Received" />}
        </strong>
        {field.prompt && <p>{field.prompt}</p>}
        {!!ids.length && (
          <div className="proof-files">
            {ids.map((id, i) => {
              const href = url + "/files/document-" + id + "?view=1";
              return (
                <a
                  key={id}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={"View " + field.label + " " + (i + 1)}
                >
                  {field.photo ? (
                    <img alt="" src={href} />
                  ) : (
                    "View file " + (i + 1)
                  )}
                </a>
              );
            })}
          </div>
        )}
      </div>
      <div className="proof-actions">
        <input
          type="file"
          hidden
          ref={camera}
          accept="image/*"
          capture="environment"
          aria-label={"Take photo for " + field.label}
          onChange={(e) => upload(e.currentTarget)}
        />
        <input
          type="file"
          hidden
          ref={picker}
          multiple
          accept={field.photo ? "image/*" : "application/pdf,image/*"}
          aria-label={"Choose files for " + field.label}
          onChange={(e) => upload(e.currentTarget)}
        />
        <Button
          className="proof-camera"
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => camera.current?.click()}
        >
          <Camera size={17} /> Take photo
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => picker.current?.click()}
        >
          <Upload size={16} />{" "}
          {busy
            ? "Uploading…"
            : ids.length
              ? "Add more"
              : field.photo
                ? "Choose photos"
                : "Choose files"}
        </Button>
      </div>
      {!busy && (error || fetcher.data?.error) && (
        <p className="warning" role="alert">
          {error || fetcher.data?.error}
        </p>
      )}
    </div>
  );
}
