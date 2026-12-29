export const documentTags = [
  "Inspection report",
  "Material cert",
  "Certificate of conformance",
  "Packing slip",
  "Setup photo",
  "Completed parts",
  "Final part photo",
  "Invoice",
  "Photo",
  "Other",
] as const;

const sections = [
  { label: "Setup photos", tags: ["Setup photo"] },
  { label: "Completed parts", tags: ["Completed parts"] },
  { label: "Final part photos", tags: ["Final part photo"] },
  {
    label: "Inspection & certificates",
    tags: ["Inspection report", "Certificate of conformance", "Material cert"],
  },
  { label: "Other photos", tags: ["Photo"] },
];

export function groupOrderAttachments<T extends { vendorTags?: string[] }>(
  files: T[],
) {
  const groups = sections.map(({ label }) => ({ label, files: [] as T[] }));
  const other = { label: "Other attachments", files: [] as T[] };
  for (const file of files) {
    const index = sections.findIndex(({ tags }) =>
      tags.some((tag) => file.vendorTags?.includes(tag)),
    );
    (groups[index] ?? other).files.push(file);
  }
  if (other.files.length === files.length) return [{ label: "", files }];
  return [...groups, other].filter((group) => group.files.length);
}
export const maxFiles = 10;
export const maxFileSize = 10 * 1024 * 1024;
export const maxBatchSize = 25 * 1024 * 1024;
export const formats = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
} as const;
export function documentType(name: string) {
  const ext = /\.([a-z]+)$/i.exec(name)?.[1].toLowerCase();
  return ext && Object.hasOwn(formats, ext)
    ? formats[ext as keyof typeof formats]
    : null;
}

export function checkDocuments(files: File[]) {
  if (!files.length || files.length > maxFiles) return "Choose up to 10 files.";
  for (const file of files) {
    if (!documentType(file.name)) return "Choose PDF, PNG, JPG or WebP files.";
    if (file.name.length > 200 || /[\\/\p{Cc}]/u.test(file.name))
      return "Use a shorter file name without slashes or control characters.";
    if (!file.size) return file.name + " is empty.";
    if (file.size > maxFileSize) return file.name + " exceeds 10 MB.";
  }
  if (files.reduce((total, file) => total + file.size, 0) > maxBatchSize)
    return "Choose up to 25 MB of files per upload.";
}
