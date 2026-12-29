import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import test from "node:test";
import ts from "typescript";

function typecheck(code: string) {
  const file = resolve(import.meta.dirname, "../__contract_typecheck__.ts");
  const options: ts.CompilerOptions = { noEmit: true, strict: true, skipLibCheck: false, types: ["node"], target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, esModuleInterop: true };
  const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => name === file ? ts.createSourceFile(file, code, version, true) : original(name, version, ...rest);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([file], options, host));
  assert.equal(diagnostics.length, 0, diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
}

test("public client binds one mailbox and returns plain arrays without transport or account options", () => {
  typecheck(/* ts-fixture: .. */ `
import { createGmailService, GmailError, GmailAuditError } from '@lychee-tools/service-gmail';
import type { GmailAuditEntry, GmailClient, GmailMessage, GmailThreadSummary, GmailErrorCode,
  GmailFailure, GmailThreadReference, GmailMessageReference } from '@lychee-tools/service-gmail';
import { createAuditScope, createClient, type AuditCallback, type AuditEntryOf } from '@lychee-tools/contract';
const record = async (entry: GmailAuditEntry) => {
  const { event, payload: record } = entry;
  if (event === 'gmail.request') {
    if (record.operation === 'search') record.request.query.toUpperCase(); else record.request.threadId.toUpperCase();
  } else {
    if (record.response.status === 'failed') {
      const failure: GmailFailure = record.response;
      failure.error.code satisfies GmailErrorCode;
      failure.error.code = 'READ_FAILED';
      // @ts-expect-error Audit-hook failures are not mailbox read failures.
      failure.error.code = 'AUDIT_FAILED';
    }
    if (record.operation === 'search' && record.response.status === 'completed') {
      const ref: GmailThreadReference = record.response.result[0];
      ref.threadId.toUpperCase(); ref.subjects.push('original subject');
      // @ts-expect-error Derived links are not persisted.
      record.response.result[0].url;
      // @ts-expect-error Search audit contains references, not body snippets.
      record.response.result[0].snippet;
      // @ts-expect-error Search dates belong to the return value, not the audit.
      record.response.result[0].date;
    }
    if (record.operation === 'thread' && record.response.status === 'completed') {
      const ref: GmailMessageReference = record.response.result[0];
      ref.messageId.toUpperCase(); ref.threadId.toUpperCase();
      ref.subject = 'original subject';
      // @ts-expect-error Derived links are not persisted.
      record.response.result[0].url;
      // @ts-expect-error Complete bodies stay in client return values.
      record.response.result[0].text;
      // @ts-expect-error Sender, recipient and date stay in client return values.
      record.response.result[0].from;
    }
  }
};
const credentials = { clientId: 'client', clientSecret: 'secret', refreshToken: 'refresh' };
const service = createGmailService({ credentials });
type DeclaredEntry = AuditEntryOf<typeof service.audits>;
type ClientAuditEntry = Parameters<Parameters<typeof service.clientFactory>[0]>[0];
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
true satisfies Same<GmailAuditEntry, DeclaredEntry>;
true satisfies Same<GmailAuditEntry, ClientAuditEntry>;
// @ts-expect-error Bare functions are not author audit callbacks.
const bare: AuditCallback<GmailAuditEntry> = record;
await using scope = createAuditScope({ record: (_source, entry) => record(entry as GmailAuditEntry) });
await using managed = await createClient({ service, scope, source: 'mailbox' });
const client: GmailClient = managed;
const audit = scope.createAudit('raw');
audit.signal satisfies AbortSignal;
// @ts-expect-error ACK-fault signal is read-only.
audit.signal = new AbortController().signal;
await service.clientFactory(Object.assign(async (callbackEntry: ClientAuditEntry) => {
  if (callbackEntry.event === 'gmail.request' && callbackEntry.payload.operation === 'search') {
    callbackEntry.payload.request.query.toUpperCase();
    // @ts-expect-error Request records have no response.
    callbackEntry.payload.response;
  }
}, { signal: audit.signal }));
// @ts-expect-error Hosts no longer acquire clients through the Service.
service.createClient(record);
const threads: GmailThreadSummary[] = await client.search({ query: 'query' });
const messages: GmailMessage[] = await client.thread({ threadId: 'id' });
const fake: GmailClient = { search: async ({ query }) => [], thread: async ({ threadId }) => [] };
// @ts-expect-error GmailClientOptions described the removed bare-callback acquisition path.
import type { GmailClientOptions } from '@lychee-tools/service-gmail';
// @ts-expect-error The business API has no string signature.
client.search('query');
// @ts-expect-error The business API has no string signature.
client.thread('id');
// @ts-expect-error The model cannot choose an account.
client.search({ query: 'query', account: 'other@example.test' });
// @ts-expect-error Credentials are required.
createGmailService();
// @ts-expect-error The old factory is not public.
import { createGmailClient } from '@lychee-tools/service-gmail';
// @ts-expect-error Account is not a service option.
createGmailService({ credentials, account: 'fixture@example.test' });
declare const fault: GmailAuditError;
fault.phase satisfies 'beforeRequest' | 'afterResponse'; fault.record.callId;
// @ts-expect-error There are no caller transport or timeout options.
createGmailService({ credentials, fetch });
// @ts-expect-error Token refresh belongs to the library.
createGmailService({ credentials, getAccessToken: async () => 'token' });
// @ts-expect-error The audit has no account.
fault.record.account;
// @ts-expect-error Account is already bound.
client.search('other@example.test', 'query');
// @ts-expect-error read operations remain asynchronous.
const syncThreads: GmailThreadSummary[] = client.search({ query: 'query' });
// @ts-expect-error Account is already bound.
client.thread('other@example.test', 'thread-id');
// @ts-expect-error A bound client does not enumerate other accounts.
client.accounts();
// @ts-expect-error Complete data or an error, not partial-body flags.
messages[0].issues;
// @ts-expect-error Materials persistence belongs to the task.
messages[0].body_file;
// @ts-expect-error Search returns an array, not the caller's query again.
threads.query;
// @ts-expect-error Credentials stay internal.
client.oauth2;
// @ts-expect-error Transport types are internal.
import type { MailTransport } from '@lychee-tools/service-gmail';
`);
});

test("the service does not discover credentials or write to local storage or logs", async () => {
  const root = resolve(import.meta.dirname, "..");
  for (const name of await readdir(root)) {
    if (!name.endsWith(".ts")) continue;
    const content = await readFile(join(root, name), "utf8");
    assert.doesNotMatch(content, /node:(?:fs\b|child_process)|console\.|process\.(?:env|stdout|stderr|umask)/);
  }
});
