// A JSON Schema checker for exactly the keywords the schemas in schema/v0 use. Anything
// else throws, so a schema cannot quietly use a keyword this does not check.
export type Schema = Record<string, unknown>;
const KNOWN = new Set([
  "$schema", "$id", "$defs", "$ref", "title", "description", "deprecated", "type", "enum", "const", "required", "properties",
  "additionalProperties", "items", "minimum", "maximum", "minLength", "maxLength", "pattern", "minItems", "maxItems", "oneOf", "if", "then", "multipleOf",
  "dependentRequired",
]);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const typeOf = (v: unknown) =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v;

export function valid(root: Schema, value: unknown, s: Schema = root): boolean {
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`schema keyword not supported here: ${k}`);
  if (typeof s.$ref === "string") {
    const name = /^#\/\$defs\/(\w+)$/.exec(s.$ref)?.[1];
    const target = name && (root.$defs as Record<string, Schema>)[name];
    if (!target) throw new Error(`unresolved $ref ${s.$ref}`);
    if (!valid(root, value, target)) return false;
  }
  if (s.type !== undefined) {
    const types = ([] as unknown[]).concat(s.type);
    const t = typeOf(value);
    if (!types.includes(t) && !(t === "integer" && types.includes("number"))) return false;
  }
  if (s.enum && !(s.enum as unknown[]).some((e) => same(e, value))) return false;
  if ("const" in s && !same(s.const, value)) return false;
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) return false;
    if (typeof s.maximum === "number" && value > s.maximum) return false;
    if (typeof s.multipleOf === "number" && value % s.multipleOf !== 0) return false;
  }
  if (typeof value === "string") {
    const length = [...value].length; // code points, as JSON Schema counts
    if (typeof s.minLength === "number" && length < s.minLength) return false;
    if (typeof s.maxLength === "number" && length > s.maxLength) return false;
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) return false;
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) return false;
    if (typeof s.maxItems === "number" && value.length > s.maxItems) return false;
    if (s.items && !value.every((v) => valid(root, v, s.items as Schema))) return false;
  }
  if (typeOf(value) === "object") {
    const o = value as Record<string, unknown>;
    if (s.required && !(s.required as string[]).every((k) => Object.hasOwn(o, k))) return false;
    const needs = (s.dependentRequired ?? {}) as Record<string, string[]>;
    for (const [k, also] of Object.entries(needs)) if (Object.hasOwn(o, k) && !also.every((a) => Object.hasOwn(o, a))) return false;
    const props = (s.properties ?? {}) as Record<string, Schema>;
    for (const [k, v] of Object.entries(o)) {
      if (Object.hasOwn(props, k)) {
        if (!valid(root, v, props[k]!)) return false;
      } else if (s.additionalProperties === false) return false;
    }
  }
  if (s.oneOf && (s.oneOf as Schema[]).filter((b) => valid(root, value, b)).length !== 1) return false;
  if (s.if && valid(root, value, s.if as Schema) && s.then && !valid(root, value, s.then as Schema)) return false;
  return true;
}
