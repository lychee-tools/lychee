/** Test helpers must use the same canonical root keys as the Runner. */
import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import test from "node:test";
import { conversationTesting } from "../../conversation/runner.ts";
import { fixture } from "../fixtures.ts";
import { conversationFixture } from "./fixtures.ts";

test("Runner fixtures return canonical parents, including when TMPDIR is an alias", async t => {
  const job = await fixture(t), conversation = await conversationFixture(t);
  assert.equal(job.parent, await realpath(job.parent), "Job fixture");
  assert.equal(conversation.parent, await realpath(conversation.parent), "Conversation fixture");
});

test("observation hooks reject when no owner exists; cleanup can still release", async t => {
  const { recordDirectory } = await conversationFixture(t);
  await assert.rejects(conversationTesting.flush(recordDirectory, "unused"), /No Conversation owner/);
  await assert.rejects(conversationTesting.drain(recordDirectory), /No Conversation owner/);
  await conversationTesting.releaseOwner(recordDirectory);
});
