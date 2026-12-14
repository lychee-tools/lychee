/** Long Job ownership uses the common pinned flock lease; run/rebuild share jobs.lock. */
import { withCleanup } from "../errors.ts";
import { acquireNamedLock } from "../store/lock.ts";

export type JobLock = (() => Promise<void>) & { check(): Promise<void> };
export async function acquireJobLock(root: string): Promise<JobLock> {
  const lease = await acquireNamedLock(root, "jobs.lock", "lock");
  return Object.assign(() => withCleanup(() => lease.check(), () => lease.release()), { check: lease.check });
}
