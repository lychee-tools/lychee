/** Track only admitted work; registration precedes any call into user code. */
export function track<T>(pending: Set<Promise<unknown>>, start: (resolve: (value: T) => void, reject: (cause: unknown) => void) => void): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  pending.add(promise);
  void promise.then(() => pending.delete(promise), () => pending.delete(promise));
  try { start(resolve, reject); } catch (cause) { reject(cause); }
  return promise;
}

// Intrinsic then checks for a native Promise without reading an arbitrary thenable's then.
export function observe<T>(value: unknown, resolve: (value: T) => void, reject: (cause: unknown) => void): void {
  Reflect.apply(Promise.prototype.then, value, [resolve, reject]);
}

export async function drain(pending: Set<Promise<unknown>>): Promise<void> {
  while (pending.size) await Promise.allSettled(pending);
}
