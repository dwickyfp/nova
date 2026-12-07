import type { MyFile } from "./files/api";

export type PendingAttachment = {
  id: string;
  name: string;
  content: string;
  sizeBytes: number;
  mediaType: string;
  /** F4c: picked from My files; what the file holds ("18,240 rows", "3 sheets"). */
  fromMyFiles?: string;
  /** F4/M3: read from this stage under the active role. */
  fromStage?: string;
};

export type SentAttachment = Pick<
  PendingAttachment,
  "name" | "sizeBytes" | "mediaType"
>;

export const MAX_FILES = 3;
export const MAX_TEXT_BYTES = 32_768;
export const MAX_TEXT_TOTAL_BYTES = 65_536;
export const MAX_BINARY_BYTES = 2_097_152;
export const MAX_TOTAL_BYTES = 4_194_304;
export const ACCEPTED_EXTENSIONS = [
  ".txt",
  ".md",
  ".csv",
  ".tsv",
  ".json",
  ".sql",
  ".yaml",
  ".yml",
  ".xml",
  ".log",
  ".py",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".html",
  ".css",
  ".sh",
  ".toml",
  ".pdf",
  ".xlsx",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
];

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function mediaType(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".xlsx")) return XLSX_TYPE;
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (ACCEPTED_EXTENSIONS.some((extension) => lower.endsWith(extension))) {
    return "text/plain";
  }
  throw new Error(`${name}: unsupported file type.`);
}

function base64Data(file: File, onProgress?: (loaded: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    if (onProgress) reader.onprogress = (event) => onProgress(event.loaded);
    reader.onerror = () =>
      reject(new Error(`${file.name}: file could not be read.`));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string" || !result.includes(",")) {
        reject(new Error(`${file.name}: file could not be read.`));
        return;
      }
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * The checks a file passes before it is read or uploaded: a plain name, a
 * supported type and the size limit. Returns the file's media type.
 */
export function checkAttachment(file: File): string {
  if (
    !file.name ||
    file.name.length > 255 ||
    /[\\/]/.test(file.name) ||
    Array.from(file.name).some((character) => character.charCodeAt(0) < 32)
  ) {
    throw new Error("Invalid file name.");
  }
  const type = mediaType(file.name);
  const limit = type === "text/plain" ? MAX_TEXT_BYTES : MAX_BINARY_BYTES;
  if (!file.size) throw new AttachmentRefused(`${file.name}: the file is empty.`, "Empty · not added");
  if (file.size > limit) {
    const label = type === "text/plain" ? "32 KB" : "2 MB";
    throw new AttachmentRefused(`${file.name}: file must be ${label} or smaller.`, `Over ${label} · not added`);
  }
  return type;
}

/** A file the composer keeps as a red card (L3b) instead of attaching it. */
export class AttachmentRefused extends Error {
  constructor(message: string, readonly meta: string) {
    super(message);
  }
}

/** L3b: a file still being read, or one that was not added and why. */
export type FileInProgress =
  | { id: string; name: string; state: "reading"; loaded: number; total: number }
  | { id: string; name: string; state: "refused"; meta: string; message: string; file?: File };

const MB = 1_048_576;
/** "Reading · 0.6 of 1.9 MB" while a file is read. */
export function readingMeta(loaded: number, total: number): string {
  const unit = total >= MB ? MB : 1024;
  const suffix = total >= MB ? "MB" : "KB";
  const fmt = (n: number) => (n / unit).toFixed(1).replace(/\.0$/, "");
  return `Reading · ${fmt(loaded)} of ${fmt(total)} ${suffix}`;
}

export async function readAttachment(file: File, onProgress?: (loaded: number) => void): Promise<PendingAttachment> {
  const type = checkAttachment(file);
  let content: string;
  if (type === "text/plain") {
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      );
    } catch {
      throw new Error(`${file.name}: file must be UTF-8 text.`);
    }
    if (!content || content.includes("\0")) {
      throw new Error(`${file.name}: file must contain UTF-8 text.`);
    }
  } else {
    content = await base64Data(file, onProgress);
  }
  return {
    id: crypto.randomUUID(),
    name: file.name,
    content,
    sizeBytes: file.size,
    mediaType: type,
  };
}

const count = (n: number, one: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : `${one}s`}`;

/** F4c: what a My files file holds, for its card ("18,240 rows", "3 sheets", "14 pages"); empty when unknown. */
export function myFileContents(file: Pick<MyFile, "rows" | "sheets" | "pages">): string {
  if (file.sheets && file.sheets > 1) return count(file.sheets, "sheet");
  if (file.rows !== null && file.rows !== undefined) return count(file.rows, "row");
  if (file.pages) return count(file.pages, "page");
  return "";
}
