import { jobResult, readSavedPrefix } from "./assertions.ts";

import assert from "node:assert/strict";
import test from "node:test";
import { audits, fixture, llmAudit, rawRecords, saveRun } from "../fixtures.ts";

test("valid falsey model outputs, empty text input and search sources retain their facts", async t => {
  const f = await fixture(t);
  for (const [index, output] of [null, false, 0, "", {}, []].entries()) {
    const { before, after } = audits(`valid-${index}`, undefined, index % 2 ? "search" : "generate");
    if (before.operation === "generate") before.request.input = "";
    after.response = after.operation === "search"
      ? { status: "completed", output, sources: [{ title: "", url: "https://example.test/" }] }
      : { status: "completed", output };
    const raw = rawRecords(`valid-${index}`);
    raw.push(llmAudit(before, "request"));
    raw.push(llmAudit(after, "response"));
    raw.push({ type: "job.end", status: "completed" });
    await saveRun(f.directory, `valid-${index}`, raw.result);
    await f.runner.rebuildJobResults();
    assert.equal((jobResult(await f.runner.getRunResult(`valid-${index}`)))?.status, "completed");
    assert.deepEqual(await readSavedPrefix(f.runner, f.directory, `valid-${index}`), JSON.parse(JSON.stringify(raw.result)));
  }
});

test("service-owned evidence preserves false, null, signed zero and diagnostic JSON", async t => {
  const f = await fixture(t), raw = rawRecords("service-evidence"), { after } = audits("evidence");
  after.response = { status: "completed", output: { n: "NEGATIVE_ZERO", ok: false, none: null } };
  after.candidate = { raw: "NEGATIVE_ZERO", ok: false, none: null };
  after.diagnostics = { raw: "NEGATIVE_ZERO", ok: false, none: null };
  raw.push(llmAudit(after, "response"));
  raw.push({ type: "job.end", status: "completed" });
  const path = await saveRun(f.directory, "service-evidence", raw.result);
  const { readFile, writeFile } = await import("node:fs/promises");
  const text = (await readFile(path, "utf8")).replaceAll('"NEGATIVE_ZERO"', "-0");
  await writeFile(path, text);
  const entries = (await readSavedPrefix(f.runner, f.directory, "service-evidence"))!;
  const data = (entries[1] as unknown as { data: { response: { output: { n: number; ok: boolean; none: null } }; candidate: { raw: number }; diagnostics: { raw: number; ok: boolean; none: null } } }).data;
  assert.ok(Object.is(data.response.output.n, -0));
  assert.ok(Object.is(data.candidate.raw, -0));
  assert.ok(Object.is(data.diagnostics.raw, -0));
  assert.equal(data.response.output.ok, false);
  assert.equal(data.diagnostics.none, null);
});
