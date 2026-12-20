/** Caller-facing request budgets and independent defensive response limits. */
// Node's setTimeout delay is bounded by the largest signed 32-bit integer.
export const maxTimeoutMs = 2_147_483_647;
export const maxPdfBytes = 50_000_000;
export const maxPdfBase64Bytes = 4 * Math.ceil((maxPdfBytes - 1) / 3);

const jsonShape = { depth: 128, nodes: 100_000 } as const;
export const requestJsonLimits = {
  // Keep the PDF allowance separate, with headroom for the JSON envelope, instructions and schema.
  generate: { ...jsonShape, bytes: maxPdfBase64Bytes + 3_333_332 },
  standard: { ...jsonShape, bytes: 10_000_000 },
} as const;
export const chatToolLimits = { declarations: 64, preparedBytes: 1_000_000 } as const;

const standardResponseBytes = 10_000_000;
export const responseJsonLimits = {
  output: { ...jsonShape, bytes: standardResponseBytes },
  // Diagnostics can include JSON answer text as a JSON string, with a second layer of escapes.
  diagnostics: { ...jsonShape, bytes: 25_000_000 },
  sources: { ...jsonShape, bytes: 2_000_000 },
} as const;
export const responseByteLimits = {
  chat: standardResponseBytes, search: standardResponseBytes, usageObservation: standardResponseBytes,
  errorPreview: 16 * 1024,
} as const;
