/** Split LLM contracts retain valid links and examples checked against the actual single public entry. */
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";

const root = resolve(import.meta.dirname, ".."), documents = ["README.md", "LLM-SERVICE.md", "CHAT-SERVICE.md", "SCHEMAS.md"];
const publicEntry = "@lychee-tools/service-llm";
const contents = documents.map(name => ({ name, text: readFileSync(resolve(root, name), "utf8") }));
const slug = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
function headings(text: string): string[] {
  let fenced = false;
  return text.split("\n").flatMap(line => {
    if (line.startsWith("```")) { fenced = !fenced; return []; }
    const match = !fenced && line.match(/^#{1,6} (.+)$/);
    return match ? [slug(match[1])] : [];
  });
}

test("LLM documentation links and JSON examples resolve", () => {
  for (const { name, text } of contents) {
    for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const href = match[1]; if (/^[a-z]+:\/\//.test(href)) continue;
      const [relative, anchor] = href.split("#"), target = relative ? resolve(dirname(resolve(root, name)), relative) : resolve(root, name);
      assert.ok(existsSync(target), `${name}: ${href}`);
      if (anchor) assert.ok(headings(readFileSync(target, "utf8")).includes(decodeURIComponent(anchor)), `${name}: ${href}`);
    }
    for (const match of text.matchAll(/^```json\n([\s\S]*?)^```/gm)) assert.doesNotThrow(() => JSON.parse(match[1]), name);
    assert.equal((text.match(/^```/gm) ?? []).length % 2, 0, name);
  }
});

test("LLM documentation TypeScript examples compile against the public package entry", () => {
  const names = ["JsonValue", "JsonSchema", "JsonObject", "LlmClient", "LlmPdfInput", "LlmGenerateRequest", "LlmGenerateResponse",
    "LlmSearchRequest", "LlmSearchResponse",
    "LlmRequestRecord", "LlmResponseRecord", "LlmTokenUsage", "LlmWebSearchUsage", "LlmMetadata", "LlmError"];
  const files = new Map<string, string>();
  for (const { name, text } of contents) for (const [index, match] of [...text.matchAll(/^```ts\n([\s\S]*?)^```/gm)].entries()) {
    let code = match[1];
    if (code.startsWith("text:")) code = `declare const outputSchema: JsonSchema;\nconst native = {${code}};\nvoid native;`;
    const source = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true), declared = new Set<string>();
    for (const statement of source.statements) {
      if ((ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name) declared.add(statement.name.text);
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (clause?.name) declared.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const binding of clause.namedBindings.elements) declared.add(binding.name.text);
      }
    }
    const imports = names.filter(name => !declared.has(name));
    files.set(resolve(root, `__docs_${name.replace(".", "_")}_${index}.ts`), `import type { ${imports.join(", ")} } from "${publicEntry}";\n${code}`);
  }
  for (const factory of ["createLlmService", "createChatService"]) assert.ok([...files.values()].some(code => code.includes(factory + "(")), factory);
  const options: ts.CompilerOptions = { noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
  const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...args) => files.has(name) ? ts.createSourceFile(name, files.get(name)!, version, true) : original(name, version, ...args);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([...files.keys()], options, host));
  assert.equal(diagnostics.length, 0, diagnostics.map(d => `${d.file?.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`).join("\n"));
});
