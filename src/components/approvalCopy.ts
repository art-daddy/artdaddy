// What the approval bar says. The tool NAME is our vocabulary, not the user's: "Approve
// `get_page_image`?" tells them nothing about what is about to happen or why it needs asking.
// Every gated tool gets a plain-English action plus the reason it is gated, and where an
// argument is what makes the call consequential (a URL, a file about to be deleted) that
// argument is shown too.
import { EXTERNAL_FETCH_TOOLS, PAID_TOOLS, isDestructive } from "../agent/loop";
import { formatCredits, formatCreditsLeft, type UsageState } from "../api/usage";
import { AUDIO_BY_ID, IMAGE_MODELS, leaveOutLine, VIDEO_MODELS } from "../tools/genModels";

export type ApprovalReason = "paid" | "external" | "destructive";

export interface ApprovalCopy {
  /** Plain-English action, e.g. "Generate a video". */
  action: string;
  /** The argument that makes this call consequential, when there is one. */
  subject?: string;
  reason: ApprovalReason;
  /** Why we are asking, e.g. "This uses your credits." */
  because: string;
  approveLabel: string;
}

const ACTIONS: Record<string, string> = {
  generate_image: "Generate an image",
  generate_video: "Generate a video",
  generate_voiceover: "Generate a voiceover",
  generate_music: "Generate music",
  video_ask: "Watch a video and answer a question about it",
  video_find_moment: "Search a video for a moment",
  image_ask: "Look at an image and answer a question about it",
  vision_describe: "Describe what is on screen",
  find_content: "Search your footage for matching content",
  extract_style: "Analyse your reference clips to learn their style",
  download_video: "Download a video from the internet",
  get_page_image: "Open a web page and capture it",
  library_op: "Delete media from your library",
};

const BECAUSE: Record<ApprovalReason, string> = {
  paid: "This spends your credits.",
  external: "This pulls a file from the internet onto your computer.",
  destructive: "This removes the file and every clip using it. It can't be undone.",
};

/** First present of the argument names that carry the meaning of the call. */
function subjectOf(args: Record<string, unknown>): string | undefined {
  for (const key of ["url", "prompt", "query", "question", "media_ref", "name", "text"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

/** What a delete removes, by the names the library knows (`names`, by id): the file, or how many and which. An id the library
 *  does not know is shown as it is. Read from the id alone, the one argument a delete acts on. */
function deletedOf(args: Record<string, unknown>, names: Record<string, string>): string {
  const files = [args.id]
    .flat()
    .map((id) => String(id ?? "").trim())
    .filter(Boolean)
    .map((id) => (Object.hasOwn(names, id) && names[id]) || id);
  return files.length > 1 ? `${files.length} items: ${files.join(", ")}` : (files[0] ?? "");
}

export function approvalReason(
  name: string,
  args: Record<string, unknown> = {},
): ApprovalReason | null {
  if (isDestructive(name, args)) return "destructive";
  if (PAID_TOOLS.has(name)) return "paid";
  if (EXTERNAL_FETCH_TOOLS.has(name)) return "external";
  return null;
}

/** `mediaNames`: what the library calls its files, by id (store/editor.ts), for a call that names one only by its id. */
export function describeApproval(
  name: string,
  args: Record<string, unknown> = {},
  mediaNames: Record<string, string> = {},
): ApprovalCopy | null {
  const reason = approvalReason(name, args);
  if (!reason) return null;
  return {
    action: ACTIONS[name] ?? name,
    subject: reason === "destructive" ? deletedOf(args, mediaNames) || undefined : subjectOf(args),
    reason,
    because: BECAUSE[reason],
    approveLabel: reason === "destructive" ? "Delete" : "Allow",
  };
}

/** "96 credits", "1 credit": a price as the approval bar says it. */
export function creditsText(credits: number): string {
  const price = formatCredits(credits);
  return `${price} credit${price === "1" ? "" : "s"}`;
}

/** "Up to 96 credits · you have 120 left": what a generation may spend, and what the person has to spend it from. "About" for one
 *  charged by what it really used, which can come to more (tools/holdInputs.ts priceIsCeiling). The balance already leaves out
 *  credits held for work in progress. It is left out for an account with no limit. */
export function priceLine(
  credits: number,
  usage: Pick<UsageState, "metered" | "limit" | "remaining">,
  estimate: boolean,
): string {
  const price = `${estimate ? "About" : "Up to"} ${creditsText(credits)}`;
  return usage.metered && usage.limit > 0
    ? `${price} · you have ${formatCreditsLeft(Math.max(0, usage.remaining))} left`
    : price;
}

/** What an Allow makes, e.g. "GPT Image 2 · 9:16 · 1K · high · 2 pictures", and what it is told to leave out. `settled` is the
 *  call that runs (tools/genCalls.ts settledCall); nothing for a call without one. */
export function settingsLines(tool: string, settled?: Record<string, unknown>): string[] {
  if (!settled) return [];
  const parts = settingsOf(tool, settled).filter(Boolean);
  return [parts.join(" · "), leaveOutLine(settled.negative_prompt)].filter(Boolean);
}

function settingsOf(tool: string, s: Record<string, unknown>): unknown[] {
  if (tool === "generate_image") {
    const model = IMAGE_MODELS.find((m) => m.id === s.model);
    const referenced = Array.isArray(s.reference_images) && s.reference_images.length > 0;
    if (model?.references_own_size && referenced)
      return [model.label, "1 picture, its own shape and size"];
    return [
      model?.label,
      s.aspect_ratio,
      s.resolution ?? model?.fixed_resolution,
      s.quality,
      s.count === 1 ? "1 picture" : `${s.count} pictures`,
    ];
  }
  if (tool === "generate_video") {
    const model = VIDEO_MODELS.find((m) => m.id === s.model);
    return [
      model?.label,
      s.aspect_ratio,
      s.resolution ?? model?.resolutions?.[0],
      `${s.duration} s`,
      s.generate_audio ? "with sound" : "no sound",
    ];
  }
  const label = AUDIO_BY_ID[String(s.model)]?.label;
  return tool === "generate_voiceover" ? [label, `voice ${s.voice}`] : [label];
}
