// Per-project background indexer — other NLEs' SearchIndexCoordinator, scoped to
// our needs. Observes the project's media (timeline clips AND the library
// catalog) and, on open / import / edit, runs disk-cached, best-effort passes:
//   • proxy      — poster + H.264 preview proxy for timeline VIDEO clips whose
//                  codec the in-app WebCodecs preview can't decode (HEVC/ProRes),
//                  so the live preview never goes blank waiting on a transcode;
//                  for stills, a stand-in the WebView can draw and, for an animated
//                  one, the frames the preview animates it with;
//   • transcript — on-device word-level transcript per audio/video asset, warming
//                  get_transcript (and future search) so the first read is instant; the
//                  queue is taken in the order transcriptOrder.ts decides: what somebody
//                  waits for first, then the open timeline's files and the shorter files
//                  sooner, and no file is passed for ever; a long file is heard one part at
//                  a turn, what the open timeline plays of it first (transcriptParts.ts);
//   • loudness   — each audio/video asset measured whole (owner decision 2026-10-04), so a look
//                  at a long file finds its loudness kept, plus the long spans looks ask for;
//   • lighter    — with its switch on (preview/lighterSwitch.ts), a lighter copy of each large video
//                  on the timeline, made when nothing above needs the PC (lighterLane.ts).
// Each pass drains INDEPENDENTLY, so a poster the user is waiting on never queues behind a
// multi-minute transcription. The transcription and loudness passes also take turns app-wide
// (workGate.ts): one of each at a time across every project, none starting while an export is
// queued or running or a look's whisper runs. A run of the speech engine takes several short clips
// at once (transcribeBatch.ts), because each run costs a start-up no clip shortens.
// Desktop-only: no runner (web build) => no-op. Lifecycle-scoped (owner
// decision 2026-10-04): dispose() on project close drops every queue and stops the proxy and poster
// in progress, which write into the project. The transcription and the loudness measurement in
// progress run to their end: they write only to the app-wide cache (and whisper's scratch to the
// app's work folder), so a file half transcribed when the user switched projects is not
// transcribed again from the start next time, and nothing they do touches the closed project.
//
// The transcript pass was removed once, because its 465 MiB model was buffered whole in the
// webview and killed macOS at project open. The download streams to disk and reports progress
// now, so the warm-up is back — but nothing here may silently download again: the model is
// visible while it installs, and a transcript that fails says so instead of reading as silence.
import { backgroundRunner, type CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import type { Loudness } from "../tools/loudness";
import {
  admissionSignature,
  admitWholeFile,
  isOnDemandThisSession,
  isSpeechDeferred,
  knownAudioLength,
  markCancelledByPerson,
  markOnDemandThisSession,
  noteAudioLength,
  wasCancelledByPerson,
} from "../tools/speechAdmission";
import { classifyTranscriptFailure, isSpeechCancelled } from "../tools/speechFailure";
import { cpuOnlyNow } from "../tools/speechBackend";
import { allowEngineStarts } from "../tools/speechEngineStart";
import { currentPaceModel, readPace } from "../tools/speechPace";
import { isLong, partLengthMs } from "../tools/speechParts";
import {
  clipAbs,
  isAbsolutePath,
  joinPath,
  type LibraryClip,
  type ProjectStoreAccess,
} from "../tools/store";
import type { BatchOutcome, TranscribeWindow } from "../tools/transcribe";
import {
  batchAudioCapSeconds,
  BATCH_LOOKAHEAD,
  couldShare,
  pickBatch,
  type BatchFlags,
} from "../tools/transcribeBatch";
import {
  registerBackgroundTranscriber,
  type BackgroundLoudness,
  type QueueStatus,
} from "../tools/transcriptQueue";
import { backgroundTurn, exportsBusyNow, lookActiveNow, onExportsBusy } from "../tools/workGate";
import type { Timeline } from "../timeline/model";
import { kindOf } from "../media/formats";
import { isAppleDoubleName } from "../media/appleDouble";
import { isMarkedUnusable, isPermanentMediaFailure, markUnusable } from "../tools/unusableMedia";
import { reportAppError } from "../api/appEvents";
import { scrubPrivateText } from "../api/privateText";
import { lookedLike } from "../preview/lighterCopy";
import type { LighterResult } from "../preview/lighterMaker";
import { announceMediaDerived } from "../preview/mediaDerived";
import { useSpeechJobs } from "./speechJobs";
import {
  ENGINE_FAILURE_ID,
  registerSpeechRetrier,
  useSpeechFailures,
  type SpeechFailure,
} from "./speechFailures";
import { exportFlag, refreshExportFlags } from "../api/exportFlags";
import { useProxyJobs } from "./proxyJobs";
import { focusRef, frameAt } from "./proxyOrder";
import { LighterLane } from "./lighterLane";
import { orderTranscripts } from "./transcriptOrder";
import {
  placeInOrder,
  playedStretches,
  stretchesAlone,
  stretchesFirst,
  type Left,
  type Stretches,
} from "./transcriptParts";

/** Names the entries this indexer shows the chip while an export holds its turn back. */
let queuedSeq = 0;
/** Tells one indexer's failures from another's, even of the same project reopened before the old one finished closing. */
let ownerSeq = 0;

/** The transcription queue's clock, in milliseconds that only move forward: when a file joined the queue (what its due
 *  time counts from, transcriptOrder.ts). */
const queueNow = (): number =>
  typeof performance !== "undefined" ? performance.now() : Date.now();

/** How long ONE read of a file's length may take, in milliseconds: the path lookup and ffprobe of its header, both
 *  within it. A read that has not answered by then counts as a length nobody could tell, which never keeps a file from
 *  running (art-daddy/backlog#1081). On the build PC at full load ffprobe answered in about 0.1 s, and 3.2 s for its
 *  first start; ten seconds is three times that, and a drive that has not answered by then (asleep, unplugged, a share
 *  that went away) is treated as not answering. */
const LENGTH_READ_LIMIT_MS = 10_000;
let lengthReadLimitMs = LENGTH_READ_LIMIT_MS;
/** Test hook: the limit of one length read (null puts the real one back). */
export function __setLengthReadLimit(ms: number | null): void {
  lengthReadLimitMs = ms ?? LENGTH_READ_LIMIT_MS;
}
/** How many lengths are read for the order at once while the queue waits. */
const HINT_READS_AT_ONCE = 2;

/** One read of a file's length: the path it was read at, its seconds (null when they cannot be told) and whether the
 *  read answered, did not answer within its limit (`late`), or was stopped because its project closed or its queue was
 *  dropped. */
interface LengthRead {
  abs: string | null;
  seconds: number | null;
  state: "answered" | "late" | "stopped";
}

/** `work`, or a rejection once `signal` aborts first: what a read that cannot be stopped (a path lookup on a drive that
 *  went away) is waited for. */
function within<T>(work: Promise<T> | T, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("no answer in time"));
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new Error("no answer in time"));
    signal.addEventListener("abort", stop, { once: true });
    Promise.resolve(work).then(
      (value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", stop);
        reject(err);
      },
    );
  });
}

// Media imported BY REFERENCE lives wherever the user keeps it, so neither pass may require
// a path inside the project. Requiring `library/` here is why an externally-referenced clip
// got no preview proxy AND no transcript: both silently matched nothing.
// EVERY image: one the WebView cannot decode needs a stand-in, and any of them may be an animated
// still whatever it is called (a GIF saved as .png), which the preview animates from its frames.
const needsProxy = (p: string): boolean => kindOf(p) === "video" || kindOf(p) === "image";
const isIndexable = (p: string): boolean => {
  const k = kindOf(p);
  return k === "video" || k === "audio";
};
/** What the person calls a file: the last part of its path. */
const fileNameOf = (p: string): string => p.replace(/\\/g, "/").split("/").pop() || p;

type Pass = "proxy" | "transcript" | "loudness";

/** One transcription: a source, the language asked for ("" = the default), and the window of it
 *  (source seconds), or the whole file. */
interface TxJob {
  source: string;
  language: string;
  window?: TranscribeWindow | null;
  /** A caller asked for it (prioritizeTranscript): it runs before every file nobody asked for, and alone, never as
   *  part of a batch. */
  urgent?: boolean;
  /** Its place in the order the files joined the queue, and when it joined (the queue's clock): what the order reads
   *  (transcriptOrder.ts). A job that leaves the queue and comes back (left for later, offline, kept out by the
   *  engine) keeps both. */
  seq: number;
  queuedAt: number;
  /** The place of the first request for it (1, 2, ...): the requests run in the order they came. Null: nobody
   *  asked for it. */
  asked: number | null;
  /** A whole file heard one part at a time (transcriptParts.ts): what its last part left, and the length the cap let it
   *  in at, which holds for the parts after it. */
  left?: Left;
  letIn?: number;
  /** The whole of it is over the cap on this PC: only what the open timeline plays of it is heard, and `done` is what
   *  needs no more of that. `refusedAt`: what the planner read when the run itself found it so, by its audio, which can be
   *  longer than its header says; the answer stands while that is unchanged. */
  overCap?: boolean;
  done?: Stretches;
  refusedAt?: string;
}
/** A transcript job's identity. A language other than the default is its own job: a Spanish
 *  transcript is not the default one. So is a window: it is not the whole file. */
const txKey = (j: Pick<TxJob, "source" | "language" | "window">): string => {
  const base = j.language
    ? `transcript\u0000${j.source}\u0000${j.language}`
    : `transcript\u0000${j.source}`;
  return j.window ? `${base}\u0000w${j.window.start ?? 0}-${j.window.end ?? "end"}` : base;
};
/** What decides, before its length is known, whether a queued job may share a run of the engine. */
const flagsOf = (j: TxJob): BatchFlags => ({
  language: j.language,
  windowed: !!j.window,
  urgent: !!j.urgent,
});
/** Whether files are heard in parts: the remote switch for it is on, and so is the voice filter, which says where a file
 *  may be cut. */
