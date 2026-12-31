import type { AttachmentRef } from "./types.ts";

export const MAX_ATTACHMENTS = 8;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_BYTES = 12 * 1024 * 1024;
export type AttachmentSource = string | File;

// Match the staging service. The engine verifies each receipt and the bytes
// before extracting document text or sending an image.
const OFFICE_FORMATS: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
};
const DOCUMENT_FORMATS: Record<string, string> = {
  ...OFFICE_FORMATS, pdf: "application/pdf", json: "application/json", md: "text/markdown", markdown: "text/markdown",
  csv: "text/csv", html: "text/html", htm: "text/html", xml: "application/xml", yaml: "application/yaml",
  yml: "application/yaml", toml: "application/toml",
  ...Object.fromEntries(("txt log rs ts tsx js jsx py go java c cpp h sh swift kt cs rb php sql css vue svelte patch diff")
    .split(" ").map(ext => [ext, "text/plain"])),
};
const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"];
export type AttachmentPolicy = "all" | "documents" | "documentsAndImages";

export function ollieExtensions(vision: boolean) {
  return [...Object.keys(DOCUMENT_FORMATS), ...(vision ? IMAGE_EXTENSIONS : [])];
}

function extension(name: string) {
  return name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? "";
}

export function documentMime(name: string) {
  const ext = extension(name);
  return Object.hasOwn(DOCUMENT_FORMATS, ext) ? DOCUMENT_FORMATS[ext] : undefined;
}

export function isOllieDocument(file: Pick<AttachmentRef, "name" | "mimeType">) {
  return !!file.name && !!file.mimeType && (documentMime(file.name) === file.mimeType ||
    (file.mimeType === "application/octet-stream" && Object.hasOwn(OFFICE_FORMATS, extension(file.name))));
}

export function attachmentIssue(name: string, policy: AttachmentPolicy) {
  if (policy === "all" || documentMime(name)) return null;
  if (!IMAGE_EXTENSIONS.includes(extension(name))) return "ollieImageTypes";
  return policy === "documents" ? "ollieNoAttachments" : null;
}

// Pasted bitmaps can arrive with no extension, or the name of an image
// that WebKit has re-encoded. Rust verifies the signature against the name.
export function attachmentName(file: Pick<File, "name" | "type">): string {
  const name = file.name || "image";
  const ext = /^image\/(png|jpeg|gif|webp)$/.exec(file.type)?.[1];
  if (!ext || name.toLowerCase().endsWith("." + ext) || (ext === "jpeg" && /\.jpg$/i.test(name))) {
    return name;
  }
  return name + "." + ext;
}

// Check known sizes before reading clipboard data. Only the host knows the
// size of a native path. Publish the whole batch to the draft or none of it.
export async function stageBatch(
  existing: AttachmentRef[],
  sources: AttachmentSource[],
  stage: (source: AttachmentSource) => Promise<AttachmentRef>
): Promise<AttachmentRef[] | null> {
  if (existing.length + sources.length > MAX_ATTACHMENTS) return null;
  let total = existing.reduce((bytes, file) => bytes + file.sizeBytes, 0);
  let known = total;
  for (const source of sources) {
    if (typeof source === "string") continue;
    known += source.size;
    if (source.size > MAX_FILE_BYTES || known > MAX_BATCH_BYTES) return null;
  }
  const files: AttachmentRef[] = [];
  for (const source of sources) {
    const file = await stage(source);
    total += file.sizeBytes;
    if (file.sizeBytes > MAX_FILE_BYTES || total > MAX_BATCH_BYTES) return null;
    files.push(file);
  }
  return files;
}
