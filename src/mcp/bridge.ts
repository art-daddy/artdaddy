// The webview half of the MCP server.
//
// Rust owns the socket and the JSON-RPC framing; it forwards `tools/list` and `tools/call` here
// because this side owns the contract and the tool registry. Keeping the split at that line is
// what stops MCP from becoming a second implementation of the tool surface: an external agent
// runs the SAME `ToolHost.run()` the in-app agent does, against the SAME open project, so edits
// land in one undo history and one persisted document.
import { BRAND } from "../brand";
import { scrubAbsolutePaths } from "../agent/scrubPaths";
import { capToolResult } from "../agent/truncate";
import { mcpInstructions } from "./instructions";
import { mcpTools } from "./tools";
import { mcpClientFacts } from "./clientName";
import { useMcpConnections } from "./connections";
import { reportMcpEvent } from "../api/appEvents";
import type { ToolTrace } from "../api/agentEvents";
import type { CallProgress } from "../store/liveWait";
import { isFailureKey, outsideTheApp, wordedNow } from "../api/usage";
import { compatibilityAllowsWork } from "../update/compatibility";
import { projectNotFound, projectRefProblem, refuseProjectRef } from "../tools/projectRef";
import { resumedWork, workNow, type Work } from "../api/sessionGate";

// Wire identifiers shared with Rust, not brand text: renaming one without the other
// silently drops every request.
const REQUEST_EVENT = "artdaddy://mcp-request";
const CANCEL_EVENT = "artdaddy://mcp-cancel";
/** A program connected (`initialize`): Rust says which, from what it announced about itself. */
const SESSION_EVENT = "artdaddy://mcp-session";

// A client's Stop button arrives as `notifications/cancelled`; Rust maps it back to the bridge id
// and emits CANCEL_EVENT. Without this the tool runs to completion after the user gave up â€” a
// 4K render would keep burning CPU with nobody waiting for it.
const inFlight = new Map<number, AbortController>();

// The store, the tool host and the contract are loaded LAZILY, per request. Importing them at
// module scope would drag the entire tool registry into the app's first chunk purely because
// App.tsx mounts this, which is both a slower boot and an import cycle waiting to happen.
const projects = async () => (await import("../store/projects")).useProjects;
const contract = () => import("../contract");

/** Activating a project only sets `activeId`; the Shell opens its ProjectDocument in an effect a
 *  tick later, and every timeline mutation needs that document (`applyOp` refuses a bare store
 *  with "no open project for this store"). An external agent has no way to know that, so wait
 *  here rather than hand it a project it cannot edit yet. */
async function waitForDocument(id: string, ms = 15_000): Promise<boolean> {
  const { openDocumentById } = await import("../project/openDocuments");
  const deadline = Date.now() + ms;
  for (;;) {
    if (!compatibilityAllowsWork()) return false;
    if (openDocumentById(id)) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Open a project the way a click does: navigate to its route. The Shell owns the document
 *  lifecycle (it opens the editor, chat and tool host as one unit and closes them on the way
 *  out), so calling `projectDocuments.open` from here instead would create a SECOND lifecycle
 *  owner whose document the next route change would quietly close underneath the agent. */
async function activateProject(id: string): Promise<boolean | "signed-out" | "update-required"> {
  // That Shell only mounts once the auth gate is open. Waiting 15s for a document that cannot
  // appear would then report a routing problem, which is not what is wrong.
  const { isSignedOutGate } = await import("../store/auth");
  if (isSignedOutGate()) return "signed-out";
  if (!compatibilityAllowsWork()) return "update-required";
  const route = `/p/${id}`;
  if (window.location.pathname !== route) {
    window.history.pushState({}, "", route);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }
  return waitForDocument(id);
}

interface BridgeRequest {
  id: number;
  method: string;
  params: Record<string, unknown>;
  /** The program that asked: what it announced about itself when it connected (absent from a build that
   *  did not carry it). */
  client?: unknown;
}

/** MCP's result envelope. Tool payloads are JSON, so they travel as a text block; rendered frames
 *  travel beside it as image blocks (see `mcpImageBlocks`). */
function textResult(
  value: unknown,
  isError = false,
  extra: Array<Record<string, unknown>> = [],
): Record<string, unknown> {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }, ...extra], isError };
}

