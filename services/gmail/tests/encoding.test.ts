import assert from "node:assert/strict";
import test from "node:test";
import iconv from "iconv-lite";
import { account, code, message, service, thread } from "./fixtures.ts";
import { client as bindClient } from "./fetch-fixture.ts";

function payload(bytes: Buffer, charset: string, size?: number, mime = "text/plain") {
  return { mimeType: mime, headers: [{ name: "Content-Type", value: `${mime}; charset="${charset}"` }],
    body: { data: bytes.toString("base64url"), ...(size === undefined ? {} : { size }) } };
}
const read = async (value: unknown) => (await (await bindClient(account, service({ getThread: async () => thread([message(value)]) }))).thread({ threadId: "t1" }))[0].text;
const samples = [
  ["iso-8859-1", "Valve kit × 1"],
  ["windows-1256", "Parcel A\u200dB"],
  ["gb2312", "\u53d1\u4ef6\u4eba\uff1aExample\uff1b\u4e3b\u9898\uff1a\u914d\u9001"],
] as const;

test("UTF-8 fallback explains legacy size metadata and losslessly reconstructs each declared encoding", async () => {
  for (const [charset, text] of samples) {
    const original = iconv.encode(text, charset), returned = Buffer.from(text, "utf8");
    assert.notEqual(original.length, returned.length);
    assert.equal(await read(payload(returned, charset, original.length)), text, charset);
  }
});

test("fixed legacy byte vectors and MIME aliases verify fallback independently of the re-encoder", async () => {
  const vectors = [
    { labels: ["iso-8859-1", "ISO_8859-1:1987", "latin1"], bytes: [0x51, 0x20, 0xd7, 0x20, 0x31], text: "Q × 1" },
    { labels: ["windows-1256", "cp1256"], bytes: [0x41, 0x9e, 0x42], text: "A\u200dB" },
    { labels: ["gb2312", "gb_2312-80"], bytes: [0xd6, 0xd0, 0xce, 0xc4], text: "\u4e2d\u6587" },
  ];
  for (const vector of vectors) for (const label of vector.labels) {
    const original = Buffer.from(vector.bytes), expanded = Buffer.from(vector.text, "utf8");
    assert.equal(new TextDecoder(label, { fatal: true }).decode(original), vector.text);
    assert.equal(await read(payload(original, label, original.length)), vector.text);
    assert.equal(await read(payload(expanded, label, original.length)), vector.text);
  }
});

test("one MIME message can mix genuine legacy bytes, verified UTF-8 expansions and ordinary UTF-8", async () => {
  const legacy = payload(Buffer.from([0x63, 0x61, 0x66, 0xe9]), "windows-1252", 4);
  const expanded = payload(Buffer.from("\u4e2d\u6587"), "gb2312", 4);
  expanded.headers[0].value = 'text/plain; name="charset=UTF-8";\r\n\tcharset = "gb2312"';
  const ordinary = payload(Buffer.from("🧱"), "utf-8", 4);
  const source = { mimeType: "multipart/mixed", parts: [legacy, { mimeType: "multipart/related", parts: [expanded, ordinary] }] };
  const before = structuredClone(source);
  assert.equal(await read(source), "café\n\n\u4e2d\u6587\n\n🧱");
  assert.deepEqual(source, before);
});

test("native-only charset support remains usable normally but cannot authorize an unverifiable fallback", async () => {
  // ISO-2022-JP: ESC $ B selects JIS X 0208, 24 22 is U+3042, ESC ( B returns to ASCII.
  const original = Buffer.from([0x1b, 0x24, 0x42, 0x24, 0x22, 0x1b, 0x28, 0x42]);
  assert.equal(iconv.encodingExists("iso-2022-jp"), false);
  assert.equal(await read(payload(original, "iso-2022-jp", original.length)), "\u3042");
  await assert.rejects(read(payload(Buffer.from("\u3042"), "iso-2022-jp", 2)), code("READ_FAILED"));
});

test("genuine legacy bytes and optional sizes continue to use the declared encoding", async () => {
  for (const [charset, text] of samples) {
    const original = iconv.encode(text, charset);
    for (const size of [original.length, undefined]) assert.equal(await read(payload(original, charset, size)), text);
  }
});

