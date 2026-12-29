/** Exercise the supported entry in a clean process with a fail-closed module loader. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { relative, resolve } from "node:path";
import ts from "typescript";
import { promisify } from "node:util";
import test from "node:test";
import { hangGuardMs } from "./hang-guard.ts";

const runNode = promisify(execFile);

test("the Runner public entry's static runtime and type graph stays independent of the host", () => {
  const root = resolve(import.meta.dirname, ".."), visited = new Set<string>();
  const { dependencies, peerDependencies } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")), declared = { ...dependencies, ...peerDependencies };
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler };
  const pending = [resolve(root, "index.ts")];
  while (pending.length) {
    const file = pending.pop()!; if (visited.has(file)) continue; visited.add(file);
    const local = relative(root, file);
    assert.doesNotMatch(local, /^(?:\.\.|tests\/)/);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    function walk(node: ts.Node) {
      let specifier: ts.Node | undefined;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) specifier = node.arguments[0];
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
      if (specifier && ts.isStringLiteral(specifier) && !isBuiltin(specifier.text)) {
        const name = specifier.text;
        const target = ts.resolveModuleName(name, file, options, ts.sys).resolvedModule;
        if (name.startsWith(".")) {
          assert.ok(target, `${local}: ${name}`);
          pending.push(target.resolvedFileName);
        } else {
          const packageName = name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/");
          assert.ok(Object.hasOwn(declared, packageName) ||
            (target?.packageId && Object.hasOwn(declared, target.packageId.name)), `${local}: ${name}`);
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(source);
  }
  for (const kind of ["job", "conversation"]) assert(visited.has(resolve(root, kind, "runner.ts")));
});
test("public Job execution and Conversation queries work without loading host modules", async () => {
  const entry = new URL("../index.ts", import.meta.url).href;
  const root = new URL("../", import.meta.url).href;
  await runNode(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    import { mkdtemp, readFile, realpath, rm, unlink } from 'node:fs/promises';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const entry = ${JSON.stringify(entry)}, root = ${JSON.stringify(root)};
    registerHooks({ resolve(specifier, context, next) {
      const resolved = next(specifier, context), { url } = resolved;
      if (context.parentURL?.startsWith(root) && url.startsWith('file:') && specifier.startsWith('.') && !url.includes('/node_modules/')) {
        assert(url.startsWith(root) && !url.startsWith(root + 'tests/'), 'Unexpected dependency: ' + url);
      }
      assert.doesNotMatch(url, /(?:pi-ai|gmcli|pdf-lib)/);
      return resolved;
    } });
    const { createConversationReader, createJobRunner, rebuildJobResults } = await import(entry);
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'runner-counter-only-')));
    let counter = 0, disposed = 0;
    try {
      const reader = createConversationReader({ recordDirectory: directory });
      assert.deepEqual(await reader.listConversations(), []);
      const runner = createJobRunner({ recordDirectory: directory, services: {
        counter: { description: "Synthetic counter", audits: {}, clientFactory: async () => ({ async add(n) { return counter += n; }, async [Symbol.asyncDispose]() { disposed++; } }) },
      } });
      const result = await runner.run({ jobId: 'counter', async execute({ counter }, log) {
        assert.equal(await counter.add(3), 3); await log.info('counter', { zero: -0 });
      } });
      const input = { runId: result.runId, signal: new AbortController().signal };
      const rows = await Array.fromAsync(runner.subscribeRecords(input));
      assert.deepEqual(rows.map(row => row.type), ['job.start','job.log','job.end']); assert.equal(rows[1].level, 'info');
      assert(Object.is(rows[1].payload.zero, -0)); assert.deepEqual(result.summary, {});
      const source = join(directory, 'jobs', 'counter', result.runId + '.jsonl'), bytes = await readFile(source);
      await unlink(join(directory, 'results', 'jobs', 'counter.jsonl'));
      await rebuildJobResults({ recordDirectory: directory, services: {} });
      assert.deepEqual(await runner.getRunResult(result.runId), result);
      assert.deepEqual(await readFile(source), bytes); assert.equal(counter, 3); assert.equal(disposed, 1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  `], { env: { ...process.env, NODE_OPTIONS: "" }, timeout: hangGuardMs });
});
