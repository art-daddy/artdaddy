import type { Work } from "../api/sessionGate";
import type { CommandRunner } from "./command";
import type { LookDecoder } from "./lookDecode";
import type { LookReport } from "./lookReport";
import type { LibraryClip, ProjectStoreAccess } from "./store";
import type { WordsWait } from "./workGate";
import type { MutationOrigin } from "../project/MutationGate";
import type { CallProgress } from "../store/liveWait";
import type { ExportMode } from "../timeline/exportOptions";
import type { RouteChange } from "../timeline/exportToolArgs";
import type { ExplicitSettings, RouteKind } from "../timeline/exportTypes3c";
import type { Timeline } from "../timeline/model";

/** What the person chose about Quality or Fast before the export reached the tool (the Export dialog's choice). */
export interface ExportRouteSlot {
  route: RouteKind;
  /** Which of the size, the rate and the quality the person set, as the dialog knows it (a "same as the project" that was picked is a setting, which the
   *  arguments cannot tell from one that was left). Absent, the call's own arguments say (`explicitOfCall` in exportRoute.ts). */
  explicit?: ExplicitSettings;
}

/** A plain export call's start (exportItems.ts): told the snapshot the render is built from, it answers the call instead of starting it, or says what becomes of the
 *  Quality or Fast slot. */
export type PlainStart = (
  ctx: ClientToolContext,
  snapshot: Timeline,
) => Promise<{ readonly reply: Record<string, unknown> } | { readonly route: RouteChange }>;

// What a client-side tool handler receives: the co-located project store (for
// resolving refs + paths) and a command runner (to spawn binaries).
export interface ClientToolContext {
  store: ProjectStoreAccess;
  runner: CommandRunner;
  /** Abort signal for the current turn (Stop propagation). Threaded into the
   *  command runner (kills a running sidecar) and the /ai proxy calls (cancels a
   *  paid generation). Undefined outside a cancellable turn. */
  signal?: AbortSignal;
  /** The chat execution that initiated this tool run (agent commits only), so the mutation gate can
   *  reject a commit from a SUPERSEDED execution. Absent for manual editor edits (always current). */
  origin?: MutationOrigin;
  /** Whose work this call is (api/sessionGate.ts): what it asks our server for goes out for them or not at all, however long the
   *  tool worked before it asked. Absent: whoever is signed in when the request is made. */
  work?: Work;
  /** The same context with its runner no longer bound to the turn, for work a tool hands off to
   *  outlive it (a queued export); that work brings its own signal. Absent where nothing binds it. */
  detach?: () => ClientToolContext;
  /** Work nobody is waiting on: the project's indexer, which took its turn before it started
   *  (`workGate.ts`). Its whisper does not queue among the looks'. Absent: someone is waiting. */
  background?: boolean;
  /** The library row a file on disk is, as the caller already knows it (the indexer keeps each one it was told of), so a
   *  job asks about its own file without reading the whole library (review-230 of backlog#740). Absent, or undefined for a
   *  path: the library is read. */
  libraryRow?: (abs: string) => LibraryClip | undefined;
  /** What a foreground speech run is for, so the status-bar chip can title it ("captions", "look",
   *  "transcript"). Absent: a look. The background's own runs are titled by `background`. */
  speechPurpose?: "captions" | "look" | "transcript";
  /** The place in the work gate of the request this run is part of, from the moment it asked for words (`forWords` in
   *  transcribe.ts): a run inside it rides with it. Absent: nobody holds one yet, and a request takes its own. */
  wordsHold?: WordsWait;
  /** How many times the person had pressed Cancel on the speech model's download when this work was asked for
   *  (`askedNow` in transcribe.ts). Taken once, at the ask, and carried through every wait and hand-over inside it: a
   *  Cancel pressed after it ends the work wherever it needs the download; one pressed before it does not. */
  asked?: number;
  exportMode?: ExportMode;
  /** The Export dialog's pick of Quality or Fast. Absent for an export nobody picked a route for (the chat, MCP): it runs as Quality, as it always did. A started-again export
   *  keeps it, because the detached context carries it. */
  exportRoute?: ExportRouteSlot;
  /** A plain `export` call's Quality or Fast start (exportToolCall sets it): the render asks it, once it has read the project. */
  plainStart?: PlainStart;
  /** Who is calling: the in-app agent ("app", the default) or an outside agent over MCP. The two
   *  differ in what the app can promise them: the in-app agent is told when background work lands,
   *  an MCP agent never is (`mcp/instructions.ts`). */
  surface?: "app" | "mcp";
  /** Decides whether a look may decode on the GPU (`lookDecode.ts`). Absent: the app's own decoder, which
   *  keeps this PC's proofs. Tests inject one so a look runs the same on every OS. */
  lookDecode?: LookDecoder;
  /** Where a look says what it did (tools/lookReport.ts): the host sets it for a tool call, so the report is tied to that
   *  call and to who made it. Absent: nobody is listening (a test, the eval lane), and the look works the same. */
  look?: (report: LookReport) => void;
  /** Where a running call says how far it is (`done` of `total` frames or files): the host sets it for a call the chat
   *  shows, for its row there, and for an outside agent's call over MCP, so the bridge can tell the agent's wait the call
   *  is still moving (mcp/bridge.ts). Absent: nobody is watching (a test, the eval lane), and the tool works the same. */
  progress?: (progress: CallProgress) => void;
}
