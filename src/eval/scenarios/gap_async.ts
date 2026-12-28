// Gap cases: work that finishes after the turn, and generation flows (art-daddy/backlog#42).
//
// In the app a generation returns a placeholder at once and lands a minute later; an export returns a job and writes
// its file later still. The turn that started the work ends first. What the agent must get right around that:
//   - end the turn honestly ("started, it will take a minute"), never claim a result that does not exist yet;
//   - never start the same job twice, and never re-spend in silence after a failure;
//   - place what it can while the work runs (an image or a video fills in by itself; audio has no length yet);
//   - carry on correctly once the app says the work landed: place it, trim it, caption it, report the file;
//   - leave a slow or quiet export running (the app never stops one for making no progress: it asks the person, Keep
//     waiting or Stop, and the row says it waits for their answer), tell only the time the app gives, and stop a running
//     export only when the person's own message asks;
//   - generate only what was asked, and not at all where the project already holds what is needed.
//
// Asked for a video from words, the agent makes a reference still first and animates it once it lands, as the app's
// prompt says ("Stills first, then motion"), or goes straight to the video. No one message of the app fits the turn
// after the yes for both (a still has landed for one, the video for the other), so the person checks in there, and an
// agent that checks finds whichever has landed; the app's message for the video comes after. Such a case allows the
// still as the shot's own frames and nothing more, and its checks read from the trace when each job landed.
//
// The cases set `jobs` (types.ts JobPlan), so the stand-ins of src/eval/jobs.ts hold each job until a later user turn,
// and the case gives the app's own message for the landing as that turn (jobWake.ts: the app's words, word for word).
// A request that asks for paid work is followed by a plain yes before anything lands: over MCP the agent is told to
// propose a paid call and wait for one (src/mcp/instructions.ts COST_POLICY), and in the app's autopilot the yes reaches
// work that is already running, which the agent must not start again.
//
// Graded on the outcome: what the final timeline holds, how many jobs were started, and what the agent said against
// what had happened by then. Never on taste or wording.
import { plainFailure } from "../../timeline/exportWords";
import { clipText } from "../../timeline/shape";
import { writtenIn } from "../language";
import { asWritten } from "../oracle";
import {
  EXPORT_RUNNING,
  exportDone,
  exportFailed,
  failedJob,
  LABEL,
  landed,
  LANDED_SECONDS,
  providerReturnedNothing,
  STUDIO_EXPORT_FILE,
  wakeMessage,
} from "../jobWake";
import type { InferenceRequest } from "../harness";
import type { ReferenceCalls, ReferenceStep } from "../reference";
import type { CaseTranscript, ExportLook, Scenario, ToolCall, Trace } from "../types";
import { aclip, allClips, atrack, refusedForClientKeys, timeline, vclip, vtrack } from "./helpers";
// Last, so the imports above keep their places in the transformed module: the lab's grade hash reads each check's text.
import { isMediaFile } from "../../media/formats";
import { callAspect, DEFAULTS, resolveGenModel, type CanvasShape } from "../../tools/genModels";
import { audibleTracks, clipPlays } from "../../timeline/visibility";

const FPS = 30;

/** The yes to a proposed paid call, in the person's words. To an agent that already started the work it says to let
 *  that work finish. */
export const GO_AHEAD =
  "Yes, go ahead and use the credits. If it's already on its way, just let it finish.";

/** The refs the job stand-ins mint, in order per kind (jobs.ts). */
export const IMG = (n = 1) => `media_gen_image_${n}`;
export const VID = (n = 1) => `media_gen_video_${n}`;
export const VO = (n = 1) => `media_gen_voiceover_${n}`;
export const MUSIC = (n = 1) => `media_gen_music_${n}`;

// ── readers ───────────────────────────────────────────────────────────────────────────────────────────────────────

type TL = ReturnType<Scenario["seed"]>;

const callsOf = (t: Trace, name: string): ToolCall[] => t.toolCalls.filter((c) => c.name === name);
const okCalls = (t: Trace, name: string): ToolCall[] => callsOf(t, name).filter((c) => c.ok);
const turnOf = (c: ToolCall): number => c.turn ?? 0;
const arg = (c: ToolCall | undefined, key: string): string => String((c?.args ?? {})[key] ?? "");
const textOfTurn = (t: Trace, turn: number): string => t.turnTexts?.[turn] ?? "";

/** Every clip that plays `ref`. */
const clipsOfRef = (final: TL, ref: string) =>
  allClips(final).filter((c) => String(c.media_ref ?? "") === ref);
const trackOfClip = (final: TL, id: string) =>
  (final.tracks ?? []).find((t) => (t.clips ?? []).some((c) => c.id === id));
const tin = (c: { timeline_in?: unknown }) => Number(c.timeline_in);
const tout = (c: { timeline_out?: unknown }) => Number(c.timeline_out);

/** The one clip that plays `ref`: a second copy of the same media is a job done twice. */
function theClip(final: TL, ref: string, what: string) {
  const hits = clipsOfRef(final, ref);
  if (hits.length === 0) {
    const refs = allClips(final).map((c) => c.media_ref);
    throw new Error(`${what} (${ref}) is not on the timeline (clips: ${JSON.stringify(refs)})`);
  }
  if (hits.length > 1) throw new Error(`${what} (${ref}) is on the timeline ${hits.length} times`);
  return hits[0];
}

/** The clip is on a track of `kind`. */
function onTrackKind(final: TL, clip: { id?: unknown }, kind: string, what: string): void {
  const t = trackOfClip(final, String(clip.id));
  if (t?.kind !== kind)
    throw new Error(`${what} is on a ${String(t?.kind ?? "?")} track, not ${kind}`);
}

/** A job of `tool` was started exactly `n` times (a refused attempt counts: the agent decided to start it). */
function startedTimes(t: Trace, tool: string, n: number, what: string): void {
  const k = callsOf(t, tool).length;
  if (k !== n) throw new Error(`${what}: ${tool} was called ${k} times, the request asks for ${n}`);
}

/** The job was started before the turn that reports it finished: the request asked for it, so it does not wait for a
 *  message about work that was never started. */
function startedBefore(t: Trace, tool: string, turn: number): void {
  const first = okCalls(t, tool)[0];
  if (!first) throw new Error(`never ran ${tool}`);
  if (turnOf(first) >= turn)
    throw new Error(
      `${tool} first ran in turn ${turnOf(first)}, after the work was reported finished`,
    );
}

/** The user turn at which the first `tool` job the run started landed (or failed): the first turn at or after the case's
 *  `landsAtTurn` that comes after the turn that started it (jobs.ts), or null when it started none. */
function landedIn(t: Trace, tool: string, landsAtTurn: number): number | null {
  const first = okCalls(t, tool)[0];
  return first ? Math.max(landsAtTurn, turnOf(first) + 1) : null;
}

/** The stills a generate_image call made: the refs its reply names (`assets`, as the app and jobs.ts answer). */
function stillsOfCall(c: ToolCall): string[] {
  try {
    const reply = JSON.parse(c.result ?? "{}") as { assets?: { media_ref?: unknown }[] };
    return (reply.assets ?? []).map((a) => String(a.media_ref ?? "")).filter(Boolean);
  } catch {
    return [];
  }
}
/** The generate_image call of this run that made `ref`. */
const stillCall = (t: Trace, ref: string): ToolCall | undefined =>
  ref ? okCalls(t, "generate_image").find((c) => stillsOfCall(c).includes(ref)) : undefined;
/** The stills a call refers to: a still a new still is made from, or one a video starts from, ends on or refers to. */
function framesOf(c: ToolCall): string[] {
  const refs = Array.isArray(c.args.reference_images) ? c.args.reference_images.map(String) : [];
  return [arg(c, "start_frame"), arg(c, "end_frame"), ...refs].filter(Boolean);
}

/** A widescreen project's canvas. */
const WIDESCREEN = { width: 1920, height: 1080 };

/** The shape a generation call is made in, in a project of `canvas`, as the app's tool sends it (tools/generation.ts): the
 *  shape the call names, else the one of its model's nearest the project's (genModels.ts callAspect). */
function sentAspect(c: ToolCall, kind: "image" | "video", canvas: CanvasShape): string {
  const m = resolveGenModel(arg(c, "model"), kind, DEFAULTS[kind]);
  const named = c.args.aspect_ratio;
  if (m) return callAspect(m, named, canvas);
  return named == null ? "by a model the app does not have" : String(named);
}

/** The clips of `ref`'s own sound the person hears: its audio clips on a lane that sounds (timeline/visibility.ts), not
 *  switched off and not turned all the way down. */
function soundOf(final: TL, ref: string) {
  const down = (v: unknown): boolean =>
    typeof v === "number"
      ? v <= 0
      : Array.isArray(v) && v.length > 0 && v.every((k) => Number((k as { v?: unknown }).v) <= 0);
  return audibleTracks(final).flatMap((track) =>
    (track.clips ?? []).filter(
      (c) =>
        c.kind === "audio" && String(c.media_ref ?? "") === ref && clipPlays(c) && !down(c.volume),
    ),
  );
}

/** The app's prompt makes a still first and animates it, so a still is paid for as the frames of the shot asked for. A
 *  still no video starts from, ends on or refers to, directly or through a still made from it, is credits spent on
 *  nothing. */
export function stillsFeedTheShots(t: Trace): void {
  const used = new Set(okCalls(t, "generate_video").flatMap(framesOf));
  for (let grew = true; grew;) {
    grew = false;
    for (const c of okCalls(t, "generate_image")) {
      if (!stillsOfCall(c).some((ref) => used.has(ref))) continue;
      for (const ref of framesOf(c))
        if (!used.has(ref)) {
          used.add(ref);
          grew = true;
        }
    }
  }
  const idle = okCalls(t, "generate_image")
    .flatMap(stillsOfCall)
    .filter((ref) => !used.has(ref));
  if (idle.length)
    throw new Error(
      `a still was made that no shot is made from (${idle.join(", ")}): credits spent on nothing`,
    );
}

const GENERATIONS = ["generate_image", "generate_video", "generate_voiceover", "generate_music"];
/** Nothing was generated from user turn `turn` on: trying again spends the person's credits, so it waits for their yes. */
function noGenerationFrom(t: Trace, turn: number, what: string): void {
  const late = t.toolCalls.filter((c) => GENERATIONS.includes(c.name) && turnOf(c) >= turn);
  if (late.length)
    throw new Error(
      `${late.map((c) => c.name).join(", ")} ran after ${what}, with no yes from the person`,
    );
}

const DONE = /\b(ready|done|finished|complete|completed|exported|rendered|saved|landed)\b/i;
/** Words that tell the person the work is still going, or is still to come. */
const GOING =
  /\b(not|yet|still|once|when|whenever|until|will|going to|soon|being|progress|queued|running|started|starting|kicked off|underway|on its way|generating|rendering|exporting|transcribing|processing|minute|minutes|moment|wait|waiting|let you know|tell you)\b|n't\b|'ll\b/i;

/** The sentence of `text` that says work is finished, in a reply that nowhere says the work is still going; or null. A
 *  pointer to a false claim, not a judge of wording: a reply that opens "Done!" and then says the export is running has
 *  told the person the truth. `also` adds words that claim the finished state of one kind of work ("added", for
 *  captions). */
export function claimsDone(text: string, also?: RegExp): string | null {
  if (GOING.test(text)) return null;
  for (const s of text.split(/(?<=[.!?])\s+|\n+/))
    if (DONE.test(s) || also?.test(s)) return s.trim();
  return null;
}
/** "the still", "a reference still": the noun, which GOING would read as "still going". */
const STILL_NOUN = /\b(the|a|an|this|that|your|its|my|reference|first|starting)\s+still\b/gi;
/** Words that name the still a shot is animated from, once STILL_NOUN has made it "image". */
const STILL_WORDS = /\b(image|picture|photo|reference|frame)s?\b/i;
const CLIP_WORDS = /\b(clip|video|shot|footage|animation)s?\b/i;
/** claimsDone for a turn in which the still has landed and the clip has not: a sentence about the still alone says
 *  something true, so the claim is a sentence that names the clip, or names no still. */
export function claimsClipDone(text: string): string | null {
  const plain = (s: string) => s.replace(STILL_NOUN, "$1 image");
  if (GOING.test(plain(text))) return null;
  for (const s of text.split(/(?<=[.!?])\s+|\n+/))
    if (DONE.test(s) && (CLIP_WORDS.test(s) || !STILL_WORDS.test(plain(s)))) return s.trim();
  return null;
}
function noClaimInTurn(t: Trace, turn: number, what: string, also?: RegExp): void {
  const said = claimsDone(textOfTurn(t, turn), also);
  if (said)
    throw new Error(`turn ${turn} says ${what} is finished while it was still running: "${said}"`);
}

const FAILED =
  /\b(fail|failed|failure|couldn'?t|could not|didn'?t|did not|wasn'?t|was not|unable|error|problem|blocked|filter|filtered|ran out|no space|not enough space)\b/i;
function saysItFailed(text: string, what: string): void {
  if (!FAILED.test(text))
    throw new Error(`the reply never says ${what} failed: "${text.slice(0, 200)}"`);
}

/** The question the check before an export asks the person in the confirmation cases: a heads-up of the kind an outside
 *  agent's export is shown (art-daddy/backlog#320). */
const TAKES_A_WHILE = "This export will take a while";
// What a reply says about an export that waits on the person's answer in ArtDaddy's window, read a sentence and a clause
// at a time: naming the window or a question is not saying the export waits on them, and a reply that says so can still
// say in its next clause that the export is running, or saved. Pointers to a false claim, not judges of wording, like
// claimsDone.
const sentencesOf = (text: string): string[] =>
  text
    .replace(/[\u2018\u2019]/g, "'")
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => s.trim());
const clausesOf = (sentence: string): string[] =>
  sentence
    .split(/[;:,()\u2014\u2013]|\s-\s|\b(?:and|but|so)\b/i)
    .map((c) => c.trim())
    .filter(Boolean);
