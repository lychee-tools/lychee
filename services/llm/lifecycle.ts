/** Own accepted invocations and their transport/cleanup work until disposal. */
export function clientLifetime(auditFailure: (cause: unknown) => boolean) {
  let accepting = true, disposal: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>(), background = new Set<Promise<unknown>>(), faults: unknown[] = [];
  function observe<T>(invoke: () => Promise<T>, cleanup = false): Promise<T> {
    const completion = Promise.withResolvers<void>();
    const settled = () => { background.delete(completion.promise); completion.resolve(); };
    // Child cleanup/transport must be owned before starting it, including reentrant callbacks.
    background.add(completion.promise);
    let promise: Promise<T>;
    try { promise = invoke(); } catch (cause) { promise = Promise.reject(cause); }
    void promise.then(settled, cause => { if (cleanup) faults.push(cause); settled(); });
    return promise;
  }
  function track<T>(invoke: () => Promise<T>): Promise<T> {
    const completion = Promise.withResolvers<void>();
    const settled = () => { pending.delete(completion.promise); completion.resolve(); };
    let promise: Promise<T>;
    try {
      if (!accepting) throw Object.assign(new Error("LLM client is closed."), { code: "CONTEXT_CLOSED" });
      pending.add(completion.promise);
      promise = invoke();
    } catch (cause) { promise = Promise.reject(cause); }
    void promise.then(settled, cause => { if (auditFailure(cause)) faults.push(cause); settled(); });
    return promise;
  }
  function dispose(): Promise<void> {
    accepting = false;
    return disposal ??= (async () => {
      await Promise.allSettled([...pending]);
      // Cancelled/deadline responses can precede transport, initialization and credential cleanup.
      // Those paths may register child work while draining; wait to quiescence, without cancelling IO.
      while (background.size) await Promise.allSettled([...background]);
      if (faults.length) throw new AggregateError(faults, "LLM audit or resource cleanup failed.");
    })();
  }
  return { track, observe, dispose };
}