const partsOn = (): boolean => exportFlag("speech_in_parts") && exportFlag("speech_voice_filter");

/** One loudness measurement: a source over [start, end) seconds, the whole file when both are null. */
interface LoudJob {
  source: string;
  start: number | null;
  end: number | null;
}
/** A loudness job's identity. The whole file's is the pass's plain key, the one the sweep uses. */
const loudKey = (j: LoudJob): string =>
  j.start === null && j.end === null
    ? `loudness\u0000${j.source}`
    : `loudness\u0000${j.source}\u0000${j.start ?? 0}-${j.end ?? "end"}`;

/** Work that waits for its file to come back: the `pass` a sweep queues for `source`, or the
 *  transcript a caller asked for (`job`). `abs` is the file, as the library's row names it. */
interface Parked {
  abs: string;
  pass: Pass;
  source: string;
  job?: TxJob;
}

type Measured = Loudness | { error: string };

/** The desktop-only modules a drain needs, resolved once rather than per job. */
interface IndexModules {
  processImportedMedia: typeof import("../preview/mediaProxy").processImportedMedia;
  ensureTranscript: typeof import("../tools/transcribe").ensureTranscript;
  ensureTranscripts: typeof import("../tools/transcribe").ensureTranscripts;
  hearNextPart: typeof import("../tools/transcribe").hearNextPart;
  runWhisper: typeof import("../tools/transcribe").runWhisper;
  isSpeechEngineUnavailable: typeof import("../tools/transcribe").isSpeechEngineUnavailable;
  adoptTranscriptions: typeof import("../tools/transcribe").adoptTranscriptions;
  measureLoudness: typeof import("../tools/loudness").measureLoudness;
  sourceHasAudio: typeof import("../timeline/placement").sourceHasAudio;
  sourceDurationSeconds: typeof import("../timeline/placement").sourceDurationSeconds;
  clearSourceUrlCache: typeof import("../preview/resolve").clearSourceUrlCache;
}

interface Ready {
  runner: CommandRunner;
  mods: IndexModules;
}

/** A transient failure (a dropped model download, a busy disk) must not cost an asset its only
 *  chance at a transcript, because `seen` is permanent. Bounded, so a permanently bad file
 *  cannot make every subsequent sweep re-run the same doomed job. A file ffmpeg cannot open at
 *  all gets one try, not three, and is marked so that no later open tries it by itself either
 *  (tools/unusableMedia.ts, art-daddy/backlog#746). */
const MAX_ATTEMPTS = 3;

/** How many times a machine may fail to START the speech engine before we stop asking it to.
 *  The failure is a property of the MACHINE, not the file, so per-asset retries just repeat it:
 *  one user's box was missing a runtime and produced 56 identical errors in 100 minutes. */
const MAX_ENGINE_ATTEMPTS = 3;

export class IndexCoordinator {
  private readonly proxyQ: string[] = [];
  /** What the last sweep learned about the library: which path each id names, and what the person calls each file (the rows of the copies being built need both). */
  private pathById = new Map<string, string>();
  private nameByPath = new Map<string, string>();
  /** The row each file on disk is, by its absolute path: what a job asks about its file, so that no
   *  job reads the whole library again (review-230 of backlog#740). The first row for a path wins, as
   *  in the store's own lookups. */
  private rowByAbs = new Map<string, LibraryClip>();
  /** Which sweep is the newest: an older one whose read of the library lands later learns nothing. */
  private sweepSeq = 0;
  /** The sources this coordinator has a row for in the copies-in-progress store, so a closing project takes exactly its own away. */
  private readonly rows = new Set<string>();
  private readonly txQ: TxJob[] = [];
  /** Whole files this PC would take longer than the cap to transcribe, left for the parts a request uses
   *  (S2-02): out of the queue, so they never block what is behind them and never spin it. They come back
   *  when what the planner reads has changed, or the open timeline plays a stretch of one that fits the cap
   *  ({@link replanDeferred}), and not before. */
  private readonly deferredQ: TxJob[] = [];
  private deferredSignature = "";
  /** The transcript jobs running now, by {@link txKey}: one, or the several that share a run of the engine. */
  private readonly txCurrent = new Map<string, TxJob>();
  /** How many files joined the transcription queue, and how many requests for one came: what each job's `seq` and
   *  `asked` count from. */
  private jobSeq = 0;
  private askSeq = 0;
  /** The length each queued file was last read at, by its source (null when it could not be told): a hint, which only
   *  the order reads ({@link ordered}). What a run holds, and whether a file is left for later, go by the length read
   *  when its run is chosen ({@link takeBatch}). */
  private readonly lengths = new Map<string, number | null>();
  /** The sources whose last read did not answer within its limit: not read again for the order, nor to share the run of
   *  another file; each is read again when it comes first at a pick ({@link takeBatch}). */
  private readonly slowReads = new Set<string>();
  /** The sources whose length is being read for the order now. */
  private readonly hinting = new Set<string>();
  /** True while the queue waits for its turn past the moment it asked: the only time lengths are read for the order. */
  private hintsOn = false;
  /** The runner and modules the drain reads lengths with, once it has them. */
  private tools: Ready | null = null;
  /** Stops every length read under way: aborted when the project closes or the queue is dropped, then replaced. */
  private reads = new AbortController();
  /** Wakes a run being chosen when a file is asked for: it stops waiting for lengths. */
  private askWake: (() => void) | null = null;
  /** The paths whose length was told to the boundary of `runWhisper` for the run under way: forgotten when it ends. */
  private readonly notedNow: string[] = [];
  /** The files the open timeline's clips use, by {@link absKey}, as the last sweep that read the library saw them, each
   *  with the stretches the timeline plays of it: the order takes them sooner than the rest of the library, and of a long
   *  one those stretches are heard first (transcriptParts.ts). */
  private onTimeline = new Map<string, Stretches>();
  /** The chip's entry while an export holds the queue's turn back ({@link showWaiting}), and the file it names: the
   *  one that comes first, which a request or a new file can change while it waits. */
  private waitingChip: { id: string; label: string } | null = null;
  private readonly loudQ: LoudJob[] = [];
  /** The loudness job running now, by {@link loudKey}. */
  private loudCurrent: string | null = null;
  /** The measurement a look is waiting on, by {@link loudKey}, until it has run. */
  private readonly looks = new Map<
    string,
    { result: Promise<Measured>; settle: (m: Measured) => void }
  >();
  private readonly seen = new Set<string>(); // `${pass}\0${source}` already enqueued
  /** What waited for its file because the file was offline, by its key: put back when a check finds
   *  that file again ({@link filesBack}), and a transcript a caller asked for by the next sweep too
   *  ({@link unpark}), since a sweep queues only the default work of what the library has. */
  private readonly parked = new Map<string, Parked>();
  private readonly attempts = new Map<string, number>();
  /** Whether each `${pass}\0${source}` is marked as never readable (tools/unusableMedia.ts): read once an open. */
  private readonly unusable = new Map<string, Promise<boolean>>();
  private engineAttempts = 0;
  private engineDown = false;
  /** The transcript jobs on the status bar's list of failures, by {@link txKey}: what Retry puts back. */
  private readonly failedTx = new Map<string, TxJob>();
  /** The jobs that the failure to start the speech engine took out of a run or out of the queue: Retry puts them back. */
  private readonly droppedByEngine: TxJob[] = [];
  /** What the last sweep read, so that Retry on the engine can look again for the files the failure kept out. */
  private lastTimeline: Timeline | null = null;
  private lastPlayhead = 0;
  private readyOnce: Promise<Ready | null> | null = null;
  private proxyRunning = false;
  private txRunning = false;
  private loudRunning = false;
  private disposed = false;
  // Aborts the in-flight proxy/poster job (ffmpeg) on dispose: it writes into the project, which is
  // closing. dispose() clears the QUEUES (no new job starts); this stops the RUNNING transcode. The
  // transcription and loudness passes run without it: the job in progress finishes into the app
  // cache, and nothing after it starts.
  private readonly ac = new AbortController();
  /** The lighter copies of the timeline's large videos, once nothing the preview cannot do without waits. */
  private readonly lighter = new LighterLane({
    needed: () => this.proxyRunning || this.proxyQ.length > 0,
    make: (source, signal) => this.makeLighter(source, signal),
    look: async (source) => {
      const abs = await this.store.resolveRef(source);
      return abs ? lookedLike(this.store, abs) : null;
    },
  });
  private readonly unregister: () => void;
  private readonly unregisterRetry: () => void;
  /** This indexer, as the status bar's list of failures names it. */
  private readonly owner = `${++ownerSeq}`;

  constructor(
    private readonly store: ProjectStoreAccess,
    private readonly makeRunner: () => CommandRunner | Promise<CommandRunner>,
    /** Called after a new proxy lands, so the preview re-resolves onto it. */
    private readonly onProxyReady: () => void,
    /** Toggles the "processing…" overlay around a (slow) proxy transcode. */
    private readonly setImporting: (v: boolean) => void,
  ) {
    // The tools (inspect_media) reach this project's queue by its directory.
    this.unregister = registerBackgroundTranscriber(store.projectDir, {
      prioritize: (source, language, window) => this.prioritizeTranscript(source, language, window),
      loudness: (source, start, end) => this.measureSoon(source, start, end),
      status: (source, language, window) => this.transcriptStatus(source, language, window),
      index: (source) => this.indexSource(source),
    });
    this.unregisterRetry = registerSpeechRetrier(this.owner, (failure) =>
      this.retryFailure(failure),
    );
  }

