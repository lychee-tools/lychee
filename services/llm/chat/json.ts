/** JSON encoding for captured Chat data, preserving signed zero in wire bodies and audit hashes. */
// Node 24 provides the native API; the installed TypeScript lib does not declare it.
const nativeJson = JSON as typeof JSON & { rawJSON(text: string): unknown };
export function stringifyChatJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => Object.is(item, -0) ? nativeJson.rawJSON("-0") : item);
}
