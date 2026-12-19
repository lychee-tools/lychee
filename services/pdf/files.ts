import { constants, lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { posix } from "node:path";
import { formatTime, limits, PdfError, type PdfPath } from "./protocol.js";

export function osCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

export function pdfError(error: unknown): PdfError {
  if (error instanceof PdfError) return error;
  switch (osCode(error)) {
    case "ENOENT": return new PdfError("NOT_FOUND");
    case "ENOTDIR":
    case "ELOOP":
    case "ENAMETOOLONG": return new PdfError("INVALID_REQUEST");
    case "EEXIST":
    case "ENOTEMPTY": return new PdfError("ALREADY_EXISTS");
    default: return new PdfError("IO_FAILED");
  }
}

function* prefixes(path: string) {
  let current = "/";
  yield current;
  for (const segment of path.slice(1).split("/")) {
    if (!segment) continue;
    current = posix.join(current, segment);
    yield current;
  }
}

function requireDirectory(stat: BigIntStats): BigIntStats {
  if (!stat.isDirectory()) throw new PdfError("INVALID_REQUEST");
  return stat;
}

export function resolveDirectory(path: string): { path: string; identity: BigIntStats } {
  try {
    const bytes = realpathSync.native(path, { encoding: "buffer" });
    let resolved: string;
    try { resolved = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new PdfError("INVALID_REQUEST"); }
    let identity!: BigIntStats;
    for (const prefix of prefixes(resolved)) identity = requireDirectory(lstatSync(prefix, { bigint: true }));
    return { path: resolved, identity };
  } catch (error) { throw pdfError(error); }
}

// Check every component; Node's path-based operations cannot pin these ancestors against concurrent replacement.
export async function directory(path: string): Promise<BigIntStats> {
  let stat!: BigIntStats;
  for (const prefix of prefixes(path)) {
    const current = await metadata(prefix);
    if (!current) throw new PdfError("NOT_FOUND");
    stat = requireDirectory(current);
  }
  return stat;
}

export async function metadata(path: string): Promise<BigIntStats | undefined> {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    if (osCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export function sameIdentity(a: BigIntStats, b: BigIntStats | undefined): b is BigIntStats {
  return b !== undefined && a.dev === b.dev && a.ino === b.ino && (a.mode & 0o170000n) === (b.mode & 0o170000n);
}

export function sameMaterial(a: BigIntStats, b: BigIntStats | undefined): b is BigIntStats {
  return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs;
}
export function sameSnapshot(a: BigIntStats, b: BigIntStats | undefined): b is BigIntStats {
  return sameMaterial(a, b) && a.ctimeNs === b.ctimeNs;
}

export type Material = { path: string; stat: BigIntStats };
// Internal seam for observing changes at the file-open boundary in tests.
export const fileIo = { open };
export function fileAccess(root: string, rootIdentity: BigIntStats) {
  const absolute = (path: string) => posix.join(root, path);
  async function checkRoot() {
    if (!sameIdentity(rootIdentity, await directory(root))) throw new PdfError("REVALIDATE");
  }
  async function parent(path: string) {
    await checkRoot();
    return directory(posix.dirname(absolute(path)));
  }
  async function select(path: string, ctime?: string): Promise<Material> {
    await parent(path);
    const stat = await metadata(absolute(path));
    if (!stat) throw new PdfError("NOT_FOUND");
    if (!stat.isFile()) throw new PdfError("INVALID_REQUEST");
    if (ctime !== undefined && formatTime(stat.ctimeNs) !== ctime) throw new PdfError("REVALIDATE");
    if (stat.size >= BigInt(limits.fileBytes)) throw new PdfError("INVALID_PDF");
    return { path, stat };
  }
  async function check({ path, stat }: Material) {
    await parent(path);
    if (!sameSnapshot(stat, await metadata(absolute(path)))) throw new PdfError("REVALIDATE");
  }
  async function read({ path, stat }: Material, allowRetry: boolean): Promise<Material & { bytes: Buffer }> {
    const name = absolute(path);
    for (let attempt = 0; attempt < (allowRetry ? 2 : 1); attempt++) {
      await parent(path);
      const named = await metadata(name);
      if (!sameMaterial(stat, named) || (!(allowRetry && attempt === 0) && !sameSnapshot(stat, named))) throw new PdfError("REVALIDATE");
      const handle = await fileIo.open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await handle.stat({ bigint: true });
        if (!sameMaterial(stat, before) || (!allowRetry && !sameSnapshot(stat, before))) throw new PdfError("REVALIDATE");
        const bytes = Buffer.alloc(Number(stat.size));
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) throw new PdfError("REVALIDATE");
          offset += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        await parent(path);
        const current = await metadata(name);
        if (!sameMaterial(stat, after) || !sameMaterial(after, current)) throw new PdfError("REVALIDATE");
        if (sameSnapshot(named, current) && sameSnapshot(before, current) && sameSnapshot(after, current)) {
          return { path, bytes, stat: current };
        }
        stat = current;
      } finally { await handle.close(); }
    }
    throw new PdfError("REVALIDATE");
  }
  async function sources(refs: PdfPath[]): Promise<Material[]> {
    const selected: Material[] = [];
    let size = 0n;
    for (const { path, ctime } of refs) {
      const material = await select(path, ctime);
      if (selected.some(previous => sameIdentity(previous.stat, material.stat))) throw new PdfError("INVALID_REQUEST");
      size += material.stat.size;
      if (size > BigInt(limits.totalBytes)) throw new PdfError("INVALID_PDF");
      selected.push(material);
    }
    return selected;
  }
  return { absolute, checkRoot, parent, select, check, read, sources };
}
export type FileAccess = ReturnType<typeof fileAccess>;