/** The replies that mean "nothing ran": the app is gated (the build is not verified, it is signed out), no project is open, the tool is not offered, or manage_project was asked
 *  something it cannot do. They are text errors like any tool failure, so the panel cannot tell them apart by their shape; they are remembered BY IDENTITY here, which leaves the bytes
 *  the program receives exactly as they were. A tool that RAN and failed is not one of them. */
const nothingRanReplies = new WeakSet<object>();

function nothingRan(value: unknown): Record<string, unknown> {
  const reply = textResult(value, true);
  nothingRanReplies.add(reply);
  return reply;
}

function compatibilityRefusal(): Record<string, unknown> | null {
  return compatibilityAllowsWork()
    ? null
    : nothingRan({
        ran: false,
        reason:
          "ArtDaddy must verify this build or install a required update before any tool can run.",
        remedy:
          "ask the user to finish the update/check in the app, then reconnect; do not retry tools now",
      });
}

async function listTools(): Promise<Record<string, unknown>> {
  return { tools: mcpTools() };
}

/** The id a call names a project by: `project_id`, or `id`, which is what manage_project called it while it was a tool
 *  for MCP alone (sessions and scripts written then still send it). Undefined when the call names none (null counts as
 *  none); "" when it names one with nothing in it, which is a mistake and never the open project. */
function projectIdArg(args: Record<string, unknown>): string | undefined {
  const named = [args.project_id, args.id].find((v) => v !== undefined && v !== null);
  return named === undefined ? undefined : String(named).trim();
}

/** The project that is really open. The store still names the last one on the start screen, where none is. */
async function openProjectId(): Promise<string | null> {
  const { activeId } = (await projects()).getState();
  if (!activeId) return null;
  const { openDocumentById } = await import("../project/openDocuments");
  return openDocumentById(activeId) ? activeId : null;
}

/** Why `ref` names no project, in the words the app's own tool uses (tools/projectRef.ts), or null for an id. */
async function projectRefRefusal(ref: string): Promise<string | null> {
  const { isSafeProjectId } = await import("../tools/dataRoot");
  const problem = projectRefProblem(ref, isSafeProjectId);
  return problem === null ? null : refuseProjectRef("manage_project", problem).error;
}

/** Why `ref` is not a project in the project list, read afresh, or null for one that is. */
async function listedProjectRefusal(ref: string): Promise<string | null> {
  const refusal = await projectRefRefusal(ref);
  if (refusal) return refusal;
  const useProjects = await projects();
  await useProjects.getState().refresh();
  return useProjects.getState().projects.some((p) => p.id === ref)
    ? null
    : refuseProjectRef("manage_project", projectNotFound(ref)).error;
}

/** The project `rename` or `duplicate` acts on: the one named, which must be in the project list, or the open one when none
 *  is named. */
async function projectToChange(
  args: Record<string, unknown>,
  verb: "rename" | "duplicate",
): Promise<{ id: string } | { refused: string }> {
  const ref = projectIdArg(args);
  if (ref === undefined) {
    const open = await openProjectId();
    const none = `no project is open to ${verb}: say which project.`;
    return open ? { id: open } : { refused: refuseProjectRef("manage_project", none).error };
  }
  const refusal = await listedProjectRefusal(ref);
  return refusal ? { refused: refusal } : { id: ref };
}

/** manage_project over MCP. The app's own (tools/project.ts) runs inside a chat's project and never switches it; an
 *  external session may start with nothing open and has no window to click in, so here every action works from the
 *  project list, and `open` and `create` switch the app to the project. */
