// The `export` tool's door as the eval's stand-ins play it (journey.ts, jobs.ts; art-daddy/backlog#609). The call is read by the app's own reader
// (timeline/exportToolArgs.ts readExportCall), so a call the app refuses (an old flat setting, a value the Export window does not have, Fast for separate
// files) is refused here in the app's words, and the reply says the Export window's choice the export runs as and the size of the file it makes, as the
// app's reply does (render.ts exportTimelineTool `mode` and `size`), by the app's own rules: Quality's picture by deliveredPicture (exportOptions.ts), Fast's
// by quickSettings (exportRoute.ts). Fast is offered as the app offers it before the server has said anything (exportFlags.ts `quick_route`).
// The same reading tells a case's check what file a call makes (`exportOutcome`): its choice, picture, rate, File size and whether the graphics chip was
// switched off, so the check grades the file and not the words of the call. A trace records the call as the model wrote it, so the check first reads it
// as the registry hands it to the tool (registry.ts run): an explicit null is absent, a number written as text is the number, an argument the tool does
// not declare is refused, and a number is clamped to the contract's bounds.
import { COMPILED_FLAG_DEFAULTS } from "../api/exportFlags";
import { clampArgs, dropStrictNulls, numbersFromText } from "../contract/clamp";
import { toolParams, unknownParams } from "../contract/params";
import {
  deliveredPicture,
  type ExportQuality,
  type ExportResolution,
} from "../timeline/exportOptions";
import { explicitOfCall, quickSettings, QUICK_QUALITY } from "../timeline/exportRoute";
import { CHIP_OFF_ARG, FILE_SIZE_OF, readExportCall } from "../timeline/exportToolArgs";

/** The project's picture, as its timeline holds it (`canvas`); anything unreadable leaves the picture out. */
export type StandInCanvas = { width?: unknown; height?: unknown; fps?: unknown } | null | undefined;

/** What one call to `export` makes. */
export interface ExportOutcome {
  mode: "quality" | "fast";
  /** The file's picture as the reply says it ("1280x720") and its frames a second; absent where the canvas cannot be read. */
  size?: string;
  fps?: number;
  /** The File size it is encoded at, in the Export window's words. */
  file_size: string;
  /** Made without the graphics chip (Advanced: Graphics chip Off). */
  chip_off: boolean;
}

export type StandInExport = ({ ok: true } & ExportOutcome) | { ok: false; error: string };

/** The exporter's quality when a call names none: libx264's own default (crfFor leaves -crf out), which is Medium's CRF, and the chip's
 *  Medium (render.ts chipVideoArgs), so Balanced in the window's words. */
const QUALITY_UNSET: ExportQuality = "medium";

/** Reads a call to `export` as the app's door does, and says what the export makes for the case's `canvas`. */
export function exportOutcome(call: Record<string, unknown>, canvas: StandInCanvas): StandInExport {
  const given = numbersFromText("export", dropStrictNulls("export", call));
  const unknown = unknownParams("export", given);
  if (unknown.length)
    return {
      ok: false,
      error: `export: unknown param(s) ${unknown.join(", ")}. Allowed: ${toolParams("export").join(", ")}.`,
    };
  const read = readExportCall(
    clampArgs("export", given),
    undefined,
    COMPILED_FLAG_DEFAULTS.quick_route,
  );
  if (!read.ok) return read;
  const fast = read.route.kind === "set";
  const mode = fast ? "fast" : "quality";
  const named =
    typeof read.args.quality === "string" ? (read.args.quality as ExportQuality) : undefined;
  const quality: ExportQuality = named ?? (fast ? QUICK_QUALITY : QUALITY_UNSET);
  const outcome = {
    mode,
    file_size: FILE_SIZE_OF[quality],
    chip_off: read.args[CHIP_OFF_ARG] === "off",
  } as const;
  const width = Number(canvas?.width);
  const height = Number(canvas?.height);
  const fps = Number(canvas?.fps);
  if (!(width > 0 && height > 0 && fps > 0)) return { ok: true, ...outcome };
  const resolution =
    typeof read.args.resolution === "string"
      ? (read.args.resolution as ExportResolution)
      : undefined;
  const rate = typeof read.args.fps === "number" ? read.args.fps : undefined;
  const picture =
    read.route.kind === "set"
      ? quickSettings({
          canvas: { width, height, fps },
          requested: { resolution, fps: rate },
          explicit: read.route.slot.explicit ?? explicitOfCall(read.args),
        }).delivered
      : deliveredPicture({ width, height, fps }, { resolution, fps: rate });
  return {
    ok: true,
    ...outcome,
    ...(picture ? { size: `${picture.width}x${picture.height}`, fps: picture.fps } : {}),
  };
}

/** The stand-in's door: the app's refusal, or the choice and the size its reply and list say. */
export function readStandInExport(
  call: Record<string, unknown>,
  canvas: StandInCanvas,
): { ok: true; mode: "quality" | "fast"; size?: string } | { ok: false; error: string } {
  const outcome = exportOutcome(call, canvas);
  if (!outcome.ok) return outcome;
  return { ok: true, mode: outcome.mode, ...(outcome.size ? { size: outcome.size } : {}) };
}
