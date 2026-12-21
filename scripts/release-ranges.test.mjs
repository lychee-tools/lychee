import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const contract = "@fixture/contract";
const consumer = "@fixture/consumer";
const config = new URL("../.changeset/config.json", import.meta.url);
const bin = fileURLToPath(new URL("../node_modules/.bin/", import.meta.url));
await access(join(bin, "changeset"));
const { scripts: { version } } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

async function checkRelease(t, changeset, expected) {
  const cwd = await mkdtemp(join(tmpdir(), "lychee-release-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    npm_config_cache: join(cwd, ".npm-cache"),
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
  };
  const run = (command, ...args) => {
    const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${[command, ...args].join(" ")} failed\n${result.stdout}${result.stderr}`);
  };
  const writeJson = (file, data) => writeFile(join(cwd, file), JSON.stringify(data));
  const readJson = async (file) => JSON.parse(await readFile(join(cwd, file), "utf8"));

  for (const dir of [".changeset", "packages/contract", "packages/consumer"]) {
    await mkdir(join(cwd, dir), { recursive: true });
  }
  await copyFile(config, join(cwd, ".changeset/config.json"));
  await writeJson("package.json", { name: "release-fixture", private: true, workspaces: ["packages/*"], scripts: { version } });
  await writeJson("packages/contract/package.json", { name: contract, version: "0.3.0" });
  await writeJson("packages/consumer/package.json", {
    name: consumer,
    version: "1.0.0",
    peerDependencies: { [contract]: "^0.3.0" },
    devDependencies: { [contract]: "^0.3.0" },
  });
  await writeFile(join(cwd, ".changeset/fixture.md"), `---\n${changeset}\n---\n\nExercise internal dependency ranges.\n`);
  run("git", "init", "--quiet");
  run("npm", "install", "--package-lock-only");
  run("npm", "run", "version");

  const assertPackages = (source, dependency, dependent) => {
    assert.equal(dependency.version, expected.contractVersion, `${source}: dependency version`);
    assert.equal(dependent.version, "1.0.1", `${source}: dependent version`);
    assert.equal(dependent.peerDependencies[contract], expected.range, `${source}: peer range`);
    assert.equal(dependent.devDependencies[contract], expected.range, `${source}: dev range`);
  };
  assertPackages("manifests", await readJson("packages/contract/package.json"), await readJson("packages/consumer/package.json"));
  const { packages } = await readJson("package-lock.json");
  assertPackages("lockfile", packages["packages/contract"], packages["packages/consumer"]);
  const link = packages[`node_modules/${contract}`];
  assert.equal(link.resolved, "packages/contract");
  assert.equal(link.link, true);
}

test("compatible patches released together preserve the internal peer and dev floors", async (t) => {
  await checkRelease(t, `"${contract}": patch\n"${consumer}": patch`, { contractVersion: "0.3.1", range: "^0.3.0" });
});

test("an out-of-range internal peer release bumps its dependent and updates both ranges", async (t) => {
  await checkRelease(t, `"${contract}": minor`, { contractVersion: "0.4.0", range: "^0.4.0" });
});
