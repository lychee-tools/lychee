/** The committed JSON Schema files (schemas/, RECORDS.md) are exactly what the code schemas export. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { renderSchemas } from "../scripts/generate-schemas.ts";

const directory = resolve(import.meta.dirname, "../schemas");

test("committed JSON Schema files match the code schemas", () => {
  const expected = renderSchemas();
  const committed = readdirSync(directory).sort();
  assert.deepEqual(committed, Object.keys(expected).sort());
  for (const [name, text] of Object.entries(expected)) {
    assert.equal(readFileSync(resolve(directory, name), "utf8"), text, `${name} is stale: run npm run generate:schemas --workspace @lychee-tools/runner`);
  }
});

test("published JSON Schema files have non-empty, unique top-level titles", () => {
  const titles = new Set<string>();
  for (const name of Object.keys(renderSchemas())) {
    const { title } = JSON.parse(readFileSync(resolve(directory, name), "utf8")) as { title?: unknown };
    assert.ok(typeof title === "string" && title.trim().length > 0, `${name} must have a non-empty title`);
    assert.ok(!titles.has(title.trim()), `${name} has a duplicate title: ${title}`);
    titles.add(title.trim());
  }
});

const ajv = new Ajv({ strict: true, allErrors: true });
addFormats(ajv);

test("committed JSON Schema files are draft-07 and compile under strict validation", () => {
  for (const name of Object.keys(renderSchemas())) {
    const schema = JSON.parse(readFileSync(resolve(directory, name), "utf8")) as { $schema?: string };
    assert.equal(schema.$schema, "http://json-schema.org/draft-07/schema#", name);
    assert.ok(ajv.compile(schema), name);
  }
});

test("Conversation result schema requires each line to match its type", () => {
  const schema = JSON.parse(readFileSync(resolve(directory, "conversation-result.schema.json"), "utf8")) as object;
  const validate = ajv.compile(schema);
  const at = "2026-01-01T00:00:00.000Z";
  const conversationId = "r00000001";
  const info = { type: "conversation.info", conversationId, createdAt: at, updatedAt: at };
  const result = { type: "run.result", conversationId, turnSequence: 2, startedAt: at, endedAt: at, summary: {}, status: "completed" };
  assert.ok(validate(info), "accepts an info line");
  assert.ok(validate(result), "accepts a run-result line");
  assert.equal(validate({ ...info, type: result.type }), false, "rejects info fields tagged as a run result");
  assert.equal(validate({ ...result, type: info.type }), false, "rejects run-result fields tagged as info");
  assert.equal(validate({ ...info, type: "unknown" }), false, "rejects an unknown type");
});
