// The approval card a chat was waiting on when it was put down (the app or the project closed), kept beside the
// transcript so the card is there again when the chat is reopened (art-daddy/backlog#738). The card is the one part of a
// turn that lived only in memory: the calls it asks about have not run, so the transcript holds nothing of them, and a
// reopened chat could only say that its reply was cut short.
//
// The record comes back from disk, so it is trusted only in its exact shape (isWaitingApproval), only in the build and
// the project that wrote it, only while its turn is still the chat's last and has not moved on (waitingFate), and only
// while the media its calls name is still there (waitingMediaPresent). Anything else fails closed: the card is not shown,
// nothing runs, nothing is charged, and the chat says so in one sentence.
import type { PendingApproval, TranscriptPart } from "../api/types";
import type { ToolResultItem } from "../agent/types";
import { catalogIdentity } from "../contract";
import { findClip } from "../timeline/helpers";
import type { Timeline } from "../timeline/model";
import { imageReferences, videoReferences } from "../tools/genModels";
import type { ProjectStoreAccess } from "../tools/store";
import type { Turn } from "./chatTranscript";

export interface WaitingApproval {
  v: 1;
  /** The app build and tool catalog that asked: another may read a call differently, so it runs none it did not ask. */
  build: string;
  project: string;
  /** The turn that waits, the chat's last. */
  turn: string;
  /** The model round the calls came from: their outputs go back marked with it. */
  round: number;
  /** The round's calls that have not run, in the order the model asked for them. */
  calls: PendingApproval[];
  /** The calls the card asks about. The others need no answer and run with them. */
  asked: string[];
  /** The outputs of the round's calls that already ran, owed to the model with the rest. */
  results: ToolResultItem[];
}

/** What the chat says when a card cannot be brought back. */
export const APPROVAL_LOST_TEXT =
  "The step that was waiting for your OK could not be brought back, so it did not run and nothing was charged for it.";

export const approvalLostNotice = (): TranscriptPart => ({
  kind: "notice",
  code: "approval_lost",
  text: APPROVAL_LOST_TEXT,
});

/** This build, as a record names it: empty when the build cannot say, and then no record is ever trusted. */
export function currentBuild(): string {
  const release = typeof __ARTDADDY_RELEASE__ === "string" ? __ARTDADDY_RELEASE__ : "";
  return release ? `${release} ${catalogIdentity()}` : "";
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const unique = (ids: readonly string[]) => new Set(ids).size === ids.length;

function isCall(v: unknown): v is PendingApproval {
  return (
    isObject(v) &&
    isId(v.call_id) &&
    isId(v.name) &&
    isObject(v.arguments) &&
    typeof v.rationale === "string" &&
    Array.isArray(v.reasoning_summary) &&
    v.reasoning_summary.every((s) => typeof s === "string")
  );
}

function isResult(v: unknown): v is ToolResultItem {
  return isObject(v) && isId(v.call_id) && typeof v.name === "string" && isObject(v.result);
}

/** A record read from disk is trusted only in this shape; anything else is no record. */
export function isWaitingApproval(v: unknown): v is WaitingApproval {
  if (!isObject(v) || v.v !== 1) return false;
  if (typeof v.build !== "string" || !isId(v.project) || !isId(v.turn)) return false;
  if (typeof v.round !== "number" || !Number.isSafeInteger(v.round) || v.round < 1) return false;
  const { calls, asked, results } = v;
  if (!Array.isArray(calls) || !calls.length || !calls.every(isCall)) return false;
  if (!Array.isArray(asked) || !asked.length || !asked.every(isId)) return false;
  if (!Array.isArray(results) || !results.every(isResult)) return false;
  const ids = calls.map((c) => c.call_id);
  const known = new Set(ids);
  const answered = results.map((r) => r.call_id);
  return (
    unique(ids) &&
    unique(asked) &&
    asked.every((id) => known.has(id)) &&
    unique(answered) &&
    answered.every((id) => !known.has(id))
  );
}

/** The record of a card the runner just put up (its `awaiting_approval` event), or null when the event does not say
 *  enough to bring the card back. A copy: nothing the runner does later changes it. */
export function waitingRecord(
  data: Record<string, unknown>,
  at: { build: string; project: string; turn: string },
): WaitingApproval | null {
  const asked = Array.isArray(data.calls)
    ? data.calls.map((c) => (isObject(c) ? c.call_id : undefined))
    : undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(
      JSON.stringify({
        v: 1,
        ...at,
        round: data.round,
        calls: data.batch,
        asked,
        results: data.results,
      }),
    );
  } catch {
    return null;
  }
  return isWaitingApproval(rec) ? rec : null;
}

