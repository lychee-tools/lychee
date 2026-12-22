import type { JSONSchema7 } from "json-schema";
import { fakeClient as withFakeLifecycle } from "../fixtures/disposable.ts";
import { recordView, type TestRecord } from "../record-view.ts";
/** Offline conversation fixtures: synthetic model decisions, private directories and deterministic audit records. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import type { LlmClient, LlmClientOptions, LlmRequestRecord, LlmResponseRecord } from "../fixtures/llm.ts";
import { createHash } from "node:crypto";
import { chatToolsSha256, type FixtureChatAuditEntry } from "../fixtures/chat.ts";
import type { ChatRequest, JsonValue } from "@lychee-tools/contract";
import type { JsonSchemaObject } from "@lychee-tools/contract";
import { chatTesting, createChatService } from "../fixtures/chat.ts";
import { createLedgerService } from "../fixtures/ledger.ts";
import { createStorageService } from "../fixtures/storage.ts";
import { createReceiptsReadService } from "../fixtures/receipts.ts";
import { createGmailService } from "../fixtures/gmail.ts";
import { createLlmService } from "../fixtures/llm.ts";
import { summarizeLlmAudit, summarizeChatAudit, summarizeStorageAudit } from "../fixtures/usage.ts";
import type { ServiceDefinitions, ConversationRecord as RunRecord } from "../../index.ts";

import { fixtureOutput, transcript, type ScenarioReply, type ScenarioRequest } from "../fixtures/chat-translation.ts";
import { LlmAuditError } from "../fixtures/llm.ts";
import { createConversationRunner as createRunner, type ConversationRunner, type ConversationRunnerOptions as RunnerOptions, type ToolDecision, RunnerError } from "../../index.ts";
import { captureServices } from "../../service-definitions.ts";
import { ConversationState } from "../../conversation/state.ts";
import { ConversationExecution } from "../../conversation/execute.ts";
import { captureDecisionCommand } from "../../conversation/decision.ts";
import { argument, nonempty, properties, assertRunId } from "../../value.ts";
import { llmClient } from "../fixtures/services.ts";
import { conversationTesting } from "../../conversation/runner.ts";

export const answer = (message = "Synthetic answer"): ScenarioReply => ({ status: "completed", output: [{ type: "assistant.message", message }] });
export const requestTool = (callId: string, name: string): ScenarioReply => ({
  status: "completed", output: [{ type: "tool.request", callId, data: { name, arguments: {} } }],
});
export const codeArguments = (code: string) => ({ name: "run_code", arguments: { title: "Synthetic read", code } });
export const readArguments = (method: string, args: JsonValue = {}) => codeArguments(`return await ${method}(${JSON.stringify(args)});`);
export const requestCode = (callId: string, code: string): ScenarioReply => ({
  status: "completed", output: [{ type: "tool.request", callId, data: codeArguments(code) }],
});
export const requestRead = (callId = "tool-one", method = "fixture.lookup"): ScenarioReply => requestCode(callId, `return await ${method}({});`);
// Only the real execution recorder carries process-local admission; historical replay never grants it.
const liveExecutions = new Map<string, ConversationExecution>();
export function modelFixture(t: TestContext) {
  const audit = ConversationExecution.prototype.audit, observed = new Set<string>();
  t.mock.method(ConversationExecution.prototype, "audit", function(this: ConversationExecution, ...args: Parameters<typeof audit>) {
    liveExecutions.set(this.file.path, this); observed.add(this.file.path);
    return Reflect.apply(audit, this, args);
  });
  t.after(() => { for (const path of observed) liveExecutions.delete(path); });
  const state: { calls: ScenarioRequest[]; records: (LlmRequestRecord | LlmResponseRecord)[]; chatRecords: FixtureChatAuditEntry[]; chatClients: number; auxiliary: number; disposals: number;
    beforeChat?: () => Promise<void>; auxiliaryStarted?: () => void; auxiliaryGate?: Promise<void>; disposalGate?: Promise<void>; reply(request: ScenarioRequest): Promise<ScenarioReply> | ScenarioReply } =
    { calls: [], records: [], chatRecords: [], chatClients: 0, auxiliary: 0, disposals: 0, reply: () => answer() };
  const metadata = { elapsedMs: 1, tokenUsage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } };
  t.mock.method(chatTesting, "create", async (audit: Parameters<typeof chatTesting.create>[0]) => {
    state.chatClients++;
    return {
      async chat(request: ChatRequest) {
        const callId = randomUUID(), captured = transcript({ ...structuredClone({ instructions: request.instructions, input: request.input, tools: request.tools }), signal: request.signal });
        state.calls.push(captured);
        const admitted = !request.signal?.aborted;
        await state.beforeChat?.();
        async function save(entry: FixtureChatAuditEntry) { state.chatRecords.push(structuredClone(entry)); await audit(entry); }
        if (admitted) await save({ event: "chat.request", payload: { callId, provider: "synthetic", model: "fixture", timeoutMs: 300_000,
          instructionsSha256: createHash("sha256").update(request.instructions).digest("hex"), toolsSha256: chatToolsSha256(request.tools) } });
        const reply = request.signal?.aborted ? { status: "cancelled" as const } : await state.reply(captured);
        await save({ event: "chat.response", payload: "error" in reply
          ? { callId, ...metadata, status: reply.status, error: reply.error }
          : { callId, ...metadata, status: reply.status } });
        if (reply.status === "cancelled") return { status: "failed", error: { code: "TRANSPORT", message: "Synthetic cancellation." } };
        return reply.status === "completed" ? { status: "completed", output: fixtureOutput(reply.output) } : structuredClone(reply);
      },
      async [Symbol.asyncDispose]() { state.disposals++; await state.disposalGate; },
    };
  });
  t.mock.method(llmClient, "create", (options: LlmClientOptions = {}): LlmClient => {
    const before = async (record: LlmRequestRecord) => { state.records.push(structuredClone(record)); try { await options.audit?.({ event: "llm.request", payload: record }); } catch (cause) { throw new LlmAuditError("beforeRequest", cause, record); } };
    const after = async (record: LlmResponseRecord) => { state.records.push(structuredClone(record)); try { await options.audit?.({ event: "llm.response", payload: record }); } catch (cause) { throw new LlmAuditError("afterResponse", cause, record); } };
    const model = withFakeLifecycle({
      async generate(request) {
        state.auxiliary++; const callId = randomUUID();
        await before({ callId, operation: "generate", request, timeoutMs: 300_000, parameters: {} });
        state.auxiliaryStarted?.(); await state.auxiliaryGate;
        const response = { status: "completed" as const, output: { value: 7 } }; await after({ callId, operation: "generate", response, metadata }); return response;
      },
      async search(request) {
        state.auxiliary++; const callId = randomUUID();
        await before({ callId, operation: "search", request, timeoutMs: 300_000, parameters: {} });
        const response = { status: "completed" as const, output: { value: 7 }, sources: [] }; await after({ callId, operation: "search", response, metadata: { ...metadata, webSearchUsage: { searchCalls: 1, complete: true } } }); return response;
      },
    } satisfies Pick<import("../fixtures/llm.ts").LlmClient, "generate" | "search">);
    const dispose = model[Symbol.asyncDispose];
    model[Symbol.asyncDispose] = async () => { state.disposals++; await dispose(); await state.disposalGate; };
    return model;
  });
  return state;
}
export function fixtureStorage(file: string) {
  return { ...createStorageService(file), operations: {
    read: { kind: "read" as const, description: "Read synthetic data", inputSchema: { type: "object", properties: {}, additionalProperties: false } as const, outputSchema: { type: "object", required: ["procurements", "transactions", "fulfillments"], properties: { procurements: { type: "array", items: {} }, transactions: { type: "array", items: {} }, fulfillments: { type: "array", items: {} } } } as const },
    applyChanges: { kind: "write" as const, description: "Apply synthetic file updates", inputSchema: { type: "object", required: ["changes"], properties: { changes: { type: "array", items: { anyOf: [
      { type: "object", required: ["type", "procurement"], properties: { type: { type: "string", const: "create_procurement" }, procurement: { type: "object", required: ["id", "title", "area", "item_ids", "pending_items"], properties: { id: { type: "string" }, title: { type: "string" }, area: { type: "string" }, item_ids: { type: "array", items: { type: "string" } }, pending_items: { type: "array", items: {} } }, additionalProperties: false } }, additionalProperties: false },
      { type: "object", required: ["type", "procurement_id", "area"], properties: { type: { type: "string", const: "set_procurement_area" }, procurement_id: { type: "string" }, area: { type: "string" } }, additionalProperties: false },
      { type: "object", required: ["type", "procurement_id", "title"], properties: { type: { type: "string", const: "set_procurement_title" }, procurement_id: { type: "string" }, title: { type: "string" } }, additionalProperties: false },
    ] } } }, additionalProperties: false } as const, outputSchema: { type: "boolean" } as const },
  } };
}
export const fixtureReceipts = createReceiptsReadService;
export const fixtureGmail = createGmailService;
export const fixtureLlm = createLlmService;
function fixtureServices(ledgerFile?: string, gmailAccount?: string) {
  return {
    llm: fixtureLlm(), ledger: createLedgerService(),
    ...(ledgerFile === undefined ? {} : { storage: fixtureStorage(ledgerFile), receipts: fixtureReceipts(dirname(ledgerFile)) }),
    ...(gmailAccount === undefined ? {} : { gmail: fixtureGmail(gmailAccount) }),
  };
}
export type FixtureServices = ReturnType<typeof fixtureServices>;
export type FixtureOperation = {
  name: string; description: string; kind?: "read" | "write"; parameters: JSONSchema7; resultSchema: JSONSchema7;
  invoke(input: Record<string, JsonValue>): unknown;
};
export function fixtureService(operations: readonly FixtureOperation[]) {
  return {
    description: "Synthetic operations", audits: {},
    operations: Object.fromEntries(operations.map(op => [op.name, {
      kind: op.kind ?? "read", description: op.description, inputSchema: op.parameters as JsonSchemaObject, outputSchema: op.resultSchema as JsonSchemaObject,
    }])),
    async createClient() { return Object.fromEntries(operations.map(op => [op.name, op.invoke])); },
  };
}
export type ConversationRunnerOptions = Omit<RunnerOptions, "services"> & {
  ledgerFile?: string; gmailAccount?: string;
  fixtureOperations?: readonly FixtureOperation[];
  configureServices?: (services: FixtureServices) => ServiceDefinitions;
};
export function injectedOptions(options: ConversationRunnerOptions): RunnerOptions<ServiceDefinitions & { chat: ReturnType<typeof createChatService> }> {
  const { ledgerFile, gmailAccount, configureServices, fixtureOperations, ...rest } = options;
  const defaults = fixtureServices(ledgerFile, gmailAccount);
  // Keep the default audit sources without adding operations to the model's catalog.
  function programmatic(): ServiceDefinitions {
    const { ledger, llm, storage, receipts, gmail } = defaults;
    function direct<D extends { operations: object }>(definition: D) {
      const { operations, ...rest } = definition; void operations; return rest;
    }
    return {
      ledger: direct(ledger), llm: direct(llm),
      ...(gmail && { gmail }),
      ...(storage && { storage: { ...direct(storage), async createClient(audit: Parameters<typeof storage.createClient>[0]) {
        const client = await storage.createClient(audit);
        return { read: client.read.bind(client), [Symbol.asyncDispose]: client[Symbol.asyncDispose].bind(client) };
      } } }),
      ...(receipts && { receipts: { ...receipts, async createClient(audit: Parameters<typeof receipts.createClient>[0]) {
        const client = await receipts.createClient(audit);
        return { list: client.list.bind(client), inspect: client.inspect.bind(client), read: client.read.bind(client),
          verifyUnchanged: client.verifyUnchanged.bind(client), [Symbol.asyncDispose]: client[Symbol.asyncDispose].bind(client) };
      } } }),
    };
  }
  const services = { ...(configureServices ? configureServices(defaults) : programmatic()),
    ...(fixtureOperations?.length ? { fixture: fixtureService(fixtureOperations) } : {}) };
  return { ...rest, services: { ...services, chat: createChatService() } };
}
export const stage2Services = {
  chat: { audits: createChatService().audits, summarizeAudit: summarizeChatAudit },
  llm: { audits: createLlmService().audits, summarizeAudit: summarizeLlmAudit },
  storage: { audits: createStorageService("/synthetic").audits, summarizeAudit: summarizeStorageAudit },
};
export const stage2AuditServices = captureServices(stage2Services, false);
export type { ToolContext, DerivedTool } from "../../conversation/tool-types.ts";
export { capturedFixtureTools } from "./operation-fixtures.ts";
export async function conversationFixture(t: TestContext, options: Partial<ConversationRunnerOptions> = {}) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "runner-conversations-"))), recordDirectory = join(parent, "history"), ledgerFile = join(parent, "ledger.yaml");
  await writeFile(ledgerFile, JSON.stringify({ procurements: [], transactions: [], fulfillments: [] }), { mode: 0o600 });
  const configuration: ConversationRunnerOptions = { recordDirectory, instructions: "Synthetic system", ledgerFile, ...options };
  if (Object.hasOwn(options, "ledgerFile") && options.ledgerFile === undefined) delete configuration.ledgerFile;
  const runner = createConversationRunner(configuration);
  t.after(async () => { try { await conversationTesting.releaseOwner(await realpath(recordDirectory)); } catch { /* The lazy root may not have been created. */ } await rm(parent, { recursive: true, force: true }); });
  return { parent, recordDirectory, ledgerFile, options: configuration, runner };
}
/** Convenience commands live only in tests. Every command uses the real new identity-bound public handle. */
const roots = new WeakMap<ConversationRunner, string>(), commanded = new WeakMap<ConversationRunner, Set<string>>();
export function createConversationRunner(options: ConversationRunnerOptions): ConversationRunner {
  const runner = createRunner(injectedOptions(options)); roots.set(runner, options.recordDirectory); commanded.set(runner, new Set()); return runner;
}
export async function send(runner: ConversationRunner, input: { runId?: string; text: string }): Promise<{ runId: string }> {
  const { runId, text } = properties(input, ["runId", "text"]);
  argument(nonempty(text));
  if (runId !== undefined) assertRunId(runId);
  const handle = runId === undefined ? await runner.createConversation() : await runner.getConversation({ conversationId: runId });
  if (!handle) throw new RunnerError("NOT_FOUND", "test.lookup", { conversationId: runId as string });
  await handle.sendMessage({ text });
  commanded.get(runner)?.add(handle.conversationId); return { runId: handle.conversationId };
}
export async function submitDecision(runner: ConversationRunner, runId: string, decision: ToolDecision): Promise<{ runId: string }> {
  assertRunId(runId);
  const captured = captureDecisionCommand(decision);
  const handle = await runner.getConversation({ conversationId: runId });
  if (!handle) throw new RunnerError("NOT_FOUND", "test.lookup", { conversationId: runId });
  await handle.decide(captured);
  commanded.get(runner)?.add(runId); return { runId };
}
export async function stop(runner: ConversationRunner, input: { runId: string }): Promise<void> {
  const captured = properties(input, ["runId"]); assertRunId(captured.runId);
  const handle = await runner.getConversation({ conversationId: captured.runId });
  if (!handle) throw new RunnerError("NOT_FOUND", "test.lookup", { conversationId: captured.runId });
  await handle.stop(); commanded.get(runner)?.add(handle.conversationId);
}
export async function getSummary(runner: ConversationRunner, conversationId: string) {
  const handle = await runner.getConversation({ conversationId: conversationId }); return handle ? handle.getSummary() : null;
}
export function subscribe(runner: ConversationRunner, input: { runId: string; signal: AbortSignal }): AsyncIterableIterator<RunRecord> {
  // Lazy delegation preserves the shared iterator's pending-return cancellation without an async generator.
  let iterator: AsyncIterator<RunRecord> | undefined, closed = false;
  return { [Symbol.asyncIterator]() { return this; }, async next() {
    if (closed) return { done: true, value: undefined };
    if (!iterator) {
      const handle = await runner.getConversation({ conversationId: input.runId });
      if (!handle) { if (input.signal.aborted) return { done: true, value: undefined }; throw new RunnerError("NOT_FOUND", "test.lookup", { conversationId: input.runId }); }
      iterator = handle.subscribeRecords({ signal: input.signal })[Symbol.asyncIterator]();
    }
    if (closed) { await iterator.return?.(); return { done: true, value: undefined }; }
    return iterator.next();
  }, async return() { closed = true; await iterator?.return?.(); return { done: true, value: undefined }; } };
}
/** These private test views derive facts from records, not from a public transport snapshot API. */
/** Narrow only at assertions; every view and replay retains intermediate approvals. */
export function isToolResult(entry: RunRecord | TestRecord): entry is Extract<RunRecord, { type: "tool.response" }> {
  return entry.type === "tool.response";
}
type Message = Extract<RunRecord, { type: "turn.user" | "turn.assistant" | "turn.reasoning" | "tool.request" | "tool.decision" | "tool.start" | "tool.response" | "turn.end" }>;
type TestView = { runId: string; status: "idle" | "running" | "stopping"; messages: Message[];
  pendingInputs: Array<Extract<RunRecord, { type: "turn.user" }>>; pendingApprovals?: string[] };
