// Per-project tool HOST for the client-owned agent loop: builds the client tool
// registry + context from the co-located project dir, WITHOUT any WS bridge. The
// loop runs every tool locally through a host BOUND to one project — there is no
// global "current project", so a turn started on project A can only ever act on A,
// even if the user navigates to B mid-turn (fixes the stale-runner class, F2).
import { ensureTimeline } from "../timeline/engine";
import { createToolRegistry } from ".";
import { agentToolContext } from "./agentStore";
import type { ClientToolContext } from "./context";
import type { ClientToolRegistry } from "./registry";
import type { ProjectStoreAccess } from "./store";
import { ProjectClosingError, type MutationOrigin } from "../project/MutationGate";
import { openDocumentById } from "../project/openDocuments";
import { isJobEffect, toolEffect } from "../contract/effects";
import { replacedToolReply, toolByName } from "../contract";
import {
  agentEventContext,
  createToolTrace,
  recordLook,
  type AgentEditCall,
  type AgentEventContext,
  type ToolTrace,
} from "../api/agentEvents";
import { useLiveWait } from "../store/liveWait";
import type { Work } from "../api/sessionGate";

export interface ToolRunOptions {
  surface: "app" | "mcp";
  signal?: AbortSignal;
  origin?: MutationOrigin;
  model?: string;
  transcriptId?: string;
  trace?: ToolTrace;
  exportMode?: ClientToolContext["exportMode"];
  exportRoute?: ClientToolContext["exportRoute"];
  /** Where an outside agent's call says how far it is (mcp/bridge.ts): it has no row in the chat, but the
   *  bridge keeps the agent's wait alive while the call moves. An in-app call's progress goes to its row. */
  progress?: ClientToolContext["progress"];
  /** Whose call it is (tools/context.ts): who was signed in when the door it came through took it (the chat's turn, the
   *  MCP bridge, the Export dialog). Always given, undefined where nothing is held: a call waits here for its project,
   *  and another account can sign in while it does. */
  work: Work | undefined;
}

/** A tool runtime bound to ONE project. The agent runner captures the host for
 *  its project at turn start and routes every tool run + media read through it,
 *  so tool side-effects always land on that project regardless of what's active. */
export interface ToolHost {
  readonly projectId: string;
  /** Resolves once the tool context (fs + registry) is built. */
  readonly ready: Promise<void>;
  /** Is `name` a runnable client tool? */
  has(name: string): boolean;
  /** Run a tool locally (awaits the context). `signal` propagates Stop into the
   *  tool's command runner + /ai proxy calls. `origin` (agent commits) lets the mutation gate reject
   *  a commit from a superseded chat execution. */
  run(name: string, args: Record<string, unknown>, options: ToolRunOptions): Promise<unknown>;
  /** The project's store (server-tool media byte I/O), or null until ready. */
  store(): ProjectStoreAccess | null;
}

async function buildContext(
  projectId: string,
  holder: { ctx: ClientToolContext | null },
): Promise<void> {
  // Lazy-import the Tauri fs + path so tests / web never load the plugins.
  const [{ projectDirFor }, tauri] = await Promise.all([import("./dataRoot"), import("./tauri")]);
  const dir = await projectDirFor(projectId);
  const c = await tauri.makeTauriContext(dir);
  holder.ctx = c;
  // Seed an empty timeline, best-effort. The 465 MiB transcription model is deliberately
  // downloaded only when the user asks for transcription/captions, never on project open.
  try {
    await ensureTimeline(c.store);
  } catch {
    /* best-effort seed */
  }
  // What this project's chats attached is learned before any message is composed (send awaits
  // `ready`), so every round shows the model the same words about a document (agent/documents.ts).
  try {
    const { hydrateDocuments } = await import("../agent/documents");
    await hydrateDocuments(c.store);
  } catch {
    /* best-effort: an unknown document ref is still described, and read_file looks it up again */
  }
}

