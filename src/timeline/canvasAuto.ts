// The canvas follows the first video clip (T-31, owner decisions D18).
//
// A project made with "Auto" starts at the default canvas and carries `canvas_auto: true` on its timeline,
// meaning nobody has chosen a canvas yet. The first VIDEO clip placed on its empty timeline sets the canvas to
// its own size (and, for the person, its frame rate), silently and whatever was asked about pictures before it.
// Any explicit canvas change clears the flag (setCanvasTool), so a canvas somebody chose is never taken from them.
//
// Once the canvas is chosen, a clip placed on an EMPTY timeline that does not match it is not adopted:
//   - the person is asked ("Keep Current" / "Change to Match") by whoever called, through `ask`, once per project
//     and not at all while their setting answers for them (timeline/canvasQuestion.ts has that rule);
//   - the agent gets a note in the tool result and is told to ask the person. It never changes the canvas.
// A timeline that already has clips is never asked about and never changed, and neither is a project for clips that
// would not land where the person put them (a video on an audio lane, a locked lane): those are only refused.
//
// PICTURES first (UJ-087, owner's answer of 13 Nov, Q2 = B): a batch with no video in it, placed on the empty timeline
// of an Auto project, does NOT take the canvas (a logo or a screenshot placed first must not set the shape by itself),
// but it is no longer silent: the pictures' majority shape (16:9, 9:16 or 1:1, from up to 12 of them, as they are SEEN
// upright) is compared with the canvas, and when they differ the person is asked the same question, under the same rule,
// and the agent is told the canvas is a default nobody chose. A tie, or pictures that already fit, ask and say nothing; a
// canvas somebody chose is not asked about pictures (they adapt to it, as before). Disable-only server switch:
// `canvas_ask_stills`.
//
// The agent adopts the SIZE only. It writes frame numbers it read from the canvas before it placed anything,
// and a frame rate that changed under it would make every one of them wrong, so the frame rate is reported in a
// note instead.
//
// Best effort: whatever fails here, the placement goes ahead on the canvas it has.
import { exportFlag } from "../api/exportFlags";
import { stillPicture } from "../media/stillPicture";
import type { ClientToolContext } from "../tools/context";
import { withProjectLock } from "../tools/coordinator";
import { probePath } from "../tools/media";
import { isUnsafeAgentRef, joinPath } from "../tools/store";
import { ASPECT, MAX_EDGE, MAX_FPS, MIN_EDGE, MIN_FPS } from "./canvas";
import {
  ASK_ME,
  canvasStep,
  stillCounts,
  type CanvasSetting,
  type CanvasStep,
} from "./canvasQuestion";
import { loadTimeline } from "./engine";
import { placeableKind } from "./helpers";
import type { Canvas, Timeline } from "./model";

/** What a source video looks like on screen, as the probe reports it. `fps` is null when it cannot be told. */
export interface ClipShape {
  width: number;
  height: number;
  fps: number | null;
}

/** The canvas a clip of this size would give: even edges (odd sizes break some encoders), the long edge within
 *  the canvas limit with the shape kept, and null when the clip is too small to be a canvas at all. */
export function canvasSizeFor(width: number, height: number): [number, number] | null {
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height))
    return null;
  const long = Math.max(width, height);
  const k = long > MAX_EDGE ? MAX_EDGE / long : 1;
  const even = (n: number): number => {
    const e = Math.round((n * k) / 2) * 2;
    return e > MAX_EDGE ? MAX_EDGE : e;
  };
  const [w, h] = [even(width), even(height)];
  return w < MIN_EDGE || h < MIN_EDGE ? null : [w, h];
}

/** A whole frame rate within what the canvas accepts: 29.97 is 30, 23.976 is 24, 59.94 is 60. */
export function wholeFps(fps: number): number {
  return Math.min(MAX_FPS, Math.max(MIN_FPS, Math.round(fps)));
}

