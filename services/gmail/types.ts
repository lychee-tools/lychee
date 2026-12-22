/** Public mail data, inferred from business and audit schemas, never SDK account objects. */
import type { AuditCallback, SchemaValue } from "@lychee-tools/contract";
import type {
  gmailSearchRequestSchema, gmailThreadRequestSchema, gmailThreadSummarySchema, gmailMessageSchema,
  gmailSearchResponseSchema, gmailThreadResponseSchema,
  gmailRequestRecordSchema, gmailResponseRecordSchema, gmailFailureSchema, gmailThreadReferenceSchema, gmailMessageReferenceSchema,
} from "./contracts.js";
import type { gmailAudits } from "./audit-events.js";

export type GmailSearchRequest = SchemaValue<typeof gmailSearchRequestSchema>;
export type GmailThreadRequest = SchemaValue<typeof gmailThreadRequestSchema>;
export type GmailThreadSummary = SchemaValue<typeof gmailThreadSummarySchema>;
export type GmailMessage = SchemaValue<typeof gmailMessageSchema>;
export interface GmailClient {
  [Symbol.asyncDispose](): Promise<void>;
  search(input: GmailSearchRequest): Promise<SchemaValue<typeof gmailSearchResponseSchema>>;
  thread(input: GmailThreadRequest): Promise<SchemaValue<typeof gmailThreadResponseSchema>>;
}

export type GmailCredentials = Readonly<{ clientId: string; clientSecret: string; refreshToken: string }>;

export type GmailFailure = SchemaValue<typeof gmailFailureSchema>;
export type GmailErrorCode = GmailFailure["error"]["code"];

export type GmailRequestRecord = SchemaValue<typeof gmailRequestRecordSchema>;
/** Audit-only references; complete search summaries and message bodies remain in the client return values. */
export type GmailThreadReference = SchemaValue<typeof gmailThreadReferenceSchema>;
export type GmailMessageReference = SchemaValue<typeof gmailMessageReferenceSchema>;
export type GmailResponseRecord = SchemaValue<typeof gmailResponseRecordSchema>;
// Use SchemaValue so consumers' declarations work with the supported Contract peer floor.
type GmailAudits = typeof gmailAudits;
export type GmailAuditEntry = {
  [Event in keyof GmailAudits]: Readonly<{ event: Event; payload: SchemaValue<GmailAudits[Event]["payloadSchema"]> }>;
}[keyof GmailAudits];
export type GmailClientOptions = { audit?: AuditCallback<GmailAuditEntry> };
