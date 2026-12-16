import { canonicalDigest } from "../../config/canonical.js";
import type { Tool } from "../../generated/codex/Tool.js";
import type { JsonValue } from "../../generated/codex/serde_json/JsonValue.js";

// Walk schema positions only. A parameter called "description" and values in
// enum, const, default or custom keywords are data, never documentation.
const maps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const schemas = new Set(["items", "prefixItems", "additionalItems", "additionalProperties", "contains", "not",
  "propertyNames", "unevaluatedItems", "unevaluatedProperties", "allOf", "anyOf", "oneOf", "if", "then", "else"]);
function contract(value: JsonValue | undefined): unknown {
  if (Array.isArray(value)) return value.map(contract);
  if (!value || typeof value !== "object") return value;
  const { title, description, examples, $comment, ...rest } = value;
  return Object.fromEntries(Object.entries(rest).map(([key, v]) => {
    if (maps.has(key) && v && typeof v === "object" && !Array.isArray(v))
      return [key, Object.fromEntries(Object.entries(v).map(([name, schema]) => [name, contract(schema)]))];
    return [key, schemas.has(key) ? contract(v) : v];
  }));
}

// The projection is used only to compare grants. Codex always receives the
// original tool, including its name, full documentation and original schemas.
export function toolContract(tool: Tool) {
  const hints = tool.annotations;
  const flags = hints && typeof hints === "object" && !Array.isArray(hints)
    ? Object.fromEntries(Object.entries(hints).filter(([name]) => name !== "title")) : hints;
  return canonicalDigest({ input: contract(tool.inputSchema), flags: flags ?? null,
    output: contract(tool.outputSchema) ?? null });
}

// The local file and computation server is controlled by this build.
export function definitionDigest(tool: Tool) {
  return canonicalDigest({ input: tool.inputSchema, flags: tool.annotations ?? null,
    description: tool.description ?? null, output: tool.outputSchema ?? null });
}