export interface CanvasDifference {
  /** The canvas "Change to Match" would make. */
  width: number;
  height: number;
  fps: number;
  sizeDiffers: boolean;
  fpsDiffers: boolean;
  /** What the question is about: absent for a video clip, "pictures" for a pictures-first batch (the dialog's title follows it). */
  subject?: "pictures";
}

/** How a clip differs from the canvas, or null when it does not (or cannot be told apart). */
export function canvasDifference(cur: Canvas, clip: ClipShape): CanvasDifference | null {
  const size = canvasSizeFor(clip.width, clip.height);
  if (!size) return null;
  const fps = clip.fps !== null && Number.isFinite(clip.fps) ? wholeFps(clip.fps) : cur.fps;
  const sizeDiffers = size[0] !== cur.width || size[1] !== cur.height;
  const fpsDiffers = fps !== cur.fps;
  return sizeDiffers || fpsDiffers
    ? { width: size[0], height: size[1], fps, sizeDiffers, fpsDiffers }
    : null;
}

/** The person's question, in plain words. */
export function mismatchQuestion(cur: Canvas, d: CanvasDifference): string {
  const clip = `${d.width}x${d.height} at ${d.fps} fps`;
  const project = `${cur.width}x${cur.height} at ${cur.fps} fps`;
  return `The clip you are adding is ${clip}, and this project is ${project}.\n\nChange the project to match the clip?`;
}

function agentMismatchNote(cur: Canvas, d: CanvasDifference): string {
  return (
    `The clip is ${d.width}x${d.height} at ${d.fps} fps but the project canvas is ` +
    `${cur.width}x${cur.height} at ${cur.fps} fps. The canvas was NOT changed. If the person wants them to ` +
    `match, ask them first, then call set_project_settings and re-read get_timeline.`
  );
}

function agentAdoptedNote(cur: Canvas, d: CanvasDifference): string {
  const parts: string[] = [];
  if (d.sizeDiffers)
    parts.push(`Set the canvas to ${d.width}x${d.height} to match the first video clip.`);
  if (d.fpsDiffers)
    parts.push(
      `The clip is ${d.fps} fps and the canvas stays at ${cur.fps} fps, so frames are counted at ` +
        `${cur.fps} fps. To change that, call set_project_settings with fps and re-read get_timeline.`,
    );
  return parts.join(" ");
}

// --- Pictures first (UJ-087) ---------------------------------------------------------------------------------------------------------------

/** The shape a picture is cut for, among the three the project picker offers. */
export type PictureShape = "16:9" | "9:16" | "1:1";

/** How many pictures of a batch decide its shape: enough that one odd picture cannot, few enough that a 400-picture drop costs a dozen probes. */
export const PICTURE_SAMPLE = 12;

/** The shape of a picture of this size as it is SEEN (the probe gives it upright): width over height above 1.3 is landscape (so 4:3 and 3:2 photos are), below 0.77 is
 *  portrait, anything between is square. Null for a size that is no picture. */
export function pictureShape(width: number, height: number): PictureShape | null {
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height))
    return null;
  const ratio = width / height;
  return ratio > 1.3 ? "16:9" : ratio < 0.77 ? "9:16" : "1:1";
}

/** The shape most of the sample has, and how many have it; null for an empty sample and for a tie at the top (a half-and-half drop has no right answer). */
export function majorityShape(
  shapes: readonly PictureShape[],
): { shape: PictureShape; count: number } | null {
  const counts = new Map<PictureShape, number>();
  for (const s of shapes) counts.set(s, (counts.get(s) ?? 0) + 1);
  let best: { shape: PictureShape; count: number } | null = null;
  let tied = false;
  for (const [shape, count] of counts) {
    if (!best || count > best.count) {
      best = { shape, count };
      tied = false;
    } else if (count === best.count) tied = true;
  }
  return tied ? null : best;
}

const SHAPE_WORD: Record<PictureShape, string> = {
  "16:9": "landscape",
  "9:16": "portrait",
  "1:1": "square",
};

/** What the shape speaks for: the batch's only picture, every picture of it, or most of them. "most" is also what a drop bigger than the sample, a picture that could not be
 *  read and a picture still being made are said as, so a sentence never claims more than was looked at. */
