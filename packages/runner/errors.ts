import { diagnostic as formatDiagnostic } from "./diagnostic.ts";
import { isProxy } from "node:util/types";
import type { LogPayload, RunnerErrorCode } from "./types.ts";

const messages: Record<RunnerErrorCode, string> = {
  INVALID_ARGUMENT: "Invalid Runner arguments.",
  RUN_BUSY: "The run directory is locked for execution or creation.",
  INVALID_DATA: "Run records are corrupt or invalid.",
  IO_FAILED: "A run record file operation failed.",
  CONTEXT_CLOSED: "The recording context is closed.",
  NOT_FOUND: "The requested resource does not exist.",
};
const instances = new WeakSet<object>();
/** Internal brand check for safe diagnostic projection, including malformed Runner errors. */
export function isRunnerErrorInstance(value: object): boolean { return instances.has(value); }

export type RunnerErrorDetails = { cause?: unknown; jobId?: string; runId?: string; jobStarted?: boolean; conversationId?: string; turnSequence?: number };
function own(value: object, key: string): unknown {
  if (isProxy(value)) return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field && "value" in field ? field.value : undefined;
}
function validIdentity(value: unknown): boolean { return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(?![\s\S])/.test(value); }
export class RunnerError extends Error {
  /** Recognize actual instances without traversing an untrusted prototype chain. */
  static is(value: unknown): value is RunnerError {
    if (!value || typeof value !== "object" || !isRunnerErrorInstance(value)) return false;
    const code = Object.getOwnPropertyDescriptor(value, "code"), phase = Object.getOwnPropertyDescriptor(value, "phase");
    if (!code || !("value" in code) || typeof code.value !== "string" || !Object.hasOwn(messages, code.value)
      || !phase || !("value" in phase) || typeof phase.value !== "string") return false;
    for (const key of ["jobId", "runId", "jobStarted", "conversationId", "turnSequence"]) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (field && !("value" in field)) return false;
    }
    const jobId = own(value, "jobId"), runId = own(value, "runId"), started = own(value, "jobStarted");
    const conversationId = own(value, "conversationId"), turnSequence = own(value, "turnSequence");
    return (jobId === undefined || typeof jobId === "string" && jobId.length <= 128 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?![\s\S])/.test(jobId))
      && (runId === undefined || validIdentity(runId)) && (started === undefined || typeof started === "boolean")
      && (conversationId === undefined || validIdentity(conversationId) && jobId === undefined && runId === undefined && started === undefined)
      && (turnSequence === undefined || conversationId !== undefined && typeof turnSequence === "number" && Number.isSafeInteger(turnSequence) && turnSequence > 0);
  }
  readonly code: RunnerErrorCode;
  readonly phase: string;
  declare readonly jobId?: string;
  declare readonly runId?: string;
  declare readonly jobStarted?: boolean;
  declare readonly conversationId?: string;
  declare readonly turnSequence?: number;
  readonly diagnostic!: LogPayload;
  constructor(code: RunnerErrorCode, phase: string, details: RunnerErrorDetails = {}) {
    super(messages[code], { cause: own(details, "cause") });
    this.name = "RunnerError";
    this.code = code;
    this.phase = phase;
    for (const key of ["jobId", "runId", "jobStarted", "conversationId", "turnSequence"] as const) {
      const value = own(details, key);
      if (value !== undefined) Object.defineProperty(this, key, { value, enumerable: true, writable: true, configurable: true });
    }
    instances.add(this);
    Object.defineProperty(this, "diagnostic", { value: formatDiagnostic(this), enumerable: false, configurable: false, writable: false });
  }
}
export function error(code: RunnerErrorCode, phase: string, cause?: unknown): RunnerError {
  return new RunnerError(code, phase, { cause });
}
/** Preserve the primary failure as well as a later close/unlock/unlink failure. */
export async function withCleanup<T>(operation: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  let failed = false, primary: unknown, result!: T;
  try { result = await operation(); }
  catch (cause) { failed = true; primary = cause; }
  try { await cleanup(); }
  catch (cause) {
    throw failed ? new AggregateError([primary, cause], "The operation and resource cleanup both failed.", { cause: primary }) : cause;
  }
  if (failed) throw primary;
  return result;
}
