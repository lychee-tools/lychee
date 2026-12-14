/** Observe an entire test turn; cancellation is not delivery of its terminal. */
import assert from "node:assert/strict";
import { hangGuardMs } from "../hang-guard.ts";

export async function observeThroughTurnEnd<Row extends { type: string }>(
  handle: { subscribeRecords(input: { signal: AbortSignal }): AsyncIterable<Row> },
): Promise<Row[]> {
  const rows: Row[] = [];
  for await (const row of handle.subscribeRecords({ signal: AbortSignal.timeout(hangGuardMs) })) {
    rows.push(row);
    if (row.type === "turn.end") return rows;
  }
  return assert.fail("Subscription ended before observing turn.end");
}