test("a valid declared interpretation wins even if the same bytes also happen to form UTF-8", async () => {
  const bytes = Buffer.from("×", "utf8");
  const declared = new TextDecoder("iso-8859-1", { fatal: true }).decode(bytes);
  assert.notEqual(declared, "×");
  assert.equal(await read(payload(bytes, "iso-8859-1", bytes.length)), declared);
});

test("fallback verifies bytes before HTML conversion and preserves format characters inside identifiers", async () => {
  const text = "<h1>Delivery</h1><p>Parcel A\u200dB</p>\r\n";
  const original = iconv.encode(text, "windows-1256");
  const result = await read(payload(Buffer.from(text), "windows-1256", original.length, "text/html"));
  assert.match(result, /Delivery/); assert.match(result, /Parcel A\u200dB/); assert.doesNotMatch(result, /<p>/);
});

test("unknown encodings and unexplained or missing sizes do not turn into a guessed successful read", async () => {
  const text = "\u4e2d", bytes = Buffer.from(text), originalSize = iconv.encode(text, "gb2312").length;
  for (const size of [0, originalSize - 1, originalSize + 1, bytes.length + 1, undefined]) {
    await assert.rejects(read(payload(bytes, "gb2312", size)), code("READ_FAILED"));
  }
  await assert.rejects(read(payload(Buffer.from("×"), "unknown-charset", 1)), code("READ_FAILED"));
  for (const charset of ["utf-8", "UTF8"]) await assert.rejects(read(payload(Buffer.from("×"), charset, 1)), code("READ_FAILED"));
});

test("lossy re-encoding cannot satisfy the fallback merely by matching the declared length", async () => {
  for (const text of ["🧱", "\u4e2d", "\uFFFD"]) {
    const bytes = Buffer.from(text);
    const replaced = iconv.encode(text, "iso-8859-1");
    assert.notEqual(iconv.decode(replaced, "iso-8859-1"), text, "replacement bytes are not a lossless representation");
    await assert.rejects(read(payload(bytes, "iso-8859-1", replaced.length)), code("READ_FAILED"));
  }
});

test("codec alias disagreements are rejected instead of changing the existing decoder's interpretation", async () => {
  // iconv implements ISO-8859-1 literally, while WHATWG TextDecoder maps its C1 bytes to Windows-1252.
  const text = "A\u0080B", bytes = Buffer.from(text), original = iconv.encode(text, "iso-8859-1");
  assert.equal(iconv.decode(original, "iso-8859-1"), text);
  assert.notEqual(new TextDecoder("iso-8859-1").decode(original), text);
  await assert.rejects(read(payload(bytes, "iso-8859-1", original.length)), code("READ_FAILED"));
});

test("strict fallback neither inserts replacement characters nor strips a BOM to force a size match", async () => {
  for (const bytes of [Buffer.from([0xc3]), Buffer.from([0xff]), Buffer.from([0xc3, 0x28])]) {
    await assert.rejects(read(payload(bytes, "gb2312", 0)), code("READ_FAILED"));
  }
  const bytes = Buffer.from("\uFEFFValve × 1");
  await assert.rejects(read(payload(bytes, "iso-8859-1", iconv.encode("Valve × 1", "iso-8859-1").length)), code("READ_FAILED"));
});

test("short reads cannot masquerade as UTF-8 transcoding even when a round-trip length coincides", async () => {
  for (const charset of ["utf-16le", "utf-16be"]) {
    const original = iconv.encode("ABCD", charset), truncated = original.subarray(0, original.length / 2);
    const candidate = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(truncated);
    assert.equal(iconv.encode(candidate, charset).length, original.length, "a length/round-trip test alone would accept this truncated UTF-16 body");
    await assert.rejects(read(payload(truncated, charset, original.length)), code("READ_FAILED"));
  }
});

test("a valid fallback in one message does not hide a damaged later message or change the source reply", async () => {
  const text = "Valve × 1", originalSize = iconv.encode(text, "iso-8859-1").length;
  const first = message(payload(Buffer.from(text), "iso-8859-1", originalSize));
  const second = message(payload(Buffer.from("Broken ×"), "iso-8859-1", 9999), "m2");
  const source = thread([first, second]), before = structuredClone(source);
  await assert.rejects((await bindClient(account, service({ getThread: async () => source }))).thread({ threadId: "t1" }), code("READ_FAILED"));
  assert.deepEqual(source, before);
});