  /** Scan the timeline + library catalog and enqueue any not-yet-seen work. Cheap
   *  to call on every edit — the seen-set means only NEW media enqueues anything.
   *  `playheadSeconds` is where the person is looking: the copy of the clip there (else the first on
   *  the timeline) is built before the others that are still waiting (UJ-091). */
  async sweep(timeline: Timeline | null, playheadSeconds = 0): Promise<void> {
    if (this.disposed) return;
    this.lastTimeline = timeline;
    this.lastPlayhead = playheadSeconds;
    // A clip's media_ref is a bare library id, which carries no extension — and both
    // passes are gated on one. Map ids to their catalog path FIRST so placed clips
    // still enqueue; without it every timeline clip silently fell through and no
    // preview proxy was ever built.
    let byId = new Map<string, string>();
    // Media still being generated has a catalog row and a path, but NO FILE. Indexing it would
    // fail both passes, and `seen` is permanent -- one premature sweep would cost that asset its
    // only chance at a proxy and a transcript. Skip until it lands; a later sweep picks it up.
    let pending = new Set<string>();
    let clips: LibraryClip[] = [];
    // The library is there but could not be read: what the last read learned stands, rather than a
    // library that lists nothing (review-230 r2, R2-3), and this sweep queues nothing, since which
    // media is still being generated is not known; the next sweep queues it.
    let unread = false;
    const mine = ++this.sweepSeq;
    try {
      let read: LibraryClip[] | null = null;
      try {
        read = await this.store.readClips();
      } catch {
        unread = true;
      }
      // A newer sweep read the library after this one did: what this one read is older, and must
      // not replace what the newer one learned (review-230 F2).
      if (this.disposed || mine !== this.sweepSeq) return;
      if (read) {
        clips = read;
        this.pathById = new Map();
        this.nameByPath = new Map();
        this.rowByAbs = new Map();
        for (const c of clips) this.learn(c);
        byId = this.pathById;
        pending = new Set(
          clips
            .filter((c) => c.status === "generating" || c.status === "failed")
            .map((c) => (typeof c.path === "string" ? c.path : "")),
        );
      }
    } catch {
      /* a row that is not one — fall back to the ref as given */
    }
    if (this.disposed || mine !== this.sweepSeq) return;
    // Which files the open timeline uses, for the order: from this read of the library, or as the last read had it.
    if (!unread)
      this.onTimeline = playedStretches(timeline, (ref) => this.absKey(byId.get(ref) || ref));
    // What waited for its file to come back is tried again, as the default work just queued is.
    this.unpark();
    const videos = new Set<string>();
    for (const tr of unread ? [] : (timeline?.tracks ?? [])) {
      for (const c of tr.clips ?? []) {
        if (c.kind === "text") continue;
        const ref = typeof c.media_ref === "string" ? c.media_ref : "";
        if (!ref) continue;
        // Enqueue the catalog PATH, not the ref: the library loop below enqueues the
        // same string, so the seen-set dedupes them into ONE transcription per asset.
        const p = byId.get(ref) || ref;
        if (pending.has(p)) continue;
        if (c.kind !== "audio" && needsProxy(p)) this.enqueue("proxy", p);
        if (c.kind !== "audio" && kindOf(p) === "video") videos.add(p);
        if (isIndexable(p)) {
          this.enqueue("transcript", p);
          this.enqueue("loudness", p);
        }
      }
    }
    // Library assets not yet placed on the timeline still get transcribed, so the
    // whole library is searchable — this is the single choke point every import
    // path (upload, drag-drop, agent import_media, download, generation) funnels through.
    for (const clip of clips) {
      const p = typeof clip.path === "string" ? clip.path : "";
      if (pending.has(p)) continue;
      // ...and a POSTER, or the library panel shows a blank tile. indexOne() enqueues this on
      // the import path, but that was the only door that did: an asset whose import predates
      // the poster pass, or whose queue never drained (agent import, generation, a restart),
      // had nothing left to give it one — `seen` is permanent and the loop above only covers
      // PLACED clips. The pass itself skips a poster that already exists.
      if (needsProxy(p)) this.enqueue("proxy", p);
      if (isIndexable(p)) {
        this.enqueue("transcript", p);
        this.enqueue("loudness", p);
      }
    }
    this.focus(timeline, playheadSeconds);
    this.relabelWaiting();
    // A file left for the cap, of which the timeline now plays a stretch short enough to hear.
    const idle = !this.txRunning && !this.engineDown;
    if (idle && this.deferredQ.some((job) => this.stretchesLeft(job).length > 0))
      void this.drainTranscripts();
    if (!unread) this.lighter.feed(this.watchedFirst(videos, timeline, playheadSeconds));
  }

  /** `videos`, the one the person is looking at (under the playhead, else the first on the timeline) at the front. */
  private watchedFirst(
    videos: ReadonlySet<string>,
    timeline: Timeline | null,
    playheadSeconds: number,
  ): string[] {
    const ref = timeline ? focusRef(timeline, frameAt(timeline, playheadSeconds)) : null;
    const watched = ref ? this.pathById.get(ref) || ref : "";
    return [...new Set(videos.has(watched) ? [watched, ...videos] : videos)];
  }

  /** The stretches the open timeline plays of `job`'s file; undefined when no clip on it uses the file. */
  private stretchesOf(job: TxJob): Stretches | undefined {
    return this.onTimeline.get(this.absKey(job.source));
  }

  /** What is still to be heard of the stretches the open timeline plays of a file whose whole is over the cap, when that
   *  fits the cap by itself: somebody is about to ask for those words, and only for them. Nothing for a file whose length
   *  could not be told: hearing a part of it needs that. */
  private stretchesLeft(job: TxJob): Stretches {
    const played = this.stretchesOf(job);
    if (!played?.length || !partsOn() || this.keptOutThisSession(job)) return [];
    if (!this.lengths.get(job.source) || this.slowReads.has(job.source)) return [];
    return stretchesAlone(played, job.done ?? [], currentPaceModel());
  }

  /** What one row says: the path its id names, what the person calls its file, and which row its
   *  file on disk is. */
  private learn(c: LibraryClip): void {
    const id = String(c.id ?? "");
    const path = typeof c.path === "string" ? c.path : "";
    this.pathById.set(id, path);
    if (path && typeof c.filename === "string" && c.filename) this.nameByPath.set(path, c.filename);
    if (!path) return;
    const abs = clipAbs(this.store.projectDir, c).replace(/\\/g, "/");
    if (!this.rowByAbs.has(abs)) this.rowByAbs.set(abs, c);
  }

  /** The library ids whose row holds `source`, as the library last told this indexer. */
  private idsOf(source: string): string[] {
    return [...this.pathById].filter(([, p]) => p === source).map(([id]) => id);
  }

  /** The row a job's source names, as the library last told this indexer. */
  private rowOf(source: string): LibraryClip | undefined {
    if (!(source ?? "").trim()) return undefined;
    return this.rowByAbs.get(this.absKey(source));
  }

  /** A source as one absolute path with forward slashes, the way the library's rows are keyed: a path in the project
   *  and the same file named whole are one file. */
  private absKey(source: string): string {
    const s = (source ?? "").trim();
    return (isAbsolutePath(s) ? s : joinPath(this.store.projectDir, s)).replace(/\\/g, "/");
  }

  /** The copy of the clip the person is looking at (under the playhead, else the first on the timeline) is built NEXT, if it is still waiting. The queue is the
   *  app's own proxy queue only: speech, loudness and exports are other queues and are not touched (UJ-091). Cheap when nothing waits, so the editor may call
   *  it as the playhead moves. */
  focus(timeline: Timeline | null | undefined, playheadSeconds: number): void {
    if (this.disposed || this.proxyQ.length === 0 || !timeline) return;
    const ref = focusRef(timeline, frameAt(timeline, playheadSeconds));
    if (ref) this.prioritizeProxy(this.pathById.get(ref) || ref);
  }

  /** Build `source`'s copy NEXT when it is still waiting. One that is already being built, or is done, is left alone: nothing is interrupted. False when it is not waiting,
   *  and when the server has switched the order off (`proxy_first_needed`: first in, first out, as in 0.27.0). */
  prioritizeProxy(source: string): boolean {
    if (!exportFlag("proxy_first_needed")) return false;
    const at = this.proxyQ.indexOf(source);
    if (at < 0) return false;
    if (at > 0) {
      this.proxyQ.splice(at, 1);
      this.proxyQ.unshift(source);
    }
    return true;
  }

