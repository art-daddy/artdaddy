// How a file attached to a chat message is named in everything the app sends about it: the model's message, the chat the
// app sends again with every round, the prompt the server keeps, a problem report, the chat read_file pages through
// (art-daddy/backlog#80). By its library ref (media_... for media, doc_... for a document), the ref the agent's tools take,
// and by its own name; never by where it is on this computer. A disk path names the person's folders (their user name,
// their employer's drive, a folder they called Private), and the tools refuse one anyway (tools/store.ts isUnsafeAgentRef).
//
// The one rule: the composer (agent/compose.ts), the chat's saved and sent copies (store/chatTranscript.ts) and read_file's
// chat (tools/read/chat.ts) all ask here. Pure.

const SEPARATOR = /[\\/]/;
/** The project's own copy of a file, as an earlier version attached a copied file: a path inside the project, which names
 *  nothing of the person's folders and which the tools resolve. */
const LIBRARY_COPY = /^library\/[^\\/]+$/;

/** A last segment that names nothing: no name at all, or a step up or across. */
const noName = (s: string): boolean => s === "" || s === "." || s === "..";

/** What an attachment is called outside this computer, or null when it has no ref yet (its import has not landed).
 *  - A ref (media_..., doc_...) or a file name is itself.
 *  - library/<file>, the project's own copy, is itself.
 *  - Anything else that holds a folder (a disk path an earlier version attached a linked file by, on Windows, macOS or
 *    Linux; a folder of the person's called library included) is only its file name: the library knows a file by its
 *    name too, and the folders stay on this computer.
 *  Applying it twice changes nothing more than applying it once. */
export function attachmentRef(value: string | null | undefined): string | null {
  const s = (value ?? "").trim();
  if (LIBRARY_COPY.test(s)) return noName(s.slice("library/".length)) ? null : s;
  const file = s.split(SEPARATOR).pop()!.trim();
  return noName(file) ? null : file;
}
