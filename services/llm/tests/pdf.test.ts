import assert from "node:assert/strict";
import test from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { normalizeContext, type AssistantMessage, type Context, type Models } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { stream, type OpenAICodexResponsesOptions } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { mockPiClient } from "./fixtures/pi.ts";
import { mockSdk } from "./fixtures/pi.ts";
import { LlmAuditError } from "../index.ts";
import type { LlmPdfInput, LlmGenerateRequest, LlmRequestRecord, LlmResponseRecord } from "../index.ts";
import { captureRequest } from "../schema.ts";

const model = getBuiltinModel("openai-codex", "gpt-6-luna")!;
const schema = { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false } as const;
function pdfInput(label = "fixture"): LlmPdfInput {
  // A small, self-contained one-page PDF; no real receipts or filesystem access.
  const stream = `BT /F1 12 Tf 20 60 Td (${label}) Tj ET\n`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`];
  let document = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(document);
    document += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(document);
  document += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  document += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return { filename: `${label}.pdf`, dataBase64: Buffer.from(document).toString("base64") };
}
const request = (input: LlmGenerateRequest["input"] = pdfInput()): LlmGenerateRequest => ({ instructions: "Read the PDF and return its label.", input,
  outputSchema: { ...schema, required: [...schema.required] } });
const reply = (): AssistantMessage => ({ role: "assistant", api: "openai-codex-responses", provider: model.provider, model: model.id,
  content: [{ type: "text", text: '{"label":"fixture"}' }], stopReason: "stop", timestamp: 1,
  usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
const block = (pdf: LlmPdfInput) => ({ type: "input_file", filename: pdf.filename, file_data: `data:application/pdf;base64,${pdf.dataBase64}` });
const payloadFor = (context: Context) => ({ input: [{ role: "user",
  content: [{ type: "input_text", text: context.messages[0].content }] }], tools: context.tools, parallel_tool_calls: true });
const mockComplete = (complete: Models["complete"]) => mockSdk(async () => ({ model, runtime: { complete } }));

test("PDF requests reject invalid shapes, filenames and noncanonical or non-PDF Base64 before initialization", async () => {
  const pdf = pdfInput(); let loads = 0, before = 0;
  const records: LlmResponseRecord[] = [];
  const client = mockPiClient(mockSdk(async () => { loads++; throw new Error("must not initialize"); }), {
    audit: async (entry) => {
      const { event, payload: r } = entry;
      if (event === "llm.request") {
        before++;
      }
      if (event === "llm.response") {
        records.push(r);
      }
    },
  });
  const invalid: unknown[] = [null, 1, false, [], [pdf], {}, { filename: pdf.filename }, { dataBase64: pdf.dataBase64 },
    { ...pdf, mimeType: "application/pdf" }, { ...pdf, type: "pdf" }, { ...pdf, path: "/tmp/fixture.pdf" },
    ...[null, 1, "", " ", "fixture.txt", "../fixture.pdf", "/tmp/fixture.pdf", "folder\\fixture.pdf", "fixture.pdf\n", "fi\u0000le.pdf", "fi\u007fle.pdf", "bad\ud800.pdf"]
      .map(filename => ({ ...pdf, filename })),
    ...[null, 1, "", "???", "JVBERi0", "JVBERi1=", "JVBERi0==", " JVBERi0=", "JVBERi0=\n", "JVBE!Ri0=",
      `data:application/pdf;base64,${pdf.dataBase64}`, Buffer.from("not a PDF").toString("base64"), Buffer.from([0xa5, 0x50, 0x44, 0x46, 0x2d]).toString("base64"),
      Buffer.concat([Buffer.from("%PDF-"), Buffer.from([0xff, 0xff])]).toString("base64url")].map(dataBase64 => ({ ...pdf, dataBase64 }))];
  for (const input of invalid) {
    const result = await client.generate(request(input as LlmGenerateRequest["input"]));
    assert.ok("error" in result); assert.equal(result.error.code, "INVALID_REQUEST");
    assert.equal("output" in result, false);
  }
  assert.equal(loads, 0); assert.equal(before, 0); assert.equal(records.length, invalid.length);
  assert.ok(records.every(r => !("tokenUsage" in r.metadata)));
  assert.doesNotMatch(JSON.stringify(records), /data:application\/pdf|JVBER/);
});

test("PDF capture preserves Unicode filenames and bytes, and never executes PDF object accessors", () => {
  const pdf = { ...pdfInput(), filename: "现场 收据.PDF" }, original = request(pdf);
  const captured = captureRequest(original);
  assert.deepEqual(structuredClone(captured), original);
  assert.equal(Object.getPrototypeOf(captured.input), null);
  assert.notEqual(captured.input, pdf);
  let calls = 0;
  for (const input of [{ ...pdf, get dataBase64() { calls++; return pdf.dataBase64; } },
    { ...pdf, toJSON() { calls++; return pdf; } }, Object.assign(Object.create(pdf), { filename: "other.pdf" })]) {
    assert.throws(() => captureRequest(request(input)), { code: "INVALID_REQUEST" });
  }
  assert.equal(calls, 0);
  assert.equal(captureRequest(request("")).input, "", "empty text remains supported");
});

test("the largest legal PDF reaches SDK send and request audit; the PDF limit is exclusive", async () => {
  const make = (size: number) => {
    const bytes = Buffer.alloc(size); bytes.write("%PDF-");
    return request({ filename: "large.pdf", dataBase64: bytes.toString("base64") });
  };
  let audits = 0, sends = 0;
  const client = mockPiClient(mockComplete(async (_selected, context) => {
    sends++;
    assert.equal(context.messages[0].content, "");
    return reply();
  }), { audit: async ({ event, payload }) => {
    if (event !== "llm.request") return;
    audits++;
    assert.ok(payload.operation === "generate" && typeof payload.request.input === "object");
    assert.equal(payload.request.input.dataBase64.length, 66_666_668);
  } });
  assert.deepEqual(await client.generate(make(49_999_999)), { status: "completed", output: { label: "fixture" } });
  assert.equal(audits, 1);
  assert.equal(sends, 1);
  assert.throws(() => captureRequest(make(50_000_000)), { code: "INVALID_REQUEST" });
  assert.throws(() => captureRequest(make(50_000_002)), { code: "INVALID_REQUEST" });
});

test("PDF bytes are captured before async audit; one native file replaces the empty SDK text without changing other fields", async () => {
  const input = request(pdfInput()), expected = structuredClone(input), pdf = expected.input as LlmPdfInput;
  let release!: () => void, calls = 0, saved!: LlmRequestRecord;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = mockPiClient(mockComplete(async (selected, context, options) => {
    calls++;
    assert.equal(context.messages.length, 1); assert.equal(context.messages[0].content, "");
    assert.equal(context.systemPrompt, undefined);
    const original = payloadFor(context), before = structuredClone(original);
    const actual = await options!.onPayload!(original, selected);
    assert.deepEqual(actual, { ...original, ...Object.fromEntries(Object.entries(saved.parameters).filter(([key]) =>
      ["instructions", "text", "tools", "include", "tool_choice", "parallel_tool_calls", "stream", "store"].includes(key))),
      input: [{ role: "user", content: [block(pdf)] }] });
    assert.deepEqual(original, before, "conversion leaves the SDK payload untouched");
    assert.deepEqual(await options!.onPayload!(original, selected), actual, "repeated construction neither loses nor doubles the file");
    return reply();
  }), { audit: async (entry) => {
    const { event, payload: record } = entry;
    if (event === "llm.request") {
      saved = structuredClone(record);
      assert.ok(record.operation === "generate");
      assert.ok(typeof record.request.input !== "string");
      record.request.input.dataBase64 = "observer changed";
      await gate;
    }
  } });
  const pending = client.generate(input);
  assert.ok(typeof input.input !== "string");
  input.input.filename = "caller-changed.pdf"; input.input.dataBase64 = pdfInput("changed").dataBase64;
  input.instructions = "changed instructions";
  assert.equal(calls, 0); assert.deepEqual(saved.request, expected);
  release();
  assert.deepEqual(await pending, { status: "completed", output: { label: "fixture" } });
  assert.equal(calls, 1);
});

test("failed PDF request audit keeps the complete original file and prevents model initialization", async () => {
  let loads = 0;
  const input = request(), original = structuredClone(input);
  const client = mockPiClient(mockSdk(async () => { loads++; throw new Error("must not initialize"); }), {
    audit: async (entry) => {
      const { event, payload: record } = entry;
      if (event === "llm.request") {
        assert.ok(record.operation === "generate");
        assert.ok(typeof record.request.input !== "string");
        record.request.input.dataBase64 = "modified";
        throw new Error("private audit storage unavailable");
      }
    },
  });
  await assert.rejects(() => client.generate(input), error => {
    assert.ok(error instanceof LlmAuditError && "request" in error.record);
    assert.deepEqual(error.record.request, original); return true;
  });
  assert.equal(loads, 0);
});

test("concurrent PDFs and later text calls have independent input snapshots and correlated audits", async () => {
  const inputs = [pdfInput("first"), pdfInput("second")];
  const payloads: unknown[] = [], before: LlmRequestRecord[] = [], after: LlmResponseRecord[] = [];
  let release!: () => void, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = mockPiClient(mockComplete(async (selected, context, options) => {
    const index = calls++;
    if (index === 0) await gate;
    else if (index === 1) release();
    payloads[index] = await options!.onPayload!(payloadFor(context), selected);
    return reply();
  }), { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      before.push(r);
    }
    if (event === "llm.response") {
      after.push(r);
    }
  } });
  await Promise.all(inputs.map(input => client.generate(request(input))));
  assert.equal((await client.generate(request("text-only"))).status, "completed");
  const content = payloads.map(p => (p as { input: { content: unknown[] }[] }).input[0].content);
  assert.deepEqual(content, [[block(inputs[0])], [block(inputs[1])], [{ type: "input_text", text: "text-only" }]]);
  assert.deepEqual(before.map(r => { assert.ok(r.operation === "generate"); return r.request.input; }), [...inputs, "text-only"]);
  assert.equal(new Set(before.map(r => r.callId)).size, 3);
  assert.deepEqual(new Set(after.map(r => r.callId)), new Set(before.map(r => r.callId)));
});

test("unexpected native payloads fail closed instead of sending text without the PDF", async () => {
  for (const payload of [null, [], "bad", {}, { input: {} }, { input: [] }, { input: [{}, {}] },
    ...[null, [], { role: "assistant" }, { role: "user" }, { role: "user", content: "" }, { role: "user", content: [] },
      { role: "user", content: [null] }, { role: "user", content: [{ type: "input_image" }] },
      { role: "user", content: [{ type: "input_text", text: "unexpected" }] }].map(message => ({ input: [message] }))]) {
    let sent = 0;
    const result = await mockPiClient(mockComplete(async (selected, _context, options) => {
      await options!.onPayload!(payload, selected);
      sent++; return reply();
    })).generate(request());
    assert.equal(sent, 0); assert.ok("error" in result); assert.equal(result.error.code, "TRANSPORT");
  }
});

test("the real SDK sends one native PDF and preserves successful, invalid, truncated and refused outcomes", async () => {
  const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64")}.fixture`;
  const cases = [
    { output: { label: "fixture" }, reason: undefined, error: undefined },
    { output: { wrong: true }, reason: undefined, error: "INVALID_OUTPUT" },
    { output: { label: "fixture" }, reason: "max_output_tokens", error: "INCOMPLETE" },
    { output: { label: "fixture" }, reason: "content_filter", error: "REFUSED" },
  ] as const;
  for (const { output, reason, error } of cases) {
    const input = request(), pdf = input.input as LlmPdfInput;
    let calls = 0, saved!: LlmRequestRecord, received!: LlmResponseRecord;
    const runtime: Pick<Models, "complete"> = { complete: async (_selected, context, options) => stream(model, normalizeContext(context), {
      ...options as OpenAICodexResponsesOptions, apiKey: token,
    }).result() };
    const fetcher: typeof fetch = async (_url, init) => {
      calls++;
      const bytes = typeof init!.body === "string" ? Buffer.from(init!.body) : Buffer.from(init!.body as Uint8Array);
      const json = new Headers(init!.headers).get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
      const body = JSON.parse(json.toString("utf8"));
      assert.deepEqual(body.input, [{ role: "user", content: [block(pdf)] }]);
      assert.ok(saved.operation === "generate"); assert.equal(body.instructions, saved.request.instructions);
      assert.deepEqual(saved.request.input, pdf);
      assert.deepEqual(body.tools, []); assert.deepEqual(body.text.format.schema, schema); assert.equal(body.text.format.strict, true);
      assert.equal(body.parallel_tool_calls, false); assert.equal(body.tool_choice, "none");
      const item = { type: "message", role: "assistant", status: "completed", id: "msg_fixture",
        content: [{ type: "output_text", text: JSON.stringify(output), annotations: [] }] };
      const events = [{ type: "response.output_item.done", output_index: 0, item },
        { type: reason ? "response.incomplete" : "response.completed", response: { id: "response_fixture", status: reason ? "incomplete" : "completed",
          ...(reason ? { incomplete_details: { reason } } : {}), output: [item], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } }];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
    };
    const result = await mockPiClient(mockSdk(async () => ({ runtime, model }), fetcher), {
      audit: async (entry) => {
        const { event, payload: r } = entry;
        if (event === "llm.request") {
          saved = r;
        }
        if (event === "llm.response") {
          received = r;
        }
      },
    }).generate(input);
    assert.equal(calls, 1);
    if (!error) assert.deepEqual(result, { status: "completed", output }, JSON.stringify(received.diagnostics));
    else {
      assert.ok("error" in result); assert.equal(result.error.code, error);
      assert.equal(result.status, error === "INCOMPLETE" ? "incomplete" : error === "REFUSED" ? "refused" : "failed");
      assert.equal("output" in result, false);
      if (error === "INVALID_OUTPUT") assert.deepEqual(received.candidate, output);
      else assert.ok(Array.isArray(received.diagnostics?.content), "partial tool arguments remain private audit material");
    }
    assert.equal(received.callId, saved.callId); assert.equal(received.metadata.responseId, "response_fixture");
    assert.equal(received.metadata.tokenUsage?.inputTokens, 5);
    assert.doesNotMatch(JSON.stringify([saved, received]), new RegExp(token.replaceAll(".", "\\.")));
  }
});

