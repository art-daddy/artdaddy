// Domain types for the ArtDaddy API. Request-body shapes are also mirrored in the
// generated src/api/schema.d.ts (from the server OpenAPI); responses are plain
// dicts server-side, so they're typed here.
import type { RoundContext } from "../agent/contextWindow";
import type { Mention } from "../timeline/mentions";

export interface Canvas {
  width: number;
  height: number;
  fps: number;
}

export interface ProjectManifest {
  status: string;
  model_id: string;
  active_style: string;
  active_workflow: string;
  planning_mode: string;
  final_mp4: string;
  tool_call_count: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  path: string;
  settings: { canvas?: Canvas };
  manifest?: ProjectManifest | null;
}

export interface ProjectListEntry {
  id: string;
  name: string;
  path: string;
  lastOpenedAt?: string;
}

export interface ProjectsResponse {
  active_project_id: string | null;
  projects: ProjectListEntry[];
}

export interface SessionState {
  cost_usd: number;
  input_tokens: number;
  context_tokens?: number;
  /** The server's account of the window after the chat's last round, kept with the chat (agent/contextWindow.ts). */
  context?: RoundContext;
  /** The credits this chat has used; null once the total is not known (agent/contextWindow.ts). */
  credits?: number | null;
  output_tokens: number;
  reasoning_tokens: number;
  approval_mode: string;
  finished: boolean;
  pending: boolean;
  can_undo?: boolean;
  can_redo?: boolean;
  final_mp4?: string;
}

export interface StateResponse {
  project: ProjectSummary;
  session: SessionState | null;
}

export interface AttachmentInfo {
  path?: string;
  kind?: string;
  name?: string;
  caption?: string;
  asset_id?: string;
}

export interface Attachment {
  path: string;
  kind?: string | null;
  caption?: string | null;
}

export interface FileNode {
  name: string;
  path: string;
  type: "dir" | "file";
  size?: number;
  children?: FileNode[];
  /** Referenced-in-place media whose source file is gone (Premiere's "Media Offline"). */
  offline?: boolean;
  /** What the library says about referenced-in-place media (its `notes`), shown on hover: an export saved beside a file
   *  that was already at its name says why. */
  note?: string;
}

export interface TranscriptPart {
  kind: string;
  [k: string]: unknown;
}

export interface TranscriptMessage {
  text?: string;
  attachments?: AttachmentInfo[];
  /** Editor refs the user attached; part of what the model's message is rebuilt from. */
  mentions?: Mention[];
  /** The message told the model the timeline changed outside the chat (UJ-028). */
  timeline_changed?: boolean;
  /** The project state the app read for the model with this message (agent/stateBlock.ts): kept verbatim,
   *  because every later round rebuilds the message and must show the model the same words. */
  state_block?: string;
  /** What the app told the model about files the person was still importing when it sent this message (agent/importNote.ts): kept verbatim for the same reason. */
  import_note?: string;
  /** What the app told the model about files the person tried to attach or import that did not come through, when it sent this message
   *  (agent/importNote.ts `notArrivedNote`): kept verbatim for the same reason. */
  not_arrived_note?: string;
  /** The app wrote this message, not the person (a finished job's note). */
  from_app?: true;
  /** Stop ended the turn before this message reached the model, which is never given its words. */
  unsent?: true;
}

export interface TranscriptRequest {
  id: string;
  message?: TranscriptMessage;
  response?: TranscriptPart[];
  undone?: boolean;
  checkpoint?: { timeline?: unknown; timeline_after?: unknown };
  /** The turn had not ended when this was written. */
  unfinished?: boolean;
}

export interface PendingApproval {
  call_id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** The call with every setting it left open filled in (tools/genCalls.ts settledCall): what the card shows and what an
   *  Allow runs. Absent on a call with no such settings. */
  settled?: Record<string, unknown>;
  rationale: string;
  reasoning_summary: string[];
}

export type TurnEventName =
  | "turn_start"
  | "reasoning"
  | "tool_call"
  | "tool_result"
  | "text"
  | "awaiting_approval"
  | "turn_paused"
  | "final"
  | "turn_done"
  | "error";

export interface TurnEvent {
  event: TurnEventName | string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

export type ApprovalMode = "default" | "autopilot";

export interface Timeline {
  canvas?: Canvas;
  tracks?: unknown[];
  [k: string]: unknown;
}
