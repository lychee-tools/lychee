/** Synthetic archival payloads for package-local native schema regressions. No IO or model calls. */
export const auditId = "12345678-1234-4123-8123-123456789abc";
export const structuredOperations = ["generate", "search"] as const;
export function structuredAuditCases(operation: typeof structuredOperations[number]) {
  const input = operation === "generate"
    ? { instructions: "Synthetic instructions", input: "", outputSchema: {} }
    : { query: "Synthetic query", outputSchema: {} };
  const request = { callId: auditId, operation, request: input, timeoutMs: 300_000, parameters: {} };
  const response = { callId: auditId, operation, response: { status: "completed", output: { nested: [null, false, 0, "", { value: [1] }] },
    ...(operation === "search" ? { sources: [{ title: "", url: "https://example.test/synthetic" }] } : {}) }, metadata: { elapsedMs: 0 } };
  const failures = (["refused", "incomplete", "failed"] as const).map(status => ({ ...response,
    response: { status, error: { code: status === "refused" ? "REFUSED" : status === "incomplete" ? "INCOMPLETE" : "INVALID_OUTPUT", message: "Synthetic failure" } },
    candidate: [false, null, { unvalidated: true }], diagnostics: { partial: "", events: [{ action: "search" }] },
    metadata: { elapsedMs: 1, tokenUsage: { inputTokens: 10, outputTokens: 3 },
      ...(operation === "search" ? { webSearchUsage: { searchCalls: 2, complete: false } } : {}) },
  }));
  const requests = [request,
    { ...request, provider: "", model: "", timeoutMs: 0, parameters: { nested: [null, { flag: false }] },
      request: { ...input, outputSchema: { type: "historical-nonsense", properties: false, $ref: "https://example.test/not-fetched", saved: [null, 1] } } },
    ...(operation === "generate" ? [{ ...request, request: { ...input, input: { filename: "historical-file", dataBase64: "not-current-base64" } } }] : []),
  ];
  const responses = [response, ...failures,
    ...["", false, 0, null, [], {}].map(output => ({ ...response, response: { ...response.response, output }, candidate: output, diagnostics: {} })),
    { ...response, metadata: { elapsedMs: 0, provider: "", model: "", responseId: "",
      tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      ...(operation === "search" ? { webSearchUsage: { searchCalls: 0, complete: true } } : {}) } },
  ];
  const badRequests = [
    { ...request, extra: true }, { ...request, operation: "other" }, { ...request, timeoutMs: -1 }, { ...request, timeoutMs: 0.5 },
    { ...request, timeoutMs: Number.MAX_SAFE_INTEGER + 1 }, { ...request, parameters: [] }, { ...request, provider: null },
    { ...request, request: { ...input, extra: true } },
    ...[null, [], true, "schema"].map(outputSchema => ({ ...request, request: { ...input, outputSchema } })),
    ...(operation === "generate" ? [
      { ...request, request: { ...input, instructions: " " } },
      ...[null, [], { filename: "x", dataBase64: "" }, { filename: "x", dataBase64: "x", extra: true }].map(inputValue => ({ ...request, request: { ...input, input: inputValue } })),
    ] : [{ ...request, request: { ...input, query: " " } }]),
  ];
  for (const field of ["operation", "request", "timeoutMs", "parameters"] as const) {
    const missing: Record<string, unknown> = { ...request }; delete missing[field]; badRequests.push(missing as typeof request);
  }
  for (const field of Object.keys(input)) {
    const missing: Record<string, unknown> = { ...input }; delete missing[field]; badRequests.push({ ...request, request: missing } as typeof request);
  }
  const badResponses = [
    { ...response, extra: true }, { ...response, operation: "other" }, { ...response, candidate: () => 1 },
    { ...response, diagnostics: [] }, { ...response, diagnostics: null }, { ...response, response: { ...response.response, extra: true } },
    { ...response, response: { status: "completed" } }, { ...response, response: { status: "cancelled" } },
    ...[{}, { elapsedMs: -1 }, { elapsedMs: 0, extra: true }, { elapsedMs: 0, tokenUsage: null },
      { elapsedMs: 0, tokenUsage: { inputTokens: 1 } }, { elapsedMs: 0, tokenUsage: { inputTokens: 1, outputTokens: 0, extra: true } },
      { elapsedMs: 0, tokenUsage: { inputTokens: 0, outputTokens: 0, reasoningTokens: -1 } },
      { elapsedMs: 0, webSearchUsage: { searchCalls: 0 } }, { elapsedMs: 0, webSearchUsage: { searchCalls: 0.5, complete: true } },
      { elapsedMs: 0, webSearchUsage: { searchCalls: 0, complete: true, extra: true } }].map(metadata => ({ ...response, metadata })),
    ...[{ status: "failed" }, { status: "failed", error: { code: "OTHER", message: "x" } },
      { status: "failed", error: { code: "TRANSPORT", message: " " } },
      { status: "failed", error: { code: "TRANSPORT", message: "x", extra: true } },
      { status: "failed", error: { code: "TRANSPORT", message: "x" }, output: null }].map(result => ({ ...response, response: result })),
    ...(operation === "search" ? [undefined, null, {}, [{ title: "x" }], [{ title: "x", url: "https://example.test", extra: true }]]
      .map(sources => ({ ...response, response: { ...response.response, sources } }))
      : [{ ...response, response: { ...response.response, sources: [] } }]),
  ];
  for (const field of ["operation", "response", "metadata"] as const) {
    const missing: Record<string, unknown> = { ...response }; delete missing[field]; badResponses.push(missing as typeof response);
  }
  return { requests, responses, badRequests, badResponses };
}