  /** Index one specific just-imported source (e.g. a manual drop before it's on
   *  the timeline): proxy if it's previewable video, plus a transcript and its loudness. */
  indexSource(source: string): void {
    const s = (source ?? "").trim();
    if (!s || this.disposed) return;
    if (needsProxy(s)) this.enqueue("proxy", s);
    if (isIndexable(s)) {
      this.enqueue("transcript", s);
      this.enqueue("loudness", s);
      this.relabelWaiting();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.proxyQ.length = 0;
    this.txQ.length = 0;
    this.deferredQ.length = 0;
    this.loudQ.length = 0;
    this.lengths.clear();
    this.slowReads.clear();
    this.hinting.clear();
    this.hintsOn = false;
    this.stopReads();
    this.askWake?.();
    this.onTimeline = new Map();
    this.waitingChip = null;
    this.parked.clear();
    this.settleLooks({ error: "the project was closed before its loudness was measured" });
    this.unregister();
    this.unregisterRetry();
    // Nothing of a closed project can be retried, so nothing of it stays on the status bar.
    this.failedTx.clear();
    this.droppedByEngine.length = 0;
    useSpeechFailures.getState().clearOwner(this.owner);
    this.ac.abort();
    this.lighter.dispose();
    // A closing project leaves no "preparing" row behind on the next project's screen.
    for (const s of this.rows) useProxyJobs.getState().finish(s);
    this.rows.clear();
  }

  /** Transcribe `source` (in `language`, "" = the default), the whole file or only `window`, before
   *  every file nobody asked for: a caller asked for it and is not waiting. Requests are served in the
   *  order they came, and asking again for one already queued keeps its place. Even if the sweep
   *  transcribed it once already (its cache may have been swept). False when nothing will transcribe it. */
  prioritizeTranscript(
    source: string,
    language: string,
    window?: TranscribeWindow | null,
  ): boolean {
    if (this.disposed || this.engineDown) return false;
    const key = txKey({ source, language, window: window ?? null });
    const running = this.txCurrent.get(key);
    if (running) {
      // The run may hear one part of it: the parts after that one are waited for from now on.
      running.urgent = true;
      running.asked ??= ++this.askSeq;
      return true;
    }
    const at = this.txQ.findIndex((j) => txKey(j) === key);
    const queued = at >= 0 ? this.txQ.splice(at, 1)[0] : undefined;
    // A request for it, whole, is the person's or the assistant's own ask: it is no longer left for later.
    const held = this.deferredQ.findIndex((j) => txKey(j) === key);
    const left = held >= 0 ? this.deferredQ.splice(held, 1)[0] : undefined;
    // One that waits for its file to come back, or that the engine's failure to start took out, keeps its place too:
    // the ask stands for it (art-daddy/backlog#1081).
    const dropped = this.droppedByEngine.findIndex((j) => txKey(j) === key);
    const kept = dropped >= 0 ? this.droppedByEngine.splice(dropped, 1)[0] : undefined;
    const before = queued ?? left ?? kept ?? this.parked.get(key)?.job;
    this.seen.add(key);
    this.txQ.push({
      ...before,
      source,
      language,
      window: window ?? null,
      urgent: true,
      overCap: false, // all of it is asked for
      seq: before?.seq ?? ++this.jobSeq,
      queuedAt: before?.queuedAt ?? queueNow(),
      asked: before?.asked ?? ++this.askSeq,
    });
    this.askWake?.();
    this.relabelWaiting();
    if (!this.txRunning) void this.drainTranscripts();
    return true;
  }

  /** Where `source`'s transcription stands in this queue, for a tool to tell the assistant: running now, queued
   *  behind how many as the queue is ordered now (and held by an export, if one is), or left for the parts a
   *  request uses; unavailable when the engine cannot start on this PC. Null when it is not here: not asked for,
   *  or already done. */
  transcriptStatus(
    source: string,
    language: string,
    window?: TranscribeWindow | null,
  ): QueueStatus | null {
    if (this.disposed) return null;
    const key = txKey({ source, language, window: window ?? null });
    // Of a file over the cap only what the open timeline plays is heard: the file itself is left all the same.
    const running = this.txCurrent.get(key);
    if (running) return { state: running.overCap ? "left_for_later" : "running" };
    const order = this.ordered();
    const at = order.findIndex((j) => txKey(j) === key);
    if (at >= 0 && !order[at].overCap) {
      const heldBy = exportsBusyNow() ? "export" : lookActiveNow() ? "look" : null;
      return {
        state: "queued",
        ahead: this.txCurrent.size + at,
        ...(heldBy ? { held_by: heldBy } : {}),
      };
    }
    if (at >= 0 || this.deferredQ.some((j) => txKey(j) === key)) return { state: "left_for_later" };
    return this.engineDown ? { state: "unavailable" } : null;
  }

  /** Measure `source` over [start, end) NEXT, for a look that does not wait for it. A look that
   *  asks again before it has run is handed the same measurement, to wait on. */
  measureSoon(source: string, start: number | null, end: number | null): BackgroundLoudness | null {
    if (this.disposed) return null;
    const job: LoudJob = { source, start, end };
    const key = loudKey(job);
    const waiting = this.looks.get(key);
    if (waiting) return { first: false, result: waiting.result };
    let settle!: (m: Measured) => void;
    const result = new Promise<Measured>((r) => (settle = r));
    this.looks.set(key, { result, settle });
    if (this.loudCurrent !== key) {
      const at = this.loudQ.findIndex((j) => loudKey(j) === key);
      if (at >= 0) this.loudQ.splice(at, 1);
      this.seen.add(key);
      this.loudQ.unshift(job);
      if (!this.loudRunning) void this.drainLoudness();
    }
    return { first: true, result };
  }

  private settleLooks(m: Measured): void {
    for (const look of this.looks.values()) look.settle(m);
    this.looks.clear();
  }

  private enqueue(pass: Pass, source: string): void {
    const key = `${pass}\u0000${source}`;
    if (this.seen.has(key)) return;
    if (pass === "transcript" && this.engineDown) return; // this machine cannot transcribe
    // A Mac's hidden companion file (`._clip.MOV`) that an older version took in as a clip is not media, so
    // nothing here asks for it (art-daddy/backlog#746). Its row stays in the library for the person to remove.
    if (isAppleDoubleName(this.nameByPath.get(source) ?? "") || isAppleDoubleName(source)) return;
    this.seen.add(key);
    this.parked.delete(key); // queued again: it waits for nothing now
    if (pass === "proxy") {
      this.proxyQ.push(source);
      if (!this.proxyRunning) void this.drainProxies();
      return;
    }
    if (pass === "loudness") {
      this.loudQ.push({ source, start: null, end: null });
      if (!this.loudRunning) void this.drainLoudness();
      return;
    }
    this.txQ.push({ source, language: "", seq: ++this.jobSeq, queuedAt: queueNow(), asked: null });
    this.readHints();
    if (!this.txRunning) void this.drainTranscripts();
  }
  /** A failed job is REPORTED, not swallowed, and retried a bounded number of times.
   *  Silence here is indistinguishable from footage with no speech — which is exactly how a
   *  broken transcriber stayed invisible until a user's first caption request timed out. A failed
   *  transcript (`job` given) is also put on the status bar, so the person is told as well as we are.
   *  A file ffmpeg cannot open at all is reported once and marked for this pass: no sweep, and no
   *  later open, asks for it by itself again (art-daddy/backlog#746). */
  private onJobFailed(pass: Pass, key: string, err: unknown, source: string, job?: TxJob): void {
    if (this.disposed) return; // our own cancellation; nothing failed
    const tried = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, tried);
    const never = isPermanentMediaFailure(err);
    if (never) this.markNeverReadable(pass, source);
    else if (tried < MAX_ATTEMPTS) this.seen.delete(key); // a later sweep may try again
    reportAppError(
      `index ${pass} failed (attempt ${tried}): ${scrubPrivateText(String(err)).slice(-160)}`,
    );
    if (pass === "transcript" && job)
      this.showFailure(key, job, err, tried, !never && tried < MAX_ATTEMPTS);
  }

  /** `source` cannot be read for `pass`: remembered for this open now, and in the app cache for the next ones. */
  private markNeverReadable(pass: Pass, source: string): void {
    this.unusable.set(`${pass}\u0000${source}`, Promise.resolve(true));
    void markUnusable(this.store, source, pass);
  }

  /** Is `source` marked as never readable for `pass`, by this open or an earlier one? Then the indexer does not run
   *  it by itself: nothing is attempted, reported or counted, and its work stays seen, so no sweep queues it again
   *  this open. `asked` is a request's own job (a look, the assistant, Retry), which a mark never holds back. */
  private async leftUnreadable(pass: Pass, source: string, asked: boolean): Promise<boolean> {
    if (asked || this.disposed) return false;
    const memo = `${pass}\u0000${source}`;
    let marked = this.unusable.get(memo);
    if (!marked) {
      marked = isMarkedUnusable(this.store, source, pass).catch(() => false);
      this.unusable.set(memo, marked);
    }
    return marked;
  }

  /** Put a failed transcript on the status bar. The list is the person's: nothing here may break the drain. */
  private showFailure(
    key: string,
    job: TxJob,
    err: unknown,
    tried: number,
    willRetry = tried < MAX_ATTEMPTS,
  ): void {
    try {
      this.failedTx.set(key, job);
      const { reason, message } = classifyTranscriptFailure(err);
      useSpeechFailures.getState().record({
        id: key,
        owner: this.owner,
        label: this.nameByPath.get(job.source) ?? fileNameOf(job.source),
        reason,
        message,
        at: Date.now(),
        attempts: tried,
        willRetry,
      });
    } catch {
      /* the status bar's list: nothing in the queue depends on it */
    }
  }

  /** The work succeeded, or is being started again: its failure is no longer true. */
  private clearFailure(key: string): void {
    this.failedTx.delete(key);
    useSpeechFailures.getState().clear(this.owner, key);
  }

  /** The person pressed Retry on the status bar: put back what failed. The failure leaves the list as the work is
   *  started again; one that fails again is written again, with its attempts counted on. */
  private retryFailure(failure: SpeechFailure): void {
    if (this.disposed) return;
    if (failure.id === ENGINE_FAILURE_ID) {
      this.retryEngine();
      return;
    }
    const job = this.failedTx.get(failure.id);
    this.clearFailure(failure.id);
    if (!job) return;
    // It was asked for by the person, so it goes before the files nobody asked for, as any request for it does. When
    // nothing can transcribe it (the engine is down and this was pressed alone), the failure stays where it was.
    if (!this.prioritizeTranscript(job.source, job.language, job.window)) {
      this.failedTx.set(failure.id, job);
      useSpeechFailures.getState().record(failure);
    }
  }

