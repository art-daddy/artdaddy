// read_file on "chat": this conversation as numbered lines, so the agent can page through it or
// `find` in it, including what a compaction summarised away (art-daddy/backlog#229). What is in it is
// the chat's whole history as store/chatTranscript.ts chatHistory gives it: every message, reply,
// call and result (each result whole, as the model first saw it, never the stub a compaction sends in
// its place, but for a failure it reported, which reads as the app tells it now, so a refusal for
// credits names the way out for the billing state now: art-daddy/backlog#1001), and each summary
// where it was made, with the turns before it marked. Read from the live
// chat when the call comes from it (the newest turn may not be on disk yet), else from the chat file
// on disk. Pictures and the model's encrypted reasoning are left out; tool results are laid out as
// JSON so their ids can be found line by line.
import { attachmentRef } from "../../agent/attachmentRef";
import type { ChatHistoryEntry, Turn } from "../../store/chatTranscript";
import { agentCallOf } from "../agentCall";
import type { ClientToolContext } from "../context";
import { splitLines } from "./lines";
import { linesNotice, linesShown, pageLines } from "./pager";
import { findIn, pastEnd } from "./textRead";
import type { ReadRequest, ReaderResult } from "./types";

/** One value as JSON laid out on lines; a string stays as it is. */
function asJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

/** A result's JSON (the history keeps it on one line) laid out on lines. */
function jsonLines(text: string): string[] {
  try {
    return splitLines(asJson(JSON.parse(text)));
  } catch {
    return splitLines(text);
  }
}

/** The conversation as lines: each message, then what the assistant said and did. `turns` are the
 *  chat's turns the entries were made from, for what each message carried with it. */
export function chatLines(entries: readonly ChatHistoryEntry[], turns: readonly Turn[]): string[] {
  const byId = new Map(turns.map((t) => [t.id, t]));
  const out: string[] = [];
  let message = 0;
  let current: string | null = null;
  let assistant = false;
  for (const e of entries) {
    const turn = byId.get(e.turn_id);
    if (e.turn_id !== current) {
      current = e.turn_id;
      assistant = false;
      message += 1;
      const who =
        e.role === "app" || (e.role !== "user" && turn?.system) ? "the app" : "the person";
      const flag = e.undone
        ? " (taken back)"
        : e.compacted
          ? " (before the summary: the agent now reads it only there)"
          : "";
      out.push(`=== Message ${message}: ${who}${flag} ===`);
    }
    if (e.role === "user" || e.role === "app") {
      out.push(...splitLines(e.text));
      // Each file by its ref and its own name, never where it is on this computer (art-daddy/backlog#80).
      for (const a of turn?.attachments ?? []) {
        const ref = attachmentRef(a.path);
        const name = attachmentRef(a.caption) ?? ref ?? "a file";
        out.push(
          `[attached ${a.kind ?? "file"}: ${name}${ref && ref !== name ? ` (${ref})` : ""}]`,
        );
      }
      continue;
    }
    if (e.role === "summary") {
      out.push("--- the app compacted the conversation here ---");
      out.push(...splitLines(e.text));
      assistant = false;
      continue;
    }
    if (!assistant) {
      out.push("--- the assistant ---");
      assistant = true;
    }
    if (e.role === "reply") out.push(...splitLines(e.text));
    else if (e.role === "call")
      out.push(`[called ${e.tool ?? "a tool"} ${e.text.replace(/\s*\n\s*/g, " ")}]`);
    else {
      out.push(`[result of ${e.tool ?? "the tool"}]`);
      out.push(...jsonLines(e.text));
    }
  }
  return out;
}

/** The chat's turns: the live chat's when the call came from it, else the open chat's file on disk,
 *  when that file is this chat (never another chat's). */
async function chatTurns(ctx: ClientToolContext): Promise<Turn[] | null> {
  const chatId = ctx.origin?.chatSessionId ?? agentCallOf(ctx.store)?.labels.transcript_id ?? "";
  const projectId = agentCallOf(ctx.store)?.labels.project_id ?? "";
  if (projectId) {
    try {
      const { getChatStore } = await import("../../store/chat");
      const state = getChatStore(projectId).getState();
      if (!chatId || state.transcriptId === chatId) return state.turns;
    } catch {
      /* no live chat here (a test, the eval lane): read the file */
    }
  }
  try {
    // What readChatHistory reads (transcriptFile.ts), from the one read that also says which chat the file holds.
    const [{ loadSession }, { mapRequests }] = await Promise.all([
      import("../../store/transcriptFile"),
      import("../../store/chatTranscript"),
    ]);
    const session = await loadSession(ctx.store);
    if (chatId && session.transcriptId && session.transcriptId !== chatId) return null;
    return mapRequests(session.requests);
  } catch {
    return null;
  }
}

export async function readChat(ctx: ClientToolContext, req: ReadRequest): Promise<ReaderResult> {
  if (req.pages !== undefined || req.section !== undefined)
    return { error: "the chat is read by offset/limit (lines) or searched with find." };
  const turns = await chatTurns(ctx);
  if (!turns) return { error: "this conversation could not be read from this project." };
  const { chatHistory } = await import("../../store/chatTranscript");
  const lines = chatLines(chatHistory(turns), turns);
  if (!lines.length) return { shown: "the chat is empty", totals: { lines: 0 }, content: "" };
  if (req.find !== undefined) return findIn(lines, req, "lines");
  const page = pageLines(lines, { offset: req.offset, limit: req.limit });
  if (page.first === 0) return pastEnd(req.offset ?? 0, lines.length, "lines");
  return {
    shown: linesShown(page).replace("the whole file", "the whole chat"),
    totals: { lines: lines.length },
    content: page.text,
    notice: linesNotice(page),
    capped: page.capped,
    clipped_lines: page.clipped,
  };
}
