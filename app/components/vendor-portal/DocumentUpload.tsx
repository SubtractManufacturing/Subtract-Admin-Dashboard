import { useCallback, useEffect, useRef, useState } from "react";
import { useFetcher } from "@remix-run/react";
import { FileText, Upload, X } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  checkDocuments,
  documentTags,
  formats,
} from "~/lib/vendor-portal/documents";

type Item = { file: File; tags: string[] };

export function DocumentUpload({
  url,
  orderNumber,
}: {
  url: string;
  orderNumber: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        size="sm"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Upload size={16} /> Upload documents
      </Button>
      {open && (
        <UploadDialog
          url={url}
          orderNumber={orderNumber}
          close={close}
          trigger={trigger.current}
        />
      )}
    </>
  );
}

function UploadDialog({
  url,
  orderNumber,
  close,
  trigger,
}: {
  url: string;
  orderNumber: string;
  close: () => void;
  trigger: HTMLButtonElement | null;
}) {
  const fetcher = useFetcher<{ error?: string; uploaded?: number }>();
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (busy) return;
    if (fetcher.data?.uploaded) close();
    else if (fetcher.data?.error) setError(fetcher.data.error);
  }, [fetcher.data, busy, close]);

  function add(files: FileList | null) {
    setDragging(false);
    if (busy || !files?.length) return;
    const next = [
      ...items,
      ...Array.from(files, (file) => ({ file, tags: [] })),
    ];
    const issue = checkDocuments(next.map((item) => item.file));
    setError(issue ?? "");
    if (!issue) setItems(next);
  }

  function toggleTag(index: number, tag: string) {
    setItems((current) =>
      current.map((item, i) => {
        if (i !== index) return item;
        const tags = item.tags.includes(tag)
          ? item.tags.filter((t) => t !== tag)
          : [...item.tags, tag];
        return { ...item, tags };
      }),
    );
  }

  function submit() {
    if (!items.length || busy) return;
    setError("");
    const data = new FormData();
    data.set("intent", "upload-documents");
    for (const { file, tags } of items) {
      data.append("files", file);
      data.append("tags", JSON.stringify(tags));
    }
    fetcher.submit(data, {
      method: "post",
      action: url,
      encType: "multipart/form-data",
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent
        className="vp upload-dialog"
        closeLabel="Close upload"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger?.focus({ preventScroll: true });
        }}
      >
        <div className="upload-title">
          <DialogTitle>Upload documents</DialogTitle>
          <DialogDescription>Job {orderNumber}</DialogDescription>
        </div>
        <div className="upload-body">
          <input
            type="file"
            hidden
            multiple
            ref={picker}
            aria-label="Select documents"
            accept={Object.keys(formats)
              .map((ext) => "." + ext)
              .join(",")}
            onChange={(event) => {
              add(event.target.files);
              event.target.value = "";
            }}
          />
          <button
            type="button"
            className="upload-drop"
            data-dragging={dragging}
            disabled={busy}
            onClick={() => picker.current?.click()}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              add(event.dataTransfer.files);
            }}
          >
            <Upload size={21} aria-hidden />
            <span>
              <strong>Choose files</strong> or drop them here
            </span>
            <small>PDF, JPG, PNG or WebP · 10 MB each</small>
          </button>
          {items.map(({ file, tags }, index) => (
            <fieldset
              className="upload-item"
              key={index}
              disabled={busy}
              aria-label={"Tags for " + file.name}
            >
              <div className="upload-file">
                <FileText size={18} aria-hidden />
                <strong>{file.name}</strong>
                <span>
                  {file.size >= 1048576
                    ? (file.size / 1048576).toFixed(1) + " MB"
                    : Math.ceil(file.size / 1024) + " KB"}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={"Remove " + file.name}
                  onClick={() => {
                    setItems(items.filter((_, i) => i !== index));
                    setError("");
                  }}
                >
                  <X size={16} />
                </Button>
              </div>
              <div className="upload-tags">
                {documentTags.map((tag) => (
                  <button
                    type="button"
                    key={tag}
                    aria-pressed={tags.includes(tag)}
                    onClick={() => toggleTag(index, tag)}
                  >
                    {tag}
                  </button>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
        <div className="upload-footer">
          {error && (
            <p role="alert" className="warning">
              {error}
            </p>
          )}
          <span>{items.length} of 10 files · 25 MB total limit</span>
          <Button variant="ghost" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button disabled={busy || !items.length} onClick={submit}>
            {busy ? "Uploading…" : "Upload"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
