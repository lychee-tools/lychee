/** Resource-free test clients still enforce admission and drain their observable async methods. */
export function fakeClient<T extends object>(methods: T): T & { [Symbol.asyncDispose](): Promise<void> } {
  let accepting = true, disposal: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  const bound = Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, function(this: unknown, ...args: unknown[]) {
    const completion = Promise.withResolvers<void>();
    const settled = () => { pending.delete(completion.promise); completion.resolve(); };
    let promise: Promise<unknown>;
    try {
      if (!accepting) throw Object.assign(new Error("Fake client is closed."), { code: "CONTEXT_CLOSED" });
      pending.add(completion.promise);
      promise = Promise.resolve(Reflect.apply(method, this, args));
    } catch (cause) { promise = Promise.reject(cause); }
    void promise.then(settled, settled);
    return promise;
  }]));
  return Object.assign(bound, { [Symbol.asyncDispose](): Promise<void> {
    accepting = false;
    return disposal ??= Promise.allSettled([...pending]).then(() => undefined);
  } }) as T & { [Symbol.asyncDispose](): Promise<void> };
}