async function manageProject(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const useProjects = await projects();
  const store = useProjects.getState();
  const action = String(args.action ?? "");
  const refused = compatibilityRefusal();
  if (refused) return refused;
  switch (action) {
    case "list": {
      await store.refresh();
      const { projects, activeId } = useProjects.getState();
      return textResult({
        active_id: activeId,
        projects: projects.map((p) => ({ id: p.id, name: p.name })),
      });
    }
    case "current": {
      // The store's `active` is the project last OPENED: there is none on a cold start, where `activeId` is restored
      // from the persisted preference, and it is still the one before while a project just created has not opened. So
      // the name is looked up by the id, there and in the project list, and the list is read again only when both miss.
      const named = () => {
        const { activeId, active, projects } = useProjects.getState();
        const project = active?.id === activeId ? active : projects.find((p) => p.id === activeId);
        return { activeId, name: project?.name ?? null };
      };
      let { activeId, name } = named();
      if (activeId && name === null) {
        await store.refresh();
        ({ activeId, name } = named());
      }
      return activeId
        ? textResult({ active_id: activeId, name })
        : textResult({
            active_id: null,
            hint: "no project open: use action='open' with a project_id from action='list', or action='create'",
          });
    }
    case "open": {
      const id = projectIdArg(args);
      if (!id) return nothingRan("open requires 'project_id' (from action='list')");
      // Looked up before anything is switched: opening closes the project on the person's screen, which an id no project has
      // must not do.
      const refusal = await listedProjectRefusal(id);
      if (refusal) return nothingRan(refusal);
      const ready = await activateProject(id);
      const refused = compatibilityRefusal();
      if (refused) return refused;
      if (ready === "signed-out")
        return textResult(
          {
            opened: id,
            ready: false,
            reason:
              "the app is showing its sign-in screen, so it has no editor open and no project can be activated",
            remedy: "sign in in the ArtDaddy window, then call manage_project action='open' again",
          },
          true,
        );
      // `ready:false` used to travel alone, and it is not an error, so a caller reasonably carried
      // on â€” and every later write went to the project that was still active. Say what it means and
      // what to do, and never let it read as success.
      return ready
        ? textResult({ opened: id, ready })
        : textResult(
            {
              opened: id,
              ready: false,
              reason:
                "the project did not finish opening, so it cannot be edited yet and the previously active project is still the one that will receive writes",
              remedy:
                "call manage_project action='current' to see what is actually active, then action='open' again. If the app shows 'already open somewhere else', close it there first.",
            },
            true,
          );
    }
    case "create": {
      const name = String(args.name ?? "").trim();
      if (!name) return nothingRan("create requires 'name'");
      // The shape, size and rate are read as the app's own create reads them (timeline/canvas.ts), so one it does not know
      // is refused here before anything is made.
      const sized = (await import("../timeline/canvas")).newProjectCanvas(args);
      if ("error" in sized) return nothingRan(sized.error);
      const aspect = args.aspect ? String(args.aspect) : undefined;
      const quality = args.quality ? String(args.quality) : undefined;
      const fps = typeof args.fps === "number" ? args.fps : undefined;
      // A size scales a shape: 9:16 when none is named. With neither, the project is the one the app's New Project
      // makes (its canvas follows the first clip).
      const summary = quality
        ? await store.create(name, aspect ?? "9:16", fps, undefined, quality)
        : await store.create(name, aspect, fps);
      // `create` only registers it on disk; opening is a separate act, and every timeline tool
      // needs the open document (`applyOp` refuses a bare store).
      const ready = await activateProject(summary.id);
      if (ready === true) return textResult({ created: summary.id, name: summary.name, ready });
      // A project that was made but did not open is an error that says what to do, as `open`'s is. Answered as a
      // success (`ready: false` alone), it let an agent go on to edits that never reached the new project.
      const update = ready === "update-required" || !compatibilityAllowsWork();
      const reason = update
        ? "The project was created, but ArtDaddy requires an update before it can be opened."
        : ready === "signed-out"
          ? "The project was created, but the app is showing its sign-in screen, so it could not be opened."
          : "The project was created but did not finish opening, so it cannot be edited yet.";
      return textResult(
        {
          created: summary.id,
          name: summary.name,
          ready: false,
          reason,
          ...(update
            ? {}
            : {
                remedy:
                  ready === "signed-out"
                    ? `sign in in the ArtDaddy window, then call manage_project action='open' with project_id '${summary.id}'`
                    : `call manage_project action='open' with project_id '${summary.id}' and check the reply's 'ready' is true before any edit. If that fails too, ask the user to look at the ArtDaddy window.`,
              }),
        },
        true,
      );
    }
    case "rename": {
      const name = String(args.name ?? "").trim();
      if (!name) return nothingRan("rename requires 'name'");
      const target = await projectToChange(args, "rename");
      if ("refused" in target) return nothingRan(target.refused);
      await store.rename(target.id, name);
      return textResult({ renamed: target.id, name });
    }
    case "duplicate": {
      const source = await projectToChange(args, "duplicate");
      if ("refused" in source) return nothingRan(source.refused);
      const copyName = String(args.name ?? "").trim();
      const copy = await store.duplicate(source.id, copyName || undefined);
      // Nothing switches: the copy is only another project in the list (the store's duplicate never opens it).
      const after = useProjects.getState().projects;
      const sourceName = after.find((p) => p.id === source.id)?.name ?? source.id;
      const openId = await openProjectId();
      const openName = openId ? (after.find((p) => p.id === openId)?.name ?? openId) : null;
      return textResult({
        created: copy.id,
        name: copy.name,
        copied_from: source.id,
        note: `Saved a copy of "${sourceName}" as "${copy.name}", a separate project in the project list. Nothing switched: ${openName === null ? "no project is open" : `the open project is still "${openName}"`}.`,
      });
    }
    default:
      return nothingRan(
        `unknown action '${action}': use list, current, open, create, rename or duplicate`,
      );
  }
}

