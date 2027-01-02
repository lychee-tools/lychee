/** Synthetic file metadata interface; tests install explicit clients for any actual reads. */
import type { AuditCallback } from "@lychee-tools/contract";
import { fakeClient } from "./disposable.ts";
export const receiptsClient = { create(_directory: string, _options: { audit?: AuditCallback } = {}) {
  void _options;
  return fakeClient({
    async list(_input: object): Promise<string[]> { void _input; return []; },
    async inspect(_input: { filename: string }): Promise<{ pageCount: number }> { void _input; throw new Error("No synthetic document"); },
    async read(_input: { filename: string; page: string | number }): Promise<{ sourceSha256: string; dataBase64: string }> { void _input; throw new Error("No synthetic document"); },
    async verifyUnchanged(_input: { filename: string; sha256: string }): Promise<boolean> { void _input; return false; },
  });
} };
export function createReceiptsReadService(directory: string) {
  return { description: "Synthetic document lookup", audits: {}, async clientFactory(audit: AuditCallback) { return receiptsClient.create(directory, { audit }); } };
}