  /** The speech engine could not start three times, and the queue was dropped, or it could not start for a file and
   *  the person was told: give it another chance. The engine may be started again (speechEngineStart.ts), what it
   *  kept from running is put back, and once it was down a sweep finds the files that were never queued. */
  private retryEngine(): void {
    useSpeechFailures.getState().clear(this.owner, ENGINE_FAILURE_ID);
    allowEngineStarts();
    const wasDown = this.engineDown;
    this.engineDown = false;
    this.engineAttempts = 0;
    this.requeueDroppedByEngine();
    if (wasDown) void this.sweep(this.lastTimeline, this.lastPlayhead);
    if (this.txQ.length > 0 && !this.txRunning) void this.drainTranscripts();
  }

  /** Put back what the failure to start the speech engine kept from running, each in its place in the order (it
   *  keeps when it was queued). */
  private requeueDroppedByEngine(): void {
    const queued = new Set(this.txQ.map(txKey));
    for (const job of this.droppedByEngine.splice(0)) {
      if (queued.has(txKey(job))) continue;
      queued.add(txKey(job));
      this.txQ.push(job);
    }
    this.relabelWaiting();
  }

  /** A linked file the user moved or deleted is OFFLINE, not failing (UJ-014): the library panel
   *  shows it with Relink, so nothing is attempted, reported or counted against it. The work is kept
   *  until its file is back: a check that finds the file queues it again ({@link filesBack}), and so
   *  does a sweep, which also queues what Relink or a drive coming back changed. A transcript a caller
   *  asked for is kept for the next sweep too (review-230 r2, R2-4): a sweep queues only the default
   *  work of what is on the timeline, so one asked for in a language, for a part, or of a film on no
   *  track was made by nothing once its file was back. A look's own part of a file's loudness is
   *  not kept: the look was told the file is offline. */
  private async parkedOffline(key: string, source: string, job?: TxJob): Promise<boolean> {
    const row = await this.offlineRow(source).catch(() => null);
    if (!row) return false;
    this.seen.delete(key);
    if (this.disposed) return true;
    const pass = key.slice(0, key.indexOf("\u0000")) as Pass;
    const asked = job && (job.urgent || job.language || job.window) ? job : undefined;
    if (asked || key === `${pass}\u0000${source}`) {
      const abs = clipAbs(this.store.projectDir, row).replace(/\\/g, "/");
      this.parked.set(key, { abs, pass, source, job: asked });
    }
    return true;
  }

  /** The linked row whose file `source` is, when that file is gone. Asked by the row the library
   *  last told this indexer of, so a job does not read the whole library to ask about its one file.
   *  A source with no row yet (an imported file is queued before the library announces its row) is
   *  the file this job is about to read: while it is there it is offline under no row, so only a
   *  missing one reads the library for its row (review-230 of backlog#740). */
  private async offlineRow(source: string): Promise<LibraryClip | null> {
    const known = this.rowOf(source);
    if (known) return this.store.offlineMedia(source, [known]);
    const s = (source ?? "").trim();
    if (isAbsolutePath(s) && (await this.store.exists(s))) return null;
    return this.store.offlineMedia(source);
  }

  /** Queue again the transcripts a caller asked for that were parked offline: a file that is still
   *  offline parks one again. The default work is the sweep's that calls this: it queues it for
   *  what the library still has. */
  private unpark(): void {
    if (this.disposed || this.parked.size === 0) return;
    this.requeue([...this.parked].filter(([, p]) => p.job).map(([key]) => key));
  }

  /** Linked files a check found where the library says they are (store/editor.ts asks about every
   *  linked file when the window comes to the front and every minute): what waited for one of them
   *  is queued again now, whatever the badges showed. A job can find its file gone and the file come
   *  back between two checks, and then no badge changed and no sweep ran, so nothing queued it again
   *  (review-230 r3, finding 2). Only work for these files is touched. */
  filesBack(rows: readonly LibraryClip[]): void {
    if (this.disposed || this.parked.size === 0 || rows.length === 0) return;
    const back = new Set(rows.map((c) => clipAbs(this.store.projectDir, c).replace(/\\/g, "/")));
    this.requeue([...this.parked].filter(([, p]) => back.has(p.abs)).map(([key]) => key));
  }

  /** Queue the parked work `keys` names: a file still offline parks it again. A transcript asked
   *  for waits on while the speech engine cannot start (Retry on it sweeps). */
  private requeue(keys: readonly string[]): void {
    let tx = false;
    for (const key of keys) {
      const p = this.parked.get(key);
      if (!p) continue;
      if (!p.job) {
        this.parked.delete(key);
        this.enqueue(p.pass, p.source);
        continue;
      }
      if (this.engineDown) continue;
      this.parked.delete(key);
      if (this.seen.has(key) || this.txCurrent.has(key)) continue;
      this.seen.add(key);
      // It keeps its place: when it was queued, and the request for it if there was one.
      this.txQ.push(p.job);
      tx = true;
    }
    this.relabelWaiting();
    if (tx && !this.txRunning) void this.drainTranscripts();
  }

  /** The runner + desktop-only modules a drain needs. Null on the web build (no runner),
   *  where indexing is a no-op.
   *
   *  Memoized for the life of the coordinator, not per drain: the drains start together,
   *  and two concurrent dynamic imports of the same module never both resolve — the second
   *  pass simply never ran. */
  private ready(): Promise<Ready | null> {
    if (!this.readyOnce) {
      this.readyOnce = this.resolveModules();
      // A transient runner failure must not disable indexing for the life of the project.
      void this.readyOnce.then((r) => {
        if (!r) this.readyOnce = null;
      });
    }
    return this.readyOnce;
  }

  private async resolveModules(): Promise<Ready | null> {
    try {
      // Nobody waits on the index's work: every command it starts runs below normal priority (command.ts
      // `backgroundRunner`), so a look, an export and the window get the processors first (art-daddy/backlog#273).
      const runner = backgroundRunner(await this.makeRunner());
      // Dynamic so the desktop-only transcode and whisper code stays out of the main bundle.
      const [proxy, transcribe, loudness, placement, resolve] = await Promise.all([
        import("../preview/mediaProxy"),
        import("../tools/transcribe"),
        import("../tools/loudness"),
        import("../timeline/placement"),
        import("../preview/resolve"),
      ]);
      return {
        runner,
        mods: {
          processImportedMedia: proxy.processImportedMedia,
          ensureTranscript: transcribe.ensureTranscript,
          ensureTranscripts: transcribe.ensureTranscripts,
          hearNextPart: transcribe.hearNextPart,
          runWhisper: transcribe.runWhisper,
          isSpeechEngineUnavailable: transcribe.isSpeechEngineUnavailable,
          adoptTranscriptions: transcribe.adoptTranscriptions,
          measureLoudness: loudness.measureLoudness,
          sourceHasAudio: placement.sourceHasAudio,
          sourceDurationSeconds: placement.sourceDurationSeconds,
          clearSourceUrlCache: resolve.clearSourceUrlCache,
        },
      };
    } catch {
      return null;
    }
  }

  private async runProxy(
    source: string,
    runner: CommandRunner,
    mods: IndexModules,
    markImporting: () => void,
  ): Promise<void> {
    // A copy of a VIDEO that is really being made gets a row (what, how far, how long is left) the moment the job decides it needs one: a
    // poster-only video, one the preview plays as it is, and a still's quick stand-in (which only raises the overlay flag) never show a "preparing" line.
    const begin = (): void => {
      if (this.disposed || this.rows.has(source)) return;
      this.lighter.stop(); // somebody waits for this copy, and nobody for that one
      this.rows.add(source);
      const name = this.nameByPath.get(source) || source.split(/[\\/]/).pop() || source;
      useProxyJobs.getState().begin(source, name, this.idsOf(source));
    };
    let changed = false;
    try {
      changed = await mods.processImportedMedia(
        this.store,
        runner,
        source,
        markImporting,
        this.ac.signal,
        {
          refs: () => this.idsOf(source),
          onCopy: begin,
          // The poster is on disk and the copy is minutes away: show the picture now.
          onArtifacts: () => {
            if (this.disposed) return;
            mods.clearSourceUrlCache(source, this.idsOf(source));
            this.onProxyReady();
          },
          onProgress: (p) => {
            if (!this.disposed) useProxyJobs.getState().progress(source, p);
          },
        },
      );
      if (changed && !this.disposed) {
        mods.clearSourceUrlCache(source, this.idsOf(source));
        this.onProxyReady();
      }
    } finally {
      // A view that looked before this file's picture was there shows nothing until it hears of the file. The picture
      // can be there although this job announced none: another window of the project made it, or the job failed after
      // writing it. A view that shows it already does nothing.
      if (!changed && !this.disposed) announceMediaDerived(source, this.idsOf(source));
      if (this.rows.delete(source)) useProxyJobs.getState().finish(source);
    }
  }

  /** Two workers keep independent posters/proxies moving without unbounded ffmpeg fan-out. */
  private static readonly PROXY_WORKERS = 2;

  private async drainProxies(): Promise<void> {
    this.proxyRunning = true;
    const ready = await this.ready();
    if (!ready) {
      this.proxyRunning = false; // web build — no runner; indexing is desktop-only
      return;
    }
    let importingShown = false;
    const markImporting = (): void => {
      if (importingShown) return;
      importingShown = true;
      this.setImporting(true);
    };
    try {
      await Promise.all(
        Array.from({ length: IndexCoordinator.PROXY_WORKERS }, async () => {
          for (let src = this.proxyQ.shift(); src !== undefined && !this.disposed;) {
            try {
              if (
                !(await this.parkedOffline(`proxy\u0000${src}`, src)) &&
                !(await this.leftUnreadable("proxy", src, false))
              )
                await this.runProxy(src, ready.runner, ready.mods, markImporting);
            } catch (e) {
              this.onJobFailed("proxy", `proxy\u0000${src}`, e, src);
            }
            src = this.proxyQ.shift();
          }
        }),
      );
    } finally {
      if (importingShown) this.setImporting(false);
      this.proxyRunning = false;
    }
    // Work enqueued between the last queue read and `proxyRunning = false` saw a busy drain and
    // started none of its own, so it would sit until some later enqueue happened along.
    if (this.disposed) return;
    if (this.proxyQ.length > 0) void this.drainProxies();
    else this.lighter.stir();
  }

