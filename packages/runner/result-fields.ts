/** Schema and time primitives shared by the independent result readers. */

// Service names are open; safety and the whole-mapping budget are checked after capture.
export const resultSummary = { type: "object", properties: {}, additionalProperties: {} } as const;

export const resultTime = { type: "string", pattern: "^\\d{4}-\\d\\d-\\d\\dT(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d\\.\\d{3}Z(?![\\s\\S])", format: "date-time" } as const;
export const resultFields = { type: { type: "string", const: "run.result" } as const, startedAt: resultTime, endedAt: resultTime };
/** Derive canonical milliseconds from an already validated record timestamp; source bytes stay untouched. */
export function resultTimestamp(at: string): string { return new Date(at).toISOString(); }
export function canonical(at: string): boolean { return Number.isFinite(Date.parse(at)) && resultTimestamp(at) === at; }
