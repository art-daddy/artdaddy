// How loud a sound is, on the timeline-only surface. The app's rules send the agent to inspect_media's `loudness` before
// it changes a volume, and the rig answered "not available": a run that looked first, as it should, was measured on the
// rig. No media exists here, so each file has a fixed level, by what its name says it holds, and the clip's volume is
// applied by the app's own code (withClipGain). Only a sound is answered: a look at a picture stays "not available", and
// a case whose timeline holds no sound keeps its surface as it was.
import { missingClipMessage } from "../contract/params";
import { kindOf } from "../media/formats";
import { canvasFps } from "../timeline/frames";
import { clipKind, clipSourceSpanSeconds, findClip } from "../timeline/helpers";
import type { Clip, Timeline } from "../timeline/model";
import { withClipGain } from "../tools/inspect";
import type { Loudness } from "../tools/loudness";
import type { ClientToolRegistry } from "../tools/registry";

const SPEECH: Loudness = { integrated_lufs: -19.4, true_peak_dbtp: -3.2, rms_dbfs: -22.1 };
/** What a camera recorded with a shot nobody speaks in. */
const CAMERA: Loudness = { integrated_lufs: -23.6, true_peak_dbtp: -6.4, rms_dbfs: -26.3 };
const MUSIC: Loudness = { integrated_lufs: -14.2, true_peak_dbtp: -1.1, rms_dbfs: -16.8 };

const SAYS_SPEECH = /(?:^|[^a-z])(?:talk|voice|narration|interview|speech|podcast|lecture)/i;

const clipsOf = (tl: Timeline): Clip[] => (tl.tracks ?? []).flatMap((t) => t.clips ?? []);
const fileOf = (clip: Clip): string => String(clip.media_ref ?? "").trim();
const fail = (error: string) => ({ ok: false, error });

/** Does the timeline hold a sound? Without one there is no volume to set, and no look to answer. */
export const carriesSound = (tl: Timeline): boolean =>
  clipsOf(tl).some((c) => clipKind(c) === "audio");

/** Is `file` heard on the timeline: played by an audio clip, or a placed video of someone speaking? */
const heardOn = (tl: Timeline, file: string): boolean =>
  clipsOf(tl).some(
    (c) =>
      fileOf(c) === file &&
      (clipKind(c) === "audio" || (clipKind(c) === "video" && SAYS_SPEECH.test(file))),
  );

function levelOf(file: string): Loudness {
  if (SAYS_SPEECH.test(file)) return SPEECH;
  return kindOf(file) === "video" ? CAMERA : MUSIC;
}

/** Answer inspect_media for the sounds of a timeline case. `opened` is the timeline the run began with (a clip taken off
 *  it leaves its file in the library), `timeline` reads it as it is now, and `unavailable` is what the lane says of a
 *  tool it does not have. The harness registers it, and so does the lab's Copilot-lane host. */
export function registerLoudnessLook(
  registry: ClientToolRegistry,
  opened: Timeline,
  timeline: () => Promise<Timeline>,
  unavailable: string,
): void {
  registry.register("inspect_media", async (args) => {
    const clipId = String(args.clip_id ?? "").trim();
    const now = await timeline();
    const found = clipId ? findClip(now, clipId) : null;
    if (clipId && !found) return fail(missingClipMessage("inspect_media", clipId));
    const clip = found ? found[1] : null;
    const file = clip ? fileOf(clip) : String(args.media_ref ?? "").trim();
    if (!file)
      return fail(
        clip
          ? `clip ${clipId} has no source media to inspect (e.g. a text clip).`
          : "provide media_ref (a library asset) or clip_id (a placed timeline clip).",
      );
    if (!heardOn(now, file) && !heardOn(opened, file)) return fail(unavailable);
    const video = kindOf(file) === "video";
    return {
      ok: true,
      kind: video ? "video" : "audio",
      media_ref: file,
      ...(video && clip
        ? { window_s: clipSourceSpanSeconds(clip, canvasFps(now)), timing: "project_frames" }
        : {}),
      frames_attached: 0,
      loudness: withClipGain(levelOf(file), now, clip),
      transcript: null,
      note: "(eval) sound levels only: no frames attached, no words read",
    };
  });
}
