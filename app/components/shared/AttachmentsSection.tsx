import { useEffect, useRef, useState } from "react";
import { useFetcher, useRevalidator } from "@remix-run/react";
import Button from "./Button";
import FileViewerModal from "./FileViewerModal";
import { PasteAttachmentModal } from "./PasteAttachmentModal";
import { SectionCard } from "./SectionCard";
import { useDownload } from "~/hooks/useDownload";
import {
  defaultScreenshotFileName,
  extractImageFromClipboardEvent,
  getClipboardImageExtension,
  getPastedImageError,
  isEditablePasteTarget,
} from "~/lib/clipboard-images";
import { formatFileSize, getFileType, isViewableFile } from "~/lib/file-utils";
import { groupOrderAttachments } from "~/lib/vendor-portal/documents";

const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;

type UploadFetcherData = {
  success?: boolean;
  attachmentId?: string;
  error?: string;
};

type AttachmentItem = {
  id: string;
  fileName: string;
  contentType?: string | null;
  fileSize?: number | null;
  createdAt?: string | Date;
  isProtected?: boolean;
  vendorTags?: string[];
};

interface AttachmentsSectionProps {
  attachments: AttachmentItem[];
  entityType: string;
  entityId: string | number;
  readOnly?: boolean;
  className?: string;
  onDeleteOverride?: (attachmentId: string) => void;
  canDeleteProtected?: boolean;
}

