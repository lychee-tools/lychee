// Copy the root LICENSE and NOTICE into the packing workspace (prepack) and remove them afterwards (postpack).
import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = ["LICENSE", "NOTICE"];
const mode = process.argv[2];
const target = process.cwd();

if (mode === "copy") await Promise.all(files.map((name) => copyFile(join(root, name), join(target, name))));
else if (mode === "clean") await Promise.all(files.map((name) => rm(join(target, name), { force: true })));
else throw new Error(`Usage: legal-files.mjs copy|clean (got ${mode})`);