async function callTool(
  params: Record<string, unknown>,
  trace: ToolTrace,
  work: Work | undefined,
  signal?: AbortSignal,
  progress?: (progress: CallProgress) => void,
): Promise<Record<string, unknown>> {
  const name = String(params.name ?? "");
  const args = (params.arguments ?? {}) as Record<string, unknown>;

  // manage_project never reaches the registry, so an argument it does not have is refused here (an older tool's `project`, or
  // `aspect_ratio`, would otherwise be ignored and the call made on another project, or in another shape) and a number written as
  // text ("24" for its fps) is read here, by the same rules every other tool gets there. An empty project_id is kept: it is a
  // mistake to refuse, not a call that names no project.
  if (name === "manage_project") {
    const { unknownParamsRefusal } = await import("../tools/registry");
    const refusal = unknownParamsRefusal(name, args, ["id"]);
    if (refusal) return nothingRan(refusal);
    const { numbersFromText } = await import("../contract/clamp");
    return manageProject(numbersFromText(name, args));
  }

  // A tool manage_project replaced (an older session's or script's habit): the sentence that names what to call
  // instead, before anything else is looked at.
  const replaced = (await contract()).replacedToolReply(name);
  if (replaced) return nothingRan(replaced);

  const activeId = trace.context.project_id;
  if (!activeId) {
    // The models are the app's, not a project's, so they are listed before one is open (art-daddy/backlog#369). The
    // registry runs it, so its arguments are checked as they are with a project open.
    if (name === "list_models") {
      const gated = compatibilityRefusal();
      if (gated) return gated;
      const { createToolRegistry } = await import("../tools");
      return toolReply(await createToolRegistry(() => null).run(name, args, trace.context, trace));
    }
    return nothingRan(
      "No project is open. Call manage_project with action='list' then action='open' first.",
    );
  }

  const { openToolHost } = await import("../tools/host");
  const host = openToolHost(activeId);
  await host.ready;
  const refused = compatibilityRefusal();
  if (refused) return refused;
  // A session that opened its project through the UI (or a previous call) already has a document;
  // one that never did would fail deep inside the mutation with a confusing store error.
  const ready = await activateProject(activeId);
  const blocked = compatibilityRefusal();
  if (blocked) return blocked;
  // manage_project already refused a gated app; every OTHER tool used to discard this and run
  // anyway, so a signed-out session got whatever error the tool happened to raise -- deep in the
  // store for a local edit, an HTTP 401 for a hosted one -- and an agent has no way to read
  // either as "the human needs to sign in".
  if (ready === "signed-out") {
    return nothingRan({
      tool: name,
      ran: false,
      reason:
        "the app is showing its sign-in screen, so it has no project open and no tool can run",
      remedy: "ask the user to sign in in the ArtDaddy window, then call this again",
    });
  }
  // The catalog, not the tool host, decides what is callable. A withdrawn tool keeps its
  // implementation (so it can be brought back), so `host.has` still answers yes for one — and an
  // agent that remembers the name from an older session, or that skipped tools/list entirely,
  // would otherwise still reach it.
  const { allTools } = await contract();
  const offered = new Set(allTools().map((t) => t.name));
  if (!offered.has(name)) return nothingRan(`unknown tool: ${name}`);
  if (!host.has(name)) return nothingRan(`unknown tool: ${name}`);
  // The program asked while one account was signed in, and its call waited for the project (above). Another account
  // that signed in meanwhile has not asked for it, and would be the one to pay.
  const mine = resumedWork(work);
  if (mine === null) {
    return nothingRan({
      tool: name,
      ran: false,
      reason: "another account signed in while this call waited, so it did not run",
      remedy:
        "call this again if it is still needed: it then runs for the account that is signed in now",
    });
  }

  // No `origin` is passed: an MCP call is not part of a chat execution, so the mutation gate's
  // supersede check does not apply to it. It still runs under the project lock like any edit.
  const out = await host.run(name, args, { surface: "mcp", signal, trace, progress, work: mine });
  return toolReply(out, await mcpImageBlocks(out));
}

