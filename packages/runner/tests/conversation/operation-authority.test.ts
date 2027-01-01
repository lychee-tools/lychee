import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import test from "node:test";
import { createService } from "@lychee-tools/contract";
import { captureConversationConfig } from "../../conversation/config.ts";
import type { ConversationRecord } from "../../index.ts";
import type { ToolContext } from "../../conversation/tool-types.ts";
import type { ConversationPayload } from "../../conversation/state.ts";
import { ConversationExecution } from "../../conversation/execute.ts";
import { ConversationFile } from "../../conversation/files.ts";
import { bindConversationServices } from "../../conversation/services.ts";
import { writeBindingFor, WriteInvocation, methodValue } from "../../conversation/write-binding.ts";
import { code } from "../fixtures.ts";
import { capturedFixtureTools, conversationFixture, injectedOptions, modelFixture, stage2AuditServices } from "./fixtures.ts";

const args = { values: [1, 2] };
const write = { description: "Write synthetic values", kind: "write", inputSchema: { type: "object", required: ["values"], properties: { values: { type: "array", items: { type: "integer" } } }, additionalProperties: false } as const, outputSchema: { type: "boolean" } as const } as const;

for (const mismatch of ["none", "callId", "turnSequence", "method", "parameters", "approval", "scope", "kind"] as const)
  test(`derived write verifies the live call and rejects mismatched ${mismatch}`, async t => {
    modelFixture(t);
    let creates = 0, effects = 0, disposals = 0;
    const definition = createService({ description: "Synthetic writer", audits: {}, operations: { save: write }, async clientFactory() {
      creates++; const client = { async save(input: typeof args) { assert.equal(this, client); assert.deepEqual(structuredClone(input), args); effects++; return true; }, async [Symbol.asyncDispose]() { disposals++; } };
      return client;
    } });
    const f = await conversationFixture(t, { ledgerFile: undefined });
    const options = injectedOptions(f.options);
    const config = captureConversationConfig({ ...options, services: { chat: options.services.chat, palette: definition } });
    const [tool] = config.tools; assert.equal(tool.name, "palette_save");
    await mkdir(f.recordDirectory, { mode: 0o700 });
    const callId = "scope-full", conversationId = "synthetic-scope";
    const file = await ConversationFile.create(await realpath(f.recordDirectory), conversationId, async () => {}, stage2AuditServices);
    const state = file.state, admissions = new Map([[callId, { status: "valid" as const }]]);
    const observe = (payload: ConversationPayload) => state.observe({ conversationId, sequence: state.sequence + 1, at: "2026-01-01T00:00:00.000Z", ...payload } as ConversationRecord, { live: true, toolAdmissions: admissions });
    observe({ type: "turn.user", message: "Synthetic input" });
    observe({ type: "turn.start", turnSequence: 2, instructions: f.options.instructions });
    observe({ type: "service.audit", service: "chat", event: "chat.request", payload: { callId: "main", provider: "synthetic", model: "fixture", timeoutMs: 300_000, instructionsSha256: "a".repeat(64), toolsSha256: "b".repeat(64) } });
    observe({ type: "service.audit", service: "chat", event: "chat.response", payload: { callId: "main", elapsedMs: 1, status: "completed" } });
    observe({ type: "tool.request", callId, kind: "write", name: tool.name, arguments: args });
    observe({ type: "tool.decision", callIds: [callId], decision: "approve" });
    observe({ type: "tool.start", callId: callId });
    const execution = new ConversationExecution(file, config), active = state.active!;
    const scope = { tool, callId, arguments: args };
    Reflect.set(execution, "currentCall", scope);
    const bound = await bindConversationServices(execution, scope);
    assert(!bound.bindingFailure);
    if (mismatch !== "none") {
      switch (mismatch) {
        case "turnSequence": active.turnSequence++; break;
        case "method": active.tools.get(callId)!.name = "palette_other"; break;
        case "parameters": active.tools.get(callId)!.arguments = { values: [2, 1] }; break;
        case "approval": state.decisionsByCallId.clear(); break;
        case "kind": active.tools.get(callId)!.kind = "read"; break;
        case "callId": scope.callId = "foreign"; break;
        case "scope": Reflect.set(execution, "currentCall", { ...scope }); break;
      }
      try { await assert.rejects(async () => tool.execute(args, bound.context), code("INVALID_ARGUMENT")); }
      finally { await bound.finish(); }
      assert.deepEqual([creates, effects, disposals], [1, 0, 1]);
      return;
    }
    try {
      assert.deepEqual(structuredClone(await tool.execute(args, bound.context)), { status: "completed", result: true });
      await assert.rejects(async () => tool.execute(args, bound.context), code("INVALID_ARGUMENT"));
    } finally { await bound.finish(); }
    await assert.rejects(async () => tool.execute(args, bound.context), code("CONTEXT_CLOSED"));
    assert.deepEqual([creates, effects, disposals], [1, 1, 1]);
  });

for (const which of ["wrong-binding", "wrong-fingerprint", "invalid-input", "method-throws"] as const)
  test(`a first ${which} attempt cannot be retried`, async () => {
    let effects = 0;
    const client = { async save(input: typeof args) { void input; effects++; throw new Error("Synthetic write failure"); }, async [Symbol.asyncDispose]() {} };
    const definition = createService({ description: "Synthetic writer", audits: {}, operations: { save: write }, async clientFactory() { return client; } });
    const native = () => capturedFixtureTools({ palette: definition }).tools[0];
    const tool = native(), other = native(), binding = writeBindingFor(tool)!;
    const scope = new WriteInvocation(binding, args, () => {}, async () => {}, async () => {}), context = {} as ToolContext;
    scope.attach(context);
    scope.addTargets("palette", new Map([["save", { owner: binding.owner, authority: binding.method.authority, receiver: client, method: client.save, invoke: methodValue(client, "save").bind(client) }]]));
    await assert.rejects(async () => (which === "wrong-binding" ? other : tool).execute(
      which === "wrong-fingerprint" ? { values: [2, 1] } : which === "invalid-input" ? { values: ["1", "2"] } : args, context),
      which === "method-throws" ? /Synthetic write failure/ : code("INVALID_ARGUMENT"));
    await assert.rejects(async () => tool.execute(args, context), code("INVALID_ARGUMENT"));
    assert.equal(effects, which === "method-throws" ? 1 : 0);
    scope.close();
  });
