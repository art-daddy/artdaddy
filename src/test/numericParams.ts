// Every parameter position the bundled catalog declares, as a path into a tool call, for the tests
// of the rule that a number written as text is read as the number (numbersFromText in
// src/contract/clamp.ts). Walked from the catalog itself, so a tool or a parameter added there is
// covered by those tests the day it lands, with no list for anyone to update.
import { toolsForSurface, type ParamSchema, type RawTool } from "../contract";

/** One step into a call: a property name, or ITEM for "an element of this array". */
export const ITEM = Symbol("item");
export type Step = string | typeof ITEM;

export interface Position {
  tool: string;
  path: Step[];
  schema: ParamSchema;
  /** Whose schema this is: the tool's parameters, or the text-only variant some models are sent. */
  variant: "parameters" | "text_variant";
}

export const typesOf = (s: ParamSchema): string[] =>
  Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];

export const takesNumber = (s: ParamSchema): boolean =>
  typesOf(s).some((t) => t === "number" || t === "integer");

/** Every active tool of either surface: manage_project is MCP's alone, and it counts too. */
export function activeTools(): RawTool[] {
  const byName = new Map<string, RawTool>();
  for (const tool of [...toolsForSurface("app"), ...toolsForSurface("mcp")])
    byName.set(tool.name, tool);
  return [...byName.values()];
}

function walk(
  schema: ParamSchema | undefined,
  path: Step[],
  visit: (schema: ParamSchema, path: Step[]) => void,
): void {
  if (!schema) return;
  visit(schema, path);
  for (const [key, sub] of Object.entries(schema.properties ?? {}))
    walk(sub, [...path, key], visit);
  if (schema.items) walk(schema.items, [...path, ITEM], visit);
}

/** The positions of every active tool's parameters (and of its text-only variant) that `pick`
 *  selects, the top-level object itself aside. */
export function positions(pick: (schema: ParamSchema) => boolean): Position[] {
  const out: Position[] = [];
  for (const tool of activeTools()) {
    const roots: Array<[Position["variant"], ParamSchema | undefined]> = [
      ["parameters", tool.parameters],
      ["text_variant", tool.text_variant?.parameters],
    ];
    for (const [variant, root] of roots)
      walk(root, [], (schema, path) => {
        if (path.length && pick(schema)) out.push({ tool: tool.name, path, schema, variant });
      });
  }
  return out;
}

/** A tool call that carries `leaf` at `path`, inside the fewest objects and arrays that get it there. */
export function place(path: Step[], leaf: unknown): Record<string, unknown> {
  const build = (i: number): unknown =>
    i === path.length
      ? leaf
      : path[i] === ITEM
        ? [build(i + 1)]
        : { [path[i] as string]: build(i + 1) };
  return build(0) as Record<string, unknown>;
}

/** What `call` holds at `path` (the first element of each array on the way). */
export function at(call: unknown, path: Step[]): unknown {
  let cur = call;
  for (const step of path) {
    if (step === ITEM) cur = Array.isArray(cur) ? cur[0] : undefined;
    else cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[step] : undefined;
  }
  return cur;
}

/** "add_clips.entries[].timeline_in", for a failure message. */
export function label(p: Position): string {
  let s = p.tool + (p.variant === "text_variant" ? "(text variant)" : "");
  for (const step of p.path) s += step === ITEM ? "[]" : `.${step}`;
  return s;
}
