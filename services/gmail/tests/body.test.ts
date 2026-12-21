import assert from "node:assert/strict";
import test from "node:test";
import { account, b64, code, message, part, service, thread } from "./fixtures.ts";
import { client as bindClient } from "./fetch-fixture.ts";
const read = async (payload: unknown) => (await (await bindClient(account, service({ getThread: async () => thread([message(payload)]) }))).thread({ threadId: "t1" }))[0];

test("HTML keeps complete text, table numbers, alt text, identifiers and links without executing or fetching them", async () => {
  const html = `<html><head><style>${".junk{padding:0}".repeat(20000)}</style></head><body>
    <h1>Original case</h1><p>FIRST ${"full readable text ".repeat(2000)}</p>
    <table><tr><td>Qty</td><td>1</td></tr></table><img src="https://invalid.test/image" alt="Model W42">
    <a href="https://invalid.test/?track=TRACK-42">Track</a><p>ORDER-1&#8203;-2</p>
    <script>SECRET SCRIPT</script><p>LAST \u4e2d\u6587 &amp; &#x1F9F1;</p></body></html>`;
  const result = await read(part("text/html", html));
  for (const expected of ["Original case", "FIRST", "Qty", "1", "Model W42", "TRACK-42", "ORDER-1\u200b-2", "LAST \u4e2d\u6587 & 🧱"]) assert.ok(result.text.includes(expected));
  assert.doesNotMatch(result.text, /padding|SECRET SCRIPT|https:\/\/invalid.test\/image/);
  assert.ok(result.text.length > 30000);
});

test("fragments outside body are kept; newline normalization leaves plain comparison/identifier text intact", async () => {
  const fragment = await read(part("text/html", "<p>Before</p><html><body>Middle</body></html><p>After</p>"));
  for (const value of ["Before", "Middle", "After"]) assert.ok(fragment.text.includes(value));
  assert.equal((await read(part("text/plain", "  size < 20\r\n[ID-9]\rNext  "))).text, "size < 20\n[ID-9]\nNext");
  assert.equal((await read(part("text/plain", "<style>hidden</style><div>Mislabelled HTML</div>"))).text, "Mislabelled HTML");
});

test("MIME alternatives keep distinct representations and collapse identical text only within alternative groups", async () => {
  const result = await read({ mimeType: "multipart/mixed", parts: [
    { mimeType: "multipart/alternative", parts: [part("text/plain", "Same"), part("text/html", "<p>Same</p>"), part("text/plain", "Different")] },
    part("text/plain", "Repeated"), part("text/plain", "Repeated"),
  ] });
  assert.equal(result.text, "Same\n\nDifferent\n\nRepeated\n\nRepeated");
});

test("attachment text and image bytes stay outside inline text; related text remains", async () => {
  for (const disposition of ["attachment", " Attachment; filename=note.txt", "\r\n\tATTACHMENT"]) {
    const result = await read({ mimeType: "multipart/related", parts: [part(),
      { ...part("text/plain", "PRIVATE ATTACHMENT"), headers: [{ name: "Content-Disposition", value: disposition }] },
      { mimeType: "application/pdf", filename: "../untrusted.pdf", body: { attachmentId: "file" } },
      { mimeType: "image/png", body: { attachmentId: "image" } },
    ] });
    assert.equal(result.text, "Full fixture body");
  }
});

test("MIME charset parameter parsing handles case, quoting, whitespace and misleading names", async () => {
  for (const contentType of ["text/plain; x-charset=invalid; charset=UTF-8", 'text/plain; name="sample; charset=windows-1252.txt"; charset="UTF-8"',
    "text/plain; x-charset=windows-1252", 'text/plain; CHARSET="UTF-8"', "text/plain; charset='UTF-8'", 'text/plain; charset = "UTF-8"', ""]) {
    assert.equal((await read({ ...part("text/plain", "\u4e2d\u6587 🧱"), headers: [{ name: "Content-Type", value: contentType }] })).text, "\u4e2d\u6587 🧱");
  }
  for (const [charset, bytes, expected] of [["windows-1252", Buffer.from([0x63,0x61,0x66,0xe9]), "café"], ["UTF-16LE", Buffer.from("\u4e2d\u6587", "utf16le"), "\u4e2d\u6587"]] as const) {
    assert.equal((await read({ mimeType: "text/plain", headers: [{ name: "Content-Type", value: `text/plain; charset=${charset}` }], body: { data: bytes.toString("base64url"), size: bytes.length } })).text, expected);
  }
});