class ProjectToolHost implements ToolHost {
  readonly ready: Promise<void>;
  private readonly holder: { ctx: ClientToolContext | null } = { ctx: null };
  private readonly registry: ClientToolRegistry;
  // The current turn's Stop signal, set for the duration of one run() call.
  private currentSignal: AbortSignal | undefined;
  // The current turn's agent origin (chat execution), set for the duration of one run() call.
  private currentOrigin: MutationOrigin | undefined;
  private currentExportMode: ClientToolContext["exportMode"];
  private currentExportRoute: ClientToolContext["exportRoute"];
  private currentSurface: ToolRunOptions["surface"] | undefined;
  private currentWork: Work | undefined;
  // Where the running tool's look reports go: tied to this call and to who made it (tools/lookReport.ts).
  private currentLook: ClientToolContext["look"];
  // Where the running tool says how far it is: the row of this call in the chat (store/liveWait.ts).
  private currentProgress: ClientToolContext["progress"];
  // The running tool call, which its edits are made in the name of (timeline/agentUndo.ts).
  private currentCall: AgentEditCall | undefined;
  constructor(readonly projectId: string) {
    this.registry = createToolRegistry(() => this.viewCtx());
    this.ready = buildContext(projectId, this.holder);
  }
  // The context tools see: the agent's view of the store (refs reach only media the project
  // knows) plus the turn's abort signal and a runner that injects it (so a running sidecar is
  // killed on Stop) — without mutating the shared base ctx or touching any tool call site.
  private viewCtx(): ClientToolContext | null {
    const base = this.holder.ctx;
    if (!base) return null;
    return agentToolContext(
      {
        ...base,
        exportMode: this.currentExportMode,
        exportRoute: this.currentExportRoute,
        surface: this.currentSurface,
        work: this.currentWork,
        look: this.currentLook,
        progress: this.currentProgress,
      },
      this.currentSignal,
      this.currentOrigin,
      this.currentCall,
    );
  }
  has(name: string): boolean {
    return !!toolByName(name) && this.registry.has(name);
  }
  async run(
    name: string,
    args: Record<string, unknown>,
    options: ToolRunOptions,
  ): Promise<unknown> {
    const submitted = agentEventContext();
    const labels: AgentEventContext = {
      ...submitted,
      work: options.work,
      surface: options.surface,
      project_id: this.projectId,
      model: options.surface === "mcp" ? "" : (options.model ?? submitted.model),
      transcript_id:
        options.surface === "mcp"
          ? ""
          : (options.transcriptId ?? options.origin?.chatSessionId ?? submitted.transcript_id),
    };
    const trace = options.trace ?? createToolTrace(name, args, labels);
    try {
      const result = await this.execute(name, args, options, trace);
      trace.result(result);
      return result;
    } catch (error) {
      trace.error(error);
      throw error;
    }
  }

  private async execute(
    name: string,
    args: Record<string, unknown>,
    options: ToolRunOptions,
    trace: ToolTrace,
  ): Promise<unknown> {
    const { signal, origin, exportMode, exportRoute, surface, progress, work } = options;
    await this.ready;
    if (!this.has(name))
      return { ok: false, error: replacedToolReply(name) ?? `unknown agent tool: ${name}` };
    this.currentOrigin = origin;
    try {
      // Effect classification (single source of truth) decides the mandatory runtime boundary. A
      // long-running project/derived JOB runs UNDER the document's ProjectJobScope so close() cancels
      // + drains it deterministically (finding #2) — not just via the turn signal. The scope is
      // resolved PER RUN (cancelClose swaps in a fresh one), and its close-abort is combined with the
      // turn's Stop so the tool reacts to EITHER. Reads / mutations / app-ops / deliverables run direct.
      const effect = toolEffect(name);
      const jobs =
        effect && isJobEffect(effect) ? openDocumentById(this.projectId)?.jobs : undefined;
      if (jobs) {
        return await jobs.run({ kind: `tool.${name}` }, (jobSignal) =>
          this.runTool(
            name,
            args,
            trace,
            combineSignals(signal, jobSignal),
            exportMode,
            surface,
            exportRoute,
            progress,
            work,
          ),
        );
      }
      return await this.runTool(
        name,
        args,
        trace,
        signal,
        exportMode,
        surface,
        exportRoute,
        progress,
        work,
      );
    } catch (e) {
      // The job scope refused admission because the project began closing — report a clean tool
      // failure rather than reject the turn (the registry path already returns { ok:false } too).
      if (e instanceof ProjectClosingError)
        return { ok: false, error: `${name}: not run — the project is closing` };
      throw e;
    } finally {
      this.currentOrigin = undefined;
    }
  }

