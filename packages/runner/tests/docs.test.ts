/** Public Runner documentation is executable contract material, independent of internal file layout. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, dirname, sep } from "node:path";
import test from "node:test";
import ts from "typescript";
import { checkCapturedJobRecordEnvelope } from "../job/record-schema.ts";
import { checkCaptured } from "../value.ts";
import { checkConversationRecord } from "../index.ts";
import { checkJobRunResult } from "../job/result-schema.ts";
import { checkConversationInfo, checkConversationRunResult } from "../conversation/results.ts";

const root = resolve(import.meta.dirname, ".."), repository = resolve(root, "../.."), names = ["README.md", "JOB.md", "CONVERSATION.md", "RECORDS.md"];
const documents = names.map(name => ({ name, text: readFileSync(resolve(root, name), "utf8") }));
const slug = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
function headings(text: string): string[] {
  let fenced = false;
  return text.split("\n").flatMap(line => {
    if (line.startsWith("```")) { fenced = !fenced; return []; }
    const match = !fenced && line.match(/^#{1,6} (.+)$/); return match ? [slug(match[1])] : [];
  });
}
const blocks = documents.flatMap(({ name, text }) => {
  let previousEnd = 0;
  return [...text.matchAll(/^```([^\n]*)\n([\s\S]*?)^```\s*$/gm)].map((match, index) => {
    const heading = [...text.slice(previousEnd, match.index).matchAll(/^#{1,6} (.+)$/gm)].at(-1)?.[1];
    previousEnd = match.index + match[0].length;
    return { name, index, heading, language: match[1], code: match[2] };
  });
});

function linkTargets(markdown: string): string[] {
  return [...markdown.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)].map(([, href]) => href);
}

test("JOB.md links to the runnable Job examples", () => {
  const links = linkTargets(documents.find(({ name }) => name === "JOB.md")!.text);
  for (const file of ["examples/basic/counter.ts", "examples/basic/read-counter.ts", "examples/basic/run.ts", "examples/realistic/run.ts"]) {
    assert.ok(links.includes(`https://github.com/lychee-tools/lychee/blob/main/${file}`), `JOB.md should link to ${file}`);
    assert.ok(statSync(resolve(repository, file)).isFile(), file);
  }
});

test("split Runner documentation has valid links, complete fences and current JSONL records", () => {
  for (const { name, text } of documents) {
    assert.equal((text.match(/^```/gm) ?? []).length, blocks.filter(block => block.name === name).length * 2, name);
    for (const href of linkTargets(text)) {
      if (/^[a-z]+:\/\//.test(href)) continue;
      const [relative, anchor] = href.split("#"), target = relative ? resolve(dirname(resolve(root, name)), relative) : resolve(root, name);
      if (target !== root && !target.startsWith(root + sep)) {
        assert.ok(target.startsWith(repository + sep), `${name}: link outside the repository: ${href}`);
      }
      assert.ok(existsSync(target), `${name}: ${href}`);
      if (anchor) assert.ok(headings(readFileSync(target, "utf8")).includes(decodeURIComponent(anchor)), `${name}: ${href}`);
    }
  }
  let records = 0;
  for (const { code } of blocks.filter(block => block.language === "jsonl")) for (const line of code.trim().split("\n")) {
    const row: unknown = JSON.parse(line);
    const kind = row && typeof row === "object" ? (row as { type?: unknown }).type : undefined;
    // Result files and raw records share the jsonl fence; the row type selects the contract.
    if (kind === "run.result") assert.ok(Object.hasOwn(row as object, "jobId") ? checkJobRunResult(row) : checkConversationRunResult(row), line);
    else if (kind === "conversation.info" && Object.hasOwn(row as object, "createdAt")) assert.ok(checkConversationInfo(row), line);
    else if (row && typeof row === "object" && Object.hasOwn(row, "conversationId")) assert.ok(checkConversationRecord(row), line);
    else assert.ok(checkCaptured(row, checkCapturedJobRecordEnvelope), line);
    records++;
  }
  const expected = blocks.filter(block => block.language === "jsonl").reduce((count, block) => count + block.code.trim().split("\n").length, 0);
  assert.ok(expected > 0); assert.equal(records, expected);
});

test("RECORDS.md states contracts, not system-call level implementation details", () => {
  const text = documents.find(({ name }) => name === "RECORDS.md")!.text;
  // flock, fsync and rename are contract-level names; open flags and lock constants are implementation means.
  const details = text.match(/\bO_[A-Z_]+\b|\bLOCK_(?:EX|NB|SH|UN)\b|\bE(?:AGAIN|WOULDBLOCK)\b|\bF_SETLK\b/g) ?? [];
  assert.deepEqual(details, []);
  for (const required of ["flock", "fsync", "rename"]) assert.ok(text.includes(required), required);
});

test("Runner TypeScript examples use the Runner entry and Service contract", () => {
  const jobTypes = ["JobRunSummary", "ServiceDefinitions", "ClientsOf", "SummaryOf", "Job", "JobClients", "Logger", "JobRunner", "JobRecord", "RunResultFields", "JobRunResult", "JobSummary", "RunFailure", "ListJobsOptions", "ListRunResultsOptions", "RebuildJobResultsOptions"];
  const serviceTypes = ["SummarizeAudit", "Service", "AuditCallback", "JsonValue"];
  const conversationTypes = ["ConversationRunner", "ConversationRunnerOptions", "Conversation", "ConversationTool", "ConversationToolContext", "ConversationToolResult", "AgentOptions", "ToolDecision", "ConversationRecord", "ConversationRunResult", "ConversationErrorCode", "ConversationSummary"];
  const files = new Map<string, string>(), examples = blocks.filter(block => block.language === "ts");
  for (const { name, index, code } of examples) {
    const source = ts.createSourceFile("example.ts", code, ts.ScriptTarget.Latest, true), declared = new Set<string>();
    for (const node of source.statements) {
      if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) declared.add(node.name.text);
      if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) {
        const bind = (name: ts.BindingName): void => {
          if (ts.isIdentifier(name)) declared.add(name.text);
          else for (const item of name.elements) if (ts.isBindingElement(item)) bind(item.name);
        };
        bind(declaration.name);
      }
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        if (clause?.name) declared.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const binding of clause.namedBindings.elements) declared.add(binding.name.text);
      }
    }
    const runnerTypes = name === "CONVERSATION.md" ? [...jobTypes, ...conversationTypes] : jobTypes;
    let prefix = `import type { ${runnerTypes.filter(name => !declared.has(name)).join(", ")} } from './index.ts';\n`;
    const contractTypes = name === "CONVERSATION.md" ? [...serviceTypes, "Operation"] : serviceTypes;
    prefix += `import type { ${contractTypes.filter(name => !declared.has(name)).join(", ")} } from '@lychee-tools/contract';\n`;
    const ambient: Record<string, string> = {
      log: "declare const log:import('./index.ts').Logger;",
      runner: "declare const runner:import('./index.ts').JobRunner;",
      conversations: "declare const conversations:import('./index.ts').ConversationRunner;",
      conversation: "declare const conversation:import('./index.ts').Conversation;",
      conversationId: "declare const conversationId:string;",
      signal: "declare const signal:AbortSignal;",
      render: name === "CONVERSATION.md" ? "declare function render(value:ConversationRecord):void;" : "declare function render(value:JobRecord):void;"
    };
    for (const [name, declaration] of Object.entries(ambient)) if (!declared.has(name) && new RegExp(`\\b${name}\\b`).test(code)) prefix += declaration + "\n";
    const path = resolve(root, `__docs_${name.replace(".", "_")}_${index}.ts`);
    assert.ok(!files.has(path), `Duplicate example module: ${path}`);
    files.set(path, prefix + code);
  }
  assert.ok(examples.length > 0);
  const options: ts.CompilerOptions = { noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, esModuleInterop: true };
  const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host), exists = host.fileExists.bind(host);
  host.fileExists = name => files.has(name) || exists(name);
  host.getSourceFile = (name, version, ...args) => files.has(name) ? ts.createSourceFile(name, files.get(name)!, version, true) : original(name, version, ...args);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([...files.keys()], options, host));
  assert.equal(diagnostics.length, 0, diagnostics.map(d => `${d.file?.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`).join("\n"));
});