test("byte sizes are checked before Unicode decoding or HTML/newline conversion", async () => {
  const bytes = Buffer.from("🧱\r\n<p>Text</p>");
  const payload = { mimeType: "text/html", body: { data: bytes.toString("base64url"), size: bytes.length } };
  assert.ok((await read(payload)).text.includes("Text"));
  for (const size of [0, 1, bytes.length - 1, bytes.length + 1]) await assert.rejects(read({ ...payload, body: { ...payload.body, size } }), code("READ_FAILED"));
});

test("missing text, attachment-backed text and malformed encoding fail rather than returning partial bodies", async () => {
  for (const payload of [
    {}, { mimeType: "text/plain", body: { attachmentId: "body", size: 5 } },
    { mimeType: "text/plain", body: { size: 3 } }, { mimeType: "text/plain", body: {} },
    part("text/plain", ""), part("text/plain", " \n "), part("text/html", "<script>only script</script>"),
    { ...part(), headers: [{ name: "Content-Type", value: "text/plain; charset=unknown" }] },
    { mimeType: "text/plain", body: { data: Buffer.from([0xff,0xff]).toString("base64url") } },
    ...["!", "a", "YWJj=", "YQ=", "YR==", "YW Jj", "===="].map(data => ({ mimeType: "text/plain", body: { data } })),
    { mimeType: "multipart/alternative", parts: [] },
    { mimeType: "multipart/mixed", parts: [{ mimeType: "application/pdf", filename: "only.pdf" }] },
    { mimeType: "multipart/alternative", parts: [part(), { mimeType: "text/plain", body: {} }] },
    { mimeType: "multipart/mixed", parts: [part(), { mimeType: "text/calendar", body: { data: b64("unhandled content") } }] },
  ]) await assert.rejects(read(payload), code("READ_FAILED"));
});

test("explicitly empty alternatives are allowed alongside complete text; padded and unpadded base64 work", async () => {
  for (const data of ["YQ", "YQ=="]) assert.equal((await read({ mimeType: "text/plain", body: { data } })).text, "a");
  assert.equal((await read({ mimeType: "multipart/alternative", parts: [part(), { mimeType: "text/html", body: { size: 0, data: "" } }] })).text, "Full fixture body");
});

test("malformed MIME structures are response errors rather than fabricated empty fields", async () => {
  for (const payload of [null, [], { mimeType: 123 }, { mimeType: "text/plain", parts: 1 },
    { ...part(), headers: [{ name: 1, value: "x" }] }, { ...part(), headers: [{ name: "Subject", value: 1 }] },
    { ...part(), headers: {} }, { ...part(), filename: [] },
    ...[-1, 1.5, "3"].map(size => ({ ...part(), body: { data: b64("abc"), size } })),
  ]) await assert.rejects(read(payload), code("INVALID_RESPONSE"));
});

test("a broken later message rejects the complete thread and excessive MIME nesting fails explicitly", async () => {
  const client = await bindClient(account, service({ getThread: async () => thread([message(), message({ mimeType: "text/plain", body: { attachmentId: "missing" } }, "m2")]) }));
  await assert.rejects(client.thread({ threadId: "t1" }), code("READ_FAILED"));
  let nested: unknown = part();
  for (let i = 0; i < 102; i++) nested = { mimeType: "multipart/mixed", parts: [nested] };
  await assert.rejects(read(nested), code("READ_FAILED"));
});
