/** Public mail data, inferred from business and audit schemas, never SDK account objects. */
import type { Static } from "typebox";
import type { AuditCallback } from "@lychee-tools/contract";
import type {
  gmailSearchRequestSchema, gmailThreadRequestSchema, gmailThreadSummarySchema, gmailMessageSchema,
  gmailSearchResponseSchema, gmailThreadResponseSchema,
  gmailRequestRecordSchema, gmailResponseRecordSchema, gmailFailureSchema, gmailThreadReferenceSchema, gmailMessageReferenceSchema,
} from "./contracts.js";

export type GmailSearchRequest = Static<typeof gmailSearchRequestSchema>;
export type GmailThreadRequest = Static<typeof gmailThreadRequestSchema>;
export type GmailThreadSummary = Static<typeof gmailThreadSummarySchema>;
export type GmailMessage = Static<typeof gmailMessageSchema>;
export interface GmailClient {
  [Symbol.asyncDispose](): Promise<void>;
  search(input: GmailSearchRequest): Promise<Static<typeof gmailSearchResponseSchema>>;
  thread(input: GmailThreadRequest): Promise<Static<typeof gmailThreadResponseSchema>>;
}

export type GmailCredentials = Readonly<{ clientId: string; clientSecret: string; refreshToken: string }>;

export type GmailFailure = Static<typeof gmailFailureSchema>;
export type GmailErrorCode = GmailFailure["error"]["code"];

export type GmailRequestRecord = Static<typeof gmailRequestRecordSchema>;
/** Audit-only references; complete search summaries and message bodies remain in the client return values. */
export type GmailThreadReference = Static<typeof gmailThreadReferenceSchema>;
export type GmailMessageReference = Static<typeof gmailMessageReferenceSchema>;
export type GmailResponseRecord = Static<typeof gmailResponseRecordSchema>;
export type GmailAuditEntry = Readonly<
  | { event: "gmail.request"; payload: GmailRequestRecord }
  | { event: "gmail.response"; payload: GmailResponseRecord }
>;
export type GmailClientOptions = { audit?: AuditCallback<GmailAuditEntry> };
