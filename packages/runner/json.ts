/** Canonical JSON fingerprints, independent of Job summary or conversation state. */
import { createHash } from "node:crypto";
import type { JsonValue } from "@lychee-tools/contract";

// Node 24 provides this native API; the installed TypeScript lib has no declaration yet.
const nativeJson = JSON as typeof JSON & { rawJSON(text: string): unknown };
/** Serialize already safely captured JSON on Node 24, preserving every signed zero on disk. */
export function stringifyJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => Object.is(item, -0) ? nativeJson.rawJSON("-0") : item);
}

/** Compare complete audit records without retaining large PDF/model payloads in memory. */
export function fingerprint(value: JsonValue): string {
  const hash = createHash("sha256");
  function visit(value: JsonValue) {
    if (Array.isArray(value)) { hash.update("["); for (const item of value) { visit(item); hash.update(","); } hash.update("]"); }
    else if (value && typeof value === "object") {
      hash.update("{");
      for (const key of Object.keys(value).sort()) { hash.update(JSON.stringify(key) + ":"); visit(value[key]); hash.update(","); }
      hash.update("}");
    } else hash.update(Object.is(value, -0) ? "-0" : JSON.stringify(value));
  }
  visit(value);
  return hash.digest("hex");
}