export function AttachmentsSection({
  attachments,
  entityType,
  entityId,
  readOnly = false,
  className,
  onDeleteOverride,
  canDeleteProtected = false,
}: AttachmentsSectionProps) {
  const { download } = useDownload();
  const revalidator = useRevalidator();
  const uploadFetcher = useFetcher<UploadFetcherData>();
  const deleteFetcher = useFetcher();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const handledUploadIdRef = useRef<string | null>(null);
  const [fileModalOpen, setFileModalOpen] = useState(false);
  const [pasteModalOpen, setPasteModalOpen] = useState(false);
  const [pastedFile, setPastedFile] = useState<File | null>(null);
  const [pastedFileName, setPastedFileName] = useState("");
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<{
    url: string;
    fileName: string;
    contentType?: string;
    fileSize?: number;
    attachmentId: string;
  } | null>(null);

  const handleFileUpload = () => {
    fileInputRef.current?.click();
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const formData = new FormData();
    formData.append("file", file);
    formData.append("intent", "uploadAttachment");
    formData.append("_noRedirect", "1");
    formData.append("entityType", String(entityType));
    formData.append("entityId", String(entityId));

    uploadFetcher.submit(formData, {
      method: "post",
      encType: "multipart/form-data",
    });

    event.target.value = "";
  };

  const handlePastedUpload = (fileName: string) => {
    if (!pastedFile) return;

    const validationError = getPastedImageError(pastedFile, MAX_ATTACHMENT_SIZE);
    if (validationError) {
      setPasteError(validationError);
      return;
    }

    const renamedFile = new File([pastedFile], fileName, {
      type: pastedFile.type || "image/png",
      lastModified: pastedFile.lastModified,
    });

    const formData = new FormData();
    formData.append("file", renamedFile);
    formData.append("intent", "uploadAttachment");
    formData.append("_noRedirect", "1");
    formData.append("entityType", String(entityType));
    formData.append("entityId", String(entityId));

    setPasteError(null);
    setUploadError(null);
    uploadFetcher.submit(formData, {
      method: "post",
      encType: "multipart/form-data",
    });
  };

  const handleDeleteAttachment = (attachmentId: string) => {
    if (!confirm("Are you sure you want to delete this attachment?")) return;

    if (onDeleteOverride) {
      onDeleteOverride(attachmentId);
      return;
    }

    const formData = new FormData();
    formData.append("intent", "deleteAttachment");
    formData.append("attachmentId", attachmentId);
    deleteFetcher.submit(formData, { method: "post" });
  };

  const handleViewFile = (attachment: AttachmentItem) => {
    const fileUrl = `/download/attachment/${attachment.id}?inline`;
    setSelectedFile({
      url: fileUrl,
      fileName: attachment.fileName,
      contentType: attachment.contentType || undefined,
      fileSize: attachment.fileSize || undefined,
      attachmentId: attachment.id,
    });
    setFileModalOpen(true);
  };

  const formatDate = (date: Date | string | undefined) => {
    if (!date) return "--";
    const dateObj = typeof date === "string" ? new Date(date) : date;
    return dateObj.toLocaleDateString("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  };

  useEffect(() => {
    if (readOnly) return;

    const handlePaste = (event: ClipboardEvent) => {
      if (pasteModalOpen) return;
      if (isEditablePasteTarget(event.target)) return;
      if (document.querySelector(".modal-overlay")) return;

      const imageFile = extractImageFromClipboardEvent(event);
      if (!imageFile) return;

      event.preventDefault();

      const extension = getClipboardImageExtension(imageFile.type);
      setPastedFile(imageFile);
      setPastedFileName(defaultScreenshotFileName(extension));
      setPasteError(getPastedImageError(imageFile, MAX_ATTACHMENT_SIZE));
      setUploadError(null);
      setPasteModalOpen(true);
    };

    document.addEventListener("paste", handlePaste);

    return () => {
      document.removeEventListener("paste", handlePaste);
    };
  }, [pasteModalOpen, readOnly]);

  useEffect(() => {
    const uploadData = uploadFetcher.data;
    if (uploadFetcher.state === "idle" && uploadData?.error) {
      setUploadError(uploadData.error);
    }

    if (
      uploadFetcher.state !== "idle" ||
      !uploadData?.success ||
      !uploadData.attachmentId ||
      handledUploadIdRef.current === uploadData.attachmentId
    ) {
      return;
    }

    handledUploadIdRef.current = uploadData.attachmentId;
    setPasteModalOpen(false);
    setPastedFile(null);
    setPastedFileName("");
    setPasteError(null);
    setUploadError(null);
    revalidator.revalidate();
  }, [revalidator, uploadFetcher.data, uploadFetcher.state]);

  return (
    <>
      <SectionCard
        title="Attachments"
        className={className}
        actions={
          !readOnly && (
            <>
              <Button size="sm" onClick={handleFileUpload}>
                Upload File
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                onChange={handleFileChange}
                style={{ display: "none" }}
                accept="*/*"
              />
            </>
          )
        }
      >
        {attachments && attachments.length > 0 ? (
          <div className="space-y-3">
            {(entityType === "order" ? groupOrderAttachments(attachments) : [{label: "", files: attachments}]).map(({label, files}) => (
              <div key={label} className="space-y-3">
                {label && <h3 className="pt-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
                  {label} <span className="ml-1 font-normal text-gray-500 dark:text-gray-400">({files.length})</span>
                </h3>}
                {files.map((attachment) => {
                  const viewable = isViewableFile(
                    attachment.fileName,
                    attachment.contentType || undefined
                  );

                  return (
                    <div
                      key={attachment.id}
                      className={`
                        flex items-center justify-between p-4 rounded-lg
                        transition-all duration-300 ease-out
                        ${
                          viewable
                            ? "bg-gray-50 dark:bg-gray-700 hover:bg-gray-100 dark:hover:bg-gray-600 cursor-pointer hover:scale-[1.02] hover:shadow-md focus:ring-2 focus:ring-purple-500 focus:ring-offset-2 focus:outline-none"
                            : "bg-gray-50 dark:bg-gray-700"
                        }
                      `}
                      onClick={viewable ? () => handleViewFile(attachment) : undefined}
                      onKeyDown={
                        viewable
                          ? (e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleViewFile(attachment);
                              }
                            }
                          : undefined
                      }
                      role={viewable ? "button" : undefined}
                      tabIndex={viewable ? 0 : undefined}
                    >
                      {attachment.vendorTags?.length && attachment.contentType?.startsWith("image/") ? (
                        <img src={`/download/attachment/${attachment.id}?inline`} loading="lazy" alt=""
                          className="mr-3 h-14 w-16 shrink-0 rounded object-cover" />
                      ) : null}
                      <div className="flex-1 min-w-0 pointer-events-none">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-medium break-words min-w-0 text-gray-900 dark:text-gray-100">
                            {attachment.fileName}
                          </p>
                          {attachment.vendorTags?.map((tag) => (
                            <span
                              key={tag}
                              className="text-xs font-medium bg-blue-50 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200 px-2 py-0.5 rounded-full"
                            >
                              {tag}
                            </span>
                          ))}
                          {viewable && (
                            <span className="text-xs bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300 px-2 py-0.5 rounded-full">
                              {getFileType(
                                attachment.fileName,
                                attachment.contentType || undefined
                              ).type.toUpperCase()}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {formatFileSize(attachment.fileSize || 0)}
                          {attachment.createdAt
                            ? ` • Uploaded ${formatDate(attachment.createdAt)}`
                            : ""}
                        </p>
                      </div>
                      <div className="flex items-center space-x-2">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            download(
                              `/download/attachment/${attachment.id}`,
                              attachment.fileName
                            );
                          }}
                          className="p-2 text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-900/50 rounded transition-colors"
                          title="Download"
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            fill="currentColor"
                            viewBox="0 0 16 16"
                          >
                            <path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z" />
                            <path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708l3 3z" />
                          </svg>
                        </button>
                        {!readOnly && (!attachment.isProtected || canDeleteProtected) && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteAttachment(attachment.id);
                            }}
                            className="p-2 text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-900/50 rounded transition-colors"
                            title="Delete"
                          >
                            <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth={2}
                                d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 0 0-1 1v3M4 7h16"
                              />
                            </svg>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-gray-500 dark:text-gray-400 text-center py-8">
            No attachments uploaded yet.
          </p>
        )}
      </SectionCard>

      {selectedFile && (
        <FileViewerModal
          isOpen={fileModalOpen}
          onClose={() => {
            setFileModalOpen(false);
            setSelectedFile(null);
          }}
          fileUrl={selectedFile.url}
          fileName={selectedFile.fileName}
          contentType={selectedFile.contentType}
          fileSize={selectedFile.fileSize}
          onDelete={
            !readOnly &&
            (!attachments.find((attachment) => attachment.id === selectedFile.attachmentId)?.isProtected || canDeleteProtected)
              ? () => handleDeleteAttachment(selectedFile.attachmentId)
              : undefined
          }
          isDeleting={deleteFetcher.state === "submitting"}
        />
      )}

      <PasteAttachmentModal
        isOpen={pasteModalOpen}
        file={pastedFile}
        initialFileName={pastedFileName}
        isUploading={uploadFetcher.state !== "idle"}
        error={pasteError || uploadError || undefined}
        isUploadDisabled={Boolean(pasteError)}
        onClose={() => {
          setPasteModalOpen(false);
          setPastedFile(null);
          setPastedFileName("");
          setPasteError(null);
          setUploadError(null);
        }}
        onUpload={handlePastedUpload}
      />
    </>
  );
}
