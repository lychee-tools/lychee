import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { defineService, type AuditCallback, type JsonValue } from "@lychee-tools/contract";
import { argument } from "./capture.js";
import { fileAccess, pdfError, resolveDirectory } from "./files.js";
import { processPdf } from "./pdf.js";
import { preflight, publish, type PdfPublication, type PdfWriteOutcome } from "./publish.js";
import { checkPath, checkSource, formatTime, operations, PdfError, request, selectPages,
  type Operation, type PdfClient, type PdfErrorCode, type PdfPath, type PdfRequest, type WriteOperation } from "./protocol.js";

export { PdfError } from "./protocol.js";
export type { PdfClient, PdfErrorCode, PdfPath, PdfRequest } from "./protocol.js";
export type { PdfWriteOutcome } from "./publish.js";

type AuditIdentity = { callId: string; operation: Operation };
type Request = PdfRequest<Operation>;
export type PdfAuditEntry =
  | { event: "pdf.request"; payload: AuditIdentity & { request: Request } }
  | { event: "pdf.response"; payload: AuditIdentity & { writeOutcome?: PdfWriteOutcome } & (
    { status: "completed"; ctime?: string; totalPages?: number } | { status: "failed"; code: PdfErrorCode }
  ) };

const failures = new WeakMap<object, { name: string; message: string; code: PdfErrorCode; writeOutcome: PdfWriteOutcome }>();
function withOutcome(error: PdfError, publication: PdfPublication | undefined) {
  if (publication) {
    const { outcome, stagingAttempted } = publication;
    // Keep the programmatic snapshot separate from the human-readable summary.
    failures.set(error, { name: error.name, message: error.message, code: error.code, writeOutcome: structuredClone(outcome) });
    if (stagingAttempted) error.message = summarizeWriteOutcome(error.message, outcome);
  }
  return error;
}

function summarizeWriteOutcome(message: string, outcome: PdfWriteOutcome): string {
  const groups: [string, string[]][] = [
    ["Published", outcome.published.map(item => item.path)], ["Uncertain", outcome.uncertain],
    ["Not published by this call", outcome.notPublished],
  ];
  const counts = groups.filter(([, paths]) => paths.length > 0).map(([label, paths]) => ({
    count: `${label}: ${paths.length}`, paths,
  }));
  if (!counts.length) return message;
  const hint = outcome.uncertain.length ? " Check uncertain outputs before retrying." : "";
  // Reserve the counts, punctuation and retry hint before adding names within Runner's UTF-16 limit.
  const budget = Math.floor((1024 - message.length - hint.length -
    counts.reduce((size, { count }) => size + count.length + 2, 0)) / counts.length);
  for (const { count, paths } of counts) {
    let names = "", preview = "";
    for (const [index, path] of paths.entries()) {
      if (path.length > budget) break;
      const next = names ? `${names}, ${JSON.stringify(path)}` : JSON.stringify(path);
      const more = paths.length - index - 1;
      const detail = ` (${next}${more ? ` and ${more} more` : ""})`;
      if (detail.length > budget) break;
      names = next;
      preview = detail;
    }
    message += ` ${count}${preview}.`;
  }
  return message + hint;
}

/** Inspect write evidence associated with a PDF write error from a programmatic client. */
export function capturePdfWriteFailure(cause: unknown) {
  if (cause === null || typeof cause !== "object") return undefined;
  const evidence = failures.get(cause);
  if (!evidence) return undefined;
  const result = structuredClone(evidence) satisfies Record<string, JsonValue>;
  return { result, retainIfRecordingFailed: Boolean(result.writeOutcome.published.length || result.writeOutcome.uncertain.length) };
}

