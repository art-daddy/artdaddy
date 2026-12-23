// The `export` tool's settings as a call names them (art-daddy/backlog#609, the owner's rule of 20 Dec 2026): the Export window's Quality | Fast choice is `mode`, and the window's Advanced
// settings are one `advanced` object, each by the window's own name (its label in lower case, a space written `_`) and value. Behind the registry's door the exporter reads the window's
// older names (`resolution`, `quality`, `fps`) and the Quality or Fast slot the window hands over in the tool context; this file turns the one into the other, once, at that door
// (`exportToolCall` in exportItems.ts), so nothing behind it changes, and turns what the window shows into the call it makes (`callOfSettings`, for MenuBar). Pure: the switch that
// offers Fast is read by the caller. The guard that holds the window and the tool to each other is src/contract/exportPanel.conformance.test.tsx.
import type { ClientToolContext, ExportRouteSlot } from "../tools/context";
import { retiredParamHint } from "../contract/params";
import type { ChipPref } from "./chipPref";
import { qualityEntries, type Choice } from "./exportChoiceView";
import type { ExportQuality, ExportResolution } from "./exportOptions";
import { QUICK_BUNDLE, SIZE_PRESETS } from "./exportRoute";

type Args = Record<string, unknown>;

/** The tool's `mode` values: the window's two choices. A record over the window's own type, so a choice added there does not compile here until it is listed. */
const MODES: Readonly<Record<Choice, true>> = { quality: true, fast: true };
/** The Resolution values: the project's own size, then every size the window's list can offer. */
export const TOOL_RESOLUTIONS: readonly ExportResolution[] = Object.freeze([
  "source",
  ...SIZE_PRESETS,
]);
/** The File size values: the window's own words for its three entries, in lower case, and the exporter's quality behind each. */
export const FILE_SIZE_OF: Readonly<Record<ExportQuality, string>> = Object.freeze(
  Object.fromEntries(
    qualityEntries().map((entry) => [entry.value, entry.label.toLowerCase()]),
  ) as Record<ExportQuality, string>,
);
const QUALITY_OF: Readonly<Record<string, ExportQuality>> = Object.freeze(
  Object.fromEntries(
    (Object.entries(FILE_SIZE_OF) as [ExportQuality, string][]).map(([quality, word]) => [
      word,
      quality,
    ]),
  ),
);
/** The Graphics chip values: the window's two. */
const CHIPS: Readonly<Record<ChipPref, true>> = { auto: true, off: true };
/** The lowest and highest Frame rate a call may name (the contract's own bounds, which the registry clamps to before the door). */
export const TOOL_RATE_RANGE = Object.freeze({ min: 1, max: 120 });

/** The Advanced settings a call may name, in the order the window draws them. */
export const ADVANCED_KEYS = Object.freeze([
  "resolution",
  "frame_rate",
  "file_size",
  "graphics_chip",
] as const);
type AdvancedKey = (typeof ADVANCED_KEYS)[number];

/** How a call asks for this export alone to be made without the graphics chip, behind the door. Underscored: the registry lets such a key through, so one a caller sends is dropped. */
export const CHIP_OFF_ARG = "_chip";

/** What becomes of the Quality or Fast slot the context carries. */
export type RouteChange =
  { kind: "keep" } | { kind: "drop" } | { kind: "set"; slot: ExportRouteSlot };

export type ExportCallRead =
  { ok: true; args: Args; route: RouteChange } | { ok: false; error: string };

const NOTHING = "Nothing was exported.";
const named = (value: unknown): boolean => value !== undefined && value !== null;
/** A key the record itself holds: never one every object inherits ('constructor', '__proto__'). */
const own = (record: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);
const isRecord = (value: unknown): value is Args =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const word = (value: unknown): string | null =>
  typeof value === "string" ? value.trim().toLowerCase() : null;
const shown = (value: unknown): string => {
  try {
    return typeof value === "string" ? `'${value}'` : (JSON.stringify(value) ?? String(value));
  } catch {
    return String(value);
  }
};
const listed = (values: readonly string[]): string =>
  values.length < 2
    ? values.join("")
    : `${values.slice(0, -1).join(", ")} or ${values[values.length - 1]}`;
const refuse = (error: string): ExportCallRead => ({
  ok: false,
  error: `export: ${error} ${NOTHING}`,
});

/** The File size Fast keeps (the window locks its list there under Fast). */
export const FAST_FILE_SIZE: string = FILE_SIZE_OF[QUICK_BUNDLE.quality];

/** Reads a call to the `export` tool: its `mode` and `advanced` checked against the window's values and written as the exporter's own arguments, and what becomes of the context's
 *  Quality or Fast slot. `slot` is the slot the call came with (the window's, when MenuBar makes the call); `fastOn` is the switch that offers Fast (`quick_route`). Never throws.
 *  - Quality (no `mode`, or 'quality') drops a Fast slot: the call says which it is. Any other slot stays as it was.
 *  - Fast keeps the window's Fast slot (it knows which settings the person set) and otherwise sets one whose settings are the `advanced` keys the call names: a value named wins
 *    over Fast's own, 'source' included. Fast is refused for separate files, with a File size Fast does not keep, and while its switch is off with no window's slot to go by. */
