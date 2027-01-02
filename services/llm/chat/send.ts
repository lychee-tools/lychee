/** Per-invocation cancellation/deadline arbitration; late transport results never produce a second result. */
import type { ChatObservations, ChatReply, PreparedChat } from "../pi/types.ts";
import { LlmCallError, publicError } from "../errors.ts";
import { isAborted, onAbort, onAuditFailure } from "../request-abort.ts";
import { captureChatJson } from "./input.ts";
import { responseJsonLimits } from "../limits.ts";
export async function sendChat<Item>(prepared: PreparedChat<Item>, timeoutMs: number, abortSignal?: AbortSignal,
  observe: <T>(invoke: () => Promise<T>) => Promise<T> = invoke => invoke(), auditSignal?: AbortSignal): Promise<ChatReply<Item>> {
  const controller = new AbortController();
  let stopped: "cancelled" | "timeout" | undefined, settled = false;
  let resolve!: (reply: ChatReply<Item>) => void, reject!: (reason: unknown) => void;
  const result = new Promise<ChatReply<Item>>((yes, no) => { resolve = yes; reject = no; });
  function stop(kind: "cancelled" | "timeout") {
    if (settled || stopped) return;
    stopped = kind;
    controller.abort(new LlmCallError(kind === "timeout" ? "TIMEOUT" : "TRANSPORT", "Model request stopped."));
    // Give a cooperative parser an opportunity to preserve its current usage snapshot.
    queueMicrotask(() => {
      if (settled) return; settled = true;
      let partial: ChatObservations = {};
      try {
        const snapshot = captureChatJson(prepared.observations(), "INVALID_OUTPUT", responseJsonLimits.output);
        if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) && Object.hasOwn(snapshot, "tokenUsage")) {
          partial = { tokenUsage: snapshot.tokenUsage as ChatObservations["tokenUsage"] };
        }
      } catch { /* Missing partial usage does not change the established cancellation or timeout. */ }
      resolve(kind === "cancelled" ? { ...partial, status: "cancelled" }
        : { ...partial, status: "failed", error: publicError("TIMEOUT", "chat") });
    });
  }
  const dispose = onAbort(abortSignal, () => {
    // The host can forward a scope fault before our audit listener runs.
    if (!isAborted(auditSignal)) stop("cancelled");
  });
  const unlisten = onAuditFailure(auditSignal, controller);
  const timer = setTimeout(() => stop("timeout"), timeoutMs);
  const pending = observe(() => Promise.resolve().then(() => {
    controller.signal.throwIfAborted();
    return prepared.send({ signal: controller.signal, timeoutMs });
  }));
  void pending.then(reply => {
    if (settled || stopped) return; settled = true; resolve(reply);
  }, cause => { if (settled || stopped) return; settled = true; reject(cause); });
  try { return await result; }
  finally { dispose(); unlisten(); clearTimeout(timer); }
}