/** The calls the card asks about, in the order the model asked for them. */
export function askedCalls(rec: WaitingApproval): PendingApproval[] {
  const asked = new Set(rec.asked);
  return rec.calls.filter((c) => asked.has(c.call_id));
}

/** What a reopened chat does with a record: bring the card back, say it could not ("lost": another build or another
 *  project wrote it), or drop it without a word because its turn has moved on (another message, an undo, or its calls
 *  were answered after all). */
export function waitingFate(
  rec: WaitingApproval,
  turns: readonly Turn[],
  projectId: string | null,
  build: string = currentBuild(),
): "restore" | "lost" | "drop" {
  const last = turns[turns.length - 1];
  if (!last || last.id !== rec.turn || last.undone || last.status !== "interrupted") return "drop";
  const ids = new Set(rec.calls.map((c) => c.call_id));
  const answered = last.parts.some(
    (p) => (p.kind === "tool_call" || p.kind === "tool_result") && ids.has(String(p.call_id ?? "")),
  );
  if (answered) return "drop";
  if (!build || rec.build !== build || !projectId || rec.project !== projectId) return "lost";
  return "restore";
}

// The video tools' own test for a link (tools/video.ts): a link is refused there, never looked up.
const isLink = (s: string) => /(?:youtube\.com|youtu\.be)/i.test(s) || /^https?:\/\//i.test(s);

type RefStore = Pick<ProjectStoreAccess, "resolveMediaRef" | "resolveRef">;

async function allFound(store: RefStore, refs: readonly string[]): Promise<boolean> {
  for (const ref of refs) if (!(await store.resolveMediaRef(ref))) return false;
  return true;
}

/** Whether one call's media is there, read from its arguments the way its tool reads them (tools/video.ts and
 *  tools/generation.ts). Only the paid tools that read library media are looked at. */
async function mediaPresent(
  store: RefStore,
  call: PendingApproval,
  timeline: () => Promise<Timeline>,
): Promise<boolean> {
  const args = call.arguments;
  switch (call.name) {
    case "video_ask":
    case "video_find_moment": {
      const mediaRef = String(args.media_ref ?? "");
      const clipId = args.clip_id != null ? String(args.clip_id) : "";
      if (mediaRef && isLink(mediaRef)) return false;
      if (clipId) {
        const source = String(findClip(await timeline(), clipId)?.[1].media_ref ?? "").trim();
        return Boolean(source) && Boolean(await store.resolveRef(source));
      }
      return Boolean(mediaRef) && Boolean(await store.resolveMediaRef(mediaRef));
    }
    case "generate_image": {
      const refs = imageReferences(args.reference_images);
      return refs !== null && (await allFound(store, refs));
    }
    case "generate_video": {
      const frames = [
        args.start_frame != null ? String(args.start_frame) : "",
        args.end_frame != null ? String(args.end_frame) : "",
      ].filter(Boolean);
      return allFound(store, [...frames, ...videoReferences(args.reference_images)]);
    }
    default:
      return true;
  }
}

/** Whether every library file a reopened card's calls name can still be found. Anything that cannot be checked counts as
 *  missing: a card is brought back only when it can run as it was asked. The timeline is read once, and only if a call
 *  names a clip. */
export async function waitingMediaPresent(
  store: RefStore,
  calls: readonly PendingApproval[],
  readTimeline: () => Promise<Timeline>,
): Promise<boolean> {
  let timeline: Promise<Timeline> | null = null;
  const once = () => (timeline ??= readTimeline());
  try {
    for (const call of calls) if (!(await mediaPresent(store, call, once))) return false;
    return true;
  } catch {
    return false;
  }
}
