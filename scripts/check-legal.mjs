// Every publishable workspace packs the root LICENSE and NOTICE unchanged and leaves no copies behind.
import { execFile } from "node:child_process";
import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const files = ["LICENSE", "NOTICE"];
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