  /** Run the tool with `signal` as the current turn/job cancellation, threaded into the tool ctx. */
  private async runTool(
    name: string,
    args: Record<string, unknown>,
    trace: ToolTrace,
    signal?: AbortSignal,
    exportMode?: ClientToolContext["exportMode"],
    surface?: ToolRunOptions["surface"],
    exportRoute?: ClientToolContext["exportRoute"],
    progress?: ToolRunOptions["progress"],
    work?: Work,
  ): Promise<unknown> {
    this.currentSignal = signal;
    this.currentExportMode = exportMode;
    this.currentExportRoute = exportRoute;
    this.currentSurface = surface;
    this.currentWork = work;
    this.currentLook = (report) => recordLook(report, trace.callId ?? "", trace.context);
    // Only the in-app chat shows a call's row; an outside agent's call has none to update, and its progress
    // goes only where the bridge asked (the wait for its answer, mcp/bridge.ts).
    const callId = trace.callId ?? "";
    this.currentProgress =
      surface === "app" && callId
        ? (told) => useLiveWait.getState().callProgress(callId, told)
        : surface === "mcp"
          ? progress
          : undefined;
    this.currentCall = { tool: name, callId: trace.callId ?? "", labels: trace.context };
    try {
      return await this.registry.run(name, args, trace.context, trace);
    } finally {
      this.currentSignal = undefined;
      this.currentExportMode = undefined;
      this.currentExportRoute = undefined;
      this.currentSurface = undefined;
      this.currentWork = undefined;
      this.currentLook = undefined;
      this.currentProgress = undefined;
      this.currentCall = undefined;
    }
  }
  store(): ProjectStoreAccess | null {
    return this.holder.ctx?.store ?? null;
  }
}

/** A signal that aborts when EITHER the turn's Stop (`turn`) OR the job scope's close (`job`) fires,
 *  so a job-effect tool's context reacts to both. `AbortSignal.any` cleans up its own listeners. */
function combineSignals(turn: AbortSignal | undefined, job: AbortSignal): AbortSignal {
  return turn ? AbortSignal.any([turn, job]) : job;
}

// Per-project cache so the Shell warm-up and the chat runner share ONE built
// context per project (re-opening the same project reuses it). This is a keyed
// lookup, NOT a mutable "current" pointer: each caller asks by an explicit
// projectId and each runner holds the specific host it captured — so a stale turn
// can never be retargeted onto a different project.
const hosts = new Map<string, ToolHost>();

/** Open (or reuse) the tool host BOUND to `projectId`. */
export function openToolHost(projectId: string): ToolHost {
  let h = hosts.get(projectId);
  if (!h) {
    const created = new ProjectToolHost(projectId);
    hosts.set(projectId, created);
    // If warm-up FAILS, evict the broken host so the NEXT open() rebuilds it
    // instead of handing back a permanently-rejected `ready` (which would leave
    // this project's chat dead until reload) -- RF8. Guard on identity so a newer
    // rebuild is never clobbered.
    void created.ready.catch(() => {
      if (hosts.get(projectId) === created) hosts.delete(projectId);
    });
    h = created;
  }
  return h;
}

/** Evict cached tool hosts. With a `projectId`, drop just that project's host (on close, so
 *  it doesn't accumulate in the global cache until app reload); with none, drop all (e.g. on
 *  sign-out). A reopened project lazily rebuilds its host via openToolHost. */
export function closeToolHost(projectId?: string): void {
  if (projectId === undefined) hosts.clear();
  else hosts.delete(projectId);
}