/** A tool's answer as the program receives it: an error when the tool says it failed, without paths or internals. */
function toolReply(
  out: unknown,
  images: Array<Record<string, unknown>> = [],
): Record<string, unknown> {
  const failed = !!out && typeof out === "object" && (out as { ok?: boolean }).ok === false;
  return textResult(sanitizeForMcp(out), failed, images);
}

/** How many rendered frames one reply may carry, and how big each may be. A reply is JSON over a
 *  socket, so an uncapped inspect of a long timeline would be tens of MB of base64. */
const MAX_IMAGE_BLOCKS = 8;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/** Turn a tool's `_attachments` into MCP image content.
 *
 *  The in-app agent drains these into the next model round; over MCP they were first returned RAW
 *  (an absolute path an external client usually cannot open) and then, once this door started
 *  scrubbing paths, dropped entirely â€” so `inspect_timeline` and `inspect_media` reported
 *  `frames_attached: N` and delivered nothing viewable. MCP has an image content type; the frames
 *  belong in it. Video/audio attachments have no MCP block type, so they are still summarised in
 *  the text payload rather than sent. */
async function mcpImageBlocks(out: unknown): Promise<Array<Record<string, unknown>>> {
  const atts = (out as { _attachments?: unknown } | null)?._attachments;
  if (!Array.isArray(atts) || !atts.length) return [];
  const store = (await import("../tools/host"))
    .openToolHost((await projects()).getState().activeId as string)
    .store();
  if (!store) return [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const a of atts) {
    if (blocks.length >= MAX_IMAGE_BLOCKS) break;
    const path = String((a as { path?: unknown })?.path ?? "");
    const dot = path.lastIndexOf(".");
    const mime = IMAGE_MIME[dot >= 0 ? path.slice(dot).toLowerCase() : ""];
    if (!mime) continue; // video/audio: no MCP block type for it
    try {
      const size = await store.byteSize(path).catch(() => null);
      if (size !== null && size > MAX_IMAGE_BYTES) continue;
      const bytes = await store.readBytes(path);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      blocks.push({
        type: "image",
        data: btoa(bin),
        mimeType: mime,
        ...(String((a as { caption?: unknown }).caption ?? "")
          ? { _caption: String((a as { caption?: unknown }).caption) }
          : {}),
      });
    } catch {
      /* unreadable frame â€” the text payload still reports it */
    }
  }
  return blocks;
}

/** The same hygiene the in-app agent's results get (loop.ts `runCall`), which this door was
 *  skipping entirely: an external agent was handed the user's absolute directory paths, the
 *  internal `_attachments` field, and results of unbounded size. The paths are the sharp one â€”
 *  they are private, and they teach an agent to address media by path in a product whose whole
 *  rule is that it cannot. A refusal for credits is told as a refusal made now would be, for the
 *  billing state now (art-daddy/backlog#1001: a job's or a ref's can be kept from before), and as
 *  it is told outside the app (art-daddy/backlog#847): open Credits in the ArtDaddy app, never a
 *  web page. Only where a reply reports a failure, a string under `error` or a key ending `_error`
 *  at any depth (the reply's own, a failed job's, row's or clip's, a reference's), or within one:
 *  what a tool read or a person wrote passes word for word, a refusal quoted in it included. */
export function sanitizeForMcp(out: unknown): unknown {
  if (!out || typeof out !== "object" || Array.isArray(out)) return out;
  const rec = { ...(out as Record<string, unknown>) };
  // Attachments are model-facing parts the in-app loop drains into the next round; over MCP there
  // is nowhere to put them, and each carries an absolute path.
  delete rec._attachments;
  return capToolResult(failuresToldOutsideTheApp(wordedNow(scrubAbsolutePaths(rec))));
}

/** A copy of `value` with each failure it reports (a string under a key isFailureKey names, or
 *  anywhere within one) as it is told outside the app (outsideTheApp), and all else as it is. */
