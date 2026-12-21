/** Server-only public entry. One Service binds one mailbox's OAuth credentials. */
export { GmailError, GmailAuditError } from "./errors.js";
export type * from "./types.js";
export { createGmailService, type GmailService } from "./service.js";
export * from "./contracts.js";
