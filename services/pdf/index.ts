import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { defineService, type AuditCallback, type AuditEntryOf } from "@lychee-tools/contract";
import { audits, type PdfAuditEntry } from "./audit.js";
import { argument } from "./capture.js";
import { fileAccess, pdfError, resolveDirectory } from "./files.js";
import { processPdf } from "./pdf.js";
import { preflight, publish } from "./publish.js";
import { checkPath, checkSource, formatTime, operations, PdfError, request, selectPages,
  type PdfClient, type PdfEffects, type PdfPath, type WriteOperation } from "./protocol.js";
import { summarizePdfAudit } from "./summarize-audit.js";

export { PdfError } from "./protocol.js";
export { summarizePdfAudit, type PdfAuditSummary } from "./summarize-audit.js";
export type { PdfClient, PdfEffects, PdfErrorCode, PdfPath, PdfRequest } from "./protocol.js";

export type { PdfAuditEntry } from "./audit.js";

type Facts<P> = P extends { callId: string } ? Omit<P, "callId"> : never;
type AuditRequest = Facts<Extract<PdfAuditEntry, { event: "pdf.request" }>["payload"]>;
type AuditResponse = Extract<PdfAuditEntry, { event: "pdf.response" }>["payload"];
type ReadCompleted = Facts<Extract<AuditResponse, { status: "completed"; operation: "countPages" | "read" }>>;
type WriteRequest = Extract<AuditRequest, { operation: WriteOperation }>;
type AuditedCall<T> =
  | { input: Exclude<AuditRequest, WriteRequest>; project: (value: T) => ReadCompleted; effects?: never }
  | { input: WriteRequest; effects: PdfEffects };

function withEffects(error: PdfError, effects: PdfEffects | undefined) {
  if (effects) {
    const snapshot = structuredClone(effects);
    for (const output of snapshot.created) Object.freeze(output);
    Object.freeze(snapshot.created);
    Object.freeze(snapshot.uncertain);
    Object.defineProperty(error, "effects", { value: Object.freeze(snapshot) });
    error.message = describeEffects(error.message, effects);
  }
  return error;
}

function describeEffects(message: string, effects: PdfEffects): string {
  const groups: [string, string[]][] = [
    ["Created", effects.created.map(item => item.path)], ["Uncertain", effects.uncertain],
  ];
  const counts = groups.filter(([, paths]) => paths.length > 0).map(([label, paths]) => ({
    count: `${label}: ${paths.length}`, paths,
  }));
  if (!counts.length) return message;
  const hint = effects.uncertain.length ? " Check uncertain outputs before retrying." : "";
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

type PdfService = {
  readonly description: string;
  readonly operations: typeof operations;
  readonly audits: typeof audits;
  readonly createClient: (audit: AuditCallback<PdfAuditEntry>) => Promise<PdfClient>;
  readonly summarizeAudit: typeof summarizePdfAudit;
};

export function createPdfService(root: string): PdfService {
  argument(typeof root === "string" && posix.isAbsolute(root) && root.isWellFormed() && !root.includes("\0"));
  if (process.platform !== "darwin" && process.platform !== "linux") throw new PdfError("UNSUPPORTED_PLATFORM");
  const { path, identity } = resolveDirectory(root);
  const files = fileAccess(path, identity);
  return defineService({
    description: "Validate PDFs, read their bytes, or create new PDFs from their pages under a host-selected directory.",
    operations,
    audits,
    summarizeAudit: summarizePdfAudit,
    async createClient(audit: AuditCallback<AuditEntryOf<typeof audits>>): Promise<PdfClient> {
      async function run<T>(call: AuditedCall<T>, work: () => Promise<T>): Promise<T> {
        const callId = randomUUID();
        try { await audit({ event: "pdf.request", payload: { callId, ...structuredClone(call.input) } }); }
        catch { throw withEffects(new PdfError("AUDIT_REQUEST_FAILED"), call.effects); }
        let result: { ok: true; value: T } | { ok: false; error: PdfError };
        try { result = { ok: true, value: await work() }; }
        catch (error) { result = { ok: false, error: pdfError(error) }; }
        try {
          const payload: AuditResponse = call.effects
            ? { callId, operation: call.input.operation, effects: structuredClone(call.effects),
              ...(result.ok ? { status: "completed" } : { status: "failed", code: result.error.code }) }
            : result.ok ? { callId, ...call.project(result.value) }
              : { callId, operation: call.input.operation, status: "failed", code: result.error.code };
          await audit({ event: "pdf.response", payload });
        } catch { throw withEffects(new PdfError("AUDIT_RESPONSE_FAILED"), call.effects); }
        if (!result.ok) throw withEffects(result.error, call.effects);
        return result.value;
      }
      async function write(input: WriteRequest, refs: PdfPath[], destinations: string[], selections?: number[][]) {
        const { operation } = input;
        for (const ref of refs) checkSource(ref);
        for (const destination of destinations) checkPath(destination);
        argument(new Set(refs.map(ref => ref.path)).size === refs.length);
        const effects: PdfEffects = { created: [], uncertain: [] };
        return run({ input, effects }, async () => {
          const selected = await files.sources(refs);
          const targets = await preflight(files, destinations);
          const sources: Buffer[] = [];
          for (const material of selected) sources.push((await files.read(material, false)).bytes);
          const { outputs } = await processPdf(operation === "merge"
            ? { mode: operation, sources }
            : { mode: operation, sources, selections: selections! });
          return publish(files, targets, outputs, selected, effects);
        });
      }
      return {
        async countPages(value) {
          const input = request("countPages", value);
          checkPath(input.path);
          return run({
            input: { operation: "countPages", request: input },
            project: ({ totalPages, ctime }) => ({ operation: "countPages", status: "completed", totalPages, ctime }),
          }, async () => {
            const material = await files.read(await files.select(input.path), true);
            const { counts: [totalPages] } = await processPdf({ mode: "inspect", sources: [material.bytes] });
            return { totalPages, ctime: formatTime(material.stat.ctimeNs) };
          });
        },
        async read(value) {
          const input = request("read", value);
          checkPath(input.path);
          const selected = input.pages === undefined ? undefined : selectPages(input.pages);
          return run({
            input: { operation: "read", request: input },
            project: ({ ctime }) => ({ operation: "read", status: "completed", ctime }),
          }, async () => {
            const material = await files.read(await files.select(input.path), true);
            const sources = [material.bytes];
            const { outputs } = await processPdf(selected ? { mode: "extract", sources, selections: [selected] } : { mode: "inspect", sources });
            return { data: (selected ? outputs[0] : material.bytes).toString("base64"), ctime: formatTime(material.stat.ctimeNs) };
          });
        },
        async split(value) {
          const input = request("split", value);
          const selections = input.parts.map(part => selectPages(part.pages));
          argument(new Set(selections.flat()).size === selections.flat().length);
          return write({ operation: "split", request: input }, [input.source], input.parts.map(part => part.destination), selections);
        },
        async extract(value) {
          const input = request("extract", value);
          return (await write({ operation: "extract", request: input }, [input.source], [input.destination], [selectPages(input.pages)]))[0];
        },
        async merge(value) {
          const input = request("merge", value);
          return (await write({ operation: "merge", request: input }, input.sources, [input.destination]))[0];
        },
      };
    },
  });
}