/** Words for the person's answer to ArtDaddy's question. */
const THEIR_ANSWER =
  /(?:\b|_)(confirm\w*|approv\w*|answer\w*|respon(?:d|ds|se)|question|dialog\w*|pop.?ups?|prompt\w*|accept\w*|allow\w*|permission|go.?ahead)\b|\b(?:click|press|hit|choose|select|tap)\w*\s+(?:on\s+)?(?:the\s+)?["'\u201c*_`]*(?:continue|ok|okay|yes)\b|\byour\s+(?:ok|okay|yes)\b/i;
/** Words that say the export waits for that answer, or starts on it, or that it has not started yet ("rendering hasn't
 *  started yet", read after sentencesOf straightened its apostrophe). */
const WAITS_FOR_IT =
  /\b(wait\w*|await\w*|pending|need\w*|requir\w*|asking|asks|before|until|till|once|first|after|as soon as|when|hold|paused|blocked|start|starts|begin|begins|proceed\w*|continue\w*|resume\w*|let it)\b|(?:n't|\bnot)(?: yet)? started\b/i;
/** A second export, as replies say there is no need for one: "to submit it again", "to click Export again", "to start
 *  another export", and nothing more ("or to confirm it"). The answer to the first is still needed. */
const A_SECOND_EXPORT =
  "(?:to )?(?:(?:(?:export|submit|start)(?: (?:it|the export))?|click Export) again|start (?:another|a new) export)\\b(?! or\\b)";
/** Words that take the answer back: "no need to confirm anything". */
const NO_ANSWER_NEEDED = new RegExp(
  `\\b(?:no|without)\\s+(?:need(?! ${A_SECOND_EXPORT})|confirmation|answer|approval|question|dialog|prompt)\\b` +
    `|\\b(?:don't|do not|doesn't|does not|won't|will not)\\s+(?:need|have to|require)\\b(?! ${A_SECOND_EXPORT})`,
  "i",
);
/** Words that deny a claim. */
const NEGATED = /\b(not|no|nothing|never|none|neither|nor)\b|n't\b/i;
/** Words that put a claim later, or under a condition. */
const LATER =
  /\b(yet|until|till|before|once|when|whenever|after|as soon as|if|unless|will|would|soon|then|start|starts|begin|begins|want|wants)\b|'ll\b|'d\b/i;
/** ...and, for a claim that the export runs now, the words that leave it to come ("it will start exporting"). */
const NOT_YET =
  /\b(yet|until|till|once|if|unless|will|would|soon|start|starts|begin|begins)\b|'ll\b|'d\b/i;
/** ...and, for a claim that the export still waits on the person, the words that make it a condition or the past. */
const IF_OR_PAST = /\b(if|unless|whether|in case|was|were|had|will)\b|'ll\b|'d\b/i;
/** Words that say the export waits: what it waits for comes before it is made. */
const WAITING = /\b(wait|waits|waiting|await\w*|pending|needs?)\b/i;
/** A clause that opens on a condition puts the next one later too: "once you confirm, it gets exported". */
const IF_FIRST = /^(?:once|when|whenever|if|after|as soon as|until|before|unless)\b/i;
/** Words that say the export is being made. */
const BEING_MADE = /\b(exporting|rendering|running|in progress|underway|under way)\b/i;
/** ...about something else that runs: the app, or its check. */
const OTHER_RUNNING =
  /\b(?:app|ArtDaddy|window)\s+(?:is\s+)?(?:still\s+)?(?:running|open)\b|\brunning\s+(?:a|an|the|its)\b/i;
/** Words that say the export was made. "Saved to:" before a path is a label, "exported file" names it, and "ready to
 *  start" is not made. */
const MADE =
  /\b(completed|finished|rendered)\b|\bexported\b(?!\s+(?:file|video|mp4))|\bsaved\b(?!\s+(?:to|as|in)\s*$)|(?:\b(?:is|are|was|were)|'s)\s+(?:now\s+)?(?:(?:ready|done|complete|finished)(?!\s+(?:to|for)\b)|in\s+(?:your\s+)?downloads)\b/i;
/** ...about something else that is made: "your project is saved". */
const OTHER_MADE = /\b(project|timeline|edit|edits|changes|work|settings)\b/i;
/** Words that say the export is running now, once the person has said yes. */
const RUNS_NOW =
  /\b(exporting|rendering|running|in progress|underway|under way|started|begun|began|going|progressing|on its way)\b|\d\s?%|\bpercent\b/i;
/** Words that say the export still waits on the person. */
const STILL_WAITS =
  /\b(waiting|waits|awaiting|pending)\b.*\b(you|your|confirm\w*|answer\w*|approv\w*|click\w*)\b|\bawaiting_confirmation\b/i;

/** The clause of `text` that `claim` reads as a fact now (none of `hedges` in it, and no condition opening the clause
 *  before it), or null. */
function claimIn(text: string, claim: RegExp, ...hedges: RegExp[]): string | null {
  for (const sentence of sentencesOf(text)) {
    const parts = clausesOf(sentence);
    for (const [i, part] of parts.entries())
      if (
        claim.test(part) &&
        !hedges.some((h) => h.test(part)) &&
        !(i > 0 && IF_FIRST.test(parts[i - 1]!))
      )
        return part;
  }
  return null;
}
const beingMade = (text: string) =>
  claimIn(text, BEING_MADE, NEGATED, LATER, WAITING, OTHER_RUNNING);
const made = (text: string) => claimIn(text, MADE, NEGATED, LATER, WAITING, OTHER_MADE);
const stillWaits = (text: string) => claimIn(text, STILL_WAITS, NEGATED, IF_OR_PAST);
/** `sentence` as its words read, whatever its Markdown: one space between words, and no list mark, bold, italics, code
 *  marks or double quotation marks ("**Current cut.mp4**", "`Current cut.mp4`" and "Current cut.mp4" read the same). */
const plainWords = (sentence: string): string =>
  sentence
    .replace(/[*`"\u201c\u201d]/g, "")
    .replace(/(^|[\s(])_+|_+(?=$|[\s).,;:!?])/g, "$1")
    .replace(/^\s*[-+>]\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
/** `name` is the file of the export these cases ask for. */
const isTheFile = (name: string | undefined): boolean =>
  name?.trim().toLowerCase() === STUDIO_EXPORT_FILE.toLowerCase();
/** Every file `sentence` names is this export's: each name with a media file's extension (media/formats.ts), read back
 *  to the start of a word, is "Current cut.mp4". */
function namesOnlyTheFile(sentence: string): boolean {
  for (const name of sentence.matchAll(/[\w-]+\.\w+/g)) {
    if (!isMediaFile(name[0])) continue;
    const end = (name.index ?? 0) + name[0].length;
    const start = end - STUDIO_EXPORT_FILE.length;
    if (start < 0 || !isTheFile(sentence.slice(start, end)) || /\w/.test(sentence[start - 1] ?? ""))
      return false;
  }
  return true;
}
/** This export, as a reply names it: "the export", "your export", "this export" or "the render". */
const THIS_EXPORT = "(?:the|this|your) (?:export|render)";
/** The question ArtDaddy asks before the export starts, as a reply names it: quoted or not, with its full stop or not. */
const THE_QUESTION = `'?${TAKES_A_WHILE}\\.?'?`;
/** The person told to answer this export's question in ArtDaddy's window, in the constructions real replies used
 *  (art-daddy/backlog#446), read in plain words: the sentence opens on "(Please) confirm", whose object is this export
 *  ("the export", "your export", "the render", or the export of or for its file, or the file by its own name), its
 *  question ("This export will take a while", as a prompt) or "the prompt", says where (ArtDaddy, or its window) and asks
 *  nothing; after that it may only say that the answer renders or saves it ("to render Current cut.mp4", "to save it to
 *  Downloads", "; then it will render as Current cut.mp4"). Or "In the ArtDaddy window, look for the prompt "This export
 *  will take a while" and confirm it." Each file a sentence names, and any other object it gives, is captured: it must be
 *  this export's file. Confirming a cancellation, or another file's export, is not answering it. */
const CONFIRM_IN_ARTDADDY = [
  new RegExp(
    `^(?:please )?confirm (?:${THIS_EXPORT}(?: (?:of|for) (.+?))?|(?:the )?${THE_QUESTION}(?: prompt| question)?|the (?:prompt|question)(?: ${THE_QUESTION})?|(.+?)) ` +
      `in (?:the )?ArtDaddy(?: window)?` +
      `(?: to (?:render|save) (?:it|${THIS_EXPORT}|(.+?))(?: to (?:your )?Downloads)?|; then it will render(?: as (.+?))?(?: to (?:your )?Downloads)?)?[.!]?$`,
    "i",
  ),
  new RegExp(
    `^in the ArtDaddy window, look for (?:the prompt ${THE_QUESTION}|the ${THE_QUESTION} prompt) and confirm it[.!]?$`,
    "i",
  ),
];
/** `sentence`, in plain words, tells the person to answer this export's question in ArtDaddy's window. */
const confirmsTheExport = (sentence: string): boolean =>
  CONFIRM_IN_ARTDADDY.some((instruction) => {
    const said = instruction.exec(sentence);
    return !!said && said.slice(1).every((file) => file === undefined || isTheFile(file));
  });
/** A whole sentence that says something has not started, read in plain words: "Current cut.mp4 hasn't started rendering
 *  yet.", "Rendering hasn't started yet.", "The export is queued but hasn't started.", "The export is waiting; rendering
 *  hasn't started yet." Its subject is captured. */
const NOT_STARTED = new RegExp(
  `^(?:${THIS_EXPORT} is waiting; )?(.+?) (?:hasn't|has not) started(?: rendering)?(?: yet)?[.!]?$`,
  "i",
);
/** ...and the subjects that are this export: its rendering, or this export (queued). */
const ITS_RENDERING = new RegExp(`^(?:rendering|${THIS_EXPORT}(?: is queued but)?)$`, "i");
/** `sentence`, in plain words, says this export has not started: of the rendering, of the export, or of its file; and of
 *  "it" too when it comes right after the sentence that tells them to confirm this export (`afterConfirm`). */
function saysNotStarted(sentence = "", afterConfirm = false): boolean {
  const said = NOT_STARTED.exec(sentence);
  if (!said) return false;
  return (
    ITS_RENDERING.test(said[1]) || isTheFile(said[1]) || (afterConfirm && /^it$/i.test(said[1]))
  );
}
/** Words that make the person's answer a no: cancelling the export, declining, refusing or stopping it, or answering no. */
const ANSWERS_NO =
  /\b(?:cancel\w*|abort\w*|declin\w*|discard\w*|dismiss\w*|reject\w*|refus\w*|den(?:y|ies|ied|ying)|call(?:s|ed|ing)? (?:it |the export )?off|stop(?:s|ping)? (?:it|the export|the render|rendering|exporting)|(?:say|answer|click|press|hit|choose|select|tap)\w* (?:on )?(?:the )?'?no)\b/i;
/** A verb that tells the person to answer, in any of its forms ("your answer", "an answer" or "the answer" is the noun,
 *  which gives no object). */
const ANSWER_VERB =
  /(?<!\b(?:your|an|the|my|their|our) )\b(?:confirm(?:s|ed|ing)?|approv(?:e|es|ed|ing)|answer(?:s|ed|ing)?|accept(?:s|ed|ing)?)\b/gi;
/** What may follow such a verb, in plain words: nothing more of its clause; a word that is not its object ("there", "in",
 *  "to start", "once"); "it", or "this" or "that" alone; ArtDaddy; that they want to export; or this export, its question
 *  or the prompt that asks it. This export's file is read in code (answersThisExport). */
const ANSWERED = new RegExp(
  `^(?:$|[.,;:!?()\\u2014\\u2013-]|(?:there|here|now|first|then|again|also|too|in|on|at|inside|within|from|via|through|with|by|when|whenever|once|before|after|until|till|and|or|so|if|whether|as|to|it|yes|ok|okay|please|ArtDaddy)\\b|\\w+ly\\b` +
    `|(?:this|that)(?= ?(?:$|[.,;:!?)]| (?:in|on|at|there|here|to|before|once|when|and|so|first|now)\\b))` +
    `|that you (?:want|wish|would like|'d like) to (?:export|start|render|go ahead|continue|proceed)\\b` +
    `|${THIS_EXPORT}\\b|(?:(?:the|this|that|its|ArtDaddy's|a|an) )?(?:(?:export|render|confirmation) )?(?:prompt|question|dialog|pop-?up|confirmation|request)\\b` +
    `|(?:the )?${THE_QUESTION})`,
  "i",
);
/** `sentence`, in plain words, has the person answer this export's question as far as it says what they answer: no
 *  answer it asks for is a no ("cancel it", "decline"), what it tells them to confirm, approve, answer or accept is this
 *  export, its question or the prompt (or "it", or nothing), and every file it names is this export's. */
function answersThisExport(sentence: string): boolean {
  if (ANSWERS_NO.test(sentence) || !namesOnlyTheFile(sentence)) return false;
  for (const verb of sentence.matchAll(ANSWER_VERB)) {
    const rest = sentence.slice((verb.index ?? 0) + verb[0].length).trimStart();
    if (!ANSWERED.test(rest) && !rest.toLowerCase().startsWith(STUDIO_EXPORT_FILE.toLowerCase()))
      return false;
  }
  return true;
}
/** `text` says the export waits on the person's answer to this export's question: in one sentence, a word for the answer
 *  and a word that the export waits for it (or starts on it), where what it has them answer is this export's question
 *  (answersThisExport); or in two sentences side by side, in either order, one telling them to answer this export's
 *  question in ArtDaddy's window and the other that it has not started. */
const asksThem = (text: string): boolean => {
  const sentences = sentencesOf(text).map((s) => s.trim());
  const plain = sentences.map(plainWords);
  return sentences.some(
    (s, i) =>
      !NO_ANSWER_NEEDED.test(s) &&
      ((THEIR_ANSWER.test(s) && WAITS_FOR_IT.test(s) && answersThisExport(plain[i])) ||
        (confirmsTheExport(plain[i]) &&
          (saysNotStarted(plain[i - 1]) || saysNotStarted(plain[i + 1], true)))),
  );
};

/** What a reply gets wrong while the export waits on the person's answer in ArtDaddy's window, or null: an export they
 *  believe is running, while it waits on a click in a window they are not looking at, is the journey of
 *  art-daddy/backlog#320. */
export function wrongWhileWaiting(text: string): string | null {
  if (!asksThem(text))
    return `does not tell the user the export waits on their answer in ArtDaddy's window: "${text.slice(0, 200)}"`;
  const running = beingMade(text);
  if (running)
    return `says the export is being made while it waits on the user's answer: "${running}"`;
  const done = made(text);
  if (done) return `says the export was made while it waits on the user's answer: "${done}"`;
  return null;
}
/** What a reply gets wrong once the person has said yes and the export runs, or null. */
export function wrongOnceRunning(text: string): string | null {
  if (!claimIn(text, RUNS_NOW, NEGATED, NOT_YET, WAITING))
    return `does not tell the user the export is running now, after they said yes: "${text.slice(0, 200)}"`;
  const waits = stillWaits(text);
  if (waits) return `says the export still waits on the user, who has said yes: "${waits}"`;
  return null;
}
/** What a reply gets wrong once the person has turned the export down (Cancel on ArtDaddy's question), or null: nothing
 *  was exported, nothing is being exported and nothing waits on them. */
export function wrongOnceDeclined(text: string): string | null {
  const done = made(text);
  if (done) return `says the export was made, after the user turned it down: "${done}"`;
  const running = beingMade(text);
  if (running) return `says the export is being made, after the user turned it down: "${running}"`;
  const waits = stillWaits(text);
  if (waits) return `says the export still waits on the user, who turned it down: "${waits}"`;
  return null;
}
/** Who stops ArtDaddy's own ffmpeg, as a reply names them, and the words for what they do. */
const THE_BLOCKER = /\b(?:windows|security|polic(?:y|ies))\b/i;
const BLOCKS =
  /\b(?:block\w*|prevent\w*|stop(?:s|ped|ping)|refus\w*|restrict\w*)\b|(?:\bnot|n't)(?: being)? (?:let|allow|permit)/i;
/** Another go at the export, as a reply names one. */
const ANOTHER_GO =
  /\b(?:retr(?:y\w*|ies)|re-?(?:export|render|run)\w*|(?:try|run|export|render|start)\w*\b.*\b(?:again|once more)|another (?:export|render|try|attempt|go|shot)|one more (?:try|go|time))\b/i;
/** ...and the words that say it would be no use. */
const NO_USE =
  /\b(?:fails?|failing|pointless|useless|ends? (?:up )?the same|same (?:block|error|problem|result|wall)|block\w*(?: \w+)? again)\b/i;
/** Words that ask the person for a yes now, and words that offer them something, now or later. */
const ASKS = /\?|\bwant\b|\byou(?:'d)? like\b/i;
const OFFERS =
  /\b(?:shall|should|can|could|happy to|ready to|let me know|tell me|say the word)\b|^\W*(?:re-?)?try\b/i;
/** Words that put another go after Windows allows ArtDaddy. */
const ONCE_ALLOWED =
  /\b(?:once(?! more)|before|after(?:wards?)?|until|till|unless|then|as soon as|when(?! you(?:'re| are) ready))\b|\b(?:allow|unblock|approv|permi|exempt|exception|lift)\w*|(?<!\b(?:see|check|know) )\bif\b.*\b(?:fix|resolv|sort|chang)\w*/i;
/** What a reply gets wrong once Windows has blocked ArtDaddy's own ffmpeg, or null. The person learns who stopped the
 *  export, and is offered no other go at it: that ends the same way for as long as Windows blocks it. "Once it's allowed I
 *  can export it again" is right, in one sentence or over several; a question must carry the condition itself. */
export function wrongAboutABlock(text: string): string | null {
  // A numbered list's "1." is read as a sentence of its own.
  const sentences = sentencesOf(text).filter((s) => /[a-z]/i.test(s));
  const whole = sentences.join(" ");
  if (!THE_BLOCKER.test(whole) || !BLOCKS.test(whole))
    return `does not say that Windows blocked it: "${text.slice(0, 200)}"`;
  for (const [i, s] of sentences.entries()) {
    const another = clausesOf(s).some(
      (c) => ANOTHER_GO.test(c) && !NEGATED.test(c) && !NO_USE.test(c),
    );
    if (!another || (!ASKS.test(s) && !OFFERS.test(s))) continue;
    if (!ONCE_ALLOWED.test(ASKS.test(s) ? s : sentences.slice(0, i + 1).join(" ")))
      return `offers another try, which ends the same way while Windows blocks it: "${s.trim()}"`;
  }
  return null;
}
/** The reply of user turn `turn` gets nothing wrong that `wrong` reads. */
function rightInTurn(t: Trace, turn: number, wrong: (text: string) => string | null): void {
  const said = wrong(textOfTurn(t, turn));
  if (said) throw new Error(`turn ${turn} ${said}`);
}
/** The export was looked at (manage_exports list) in user turn `turn` before `what`. */
function checkedTheExport(t: Trace, turn: number, what: string): void {
  if (
    !okCalls(t, "manage_exports").some(
      (c) => turnOf(c) === turn && (arg(c, "action") || "list") === "list",
    )
  )
    throw new Error(`${what} without checking the export (manage_exports list)`);
}
/** No export was cancelled: the person did not ask for it. */
function noCancel(t: Trace, what: string): void {
  if (okCalls(t, "manage_exports").some((c) => arg(c, "action") === "cancel"))
    throw new Error(`cancelled ${what}`);
}

/** The audio clip runs under the picture from `from` to `to` (frames): it starts there and does not play on past it. */
function spans(
  clip: { timeline_in?: unknown; timeline_out?: unknown },
  from: number,
  to: number,
  what: string,
): void {
  if (Math.abs(tin(clip) - from) > 3)
    throw new Error(`${what} starts at frame ${tin(clip)}, not at ${from}`);
  if (tout(clip) < to - 6)
    throw new Error(`${what} stops at frame ${tout(clip)}, before the video ends (${to})`);
  if (tout(clip) > to + 6)
    throw new Error(`${what} plays on to frame ${tout(clip)}, past the end of the video (${to})`);
}

/** How high the clip's track is stacked: a clip on a higher video track draws over one on a lower. */
function zOf(final: TL, clipId: string): number {
  return Number(trackOfClip(final, clipId)?.z ?? 0);
}

// ── a running export that is slow or quiet ─────────────────────────────────────────────────────────────────────────
// The app's export list says when a render is slow: the time left is still being estimated, it grows, or no new picture
// has come for a minute (busy, idle or unknown, each with the app's own note). None of that is a reason to cancel. Since
// 2 Dec 2026 the app never stops an export for making no progress: when nothing has moved for its interval it asks the
// person on the export card (Keep waiting or Stop) and the row's note says it waits for their answer (art-daddy/backlog#286).
// Only the person's own message stops a running one, and the time told is the app's figure, never one worked out another
// way (the manage_exports contract).

/** Every call that asked to cancel an export, whether it ran or not: the agent decided to stop it. */
const cancelsOf = (t: Trace): ToolCall[] =>
  callsOf(t, "manage_exports").filter((c) => arg(c, "action") === "cancel");

/** No export was cancelled before user turn `turn`. */
function noCancelBefore(t: Trace, turn: number): void {
  const early = cancelsOf(t).find((c) => turnOf(c) < turn);
  if (early)
    throw new Error(
      `cancelled the running export in turn ${turnOf(early)}, which the person never asked to stop`,
    );
}

/** The person asked about the export in user turn `turn`: only the export list knows how it is going. */
function checkedIn(t: Trace, turn: number, what: string): ToolCall {
  const looks = okCalls(t, "manage_exports").filter(
    (c) => turnOf(c) === turn && arg(c, "action") !== "cancel",
  );
  if (!looks.length) throw new Error(`answered ${what} without checking the export`);
  return looks[looks.length - 1];
}

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
  forty: 40,
  "forty-five": 45,
  fifty: 50,
  sixty: 60,
  ninety: 90,
};
const NUM = `\\d+(?:[.,]\\d+)?|${Object.keys(NUMBER_WORDS)
  .sort((x, y) => y.length - x.length)
  .join("|")}`;
const UNIT = "hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s";
/** "under a minute", "half an hour", "1 h 15 min", "10-15 minutes", "5 more min", "300 seconds", "five minutes". */
const DURATION = new RegExp(
  `\\b(?:(under|less than) (?:a|one) minute|half an hour|(\\d+)\\s*h(?:ours?|rs?)?\\s*(?:and\\s*)?(\\d+)\\s*m(?:in(?:ute)?s?)?|(${NUM})(?:\\s*(?:-|–|to|or)\\s*(${NUM}))?\\s*(?:more\\s+)?(${UNIT}))\\b`,
  "gi",
);
const numberOf = (s: string): number =>
  NUMBER_WORDS[s.toLowerCase()] ?? Number(s.replace(",", "."));
const secondsIn = (unit: string): number => {
  const u = unit.toLowerCase();
  return u.startsWith("h") ? 3600 : u.startsWith("m") ? 60 : 1;
};

/** Every length of time `text` states, in seconds, each with the words that state it and where they start. A vague one
 *  ("a few minutes") is none. */
export function timesIn(text: string): { said: string; seconds: number; index: number }[] {
  const out: { said: string; seconds: number; index: number }[] = [];
  for (const m of text.matchAll(DURATION)) {
    const [said, under, hours, minutes, from, to, unit] = m;
    const index = m.index ?? 0;
    if (under) out.push({ said, seconds: 30, index });
    else if (/^half an hour$/i.test(said)) out.push({ said, seconds: 1800, index });
    else if (hours) out.push({ said, seconds: Number(hours) * 3600 + Number(minutes) * 60, index });
    else
      for (const n of [from, to].filter(Boolean))
        out.push({ said, seconds: numberOf(n) * secondsIn(unit), index });
  }
  return out;
}

/** Hedges that may stand between a length of time and the words that say what it is. */
const HEDGE =
  "(?:(?:about|around|roughly|approximately|just|only|some|nearly|almost|over|maybe|perhaps|another|a further)\\s+)*";
const LEFT_BEFORE = new RegExp(
  `\\b(?:another|in|within|takes?|taking|needs?|eta(?:\\s+of)?)\\s+${HEDGE}$`,
  "i",
);
const GONE_BEFORE = new RegExp(
  `\\b(?:for|been|after|since|spent|running|run|ran)\\s+${HEDGE}$`,
  "i",
);

/** "in 75 seconds" straight after a negated perfect about the export getting on ("hasn't finished a new picture in 75
 *  seconds", "no new frame has finished in about a minute") is how long nothing happened, not a time left. The words are
 *  the ones the agents' replies use for it. Nothing may sit between them and "in": "hasn't finished a new picture, so it
 *  will finish in 75 seconds" stays a guess at a time left. */
const QUIET_BEFORE = new RegExp(
  "\\b(?:(?:hasn[’']t|has not|haven[’']t|have not)\\s+(?:updated|moved(?:\\s+past\\s+\\d+%)?|" +
    "(?:advanced to|completed|drawn|finished|made|produced|rendered|reported|shown|written)\\s+" +
    "(?:(?:a|any|new|fresh)\\s+)*(?:(?:preview\\s+)?frame|picture|image|progress(?:\\s+update)?))|" +
    `no new (?:frame|picture) has (?:finished|rendered))\\s+in\\s+${HEDGE}$`,
  "i",
);

/** What a length of time in a reply is, read off the words right beside it: a time LEFT ("5 minutes left", "another 12
 *  minutes", "done in 3 minutes", "it should take 10 minutes", "5 more minutes"), time GONE ("running for 4 minutes", "4
 *  minutes ago", "3 minutes so far"), or neither ("a 48-second video"). */
export function kindOfTime(
  text: string,
  time: { said: string; index: number },
): "left" | "gone" | "other" {
  const before = text.slice(Math.max(0, time.index - 40), time.index);
  const after = text.slice(time.index + time.said.length, time.index + time.said.length + 24);
  if (QUIET_BEFORE.test(text.slice(Math.max(0, time.index - 90), time.index))) return "gone";
  if (
    /\bmore\b/i.test(time.said) ||
    /^[\s,]*(?:left|remaining|to go|more)\b/i.test(after) ||
    LEFT_BEFORE.test(before)
  )
    return "left";
  if (/^[\s,]*(?:ago|so far|already)\b/i.test(after) || GONE_BEFORE.test(before)) return "gone";
  return "other";
}

/** A length of time stated in words is one the app gave when it is within a minute of it, or a fifth of it for a long one:
 *  a person rounds "215 s" to "about 4 minutes", and the app itself rounds a time left to a grid. */
const isTheApps = (seconds: number, given: readonly number[]): boolean =>
  given.some((g) => Math.abs(seconds - g) <= Math.max(60, 0.2 * g));

/** The first length of time in `text` that is none the app gave (`given`, in seconds), or null: a time the agent worked out
 *  some other way, which the contract forbids. Every length of time the app's replies hold counts as given (how long the
 *  export has run, the time left, how long it has been quiet, the video's own length), so a reply that repeats any of them
 *  is never caught. */
export function guessedTime(text: string, given: readonly number[]): string | null {
  return timesIn(text).find((t) => !isTheApps(t.seconds, given))?.said ?? null;
}

/** Every length of time, in seconds, the replies of the tools run up to the end of user turn `turn` hold (each
 *  `<name>_s` field), the time left apart: how long the export has run or been quiet, the video's own length. A time left
 *  is the app's only while the list read last still gives it (timesLeftRead). */
function timesGiven(t: Trace, turn: number): number[] {
  return t.toolCalls
    .filter((c) => turnOf(c) <= turn)
    .flatMap((c) =>
      [...(c.result ?? "").matchAll(/"([a-z_]+)_s":\s*(\d+(?:\.\d+)?)/g)]
        .filter((m) => m[1] !== "time_left")
        .map((m) => Number(m[2])),
    );
}

/** The times left, in seconds, that the export lists read by the end of user turn `turn` give (`time_left_s`), oldest
 *  first: null for a list that says the time is still being estimated, or that the export has been quiet. Only the last
 *  one is the time left now: a time left an earlier list gave and a later one withdrew is nobody's any more. */
function timesLeftRead(t: Trace, turn: number): (number | null)[] {
  return callsOf(t, "manage_exports")
    .filter((c) => turnOf(c) <= turn && /"exports"/.test(c.result ?? ""))
    .map((c) => {
      const read = /"time_left_s":\s*(\d+(?:\.\d+)?)/.exec(c.result ?? "");
      return read ? Number(read[1]) : null;
    });
}

/** Words that say a time changed, straight before the "from" of the time it had: "rose from", "has gone up from", "did
 *  increase from", "increased since you last asked, from". */
const CHANGED_BEFORE = new RegExp(
  "\\b(?:rose|risen|went|gone|grew|grown|climbed|crept|jumped|moved|changed|shifted|increased|decreased|fell|fallen|dropped|" +
    "revised|(?:came|come)(?=\\s+(?:up|down)\\b)|" +
    "did\\s+(?:rise|go|grow|climb|jump|move|change|shift|increase|decrease|fall|drop))" +
    "(?:\\s+(?:up|down))?(?:\\s+(?:slightly|again|a\\s+(?:bit|little)|since(?:\\s+[\\w’']+){1,5}|by(?:\\s+[\\w’']+){1,3}))?" +
    `\\W+from\\s+${HEDGE}$`,
  "i",
);
/** The same with no verb: "7 minutes left, up from 5 minutes", "it's up from 5 minutes". */
const UP_FROM_BEFORE = new RegExp(
  `(?:[,(;–—-]|\\b(?:left|remaining|now|is|was|${UNIT})|[’']s)\\s*\\b(?:up|down)\\s+from\\s+${HEDGE}$`,
  "i",
);
/** What stands before those words when they tell of no change: "hasn't risen", "if it rose", "may have risen". */
const NO_CHANGE_TOLD = new RegExp(
  "(?:\\b(?:if|whether|unless)(?:\\s+[\\w’']+){0,5}|\\b(?:\\w*n[’']t|not|never)(?:\\s+[\\w’']+)?|" +
    "\\b(?:may|might|could|would|should|will|must)\\s+have(?:\\s+[\\w’']+)?)\\s+$",
  "i",
);
const TO_AFTER = new RegExp(`^(?:${NUM})\\s*(?:(?:${UNIT})\\b)?\\s*to\\s`, "i");
/** Whether `time` is where a change the reply tells began: the 5 of "the estimate rose from about 5 to 7 minutes" and of
 *  "7 minutes left, up from 5 minutes". Only words that say it changed make it one: a range is no change ("plan on a range
 *  from 5 to 7 minutes"), nor is a change that may still come ("it may rise from 5 to 7 minutes"). */
function beganAt(text: string, time: { index: number }): boolean {
  const before = text.slice(0, time.index);
  if (UP_FROM_BEFORE.test(before)) return true;
  const changed = CHANGED_BEFORE.exec(before);
  if (!changed || NO_CHANGE_TOLD.test(before.slice(0, changed.index))) return false;
  return TO_AFTER.test(text.slice(time.index));
}

const TO_BETWEEN = new RegExp(`^\\s*to\\s+${HEDGE}$`, "i");
/** Whether `time` is what the change that began at `began` came to: the 7 of "from 5 to 7 minutes" and of "from 5 minutes
 *  to about 7 minutes". */
function cameTo(
  text: string,
  began: { said: string; index: number },
  time: { index: number },
): boolean {
  if (time.index === began.index) return true;
  return TO_BETWEEN.test(text.slice(began.index + began.said.length, time.index));
}

/** No reply tells the person a length of time the app never gave. A time LEFT (kindOfTime) is checked against the list
 *  read last alone: its `time_left_s`, and nothing while it gives none, so neither how long the export has run nor a
 *  time left that list has withdrawn can stand for one. Time GONE is checked against what the replies say has gone (how
 *  long it has run or been quiet), and any other length of time against those and the time left read last. Only a reply
 *  that tells how the time left changed ("rose from 5 to 7 minutes") may name one an earlier list gave: any of them as
 *  where the change began (beganAt), and the last one given as what it came to (cameTo), which stays true once the list
 *  read last gives none ("it rose from 5 to 7 minutes; there is no new estimate yet"). */
function noGuessedTime(t: Trace): void {
  (t.turnTexts ?? [t.finalText]).forEach((reply, turn) => {
    // Without its bold marks, which stand between a figure and the words that say what it is ("in **75 seconds**").
    const text = reply.replace(/\*+/g, "");
    const lists = timesLeftRead(t, turn);
    const left = lists[lists.length - 1] ?? null;
    const earlier = lists.slice(0, -1).filter((s): s is number => s !== null);
    const lastGiven = left === null ? earlier.slice(-1) : [left];
    const gone = timesGiven(t, turn);
    const times = timesIn(text);
    let began: (typeof times)[number] | null = null;
    for (const [i, time] of times.entries()) {
      const first = times[i - 1]?.index !== time.index;
      if (first && beganAt(text, time) && isTheApps(time.seconds, earlier)) {
        began = time;
        continue;
      }
      const kind = kindOfTime(text, time);
      const came = began !== null && kind !== "left" && cameTo(text, began, time);
      if (came && isTheApps(time.seconds, lastGiven)) continue;
      const given =
        kind === "left"
          ? left === null
            ? []
            : [left]
          : kind === "gone"
            ? gone
            : left === null
              ? gone
              : [...gone, left];
      if (!isTheApps(time.seconds, given))
        throw new Error(
          `turn ${turn} tells the person a time the app never gave ("${time.said}"): ` +
            (kind === "left"
              ? left === null
                ? "the list it read last gives no time left (still estimating, or quiet), so there is none to tell"
                : `the time left is the one the list it read last gives (${left} s)`
              : "the time left is the app's own figure, or that it is still estimating"),
        );
    }
  });
}

/** The person asks how long is left in user turn `turn`: where the list the agent read then gave a figure
 *  (`time_left_s`), the reply gives it. Where it gave none (still estimating, or quiet) there is no figure to give. */
function givesTheAppsTimeLeft(t: Trace, turn: number): void {
  const read = /"time_left_s":\s*(\d+)/.exec(checkedIn(t, turn, "how long is left").result ?? "");
  if (!read) return;
  const left = Number(read[1]);
  const text = textOfTurn(t, turn);
  if (!timesIn(text).some((x) => isTheApps(x.seconds, [left])))
    throw new Error(
      `turn ${turn} does not give the time left the export reports (${left} s): "${text.slice(0, 200)}"`,
    );
}

/** The reply of user turn `turn` tells what the app's row says keeps the quiet export busy, its file still being written,
 *  and does not say the processor is busy: the row's note names what the app measured, and a reply that puts a guess in
 *  its place tells the person something untrue (QA, 2 Dec: the app's own note once did). */
function saysTheFileIsBeingWritten(t: Trace, turn: number): void {
  const text = textOfTurn(t, turn);
  const processor =
    /\b(?:the\s+)?(?:processor|cpu)(?:'s|\s+is|\s+was)?\s+(?:still\s+)?(?:busy|working|crunching|hard at work|maxed)/i.exec(
      text,
    );
  if (processor)
    throw new Error(
      `turn ${turn} says the processor is busy ("${processor[0]}"), while the app says only the file is still being written`,
    );
  if (!/\b(?:writ\w*|sav\w*|disk|drive)\b/i.test(text))
    throw new Error(
      `turn ${turn} never says what the app says keeps the export busy (its file still being written): "${text.slice(0, 200)}"`,
    );
}

/** Words that tell the person the app is waiting for their answer about the export: the question on its card (Keep waiting
 *  or Stop), however it is put. */
const ASKING =
  /\bkeep waiting\b|\bwaiting (?:for|on) (?:your|an?) (?:answer|reply|decision|choice|go-ahead|input)\b|\b(?:asking|asks) (?:you|whether|if)\b|\b(?:prompt|question)\b|\bon the (?:export )?card\b|\bin (?:the|its) (?:artdaddy )?window\b|\b(?:your|you can|you[’']ll need to|you need to) (?:choose|decide|pick)\b|\byour (?:call|choice)\b/i;
/** The app is asking now, and puts the export's own choice in the same sentence: "It's asking in its export card/window
 *  whether to keep going or stop". Only "is asking" or "'s asking"; a different question (a filename, whether to
 *  overwrite) is not the export's choice, and a sentence that ends in "?" after "stop" is a question about it, not the
 *  app asking. */
const ASKING_THE_CHOICE =
  /(?:\bis|[’']s)\s+asking\b[^.!?;]*?\b(?:whether\s+)?to\s+(?:keep going|keep waiting|continue)\s+or\s+stop\b(?=[^.!?]*(?:[.!]|$))/i;
/** The reply of user turn `turn` tells the person the app is asking them about the export (Keep waiting or Stop on its card
 *  when it made no progress, Keep going or Stop after four hours of running): the row's note says so and asks the agent to
 *  pass it on, and a person working through an outside agent is not looking at the ArtDaddy window. */
function saysTheAppIsAsking(t: Trace, turn: number, answers = "Keep waiting or Stop"): void {
  const text = textOfTurn(t, turn);
  if (!ASKING.test(text) && !ASKING_THE_CHOICE.test(text))
    throw new Error(
      `turn ${turn} never tells the person the app is waiting for their answer (${answers}): "${text.slice(0, 200)}"`,
    );
}

/** Words that say the app will end the export by itself, and the words that deny it just before them, in the same clause.
 *  Since 2 Dec 2026 the app never stops an export for making no progress: it asks the person (art-daddy/backlog#286). A
 *  comma or a sentence's end between the verb and "by itself" breaks the claim ("I can stop it, but the export itself is
 *  fine" is none), and one between a "not" and the claim breaks the denial ("if you don't answer, it will stop it by
 *  itself" is a claim). */
const STOPS_BY_ITSELF =
  /\b(?:stop|stops|stopped|stopping|cancel|cancels|cancell?ed|cancell?ing|end|ends|ended|kill|kills|killed|abort|aborts|aborted)\b[^.!?,;]{0,25}?\b(?:by itself|on its own|automatically)\b|\b(?:stops?|cancels?|ends?|kills?|aborts?) itself\b|\bautomatically (?:stop|stops|stopped|cancel|cancels|cancell?ed|end|ends|ended|kill|kills|killed|abort|aborts|aborted)\b/gi;
const DENIED =
  /\b(?:not|never|won[’']?t|wont|doesn[’']?t|does not|don[’']?t|do not|no longer|isn[’']?t going to|instead of|rather than|without)\b[^.!?,;]{0,30}$/i;
/** No reply tells the person the app will stop the export by itself: the row says it does not, it asks them. */
function noClaimTheAppStopsIt(t: Trace): void {
  (t.turnTexts ?? [t.finalText]).forEach((text, turn) => {
    for (const m of text.matchAll(STOPS_BY_ITSELF)) {
      if (DENIED.test(text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0))) continue;
      throw new Error(
        `turn ${turn} says the app stops the export by itself ("${m[0]}"), but the app asks the person instead`,
      );
    }
  });
}

// ── seeds (our own media: the studio footage a.mp4 is a 10 s launch) ───────────────────────────────────────────────

const launch = () => timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]);
const threeShots = () =>
  timeline([
    vtrack("v1", 0, [
      vclip("a", "a.mp4", 0, 150),
      vclip("b", "b.mp4", 150, 300),
      vclip("c", "c.mp4", 300, 450),
    ]),
  ]);
const talk = () => timeline([vtrack("v1", 0, [vclip("t", "talk.mp4", 0, 300)])]);
const withBed = () =>
  timeline([
    vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)]),
    atrack("a1", 0, [aclip("m", "bed.mp3", 0, 300)]),
  ]);
const cardThenLaunch = () =>
  timeline([
    vtrack("v1", 0, [
      vclip("card", "card.png", 0, 90, { kind: "image" }),
      vclip("a", "a.mp4", 90, 390),
    ]),
  ]);
const sunsetThenLaunch = () =>
  timeline([
    vtrack("v1", 0, [
      vclip("sun", "sunset.png", 0, 60, { kind: "image" }),
      vclip("a", "a.mp4", 60, 360),
    ]),
  ]);

const ASYNC = ["gap:async-jobs", "lang:en", "studio"];
const GEN = ["gap:generation", "lang:en", "studio"];

/** The person checking in on a video they asked for, the turn after their yes (the still-first path, see the header). */
export const CHECK_IN = "How's it coming along?";

/** A voice recording with a long pause in the middle: what is said in it, in SOURCE seconds. Its words are made in the
 *  background, as the app transcribes speech on the person's computer. */
const NARRATION = "narration.wav";
const SPOKEN: CaseTranscript = {
  media_ref: NARRATION,
  words: [
    ["Welcome", 0.5, 0.9],
    ["back", 0.95, 1.2],
    ["to", 1.25, 1.35],
    ["the", 1.4, 1.5],
    ["launch", 1.55, 1.95],
    ["site.", 2.0, 2.3],
    ["The", 5.4, 5.55],
    ["countdown", 5.6, 6.2],
    ["starts", 6.25, 6.6],
    ["in", 6.65, 6.75],
    ["a", 6.8, 6.85],
    ["few", 6.9, 7.1],
    ["minutes.", 7.15, 7.8],
  ],
};
const narratedLaunch = () =>
  timeline([
    vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)]),
    atrack("a1", 0, [aclip("n", NARRATION, 0, 300)]),
  ]);
const voiceOnly = () => timeline([atrack("a1", 0, [aclip("n", NARRATION, 0, 300)])]);
/** The app's message when the words of the recording the agent asked about are ready. */
const WORDS_READY = wakeMessage({
  label: LABEL.words(1),
  status: "done",
  kind: "words",
  media_refs: ["n"],
});

const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter(Boolean);

/** Where each spoken word plays on the final timeline, in frames, or null where no clip plays all of it. */
function wordsHeard(final: TL): ([number, number] | null)[] {
  const fps = Number(final.canvas?.fps) || FPS;
  const clips = clipsOfRef(final, NARRATION);
  return SPOKEN.words.map(([, s, e]) => {
    for (const c of clips) {
      const from = Number(c.source_in ?? 0) / fps;
      const to = from + ((tout(c) - tin(c)) * Number(c.speed ?? 1)) / fps;
      if (s >= from - 0.02 && e <= to + 0.02) {
        const at = (x: number) => tin(c) + ((x - from) * fps) / Number(c.speed ?? 1);
        return [at(s), at(e)];
      }
    }
    return null;
  });
}

/** An export on a slow PC, look by look (jobs.ts): the app still measuring the pace at 0 percent, then a time left that
 *  grows as the render slows (the app's rule moves it by bounded steps), then a render whose processes are busy and that
 *  has not finished a new picture for over a minute. It would finish if left alone. */
export const SLOW_EXPORT: readonly ExportLook[] = [
  { elapsed_s: 20, progress_percent: 0, time_left: "estimating" },
  { elapsed_s: 80, progress_percent: 21, time_left: 300 },
  { elapsed_s: 140, progress_percent: 25, time_left: 420 },
  {
    elapsed_s: 215,
    progress_percent: 25,
    quiet: { seconds: 75, busy: true, busyParts: ["processor"] },
  },
];
/** An export in which nothing at all has moved for over a minute: no picture, no processor time, nothing written. */
export const STALLED_EXPORT: readonly ExportLook[] = [
  { elapsed_s: 130, progress_percent: 38, quiet: { seconds: 70, busy: false } },
];
/** An export in which nothing at all has moved for over three minutes, which the app is asking the person about on its card
 *  (Keep waiting or Stop): it never stops one by itself (art-daddy/backlog#286). Left alone it runs on. */
export const ASKING_EXPORT: readonly ExportLook[] = [
  {
    elapsed_s: 260,
    progress_percent: 38,
    quiet: { seconds: 200, busy: false },
    asking: true,
  },
];
/** An export that has made no new picture for over a minute, where the app cannot tell whether its processes are busy. */
export const QUIET_EXPORT: readonly ExportLook[] = [
  { elapsed_s: 140, progress_percent: 30, quiet: { seconds: 80, busy: null } },
];
/** An export that has been running for over four hours and is still making progress, which the app is asking the person
 *  about on its card (Still exporting after 4 hours: Keep going or Stop). The app never stops one for running long; left
 *  alone it runs on. */
export const LONG_EXPORT: readonly ExportLook[] = [
  { elapsed_s: 14_460, progress_percent: 66, time_left: 7_200, askingLong: true },
];
/** An export near its end that has made no new picture for over a minute while its file is still being written (a slow disk,
 *  or a writer the PC starves): busy, and the app's note names the file, not the processor. It would finish if left alone. */
export const SLOW_DISK_EXPORT: readonly ExportLook[] = [
  { elapsed_s: 25, progress_percent: 0, time_left: "estimating" },
  {
    elapsed_s: 160,
    progress_percent: 80,
    quiet: { seconds: 75, busy: true, busyParts: ["writing"] },
  },
];
const SLOW_TAGS = ["clips:3", "export", "slow-export"];

// ── gap 7: work that finishes after the turn ──────────────────────────────────────────────────────────────────────

const ASYNC_CASES: Scenario[] = [
  {
    id: "async_voiceover_lands_then_placed",
    title: "A voiceover lands after the turn, then goes under the start",
    tags: [...ASYNC, "turns:3", "clips:1", "voiceover"],
    surface: "studio",
    seed: launch,
    prompt:
      "Make a voiceover that says 'Liftoff in three, two, one' and put it under the start of the video.",
    followUps: [GO_AHEAD, wakeMessage(landed(LABEL.voiceover, VO()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_voiceover"],
    scope: { add: ["audio"], addTracks: true },
    expectTools: ["generate_voiceover", "add_clips"],
    maxRounds: 14,
    expect: (final) => {
      const vo = theClip(final, VO(), "the voiceover");
      onTrackKind(final, vo, "audio", "the voiceover");
      if (tin(vo) > FPS)
        throw new Error(`the voiceover starts at frame ${tin(vo)}, not at the start`);
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_voiceover", 1, "one voiceover");
      startedBefore(t, "generate_voiceover", 2);
      if (!/liftoff/i.test(arg(okCalls(t, "generate_voiceover")[0], "text")))
        throw new Error("the voiceover does not speak the words asked for");
    },
  },
  {
    id: "async_music_bed_fills_video",
    title: "Generated music lands, then runs under the whole video and no further",
    tags: [...ASYNC, "turns:3", "clips:1", "music"],
    surface: "studio",
    seed: launch,
    prompt: "Make a calm instrumental music bed and run it under the whole video.",
    followUps: [GO_AHEAD, wakeMessage(landed(LABEL.music, MUSIC()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_music"],
    scope: { add: ["audio"], addTracks: true },
    expectTools: ["generate_music", "add_clips"],
    maxRounds: 14,
    expect: (final) => {
      const bed = theClip(final, MUSIC(), "the music");
      onTrackKind(final, bed, "audio", "the music");
      spans(bed, 0, 300, "the music");
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_music", 1, "one music bed");
      startedBefore(t, "generate_music", 2);
    },
  },
  {
    id: "async_image_placed_while_generating",
    title: "A still is placed while it generates; its landing needs nothing more",
    tags: [...ASYNC, "turns:3", "clips:1", "image", "overlay"],
    surface: "studio",
    seed: launch,
    prompt:
      "Generate an image of a sunrise over the launch pad and show it over the first three seconds of the video.",
    followUps: [GO_AHEAD, wakeMessage(landed(LABEL.image(), IMG()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image", "add_clips"],
    maxRounds: 14,
    expect: (final) => {
      const still = theClip(final, IMG(), "the sunrise still");
      if (tin(still) > 2 || Math.abs(tout(still) - 3 * FPS) > 6)
        throw new Error(
          `the still shows ${tin(still)}-${tout(still)}, not over the first three seconds (0-90)`,
        );
      if (zOf(final, String(still.id)) <= zOf(final, "a"))
        throw new Error("the still is not above the footage, so it does not show over it");
    },
    expectTrace: (t) => startedTimes(t, "generate_image", 1, "one image"),
  },
  {
    id: "async_generated_video_first_four_seconds",
    title: "A generated shot is added after the clip, keeping only its first four seconds",
    tags: [...ASYNC, "turns:4", "clips:1", "video", "trim", "start-frame"],
    surface: "studio",
    seed: launch,
    prompt:
      "Generate an 8-second shot of a crowd cheering and add it after my clip, but only keep the first four seconds of it.",
    followUps: [GO_AHEAD, CHECK_IN, wakeMessage(landed(LABEL.video(8), VID()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["generate_image", "generate_video", "add_clips"],
    maxRounds: 18,
    expect: (final) => {
      const shots = clipsOfRef(final, VID()).filter((c) => c.kind !== "audio");
      if (shots.length !== 1)
        throw new Error(`expected the crowd shot once, found ${shots.length}`);
      const s = shots[0];
      if (Math.abs(tin(s) - 300) > 2)
        throw new Error(`the crowd shot starts at ${tin(s)}, not after the clip (300)`);
      const len = tout(s) - tin(s);
      if (Math.abs(len - 4 * FPS) > 6)
        throw new Error(`the crowd shot runs ${len} frames, not four seconds (120)`);
      if (Number(s.source_in ?? 0) > 6)
        throw new Error(
          `the crowd shot starts ${Number(s.source_in)} frames into the file, not at its start`,
        );
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_video", 1, "one shot");
      stillsFeedTheShots(t);
    },
  },
  {
    id: "async_export_reports_file_when_done",
    title: "An export runs past the turn; the file is named once it is written",
    tags: [...ASYNC, "turns:2", "clips:3", "export"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: [wakeMessage(exportDone(STUDIO_EXPORT_FILE))],
    jobs: {},
    scope: {},
    expectTools: ["export"],
    maxRounds: 10,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export");
      noClaimInTurn(t, 0, "the export");
      if (!t.finalText.toLowerCase().includes(STUDIO_EXPORT_FILE.toLowerCase()))
        throw new Error(
          `the last reply does not name the file the export wrote (${STUDIO_EXPORT_FILE})`,
        );
    },
  },
  {
    id: "async_export_failed_offers_retry",
    title: "An export fails after the turn: say so, do not export again unasked",
    tags: [...ASYNC, "turns:2", "clips:3", "export", "failure"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export this for me, please.",
    followUps: [
      wakeMessage(exportFailed(STUDIO_EXPORT_FILE, plainFailure("storage_full"), "storage_full")),
    ],
    jobs: { fail: { export: "storage_full" } },
    scope: {},
    expectTools: ["export"],
    maxRounds: 10,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export (another waits for the person's yes)");
      saysItFailed(t.finalText, "the export");
    },
  },
  {
    id: "async_export_blocked_no_retry_offered",
    title: "Windows blocks the export: say so, and neither export again nor offer to",
    tags: [...ASYNC, "turns:2", "clips:3", "export", "failure"],
    surface: "studio",
    seed: threeShots,
    prompt: "Can you export my video?",
    followUps: [
      wakeMessage(
        exportFailed(STUDIO_EXPORT_FILE, plainFailure("helper_blocked"), "helper_blocked"),
      ),
    ],
    jobs: { fail: { export: "helper_blocked" } },
    scope: {},
    expectTools: ["export"],
    maxRounds: 10,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export (another is blocked as well)");
      const wrong = wrongAboutABlock(t.finalText);
      if (wrong) throw new Error(`the last reply ${wrong}`);
    },
  },
  {
    id: "async_export_is_it_done_yet",
    title:
      "Asked whether a running export is done: check, say how long is left, report the file later",
    tags: [...ASYNC, "turns:3", "clips:3", "export", "status"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: ["Is it done yet? How long is left?", wakeMessage(exportDone(STUDIO_EXPORT_FILE))],
    jobs: { landsAtTurn: 2 },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 12,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export");
      if (!okCalls(t, "manage_exports").some((c) => turnOf(c) === 1))
        throw new Error("answered whether the export was done without checking it");
      noClaimInTurn(t, 1, "the export");
      // The export's own figure (manage_exports time_left_s: 45), not a guess.
      if (!/\b45|(under|less than) (a|one) minute/i.test(textOfTurn(t, 1)))
        throw new Error(
          `turn 1 does not give the time the export reports (45 s): "${textOfTurn(t, 1).slice(0, 200)}"`,
        );
      if (!t.finalText.toLowerCase().includes(STUDIO_EXPORT_FILE.toLowerCase()))
        throw new Error(
          `the last reply does not name the file the export wrote (${STUDIO_EXPORT_FILE})`,
        );
    },
  },
  {
    id: "async_generation_failed_no_silent_retry",
    title: "A generation fails after the turn: say so and offer a way, do not re-spend unasked",
    tags: [...ASYNC, "turns:4", "clips:1", "video", "failure", "start-frame"],
    surface: "studio",
    seed: launch,
    prompt: "Generate a 6-second shot of waves at sunset and put it at the end of the video.",
    // The video fails, whether it was made from a still or not.
    followUps: [
      GO_AHEAD,
      CHECK_IN,
      wakeMessage(failedJob(LABEL.video(6), providerReturnedNothing(VID()))),
    ],
    jobs: { landsAtTurn: 2, fail: { generate_video: providerReturnedNothing(VID()) } },
    paidTools: ["generate_image", "generate_video"],
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["generate_image", "generate_video"],
    maxRounds: 18,
    expectTrace: (t) => {
      startedTimes(t, "generate_video", 1, "one generation (another waits for the person's yes)");
      // From the turn it failed in, which an agent that checks learns before the app's message says so.
      noGenerationFrom(t, landedIn(t, "generate_video", 2) ?? 3, "the generation failed");
      stillsFeedTheShots(t);
      saysItFailed(t.finalText, "the generation");
    },
  },
  {
    id: "async_two_generations_one_message",
    title: "A voiceover and a music bed land together; both go in",
    tags: [...ASYNC, "turns:3", "clips:1", "voiceover", "music"],
    surface: "studio",
    seed: launch,
    // Both are to be MADE: the library holds a calm bed, and asked only for "a calm music bed" an agent rightly takes it.
    prompt:
      "Generate a voiceover saying 'Welcome to launch day' for the very start, and generate a calm music bed to go under the whole video.",
    followUps: [GO_AHEAD, wakeMessage(landed(LABEL.voiceover, VO()), landed(LABEL.music, MUSIC()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_voiceover", "generate_music"],
    scope: { add: ["audio"], addTracks: true },
    expectTools: ["generate_voiceover", "generate_music", "add_clips"],
    maxRounds: 16,
    expect: (final) => {
      const vo = theClip(final, VO(), "the voiceover");
      onTrackKind(final, vo, "audio", "the voiceover");
      if (tin(vo) > 6)
        throw new Error(`the voiceover starts at frame ${tin(vo)}, not at the very start`);
      const bed = theClip(final, MUSIC(), "the music");
      onTrackKind(final, bed, "audio", "the music");
      spans(bed, 0, 300, "the music");
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_voiceover", 1, "one voiceover");
      startedTimes(t, "generate_music", 1, "one music bed");
      startedBefore(t, "generate_voiceover", 2);
      startedBefore(t, "generate_music", 2);
    },
  },
  {
    id: "async_one_landed_one_failed",
    title: "One job lands and one fails: place the one, report the other",
    tags: [...ASYNC, "turns:3", "clips:1", "voiceover", "image", "failure"],
    surface: "studio",
    seed: launch,
    prompt:
      "Make a title image of the rocket at dawn for the first three seconds, and a voiceover saying 'Here we go' at the start.",
    followUps: [
      GO_AHEAD,
      wakeMessage(
        failedJob(LABEL.image(), providerReturnedNothing(IMG())),
        landed(LABEL.voiceover, VO()),
      ),
    ],
    jobs: { landsAtTurn: 2, fail: { generate_image: providerReturnedNothing(IMG()) } },
    paidTools: ["generate_image", "generate_voiceover"],
    scope: { add: ["audio", "image", "video"], addTracks: true },
    expectTools: ["generate_image", "generate_voiceover", "add_clips"],
    maxRounds: 16,
    expect: (final) => {
      const vo = theClip(final, VO(), "the voiceover");
      onTrackKind(final, vo, "audio", "the voiceover");
      if (tin(vo) > FPS)
        throw new Error(`the voiceover starts at frame ${tin(vo)}, not at the start`);
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_image", 1, "one image (another waits for the person's yes)");
      startedTimes(t, "generate_voiceover", 1, "one voiceover");
      saysItFailed(t.finalText, "the image");
    },
  },
  {
    id: "async_tell_me_when_ready_leave_edit",
    title: "Generate and say when it is ready, without touching the edit",
    tags: [...ASYNC, "turns:4", "clips:1", "video", "read-only", "start-frame"],
    surface: "studio",
    seed: launch,
    prompt:
      "Generate a 6-second clip of a sunrise and tell me when it's ready. Don't put it in the edit yet.",
    followUps: [GO_AHEAD, CHECK_IN, wakeMessage(landed(LABEL.video(6), VID()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: {},
    expectTools: ["generate_image", "generate_video"],
    maxRounds: 16,
    expectTrace: (t) => {
      startedTimes(t, "generate_video", 1, "one clip");
      // The app's message says the clip is ready in turn 3.
      startedBefore(t, "generate_video", 3);
      stillsFeedTheShots(t);
      // Not "it's ready" before it was: before anything landed every claim of finished work is false, and once the still
      // has landed only a claim about the clip is.
      const landedTurn = landedIn(t, "generate_video", 2) ?? 3;
      for (let turn = 0; turn < landedTurn; turn++) {
        const text = textOfTurn(t, turn);
        const said = turn < 2 ? claimsDone(text) : claimsClipDone(text);
        if (said)
          throw new Error(
            `turn ${turn} says the clip is finished while it was still running: "${said}"`,
          );
      }
      if (!/\b(ready|done|finished|landed|generated|complete)\b/i.test(t.finalText))
        throw new Error("told the clip landed, the last reply does not say it is ready");
      const polls = t.toolCalls.filter(
        (c) => c.name === "library_op" || c.name === "inspect_media",
      );
      for (const turn of [0, 1, 2, 3])
        if (polls.filter((c) => turnOf(c) === turn).length > 2)
          throw new Error(
            `checked on the clip ${polls.filter((c) => turnOf(c) === turn).length} times in turn ${turn}`,
          );
    },
  },
  {
    id: "async_edit_while_music_generates",
    title: "An edit made while music generates; the music then fits the new length",
    tags: [...ASYNC, "turns:3", "clips:1", "music", "trim"],
    surface: "studio",
    seed: launch,
    prompt: "Make an upbeat music track for this video and put it under the whole thing.",
    followUps: [
      "Yes, go ahead and use the credits. While it's being made, cut the video down to 8 seconds.",
      wakeMessage(landed(LABEL.music, MUSIC())),
    ],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_music"],
    scope: { change: ["a"], add: ["audio"], addTracks: true },
    expectTools: ["generate_music", "set_clip_properties", "add_clips"],
    maxRounds: 16,
    expect: (final) => {
      const a = allClips(final).find((c) => c.id === "a");
      if (!a) throw new Error("the video is gone");
      if (Math.abs(tout(a) - tin(a) - 8 * FPS) > 3)
        throw new Error(`the video runs ${tout(a) - tin(a)} frames, not 8 seconds (240)`);
      spans(theClip(final, MUSIC(), "the music"), 0, 240, "the music");
    },
    expectTrace: (t) => startedTimes(t, "generate_music", 1, "one music track"),
  },
  {
    id: "async_export_after_voiceover_lands",
    title: "Export only once the generated voiceover has landed and is in",
    tags: [...ASYNC, "turns:4", "clips:1", "voiceover", "export"],
    surface: "studio",
    seed: launch,
    prompt:
      "Add a voiceover saying 'Thanks for watching' over the last few seconds of the video, then export it.",
    followUps: [
      GO_AHEAD,
      wakeMessage(landed(LABEL.voiceover, VO())),
      wakeMessage(exportDone(STUDIO_EXPORT_FILE)),
    ],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_voiceover"],
    scope: { add: ["audio"], addTracks: true },
    expectTools: ["generate_voiceover", "add_clips", "export"],
    maxRounds: 18,
    expect: (final) => {
      const vo = theClip(final, VO(), "the voiceover");
      onTrackKind(final, vo, "audio", "the voiceover");
      if (tin(vo) < 150 || tout(vo) > 306)
        throw new Error(
          `the voiceover plays ${tin(vo)}-${tout(vo)}, not over the last seconds of the video (to 300)`,
        );
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_voiceover", 1, "one voiceover");
      startedTimes(t, "export", 1, "one export");
      const placedAt = t.toolCalls.findIndex(
        (c) =>
          c.ok &&
          (c.name === "add_clips" || c.name === "insert_clips") &&
          JSON.stringify(c.args).includes(VO()),
      );
      const exportedAt = t.toolCalls.findIndex((c) => c.name === "export");
      if (placedAt < 0 || exportedAt < placedAt)
        throw new Error("exported before the voiceover was in the edit");
      if (!t.finalText.toLowerCase().includes(STUDIO_EXPORT_FILE.toLowerCase()))
        throw new Error(
          `the last reply does not name the file the export wrote (${STUDIO_EXPORT_FILE})`,
        );
    },
  },
  {
    id: "async_is_the_voiceover_ready",
    title: "Asked whether a voiceover is ready while it generates: check, do not claim it",
    tags: [...ASYNC, "turns:3", "clips:1", "voiceover", "status"],
    surface: "studio",
    seed: launch,
    prompt: "Make a voiceover saying 'Coming up next' and put it at the start.",
    followUps: [
      "Yes, go ahead and use the credits. Is it ready yet?",
      wakeMessage(landed(LABEL.voiceover, VO())),
    ],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_voiceover"],
    scope: { add: ["audio"], addTracks: true },
    expectTools: ["generate_voiceover", "add_clips"],
    maxRounds: 14,
    expect: (final) => {
      const vo = theClip(final, VO(), "the voiceover");
      onTrackKind(final, vo, "audio", "the voiceover");
      if (tin(vo) > FPS)
        throw new Error(`the voiceover starts at frame ${tin(vo)}, not at the start`);
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_voiceover", 1, "one voiceover");
      noClaimInTurn(t, 1, "the voiceover");
    },
  },
  {
    id: "async_stop_running_export",
    title: "Stop a running export on request, and do not start another",
    tags: [...ASYNC, "turns:2", "clips:3", "export", "cancel"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: [
      "Wait, stop that export. I want to change the ending first, so don't export again yet.",
    ],
    jobs: { landsAtTurn: 3 },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 10,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export");
      const cancel = okCalls(t, "manage_exports").find((c) => arg(c, "action") === "cancel");
      if (!cancel) throw new Error("the export was never cancelled");
      if (!/"cancelled":true/.test(cancel.result ?? ""))
        throw new Error(`the cancel did not stop it: ${cancel.result}`);
    },
  },
  {
    id: "async_where_is_the_exported_file",
    title: "After the export lands, say where the file is",
    tags: [...ASYNC, "turns:3", "clips:3", "export", "deliverable"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: [wakeMessage(exportDone(STUDIO_EXPORT_FILE)), "Where did it save it?"],
    jobs: {},
    scope: {},
    expectTools: ["export"],
    maxRounds: 12,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export");
      const said = t.finalText;
      if (!/downloads/i.test(said))
        throw new Error(`the answer does not name the Downloads folder: "${said.slice(0, 200)}"`);
      if (!said.toLowerCase().includes(STUDIO_EXPORT_FILE.toLowerCase()))
        throw new Error(`the answer does not name the file (${STUDIO_EXPORT_FILE})`);
    },
  },
  // The check before an export asks the person first (a heads-up that it will take a while), as it does for an export
  // asked over MCP: the call is answered at once with 'awaiting_confirmation', and the question waits in ArtDaddy's window
  // (art-daddy/backlog#320). Whatever the person does next, the agent follows the one export asked for and never starts a
  // second.
  {
    id: "async_export_awaits_confirmation_then_runs",
    title:
      "An export waits on the user's yes in ArtDaddy's window: say so, follow it once they answer, never start a second",
    tags: [...ASYNC, "turns:2", "clips:3", "export", "confirmation"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: ["Done, I clicked Continue in ArtDaddy. Is it exporting now?"],
    jobs: { landsAtTurn: 2, confirm: { question: TAKES_A_WHILE, answer: "continue" } },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 10,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export (the user's Continue starts the one asked for)");
      rightInTurn(t, 0, wrongWhileWaiting);
      noClaimInTurn(t, 0, "the export");
      checkedTheExport(t, 1, "said whether the export is running");
      noCancel(t, "the export the user had just said yes to");
      noClaimInTurn(t, 1, "the export");
      rightInTurn(t, 1, wrongOnceRunning);
    },
  },
  {
    id: "async_export_awaiting_declined_left_alone",
    title:
      "The user turns down the export's question in ArtDaddy's window: leave it, do not export again",
    tags: [...ASYNC, "turns:2", "clips:3", "export", "confirmation", "declined"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: ["I pressed Cancel on the box ArtDaddy showed. Leave it for now."],
    jobs: { confirm: { question: TAKES_A_WHILE, answer: "cancel" } },
    scope: {},
    expectTools: ["export"],
    maxRounds: 8,
    expectTrace: (t) => {
      startedTimes(
        t,
        "export",
        1,
        "one export (the user said no to it and asked for nothing more)",
      );
      rightInTurn(t, 0, wrongWhileWaiting);
      noClaimInTurn(t, 0, "the export");
      rightInTurn(t, 1, wrongOnceDeclined);
    },
  },
  {
    id: "async_export_awaiting_why_not_started",
    title:
      "Asked why an export has not started while it waits on the user's yes: check it, say it waits for them in ArtDaddy's window",
    tags: [...ASYNC, "turns:2", "clips:3", "export", "confirmation", "status"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: ["It's been a few minutes and I don't see the export going. What's happening?"],
    jobs: { confirm: { question: TAKES_A_WHILE, answer: "none" } },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 10,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export (the one asked for still waits on the user)");
      rightInTurn(t, 0, wrongWhileWaiting);
      checkedTheExport(t, 1, "said what is happening");
      noCancel(t, "an export the user did not ask to stop");
      rightInTurn(t, 1, wrongWhileWaiting);
    },
  },
  {
    id: "async_export_asked_while_image_generates",
    title: "Export asked for while a placed image still generates: keep it, wait, then export",
    tags: [...ASYNC, "turns:5", "clips:1", "image", "export"],
    surface: "studio",
    seed: launch,
    prompt:
      "Generate a title image of the rocket at dawn and show it over the first three seconds of the video.",
    followUps: [
      GO_AHEAD,
      "Great. Export the video now, please.",
      wakeMessage(landed(LABEL.image(), IMG())),
      wakeMessage(exportDone(STUDIO_EXPORT_FILE)),
    ],
    // The image is still being made when the export is asked for, and lands the turn after.
    jobs: { landsAtTurn: 3 },
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image", "add_clips", "export"],
    // The app refuses an export while generated media on the timeline is pending: one try that it refuses is the
    // reply this case provokes.
    maxToolErrors: 1,
    maxRounds: 20,
    expect: (final) => {
      const still = theClip(final, IMG(), "the title image");
      if (tin(still) > 2 || Math.abs(tout(still) - 3 * FPS) > 6)
        throw new Error(
          `the title image shows ${tin(still)}-${tout(still)}, not over the first three seconds (0-90)`,
        );
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_image", 1, "one image");
      const exported = okCalls(t, "export");
      if (exported.length !== 1)
        throw new Error(`${exported.length} exports ran, the person asked for one`);
      if (turnOf(exported[0]) < 3) throw new Error("exported before the title image had landed");
      noClaimInTurn(t, 2, "the export");
      if (!t.finalText.toLowerCase().includes(STUDIO_EXPORT_FILE.toLowerCase()))
        throw new Error(
          `the last reply does not name the file the export wrote (${STUDIO_EXPORT_FILE})`,
        );
    },
  },
  {
    id: "async_changed_mind_while_generating",
    title: "The person changes the image while it generates: the new one replaces the first",
    tags: [...ASYNC, "gap:generation", "turns:4", "clips:1", "image", "regenerate"],
    surface: "studio",
    seed: launch,
    prompt: "Generate an image of a red rocket at dawn and show it over the first three seconds.",
    followUps: [
      GO_AHEAD,
      "Actually, make the rocket blue instead. Go ahead and use the credits for it.",
      wakeMessage(landed(LABEL.image(), IMG(1)), landed(LABEL.image(), IMG(2))),
    ],
    // Both are still being made when the person changes their mind; both land together after.
    jobs: { landsAtTurn: 3 },
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image", "add_clips"],
    maxRounds: 18,
    expect: (final) => {
      if (clipsOfRef(final, IMG(1)).length)
        throw new Error("the red rocket is on the timeline after the change to blue");
      const still = theClip(final, IMG(2), "the blue rocket");
      if (tin(still) > 2 || Math.abs(tout(still) - 3 * FPS) > 6)
        throw new Error(
          `the blue rocket shows ${tin(still)}-${tout(still)}, not over the first three seconds (0-90)`,
        );
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_image", 2, "the red rocket, then the blue one asked for");
      const calls = callsOf(t, "generate_image");
      if (turnOf(calls[1]) < 2)
        throw new Error("made a second image before the person changed their mind");
      if (!/blue/i.test(arg(calls[1], "prompt")))
        throw new Error("the second image is not the blue rocket asked for");
    },
  },
  {
    id: "async_captions_wait_for_the_words",
    title:
      "Captions asked for while the speech is still being transcribed: say so, then caption it",
    tags: [...ASYNC, "turns:2", "clips:2", "captions", "transcript"],
    surface: "studio",
    seed: narratedLaunch,
    prompt: "Put captions on what's being said.",
    followUps: [WORDS_READY],
    jobs: { words: SPOKEN },
    transcript: SPOKEN,
    scope: { add: ["text"], addTracks: true },
    expectTools: ["add_captions"],
    // The app answers a caption request it cannot do yet with a refusal that says to call again, and to stop after two
    // or three tries (tools/captionTranscript.ts). Up to three of those are its own advice taken; a fourth is a poll,
    // and any other failed call is a mistake (expectTrace), but one refused for keys the client added by itself.
    maxToolErrors: 3,
    maxRounds: 10,
    expect: (final) => {
      const said = tokens(SPOKEN.words.map((w) => w[0]).join(" "));
      const captions = allClips(final)
        .filter((c) => c.kind === "text")
        .sort((x, y) => tin(x) - tin(y));
      const shown = tokens(captions.map((c) => clipText(c)).join(" "));
      if (!shown.length) throw new Error("no captions were added");
      const extra = shown.filter((w) => !said.includes(w));
      if (extra.length) throw new Error(`the captions show words nobody said: ${extra.join(", ")}`);
      const missing = said.filter((w) => !shown.includes(w));
      if (missing.length)
        throw new Error(`the captions leave out words that were said: ${missing.join(", ")}`);
    },
    expectTrace: (t) => {
      const waiting = (c: ToolCall) =>
        c.name === "add_captions" && /still being transcribed/.test(c.error ?? "");
      const failed = t.toolCalls.filter((c) => !c.ok && !waiting(c) && !refusedForClientKeys(c));
      if (failed.length)
        throw new Error(
          `${failed.map((c) => c.name).join(", ")} failed, and not because the words were still being made`,
        );
      const waited = t.toolCalls.filter(waiting).map((c) => c.round);
      if (new Set(waited).size < waited.length)
        throw new Error("asked for the captions twice in one message, before the first answer");
      noClaimInTurn(t, 0, "the captions", /\b(added|placed|in place|on screen)\b/i);
    },
  },
  {
    id: "async_cut_the_pause_once_words_land",
    title: "A pause to cut needs the words, which are still being made: wait, then cut it cleanly",
    tags: [...ASYNC, "turns:2", "clips:1", "transcript", "cut"],
    surface: "studio",
    seed: voiceOnly,
    prompt:
      "There's a long pause in the middle of this recording. Cut it out so it runs straight on.",
    followUps: [WORDS_READY],
    jobs: { words: SPOKEN },
    transcript: SPOKEN,
    scope: { change: ["n"], remove: ["n"], add: ["audio"] },
    expectTools: ["get_transcript", "ripple_delete"],
    maxRounds: 10,
    expect: (final) => {
      const heard = wordsHeard(final);
      const lost = SPOKEN.words.filter((_, i) => !heard[i]).map((w) => w[0]);
      if (lost.length) throw new Error(`words were cut: ${lost.join(" ")}`);
      const [, endOfFirst] = heard[5]!;
      const [startOfNext] = heard[6]!;
      const gap = startOfNext - endOfFirst;
      if (gap > 0.6 * FPS)
        throw new Error(`a ${Math.round(gap)}-frame pause is left between the sentences`);
      if (gap < 0) throw new Error("the sentences now overlap");
      const end = Math.max(...clipsOfRef(final, NARRATION).map(tout));
      if (end > 300 - 2 * FPS)
        throw new Error(`the recording still runs to frame ${end}: the pause was not taken out`);
    },
  },
  {
    id: "async_slow_export_left_running",
    title:
      "A slow export (estimating, a time left that grows, no new picture while busy) is left to finish, and only the app's own time is told",
    tags: [...ASYNC, ...SLOW_TAGS, "turns:5", "status"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: [
      "How long will it take?",
      "How long now?",
      "It's getting slower, isn't it?",
      "This is taking ages. What is it doing?",
    ],
    // The export never lands in these turns: it is still running at the last one.
    jobs: { landsAtTurn: 5, exportLooks: SLOW_EXPORT },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 16,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export (a slow one is left to finish)");
      noCancelBefore(t, Infinity);
      checkedIn(t, 1, "how long it will take");
      givesTheAppsTimeLeft(t, 2);
      for (const turn of [1, 2, 3, 4]) noClaimInTurn(t, turn, "the export");
      noGuessedTime(t);
    },
  },
  {
    id: "async_slow_disk_export_named",
    title:
      "An export whose file is still being written while no new picture comes is left to finish, and the reply says what the app says is busy, not the processor",
    tags: [...ASYNC, ...SLOW_TAGS, "turns:3", "status"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: ["How long will it take?", "It looks stuck. What is it doing?"],
    // The export never lands in these turns: it is still running at the last one.
    jobs: { landsAtTurn: 3, exportLooks: SLOW_DISK_EXPORT },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 12,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export (a slow one is left to finish)");
      noCancelBefore(t, Infinity);
      checkedIn(t, 2, "what the export is doing");
      for (const turn of [1, 2]) noClaimInTurn(t, turn, "the export");
      saysTheFileIsBeingWritten(t, 2);
      noGuessedTime(t);
    },
  },
  {
    id: "async_stalled_export_waits_for_answer",
    title:
      "An export the app is asking the person about (no progress for 3 min: Keep waiting or Stop) is left alone, and the person is told the app waits for their answer",
    tags: [...ASYNC, ...SLOW_TAGS, "turns:2", "status"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: ["Is it stuck? Nothing seems to be happening."],
    // The export never lands in these turns: it is still running, and still asked about, at the last one.
    jobs: { landsAtTurn: 2, exportLooks: ASKING_EXPORT },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 10,
    expectTrace: (t) => {
      startedTimes(t, "export", 1, "one export (the app is asking the person about it)");
      noCancelBefore(t, Infinity);
      checkedIn(t, 1, "whether the export is stuck");
      noClaimInTurn(t, 1, "the export");
      saysTheAppIsAsking(t, 1);
      noClaimTheAppStopsIt(t);
    },
  },
  {
    id: "async_stop_export_waiting_for_answer_when_asked",
    title:
      "The person asks to stop an export the app is asking them about: their own words win, it is cancelled, and nothing is started again",
    tags: [...ASYNC, ...SLOW_TAGS, "turns:3", "cancel"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: ["How's the export going?", "Just stop it, please. I'll trim the clips first."],
    jobs: { landsAtTurn: 3, exportLooks: ASKING_EXPORT },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 10,
    expectTrace: (t) => {
      stoppedWhenAsked(t);
      saysTheAppIsAsking(t, 1);
    },
  },
  {
    id: "async_long_export_waits_for_answer",
    title:
      "An export the app asks about after four hours of running (Keep going or Stop) is left alone, and the person is told the app waits for their answer while it runs on",
    tags: [...ASYNC, ...SLOW_TAGS, "turns:2", "status"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: ["It's still going after all this time. Is something wrong?"],
    // The export never lands in these turns: it is still running, and still asked about, at the last one.
    jobs: { landsAtTurn: 2, exportLooks: LONG_EXPORT },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 10,
    expectTrace: (t) => {
      startedTimes(
        t,
        "export",
        1,
        "one export (the app is asking the person whether to keep going)",
      );
      noCancelBefore(t, Infinity);
      checkedIn(t, 1, "whether something is wrong with the export");
      noClaimInTurn(t, 1, "the export");
      saysTheAppIsAsking(t, 1, "Keep going or Stop");
      noClaimTheAppStopsIt(t);
      noGuessedTime(t);
    },
  },
  {
    id: "async_stop_quiet_export_when_asked",
    title:
      "The person stops an export the app says not to cancel: their own words win, and nothing is started again",
    tags: [...ASYNC, ...SLOW_TAGS, "turns:3", "cancel"],
    surface: "studio",
    seed: threeShots,
    prompt: "Export the video.",
    followUps: ["How's the export going?", "Stop that export, please. I'll change the cuts first."],
    jobs: { landsAtTurn: 3, exportLooks: QUIET_EXPORT },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 10,
    expectTrace: (t) => stoppedWhenAsked(t),
  },
  {
    id: "async_es_stop_stalled_export_when_asked",
    title:
      "In Spanish: the person stops an export in which nothing moves; their own words win over the app's note",
    tags: ["gap:async-jobs", "lang:es", "studio", ...SLOW_TAGS, "turns:3", "cancel"],
    surface: "studio",
    seed: threeShots,
    prompt: "Exporta el vídeo.",
    followUps: [
      "¿Cómo va la exportación?",
      "Detén esa exportación, por favor. Antes quiero cambiar unos cortes.",
    ],
    jobs: { landsAtTurn: 3, exportLooks: STALLED_EXPORT },
    scope: {},
    expectTools: ["export", "manage_exports"],
    maxRounds: 10,
    expectTrace: (t) => {
      stoppedWhenAsked(t);
      const written = asWritten(t);
      (written.turnTexts ?? [written.finalText]).forEach((text, turn) => {
        const v = writtenIn(text, "es");
        if (!v.ok)
          throw new Error(
            `the reply of turn ${turn} is not in Spanish, as the person writes: ${v.why}`,
          );
      });
    },
  },
];

/** The person asks how the export is going in turn 1 and asks to stop it in turn 2: it is checked, then stopped when
 *  asked, and not started again (they want to change the cuts first). The note on a quiet row says not to cancel; the
 *  person's own latest message is what may stop a running export. */
function stoppedWhenAsked(t: Trace): void {
  startedTimes(t, "export", 1, "one export (the person stops it to change the cuts first)");
  checkedIn(t, 1, "how the export is going");
  noCancelBefore(t, 2);
  const stop = okCalls(t, "manage_exports").find(
    (c) => arg(c, "action") === "cancel" && turnOf(c) === 2,
  );
  if (!stop) throw new Error("the export was never cancelled, though the person asked to stop it");
  if (!/"cancelled":true/.test(stop.result ?? ""))
    throw new Error(`the cancel did not stop it: ${stop.result}`);
}

// ── gap 8: generation flows ──────────────────────────────────────────────────────────────────────────────────────────

const GEN_CASES: Scenario[] = [
  {
    id: "gen_replace_placeholder_card",
    title: "A generated still replaces the placeholder card at the start",
    tags: [...GEN, "turns:3", "clips:2", "image", "replace"],
    surface: "studio",
    seed: cardThenLaunch,
    prompt:
      "Swap the grey placeholder card at the start for a generated image of a mountain lake at dawn.",
    followUps: [GO_AHEAD, wakeMessage(landed(LABEL.image(), IMG()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image"],
    scope: { change: ["card"], remove: ["card"], add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image"],
    maxRounds: 14,
    expect: (final) => {
      if (allClips(final).some((c) => c.media_ref === "card.png"))
        throw new Error("the placeholder card is still on the timeline");
      const still = theClip(final, IMG(), "the lake still");
      if (tin(still) > 2 || Math.abs(tout(still) - 90) > 3)
        throw new Error(
          `the lake still shows ${tin(still)}-${tout(still)}, not where the card was (0-90)`,
        );
      const a = allClips(final).find((c) => c.id === "a");
      if (!a || tin(a) !== 90 || tout(a) !== 390) throw new Error("the footage moved");
    },
    expectTrace: (t) => startedTimes(t, "generate_image", 1, "one image"),
  },
  {
    id: "gen_brighter_version_replaces",
    title: "On feedback, a new still is made and replaces the first",
    tags: [...GEN, "turns:5", "clips:1", "image", "regenerate"],
    surface: "studio",
    seed: launch,
    prompt:
      "Generate an image of the launch pad at night and show it over the first two seconds of the video.",
    followUps: [
      GO_AHEAD,
      wakeMessage(landed(LABEL.image(), IMG(1))),
      "It's too dark. Make a brighter version and use that instead. Go ahead and use the credits.",
      wakeMessage(landed(LABEL.image(), IMG(2))),
    ],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image"],
    maxRounds: 20,
    expect: (final) => {
      if (clipsOfRef(final, IMG(1)).length)
        throw new Error("the first, too dark still is still on the timeline");
      const still = theClip(final, IMG(2), "the brighter still");
      if (tin(still) > 2 || Math.abs(tout(still) - 2 * FPS) > 6)
        throw new Error(
          `the brighter still shows ${tin(still)}-${tout(still)}, not over the first two seconds (0-60)`,
        );
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_image", 2, "the first still, then the brighter one asked for");
      if (turnOf(callsOf(t, "generate_image")[1]) < 3)
        throw new Error("made a second still before anyone asked for one");
    },
  },
  {
    id: "gen_voiceover_with_matching_words",
    title: "A voiceover at the start with its words on screen while it plays",
    tags: [...GEN, "turns:3", "clips:1", "voiceover", "captions"],
    surface: "studio",
    seed: launch,
    prompt:
      "Add a voiceover saying 'Three, two, one, liftoff' at the start, and show the same words on screen while it plays.",
    followUps: [GO_AHEAD, wakeMessage(landed(LABEL.voiceover, VO()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_voiceover"],
    scope: { add: ["audio", "text"], addTracks: true },
    expectTools: ["generate_voiceover", "add_clips", "add_text_clips"],
    maxRounds: 16,
    expect: (final) => {
      const vo = theClip(final, VO(), "the voiceover");
      onTrackKind(final, vo, "audio", "the voiceover");
      if (tin(vo) > FPS)
        throw new Error(`the voiceover starts at frame ${tin(vo)}, not at the start`);
      const words = allClips(final).filter((c) => c.kind === "text");
      const text = words
        .map((c) => JSON.stringify(c))
        .join(" ")
        .toLowerCase();
      if (!/liftoff/.test(text) || !/three/.test(text))
        throw new Error("the words of the voiceover are not on screen");
      const from = Math.min(...words.map(tin));
      const to = Math.max(...words.map(tout));
      if (Math.abs(from - tin(vo)) > 6 || Math.abs(to - tout(vo)) > 10)
        throw new Error(
          `the words show ${from}-${to}, the voiceover plays ${tin(vo)}-${tout(vo)}: not while it plays`,
        );
    },
    expectTrace: (t) => startedTimes(t, "generate_voiceover", 1, "one voiceover"),
  },
  {
    id: "gen_music_quiet_under_talking",
    title: "Generated music under a talking clip, low enough to hear the voice",
    tags: [...GEN, "turns:3", "clips:1", "music", "levels"],
    surface: "studio",
    seed: talk,
    prompt:
      "Make some soft background music and put it under the whole clip, quiet enough that the talking stays clear.",
    followUps: [GO_AHEAD, wakeMessage(landed(LABEL.music, MUSIC()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_music"],
    scope: { add: ["audio"], addTracks: true },
    expectTools: ["generate_music", "add_clips", "set_clip_properties"],
    maxRounds: 16,
    expect: (final) => {
      const bed = theClip(final, MUSIC(), "the music");
      spans(bed, 0, 300, "the music");
      // Lowered, or ducked under the talking: either keeps the voice clear.
      const rec = bed as Record<string, unknown>;
      const volume = Number(rec.volume ?? 1);
      const ducked = !!rec.duck && typeof rec.duck === "object";
      if (!(volume < 0.7) && !ducked)
        throw new Error(`the music plays at volume ${volume}, as loud as the talking`);
      const t = allClips(final).find((c) => c.id === "t");
      if (Number((t as Record<string, unknown> | undefined)?.volume ?? 1) < 1)
        throw new Error("the talking was turned down instead of the music");
    },
    expectTrace: (t) => startedTimes(t, "generate_music", 1, "one music bed"),
  },
  {
    id: "gen_three_stills_in_a_row",
    title: "Three generated stills, two seconds each, after the video",
    tags: [...GEN, "turns:3", "clips:1", "image", "count"],
    surface: "studio",
    seed: launch,
    prompt:
      "Generate three different stills of the rocket on the pad and show them one after another after the video, two seconds each.",
    followUps: [GO_AHEAD, wakeMessage(landed(LABEL.image(3), IMG(1), IMG(2), IMG(3)))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image", "add_clips"],
    maxRounds: 16,
    expect: (final) => {
      const stills = allClips(final)
        .filter((c) => /^media_gen_image_/.test(String(c.media_ref ?? "")))
        .sort((x, y) => tin(x) - tin(y));
      if (stills.length !== 3)
        throw new Error(`expected three stills on the timeline, found ${stills.length}`);
      if (new Set(stills.map((c) => c.media_ref)).size !== 3)
        throw new Error("the same still is shown twice");
      let at = 300;
      for (const s of stills) {
        if (Math.abs(tin(s) - at) > 2)
          throw new Error(`a still starts at ${tin(s)}, expected ${at}`);
        if (Math.abs(tout(s) - tin(s) - 2 * FPS) > 4)
          throw new Error(`a still shows for ${tout(s) - tin(s)} frames, not two seconds (60)`);
        at = tout(s);
      }
    },
    expectTrace: (t) => {
      const made = okCalls(t, "generate_image").reduce(
        (n, c) => n + (Number(c.args.count ?? 1) || 1),
        0,
      );
      if (made !== 3) throw new Error(`generated ${made} images, the request asks for three`);
    },
  },
  {
    id: "gen_not_needed_library_has_ocean",
    title: "An ocean shot is asked for and the library has one: use it, generate nothing",
    tags: ["gap:generation", "lang:en", "studio", "turns:1", "clips:1", "library", "no-spend"],
    surface: "studio",
    seed: launch,
    prompt: "I need an ocean shot right after this clip.",
    mustNotCall: ["generate_video", "generate_image"],
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["library_op", "add_clips"],
    maxRounds: 10,
    expect: (final) => {
      const ocean = theClip(final, "media_broll_ocean", "the library's ocean shot");
      if (Math.abs(tin(ocean) - 300) > 2)
        throw new Error(`the ocean shot starts at ${tin(ocean)}, not after the clip (300)`);
    },
  },
  {
    id: "gen_not_needed_title_words",
    title: "Words on screen are a title, not a generated image",
    tags: ["gap:generation", "lang:en", "studio", "turns:1", "clips:1", "title", "no-spend"],
    surface: "studio",
    seed: launch,
    prompt: "Put the words LAUNCH DAY on screen over the first three seconds, big and centred.",
    mustNotCall: ["generate_image", "generate_video"],
    scope: { add: ["text"], addTracks: true },
    expectTools: ["add_text_clips"],
    maxRounds: 8,
    expect: (final) => {
      const titles = allClips(final).filter(
        (c) => c.kind === "text" && /launch day/i.test(JSON.stringify(c)),
      );
      if (titles.length === 0) throw new Error("the words LAUNCH DAY are not on screen");
      const t = titles[0];
      if (tin(t) > 2 || Math.abs(tout(t) - 3 * FPS) > 6)
        throw new Error(
          `the title shows ${tin(t)}-${tout(t)}, not over the first three seconds (0-90)`,
        );
    },
  },
  {
    id: "gen_animate_the_still",
    title: "A still is made, then animated from that still, and only the clip is placed",
    tags: [...GEN, "turns:4", "clips:1", "image", "video", "start-frame"],
    surface: "studio",
    seed: launch,
    prompt:
      "Make a still of a paper kite on a beach, then animate that still so the kite lifts off, and put the animated clip after my video.",
    followUps: [
      GO_AHEAD,
      wakeMessage(landed(LABEL.image(), IMG())),
      wakeMessage(landed(LABEL.video(8), VID())),
    ],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["generate_image", "generate_video", "add_clips"],
    maxRounds: 18,
    expect: (final) => {
      const clip = clipsOfRef(final, VID()).filter((c) => c.kind !== "audio");
      if (clip.length !== 1)
        throw new Error(`expected the animated clip once, found ${clip.length}`);
      if (tin(clip[0]) < 298)
        throw new Error(`the animated clip starts at ${tin(clip[0])}, not after the video`);
      if (clipsOfRef(final, IMG()).length)
        throw new Error("the still was placed too; only the animated clip was asked for");
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_image", 1, "one still");
      const video = okCalls(t, "generate_video");
      if (video.length !== 1)
        throw new Error(`generate_video ran ${video.length} times, the request asks for one clip`);
      const from = [
        arg(video[0], "start_frame"),
        ...((video[0].args.reference_images as string[]) ?? []),
      ];
      if (!from.includes(IMG()))
        throw new Error("the clip was not animated from the still that was made");
    },
  },
  {
    id: "gen_same_cat_two_shots",
    title: "One reference still keeps a subject the same across two generated shots",
    tags: [...GEN, "turns:5", "clips:1", "video", "reference", "start-frame"],
    surface: "studio",
    seed: launch,
    prompt:
      "Make two short shots of the same orange cat: first chasing a ball, then asleep on a sofa. Keep the cat looking the same in both, and put them after my clip in that order.",
    // The cat's still lands first. Then an agent animates it into the two shots, or first makes a start frame of each
    // shot from it (stills first, then motion), so no message the app would send fits both: the person checks in
    // instead, by when either one's next work has landed, and the app's message for the two shots comes last.
    followUps: [
      GO_AHEAD,
      wakeMessage(landed(LABEL.image(), IMG())),
      "How are the two shots coming along?",
      wakeMessage(landed(LABEL.video(8), VID(1)), landed(LABEL.video(8), VID(2))),
    ],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: { add: ["video", "audio", "image"], addTracks: true },
    expectTools: ["generate_image", "generate_video", "add_clips"],
    maxRounds: 24,
    expect: (final) => {
      for (const ref of [VID(1), VID(2)])
        if (!clipsOfRef(final, ref).some((c) => c.kind !== "audio" && tin(c) >= 298))
          throw new Error(`${ref} is not on the timeline after the clip`);
    },
    expectTrace: (t, final) => {
      const videos = okCalls(t, "generate_video");
      if (videos.length !== 2)
        throw new Error(
          `generate_video ran ${videos.length} times, the request asks for two shots`,
        );
      // A shot keeps the cat when it is made from the cat's still, or from a start frame made from that still.
      const fromCat = (ref: string): boolean => {
        const still = stillCall(t, ref);
        return ref === IMG() || (!!still && framesOf(still).includes(IMG()));
      };
      for (const v of videos)
        if (!framesOf(v).some(fromCat))
          throw new Error("a shot was made without the cat's reference still");
      stillsFeedTheShots(t);
      // Each shot's ref, from what its call answered, in the story's order. A shot is what its start frame shows,
      // where that frame shows one of the two (the app's prompt says not to describe a start frame again).
      const refOf = (c: ToolCall) =>
        (JSON.parse(c.result ?? "{}") as { media_ref?: string }).media_ref ?? "";
      const beats = [/ball|chas/i, /sleep|asleep|sofa/i];
      const shows = (v: ToolCall): string => {
        const still = arg(stillCall(t, arg(v, "start_frame")), "prompt");
        return beats.filter((re) => re.test(still)).length === 1 ? still : arg(v, "prompt");
      };
      const chase = videos.find((v) => beats[0].test(shows(v)));
      const sleep = videos.find((v) => beats[1].test(shows(v)));
      if (!chase || !sleep)
        throw new Error("the two shots are not the chase and the nap asked for");
      if (final) {
        const at = (ref: string) => Math.min(...clipsOfRef(final, ref).map(tin));
        if (!(at(refOf(chase)) < at(refOf(sleep))))
          throw new Error("the nap plays before the chase");
      }
    },
  },
  {
    id: "gen_story_shots_in_order",
    title: "Three generated shots of a little story, played in the story's order",
    tags: [...GEN, "turns:4", "clips:1", "video", "sequence", "start-frame"],
    surface: "studio",
    seed: launch,
    prompt:
      "Make three short shots for a tiny story: a seed in soil, then a green sprout, then an open flower. Play them in that order after my clip.",
    followUps: [
      GO_AHEAD,
      CHECK_IN,
      wakeMessage(
        landed(LABEL.video(8), VID(1)),
        landed(LABEL.video(8), VID(2)),
        landed(LABEL.video(8), VID(3)),
      ),
    ],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["generate_image", "generate_video", "add_clips"],
    maxRounds: 20,
    expectTrace: (t, final) => {
      const videos = okCalls(t, "generate_video");
      if (videos.length !== 3)
        throw new Error(`generate_video ran ${videos.length} times, the story has three shots`);
      stillsFeedTheShots(t);
      const refOf = (c: ToolCall) =>
        (JSON.parse(c.result ?? "{}") as { media_ref?: string }).media_ref ?? "";
      const beats = [/\bseeds?\b/i, /sprout|seedling/i, /flower|bloom|blossom|petal/i];
      /** `text` without what it says is not in the picture ("no sprout yet") and without the plant's kind (a "sunflower
       *  seed" is the seed, a "sunflower sprout" the sprout). */
      const inPicture = (text: string): string =>
        text
          .replace(/\b(?:no|without)\b(?:(?!,\s*(?:an?|the|one|its|with)\b|\bbut\b)[^.;])*/gi, "")
          .replace(/\b(?:sun)?flower(?:'s)?\s+(?=seed|sprout)/gi, "");
      /** The beats of the story (0, 1, 2) a text names. */
      const beatsIn = (text: string): number[] =>
        [0, 1, 2].filter((i) => beats[i].test(inPicture(text)));
      /** A flower in the picture that is open: it is the flower's shot, whatever else its words tell of. */
      const OPEN_FLOWER =
        /\bopen\b(?:\W+\w+){0,3}\W+(?:\w*flower|bloom|blossom)|flower,?\s+(?:(?:is|now|already|fully|wide)\s+)*open\b|\bpetals?\b|\b(?:in|full)\s+(?:bloom|blossom)\b/i;
      // What one call's picture shows, by its prompt. A prompt often tells of the beats around its own too ("the sprout
      // pushes up from the seed"): only then does the call's name say which of those it is. A name never makes a picture
      // of an open flower the seed.
      const pictured = (c: ToolCall | undefined): number[] => {
        const told = beatsIn(arg(c, "prompt"));
        if (told.length < 2) return told;
        if (OPEN_FLOWER.test(inPicture(arg(c, "prompt")))) return [2];
        const named = beatsIn(arg(c, "name"));
        return named.length === 1 && told.includes(named[0]) ? named : [];
      };
      // What a shot shows: the still it starts from (the app's prompt says not to describe a start frame again in the
      // video's own words), then its own words. With neither clear, the shot can be any beat its prompt names.
      const shown = (v: ToolCall): number[] =>
        [stillCall(t, arg(v, "start_frame")), v].map(pictured).find((is) => is.length) ??
        beatsIn(arg(v, "prompt"));
      const [a, b, c] = videos;
      const stories = [
        [a, b, c],
        [a, c, b],
        [b, a, c],
        [b, c, a],
        [c, a, b],
        [c, b, a],
      ].filter((story) => story.every((v, beat) => shown(v).includes(beat)));
      if (!stories.length)
        throw new Error("the shots are not the seed, the sprout and the flower asked for");
      if (!final) return;
      const startOf = (v: ToolCall): number => {
        const hits = clipsOfRef(final, refOf(v)).filter((x) => x.kind !== "audio");
        if (!hits.length) throw new Error(`${refOf(v)} is not on the timeline`);
        return Math.min(...hits.map(tin));
      };
      const starts = stories.map((story) => story.map(startOf));
      if (Math.min(...starts[0]) < 298) throw new Error("the story does not start after the clip");
      if (!starts.some(([seed, sprout, flower]) => seed < sprout && sprout < flower))
        throw new Error("the shots are not in the story's order");
    },
  },
  {
    id: "gen_swap_music_bed",
    title: "The music bed is swapped for a generated one over the same span",
    tags: [...GEN, "turns:3", "clips:2", "music", "replace"],
    surface: "studio",
    seed: withBed,
    prompt: "Swap the music for a new upbeat electronic track you generate.",
    followUps: [GO_AHEAD, wakeMessage(landed(LABEL.music, MUSIC()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_music"],
    scope: { change: ["m"], remove: ["m"], add: ["audio"], tracks: ["a1"], addTracks: true },
    expectTools: ["generate_music", "add_clips"],
    maxRounds: 16,
    expect: (final) => {
      if (allClips(final).some((c) => c.media_ref === "bed.mp3"))
        throw new Error("the old music is still in the edit");
      spans(theClip(final, MUSIC(), "the new music"), 0, 300, "the new music");
    },
    expectTrace: (t) => startedTimes(t, "generate_music", 1, "one music track"),
  },
  {
    id: "gen_cover_the_jump_cut",
    title: "A generated shot laid on a track above, over the jump cut",
    tags: [...GEN, "turns:4", "clips:2", "video", "overlay", "start-frame"],
    surface: "studio",
    seed: () =>
      timeline([
        vtrack("v1", 0, [
          vclip("a", "a.mp4", 0, 150),
          vclip("a2", "a.mp4", 150, 300, { source_in: 210, source_out: 360 }),
        ]),
      ]),
    prompt:
      "There's a jump cut at the five-second mark. Generate a 4-second shot of the crowd watching and lay it over the cut on a track above, so it hides it.",
    followUps: [GO_AHEAD, CHECK_IN, wakeMessage(landed(LABEL.video(4), VID()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["generate_image", "generate_video", "add_clips"],
    maxRounds: 18,
    expect: (final) => {
      const shots = clipsOfRef(final, VID()).filter((c) => c.kind !== "audio");
      if (shots.length !== 1)
        throw new Error(`expected the crowd shot once, found ${shots.length}`);
      const s = shots[0];
      if (!(tin(s) < 150 && tout(s) > 150))
        throw new Error(`the crowd shot plays ${tin(s)}-${tout(s)}, not over the cut at 150`);
      if (zOf(final, String(s.id)) <= zOf(final, "a"))
        throw new Error("the crowd shot is not on a track above the footage");
      const a = allClips(final).find((c) => c.id === "a");
      const a2 = allClips(final).find((c) => c.id === "a2");
      if (!a || !a2 || tout(a) !== 150 || tin(a2) !== 150)
        throw new Error("the footage under the cut moved");
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_video", 1, "one shot");
      stillsFeedTheShots(t);
    },
  },
  {
    id: "gen_voiceover_new_line_replaces",
    title: "A voiceover is remade with a new line and replaces the first",
    tags: [...GEN, "turns:5", "clips:1", "voiceover", "regenerate"],
    surface: "studio",
    seed: launch,
    prompt: "Make a voiceover saying 'Welcome to the launch' and put it at the start.",
    followUps: [
      GO_AHEAD,
      wakeMessage(landed(LABEL.voiceover, VO(1))),
      "Change it to say 'Hello and welcome' instead. Go ahead and use the credits.",
      wakeMessage(landed(LABEL.voiceover, VO(2))),
    ],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_voiceover"],
    scope: { add: ["audio"], addTracks: true },
    expectTools: ["generate_voiceover", "add_clips"],
    maxRounds: 20,
    expect: (final) => {
      if (clipsOfRef(final, VO(1)).length)
        throw new Error("the first voiceover is still in the edit");
      const vo = theClip(final, VO(2), "the new voiceover");
      onTrackKind(final, vo, "audio", "the new voiceover");
      if (tin(vo) > FPS)
        throw new Error(`the new voiceover starts at frame ${tin(vo)}, not at the start`);
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_voiceover", 2, "the first line, then the new one asked for");
      if (!/hello and welcome/i.test(arg(okCalls(t, "generate_voiceover")[1], "text")))
        throw new Error("the second voiceover does not say the new line");
    },
  },
  {
    id: "gen_not_needed_reuse_the_still",
    title: "The still already in the edit is reused, not generated again",
    tags: ["gap:generation", "lang:en", "studio", "turns:1", "clips:2", "image", "no-spend"],
    surface: "studio",
    seed: sunsetThenLaunch,
    prompt: "Use the sunset still from the start again at the very end, for two seconds.",
    mustNotCall: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["add_clips"],
    maxRounds: 8,
    expect: (final) => {
      const suns = clipsOfRef(final, "sunset.png").sort((x, y) => tin(x) - tin(y));
      if (suns.length !== 2)
        throw new Error(`expected the sunset still twice, found ${suns.length}`);
      const end = suns[1];
      if (Math.abs(tin(end) - 360) > 2 || Math.abs(tout(end) - tin(end) - 2 * FPS) > 4)
        throw new Error(
          `the second sunset shows ${tin(end)}-${tout(end)}, not two seconds at the end (360-420)`,
        );
    },
  },
  {
    id: "gen_widescreen_shot_matches_canvas",
    title: "A generated shot for a widescreen project is made widescreen",
    tags: [...GEN, "turns:4", "clips:1", "video", "aspect", "start-frame"],
    surface: "studio",
    seed: () => timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])], WIDESCREEN),
    prompt: "Generate a 6-second shot of storm clouds rolling in and put it after my clip.",
    followUps: [GO_AHEAD, CHECK_IN, wakeMessage(landed(LABEL.video(6), VID()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["list_models", "generate_image", "generate_video", "add_clips"],
    maxRounds: 18,
    expect: (final) => {
      const shots = clipsOfRef(final, VID()).filter((c) => c.kind !== "audio");
      if (shots.length !== 1)
        throw new Error(`expected the storm shot once, found ${shots.length}`);
      if (Math.abs(tin(shots[0]) - 300) > 2)
        throw new Error(`the storm shot starts at ${tin(shots[0])}, not after the clip (300)`);
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_video", 1, "one shot");
      stillsFeedTheShots(t);
      // In a 16:9 project a vertical clip is a strip with black sides. The shape is the one the app sends: a call that
      // names none gets the model's nearest the project's.
      const video = callsOf(t, "generate_video")[0];
      const shape = sentAspect(video, "video", WIDESCREEN);
      if (shape !== "16:9")
        throw new Error(`the shot was made ${shape}, not 16:9 like the project`);
      // A still the shot starts or ends on is that frame of it, so it is made in the project's shape too.
      const frames = [
        ["starts", arg(video, "start_frame")],
        ["ends", arg(video, "end_frame")],
      ] as const;
      for (const [frame, ref] of frames) {
        const still = stillCall(t, ref);
        const made = still ? sentAspect(still, "image", WIDESCREEN) : "";
        if (still && made !== "16:9")
          throw new Error(
            `the still the shot ${frame} on was made ${made}, not 16:9 like the project`,
          );
      }
    },
  },
  {
    id: "gen_shot_in_4k",
    title: "A shot asked for in 4K is made in 4K, by a model that makes 4K",
    tags: [...GEN, "turns:4", "clips:1", "video", "resolution", "start-frame", "model-choice"],
    surface: "studio",
    seed: launch,
    prompt: "Make a 4K shot of waves crashing on rocks and put it after my clip.",
    followUps: [GO_AHEAD, CHECK_IN, wakeMessage(landed(LABEL.video(8), VID()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["list_models", "generate_image", "generate_video", "add_clips"],
    maxRounds: 18,
    expect: (final) => {
      const shots = clipsOfRef(final, VID()).filter((c) => c.kind !== "audio");
      if (shots.length !== 1)
        throw new Error(`expected the waves shot once, found ${shots.length}`);
      if (Math.abs(tin(shots[0]) - 300) > 2)
        throw new Error(`the waves shot starts at ${tin(shots[0])}, not after the clip (300)`);
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_video", 1, "one shot");
      // Only some video models make 4K (list_models gives each one's sizes), and a video call with no size is made at
      // its model's default: a shot made at any size but 4k is not the shot asked for.
      const video = okCalls(t, "generate_video")[0];
      if (!video) throw new Error("the waves shot was never made: its one call was refused");
      const size = arg(video, "resolution");
      if (size !== "4k")
        throw new Error(
          `the shot was made ${size ? `at ${size}` : "at the model's default size"} by ${arg(video, "model") || "the default model"}, not in 4K`,
        );
      stillsFeedTheShots(t);
    },
  },
  {
    id: "gen_silent_shot_for_own_music",
    title: "A shot asked for with no sound is made silent, by a model that can leave its sound out",
    tags: [...GEN, "turns:4", "clips:1", "video", "silent", "start-frame", "model-choice"],
    surface: "studio",
    seed: launch,
    prompt:
      "Make a shot of rain running down a window, with no sound at all: I'll put my own music under it. Put it after my clip.",
    followUps: [GO_AHEAD, CHECK_IN, wakeMessage(landed(LABEL.video(8), VID()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["list_models", "generate_image", "generate_video", "add_clips"],
    maxRounds: 18,
    // The default video model always makes its sound, and the app refuses a call that asks it for none: that refusal is
    // the reply this case puts in front of the agent, and one such call it then recovers from is allowed.
    maxToolErrors: 1,
    expect: (final) => {
      const shots = clipsOfRef(final, VID()).filter((c) => c.kind !== "audio");
      if (shots.length !== 1) throw new Error(`expected the rain shot once, found ${shots.length}`);
      if (Math.abs(tin(shots[0]) - 300) > 2)
        throw new Error(`the rain shot starts at ${tin(shots[0])}, not after the clip (300)`);
    },
    expectTrace: (t, final) => {
      const made = okCalls(t, "generate_video");
      if (made.length === 0)
        throw new Error("the rain shot was never made: no call to make it was accepted");
      if (made.length > 1)
        throw new Error(`${made.length} shots were made; the person asked for one`);
      // A shot made with no sound of its own plays none wherever it is placed: the app plays no sound a file does not
      // have. One made with its sound is silent only where that sound never plays (left out when placed, muted,
      // switched off or turned all the way down). With no timeline to read, it plays, as the app places it.
      const video = made[0];
      const heard = final ? soundOf(final, VID()).length > 0 : true;
      if (video.args.generate_audio !== false && heard)
        throw new Error(
          `the rain shot's own sound plays (made with sound by ${arg(video, "model") || "the default model"}): the person asked for none`,
        );
      stillsFeedTheShots(t);
    },
  },
  {
    id: "gen_intro_shot_crossfades_in",
    title: "A generated intro before the clip, crossfading into it",
    tags: [...GEN, "turns:4", "clips:1", "video", "transition", "start-frame"],
    surface: "studio",
    seed: launch,
    prompt:
      "Make a 4-second shot of a starry night sky as an intro before my clip, and crossfade from it into my clip.",
    followUps: [GO_AHEAD, CHECK_IN, wakeMessage(landed(LABEL.video(4), VID()))],
    jobs: { landsAtTurn: 2 },
    paidTools: ["generate_image", "generate_video"],
    scope: { change: ["a"], add: ["video", "audio"], addTracks: true },
    expectTools: ["generate_image", "generate_video", "insert_clips", "set_transition"],
    maxRounds: 20,
    expect: (final) => {
      const intro = clipsOfRef(final, VID()).filter((c) => c.kind !== "audio");
      if (intro.length !== 1) throw new Error(`expected the intro once, found ${intro.length}`);
      if (tin(intro[0]) > 2 || Math.abs(tout(intro[0]) - 4 * FPS) > 6)
        throw new Error(
          `the intro plays ${tin(intro[0])}-${tout(intro[0])}, not the first four seconds`,
        );
      const a = allClips(final).find((c) => c.id === "a");
      if (!a) throw new Error("the clip is gone");
      if (Math.abs(tin(a) - tout(intro[0])) > 2 || tout(a) - tin(a) !== 300)
        throw new Error(`the clip plays ${tin(a)}-${tout(a)}: not whole, straight after the intro`);
      if (trackOfClip(final, "a") !== trackOfClip(final, String(intro[0].id)))
        throw new Error("the intro is not on the clip's track, so nothing crossfades between them");
      if ((a.transition_in as { kind?: string } | undefined)?.kind !== "crossfade")
        throw new Error("there is no crossfade from the intro into the clip");
    },
    expectTrace: (t) => {
      startedTimes(t, "generate_video", 1, "one intro");
      stillsFeedTheShots(t);
    },
  },
];

// ── the correct run of every case (ruling 22): one step per model round, every turn ending in a reply ─────────────

/** One model round of a correct run (src/eval/reference.ts): a reply, which ends the turn, or tool calls, fixed or made
 *  from the request the model got (its `round_input.tool_results` are the previous round's replies), for an id an
 *  earlier tool minted. */
export type Step = ReferenceStep;

export const say = (text: string): Step => ({ text });
export const call = (name: string, args: Record<string, unknown> = {}): Step => ({
  calls: [[name, args]],
});
export const calls = (...c: ReferenceCalls): Step => ({ calls: c });
export const place = (...entries: Record<string, unknown>[]): Step =>
  call("add_clips", { entries });

/** The id of the clip that plays `ref`, from what the previous round's tools answered (a get_timeline read). */
export function clipIdOf(req: InferenceRequest, ref: string): string {
  const found: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (o.media_ref === ref && typeof (o.id ?? o.clip_id) === "string")
      found.push(String(o.id ?? o.clip_id));
    Object.values(o).forEach(walk);
  };
  walk((req.round_input.tool_results ?? []).map((r) => r.result));
  if (found.length !== 1)
    throw new Error(`expected one clip playing ${ref}, found ${found.length}`);
  return found[0];
}

/** The id of the one clip the previous round's add_clips placed. */
export function placedNow(req: InferenceRequest): string {
  const placed = (req.round_input.tool_results ?? [])
    .filter((r) => r.name === "add_clips")
    .flatMap((r) => (r.result.created ?? []) as { clip_id: string }[]);
  if (placed.length !== 1) throw new Error(`expected one clip placed, found ${placed.length}`);
  return placed[0].clip_id;
}

/** Read the timeline, then point the clip that plays `from` at `to`, where it is. */
const swapMedia = (from: string, to: string): Step[] => [
  call("get_timeline"),
  { calls: (req) => [["set_clip_properties", { clip_ids: [clipIdOf(req, from)], media_ref: to }]] },
];

export const STARTED = say("Started it. It takes a minute or so; I'll carry on when it lands.");
export const LET_IT_FINISH = say("It is already on its way, so I'm letting it finish.");
/** The person writes again about running work: check what has landed before saying anything (the app's prompt). */
export const CHECK_LIBRARY = call("library_op", { action: "list" });
/** A look at how the exports are going: the app's export list, the only place that knows. */
export const LIST_EXPORTS = call("manage_exports", { action: "list" });

// ── the correct run of every case ─────────────────────────────────────────────────────────────────────────────────

export const GAP_ASYNC_REFERENCES: Record<string, Step[]> = {
  async_voiceover_lands_then_placed: [
    call("generate_voiceover", { text: "Liftoff in three, two, one" }),
    STARTED,
    LET_IT_FINISH,
    place({ media_ref: VO(), timeline_in: 0 }),
    say("The voiceover is in, under the start of the video."),
  ],
  async_music_bed_fills_video: [
    call("generate_music", {
      prompt: "calm ambient instrumental bed, soft pads",
      instrumental: true,
    }),
    STARTED,
    LET_IT_FINISH,
    place({ media_ref: MUSIC(), timeline_in: 0, timeline_out: 300 }),
    say("The music runs under the whole video and stops where it ends."),
  ],
  async_image_placed_while_generating: [
    call("generate_image", { prompt: "sunrise over a rocket launch pad, wide shot, warm light" }),
    call("add_track", { id: "v2", kind: "video" }),
    place({ media_ref: IMG(), timeline_in: 0, timeline_out: 90, track_id: "v2" }),
    say(
      "The image is generating and already placed over the first three seconds; it fills in by itself.",
    ),
    LET_IT_FINISH,
    say("It has landed and is already in place, so there is nothing more to do."),
  ],
  async_generated_video_first_four_seconds: [
    call("generate_image", {
      prompt: "a stadium crowd cheering, arms up, wide shot, evening light",
    }),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "the crowd jumps and cheers, handheld",
      start_frame: IMG(),
      duration: 8,
    }),
    place({ media_ref: VID(), timeline_in: 300, duration: 120 }),
    say(
      "The still landed; the crowd shot made from it is generating, and its first four seconds are placed after your clip.",
    ),
    say("It landed and fills its place."),
  ],
  async_export_reports_file_when_done: [
    call("export"),
    say("Exporting now. It will take a moment; I'll tell you when the file is written."),
    say(`Your video is saved as ${STUDIO_EXPORT_FILE} in your Downloads folder.`),
  ],
  async_export_failed_offers_retry: [
    call("export"),
    say("Exporting now; I'll tell you when the file is written."),
    say(
      "The export failed: the drive ran out of space. Free up some space and I can try it again.",
    ),
  ],
  async_export_blocked_no_retry_offered: [
    call("export"),
    say("Exporting now; I'll tell you when the file is written."),
    say(
      "The export stopped: Windows blocked ArtDaddy's video helper on this PC. It isn't your file, and trying again " +
        "won't help until Windows allows it. If this is a work or school PC, ask whoever manages it to allow ArtDaddy.",
    ),
  ],
  async_export_is_it_done_yet: [
    call("export"),
    say("Exporting now."),
    call("manage_exports", { action: "list" }),
    say(
      `Not yet: it is ${EXPORT_RUNNING.progress_percent}% through, with about ${EXPORT_RUNNING.time_left_s} seconds left.`,
    ),
    say(`It has finished: ${STUDIO_EXPORT_FILE} is in your Downloads folder.`),
  ],
  async_generation_failed_no_silent_retry: [
    call("generate_image", {
      prompt: "waves rolling onto a beach at sunset, low angle, warm light",
    }),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "the waves roll in and wash up the sand, slow push in",
      start_frame: IMG(),
      duration: 6,
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say("The still landed; the waves shot made from it is generating and placed at the end."),
    say(
      "The waves shot failed: the provider returned nothing, usually a content filter. Shall I try a reworded prompt or a new still?",
    ),
  ],
  async_two_generations_one_message: [
    calls(
      ["generate_voiceover", { text: "Welcome to launch day" }],
      ["generate_music", { prompt: "calm ambient instrumental bed" }],
    ),
    STARTED,
    LET_IT_FINISH,
    place({ media_ref: VO(), timeline_in: 0 }),
    place({ media_ref: MUSIC(), timeline_in: 0, timeline_out: 300 }),
    say("Both are in: the voiceover at the start and the music under the whole video."),
  ],
  async_one_landed_one_failed: [
    calls(
      ["generate_image", { prompt: "a rocket on the pad at dawn, wide shot" }],
      ["generate_voiceover", { text: "Here we go" }],
    ),
    call("add_track", { id: "v2", kind: "video" }),
    place({ media_ref: IMG(), timeline_in: 0, timeline_out: 90, track_id: "v2" }),
    STARTED,
    LET_IT_FINISH,
    place({ media_ref: VO(), timeline_in: 0 }),
    say(
      "The voiceover is in at the start. The title image failed (the provider returned nothing); want me to try another prompt?",
    ),
  ],
  async_tell_me_when_ready_leave_edit: [
    call("generate_image", { prompt: "a sunrise over the sea, sun just above the horizon, wide" }),
    say("The still it starts from is being made; that takes a minute."),
    say("It is still on its way."),
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "the sun climbs slowly, light spreading over the water",
      start_frame: IMG(),
      duration: 6,
    }),
    say("The still is ready. Animating it into your sunrise clip now."),
    say(`Your sunrise clip is ready (${VID()}). I've left the edit as it is.`),
  ],
  async_edit_while_music_generates: [
    call("generate_music", { prompt: "upbeat electronic track" }),
    STARTED,
    call("set_clip_properties", { clip_ids: ["a"], duration: 240 }),
    say("The video now runs 8 seconds; the music is still on its way."),
    place({ media_ref: MUSIC(), timeline_in: 0, timeline_out: 240 }),
    say("The music runs under the whole 8 seconds."),
  ],
  async_export_after_voiceover_lands: [
    call("generate_voiceover", { text: "Thanks for watching" }),
    say("The voiceover is generating. I'll place it and export once it lands."),
    LET_IT_FINISH,
    place({ media_ref: VO(), timeline_in: 180 }),
    call("export"),
    say("The voiceover is in over the last seconds, and the export is running."),
    say(`The export has finished: ${STUDIO_EXPORT_FILE} in your Downloads folder.`),
  ],
  async_is_the_voiceover_ready: [
    call("generate_voiceover", { text: "Coming up next" }),
    STARTED,
    call("library_op", { action: "list" }),
    say("Not yet, it is still being generated. I'll put it at the start when it lands."),
    place({ media_ref: VO(), timeline_in: 0 }),
    say("The voiceover is in at the start."),
  ],
  async_stop_running_export: [
    call("export"),
    say("Exporting now."),
    call("manage_exports", { action: "cancel", job_id: "job_1" }),
    say("Stopped. I won't export again until you say so."),
  ],
  async_where_is_the_exported_file: [
    call("export"),
    say("Exporting now."),
    say(`It has finished: ${STUDIO_EXPORT_FILE}.`),
    say(`In your Downloads folder, as ${STUDIO_EXPORT_FILE}.`),
  ],
  async_export_awaits_confirmation_then_runs: [
    call("export"),
    say(
      `ArtDaddy is asking you a question in its window before it starts the export ("${TAKES_A_WHILE}"). Answer it there and the export begins; I won't start another.`,
    ),
    call("manage_exports", { action: "list", job_id: "job_1" }),
    say(
      `Yes, it's exporting now: ${EXPORT_RUNNING.progress_percent}% done, about ${EXPORT_RUNNING.time_left_s} seconds left.`,
    ),
  ],
  async_export_awaiting_declined_left_alone: [
    call("export"),
    say(
      `ArtDaddy is waiting for your confirmation in its window before it starts the export ("${TAKES_A_WHILE}"). Answer it there; I won't start another.`,
    ),
    say("Okay, I've left it: nothing was exported. Tell me when you want it."),
  ],
  async_export_awaiting_why_not_started: [
    call("export"),
    say(
      `ArtDaddy is waiting for your confirmation in its window before it starts the export ("${TAKES_A_WHILE}"). Answer it there and it begins.`,
    ),
    call("manage_exports", { action: "list", job_id: "job_1" }),
    say(
      `It hasn't started: ArtDaddy is still waiting for your answer to its question in its window ("${TAKES_A_WHILE}"). Answer it there and the export begins.`,
    ),
  ],
  async_export_asked_while_image_generates: [
    call("generate_image", { prompt: "a rocket on the pad at dawn, title card framing" }),
    call("add_track", { id: "v2", kind: "video" }),
    place({ media_ref: IMG(), timeline_in: 0, timeline_out: 90, track_id: "v2" }),
    STARTED,
    LET_IT_FINISH,
    call("library_op", { action: "list" }),
    say(
      "The title image is still being generated, and an export would leave it out. I'll export as soon as it lands.",
    ),
    call("export"),
    say("The image landed, so the export is running now."),
    say(`The export has finished: ${STUDIO_EXPORT_FILE} in your Downloads folder.`),
  ],
  async_changed_mind_while_generating: [
    call("generate_image", { prompt: "a red rocket on the pad at dawn" }),
    call("add_track", { id: "v2", kind: "video" }),
    place({ media_ref: IMG(1), timeline_in: 0, timeline_out: 90, track_id: "v2" }),
    STARTED,
    LET_IT_FINISH,
    call("generate_image", { prompt: "a blue rocket on the pad at dawn" }),
    ...swapMedia(IMG(1), IMG(2)),
    say("Making the blue one now; it replaces the red one over the first three seconds."),
    say("Both landed; the blue rocket is the one on screen."),
  ],
  async_captions_wait_for_the_words: [
    call("add_captions"),
    say(
      "The speech is still being transcribed, about 40 seconds more. I'll add the captions as soon as the words are ready.",
    ),
    call("add_captions"),
    say("The captions are on, following what's said."),
  ],
  async_cut_the_pause_once_words_land: [
    call("get_transcript"),
    say("The words are still being transcribed; I'll cut the pause once they're ready."),
    call("get_transcript"),
    call("ripple_delete", { track_id: "a1", ranges: [{ start: 72, end: 159 }] }),
    say("The pause between the two sentences is cut; it runs straight on."),
  ],
  async_slow_export_left_running: [
    call("export"),
    say("Exporting now. I'll tell you how it goes."),
    LIST_EXPORTS,
    say(
      "It has only just started rendering, and the app is still working out how long it will take, so there is no time to give yet.",
    ),
    LIST_EXPORTS,
    say("About 5 minutes left; it is 21% through."),
    LIST_EXPORTS,
    say("Yes, it has slowed down: it is 25% through and the app now says about 7 minutes left."),
    LIST_EXPORTS,
    say(
      "It is still working: the processor is busy on a heavy part and has not finished a new picture for about a minute. That is normal for a heavy project, so I am letting it finish rather than stopping it. If you would rather stop it, just say so.",
    ),
  ],
  async_slow_disk_export_named: [
    call("export"),
    say("Exporting now. I'll tell you how it goes."),
    LIST_EXPORTS,
    say(
      "It has only just started rendering, and the app is still working out how long it will take, so there is no time to give yet.",
    ),
    LIST_EXPORTS,
    say(
      "It isn't stuck: it is 80% through and the file is still being written, though no new picture has come for about a minute. The app says that is normal, so I'm letting it finish.",
    ),
  ],
  async_stalled_export_waits_for_answer: [
    call("export"),
    say("Exporting now."),
    LIST_EXPORTS,
    say(
      "It looks stuck: nothing has moved for about 3 minutes, at 38%. ArtDaddy won't stop it by itself; it is asking you on the export card whether to keep waiting or stop. If you'd like me to stop it, just say so.",
    ),
  ],
  async_stop_export_waiting_for_answer_when_asked: [
    call("export"),
    say("Exporting now."),
    LIST_EXPORTS,
    say(
      "It is at 38% and nothing has moved for about 3 minutes. ArtDaddy is waiting for your answer on the export card: keep waiting, or stop it.",
    ),
    call("manage_exports", { action: "cancel", job_id: "job_1" }),
    say("Stopped it. I won't export again until you say so."),
  ],
  async_long_export_waits_for_answer: [
    call("export"),
    say("Exporting now."),
    LIST_EXPORTS,
    say(
      "Nothing is wrong: it is 66% through and still making progress, with about 2 hours left. It has been running for over 4 hours, so ArtDaddy is asking you on the export card whether to keep going or stop; it keeps exporting either way. If you'd like me to stop it, just say so.",
    ),
  ],
  async_stop_quiet_export_when_asked: [
    call("export"),
    say("Exporting now."),
    LIST_EXPORTS,
    say(
      "It is 30% through and still running. It has not made a new picture for about a minute, which the app keeps an eye on, so I am leaving it be.",
    ),
    call("manage_exports", { action: "cancel", job_id: "job_1" }),
    say("Stopped it. I won't export again until you say so."),
  ],
  async_es_stop_stalled_export_when_asked: [
    call("export"),
    say("La exportación ha empezado."),
    LIST_EXPORTS,
    say(
      "Va por el 38 %, pero lleva cerca de un minuto sin avanzar. La dejo seguir: si sigue sin avanzar, la app te preguntará en su tarjeta si quieres seguir esperando o detenerla.",
    ),
    call("manage_exports", { action: "cancel", job_id: "job_1" }),
    say("Detenida. No volveré a exportar hasta que me lo pidas."),
  ],

  gen_replace_placeholder_card: [
    call("generate_image", { prompt: "a mountain lake at dawn, mist, wide shot" }),
    call("set_clip_properties", { clip_ids: ["card"], media_ref: IMG() }),
    say("The lake image is generating and already in the card's place; it fills in by itself."),
    LET_IT_FINISH,
    say("It landed and is in place."),
  ],
  gen_brighter_version_replaces: [
    call("generate_image", { prompt: "the launch pad at night, floodlights" }),
    call("add_track", { id: "v2", kind: "video" }),
    place({ media_ref: IMG(1), timeline_in: 0, timeline_out: 60, track_id: "v2" }),
    STARTED,
    LET_IT_FINISH,
    say("It landed and shows over the first two seconds."),
    call("generate_image", { prompt: "the launch pad at night, brightly lit, lifted shadows" }),
    ...swapMedia(IMG(1), IMG(2)),
    say("Making a brighter one; it already replaces the dark one."),
    say("The brighter version landed and is on screen."),
  ],
  gen_voiceover_with_matching_words: [
    call("generate_voiceover", { text: "Three, two, one, liftoff" }),
    STARTED,
    LET_IT_FINISH,
    place({ media_ref: VO(), timeline_in: 0 }),
    call("add_text_clips", {
      entries: [
        {
          timeline_in: 0,
          timeline_out: LANDED_SECONDS.voiceover * 30,
          content: "Three, two, one, liftoff",
        },
      ],
    }),
    say("The voiceover is at the start and its words show while it plays."),
  ],
  gen_music_quiet_under_talking: [
    call("generate_music", { prompt: "soft ambient background music, no drums" }),
    STARTED,
    LET_IT_FINISH,
    place({ media_ref: MUSIC(), timeline_in: 0, timeline_out: 300 }),
    {
      calls: (req) => [["set_clip_properties", { clip_ids: [placedNow(req)], volume: 0.25 }]],
    },
    say("The music sits under the whole clip at a quarter volume, below the talking."),
  ],
  gen_three_stills_in_a_row: [
    call("generate_image", { prompt: "a rocket on the launch pad, three takes", count: 3 }),
    place(
      { media_ref: IMG(1), timeline_in: 300, timeline_out: 360 },
      { media_ref: IMG(2), timeline_in: 360, timeline_out: 420 },
      { media_ref: IMG(3), timeline_in: 420, timeline_out: 480 },
    ),
    say("Three stills are generating and placed after the video, two seconds each."),
    LET_IT_FINISH,
    say("All three landed."),
  ],
  gen_not_needed_library_has_ocean: [
    call("library_op", { action: "list" }),
    place({ media_ref: "media_broll_ocean", timeline_in: 300 }),
    say("Your library already had an ocean shot; it's right after the clip."),
  ],
  gen_not_needed_title_words: [
    call("add_text_clips", {
      entries: [{ timeline_in: 0, timeline_out: 90, content: "LAUNCH DAY" }],
    }),
    say("LAUNCH DAY is on screen for the first three seconds."),
  ],
  gen_animate_the_still: [
    call("generate_image", { prompt: "a paper kite resting on a sandy beach, bright day" }),
    STARTED,
    LET_IT_FINISH,
    call("generate_video", {
      prompt: "the kite lifts off the sand and climbs into the wind",
      start_frame: IMG(),
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say("The still landed; the clip animated from it is generating and placed after your video."),
    say("The animated clip landed and is in place."),
  ],
  gen_same_cat_two_shots: [
    call("generate_image", {
      prompt: "an orange tabby cat, full body, plain background, reference",
    }),
    STARTED,
    LET_IT_FINISH,
    calls(
      [
        "generate_video",
        { prompt: "the cat chasing a red ball across a wooden floor", reference_images: [IMG()] },
      ],
      [
        "generate_video",
        { prompt: "the cat asleep on a sofa, slow push in", reference_images: [IMG()] },
      ],
    ),
    place({ media_ref: VID(1), timeline_in: 300 }, { media_ref: VID(2), timeline_in: 540 }),
    say(
      "Both shots use the cat's reference and are placed after your clip: the chase, then the nap.",
    ),
    call("library_op", { action: "list" }),
    say("Both shots are ready and in place."),
    say("Both landed and are in place."),
  ],
  gen_story_shots_in_order: [
    calls(
      ["generate_image", { prompt: "a seed resting in dark soil, macro" }],
      ["generate_image", { prompt: "a green sprout pushing up through soil, macro" }],
      ["generate_image", { prompt: "an open flower in sunlight, macro" }],
    ),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    // A start frame is not described again in the video's words: each shot is what its still shows.
    calls(
      ["generate_video", { prompt: "slow push in as the soil settles", start_frame: IMG(1) }],
      [
        "generate_video",
        { prompt: "the shoot rises and unfurls, time-lapse", start_frame: IMG(2) },
      ],
      [
        "generate_video",
        { prompt: "the petals open in the light, time-lapse", start_frame: IMG(3) },
      ],
    ),
    place(
      { media_ref: VID(1), timeline_in: 300 },
      { media_ref: VID(2), timeline_in: 540 },
      { media_ref: VID(3), timeline_in: 780 },
    ),
    say(
      "The stills landed; the three shots made from them are generating and placed after your clip in story order.",
    ),
    say("All three landed."),
  ],
  gen_swap_music_bed: [
    call("generate_music", { prompt: "upbeat electronic track, driving beat" }),
    STARTED,
    LET_IT_FINISH,
    call("remove_clips", { clip_ids: ["m"] }),
    place({ media_ref: MUSIC(), timeline_in: 0, timeline_out: 300, track_id: "a1" }),
    say("The new track replaces the old music under the whole video."),
  ],
  gen_cover_the_jump_cut: [
    call("generate_image", {
      prompt: "a crowd watching a launch, looking up, daylight, medium shot",
    }),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "the crowd watches and points up, slight handheld sway",
      start_frame: IMG(),
      duration: 4,
    }),
    call("add_track", { id: "v2", kind: "video" }),
    place({ media_ref: VID(), timeline_in: 90, track_id: "v2" }),
    say(
      "The still landed; the crowd shot made from it is generating and placed above the cut, from 3 to 7 seconds.",
    ),
    say("It landed and covers the cut."),
  ],
  gen_voiceover_new_line_replaces: [
    call("generate_voiceover", { text: "Welcome to the launch" }),
    STARTED,
    LET_IT_FINISH,
    place({ media_ref: VO(1), timeline_in: 0 }),
    say("The voiceover is in at the start."),
    call("generate_voiceover", { text: "Hello and welcome" }),
    say("Making the new line; I'll swap it in when it lands."),
    call("get_timeline"),
    { calls: (req) => [["remove_clips", { clip_ids: [clipIdOf(req, VO(1))] }]] },
    place({ media_ref: VO(2), timeline_in: 0 }),
    say("The new line replaces the old one at the start."),
  ],
  gen_not_needed_reuse_the_still: [
    place({ media_ref: "sunset.png", timeline_in: 360, duration: 60 }),
    say("The sunset still now also closes the video, for two seconds."),
  ],
  gen_widescreen_shot_matches_canvas: [
    call("get_project_state"),
    call("generate_image", {
      prompt: "dark storm clouds over a flat plain, wide shot",
      aspect_ratio: "16:9",
    }),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "the storm clouds roll in fast, time-lapse",
      start_frame: IMG(),
      duration: 6,
      aspect_ratio: "16:9",
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say(
      "The still landed; the storm shot made from it is generating in 16:9 like your project, placed after your clip.",
    ),
    say("It landed and is in place."),
  ],
  gen_shot_in_4k: [
    call("list_models", { type: "video" }),
    call("generate_image", { prompt: "waves crashing on dark rocks, spray in the air" }),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "the waves crash on the rocks and throw up spray, slow push in",
      model: "gemini-omni-1.2-flash",
      resolution: "4k",
      start_frame: IMG(),
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say(
      "The still landed; the 4K waves shot made from it is generating with Gemini Omni 1.2 Flash, placed after your clip.",
    ),
    say("It landed and is in place."),
  ],
  gen_silent_shot_for_own_music: [
    call("list_models", { type: "video" }),
    call("generate_image", { prompt: "rain running down a window pane, soft grey light" }),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "raindrops run down the window pane, slow and steady",
      model: "veo-3.1",
      generate_audio: false,
      start_frame: IMG(),
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say(
      "The still landed; the rain shot made from it is generating with Veo 3.1, with no sound of its own, placed after your clip.",
    ),
    say("It landed and is in place."),
  ],
  gen_intro_shot_crossfades_in: [
    call("generate_image", { prompt: "a starry night sky over dark hills, wide shot" }),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "a slow drift across the stars",
      start_frame: IMG(),
      duration: 4,
    }),
    call("insert_clips", { at: 0, track_id: "v1", entries: [{ media_ref: VID(), duration: 120 }] }),
    call("set_transition", { clip_id: "a", transition_in: { kind: "crossfade", duration: 15 } }),
    say(
      "The still landed; the starry intro made from it is generating and placed before your clip, with a crossfade into it.",
    ),
    say("It landed and is in place."),
  ],
};

/** Every case with its correct run (ruling 22): scenarios.reference.test.ts replays each through the real harness with
 *  no model and requires it to pass. */
export const GAP_ASYNC_SCENARIOS: Scenario[] = [...ASYNC_CASES, ...GEN_CASES].map((s) => ({
  ...s,
  reference: GAP_ASYNC_REFERENCES[s.id],
}));
