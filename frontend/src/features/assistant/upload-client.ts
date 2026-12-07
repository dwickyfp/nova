import { apiBase, authHeaders, errorDetail } from "@/lib/api-client";

/** What the server kept for one uploaded file (A7). */
export type UploadedAttachment = {
  upload_id: string;
  name: string;
  media_type: string;
  size_bytes: number;
};

/**
 * Upload one file for the next Astro message, reporting progress (A7).
 *
 * `XMLHttpRequest` rather than `fetch`: only it reports upload progress. The
 * server checks the file with the message's own rules and keeps it, encrypted,
 * until the message that names its `upload_id` is sent.
 */
export function uploadAttachment(
  file: File,
  { onProgress, signal }: { onProgress?: (share: number) => void; signal?: AbortSignal } = {},
): Promise<UploadedAttachment> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", `${apiBase()}/assistant/attachments`);
    for (const [name, value] of Object.entries(authHeaders())) request.setRequestHeader(name, value);
    request.responseType = "json";
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
    };
    request.onload = () => {
      const body = request.response as { detail?: unknown } | UploadedAttachment | null;
      if (request.status >= 200 && request.status < 300 && body && "upload_id" in body) {
        onProgress?.(1);
        resolve(body);
        return;
      }
      if (request.status === 401) {
        reject(new Error("Session expired"));
        return;
      }
      const detail = body && "detail" in body ? body.detail : undefined;
      reject(new Error(errorDetail(detail, `${file.name} could not be uploaded.`)));
    };
    request.onerror = () => reject(new Error(`${file.name} could not be uploaded. Check your connection.`));
    request.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
    signal?.addEventListener("abort", () => request.abort(), { once: true });
    const form = new FormData();
    form.append("file", file, file.name);
    request.send(form);
  });
}
