import type { BigIntStats } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { posix } from "node:path";
import { directory, metadata, osCode, sameIdentity } from "./files.js";
import { FileSystemError, type CreateDirectoryOutcome, type CreateDirectoryRequest } from "./protocol.js";

// Internal seam for exercising partial failure without relying on account permissions.
export const createDirectoryIo = { mkdir };
const noCreation = new Set([
  "EACCES", "EDQUOT", "EEXIST", "EINVAL", "ELOOP", "ENAMETOOLONG", "ENOENT", "ENOSPC", "ENOTDIR", "EPERM", "EROFS",
]);

export async function createDirectory(root: string, rootIdentity: BigIntStats, request: CreateDirectoryRequest,
  outcome: CreateDirectoryOutcome): Promise<void> {
  const absolute = (path: string) => posix.join(root, path);
  async function checkParent(path: string, identity: BigIntStats) {
    if (!sameIdentity(rootIdentity, await directory(root)) || path !== "" && !sameIdentity(identity, await directory(absolute(path)))) {
      throw new FileSystemError("REVALIDATE");
    }
  }

  async function step(parent: string, name: string, identity: BigIntStats, reuse: boolean): Promise<BigIntStats> {
    const path = posix.join(parent, name);
    async function existingDirectory(): Promise<BigIntStats | undefined> {
      const stat = await metadata(absolute(path));
      if (!stat) return undefined;
      if (!stat.isDirectory()) throw new FileSystemError("INVALID_REQUEST");
      // Only reuse the spelling stored on disk; lookup alone also resolves volume aliases.
      const spelling = Buffer.from(name);
      const names = await readdir(absolute(parent), { encoding: "buffer" });
      await checkParent(parent, identity);
      if (!sameIdentity(stat, await metadata(absolute(path)))) throw new FileSystemError("REVALIDATE");
      if (!names.some(entry => entry.equals(spelling))) throw new FileSystemError("ALREADY_EXISTS");
      return stat;
    }
    await checkParent(parent, identity);
    if (reuse) {
      const existing = await existingDirectory();
      if (existing) return existing;
    } else if (await metadata(absolute(path))) throw new FileSystemError("ALREADY_EXISTS");
    await checkParent(parent, identity);
    outcome.uncertain.push(path);
    try { await createDirectoryIo.mkdir(absolute(path)); }
    catch (error) {
      const code = osCode(error);
      if (code && noCreation.has(code)) outcome.uncertain.pop();
      if (code === "EEXIST" && reuse) {
        await checkParent(parent, identity);
        const existing = await existingDirectory();
        if (existing) return existing;
        throw new FileSystemError("REVALIDATE");
      }
      throw error;
    }
    await checkParent(parent, identity);
    const created = await metadata(absolute(path));
    if (!created?.isDirectory()) throw new FileSystemError("IO_FAILED");
    outcome.uncertain.pop();
    outcome.created.push(path);
    return created;
  }

  if (!request.parents) {
    await checkParent("", rootIdentity);
    const parent = posix.dirname(request.path);
    const relativeParent = parent === "." ? "" : parent;
    const identity = relativeParent === "" ? rootIdentity : await directory(absolute(relativeParent));
    await step(relativeParent, posix.basename(request.path), identity, false);
    return;
  }

  let parent = "", identity = rootIdentity;
  for (const segment of request.path.split("/")) {
    identity = await step(parent, segment, identity, true);
    parent = posix.join(parent, segment);
  }
}