  /** One video's lighter copy. The code that makes it is loaded with the first one. */
  private async makeLighter(source: string, signal: AbortSignal): Promise<LighterResult> {
    const ready = await this.ready();
    if (!ready) return { outcome: "later", bytes: 0 };
    const { makeLighterCopy } = await import("../preview/lighterMaker");
    return makeLighterCopy(this.store, ready.runner, source, { signal, known: this.rowOf(source) });
  }

  /** ONE run of the engine at a time, and on its OWN drain rather than sharing the proxy pool.
   *
   *  whisper maps the whole ~465 MiB model per process, so two concurrent runs double that on a
   *  machine already running the editor. Separating the drains is what makes one worker safe:
   *  sharing the pool would have parked a poster behind a multi-minute transcription, and a
   *  preview the user is waiting on must never queue behind an index they did not ask for.
   *
   *  A run is one clip, or several short ones that share it (transcribeBatch.ts): every run of the
   *  engine costs a start-up that no clip shortens. */
  private async drainTranscripts(): Promise<void> {
    this.txRunning = true;
    const ready = await this.ready();
    if (!ready) {
      this.txRunning = false; // web build — no runner; indexing is desktop-only
      return;
    }
    // No signal: closing the project does not stop the transcription in progress (see the top).
    // Background: each run takes its turn before it starts (workGate.ts).
    const ctx = {
      store: this.store,
      runner: ready.runner,
      background: true,
      libraryRow: (abs: string) => this.rowOf(abs),
    } as ClientToolContext;
    try {
      // A crashed page's transcription still at work holds the whisper turn, but only once this page
      // has taken it over: before that, no turn here would wait for it (4i).
      await ready.mods.adoptTranscriptions();
      this.tools = ready;
      while (!this.disposed && !this.engineDown) {
        // What the planner reads may have changed since a file was left for the parts a request uses (a
        // hold on the chip that lapsed, a pace this PC measured): only then does it get another look.
        this.replanDeferred();
        if (this.txQ.length === 0) break;
        // The server's switches are asked for beside the work, never waited for: the answer can land while this
        // waits for its turn, so a batch is chosen by switches that are at most about ten minutes old.
        void refreshExportFlags();
        // One background whisper in the app at a time, and none starts while an export is queued
        // or running or a look's whisper runs. Closed while it waits: dropped with the queue.
        const waiting = this.showWaiting();
        // While it waits, the lengths the order lacks are read beside it, and the order is planned again as each
        // arrives (art-daddy/backlog#1081). Never before the turn: a turn that comes at once is not held for them.
        const hints = setTimeout(() => {
          this.hintsOn = true;
          this.readHints();
        }, 0);
        let release: (() => void) | null;
        try {
          release = await backgroundTurn("whisper", this.ac.signal);
        } finally {
          clearTimeout(hints);
          this.hintsOn = false;
          waiting();
        }
        if (!release) break;
        try {
          // Chosen once the turn is held, so a transcript somebody asked for while this waited goes first.
          const batch = await this.takeBatch(ctx, ready.mods);
          for (const job of batch) this.txCurrent.set(txKey(job), job);
          await this.runJobs(ctx, ready.mods, batch);
        } finally {
          this.txCurrent.clear();
          // What was told to the boundary of `runWhisper` was for this run only.
          for (const abs of this.notedNow.splice(0)) noteAudioLength(abs, null);
          release();
        }
      }
    } finally {
      this.txCurrent.clear();
      this.txRunning = false;
    }
    if (!this.disposed && !this.engineDown && this.txQ.length > 0) void this.drainTranscripts();
  }

  /** While an EXPORT holds the turn back, tell the status-bar chip so: a transcription waiting for the export is
   *  not a slow one (S2-04). Only for that reason: a wait for a look, or for another transcription, is not
   *  shown. The entry names the file that comes first in the order, and is re-named while it waits when a request
   *  or a new file comes before it ({@link relabelWaiting}). Local, never sent. Returns how to take the entry away,
   *  which is also done when the export ends. */
  private showWaiting(): () => void {
    const nothing = (): void => undefined;
    try {
      const head = this.ordered()[0];
      if (!head || !exportsBusyNow()) return nothing;
      const id = `queued-${++queuedSeq}`;
      const label = fileNameOf(head.source);
      const cores = Number(globalThis.navigator?.hardwareConcurrency);
      useSpeechJobs.getState().add({
        id,
        purpose: "index",
        label,
        work: [],
        spanS: null,
        phase: "waiting",
        stop: null,
        enqueuedAt: Date.now(),
        startedAt: null,
        firstWordsAt: null,
        endedAt: null,
        doneS: 0,
        rate: null,
        etaS: null,
        facts: {
          backend: null,
          gpuHeld: cpuOnlyNow(),
          noGpu: false,
          cores: Number.isFinite(cores) && cores > 0 ? cores : null,
          threads: null,
          exportsBusy: true,
        },
      });
      this.waitingChip = { id, label };
      const remove = (): void => {
        if (this.waitingChip?.id === id) this.waitingChip = null;
        try {
          useSpeechJobs.getState().dismiss(id);
        } catch {
          /* the list is the chip's: nothing here depends on it */
        }
      };
      const off = onExportsBusy((busy) => {
        if (!busy) remove();
      });
      return () => {
        off();
        remove();
      };
    } catch {
      return nothing;
    }
  }

  /** The chip's waiting entry names the file that comes first now: a request, a new file, a clip placed on the
   *  timeline or a length just read can come before the one it named. What the order now lacks is read too. */
  private relabelWaiting(): void {
    this.readHints();
    const chip = this.waitingChip;
    if (!chip || this.disposed) return;
    try {
      const head = this.ordered()[0];
      const label = head ? fileNameOf(head.source) : chip.label;
      if (label === chip.label) return;
      chip.label = label;
      useSpeechJobs.getState().patch(chip.id, { label });
    } catch {
      /* the list is the chip's: nothing here depends on it */
    }
  }

  /** The queue in the order it is taken (transcriptOrder.ts): the requests in the order they came, then every
   *  other file by when it is due, which a clip on the open timeline and a short length bring sooner. Of a long file, what
   *  is heard of it next counts (transcriptParts.ts). */
  private ordered(): TxJob[] {
    const pace = currentPaceModel();
    const parts = partsOn();
    return orderTranscripts(
      this.txQ.map((job) => {
        const stretches = this.stretchesOf(job);
        const item = {
          key: txKey(job),
          seq: job.seq,
          queuedAt: job.queuedAt,
          asked: job.asked,
          onTimeline: stretches !== undefined,
          seconds: this.lengths.get(job.source) ?? null,
          job,
        };
        if (job.window || !parts) return item;
        const { asked, seconds } = item;
        return { ...item, ...placeInOrder({ asked, seconds, stretches, left: job.left, pace }) };
      }),
    ).map((item) => item.job);
  }

  /** Read, beside the queue, the lengths the order lacks for the files that come first in it (at most
   *  BATCH_LOOKAHEAD of them, a few at once), only while the queue waits for its turn: each that arrives plans the
   *  order again ({@link relabelWaiting}). A hint and nothing more: nothing waits for it, and what a run holds is read
   *  again when the run is chosen. A file somebody waits for (or a part of one) needs no length, a file the session
   *  keeps out does not run, and one whose drive did not answer is not asked again for the order. */
  private readHints(): void {
    const tools = this.tools;
    if (!this.hintsOn || !tools || this.disposed || this.engineDown) return;
    for (const job of this.ordered().slice(0, BATCH_LOOKAHEAD)) {
      if (this.hinting.size >= HINT_READS_AT_ONCE) return;
      const source = job.source;
      if (job.urgent || job.window || this.lengths.has(source) || this.hinting.has(source))
        continue;
      if (this.slowReads.has(source) || this.keptOutThisSession(job)) continue;
      this.hinting.add(source);
      void this.readLength(tools.runner, tools.mods, source).then((read) => {
        this.hinting.delete(source);
        if (this.disposed) return;
        this.hear(source, read);
        this.relabelWaiting();
      });
    }
  }

  /** What a read tells the order: the length it read, or that the file's drive did not answer in time. */
  private hear(source: string, read: LengthRead): void {
    if (read.state === "stopped") return;
    if (read.state === "late") {
      this.slowReads.add(source);
      return;
    }
    this.slowReads.delete(source);
    this.lengths.set(source, read.seconds);
  }

