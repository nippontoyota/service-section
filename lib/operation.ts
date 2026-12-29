import type { UploadFile } from "./upload-queue";
import { readApiResponse } from "./api-response";

// Client-only feedback; these outcomes never change API or database contracts.
export type OperationState = {
  outcome: "pending" | "success" | "failure";
  text: string;
  // Inline messages stay in a small card at the top of the page or open form.
  display?: "fullscreen" | "inline";
  detail?: string;
  completed?: number;
  total?: number;
  files?: OperationFile[];
};
// `since` is when the file entered its current state.
export type OperationFile = Pick<UploadFile, "id" | "name" | "state" | "progress"> & { since?: number };

// How far a batch of PDFs has come, 0 to 100. Sending is measured. The server does not report how far
// reading has come, so that part is an estimate: it slows down and stops short of the end until the
// answer arrives. PDFs take about 8 seconds in all (835 uploads, December 2026).
const SENT = 20, READ = 95, READING_PACE = 5000;
function filePercent(file: OperationFile, now: number) {
  if (file.state === "ready" || file.state === "failed") return 100;
  if (file.state === "uploading") return Math.min(100, Math.max(0, file.progress)) / 100 * SENT;
  if (file.state === "reading") return SENT + (READ - SENT) * (1 - Math.exp(-Math.max(0, now - (file.since ?? now)) / READING_PACE));
  return 0;
}
export function uploadPercent(files: OperationFile[], now: number) {
  if (!files.length) return 0;
  // 100% is shown only once the whole operation has finished.
  return Math.min(99, files.reduce((sum, file) => sum + filePercent(file, now), 0) / files.length);
}

export class RequestTimeoutError extends Error {
  constructor(public readonly write: boolean) {
    super(write
      ? "The request timed out. Its result is uncertain. Refresh status before retrying; do not submit again yet."
      : "The request timed out. Please retry.");
    this.name = "RequestTimeoutError";
  }
}

export async function boundedRequest<T>(task: (signal: AbortSignal) => Promise<T>, write = false, timeout = 120_000): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      task(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new RequestTimeoutError(write));
          controller.abort();
        }, timeout);
      }),
    ]);
  } finally { clearTimeout(timer!); }
}

export function requestJson(url: string, init: RequestInit = {}, write = init.method === "POST") {
  return boundedRequest(async signal => readApiResponse(await fetch(url, { ...init, signal })), write);
}