function view(runner: ConversationRunner, state: ConversationState, messages: Message[]): TestView {
  const root = roots.get(runner), live = root ? liveExecutions.get(join(root, "conversations", `${state.conversationId}.jsonl`)) : undefined;
  const current = commanded.get(runner)?.has(state.conversationId) && live?.turnSequence === state.active?.turnSequence ? live : undefined;
  const approvals = current?.controller.signal.aborted ? [] :
    (current?.file.state.pendingDecisionGroupHeads() ?? []).filter(conversationId => state.active?.tools.has(conversationId) && !state.decisionsByCallId.has(conversationId));
  // Draining is process-local test evidence, never inferred from a wire stop record.
  const status = !state.active ? "idle" : current?.controller.signal.aborted ? "stopping" : "running";
  return structuredClone({ runId: state.conversationId, status,
    messages, pendingInputs: [...state.pendingTurns.values()], ...(approvals.length ? { pendingApprovals: approvals } : {}) });
}
function observe(state: ConversationState, messages: Message[], row: RunRecord) {
  const claimed = row.type === "turn.start" ? state.pendingTurns.get(row.turnSequence) : undefined;
  state.observe(row);
  if (claimed) messages.push(claimed);
  if (row.type === "turn.assistant" || row.type === "turn.reasoning" || row.type === "tool.request" || row.type === "tool.decision"
    || row.type === "tool.start" || row.type === "tool.response" || row.type === "turn.end" && row.status !== "completed") messages.push(row);
}
async function count(runner: ConversationRunner, conversationId: string): Promise<number> {
  const root = roots.get(runner); assert.ok(root, "Use the registered test factory for private views");
  const canonical = await realpath(root); roots.set(runner, canonical);
  return (await readFile(join(canonical, "conversations", `${conversationId}.jsonl`), "utf8")).split("\n").length - 1;
}
export async function snapshot(runner: ConversationRunner, runId: string): Promise<TestView> {
  const target = await count(runner, runId), state = new ConversationState(runId), controller = new AbortController();
  const messages: Message[] = [];
  try { for await (const record of subscribe(runner, { runId, signal: controller.signal })) {
    observe(state, messages, record); if (state.sequence >= target) return view(runner, state, messages);
  } } finally { controller.abort(); }
  return assert.fail("Missing records");
}
export async function until(runner: ConversationRunner, runId: string, predicate: (value: TestView) => boolean): Promise<TestView> {
  const target = await count(runner, runId), state = new ConversationState(runId);
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), hangGuardMs);
  const messages: Message[] = [];
  try { for await (const record of subscribe(runner, { runId, signal: controller.signal })) {
    observe(state, messages, record); if (state.sequence < target) continue;
    // Wait for durable in-memory admission rather than granting from a replayed prefix.
    if (state.active && [...state.active.tools.values()].some(call => call.kind === "write")) {
      await conversationTesting.flush(roots.get(runner)!, runId);
    }
    const value = view(runner, state, messages);
    if (value.status === "idle" && value.pendingInputs.length) continue;
    if (predicate(value)) { await conversationTesting.flush(await realpath(roots.get(runner)!), runId); return value; }
  } } finally { clearTimeout(timer); controller.abort(); }
  return assert.fail("Conversation condition did not settle");
}
export async function activeSignal(root: string, conversationId: string) {
  const execution = liveExecutions.get(join(await realpath(root), "conversations", `${conversationId}.jsonl`));
  assert(execution); return execution.controller.signal;
}
export async function conversationRows(root: string, conversationId: string) {
  return (await readFile(join(root, "conversations", `${conversationId}.jsonl`), "utf8")).trim().split("\n").map(line => {
    const record = recordView(JSON.parse(line)); assert.ok("conversationId" in record && record.conversationId === conversationId); return record;
  });
}
export const noArguments = { type: "object", properties: {}, required: [], additionalProperties: false } satisfies JSONSchema7;
