// The paperclip's OS dialog in the message box: media, subtitles (which go into the library, as a dropped one does) and,
// once the read_file change provides its reader, the documents it reads (store/documentReader.ts). Desktop only: null
// on the web, where the caller clicks its hidden file input instead (a file input never opens on macOS while the
// window keeps native drag-drop).
import { MEDIA_EXTS } from "../lib/upload";
import { SUBTITLE_EXTS } from "../media/formats";
import { platform } from "../platform";
import { documentExtensions } from "../store/documentReader";

/** The dialog's title: the same whatever it offers, so a person (or a test) finds the one window. */
export const ATTACH_DIALOG_TITLE = "Attach files";

export async function pickAttachPaths(): Promise<string[] | null> {
  if (platform.name !== "tauri") return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const documents = documentExtensions();
  const picked = await open({
    multiple: true,
    title: ATTACH_DIALOG_TITLE,
    filters: [
      {
        name: documents.length ? "Media and documents" : "Media",
        extensions: [...MEDIA_EXTS, ...SUBTITLE_EXTS, ...documents],
      },
    ],
  });
  if (!picked) return []; // cancelled: not a failure, and nothing to report
  return Array.isArray(picked) ? picked : [picked];
}
