import type { GmailErrorCode, GmailRequestRecord, GmailResponseRecord } from "./types.js";

const messages: Record<GmailErrorCode, string> = {
  INVALID_REQUEST: "Gmail arguments are missing or invalid.",
  CONFIGURATION: "The configured Gmail account or credentials are unavailable. Check the host configuration.",
  INVALID_RESPONSE: "The Gmail response has an invalid structure, identity, or pagination field.",
  READ_FAILED: "The Gmail read failed or the complete message body could not be extracted.",
};

/** Only fixed diagnostics cross the public boundary; upstream exceptions can contain tokens. */
export class GmailError extends Error {
  readonly code: GmailErrorCode;
  constructor(code: GmailErrorCode) {
    super(messages[code]);
    this.name = "GmailError";
    this.code = code;
  }
}

export function fail(code: GmailErrorCode): never { throw new GmailError(code); }

/** Hook failures retain a private, unchanged record and never trigger a mailbox retry. */
export class GmailAuditError extends Error {
  readonly code = "AUDIT_FAILED";
  readonly phase: "beforeRequest" | "afterResponse";
  readonly record: GmailRequestRecord | GmailResponseRecord;
  constructor(phase: GmailAuditError["phase"], cause: unknown, record: GmailAuditError["record"]) {
    super("Gmail audit acknowledgement failed. Check the records for this call.", { cause });
    this.name = "GmailAuditError";
    this.phase = phase;
    this.record = structuredClone(record);
  }
}
