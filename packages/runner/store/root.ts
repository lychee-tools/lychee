/** Resolve the shared record directory; every other root entry is outside the layout and ignored. */
import { rootDirectory } from "./files.ts";

export async function historyRoot(directory: string, create: boolean): Promise<string | null> {
  return rootDirectory(directory, create);
}
