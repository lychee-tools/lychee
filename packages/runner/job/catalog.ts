/** Execution-only collection admission. Discovery/reading remain in the lower history layer. */
import { discoverJobs, savedResults } from "../store/job-catalog.ts";
import { replaceJobResults } from "./result-files.ts";

/** Never repair existing material; a published empty owner stays valid on later startup failures. */
export async function admitJob(root: string, jobId: string): Promise<void> {
  const catalog = await discoverJobs(root);
  if (catalog.owners.has(jobId)) { await savedResults(root, catalog, [jobId]); return; }
  await replaceJobResults(root, jobId, []);
}
