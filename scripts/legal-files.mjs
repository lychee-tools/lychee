// Ship the root LICENSE and NOTICE in every published package while git keeps one copy.
//   copy  (prepack):  copy both files into the packing workspace (the current directory)
//   clean (postpack): remove those copies
//   check (repository root): pack every publishable workspace and verify that the tarball
//                            carries both files unchanged and that no copies remain
//   check <directory>:       verify that every .tgz under the directory carries both files unchanged
import { execFile } from "node:child_process";
import { access, copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = ["LICENSE", "NOTICE"];
const mode = process.argv[2];

if (mode === "copy") await Promise.all(files.map((name) => copyFile(join(root, name), join(process.cwd(), name))));
else if (mode === "clean") await Promise.all(files.map((name) => rm(join(process.cwd(), name), { force: true })));
else if (mode === "check") await check(process.argv[3]);
else throw new Error(`Usage: legal-files.mjs copy|clean|check [directory] (got ${mode})`);

async function check(packedDirectory) {
  const run = promisify(execFile);
  const expected = Object.fromEntries(await Promise.all(files.map(async (name) => [name, await readFile(join(root, name), "utf8")])));
  const failures = [];
  const scratch = await mkdtemp(join(tmpdir(), "lychee-legal-"));

  async function verifyTarball(tarball, label) {
    const destination = await mkdtemp(join(scratch, "unpack-"));
    await run("tar", ["-xzf", tarball, "-C", destination]);
    for (const name of files) {
      const packed = await readFile(join(destination, "package", name), "utf8").catch(() => undefined);
      if (packed !== expected[name]) failures.push(`${label} must pack the root ${name} unchanged`);
    }
  }

  async function checkPackedDirectory(directory) {
    const tarballs = (await readdir(directory, { recursive: true })).filter((name) => name.endsWith(".tgz"));
    if (!tarballs.length) failures.push(`${directory} contains no .tgz to verify`);
    for (const name of tarballs) await verifyTarball(join(directory, name), name);
  }

  async function checkWorkspaces() {
    for (const group of ["packages", "services"]) {
      const entries = await readdir(join(root, group), { withFileTypes: true }).catch(() => []);
      for (const entry of entries.filter((item) => item.isDirectory())) {
        const directory = join(root, group, entry.name);
        const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
        if (manifest.private) continue;
        const destination = await mkdtemp(join(scratch, "pack-"));
        const { stdout } = await run("npm", ["pack", "--json", "--pack-destination", destination], { cwd: directory });
        const [{ filename }] = Object.values(JSON.parse(stdout));
        await verifyTarball(join(destination, filename), manifest.name);
        for (const name of files) {
          if (await access(join(directory, name)).then(() => true, () => false)) failures.push(`${group}/${entry.name}/${name} must not remain after packing`);
        }
      }
    }
  }

  try {
    await (packedDirectory ? checkPackedDirectory(packedDirectory) : checkWorkspaces());
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
}
