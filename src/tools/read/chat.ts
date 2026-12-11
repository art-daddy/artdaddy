// read_file on "chat": this conversation as numbered lines, so the agent can page through it or
// `find` in it, including what a compaction summarised away. Read from the live chat when the call
// comes from it (the newest turn may not be on disk yet), else from the chat file on disk.
// Pictures and the model's encrypted reasoning are left out; tool results are laid out as JSON so
// their ids can be found line by line.
import type { TranscriptRequest } from "../../api/types";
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

/** The conversation as lines: each message the person sent, then what the assistant said and did. */
export function chatLines(requests: readonly TranscriptRequest[]): string[] {
  const out: string[] = [];
  requests.forEach((r, i) => {
    const undone = r.undone ? " (taken back with Undo)" : "";
    out.push(`=== Message ${i + 1}: the person${undone} ===`);
    out.push(...splitLines(r.message?.text ?? ""));
    for (const a of r.message?.attachments ?? []) {
      const name = a.caption ?? a.name ?? a.path ?? "a file";
      out.push(
        `[attached ${a.kind ?? "file"}: ${name}${a.path && a.path !== name ? ` (${a.path})` : ""}]`,
      );
    }
    const parts = r.response ?? [];
    if (parts.length) out.push(`--- the assistant ---`);
    for (const p of parts) {
      if (p.kind === "text" && typeof p.text === "string") out.push(...splitLines(p.text));
      else if (p.kind === "tool_call")
        out.push(
          `[called ${String(p.name ?? "a tool")} ${asJson(p.args ?? {}).replace(/\s*\n\s*/g, " ")}]`,
        );
      else if (p.kind === "tool_result") {
        out.push(`[result of ${String(p.name ?? "the tool")}]`);
        out.push(...splitLines(asJson(p.model_result ?? p.result ?? {})));
      } else if (p.kind === "error" && typeof p.error === "string") out.push(`[error: ${p.error}]`);
      else if ((p.kind === "summary" || p.kind === "compaction") && typeof p.text === "string") {
        out.push("[summary of the conversation before this point]");
        out.push(...splitLines(p.text));
      }
    }
  });
  return out;
}

/** The chat's requests: the live chat's turns when the call came from it, else the file on disk. */
async function chatRequests(ctx: ClientToolContext): Promise<TranscriptRequest[] | null> {
  const chatId = ctx.origin?.chatSessionId ?? agentCallOf(ctx.store)?.labels.transcript_id ?? "";
  const projectId = agentCallOf(ctx.store)?.labels.project_id ?? "";
  if (projectId) {
    try {
      const [{ getChatStore }, { buildRequests }] = await Promise.all([
        import("../../store/chat"),
        import("../../store/chatTranscript"),
      ]);
      const state = getChatStore(projectId).getState();
      if (!chatId || state.transcriptId === chatId) return buildRequests(state.turns);
    } catch {
      /* no live chat here (a test, the eval lane): read the file */
    }
  }
  try {
    const { loadSession } = await import("../../store/transcriptFile");
    const session = await loadSession(ctx.store);
    if (chatId && session.transcriptId && session.transcriptId !== chatId) return null;
    return session.requests;
  } catch {
    return null;
  }
}

export async function readChat(ctx: ClientToolContext, req: ReadRequest): Promise<ReaderResult> {
  if (req.pages !== undefined || req.section !== undefined)
    return { error: "the chat is read by offset/limit (lines) or searched with find." };
  const requests = await chatRequests(ctx);
  if (!requests) return { error: "this conversation could not be read from this project." };
  const lines = chatLines(requests);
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