test("a PDF payload guard failure propagates through the real SDK without making an HTTP request", async () => {
  const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64")}.fixture`;
  let sends = 0, saved!: LlmResponseRecord;
  const runtime: Pick<Models, "complete"> = { complete: async (selected, context, options) => stream(model, normalizeContext(context), {
    ...options as OpenAICodexResponsesOptions, apiKey: token,
    onPayload: payload => options!.onPayload!({ ...payload as Record<string, unknown>, input: [] }, selected),
    fetch: async () => { sends++; throw new Error("must not reach HTTP"); },
  }).result() };
  const result = await mockPiClient(mockSdk(async () => ({ runtime, model })), {
    audit: async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } },
  }).generate(request());
  assert.ok("error" in result); assert.equal(result.error.code, "TRANSPORT");
  assert.equal(sends, 0); assert.equal(saved.diagnostics?.stopReason, "error");
  assert.match(String(saved.diagnostics?.error), /Expected one user message/);
});

test("PDF response audit failure preserves the known result and never resends the file", async () => {
  let sends = 0, saved!: LlmRequestRecord;
  const client = mockPiClient(mockComplete(async () => { sends++; return reply(); }), { audit: async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      saved = r;
    }
    if (event === "llm.response") {
      if (r.response.status === "completed")
        (r.response.output as {
          label: string;
        }).label = "changed by observer";
      throw new Error("audit response disk failed");
    }
  } });
  await assert.rejects(() => client.generate(request()), error => {
    assert.ok(error instanceof LlmAuditError && "response" in error.record);
    assert.equal(error.phase, "afterResponse"); assert.equal(error.record.callId, saved.callId);
    assert.deepEqual(error.record.response, { status: "completed", output: { label: "fixture" } });
    assert.equal("tokenUsage" in error.record.metadata, false);
    return true;
  });
  assert.equal(sends, 1);
});
