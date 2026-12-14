/** Exports the persisted RunRecord TypeBox schemas as draft-07 JSON Schema files (RECORDS.md). */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { jobRecordEnvelopeSchema } from "../job/record-schema.ts";
import { conversationRecordSchema } from "../conversation/contracts.ts";
import { conversationInfoSchema, conversationRunResultSchema } from "../conversation/results.ts";
import { jobRunResultSchema } from "../job/result-schema.ts";

const sources: Record<string, { title: string; schema: object }> = {
  "job-record": { title: "Lychee Runner job record", schema: jobRecordEnvelopeSchema },
  "conversation-record": { title: "Lychee Runner conversation record", schema: conversationRecordSchema },
  "job-result": { title: "Lychee Runner job result", schema: jobRunResultSchema },
  "conversation-result": {
    title: "Lychee Runner conversation result",
    schema: Type.Union([conversationInfoSchema, conversationRunResultSchema]),
  },
};
const draft07 = "http://json-schema.org/draft-07/schema#";

/** Deterministic file contents keyed by file name, with publication metadata. */
export function renderSchemas(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [name, { title, schema }] of Object.entries(sources)) {
    const plain = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
    files[`${name}.schema.json`] = JSON.stringify({ $schema: draft07, title, ...plain }, null, 2) + "\n";
  }
  return files;
}

if (import.meta.main) {
  const directory = resolve(import.meta.dirname, "../schemas");
  mkdirSync(directory, { recursive: true });
  for (const [name, text] of Object.entries(renderSchemas())) writeFileSync(join(directory, name), text);
}