export function createPdfService(root: string) {
  argument(typeof root === "string" && posix.isAbsolute(root) && root.isWellFormed() && !root.includes("\0"));
  if (process.platform !== "darwin" && process.platform !== "linux") throw new PdfError("UNSUPPORTED_PLATFORM");
  const { path, identity } = resolveDirectory(root);
  const files = fileAccess(path, identity);
  return defineService({
    description: "Validate PDFs, read their bytes, or create new PDFs from their pages under a host-selected directory.",
    operations,
    async createClient(audit: AuditCallback<PdfAuditEntry>): Promise<PdfClient> {
      async function run<T>(operation: Operation, input: Request, work: () => Promise<T>,
        publication?: PdfPublication, project?: (value: T) => { ctime: string; totalPages?: number }): Promise<T> {
        const identity = { callId: randomUUID(), operation };
        try { await audit({ event: "pdf.request", payload: { ...identity, request: structuredClone(input) } }); }
        catch { throw withOutcome(new PdfError("AUDIT_REQUEST_FAILED"), publication); }
        const outcome = publication?.outcome;
        let result: { ok: true; value: T } | { ok: false; error: PdfError };
        try { result = { ok: true, value: await work() }; }
        catch (error) { result = { ok: false, error: pdfError(error) }; }
        try {
          await audit({ event: "pdf.response", payload: {
            ...identity, ...(outcome ? { writeOutcome: structuredClone(outcome) } : {}),
            ...(result.ok ? { status: "completed", ...project?.(result.value) } : { status: "failed", code: result.error.code }),
          } });
        } catch { throw withOutcome(new PdfError("AUDIT_RESPONSE_FAILED"), publication); }
        if (!result.ok) throw withOutcome(result.error, publication);
        return result.value;
      }
      async function write(operation: WriteOperation, input: PdfRequest<WriteOperation>, refs: PdfPath[], destinations: string[], selections?: number[][]) {
        for (const ref of refs) checkSource(ref);
        for (const destination of destinations) checkPath(destination);
        argument(new Set(refs.map(ref => ref.path)).size === refs.length);
        const publication: PdfPublication = {
          outcome: { published: [], uncertain: [], notPublished: [...destinations] }, stagingAttempted: false,
        };
        return run(operation, input, async () => {
          const selected = await files.sources(refs);
          const targets = await preflight(files, destinations);
          const sources: Buffer[] = [];
          for (const material of selected) sources.push((await files.read(material, false)).bytes);
          const { outputs } = await processPdf(operation === "merge"
            ? { mode: operation, sources }
            : { mode: operation, sources, selections: selections! });
          return publish(files, targets, outputs, selected, publication);
        }, publication);
      }
      return {
        async countPages(value) {
          const input = request("countPages", value);
          checkPath(input.path);
          return run("countPages", input, async () => {
            const material = await files.read(await files.select(input.path), true);
            const { counts: [totalPages] } = await processPdf({ mode: "inspect", sources: [material.bytes] });
            return { totalPages, ctime: formatTime(material.stat.ctimeNs) };
          }, undefined, result => result);
        },
        async read(value) {
          const input = request("read", value);
          checkPath(input.path);
          const selected = input.pages === undefined ? undefined : selectPages(input.pages);
          return run("read", input, async () => {
            const material = await files.read(await files.select(input.path), true);
            const sources = [material.bytes];
            const { outputs } = await processPdf(selected ? { mode: "extract", sources, selections: [selected] } : { mode: "inspect", sources });
            return { data: (selected ? outputs[0] : material.bytes).toString("base64"), ctime: formatTime(material.stat.ctimeNs) };
          }, undefined, ({ ctime }) => ({ ctime }));
        },
        async split(value) {
          const input = request("split", value);
          const selections = input.parts.map(part => selectPages(part.pages));
          argument(new Set(selections.flat()).size === selections.flat().length);
          return write("split", input, [input.source], input.parts.map(part => part.destination), selections);
        },
        async extract(value) {
          const input = request("extract", value);
          return (await write("extract", input, [input.source], [input.destination], [selectPages(input.pages)]))[0];
        },
        async merge(value) {
          const input = request("merge", value);
          return (await write("merge", input, input.sources, [input.destination]))[0];
        },
      };
    },
  });
}
