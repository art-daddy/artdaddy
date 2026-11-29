// Contract-driven arg clamping. Every numeric tool arg is clamped to the
// `minimum`/`maximum` declared for it in the tool contract (pulled at runtime
// from /contract/tools), recursively through nested objects and arrays. The
// contract is the SINGLE SOURCE OF TRUTH for both the documented range and the
// clamp, so adding min/max to a param both documents it AND auto-clamps
// out-of-range model input. No-op for tools/params that declare no range (or
// before the contract has loaded).
//
// The other two normalisers the dispatch boundary (tools/registry.ts) runs before a handler
// sees a call live here too: dropStrictNulls (a blank the model only sent because it had to)
// and numbersFromText (a number the model wrote as text).
import { paramSchema, toolDefinition, type ParamSchema } from ".";

type Schema = ParamSchema;

function clampVal(schema: Schema | undefined, value: unknown): unknown {
  if (!schema || value === null || value === undefined) return value;
  if (typeof value === "number") {
    let v = value;
    if (typeof schema.minimum === "number") v = Math.max(schema.minimum, v);
    if (typeof schema.maximum === "number") v = Math.min(schema.maximum, v);
    return v;
  }
  if (Array.isArray(value)) {
    return schema.items ? value.map((el) => clampVal(schema.items, el)) : value;
  }
  if (typeof value === "object" && schema.properties) {
    const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const [k, sub] of Object.entries(schema.properties)) {
      if (k in out) out[k] = clampVal(sub, out[k]);
    }
    return out;
  }
  return value;
}

/** Clamp every numeric arg of a tool call to its contract min/max (recursively).
 *  Returns a clamped COPY; a no-op when the tool or a param declares no range. */
export function clampArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const schema = paramSchema(name);
  if (!schema?.properties) return args;
  return clampVal(schema, args) as Record<string, unknown>;
}

const declaresNull = (s: Schema): boolean => Array.isArray(s.type) && s.type.includes("null");

/** A value the model only produced because it had to produce something. */
const isBlank = (v: unknown, schema: Schema): boolean =>
  v === "" || (v === null && !declaresNull(schema));

function stripVal(schema: Schema | undefined, value: unknown): unknown {
  if (!schema || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return schema.items ? value.map((el) => stripVal(schema.items, el)) : value;
  }
  if (typeof value === "object" && schema.properties) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const sub = schema.properties[k];
      if (!sub) {
        out[k] = v; // undeclared: unknownParams reports it, don't silently eat it
        continue;
      }
      if (isBlank(v, sub)) continue;
      out[k] = stripVal(sub, v);
    }
    return out;
  }
  return value;
}

/** Drop args the model only filled in because it had to, so a handler sees the same
 *  thing it saw when a param could simply be omitted.
 *
 *  We send tools to OpenAI in STRICT mode, where every property must be present;
 *  optionality is expressed as a `["integer", "null"]` union, so the model says
 *  "unset" by sending null. It also reaches for `""` on string params — with or
 *  without strict mode. Without this, `Number(null) === 0` turns every unset numeric
 *  into a real 0 (a 0x0 canvas, a `[0, 0)` window) and an empty string gets looked up
 *  as a real id; both in every tool at once, which is why it belongs at the shared
 *  boundary and not in 56 handlers.
 *
 *  The CONTRACT we serve is un-strictified, so a param that is genuinely nullable
 *  (set_transition.transition_in, where null means "remove the transition") still
 *  declares null and keeps it. Free-form objects declare no properties, so the walk
 *  never descends into them and the model's own data survives. */
export function dropStrictNulls(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const schema = paramSchema(name);
  if (!schema?.properties) return args;
  return stripVal(schema, args) as Record<string, unknown>;
}

/** A plain decimal: an optional minus, a whole part without a leading zero (0 itself aside) and
 *  an optional fraction. That is JSON's own number grammar less the exponent, so a text it
 *  accepts reads as exactly the number JSON gives the same digits. Nothing else qualifies: no
 *  padding, no "+", no ".5" or "5.", no units, no hex, no exponent, no "NaN" or "Infinity". */
const PLAIN_DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

const declares = (schema: Schema, type: string): boolean =>
  Array.isArray(schema.type) ? schema.type.includes(type) : schema.type === type;

/** The number `text` stands for at a parameter `schema` declares, or undefined: when the
 *  parameter takes no number, when the text is not exactly a plain decimal, and when the
 *  parameter itself would not take that number (a fraction where it must be an integer, below
 *  its minimum, above its maximum, not one of its values). */
export function numberWrittenAsText(schema: Schema, text: string): number | undefined {
  const fractions = declares(schema, "number");
  if (!fractions && !declares(schema, "integer")) return undefined;
  if (!PLAIN_DECIMAL.test(text)) return undefined;
  const n = Number(text);
  // Digits past the largest double read as Infinity, which no parameter takes.
  if (!Number.isFinite(n)) return undefined;
  if (!fractions && !Number.isInteger(n)) return undefined;
  if (n < (schema.minimum ?? -Infinity) || n > (schema.maximum ?? Infinity)) return undefined;
  if (schema.enum && !schema.enum.includes(n)) return undefined;
  return n;
}

/** `value` with every number written as text read as that number, at each numeric position
 *  `schema` declares, through nested objects and arrays. Never changes `value` itself: what
 *  changed is a copy, and with nothing to read it returns `value` as it came, so the handler
 *  sees exactly what was sent and the call's record keeps what the model wrote. */
export function readNumbersWrittenAsText(schema: Schema, value: unknown): unknown {
  if (typeof value === "string") return numberWrittenAsText(schema, value) ?? value;
  if (Array.isArray(value)) {
    if (!schema.items) return value;
    let out: unknown[] | null = null;
    for (const [i, el] of value.entries()) {
      const read = readNumbersWrittenAsText(schema.items, el);
      if (read !== el) (out ??= value.slice())[i] = read;
    }
    return out ?? value;
  }
  if (value !== null && typeof value === "object" && schema.properties) {
    const rec = value as Record<string, unknown>;
    let out: Record<string, unknown> | null = null;
    for (const [key, sub] of Object.entries(schema.properties)) {
      const read = readNumbersWrittenAsText(sub, rec[key]);
      if (read !== rec[key]) (out ??= { ...rec })[key] = read;
    }
    return out ?? value;
  }
  return value;
}

/** Read every number a tool call wrote as text ("1920" where the schema says integer) as that
 *  number, by the tool's own schema in the catalog.
 *
 *  Some models write a number as a JSON string. Handlers read a non-number as "not given" (the
 *  canvas kept its size and the call still said ok), store it as text (a keyframe value), or
 *  refuse it and cost the agent a round trip. Reading it here, once, covers every numeric
 *  parameter of every tool and every caller: the in-app agent and MCP both reach a tool through
 *  the registry, and MCP's own manage_project calls this too. Only an exact plain decimal that
 *  the parameter itself takes is read (see numberWrittenAsText); any other text reaches the tool
 *  unchanged, so the tool answers it as it always has. */
export function numbersFromText(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const schema = toolDefinition(name)?.parameters;
  if (!schema) return args;
  return readNumbersWrittenAsText(schema, args) as Record<string, unknown>;
}
