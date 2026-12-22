import type { AuditEvents } from "@lychee-tools/contract";
import { gmailRequestRecordSchema, gmailResponseRecordSchema } from "./contracts.js";

export const gmailAudits = {
  "gmail.request": {
    description: "A logical Gmail read accepted valid input, before token exchange or mailbox I/O for this call. "
      + "The operation identifies a search with the literal query or a thread read with the literal threadId. "
      + "Use callId and operation to match its response within the same Service source. "
      + "Acknowledgement gates external work; a request without a response does not tell whether the read took place.",
    payloadSchema: gmailRequestRecordSchema,
  },
  "gmail.response": {
    description: "The outcome of a logical Gmail read, recorded before returning a result or rejecting with a read error. "
      + "It shares callId and operation with the request if one was emitted; invalid input can produce a response alone. "
      + "A completed search records thread references (threadId, messageCount, subjects); an empty result means no matches. "
      + "A completed thread read records message references (messageId, threadId, subject). "
      + "A failed response records only a safe error code and message, not a result or partial results. "
      + "metadata.elapsedMs measures the call in milliseconds through outcome capture, including any request acknowledgement and retry waits, "
      + "but not response acknowledgement. Attempts and retry counts are not recorded. AUDIT_FAILED is a callback failure, not a recorded read error.",
    payloadSchema: gmailResponseRecordSchema,
  },
} as const satisfies AuditEvents;
Object.freeze(gmailAudits);
for (const event of Object.values(gmailAudits)) Object.freeze(event);
