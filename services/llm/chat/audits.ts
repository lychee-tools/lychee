import type { AuditEvents } from "@lychee-tools/contract";
import { auditTimeoutSchema, elapsedMsSchema, freezeAuditSchema, llmErrorSchema } from "../contracts.ts";
import { maxTimeoutMs } from "../limits.ts";
import { tokenUsageSchema } from "../usage.ts";

const callId = { type: "string", minLength: 1,
  description: "Service-generated call identifier (a UUID for live calls), shared by request and response; not a model tool call ID." } as const;
const sha256 = { type: "string", minLength: 64, maxLength: 64, pattern: "^[0-9a-f]{64}$" } as const;
const responseFields = { callId, elapsedMs: elapsedMsSchema, tokenUsage: tokenUsageSchema };
const responseRequired = ["callId", "elapsedMs", "status"] as const;

export const chatAudits = {
  "chat.request": {
    description: "A chat call was admitted and its compact request evidence prepared. Acknowledgement gates model work; the record is not proof of submission or billing.",
    payloadSchema: {
      type: "object", additionalProperties: false,
      required: ["callId", "provider", "model", "timeoutMs", "instructionsSha256", "toolsSha256"],
      properties: {
        callId,
        provider: { type: "string", minLength: 1, description: "Configured provider identity." },
        model: { type: "string", minLength: 1, description: "Configured model identity." },
        timeoutMs: { ...auditTimeoutSchema, minimum: 1, maximum: maxTimeoutMs },
        instructionsSha256: { ...sha256, description: "SHA-256 of the exact prepared instructions in UTF-8, encoded in lowercase hexadecimal." },
        toolsSha256: { ...sha256, description: "SHA-256 of the complete prepared tool declaration array in canonical UTF-8 JSON, encoded in lowercase hexadecimal." },
      },
    },
  },
  "chat.response": {
    description: "The known chat outcome and any observed usage. Local rejection or pre-cancellation can leave only this response. Cancellation is recorded as cancelled, even though the caller receives failed. A missing response is not evidence of no effect.",
    payloadSchema: { anyOf: [
      { type: "object", additionalProperties: false, required: responseRequired, properties: {
        ...responseFields, status: { enum: ["completed", "cancelled"] }, error: false,
      } },
      { type: "object", additionalProperties: false, required: [...responseRequired, "error"], properties: {
        ...responseFields, status: { enum: ["failed", "refused", "incomplete"] }, error: llmErrorSchema,
      } },
    ] },
  },
} as const satisfies AuditEvents;
freezeAuditSchema(chatAudits);
