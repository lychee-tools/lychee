/** Offline Runner tests use explicitly injected Service and Chat clients. */
globalThis.fetch = async () => { throw new Error("Runner tests forbid network requests"); };
