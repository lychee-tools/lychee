// This script runs beside the examples in the isolated consumer project.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import rawRecordSchema from "@lychee-tools/runner/schemas/job-record.schema.json" with { type: "json" };
import runResultSchema from "@lychee-tools/runner/schemas/job-result.schema.json" with { type: "json" };

const ajv = new Ajv({ strict: true, allErrors: true });
addFormats(ajv);

async function validateFiles(directory, validate) {
  const paths = (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map(entry => join(entry.parentPath, entry.name));
  assert.ok(paths.length > 0, `No JSONL files in ${directory}`);
  let rows = 0;
  for (const path of paths) {
    const content = await readFile(path, "utf8");
    assert.ok(content.endsWith("\n"), `${path}: expected complete JSONL records`);
    for (const [index, line] of content.slice(0, -1).split("\n").entries()) {
      try {
        const row = JSON.parse(line);
        assert.ok(validate(row), ajv.errorsText(validate.errors));
      } catch (error) {
        throw new Error(`${path}:${index + 1}: ${error.message}`, { cause: error });
      }
      rows++;
    }
  }
  return rows;
}

const checkRecord = ajv.compile(rawRecordSchema), checkResult = ajv.compile(runResultSchema);
for (const directory of process.argv.slice(2)) {
  const records = await validateFiles(join(directory, "jobs"), checkRecord);
  const results = await validateFiles(join(directory, "results", "jobs"), checkResult);
  console.log(`Validated ${records} raw records and ${results} result rows in ${directory}`);
}
