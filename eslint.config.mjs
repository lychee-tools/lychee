import { realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defineConfig, globalIgnores } from "eslint/config";
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

const sourceFiles = "**/*.ts";

// Packages collaborate only through the entries their `exports` declare.
const packageEntries = {
  patterns: [{ regex: "^@lychee-tools/[^/]+/", message: "Use the public entry the package declares in `exports`." }],
};

// Runner names every identity by kind (conversationId, runId, jobId, callId, itemId, ...). A bare `id` is a local
// identifier here; property names (`x.id`, `{ id: value }`, interface members) stay free for external protocol objects.
const notPropertyName = [
  "MemberExpression[computed=false] > Identifier.property", "Property[shorthand=false][computed=false] > Identifier.key",
  "PropertyDefinition > Identifier.key", "MethodDefinition > Identifier.key", "TSPropertySignature > Identifier.key",
  "TSMethodSignature > Identifier.key", "TSQualifiedName > Identifier.right",
].map(selector => `:not(${selector})`).join("");
const bareIdentity = {
  selector: `Identifier[name='id']${notPropertyName}`,
  message: "Name the identity by kind: conversationId, runId, jobId, callId, itemId, chatRequestId, ...",
};

const runnerRoot = realpathSync(fileURLToPath(new URL("./packages/runner/", import.meta.url)));
const npmSpecifier = /^(?:@[\w.-]+\/)?[\w][\w.-]*(?:\/[\w@.-]+)*$/;

function withinRunner(path) {
  const child = relative(runnerRoot, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

// Resolve the nearest existing ancestor too, so a missing file inside a symlink is still checked.
function resolvedInsideRunner(path) {
  for (let current = path;;) {
    try {
      return withinRunner(realpathSync(current));
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return false;
      const parent = dirname(current);
      if (current === parent) return false;
      current = parent;
    }
  }
}

// A path must also work when the whole directory is copied somewhere else.
function staysInRunner(specifier, importer) {
  const directory = relative(runnerRoot, dirname(fileURLToPath(importer)));
  let depth = directory ? directory.split(sep).length : 0;
  for (const raw of specifier.split(/[?#]/, 1)[0].replaceAll("\\", "/").split("/")) {
    const segment = raw.replace(/%2e/gi, ".");
    if (segment === "..") { if (--depth < 0) return false; }
    else if (segment && segment !== ".") depth++;
  }
  const path = fileURLToPath(new URL(specifier, importer));
  return withinRunner(path) && resolvedInsideRunner(path);
}

function moduleVisitors(check) {
  return {
    ImportDeclaration: node => check(node.source),
    ExportNamedDeclaration: node => { if (node.source) check(node.source); },
    ExportAllDeclaration: node => check(node.source),
    ImportExpression: node => check(node.source),
    TSImportType: node => check(node.source),
    TSExternalModuleReference: node => check(node.expression),
    "CallExpression[callee.type='Identifier'][callee.name='require']": node => check(node.arguments[0] ?? node),
  };
}

const runnerIsolation = {
  meta: { messages: { outside: "Runner imports use paths inside packages/runner, npm packages or Node builtins.",
    literal: "Use a string literal import specifier so Runner's dependency boundary can be checked." } },
  create(context) {
    const importer = pathToFileURL(context.physicalFilename);
    function check(source) {
      if (source?.type !== "Literal" || typeof source.value !== "string") {
        context.report({ node: source, messageId: "literal" });
        return;
      }
      const spec = source.value;
      if (isBuiltin(spec)) return;
      if (npmSpecifier.test(spec) && !spec.split("/").some(part => part === "." || part === "..")) return;
      if (/^\.{1,2}\//.test(spec)) {
        try {
          if (staysInRunner(spec, importer)) return;
        } catch { /* Invalid or non-file URL. */ }
      }
      context.report({ node: source, messageId: "outside" });
    }
    return moduleVisitors(check);
  },
};

export default defineConfig([
  globalIgnores(["**/dist/**", "**/node_modules/**"]),
  {
    files: [sourceFiles],
    extends: [eslint.configs.recommended, tseslint.configs.recommended],
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", packageEntries],
      // Rules that ESLint 10 added to its recommended set after Runner's error handling was written; Runner attaches
      // `cause` deliberately and tests exercise that behavior.
      "preserve-caught-error": "off",
      "no-useless-assignment": "off",
    },
  },
  {
    plugins: { repository: { rules: { "runner-isolation": runnerIsolation } } },
  },
  {
    files: [`packages/runner/${sourceFiles}`],
    rules: {
      "no-restricted-syntax": ["error", bareIdentity],
      "repository/runner-isolation": "error",
    },
  },
]);