export type PictureCoverage = "one" | "all" | "most";

/** Who the sentence is about. */
function pictureSubject(how: PictureCoverage, one: string, all: string, most: string): string {
  return how === "one" ? one : how === "all" ? all : most;
}

/** The person's question about pictures, in plain words (the owner's sheet). */
export function picturesQuestion(
  cur: Canvas,
  shape: PictureShape,
  target: readonly [number, number],
  how: PictureCoverage,
): string {
  const subject = pictureSubject(
    how,
    `The picture you are adding is ${SHAPE_WORD[shape]}`,
    `The pictures you are adding are ${SHAPE_WORD[shape]}`,
    `Most of the pictures you are adding are ${SHAPE_WORD[shape]}`,
  );
  return (
    `${subject}, and this project is ${cur.width}x${cur.height} at ${cur.fps} fps (the default).\n\n` +
    `Change the project to ${target[0]}x${target[1]} to match ${how === "one" ? "it" : "them"}?`
  );
}

/** What the agent is told when it places pictures on a canvas nobody chose: the facts, that nothing was changed, and what to do about it. The pictures are FITTED
 *  (not cropped), so what the person sees is bars; saying "cropped" would be false. The tool takes the new size inside `size` and leaves the frame rate alone with `fps` null. */
function agentPicturesNote(
  cur: Canvas,
  shape: PictureShape,
  target: readonly [number, number],
  how: PictureCoverage,
): string {
  const subject = pictureSubject(
    how,
    "The picture is",
    "The pictures are",
    "Most of the pictures are",
  );
  const fitted = how === "one" ? "a picture of that shape is" : "pictures of that shape are";
  return (
    `${subject} ${SHAPE_WORD[shape]}, but the project canvas is still the default ${cur.width}x${cur.height} at ${cur.fps} fps that nobody chose, and it was NOT changed, ` +
    `so ${fitted} fitted inside it with black bars. If the person wants the canvas to match (${target[0]}x${target[1]}), ask them first, then call set_project_settings with ` +
    `size width ${target[0]} and height ${target[1]} and fps null, and re-read get_timeline.`
  );
}

/** The agent (the in-app one, or an outside one over MCP) rather than the person at the editor. */
export function isAgentCall(ctx: ClientToolContext): boolean {
  return ctx.origin !== undefined || ctx.surface === "mcp";
}

const hasClips = (tl: Timeline): boolean => (tl.tracks ?? []).some((t) => (t.clips ?? []).length);

const probedShape = new Map<string, ClipShape | null>();

/** Test hook: forget what was probed. */
export function clearClipShapeCache(): void {
  probedShape.clear();
}

/** The picture size and frame rate of a video file, or null for anything that is not one. A shape is remembered; a failure never is (a transient one would
 *  silence the rule for the session), and a picture is never looked up in it: the file at a path can be replaced by another. */
async function probeClipShape(
  ctx: ClientToolContext,
  abs: string,
  remember = true,
): Promise<ClipShape | null> {
  const hit = remember ? probedShape.get(abs) : undefined;
  if (hit) return hit;
  let shape: ClipShape | null = null;
  try {
    const r = await probePath(ctx.runner, abs);
    const v = (r.ok ? r.video : null) as Record<string, unknown> | null;
    const [w, h] = [Number(v?.width), Number(v?.height)];
    if (v && w > 0 && h > 0) {
      // The average rate first: a phone's variable-rate file reports a nominal rate far from what it plays at.
      const rate = [v.avg_fps, v.fps].map(Number).find((f) => f >= MIN_FPS && f <= MAX_FPS + 0.5);
      shape = { width: w, height: h, fps: rate ?? null };
    }
  } catch {
    shape = null;
  }
  if (shape && remember) probedShape.set(abs, shape);
  return shape;
}

/** The first of `refs` that is a video, with its shape. A ref that cannot be read is passed over: placing it
 *  will say what is wrong with it. */
