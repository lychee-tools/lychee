// Every peerDependency of a workspace package is also a devDependency, so tests run against it, and its declared floor is
// the version that is tested: an exact devDependency `1.2.3` requires the peer range `^1.2.3`; a ranged devDependency
// (a workspace link that Changesets keeps in sync) requires the same range.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const failures = [];
for (const group of ["packages", "services"]) {
  const entries = await readdir(join(root, group), { withFileTypes: true }).catch(() => []);
  for (const entry of entries.filter((item) => item.isDirectory())) {
    const manifest = JSON.parse(await readFile(join(root, group, entry.name, "package.json"), "utf8"));
    for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
      if (name === "typebox") failures.push(`${manifest.name}: TypeBox is not a shared protocol and must not be a peer`);
      const tested = manifest.devDependencies?.[name];
      const expected = /^\d+\.\d+\.\d+$/.test(tested ?? "") ? `^${tested}` : tested;
      if (tested === undefined) failures.push(`${manifest.name}: peer ${name} must also be a devDependency`);
      else if (range !== expected) failures.push(`${manifest.name}: peer ${name} is ${range}; the tested devDependency ${tested} requires ${expected}`);
    }
  }
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
