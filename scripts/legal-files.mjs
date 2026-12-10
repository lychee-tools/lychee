// Ship the root LICENSE and NOTICE in every published package while git keeps one copy.
//   copy  (prepack):  copy both files into the packing workspace (the current directory)
//   clean (postpack): remove those copies
//   check (repository root): pack every publishable workspace and verify that the tarball
//                            carries both files unchanged and that no copies remain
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
else if (mode === "check") await check();
else throw new Error(`Usage: legal-files.mjs copy|clean|check (got ${mode})`);

async function check() {
  const run = promisify(execFile);
  const expected = Object.fromEntries(await Promise.all(files.map(async (name) => [name, await readFile(join(root, name), "utf8")])));
  const failures = [];
  const scratch = await mkdtemp(join(tmpdir(), "lychee-legal-"));
  try {
    for (const group of ["packages", "services"]) {
      const entries = await readdir(join(root, group), { withFileTypes: true }).catch(() => []);
      for (const entry of entries.filter((item) => item.isDirectory())) {
        const directory = join(root, group, entry.name);
        const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
        if (manifest.private) continue;
        const destination = await mkdtemp(join(scratch, "pack-"));
        const { stdout } = await run("npm", ["pack", "--json", "--pack-destination", destination], { cwd: directory });
        const [{ filename }] = Object.values(JSON.parse(stdout));
        await run("tar", ["-xzf", join(destination, filename), "-C", destination]);
        for (const name of files) {
          const packed = await readFile(join(destination, "package", name), "utf8").catch(() => undefined);
          if (packed !== expected[name]) failures.push(`${manifest.name} must pack the root ${name} unchanged`);
          if (await access(join(directory, name)).then(() => true, () => false)) failures.push(`${group}/${entry.name}/${name} must not remain after packing`);
        }
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
}
