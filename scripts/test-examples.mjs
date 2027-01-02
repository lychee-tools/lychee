import { spawnSync } from "node:child_process";
import { cp, glob, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const npm = "npm";
const contract = "@lychee-tools/contract";
const scenarios = ["basic", "realistic", "file-system-pdf"];

function run(command, args, { cwd = root, capture = false } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${[command, ...args].join(" ")} failed (${result.signal ?? `exit ${result.status}`})${result.stdout ? `:\n${result.stdout}` : ""}`);
  return result.stdout;
}

function installTarballs(cwd, ...tarballs) {
  run(npm, ["install", "--include=dev", "--ignore-scripts", "--strict-peer-deps", "--legacy-peer-deps=false", "--no-audit", "--no-fund", ...tarballs], { cwd });
}

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const manifest = (directory) => readJson(join(directory, "package.json"));
const { workspaces, devDependencies } = await manifest(root);
const { ignore = [] } = await readJson(join(root, ".changeset/config.json"));

const published = [];
for await (const path of glob(workspaces.map(pattern => `${pattern}/package.json`), { cwd: root })) {
  const { name, private: isPrivate } = await readJson(join(root, path));
  if (!isPrivate && !ignore.some(pattern => matchesGlob(name, pattern))) published.push({ name, directory: dirname(join(root, path)) });
}
if (!published.length) throw new Error("No published workspaces to check");
published.sort((a, b) => a.name.localeCompare(b.name));

const scratch = await mkdtemp(join(tmpdir(), "lychee-examples-"));
try {
  run(npm, ["run", "build"]);
  const tarballs = new Map(published.map(({ name, directory }) => {
    const packed = run(npm, ["pack", "--pack-destination", scratch, "--json"], {
      cwd: directory,
      capture: true,
    });
    const [{ filename }] = Object.values(JSON.parse(packed));
    console.log(`Packed ${filename}`);
    return [name, join(scratch, filename)];
  }));

  // Copy the sources, not the workspace's dependencies or build outputs.
  const source = join(root, "examples");
  const standalone = join(scratch, "standalone");
  const contractTarball = tarballs.get(contract);
  if (!contractTarball) throw new Error(`Missing tarball for ${contract}`);
  await mkdir(join(standalone, "basic"), { recursive: true });
  await cp(join(source, "package.json"), join(standalone, "package.json"));
  for (const entry of ["basic/direct.ts", "basic/counter.ts"]) {
    await cp(join(source, entry), join(standalone, entry));
  }
  installTarballs(standalone, contractTarball);
  run(process.execPath, ["basic/direct.ts"], { cwd: standalone });

  const consumer = join(scratch, "consumer");
  const { dependencies: { "pdf-lib": pdfLib } } = await manifest(join(root, "services", "pdf"));
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), JSON.stringify({
    ...await manifest(source),
    // Mirror the install-script decisions documented for Runner and LLM consumers.
    allowScripts: { "fs-ext": true, protobufjs: false },
    devDependencies: {
      typescript: devDependencies.typescript,
      "@types/node": devDependencies["@types/node"],
      ajv: "^8.0.0",
      "ajv-formats": "^3.0.0",
      "pdf-lib": pdfLib,
    },
  }, null, 2) + "\n");
  for (const entry of ["tsconfig.json", ...scenarios]) {
    await cp(join(source, entry), join(consumer, entry), { recursive: true });
  }
  await cp(join(root, "tsconfig.base.json"), join(scratch, "tsconfig.base.json"));
  await cp(join(root, "scripts", "validate-example-records.mjs"), join(consumer, "validate-example-records.mjs"));

  const options = { cwd: consumer };
  installTarballs(consumer, ...tarballs.values());
  run(npm, ["ls", "--all", contract], options);
  const installedConsumer = await manifest(consumer);
  if (installedConsumer.dependencies?.typebox || installedConsumer.devDependencies?.typebox) throw new Error("Consumer must not depend directly on TypeBox");
  for (const { name } of published) {
    const { peerDependencies = {} } = await manifest(join(consumer, "node_modules", name));
    const expected = name === contract ? [] : [contract];
    if (JSON.stringify(Object.keys(peerDependencies)) !== JSON.stringify(expected)) throw new Error(`${name}: unexpected packed peers: ${JSON.stringify(peerDependencies)}`);
  }
  run(npm, ["rebuild", "fs-ext"], options);

  const packageNames = published.map(({ name }) => JSON.stringify(name));
  // Typecheck public entries even for packages that don't have a runnable example.
  await writeFile(join(consumer, "published-entries.ts"), packageNames.map(name => `import type {} from ${name};\n`).join(""));
  const loaded = run(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--listFiles"], { ...options, capture: true });
  // Internal runtime dependencies may be installed transitively, but public types must not resolve them.
  if (/[/\\]node_modules[/\\]typebox[/\\]/.test(loaded)) throw new Error("Packaged public declarations load TypeBox types");
  console.log("Strict NodeNext typecheck passed (all public declarations, no TypeBox types)");
  // Check runtime entry resolution without constructing clients. LLM is typecheck-only.
  const runtimeImports = packageNames.filter(name => name !== JSON.stringify("@lychee-tools/service-llm"));
  run(process.execPath, ["--input-type=module", "--eval", runtimeImports.map(name => `await import(${name});`).join("\n")], options);
  const recordDirectories = scenarios.map(name => {
    const recordDirectory = join(scratch, "records", name);
    run(process.execPath, [`${name}/run.ts`, recordDirectory], options);
    return recordDirectory;
  });
  run(process.execPath, ["validate-example-records.mjs", ...recordDirectories], options);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
