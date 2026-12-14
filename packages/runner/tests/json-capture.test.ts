import assert from "node:assert/strict";
import test from "node:test";
import { conversationJson } from "../conversation/json.ts";
import { RunnerError } from "../errors.ts";
import { captureSummary } from "../result-summary.ts";
import { captureJsonObjectPayload, checkCaptured, copyJson } from "../value.ts";
import type { RunnerErrorCode } from "../types.ts";

const captures = [
  { phase: "capture", copy: copyJson },
  { phase: "conversation.capture", copy: (value: unknown) => conversationJson(value, 100_000_000) },
];
const failure = (phase: string, code: RunnerErrorCode = "INVALID_ARGUMENT") =>
  (cause: unknown) => RunnerError.is(cause) && cause.code === code && cause.phase === phase;

test("both JSON entries reject unsafe data without running input hooks", () => {
  let calls = 0;
  const hook = () => { calls++; throw new Error("input hook"); };
  class ArraySubclass extends Array<number> {}
  const cycle: unknown[] = []; cycle.push({ cycle });
  const { proxy, revoke } = Proxy.revocable([], {}); revoke();
  const rejected: [string, unknown][] = [
    ["enumerable getter", Object.defineProperty({}, "field", { enumerable: true, get: hook })],
    ["enumerable toJSON function", { toJSON: hook }],
    ["Proxy", new Proxy({}, { ownKeys: hook, getPrototypeOf: hook, get: hook })],
    ["revoked array Proxy", proxy],
    ["enumerable symbol", { [Symbol("field")]: 1 }],
    ["sparse array", new Array(1)],
    ["sparse array with extra key", Object.assign(new Array(1), { extra: 1 })],
    ["hidden array index", Object.defineProperty([1], "0", { enumerable: false })],
    ["getter array index", Object.defineProperty([1], "0", { get: hook })],
    ["extra enumerable array field", Object.assign([1], { extra: 1 })],
    ["array subclass", new ArraySubclass(1, 2)],
    ["custom object prototype", Object.create({ field: 1 })],
    ["cycle", cycle],
    ["ill-formed string", "\ud800"],
    ["ill-formed key", { ["\udc00"]: 1 }],
    ["nonfinite number", Infinity],
    ["undefined", undefined],
  ];
  for (const { phase, copy } of captures) {
    for (const [name, value] of rejected) {
      assert.throws(() => copy(value), failure(phase), name);
      assert.throws(() => copy({ nested: value }), failure(phase), `nested ${name}`);
    }
  }
  assert.equal(calls, 0);
});

test("only Conversation ignores hidden metadata on otherwise valid objects and arrays", () => {
  let calls = 0;
  const hook = () => { calls++; throw new Error("metadata hook"); };
  for (const key of ["toJSON", "\ud800", Symbol("metadata")]) {
    for (const descriptor of [{ value: hook }, { get: hook }]) {
      const object = Object.defineProperty({ visible: -0 }, key, descriptor);
      const array = Object.defineProperty([-0], key, descriptor);
      for (const value of [object, array]) assert.throws(() => copyJson(value), failure("capture"));
      assert.deepEqual(conversationJson(object, 14), { __proto__: null, visible: -0 });
      assert.deepEqual(conversationJson(array, 4, "INVALID_DATA", { depth: 1, nodes: 2 }), [-0]);
    }
  }
  assert.equal(calls, 0);
});

test("both JSON entries preserve data keys and signed zero, and split shared references", () => {
  const shared = Object.setPrototypeOf({ zero: -0, toJSON: "ordinary data", ["__proto__"]: [1] }, null);
  const value = { first: shared, second: shared };
  for (const { copy } of captures) {
    const result = copy(value);
    assert.deepEqual(result, { __proto__: null, first: shared, second: shared });
    const { first, second } = result as typeof value;
    assert.notEqual(first, second);
    assert.notEqual(first, shared);
    assert.notEqual(first.__proto__, second.__proto__);
    assert.notEqual(first.__proto__, shared.__proto__);
    assert(Object.hasOwn(first, "__proto__"));
    assert(Object.is(first.zero, -0));
  }
});

test("depth defaults and Conversation record override are inclusive (root depth zero)", () => {
  let value: unknown = null;
  for (let depth = 1; depth <= 257; depth++) {
    value = [value];
    if (depth === 128) assert.deepEqual(conversationJson(value, 1000), value);
    if (depth === 129) assert.throws(() => conversationJson(value, 1000), failure("conversation.capture"));
    const recordLimits = { depth: 256, nodes: 1_000_000 };
    if (depth === 256) {
      assert.deepEqual(copyJson(value), value);
      assert.deepEqual(conversationJson(value, 100_000_000, "INVALID_DATA", recordLimits), value);
    }
    if (depth === 257) {
      assert.throws(() => copyJson(value), failure("capture"));
      assert.throws(() => conversationJson(value, 100_000_000, "INVALID_DATA", recordLimits), failure("conversation.capture", "INVALID_DATA"));
    }
  }
});

