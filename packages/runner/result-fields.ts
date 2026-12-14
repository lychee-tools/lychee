/** Schema and time primitives shared by the independent result readers. */
import { Type } from "typebox";
import type { JsonValue } from "@lychee-tools/contract";

// Service names are open; safety and the whole-mapping budget are checked after capture.
export const resultSummary = Type.Unsafe<Record<string, JsonValue>>(Type.Object({}, { additionalProperties: Type.Unsafe<JsonValue>({}) }));

export const resultTime = Type.String({ pattern: "^\\d{4}-\\d\\d-\\d\\dT(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d\\.\\d{3}Z(?![\\s\\S])", format: "date-time" });
export const resultFields = { type: Type.Literal("run.result"), startedAt: resultTime, endedAt: resultTime };
/** Derive canonical milliseconds from an already validated record timestamp; source bytes stay untouched. */
export function resultTimestamp(at: string): string { return new Date(at).toISOString(); }
export function canonical(at: string): boolean { return Number.isFinite(Date.parse(at)) && resultTimestamp(at) === at; }
