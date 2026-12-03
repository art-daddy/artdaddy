// The picture of a still as a model is shown it (art-daddy/backlog#346): whether it has transparency, and so what it is
// laid on first (media/seenBackground.ts), decided once per file and shared by every encoder that makes something a
// model sees (tools/geminiEncode.ts, tools/mediaFrames.ts, tools/vision.ts). A leaf, like the still-picture owner: the
// encoders import it, and it imports none of them.
import type { CommandRunner } from "../tools/command";
import type { ProjectStoreAccess } from "../tools/store";
import { extOf, kindOf } from "./formats";
import {
  opaqueByHeader,
  seenBackground,
  seenProbeArgs,
  SEEN_HEAD_BYTES,
  SEEN_PROBE_BYTES,
  type SeenBackground,
} from "./seenBackground";

/** Pictures that cannot be transparent, so they are never probed: sent as they always were. */
const OPAQUE_EXTS = new Set(["jpg", "jpeg", "jfif"]);

/** Decisions made this session, by project, file and the file's identity (a file replaced in place is probed again),
 *  shared while they are being made. */
const decided = new Map<string, Promise<SeenBackground | null>>();

/** What the still at `abs` (a picture's path, as the still-picture owner gives it: never a HEIC or an SVG itself) is
 *  laid on before a model sees it: null when it has no transparency, or is no still at all, so it is sent exactly as it
 *  always was. Never throws: a picture the probe cannot read is sent as before too. The probe reads one frame at 256
 *  pixels and is shared by every caller that asks meanwhile, so no one caller's Stop ends it for the others. */
export async function seenBackgroundOf(
  store: ProjectStoreAccess,
  runner: CommandRunner,
  abs: string,
): Promise<SeenBackground | null> {
  if (kindOf(abs) !== "image" || OPAQUE_EXTS.has(extOf(abs))) return null;
  const identity = await Promise.resolve()
    .then(() => store.fileIdentity(abs))
    .catch(() => null);
  const key = `${store.projectDir}\u0000${abs}\u0000${identity ?? ""}`;
  let job = decided.get(key);
  if (!job) {
    job = probe(store, runner, abs);
    decided.set(key, job);
  }
  return job;
}

/** Test hook: forget every decision. */
export function _resetSeenBackgrounds(): void {
  decided.clear();
}

/** The probe's answer: a background, or null for a picture with no transparency or one it could not read. */
async function probe(
  store: ProjectStoreAccess,
  runner: CommandRunner,
  abs: string,
): Promise<SeenBackground | null> {
  // A picture whose own header says none of it can be clear (a PNG without alpha, a frame we rendered) is sent as it
  // is, without a run of ffmpeg.
  const head = await Promise.resolve()
    .then(() => store.readHead(abs, SEEN_HEAD_BYTES))
    .catch(() => null);
  if (head && opaqueByHeader(head)) return null;
  let out: string;
  try {
    out = await store.prepareWork(`seen/probe-${crypto.randomUUID()}.rgb`);
  } catch {
    return null;
  }
  try {
    const r = await runner.run("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      ...seenProbeArgs(abs),
      out,
    ]);
    if (r.code !== 0) return null;
    // Exactly SEEN_PROBE_BYTES by its own arguments; a file of any other size is not what the probe makes.
    const size = await store.byteSize(out);
    if (size !== null && size !== SEEN_PROBE_BYTES) return null;
    const bytes = await store.readBytes(out);
    return bytes.length === SEEN_PROBE_BYTES ? seenBackground(bytes) : null;
  } catch {
    return null;
  } finally {
    await store.remove(out).catch(() => undefined);
  }
}