  /** The jobs of the next run: the one that comes first in the order (transcriptOrder.ts), and the clips after it
   *  that share its run of the engine (transcribeBatch.ts). They leave the queue as they are taken. Never throws.
   *
   *  A file somebody waits for (or a part of one) is taken at once, and alone: no length is read to choose it. For any
   *  other, what decides (the cap that leaves a whole file for later, what shares its run) is the length of each file
   *  as it is now, read here, after the turn, each read within its own limit; a length read for the order never
   *  decides it. The head is read at every pick, even when an earlier read of it did not answer: one that does not
   *  answer now is a length nobody could tell, which runs, alone. A clip after it whose drive did not answer before is
   *  not waited for to share the run: it is read when it comes first. A file asked for while they are read stops the
   *  wait and goes first. */
  private async takeBatch(ctx: ClientToolContext, mods: IndexModules): Promise<TxJob[]> {
    // What this pick read, by job: each file is read once in it, so choosing again after a length moved the order
    // reads only what it had not read, and settles.
    const readOf = new Map<TxJob, LengthRead>();
    for (;;) {
      const order = this.ordered();
      const head = order[0];
      if (!head || this.disposed || this.engineDown) return [];
      if (head.urgent || head.window) return this.take([head]);
      // A file the person stopped, or the live check did, rides along in nobody's run: the head is checked
      // below (and leaves the queue), and the clips after it that are kept out are left where they are, to
      // be checked as the head when their turn comes. A batch would otherwise start them again (F2).
      const ahead = this.followers(order);
      const flags = ahead.map(flagsOf);
      // Only what could share the head's run is worth measuring. The head is measured at every pick, whatever an
      // earlier read of it said or did not say (a drive asleep then can answer now), unless the session keeps it out:
      // then it leaves the queue whatever its length.
      const todo = ahead.filter(
        (job, i) =>
          !readOf.has(job) &&
          (i === 0
            ? !this.keptOutThisSession(job)
            : !this.slowReads.has(job.source) && couldShare(flags[0], flags[i])),
      );
      if (todo.length > 0) {
        const reads = todo.map((job) => this.readLength(ctx.runner, mods, job.source));
        let wake!: () => void;
        const asked = new Promise<null>((resolve) => (wake = () => resolve(null)));
        this.askWake = wake;
        const got = await Promise.race([Promise.all(reads), asked]);
        if (this.askWake === wake) this.askWake = null;
        if (this.disposed || this.engineDown) return [];
        // Somebody asked for a file while the lengths were read: it goes first, now, and what was being read is let be.
        if (got === null) {
          void Promise.all(reads).then((late) => {
            if (!this.disposed) late.forEach((read, i) => this.hear(todo[i].source, read));
          });
          continue;
        }
        got.forEach((read, i) => {
          this.hear(todo[i].source, read);
          readOf.set(todo[i], read);
        });
        // A length just read can bring another file first, or change which clips come after it: the run is chosen
        // again by the order as it is now.
        continue;
      }
      // A whole file that this PC would take longer than the cap for is not started by itself: it leaves the
      // queue (the next file is the head now) and is neither a failure nor a reason to wait.
      if (this.heldBack(head, readOf.get(head)?.seconds ?? null)) continue;
      const picks = pickBatch(
        ahead.map((job, i) => ({ ...flags[i], seconds: readOf.get(job)?.seconds ?? null })),
        batchAudioCapSeconds(readPace()),
      );
      const taken = picks.map((i) => ahead[i]);
      // The boundary of `runWhisper` plans a whole file by the length read here, and never probes: it is told it for
      // this run only, and one that could not be told is no length at all there either.
      for (const job of taken) {
        const read = readOf.get(job);
        if (!read?.abs) continue;
        noteAudioLength(read.abs, read.seconds);
        if (read.seconds !== null) this.notedNow.push(read.abs);
      }
      return this.take(taken);
    }
  }

  /** The head of `order` and the clips after it that a run of it could take: at most BATCH_LOOKAHEAD, and none the
   *  session keeps out. */
  private followers(order: readonly TxJob[]): TxJob[] {
    return order
      .slice(0, BATCH_LOOKAHEAD)
      .filter((job, i) => i === 0 || !this.keptOutThisSession(job));
  }

  /** Take `jobs` out of the queue, for the run that starts now. */
  private take(jobs: readonly TxJob[]): TxJob[] {
    const taken: TxJob[] = [];
    for (const job of jobs) {
      const at = this.txQ.indexOf(job);
      if (at < 0) continue;
      this.txQ.splice(at, 1);
      taken.push(job);
    }
    return taken;
  }

  /** Is `job` a whole file that the session keeps the indexer from starting by itself: the person stopped
   *  it, or the live check did? A request's own job (a window, or one somebody is waiting on) never is. */
  private keptOutThisSession(job: TxJob): boolean {
    if (job.window || job.urgent) return false;
    const key = txKey(job);
    return wasCancelledByPerson(key) || isOnDemandThisSession(key);
  }

  /** Should the head of the queue be left for the parts a request uses? A whole file that nobody is
   *  waiting on (a request's own run, a window, is never held back here) is not started by itself when:
   *  the person cancelled it, or the live check stopped it, this session; or this PC projects it past the
   *  cap on the processor (`admitWholeFile`, the same planner and facts the boundary of `runWhisper`
   *  asks). It leaves the queue: a cancelled or stopped one for good, a planned one into `deferredQ`,
   *  where it waits for what the planner reads to change. Of a file past the cap, what the open timeline plays is
   *  heard first, when that alone fits it ({@link stretchesLeft}). Synchronous and never throws, so choosing a
   *  run takes no longer than it did. */
  private heldBack(head: TxJob, seconds: number | null): boolean {
    if (head.window || head.urgent) return false;
    const leave = (): void => {
      const at = this.txQ.indexOf(head);
      if (at >= 0) this.txQ.splice(at, 1);
    };
    if (this.keptOutThisSession(head)) {
      leave();
      return true;
    }
    head.overCap = this.overTheCap(head, seconds);
    if (!head.overCap || this.stretchesLeft(head).length > 0) return false;
    leave();
    this.deferJob(head);
    return true;
  }

  /** Would this PC take longer than the cap to hear all of `job`'s file, `seconds` long? A file heard one part at a time
   *  is let in once: a pace that reads slower for a minute does not leave it half heard. */
  private overTheCap(job: TxJob, seconds: number | null): boolean {
    if (seconds !== null && job.letIn === seconds) return false;
    if (job.refusedAt !== undefined && job.refusedAt === admissionSignature()) return true;
    const admission = admitWholeFile({
      file: fileNameOf(job.source),
      where: "indexer",
      audioS: seconds,
    });
    return admission?.plan === "ondemand";
  }

  /** Leave `job` for the parts a request uses, until what the planner reads changes. */
  private deferJob(job: TxJob): void {
    if (this.disposed) return;
    if (this.deferredQ.length === 0) this.deferredSignature = admissionSignature();
    if (!this.deferredQ.includes(job)) this.deferredQ.push(job);
  }

  /** Give the files left for the cap another look, but only when what the planner reads is not what it
   *  read when they were left: asking again with the same answers could only defer them again, and a
   *  queue that did that on every drain would spin. One of which the open timeline plays a stretch that is to be heard
   *  comes back for that ({@link stretchesLeft}): once it is heard, the stretch is done with. */
  private replanDeferred(): void {
    if (this.deferredQ.length === 0 || this.disposed) return;
    const changed = admissionSignature() !== this.deferredSignature;
    const back = this.deferredQ.filter((job) => changed || this.stretchesLeft(job).length > 0);
    for (const job of back) {
      this.deferredQ.splice(this.deferredQ.indexOf(job), 1);
      if (changed) job.overCap = false; // the cap is asked again when its turn comes
    }
    this.txQ.push(...back);
  }

  /** One read of a file's length as it is now, the whole of it within one limit ({@link LENGTH_READ_LIMIT_MS}): its path,
   *  then ffprobe of its header, never a length kept from an earlier read (a file written over keeps its path, and can
   *  keep its size and time written too). A read that does not answer in time is `late`, one stopped because the project
   *  closed or the queue was dropped is `stopped`, and a length that cannot be told (ffprobe failed or said nothing) is an
   *  answered null. Never throws. */
  private async readLength(
    runner: CommandRunner,
    mods: IndexModules,
    source: string,
  ): Promise<LengthRead> {
    const stop = new AbortController();
    const quit = (): void => stop.abort();
    const timer = setTimeout(quit, lengthReadLimitMs);
    const reads = this.reads.signal;
    if (reads.aborted) stop.abort();
    else reads.addEventListener("abort", quit, { once: true });
    let abs: string | null = null;
    try {
      abs = (await within(this.store.resolveRef(source), stop.signal)) ?? source;
      const seconds = await within(
        mods.sourceDurationSeconds(runner, abs, { fresh: true, signal: stop.signal }),
        stop.signal,
      );
      const known = Number.isFinite(seconds) && seconds > 0 ? seconds : null;
      return { abs, seconds: known, state: "answered" };
    } catch {
      if (!stop.signal.aborted) return { abs, seconds: null, state: "answered" };
      return { abs, seconds: null, state: reads.aborted ? "stopped" : "late" };
    } finally {
      clearTimeout(timer);
      reads.removeEventListener("abort", quit);
    }
  }

  /** Stop every length read at work: the project closed, or the queue was dropped. */
  private stopReads(): void {
    this.reads.abort();
    this.reads = new AbortController();
  }

