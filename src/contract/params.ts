// Client-side tool-arg NAME validation, read from the bundled contract (src/contract/catalog.json,
// generated from the server's registry by `npm run codegen`). Our split (server declares the
// contract, client executes) means a param the model sends that the client doesn't read is
// otherwise silently dropped; this rejects any top-level arg the tool's schema does not declare,
// so a mis-named / hallucinated param fails LOUDLY.
//
// Scope: TOP-LEVEL keys only (nested object/array params are the tool's own job,
// and clampArgs already walks the full schema for ranges).
import { allTools, liveParamNames, liveRequiredParams } from ".";

// Params some tools accept that are CLIENT-INJECTED, not model-facing, so they
// are legitimately absent from the served schema. Keep this list tiny + honest.
// Currently EMPTY: library_op's `add` (which carried a client-set `source`
// provenance) was removed in CONTRACT_VERSION 1.2.0 — importing media, with its
// provenance, is now import_media's job, and that persist path bypasses this
// top-level validation. The mechanism stays for any future internal-only param.
const INTERNAL_PARAMS: Record<string, readonly string[]> = {};

// Params a tool no longer takes, each with the place it moved to in the tool's schema. The registry still refuses one as unknown; its refusal says where it went, so a caller on
// the old name (a conversation begun on an older version, a model that remembers the old call) hears it. The `export` tool's door reads the same table (exportToolArgs.ts).
const RETIRED_PARAMS: Record<string, Readonly<Record<string, string>>> = {
  export: {
    resolution: "advanced.resolution",
    quality: "advanced.file_size",
    fps: "advanced.frame_rate",
  },
};

/** Every retired param of every tool, with the place it moved to (for the conformance guard that holds the table to the schema). */
export function retiredParams(): { tool: string; param: string; movedTo: string }[] {
  return Object.entries(RETIRED_PARAMS).flatMap(([tool, moved]) =>
    Object.entries(moved).map(([param, movedTo]) => ({ tool, param, movedTo })),
  );
}

/** The sentence that tells a caller where a param `name` no longer takes went; null for a param that was never retired. */
export function retiredParamHint(name: string, param: string): string | null {
  const moved = Object.prototype.hasOwnProperty.call(RETIRED_PARAMS, name)
    ? RETIRED_PARAMS[name]
    : undefined;
  if (!moved || !Object.prototype.hasOwnProperty.call(moved, param)) return null;
  return `${param} is no longer an argument of ${name}: pass it as ${moved[param]}.`;
}

/** The registry's refusal of top-level params a tool does not declare: which ones, the ones it takes, and where each retired one went. */
export function unknownParamsError(name: string, unknown: readonly string[]): string {
  const allowed = toolParams(name).join(", ") || "(none)";
  const moved = unknown.flatMap((param) => retiredParamHint(name, param) ?? []);
  return [`${name}: unknown param(s) ${unknown.join(", ")}. Allowed: ${allowed}.`, ...moved].join(
    " ",
  );
}

/** Top-level param names a tool declares (empty for a tool the contract doesn't know). */
export function toolParams(name: string): string[] {
  return liveParamNames(name) ?? [];
}

export function missingClipMessage(tool: string, clipId: string): string {
  const message = `clip not found on the timeline: ${clipId}. Call get_timeline for valid clip IDs.`;
  return toolParams(tool).includes("media_ref")
    ? `${message} For a library asset, use media_ref with its library ID or filename; get_project_state lists the library.`
    : `${message} A library asset must be placed on the timeline before this tool can read its clip.`;
}

/** True when the contract knows this tool's params. */
export function hasParamSchema(name: string): boolean {
  return liveParamNames(name) !== null;
}

/** Every tool name in the bundled contract (used by the conformance test + fuzzers). */
export function snapshotToolNames(): string[] {
  return allTools().map((t) => t.name);
}

/** Required param names for a tool. */
export function requiredParams(name: string): string[] {
  return liveRequiredParams(name) ?? [];
}

/** Top-level keys in `args` the tool's schema does NOT declare. Underscore-prefixed
 *  keys are client-internal (injected after the model call, e.g. `_model_id`) and
 *  always allowed; returns [] for a tool the contract doesn't know (can't validate). */
export function unknownParams(name: string, args: Record<string, unknown>): string[] {
  const params = liveParamNames(name);
  if (!params) return [];
  const allowed = new Set([...params, ...(INTERNAL_PARAMS[name] ?? [])]);
  return Object.keys(args).filter((k) => !k.startsWith("_") && !allowed.has(k));
}
