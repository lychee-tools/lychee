/** Internal admitted parameter types and test-fixture inference. */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import ts from "typescript";

const snippets = [`
import Type, { type Static } from 'typebox';
import type { JSONSchema7 } from 'json-schema';
import { nativeParameterFixture, assertNativeParameterProfile, type ParametersSchema } from './fixtures/native-parameters.ts';
import type { ParameterSchema } from '../strict-schema-types.ts';
const value: ParameterSchema = { anyOf: [
  { type: 'array', items: { $ref: '#/$defs/item' }, minItems: 1 },
  { type: 'object', properties: { value: { type: 'string', enum: ['x', 'y'] } }, required: ['value'], additionalProperties: false },
  { anyOf: [{ type: 'null', const: null }, { type: 'boolean', const: true }] },
] };
const root: ParametersSchema = { type: 'object', properties: { value }, required: ['value'], additionalProperties: false,
  $defs: { item: { type: 'integer', minimum: 0, multipleOf: 2 } } };
const json: JSONSchema7 = root;
const jsonValue: JSONSchema7 = value;
const original: JSONSchema7 = Type.Object({ label: Type.String() }, { additionalProperties: false });
const checked: ParametersSchema = nativeParameterFixture(original);
const typed = Type.Object({ label: Type.String(), count: Type.Integer() }, { additionalProperties: false });
const defined = nativeParameterFixture(typed);
const retained: typeof typed = defined;
const publicSchema: ParametersSchema = defined;
const standardSchema: JSONSchema7 = defined;
type Arguments = Static<typeof retained>;
const valid: Arguments = { label: 'fixture', count: 1 };
// @ts-expect-error TypeBox static inference is retained
const bad: Arguments = { label: 42, count: 1 };
// @ts-expect-error TypeBox fields remain required
const missing: Arguments = { label: 'fixture' };
// @ts-expect-error this function checks schemas, not arbitrary data
const input = nativeParameterFixture('not a schema');
declare const unknown: unknown;
assertNativeParameterProfile(unknown);
const narrowed: ParametersSchema = unknown;
const empty: ParametersSchema = { type: 'object', properties: {}, additionalProperties: false };
// @ts-expect-error whole-root schema is an object, never a union
const wrongRoot: ParametersSchema = { anyOf: [root] };
// @ts-expect-error closed objects are explicit
const open: ParametersSchema = { type: 'object', properties: {}, additionalProperties: true };
// @ts-expect-error type and reference are separate variants
const mixed: ParameterSchema = { type: 'string', $ref: '#' };
// @ts-expect-error enum and const are separate variants
const mixedLiterals: ParameterSchema = { type: 'string', enum: ['x'], const: 'x' };
// @ts-expect-error string enum values must match the type
const wrongEnum: ParameterSchema = { type: 'string', enum: [1] };
// @ts-expect-error one array items schema
const tuple: ParameterSchema = { type: 'array', items: [{ type: 'string' }] };
void json; void jsonValue; void checked; void retained; void publicSchema; void standardSchema;
void valid; void narrowed; void empty;
`, `
import type { JSONSchema7 } from 'json-schema';
import type { Operation } from '@lychee-tools/contract';
import type { ParametersSchema } from '../strict-schema-types.ts';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type LlmChatTool = { name: string; description: string; parameters: ParametersSchema };
// Broad archival shape intentionally does not establish current parameter admission.
type JsonObject = Readonly<Record<string, unknown>>;
type ArchivedTool = { name: string; description: string; parameters: JsonObject };
type ArchivedInput = { tools: readonly ArchivedTool[] };
const nativeKeys: Equal<keyof LlmChatTool, 'name' | 'description' | 'parameters'> = true;
const parameterType: Equal<LlmChatTool['parameters'], ParametersSchema> = true;
declare const parameters: ParametersSchema;
const tool: LlmChatTool = { name: 'inspect', description: 'Inspect a record', parameters };
const plain: LlmChatTool = {
  name: 'empty', description: 'No arguments',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
};
const broadParameters: JsonObject = tool.parameters;
const broadTool: JsonObject = tool;
const archivedTool: ArchivedTool = tool;
const current: { tools: readonly LlmChatTool[] } = { tools: [tool, plain] };
const archivedInput: ArchivedInput = current;
declare const method: Operation;
// @ts-expect-error business method parameters require native admission
const nativeFromMethod: LlmChatTool = method;
declare const historical: ArchivedTool;
// @ts-expect-error broad historical parameters need separate current admission
const unadmitted: LlmChatTool = historical;
// @ts-expect-error a broad archival object is not a ParametersSchema
const unadmittedParameters: ParametersSchema = historical.parameters;
declare const arbitrary: JSONSchema7;
// @ts-expect-error a derived native-tool view does not admit arbitrary JSONSchema7
const arbitraryNative: LlmChatTool = { ...tool, parameters: arbitrary };
// @ts-expect-error a derived native-tool view still requires an object root
const scalarNative: LlmChatTool = { ...tool, parameters: { type: 'string' } };
// @ts-expect-error a derived native-tool view still requires closed objects
const openNative: LlmChatTool = { ...tool, parameters: { type: 'object', properties: {}, additionalProperties: true } };
// @ts-expect-error a derived native-tool view still excludes unsupported schema keywords
const negatedNative: LlmChatTool = { ...tool, parameters: { type: 'object', properties: { id: { type: 'string', not: { const: 'blocked' } } }, required: ['id'], additionalProperties: false } };
// @ts-expect-error native-tool Picks omit agent classification
const classifiedNative: LlmChatTool = { ...tool, kind: 'read' };
// @ts-expect-error native-tool Picks omit result metadata
const resultNative: LlmChatTool = { ...tool, resultSchema: { type: 'string' } };
// @ts-expect-error native-tool Picks omit binding
const boundNative: LlmChatTool = { ...tool, bind: () => tool };
// @ts-expect-error native-tool Picks omit execution
const executableNative: LlmChatTool = { ...tool, execute: async () => ({}) };
void nativeKeys; void parameterType; void broadParameters; void broadTool;
void archivedTool; void archivedInput; void nativeFromMethod;
`];
test("Chat adapter parameter types preserve TypeBox inference and strict archival separation", () => {
  const files = new Map(snippets.map((source, i) => [resolve(import.meta.dirname, `__native_parameters_${i}.ts`), source]));
  const options: ts.CompilerOptions = { noEmit: true, strict: true, skipLibCheck: true, types: ["node"],
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true };
  const host = ts.createCompilerHost(options), read = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...args) => files.has(name) ? ts.createSourceFile(name, files.get(name)!, version, true) : read(name, version, ...args);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([...files.keys()], options, host));
  assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, host));
});
