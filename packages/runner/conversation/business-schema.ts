/** Synchronous, local-reference admission for captured draft-07 method parameters. */
import type Ajv from "ajv";
import type { JSONSchema7 as JsonSchema } from "json-schema";
import { argument } from "../value.ts";

type Location = { uri: string; path: string };
const segment = (key: string) => encodeURIComponent(key.replaceAll("~", "~0").replaceAll("/", "~1"));
/** Visit only schema positions. Index pointers in the whole document and nested $id resources,
 * using Ajv's public URI resolver for scope changes. Literal const/enum/default data stays data,
 * including boolean literals: references cannot activate an unchecked second schema surface. */
export function assertBusinessReferences(schema: JsonSchema, ajv: Ajv): void {
  const positions = new Set<string>(), references: string[] = [];
  const resolver = ajv.opts.uriResolver!;
  function canonical(ref: string): string {
    const [uri, fragment = ""] = ref.split("#");
    return uri + "#" + (fragment ? "/" + fragment.slice(1).split("/").map(part =>
      segment(decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~"))).join("/") : "");
  }
  function visit(value: unknown, base: string, locations: Location[]): void {
    if (typeof value !== "boolean" && (!value || typeof value !== "object" || Array.isArray(value))) return;
    if (typeof value === "object" && value !== null) {
      const schemaId = (value as Record<string, unknown>).$id;
      if (typeof schemaId === "string") {
        const resolved = resolver.resolve(base, schemaId), uri = resolved.split("#")[0];
        if (value === schema || uri !== base.split("#")[0]) locations = [...locations, { uri, path: "" }];
        base = resolved;
      }
    }
    for (const { uri, path } of locations) positions.add(uri + "#" + path);
    if (typeof value === "boolean") return;
    const node = value as Record<string, unknown>;
    argument(!Object.hasOwn(node, "$async"));
    if (Object.hasOwn(node, "$ref")) {
      argument(typeof node.$ref === "string" && (node.$ref === "#" || node.$ref.startsWith("#/")));
      references.push(canonical(resolver.resolve(base, node.$ref)));
    }
    const child = (value: unknown, suffix: string) => visit(value, base, locations.map(location => ({ ...location, path: location.path + suffix })));
    for (const key of ["properties", "patternProperties", "$defs", "definitions", "dependencies"]) {
      const entries = node[key];
      if (entries && typeof entries === "object" && !Array.isArray(entries)) {
        // Ajv ignores this declared property, making a purported business contract unusable.
        if (key === "properties") argument(!Object.hasOwn(entries, "__proto__"));
        for (const [name, value] of Object.entries(entries)) child(value, `/${segment(key)}/${segment(name)}`);
      }
    }
    for (const key of ["items", "additionalProperties", "additionalItems", "contains", "not", "if", "then", "else", "propertyNames"])
      if (Array.isArray(node[key])) node[key].forEach((value, i) => child(value, `/${segment(key)}/${i}`)); else child(node[key], `/${segment(key)}`);
    for (const key of ["anyOf", "oneOf", "allOf"])
      if (Array.isArray(node[key])) node[key].forEach((value, i) => child(value, `/${segment(key)}/${i}`));
  }
  visit(schema, "", [{ uri: "", path: "" }]);
  for (const ref of references) argument(positions.has(ref));
}