  /** Transcribe `batch`: one job as it always was, or several that share one run of the engine. What fails
   *  is reported against its own file; failing to START the engine counts once for the run, however many
   *  files were in it. */
  private async runJobs(
    ctx: ClientToolContext,
    mods: IndexModules,
    batch: readonly TxJob[],
  ): Promise<void> {
    // A video with no audio track is not a failure to report — there is simply nothing to
    // transcribe. Asking ffmpeg for an audio-only output of one fails with "Output file
    // does not contain any stream", which read as a broken transcriber. Nor is a file marked as
    // one ffmpeg cannot open, unless somebody asked for it.
    const live: TxJob[] = [];
    for (const job of batch)
      if (
        !(await this.parkedOffline(txKey(job), job.source, job)) &&
        !(await this.leftUnreadable("transcript", job.source, !!(job.urgent || job.window))) &&
        (await this.hasAudio(ctx, mods, job.source))
      )
        live.push(job);
    if (live.length === 0) return;
    const language = live[0].language || undefined;
    let outcomes: BatchOutcome[];
    try {
      if (live.length === 1) {
        const [job] = live;
        if (job.window) {
          const abs = (await this.store.resolveRef(job.source)) ?? job.source;
          await mods.runWhisper(ctx, abs, undefined, language, job.window);
        } else {
          await this.hearFile(ctx, mods, job, language);
        }
        outcomes = [{ ok: true, existed: false }];
      } else {
        outcomes = await mods.ensureTranscripts(
          ctx,
          live.map((job) => job.source),
          undefined,
          language,
        );
      }
    } catch (error) {
      outcomes = live.map(() => ({ ok: false, error }));
    }
    let engineError: { error: unknown } | null = null;
    const engineHit: TxJob[] = [];
    for (const [i, job] of live.entries()) {
      const outcome = outcomes[i] ?? { ok: false, error: new Error("transcription did not run") };
      if (outcome.ok) {
        this.clearFailure(txKey(job)); // it failed before, and is done now
        this.engineStarted();
        continue;
      }
      // Not a failure of the file or of the engine, and nothing to report: a file left for the parts a
      // request uses (the cap, at the boundary or by the live check), or one the person stopped.
      if (isSpeechDeferred(outcome.error)) {
        if (outcome.error.stopped) markOnDemandThisSession(txKey(job));
        else {
          job.overCap = true;
          job.refusedAt = admissionSignature();
          this.deferJob(job);
        }
        continue;
      }
      if (isSpeechCancelled(outcome.error)) {
        markCancelledByPerson(txKey(job));
        continue;
      }
      if (mods.isSpeechEngineUnavailable(outcome.error)) {
        engineError ??= { error: outcome.error };
        engineHit.push(job);
      }
      // Gone between the check and the run: the same fact, found later.
      else if (!(await this.parkedOffline(txKey(job), job.source, job)))
        this.onJobFailed("transcript", txKey(job), outcome.error, job.source, job);
    }
    if (engineError) this.onEngineUnavailable(engineError.error, engineHit);
  }

  /** Hear the whole file `job` names. A long one is heard one part at a time, what the open timeline plays of it before
   *  the rest (transcriptParts.ts): with this turn one part, and the job goes back into the queue with what is left, so
   *  what waits behind it has its turn. Of a file over the cap, one somebody asked for included, only what the timeline
   *  plays is heard, and then it is left for the parts a request uses. */
  private async hearFile(
    ctx: ClientToolContext,
    mods: IndexModules,
    job: TxJob,
    language: string | undefined,
  ): Promise<void> {
    let seconds: number | null = null;
    if (partsOn()) {
      seconds = await this.lengthNow(ctx, mods, job);
      if (this.disposed) return; // closed while its length was read: dropped with the queue
    }
    // Chosen with no length read, so nothing has asked the cap about it yet (takeBatch).
    if (job.urgent) job.overCap = seconds !== null && this.overTheCap(job, seconds);
    const rest = !job.overCap;
    const pace = currentPaceModel();
    if (seconds === null || (rest && !isLong(seconds * 1000, partLengthMs(pace)))) {
      await mods.ensureTranscript(ctx, job.source, undefined, language);
      return;
    }
    const of = this.stretchesOf(job) ?? [];
    const first = rest ? stretchesFirst(of, seconds, pace) : this.stretchesLeft(job);
    const letIn = job.letIn === seconds;
    const left =
      rest || first.length > 0
        ? await mods.hearNextPart(ctx, job.source, language, {
            first,
            rest,
            letIn,
            closed: () => this.disposed,
          })
        : null;
    if (this.disposed) return;
    if (rest) job.letIn = seconds;
    else if (!left) job.done = [...(job.done ?? []), ...first];
    if (left) {
      job.left = { of, ahead: first.length > 0, first: left.first, seconds: left.leftS };
      this.attempts.delete(txKey(job)); // it gets on: what failed before was not for good
      this.txQ.push(job);
    } else if (!rest) this.deferJob(job);
    this.relabelWaiting();
  }

  /** The length of the file a run is about to hear, as the boundary of `runWhisper` knows it: what was read when the run
   *  was chosen, and for a file somebody waits for, which is chosen with no length read, read now. */
  private async lengthNow(
    ctx: ClientToolContext,
    mods: IndexModules,
    job: TxJob,
  ): Promise<number | null> {
    if (!job.urgent) {
      const abs = (await this.store.resolveRef(job.source)) ?? job.source;
      return knownAudioLength(abs);
    }
    const read = await this.readLength(ctx.runner, mods, job.source);
    this.hear(job.source, read);
    if (read.abs === null || read.seconds === null) return null;
    noteAudioLength(read.abs, read.seconds);
    this.notedNow.push(read.abs);
    return read.seconds;
  }

  /** ONE at a time, on its own drain: a whole file's decode, which a poster must not queue behind,
   *  nor a look's span behind a multi-minute transcription. */
  private async drainLoudness(): Promise<void> {
    this.loudRunning = true;
    const ready = await this.ready();
    if (!ready) {
      this.loudRunning = false; // web build — no runner; indexing is desktop-only
      this.settleLooks({ error: "loudness cannot be measured here" });
      return;
    }
    // No signal: closing the project does not stop the measurement in progress (see the top).
    const ctx = {
      store: this.store,
      runner: ready.runner,
      background: true,
      libraryRow: (abs: string) => this.rowOf(abs),
    } as ClientToolContext;
    try {
      for (let job = this.loudQ.shift(); job !== undefined && !this.disposed;) {
        const key = loudKey(job);
        this.loudCurrent = key;
        // One background measurement in the app at a time, none while an export is queued or
        // running or a look's whisper runs (workGate.ts). Closed while it waits: dropped.
        const release = await backgroundTurn("loudness", this.ac.signal);
        if (!release) break;
        let got: Measured;
        try {
          got = await this.measure(ctx, ready.mods, job, key);
        } finally {
          release();
        }
        this.loudCurrent = null;
        const look = this.looks.get(key);
        if (look) {
          this.looks.delete(key);
          look.settle(got);
        }
        job = this.loudQ.shift();
      }
    } finally {
      this.loudCurrent = null;
      this.loudRunning = false;
    }
    if (!this.disposed && this.loudQ.length > 0) void this.drainLoudness();
  }

  /** One job's figures, or why there are none. Only a measurement that FAILED is a failure: an
   *  offline file is parked, a file with no sound has nothing to measure, and a file marked as one
   *  ffmpeg cannot open is not measured again unless a look is waiting on it. */
  private async measure(
    ctx: ClientToolContext,
    mods: IndexModules,
    job: LoudJob,
    key: string,
  ): Promise<Measured> {
    try {
      if (await this.parkedOffline(key, job.source)) return { error: "the file is offline" };
      if (await this.leftUnreadable("loudness", job.source, this.looks.has(key)))
        return { error: "the file cannot be read as media" };
      if (!(await this.hasAudio(ctx, mods, job.source))) return { error: "the file has no sound" };
      const abs = (await this.store.resolveRef(job.source)) ?? job.source;
      const got = await mods.measureLoudness(ctx, abs, job.start, job.end);
      if ("error" in got) this.onJobFailed("loudness", key, got.error, job.source);
      return got;
    } catch (e) {
      this.onJobFailed("loudness", key, e, job.source);
      return { error: `loudness could not be measured: ${String(e)}` };
    }
  }

  /** Is there any sound here? A probe that cannot answer says yes: losing a transcript or a
   *  measurement to an ffprobe hiccup is worse than one clear failure downstream. */
  private async hasAudio(
    ctx: ClientToolContext,
    mods: IndexModules,
    source: string,
  ): Promise<boolean> {
    try {
      const abs = await this.store.resolveRef(source);
      if (!abs) return true; // let ensureTranscript report the missing file
      return await mods.sourceHasAudio(ctx, abs);
    } catch {
      return true;
    }
  }

  /** The engine could not START. That is the machine's state, not this asset's, so retrying the
   *  next file repeats it exactly — stop the pass and say so ONCE instead of once per asset. The person is told at the
   *  first refusal, so that one clip is never a silent failure; after {@link MAX_ENGINE_ATTEMPTS} the queue is dropped.
   *  The files it kept from running are remembered, so that Retry on the status bar can put them back. */
  private onEngineUnavailable(err: unknown, hit: readonly TxJob[]): void {
    if (this.disposed || this.engineDown) return;
    this.droppedByEngine.push(...hit);
    this.engineAttempts += 1;
    if (this.engineAttempts >= MAX_ENGINE_ATTEMPTS) {
      this.engineDown = true;
      this.droppedByEngine.push(...this.txQ.splice(0));
      this.stopReads();
      // Names are taken out before the cut: a path cut at its front no longer reads as one.
      reportAppError(
        `speech engine unavailable, transcription disabled: ${scrubPrivateText(String(err)).slice(-160)}`,
      );
    }
    this.showEngineFailure(err);
  }

  /** A transcription made it through the engine: whatever kept it from starting before has passed, so its notice
   *  goes, and what it kept from running is put back. */
  private engineStarted(): void {
    if (this.engineAttempts === 0 || this.engineDown) return;
    this.engineAttempts = 0;
    useSpeechFailures.getState().clear(this.owner, ENGINE_FAILURE_ID);
    this.requeueDroppedByEngine();
  }

  private showEngineFailure(err: unknown): void {
    try {
      const { reason, message } = classifyTranscriptFailure(err);
      useSpeechFailures.getState().record({
        id: ENGINE_FAILURE_ID,
        owner: this.owner,
        label: null,
        reason,
        message,
        at: Date.now(),
        attempts: this.engineAttempts,
        willRetry: false,
        // Windows would not let the engine run: the notice names that, and what the person can do about it.
        ...((err as { blocked?: unknown } | null)?.blocked === true ? { blocked: true } : {}),
      });
    } catch {
      /* the status bar's list: nothing in the queue depends on it */
    }
  }
}
