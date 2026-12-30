// A paid look at media still being generated, or whose generation failed, has nothing to pay for: its tool
// answers the media's status for free (art-daddy/backlog#449). The approval gate asks here first and, given
// a status, answers with it instead of asking the person (agent/loop.ts). The tool is not run on that path,
// so nothing paid can follow even if the media lands a moment later.

import { loadTimeline } from "../timeline/engine";
import { findClip } from "../timeline/helpers";
import { mediaStatusReply, type MediaStatusReply, type RefReportContext } from "./refState";

/** The paid reads that name one file in `media_ref`; image_ask names several in `images`, and extract_style
 *  in `references`, which may also be links. */
const ONE_MEDIA = new Set(["video_ask", "video_find_moment", "vision_describe", "find_content"]);

/** The status the tool would answer without a vendor call, or null when it should be asked about as usual.
 *  The media is looked up as the tool looks it up, and only its first ref with no file is answered; for
 *  extract_style, which needs every reference and takes links too, the first still being made or failed. */
export async function paidReadStatus(
  ctx: RefReportContext,
  name: string,
  args: Record<string, unknown>,
): Promise<MediaStatusReply | null> {
  const clipId = String(args.clip_id ?? "");
  if (clipId && (name === "video_ask" || name === "video_find_moment")) {
    const found = findClip(await loadTimeline(ctx.store), clipId);
    const ref = String(found?.[1].media_ref ?? "").trim();
    return ref && !(await ctx.store.resolveRef(ref)) ? mediaStatusReply(ctx, ref) : null;
  }
  if (name === "extract_style" && Array.isArray(args.references)) {
    for (const value of args.references) {
      const ref = String(value ?? "");
      if (await ctx.store.resolveMediaRef(ref)) continue;
      const status = await mediaStatusReply(ctx, ref);
      if (status) return status;
    }
    return null;
  }
  let refs: unknown[] = ONE_MEDIA.has(name) ? [args.media_ref] : [];
  if (name === "image_ask" && Array.isArray(args.images))
    refs = args.images.map((i) => (i as { media_ref?: unknown } | null)?.media_ref);
  for (const value of refs) {
    const ref = String(value ?? "");
    if (!(await ctx.store.resolveMediaRef(ref))) return mediaStatusReply(ctx, ref);
  }
  return null;
}
