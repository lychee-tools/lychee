import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { pdfEngine } from "./pdf-engine.js";
import { limits, PdfError } from "./protocol.js";

export type PdfWork = { sources: Buffer[] } & (
  { mode: "inspect" | "merge" } | { mode: "extract" | "split"; selections: number[][] }
);
export type PdfResult = { counts: number[]; outputs: Buffer[] };
let active = 0;
// Internal seam for exercising deadline and worker failure without busy loops.
export const pdfIo = { worker: (request: PdfWork) => new Worker(pdfEngine, {
  eval: true,
  workerData: { module: fileURLToPath(import.meta.resolve("pdf-lib")), request },
  resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  execArgv: [], env: {}, stdout: true, stderr: true,
}) };

export async function processPdf(request: PdfWork): Promise<PdfResult> {
  if (active >= 2 || request.sources.reduce((total, bytes) => total + bytes.length, 0) > limits.totalBytes) {
    throw new PdfError("INVALID_PDF");
  }
  active++;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    worker = pdfIo.worker(request);
    worker.stdout.resume();
    worker.stderr.resume();
    return await new Promise<PdfResult>((resolve, reject) => {
      const fail = () => reject(new PdfError("INVALID_PDF"));
      timer = setTimeout(fail, limits.timeoutMs);
      worker!.once("error", fail);
      worker!.once("exit", fail);
      worker!.once("message", (value: { failed?: boolean; invalidRequest?: boolean; counts: number[]; outputs: Uint8Array[] }) => {
        if (value?.invalidRequest) { reject(new PdfError("INVALID_REQUEST")); return; }
        if (!value || value.failed || !Array.isArray(value.counts) || !Array.isArray(value.outputs)) { fail(); return; }
        resolve({ counts: value.counts, outputs: value.outputs.map(bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) });
      });
    });
  } catch (error) { throw error instanceof PdfError ? error : new PdfError("INVALID_PDF"); }
  finally {
    clearTimeout(timer);
    try { await worker?.terminate(); } finally { active--; }
  }
}