export function readExportCall(
  call: Args,
  slot: ExportRouteSlot | undefined,
  fastOn: boolean,
): ExportCallRead {
  const args: Args = {};
  for (const [key, value] of Object.entries(call)) {
    if (key === "mode" || key === "advanced" || key === CHIP_OFF_ARG) continue;
    // The exporter's own names, which a call no longer carries (the contract's retired params, src/contract/params.ts): the registry refuses them first, and this door does too for
    // a caller that does not come through the registry, each with where it went.
    const moved = retiredParamHint("export", key);
    if (moved !== null) {
      if (!named(value)) continue;
      return refuse(
        `${moved} The Export window's Advanced settings are ${ADVANCED_KEYS.join(", ")}.`,
      );
    }
    // Defined, never assigned: a key named '__proto__' stays a key and never lends the exporter a setting.
    Object.defineProperty(args, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const modeWord = named(call.mode) ? word(call.mode) : "quality";
  if (modeWord === null || !own(MODES, modeWord))
    return refuse(
      `mode must be ${listed(Object.keys(MODES).map((m) => `'${m}'`))} (got ${shown(call.mode)}).`,
    );
  const fast = modeWord === "fast";

  const advanced = named(call.advanced) ? call.advanced : {};
  if (!isRecord(advanced))
    return refuse(
      `advanced must be an object of the Export window's Advanced settings (${ADVANCED_KEYS.join(", ")}), got ${shown(call.advanced)}.`,
    );
  const set = Object.keys(advanced).filter((key) => named(advanced[key]));
  const unknown = set.filter((key) => !(ADVANCED_KEYS as readonly string[]).includes(key));
  if (unknown.length)
    return refuse(
      `unknown advanced setting(s) ${unknown.join(", ")}. Allowed: ${ADVANCED_KEYS.join(", ")}.`,
    );
  const has = (key: AdvancedKey): boolean => set.includes(key);

  if (has("resolution")) {
    const size = word(advanced.resolution);
    if (size === null || !(TOOL_RESOLUTIONS as readonly string[]).includes(size))
      return refuse(
        `advanced.resolution must be ${listed(TOOL_RESOLUTIONS.map((r) => `'${r}'`))} (got ${shown(advanced.resolution)}).`,
      );
    args.resolution = size;
  }
  if (has("frame_rate")) {
    const rate = advanced.frame_rate;
    if (
      typeof rate !== "number" ||
      !Number.isFinite(rate) ||
      rate < TOOL_RATE_RANGE.min ||
      rate > TOOL_RATE_RANGE.max
    )
      return refuse(
        `advanced.frame_rate must be a number of frames a second from ${TOOL_RATE_RANGE.min} to ${TOOL_RATE_RANGE.max} (got ${shown(rate)}).`,
      );
    args.fps = rate;
  }
  if (has("file_size")) {
    const size = word(advanced.file_size);
    const quality = size === null || !own(QUALITY_OF, size) ? undefined : QUALITY_OF[size];
    if (quality === undefined)
      return refuse(
        `advanced.file_size must be ${listed(Object.values(FILE_SIZE_OF).map((w) => `'${w}'`))} (got ${shown(advanced.file_size)}).`,
      );
    if (fast && size !== FAST_FILE_SIZE)
      return refuse(
        `with mode 'fast' the File size stays '${FAST_FILE_SIZE}' (the Export window locks it there), so advanced.file_size ${shown(advanced.file_size)} cannot go with it. Ask the user which they want.`,
      );
    args.quality = quality;
  }
  if (has("graphics_chip")) {
    const chip = word(advanced.graphics_chip);
    if (chip === null || !own(CHIPS, chip))
      return refuse(
        `advanced.graphics_chip must be ${listed(Object.keys(CHIPS).map((c) => `'${c}'`))} (got ${shown(advanced.graphics_chip)}).`,
      );
    if (chip === "off") args[CHIP_OFF_ARG] = "off";
  }

  if (!fast)
    return { ok: true, args, route: slot?.route === "quick" ? { kind: "drop" } : { kind: "keep" } };
  if (named(call.media_refs) || named(call.clip_ids))
    return refuse(
      "mode 'fast' is for the whole timeline, not for separate files (media_refs, clip_ids): leave mode out for them.",
    );
  if (slot?.route === "quick") return { ok: true, args, route: { kind: "keep" } };
  if (!fastOn)
    return refuse(
      "mode 'fast' is switched off in this app right now. Ask the user whether to export at Quality (leave mode out).",
    );
  return {
    ok: true,
    args,
    route: {
      kind: "set",
      slot: {
        route: "quick",
        explicit: { size: has("resolution"), fps: has("frame_rate"), quality: has("file_size") },
      },
    },
  };
}

/** The context with its Quality or Fast slot changed as `change` says, on the context itself and on every context its `detach` makes (a queued export, the card's Try again and the
 *  app's own restart read the slot there). `keep` returns the same context. */
export function withRoute(ctx: ClientToolContext, change: RouteChange): ClientToolContext;
export function withRoute(
  ctx: ClientToolContext | null,
  change: RouteChange,
): ClientToolContext | null;
export function withRoute(
  ctx: ClientToolContext | null,
  change: RouteChange,
): ClientToolContext | null {
  if (!ctx || change.kind === "keep") return ctx;
  const next: ClientToolContext = { ...ctx };
  delete next.exportRoute;
  if (change.kind === "set") next.exportRoute = change.slot;
  const detach = ctx.detach;
  if (detach) next.detach = () => withRoute(detach(), change);
  return next;
}

/** The call the Export window makes for what it shows (MenuBar's Export, its menu's presets and the File menu's item): Fast when the person chose it, and the Advanced settings the
 *  window sends, by the tool's names. The settings key for key, read back by `readExportCall`, are the ones the window shows. */
export function callOfSettings(settings: {
  resolution: ExportResolution;
  quality: ExportQuality;
  fps: number | null;
  route?: ExportRouteSlot;
}): Args {
  return {
    ...(settings.route?.route === "quick" ? { mode: "fast" } : {}),
    advanced: {
      resolution: settings.resolution,
      file_size: FILE_SIZE_OF[settings.quality],
      ...(settings.fps === null ? {} : { frame_rate: settings.fps }),
    },
  };
}