test("node defaults and overrides count the root and each occurrence of a shared value", () => {
  const narrow = new Array<null>(99_999).fill(null);
  assert.equal((conversationJson(narrow, 1_000_000) as unknown[]).length, narrow.length);
  narrow.push(null);
  assert.throws(() => conversationJson(narrow, 1_000_000), failure("conversation.capture"));

  const wide = new Array<null>(999_999).fill(null);
  assert.equal((copyJson(wide) as unknown[]).length, wide.length);
  wide.push(null);
  assert.throws(() => copyJson(wide), failure("capture"));

  const shared = { __proto__: null, field: null };
  for (const nodes of [5, 4]) {
    const limits = { depth: 2, nodes };
    const copies = [
      { phase: "custom.phase", copy: () => copyJson([shared, shared], "INVALID_DATA", "custom.phase", limits) },
      { phase: "conversation.capture", copy: () => conversationJson([shared, shared], 100, "INVALID_DATA", limits) },
    ];
    for (const { phase, copy } of copies) {
      if (nodes === 5) assert.deepEqual(copy(), [shared, shared]);
      else assert.throws(copy, failure(phase, "INVALID_DATA"));
    }
  }
});

test("both byte budgets accept the exact compact UTF-8 length and reject one byte less", () => {
  const cases: [unknown, string][] = [
    [-0, "-0"], [true, "true"], [false, "false"], [null, "null"], [1e+21, "1e+21"],
    [[], "[]"], [{ __proto__: null }, "{}"],
    ["\"\\\n\t\u0000中文🙂", String.raw`"\"\\\n\t\u0000中文🙂"`],
    [{ __proto__: null, ["\"中文🙂"]: [-0, null], control: "\r" }, String.raw`{"\"中文🙂":[-0,null],"control":"\r"}`],
  ];
  for (const [input, encoded] of cases) {
    const bytes = Buffer.byteLength(encoded);
    assert.deepEqual(copyJson(input, "INVALID_DATA", "custom.phase", { depth: 10, nodes: 10, bytes }), input);
    assert.deepEqual(conversationJson(input, bytes), input);
    assert.throws(() => copyJson(input, "INVALID_DATA", "custom.phase", { depth: 10, nodes: 10, bytes: bytes - 1 }), failure("custom.phase", "INVALID_DATA"));
    assert.throws(() => conversationJson(input, bytes - 1), failure("conversation.capture"));
  }
});

test("object payload and summary wrappers preserve byte limits, root policy and error mapping", () => {
  assert.throws(() => captureJsonObjectPayload([], "INVALID_DATA", "audit"), failure("audit", "INVALID_DATA"));
  assert.equal(checkCaptured({ get field() { throw new Error("input hook"); } }, (value): value is never => {
    assert.fail(`validation must not see unsafe data: ${typeof value}`);
  }), false);
  // {"text":""} contributes 11 bytes. Use ASCII so string length is payload byte length.
  for (const [bytes, copy, reject] of [
    [1_000_000, captureSummary, failure("summarize_run", "INVALID_DATA")],
    [100_000_000, captureJsonObjectPayload, failure("capture")],
  ] as const) {
    const text = "x".repeat(bytes - 11);
    assert.equal(copy({ text }).text, text);
    assert.throws(() => copy({ text: text + "x" }), reject);
  }
  const time = "x".repeat(4_094);
  assert.equal(conversationJson(time, 4_096), time);
  assert.throws(() => conversationJson(time + "x", 4_096), failure("conversation.capture"));
});

test("Conversation measures serialized copies, including inherited array serialization hooks", () => {
  const input = [null];
  const saved = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
  const receivers: unknown[] = [];
  let strict: unknown, conversation: unknown;
  Object.defineProperty(Array.prototype, "toJSON", { configurable: true, value(this: unknown) {
    receivers.push(this);
    return 0;
  } });
  try {
    strict = copyJson(input, "INVALID_ARGUMENT", "capture", { depth: 1, nodes: 2, bytes: 6 });
    assert.equal(receivers.length, 0);
    conversation = conversationJson(input, 1);
  } finally {
    if (saved) Object.defineProperty(Array.prototype, "toJSON", saved);
    else Reflect.deleteProperty(Array.prototype, "toJSON");
  }
  assert.deepEqual(strict, [null]);
  assert.deepEqual(conversation, [null]);
  assert.equal(receivers.length, 1);
  assert.equal(receivers[0], conversation);
  assert.notEqual(receivers[0], input);
});
