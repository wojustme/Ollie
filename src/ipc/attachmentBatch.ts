import type { AttachmentRef } from "./types";

export const MAX_ATTACHMENTS = 8;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_BYTES = 12 * 1024 * 1024;
export type AttachmentSource = string | File;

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