function failuresToldOutsideTheApp<T>(value: T, failure = false, seen = new WeakSet<object>()): T {
  if (typeof value === "string") return (failure ? outsideTheApp(value) : value) as T;
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value))
    return value.map((v: unknown) => failuresToldOutsideTheApp(v, failure, seen)) as T;
  const copy: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value))
    copy[key] = failuresToldOutsideTheApp(v, failure || isFailureKey(key), seen);
  return copy as T;
}

/** The bridge's whole contract with Rust: one request in, one payload out. Exported so a test can
 *  drive the real boundary rather than a private helper. `progress` is where a running call says how
 *  far it is (see `progressToRust`). */
export async function dispatch(
  req: BridgeRequest,
  signal?: AbortSignal,
  progress?: (progress: CallProgress) => void,
): Promise<Record<string, unknown>> {
  // Whose request this is: whoever is signed in as it comes in, before anything here is waited for.
  const work = workNow();
  const refused = compatibilityRefusal();
  if (refused) return refused;
  // The gate belongs to the DOOR, not to each method: the socket binds at boot, outside the
  // AuthProvider gate, so a signed-out app still answers here. Refusing per method would leave
  // tools/list -- which needs no session to answer from the bundled catalog -- advertising a
  // surface the user cannot reach, and the next method added would start out ungated.
  const { isSignedOutGate } = await import("../store/auth");
  if (isSignedOutGate()) {
    return nothingRan({
      ran: false,
      reason: `${BRAND.displayName} is signed out, so nothing can be listed or run`,
      remedy: `ask the user to sign in to ${BRAND.displayName}, then try again`,
    });
  }

  switch (req.method) {
    case "tools/list":
      return listTools();
    case "tools/call": {
      const { agentEventContext, createToolTrace } = await import("../api/agentEvents");
      const { activeId } = (await projects()).getState();
      const params = req.params ?? {};
      const who = mcpClientFacts(req.client);
      const trace = createToolTrace(
        String(params.name ?? ""),
        params.arguments ?? {},
        {
          ...agentEventContext(),
          work,
          surface: "mcp",
          project_id: activeId ?? "",
          model: "",
          transcript_id: "",
          mcp_client: who.client,
          mcp_client_name: who.name,
          mcp_client_version: who.version,
        },
        String(req.id),
      );
      try {
        const result = await callTool(params, trace, work, signal, progress);
        trace.result(result);
        return result;
      } catch (error) {
        trace.error(error);
        throw error;
      }
    }
    default:
      return textResult(`unsupported bridge method: ${req.method}`, true);
  }
}

let wiring: Promise<void> | null = null;

/** The least time between two progress reports of one call crossing to Rust. Rust needs only to
 *  know the call is still moving, and a folder import counts several files a second. */
export const PROGRESS_EVERY_MS = 1000;

/** Where a call's progress goes over MCP: to Rust, whose wait for the call's answer runs from the
 *  call's last progress (src-tauri/src/mcp.rs), so a long import that keeps moving is waited on and
 *  one that stops is ended saying how far it got (backlog#747). Its `work` (the bytes an import has
 *  hashed) crosses too: one film can hash for longer than Rust waits while its count of files stands
 *  still. At most one report per {@link PROGRESS_EVERY_MS}; one held back goes when that time is up,
 *  so Rust's count is never more than that behind, and the end of a count (done === total) goes at
 *  once. Never throws: a report that cannot cross must never cost the call its answer. */
export function progressToRust(
  send: (progress: CallProgress) => Promise<unknown>,
): (progress: CallProgress) => void {
  let sentAt = Number.NEGATIVE_INFINITY;
  let held: CallProgress | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const go = (p: CallProgress): void => {
    sentAt = Date.now();
    held = null;
    if (timer) clearTimeout(timer);
    timer = null;
    try {
      void send(p).catch(() => undefined);
    } catch {
      /* see above */
    }
  };
  return (told) => {
    const done = Math.floor(told.done);
    const total = Math.floor(told.total);
    if (!(Number.isFinite(total) && total > 0 && done >= 0 && done <= total)) return;
    const p: CallProgress = { done, total, unit: told.unit };
    const work = Math.floor(Number(told.work));
    if (Number.isSafeInteger(work) && work >= 0) p.work = work;
    // Clamped: a clock that jumped back must not hold a report for longer than a beat.
    const wait = Math.min(PROGRESS_EVERY_MS, sentAt + PROGRESS_EVERY_MS - Date.now());
    if (done === total || wait <= 0) return go(p);
    held = p;
    timer ??= setTimeout(() => {
      timer = null;
      if (held) go(held);
    }, wait);
  };
}

