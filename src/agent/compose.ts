// Compose the model-facing message for a turn: the user's text, the editor-
// context refs they attached (playhead / range / clip / media), and a manifest
// of attached library assets. Ports engine._compose_model_text +
// _format_editor_context — the model is TOLD what's attached, then pulls pixels
// on demand via inspect_media (other NLEs: nothing pushed eagerly).
import type { Attachment } from "../api/types";
import type { ClipMention, GapMention, Mention } from "../timeline/mentions";
import { attachmentRef } from "./attachmentRef";
import { documentsBlock } from "./documents";

/** A mentioned clip as it was when the message was sent (timeline/mentions.ts `mentionsNow`). The frames a mention carries
 *  are where the clip was when it was mentioned, so once it has moved or gone they never stand for it: the line gives
 *  where it is now, or says plainly that it is gone (art-daddy/backlog#1044). */
function clipLine(m: ClipMention): string {
  const src = m.source ? `, source ${m.source}` : "";
  if (m.now === "gone")
    return (
      `  - clip ${m.clipId}${m.source ? ` (source ${m.source})` : ""} was mentioned but is no longer on the ` +
      "timeline: do not edit another clip in its place; change nothing for it, say it is gone and ask what to do"
    );
  if (m.now) {
    const trk = m.now.trackId ? ` on track ${m.now.trackId}` : "";
    const was = m.trackId && m.trackId !== m.now.trackId ? ` on track ${m.trackId}` : "";
    return (
      `  - clip ${m.clipId}${trk}: frames [${m.now.startFrame}, ${m.now.endFrame})${src} (where it is now: it was ` +
      `at frames [${m.startFrame}, ${m.endFrame})${was} when it was mentioned and has been moved or trimmed since, ` +
      "so work from these frames)"
    );
  }
  const trk = m.trackId ? ` on track ${m.trackId}` : "";
  return `  - clip ${m.clipId}${trk}: frames [${m.startFrame}, ${m.endFrame})${src}`;
}

function gapLine(m: GapMention): string {
  if (m.now === "gone")
    return (
      `  - gap on track ${m.trackId}: frames [${m.startFrame}, ${m.endFrame}) were empty when it was mentioned ` +
      "but are not that gap any more (something was put there, or the clips around it moved, since): cut or " +
      "close nothing for it, say so and ask what to do"
    );
  // Spelled out as EMPTY: a bare frame span reads exactly like a range, and the two ask for
  // opposite things — one has material to edit, the other is the absence of it.
  return (
    `  - gap on track ${m.trackId}: empty frames [${m.startFrame}, ${m.endFrame}) = ` +
    `${m.startTimecode}–${m.endTimecode} (${m.durationFrames} frames, no clip there)`
  );
}

function formatEditorContext(mentions: Mention[]): string {
  if (!mentions.length) return "";
  const lines = [
    "Editor context the user attached to THIS message - treat these refs as the " +
      "subject of the request (FRAMES; ranges are half-open, end exclusive):",
  ];
  for (const m of mentions) {
    if (m.kind === "playhead") {
      lines.push(`  - playhead: frame ${m.frame} (${m.timecode})`.trimEnd());
    } else if (m.kind === "range") {
      lines.push(
        `  - range: frames [${m.startFrame}, ${m.endFrame}) = ${m.startTimecode}\u2013${m.endTimecode} ` +
          `(${m.durationFrames} frames)`,
      );
    } else if (m.kind === "clip") {
      lines.push(clipLine(m));
    } else if (m.kind === "media") {
      const name = m.name ? ` (${m.name})` : "";
      lines.push(`  - media asset ${m.ref}${name} - call inspect_media on the ref to view it`);
    } else if (m.kind === "gap") {
      lines.push(gapLine(m));
    }
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

/** What the model is told when the timeline changed since its last look by something other than
 *  itself (UJ-028). Rides the next message, or the next tool output inside a turn. */
export const TIMELINE_CHANGED_NOTE =
  "The timeline was changed outside this chat since your last look at it (an edit in the editor, " +
  "an undo, or another app). What you remember of it may be out of date: call get_timeline before " +
  "relying on clip ids, positions or durations.";

/** What the list of attached files starts with. Each line under it names a file by its ref (agent/attachmentRef.ts), the
 *  one the tools' texts call a chat attachment's asset_id. */
const ATTACHED_FILES_LEAD =
  "Attached file(s), saved as project library assets: each line gives the kind, the file's name, then its ref " +
  "(its asset_id). Use that ref as the media_ref in tools (add_clips, insert_clips, inspect_media, get_transcript, ...) " +
  "- never a filesystem path - and don't ask the user to re-provide them. To SEE or analyze one, call " +
  "`inspect_media` with its ref:";

/** Said in place of a ref for an attached file that is not in the library yet: it has none until its import lands. */
export const STILL_IMPORTING =
  "still importing - not in the library yet, so it has no ref until it lands (library_op action='list' shows what " +
  "is still importing)";

/** Build the model-facing text: user text + editor context + attachment manifest + what did not come through of what the
 *  person tried to attach (agent/importNote.ts `notArrivedNote`) + what the app read of the project for it + what it knows
 *  is still being imported. A state block IS a fresh look at the timeline, so it replaces the changed-note; the import
 *  note is a different fact (files not in the library yet) and rides beside either. */
export function composeModelText(
  text: string,
  attachments: Attachment[],
  mentions: Mention[],
  opts: {
    timelineChanged?: boolean;
    stateBlock?: string;
    importNote?: string;
    notArrivedNote?: string;
  } = {},
): string {
  const blocks: string[] = [];
  const ctx = formatEditorContext(mentions);
  if (ctx) blocks.push(ctx);
  // Documents are not library assets: they are read where they are, by their ref (agent/documents.ts).
  const media = attachments.filter((a) => a.kind !== "document");
  if (media.length) {
    const lines = [ATTACHED_FILES_LEAD];
    for (const a of media) {
      // By its ref and its own name, never where it is on this computer (art-daddy/backlog#80).
      const ref = attachmentRef(a.path);
      const name = attachmentRef(a.caption);
      lines.push(`  - ${a.kind ?? "file"}${name ? ` (${name})` : ""}: ${ref ?? STILL_IMPORTING}`);
    }
    blocks.push(lines.join("\n"));
  }
  const docs = documentsBlock(attachments);
  if (docs) blocks.push(docs);
  if (opts.notArrivedNote) blocks.push(opts.notArrivedNote);
  if (opts.stateBlock) blocks.push(opts.stateBlock);
  else if (opts.timelineChanged) blocks.push(TIMELINE_CHANGED_NOTE);
  if (opts.importNote) blocks.push(opts.importNote);
  if (!blocks.length) return text;
  const tail = blocks.join("\n\n");
  return text ? `${text}\n\n${tail}` : tail;
}