async function firstVideo(
  ctx: ClientToolContext,
  refs: readonly string[],
): Promise<ClipShape | null> {
  for (const ref of refs) {
    const raw = String(ref ?? "").trim();
    if (!raw || isUnsafeAgentRef(raw)) continue;
    try {
      // Media still being made has no file to read a picture size from, so there is nothing to probe.
      if (await ctx.store.pendingMedia(raw)) continue;
      const abs = (await ctx.store.resolveMediaRef(raw)) ?? raw;
      if (placeableKind(abs) !== "video") continue;
      const shape = await probeClipShape(ctx, abs);
      if (shape) return shape;
    } catch {
      continue;
    }
  }
  return null;
}

export interface CanvasPrep {
  /** For the agent: what happened to the canvas, or why it was left alone. */
  note?: string;
  /** For the person, whose setting changes a project without asking: what it was changed to. */
  told?: string;
}

/** The person's question: it gets the words and answers true to change the project to match, false to keep it. It rejects when nobody
 *  answered, because it could not be shown or its project closed: nothing is changed, and the project does not count as asked. */
type AskPerson = (message: string, difference: CanvasDifference) => Promise<boolean>;

/** What a placement brings along besides its clips: how to ask the person, the setting that answers in their place, and whether the
 *  clips would land where they were put. */
interface Placing {
  ask: AskPerson | undefined;
  setting: CanvasSetting;
  lands: () => Promise<boolean>;
}

/** One way to make the project fit what is placed on it, and the words for it. */
interface CanvasOffer {
  question: string;
  difference: CanvasDifference;
  args: { width: number; height: number; fps?: number };
  /** Only while nobody has chosen the canvas. */
  needsAuto: boolean;
  /** What the project is made to match. */
  match: "clip" | "picture" | "pictures";
}

/** What the person is told when their setting changed the project. */
function changedLine({ difference: d, match }: CanvasOffer): string {
  return `Project changed to ${d.width}x${d.height} at ${d.fps} fps to match the ${match}.`;
}

/** What `pictureShapes` found in a batch. */
interface PictureSample {
  /** The shapes that could be measured, from at most PICTURE_SAMPLE pictures. */
  shapes: PictureShape[];
  /** How many pictures were looked at, readable or not and including those still being made. */
  pictures: number;
  /** The whole batch was looked at: nothing was left unread behind the cap. */
  complete: boolean;
  /** A video that is still being made is in the batch: that is D18's business, not the pictures'. */
  videoPending: boolean;
}

/** The shapes of the first PICTURE_SAMPLE pictures of `refs`, as they are seen. A ref that is not a picture, cannot be read, is still being made or is a path the agent may not
 *  name is passed over (placing it will say what is wrong with it), so an unreadable picture shrinks the sample and never decides it. At most four are measured at once. */