/** Note what the program was answered with, for the panel and the chip: a `tools/list` reply that really carried tools, or a `tools/call` that got past the door to a tool
 *  (whether or not the tool then succeeded). A reply that means nothing ran (gated, no project open, an unknown tool: see `nothingRan`) is neither: the program stays where it was. Never throws,
 *  and never touches the payload: a failure here must not stall the reply the connection thread is waiting for. */
export function recordAnswer(
  req: Pick<BridgeRequest, "method" | "client">,
  payload: unknown,
): void {
  try {
    if (!payload || typeof payload !== "object" || nothingRanReplies.has(payload)) return;
    if (req.method === "tools/list") {
      const tools = (payload as { tools?: unknown }).tools;
      if (Array.isArray(tools) && tools.length > 0)
        useMcpConnections.getState().answered(req.client, "list");
    } else if (req.method === "tools/call") {
      useMcpConnections.getState().answered(req.client, "call");
    }
  } catch {
    // the record is an aid for the person, never a reason to fail a reply
  }
}

/** Subscribe to Rust's bridge events. Idempotent, and retryable after a failure.
 *
 *  This REJECTS rather than warning. Binding the socket with no bridge behind it is worse than
 *  refusing the connection: every tools/call an agent makes would hang until the call timeout,
 *  because Rust blocks a connection thread waiting for a reply nobody is listening to send. */
export async function startMcpBridge(): Promise<void> {
  // A promise, not a boolean: the old flag was set BEFORE the awaits, so a `listen` that never
  // settled left the module permanently "started" with no listeners registered â€” the exact
  // bound-but-dead state above, and unrecoverable without a restart.
  wiring ??= wire().catch((e: unknown) => {
    wiring = null;
    throw e;
  });
  return wiring;
}

async function wire(): Promise<void> {
  const [{ listen }, { invoke }] = await Promise.all([
    import("@tauri-apps/api/event"),
    import("@tauri-apps/api/core"),
  ]);

  await listen<{ id: number }>(CANCEL_EVENT, (event) => {
    inFlight.get(event.payload.id)?.abort();
  });

  // A program connected: record which (a label, its own name, its version). Nothing about the person.
  await listen<{ client?: unknown }>(SESSION_EVENT, (event) => {
    const who = mcpClientFacts(event.payload?.client);
    useMcpConnections.getState().connected(event.payload?.client);
    reportMcpEvent("mcp_connected", {
      client: who.client,
      reason: [who.name, who.version].filter(Boolean).join(" "),
    });
  });

  await listen<BridgeRequest>(REQUEST_EVENT, (event) => {
    const req = event.payload;
    // Heard from, whatever becomes of the request: the panel says who is asking, not who got an answer.
    useMcpConnections.getState().asked(req.client);
    const controller = new AbortController();
    inFlight.set(req.id, controller);
    // How far the call has got crosses to Rust, which keeps waiting while it moves (mcp.rs).
    const progress = progressToRust((p) =>
      invoke("mcp_progress", {
        id: req.id,
        done: p.done,
        total: p.total,
        unit: p.unit,
        work: p.work ?? null,
      }),
    );
    // Never let a rejection escape: Rust is blocking a connection thread on this id, and a
    // missing reply stalls it until the call timeout rather than returning an error.
    void dispatch(req, controller.signal, progress)
      .then((payload) => {
        // What the program was ANSWERED with, as opposed to what it asked for (above).
        recordAnswer(req, payload);
        return payload;
      })
      .catch((e: unknown) => textResult(outsideTheApp(`${(e as Error)?.message ?? e}`), true))
      .then((payload) => {
        inFlight.delete(req.id);
        return invoke("mcp_reply", { id: req.id, payload });
      })
      .catch(() => inFlight.delete(req.id));
  });

  // Hand Rust the instruction text: `initialize` is answered there, before any bridge call.
  const refreshInstructions = () => {
    void mcpInstructions()
      .then((text) => invoke("mcp_set_instructions", { text }))
      .catch(() => undefined);
  };
  refreshInstructions();
  const { useAuth } = await import("../store/auth");
  useAuth.subscribe((state, previous) => {
    if (state.status === "unlocked" && previous.status !== "unlocked") refreshInstructions();
  });
}

export const __testing = { dispatch, textResult };
