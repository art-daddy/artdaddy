// Pure media-kind helpers for the chat panel (attachment + @-mention pickers).
import type { Attachment } from "../api/types";
import { kindOf, type MediaKind } from "../media/formats";

export function attachmentKind(mime: string): "video" | "audio" | "image" {
  if (mime.startsWith("video")) return "video";
  if (mime.startsWith("audio")) return "audio";
  return "image";
}

/** What the library says this file is — used to LABEL a mention. */
export function mediaKindFromName(name: string): MediaKind {
  return kindOf(name) ?? "image";
}

/** The kind to send as a chat ATTACHMENT, or null when the file cannot be one. A subtitle is a
 *  real library asset but has nothing for a model to look at or listen to; it reaches the model
 *  as a media_ref for add_captions instead. */
export function attachmentKindFromName(name: string): "video" | "audio" | "image" | null {
  const kind = mediaKindFromName(name);
  return kind === "subtitle" ? null : kind;
}

/** What an import of `uploaded` attaches to a message: the file's library ref (its id, media_...), the ref every tool takes,
 *  and its own name. Never where the file is: a LINKED file's library path is its full path on this computer, which names
 *  the person's folders (art-daddy/backlog#80). A subtitle is imported but not attached: there is nothing to look at or
 *  listen to. The one mapping for the composer and for the start screen's footage. */
export function attachmentsFromUploads(
  uploaded: ReadonlyArray<{ id: string; name: string }>,
): Attachment[] {
  return uploaded.flatMap((u): Attachment[] => {
    const kind = attachmentKindFromName(u.name);
    return kind ? [{ path: u.id, kind, caption: u.name }] : [];
  });
}