async function pictureShapes(
  ctx: ClientToolContext,
  refs: readonly string[],
): Promise<PictureSample> {
  const files: string[] = [];
  let looked = 0;
  let unmeasured = 0;
  let videoPending = false;
  for (const ref of refs) {
    if (files.length >= PICTURE_SAMPLE) break;
    looked++;
    const raw = String(ref ?? "").trim();
    if (!raw || isUnsafeAgentRef(raw)) continue;
    try {
      const pending = await ctx.store.pendingMedia(raw);
      if (pending) {
        if (pending.kind === "video") videoPending = true;
        else if (pending.kind === "image") unmeasured++;
        continue;
      }
      const abs = (await ctx.store.resolveMediaRef(raw)) ?? raw;
      if (placeableKind(abs) === "image") files.push(abs);
    } catch {
      continue;
    }
  }
  const measured: Array<PictureShape | null> = new Array(files.length).fill(null);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < files.length; i = next++) {
      try {
        // A HEIF-family still is measured as its decoded picture: probed directly, a tiled iPhone photo reports one 512 px tile.
        const picture = await stillPicture(ctx.store, ctx.runner, files[i], ctx.signal);
        const size = "path" in picture ? await probeClipShape(ctx, picture.path, false) : null;
        measured[i] = size ? pictureShape(size.width, size.height) : null;
      } catch {
        measured[i] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
  return {
    shapes: measured.filter((s): s is PictureShape => s !== null),
    pictures: files.length + unmeasured,
    complete: looked === refs.length,
    videoPending,
  };
}

/** The pictures-first rule (see the top of the file). The person is asked; the agent is told; nothing else ever happens to the canvas here. */
async function picturesFirst(
  ctx: ClientToolContext,
  refs: readonly string[],
  agent: boolean,
  placing: Placing,
): Promise<CanvasPrep> {
  // A disable-only server switch: off is the app as it was, no question and no note.
  if (!exportFlag("canvas_ask_stills")) return {};
  // With no way to reach the person (a direct call) there is nothing to measure, and nothing either when the answer is already known.
  if (!agent && !placing.ask) return {};
  if (!agent && (await stepFor(ctx, placing.setting, true, false)) === "leave") return {};
  const sample = await pictureShapes(ctx, refs);
  // Read after the measuring, as in prepareCanvas: a canvas somebody chose meanwhile is not asked about pictures.
  const tl = await loadTimeline(ctx.store);
  if (hasClips(tl) || tl.canvas_auto !== true) return {};
  if (sample.videoPending) return {};
  const winner = majorityShape(sample.shapes);
  if (!winner) return {};
  const target = ASPECT[winner.shape];
  if (!target || (target[0] === tl.canvas.width && target[1] === tl.canvas.height)) return {}; // they already fit
  const how: PictureCoverage = !sample.complete
    ? "most"
    : sample.pictures === 1
      ? "one"
      : sample.shapes.length === sample.pictures && winner.count === sample.pictures
        ? "all"
        : "most";
  if (agent) return { note: agentPicturesNote(tl.canvas, winner.shape, target, how) };
  return askThenApply(ctx, tl, placing, {
    question: picturesQuestion(tl.canvas, winner.shape, target, how),
    difference: {
      width: target[0],
      height: target[1],
      fps: tl.canvas.fps,
      sizeDiffers: true,
      fpsDiffers: false,
      subject: "pictures",
    },
    args: { width: target[0], height: target[1] }, // a picture has no frame rate: it stays
    needsAuto: true,
    match: how === "one" ? "picture" : "pictures",
  });
}

/** What a person's placement does to the project (canvasQuestion.ts), from their setting and the project's own mark. */
async function stepFor(
  ctx: ClientToolContext,
  setting: CanvasSetting,
  auto: boolean,
  video: boolean,
): Promise<CanvasStep> {
  const { canvasAskedRound } = await projectTools();
  const asked = stillCounts(await canvasAskedRound(ctx), setting.since, Date.now());
  return canvasStep({ choice: setting.choice, asked, auto, video });
}

/** Put the person's question, or go by the setting that answers it, and change the canvas on a yes if the project is still as it was when the clips were measured.
 *  The dialog is modal for the person but not for the agent, which can place clips, or change the canvas itself, while it is open (and while the pictures are being measured
 *  before it opens); applying an answer to a project that moved on would reshape clips the person never saw the question about. So the timeline is read again before the
 *  question and again after the answer: any clip now on it, a different canvas, or (`needsAuto`) a project that is no longer Auto, and nothing is asked or changed. The same two
 *  times it is asked whether the clips would still land, because the agent can lock their lane meanwhile. The write is a separate step after the second read: a change that
 *  lands in the instant between them is not caught. */
async function askThenApply(
  ctx: ClientToolContext,
  tl: Timeline,
  { ask, setting, lands }: Placing,
  offer: CanvasOffer,
): Promise<CanvasPrep> {
  const unchanged = async (): Promise<boolean> => {
    const now = await loadTimeline(ctx.store);
    return (
      !hasClips(now) &&
      (!offer.needsAuto || now.canvas_auto === true) &&
      now.canvas.width === tl.canvas.width &&
      now.canvas.height === tl.canvas.height &&
      now.canvas.fps === tl.canvas.fps
    );
  };
  // One question at a time in a project: a clip that arrives while the box is up waits here for the answer, and then finds the project asked.
  return withProjectLock(joinPath(ctx.store.projectDir, "canvas-question"), async () => {
    const step = await stepFor(ctx, setting, tl.canvas_auto === true, !offer.difference.subject);
    if (!ask || step === "leave" || !(await lands()) || !(await unchanged())) return {};
    if (step === "change")
      return (await applyCanvas(ctx, offer.args)) ? { told: changedLine(offer) } : {};
    const change = await ask(offer.question, offer.difference);
    // A yes that cannot be carried out is not kept: the next clip asks again. One given after the project moved on is: it was asked.
    if (change && !(await lands())) return {};
    if (change && (await unchanged()) && !(await applyCanvas(ctx, offer.args))) return {};
    const { saveCanvasAsked } = await projectTools();
    await saveCanvasAsked(ctx, setting.since);
    return {};
  });
}

/** Settle the canvas before clips are placed. Never throws. See the top of the file for the rules.
 *
 *  `ask` is the person's question and `setting` what this computer answers in its place. Without `ask` nobody is reached, and a canvas
 *  that does not fit is left as it is. `lands` says whether the clips would land where the person put them: a placement that is going to be
 *  refused settles nothing. */
export async function prepareCanvas(
  ctx: ClientToolContext,
  refs: readonly string[],
  ask?: AskPerson,
  setting: CanvasSetting = ASK_ME,
  lands: () => Promise<boolean> = async () => true,
): Promise<CanvasPrep> {
  try {
    const agent = isAgentCall(ctx);
    const placing = { ask, setting, lands };
    if (hasClips(await loadTimeline(ctx.store))) return {}; // so there is nothing to measure
    const shape = await firstVideo(ctx, refs);
    if (!(await lands())) return {};
    // The measuring can take long, and the project moves on under it: a size is picked, a clip is placed. So it is read again, and
    // everything below is decided on that reading, as if the clips had been dropped now.
    const tl = await loadTimeline(ctx.store);
    if (hasClips(tl)) return {};
    const auto = tl.canvas_auto === true;
    // No video in the batch: on an Auto project the pictures' shape is asked about (the person) or reported (the agent), and the
    // canvas is never taken from them (UJ-087); anywhere else nothing happens, as before.
    if (!shape) return auto ? await picturesFirst(ctx, refs, agent, placing) : {};
    const d = canvasDifference(tl.canvas, shape);
    if (!d) {
      // Nothing to change, but the canvas now matches the first clip: the choice has been made.
      if (auto) await applyCanvas(ctx, { width: tl.canvas.width, height: tl.canvas.height });
      return {};
    }
    // The agent goes by the project alone: the person's setting, and what they were asked, are not its business.
    if (agent) {
      if (!auto) return { note: agentMismatchNote(tl.canvas, d) };
      await applyCanvas(ctx, { width: d.width, height: d.height });
      return { note: agentAdoptedNote(tl.canvas, d) };
    }
    const args = { width: d.width, height: d.height, fps: d.fps };
    if ((await stepFor(ctx, setting, auto, true)) === "follow") {
      await applyCanvas(ctx, args);
      return {};
    }
    return await askThenApply(ctx, tl, placing, {
      question: mismatchQuestion(tl.canvas, d),
      difference: d,
      args,
      needsAuto: false,
      match: "clip",
    });
  } catch {
    return {};
  }
}

/** The project tools: the one canvas tool, and the mark that the question was answered. Loaded on use: they reach the tools that
 *  place clips, so a static import would be a cycle. */
const projectTools = () => import("../tools/project");

/** The one canvas tool, which also syncs the project's saved default. True when the canvas was changed. */
async function applyCanvas(
  ctx: ClientToolContext,
  args: { width: number; height: number; fps?: number },
): Promise<boolean> {
  const { setProjectSettingsTool } = await projectTools();
  return (await setProjectSettingsTool(args, ctx)).ok === true;
}
