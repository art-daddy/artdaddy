// The app process's job supervisor (src-tauri/src/jobs.rs), as the page sees it (3h part 7).
//
// An export's ffmpeg runs there, not under the page, so a crash of the page neither kills the
// render nor loses its result: the next page lists the jobs and commits what ended while no page
// was there. The page still does all the thinking (the plan, the checks, the rename, the project's
// records); the supervisor only runs the process, in order, and remembers how it ended.
import type { CommandResult, CommandRunner } from "./command";
import type { AssFile } from "./assScratch";
import { listedFiles, refuseCopyPaths, refuseCopyReads } from "./copyFolders";
import { windowsBlocked } from "./helperBlocked";
import { copiesStopped, copyInTheWay, holdCopiesBack } from "./workGate";

export type JobState = "queued" | "running" | "exited";

/** The programs the app process will run as a job: the logical names of `SIDECARS` in
 *  src-tauri/src/jobs.rs, its twin (a test holds the two together). */
export const JOB_PROGRAMS = ["ffmpeg", "whisper-cli"] as const;
export type JobProgram = (typeof JOB_PROGRAMS)[number];
export const EXPORT_PROTOCOL_VERSION = 20;

export interface JobView {
  id: string;
  lane: string;
  state: JobState;
  step?: number;
  code: number | null;
  /** Ended by Cancel (or by the app exiting), whatever its exit code says. */
  killed: boolean;
  /** A page has committed its file; only the project follow-ups may still be outstanding. */
  committed: boolean;
  meta: Record<string, unknown>;
  stdout_tail: string;
  stderr_head: string;
  stderr_elided: number;
  stderr_tail: string;
  queued_at: number;
  started_at: number | null;
  ended_at: number | null;
  /** For an export whose render failed, the evidence of the step the app process selected as the one it failed on, alone: all
   *  that step printed, and what the app process told of its end (jobs.rs `JobView::failed_step_stderr`), kept as the whole
   *  output is. A failure of the graphics chip is read from it, never from what another step said (exportQueue.ts
   *  `chipFailureOf`); the whole output stays for the report. Absent for every other job and end. */
  failed_step_stderr?: string;
}

export interface JobSpec {
  id: string;
  lane: string;
  program: JobProgram;
  args: string[];
  steps?: string[][];
  cwd?: string | null;
  meta: Record<string, unknown>;
}

export interface JobSupervisor {
  readonly delivery?: ExportDeliveryPort;
  /** Queue the job on its lane; resolves with how many jobs are ahead of it. `handOver`, when given, is asked after the supervisor's last
   *  wait before the job is handed to the app process, with nothing awaited between its answer and the hand-over: false hands nothing over,
   *  and the submission rejects with {@link HandOverRefused}. */
  submit(spec: JobSpec, handOver?: () => boolean): Promise<number>;
  /** Cancel: a queued job never starts, a running one is killed. False once it has ended. */
  kill(id: string): Promise<boolean>;
  list(): Promise<JobView[]>;
  /** Record that the job's file was committed, before the project follow-ups. */
  commit(id: string): Promise<boolean>;
  /** Drop an ended job once the page is done with it. */
  forget(id: string): Promise<boolean>;
  /** This run of the app: the same across page reloads, new after a restart. */
  launchId(): Promise<string>;
  /** Every change of every job, and every chunk a running job prints. Returns the unsubscribe. */
  subscribe(
    onChange: (job: JobView) => void,
    onStdout?: (id: string, chunk: string) => void,
  ): () => void;
}

export interface ExportDelivery {
  version: number;
  id: string;
  project_dir: string;
  stage_path: string;
  dest_path: string;
  state: "prepared" | "verified" | "publishing" | "published" | "cancelled" | "failed";
  identity: { sha256: string; size: number } | null;
  created_at: number;
  followups_done: boolean;
  /** The launch of the app that admitted it ({@link JobSupervisor.launchId}). Absent in a record an older version kept. */
  admitted_launch?: string | null;
  /** Whether everybody who is to hear how it ended has: its record can be open long after (a library that would not take the file), and its file in
   *  place before. Absent in a record an older version kept, which does not know. */
  told?: boolean | null;
  source?: ExportDeliverySource;
  /** The encoder ended well: the finished film is whole on the disk, saved or not. */
  producer_complete?: boolean;
  /** The film waits to be saved and holds its name against no export (jobs.rs `set_aside`); only the app process's `list`
   *  says so. */
  set_aside?: boolean;
  /** The failed export this one is the app's own restart of: it replaces no file and reads only what that one read. */
  restart_of?: string;
}

export type ExportDeliverySource =
  { kind: "render"; paths: string[] } | { kind: "copy"; path: string; media_ref: string };

export interface ExportDeliveryPort {
  protocol(): Promise<number>;
  stageScratch(id: string, files: readonly AssFile[], fonts: readonly string[]): Promise<string>;
  /** The person has just chosen `destPath` with Save As, for an export not admitted yet: until `release(token)`, a film that
   *  waits to be saved goes beside that name (jobs.rs `claim_export_name`). */
  claim(token: string, destPath: string): Promise<void>;
  release(token: string): Promise<void>;
  prepare(
    id: string,
    projectDir: string,
    stagePath: string,
    destPath: string,
    source: ExportDeliverySource,
    /** The person chose `destPath` with Save As for this export (see `publish`). */
    replace?: boolean,
    /** See {@link ExportDelivery.restart_of}. */
    restartOf?: string,
  ): Promise<ExportDelivery>;
  verify(id: string): Promise<ExportDelivery>;
  /** Saves the checked film. Nothing at its destination is replaced - it is saved under a new name beside it, returned as
   *  `dest_path` - unless `replace` is asked and the export was admitted with it. */
  publish(id: string, replace?: boolean): Promise<ExportDelivery>;
  cancel(id: string): Promise<boolean>;
  /** `unchecked`: how the page's own check of the film ended, when it made one and failed (exportQueue.ts `RunOutcome`). */
  fail(id: string, options?: { unchecked?: boolean }): Promise<boolean>;
  complete(id: string): Promise<boolean>;
  /** Note that the export's end was told ({@link ExportDelivery.told}). */
  told(id: string): Promise<boolean>;
  copy(id: string): Promise<void>;
  list(): Promise<ExportDelivery[]>;
}

/** A job's stderr as one string: both ends, with what was dropped between them marked. */
export function jobStderr(
  job: Pick<JobView, "stderr_head" | "stderr_elided" | "stderr_tail">,
): string {
  if (!job.stderr_elided) return job.stderr_head + job.stderr_tail;
  return `${job.stderr_head}\n…[${job.stderr_elided} bytes elided]…\n${job.stderr_tail}`;
}

/** What a run of `job` returns to its caller, the way a CommandRunner reports a process. */
export function jobResult(job: JobView): CommandResult {
  if (job.killed) return { code: -1, stdout: job.stdout_tail, stderr: "cancelled" };
  return { code: job.code ?? -1, stdout: job.stdout_tail, stderr: jobStderr(job) };
}

class TauriJobSupervisor implements JobSupervisor {
  // A job's own command goes through `launchSpec` (tauri.ts), which refuses one that would read a lighter copy of a
  // video (copyFolders.ts). The files an export names beside it (in its lists, as what it is made of, in the command of
  // its sound) are held to the same rule here.
  readonly delivery: ExportDeliveryPort = {
    protocol: () => this.invoke<number>("jobs_export_protocol"),
    claim: (token, destPath) => this.invoke<void>("jobs_claim_export_name", { token, destPath }),
    release: (token) => this.invoke<void>("jobs_release_export_name", { token }),
    stageScratch: async (id, files, fonts) => {
      refuseCopyPaths([...files.flatMap((f) => listedFiles(f.content)), ...fonts]);
      return this.invoke<string>("jobs_stage_render_scratch", { id, files, fonts });
    },
    prepare: async (id, projectDir, stagePath, destPath, source, replace, restartOf) => {
      refuseCopyPaths(source.kind === "copy" ? [source.path] : source.paths);
      return this.invoke<ExportDelivery>("jobs_prepare_export", {
        id,
        projectDir,
        stagePath,
        destPath,
        source,
        ...(replace ? { replace } : {}),
        ...(restartOf ? { restartOf } : {}),
      });
    },
    verify: (id) => this.invoke<ExportDelivery>("jobs_verify_export", { id }),
    publish: (id, replace) =>
      this.invoke<ExportDelivery>("jobs_publish_export", {
        id,
        ...(replace ? { replace } : {}),
      }),
    cancel: (id) => this.invoke<boolean>("jobs_cancel_export", { id }),
    fail: (id, options) =>
      this.invoke<boolean>("jobs_fail_export", {
        id,
        ...(options?.unchecked === undefined ? {} : { unchecked: options.unchecked }),
      }),
    complete: (id) => this.invoke<boolean>("jobs_complete_export", { id }),
    told: (id) => this.invoke<boolean>("jobs_export_told", { id }),
    copy: (id) => this.invoke<void>("jobs_copy_export", { id }),
    list: () => this.invoke<ExportDelivery[]>("jobs_export_intents"),
  };
  private readonly changeFns = new Set<(job: JobView) => void>();
  private readonly stdoutFns = new Set<(id: string, chunk: string) => void>();
  private listening: Promise<void> | null = null;
  /** By job, what lets lighter copies be made again: none is while a job this page handed over waits or runs. */
  private readonly holding = new Map<string, () => void>();

  private async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(cmd, args);
  }
  private listen(): Promise<void> {
    this.listening ??= (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      await listen<JobView>("jobs:changed", (e) => {
        if (e.payload.state === "exited") this.over(e.payload.id);
        for (const fn of this.changeFns) fn(e.payload);
      });
      await listen<{ id: string; chunk: string }>("jobs:stdout", (e) => {
        for (const fn of this.stdoutFns) fn(e.payload.id, e.payload.chunk);
      });
    })();
    return this.listening;
  }
  private over(id: string): void {
    this.holding.get(id)?.();
    this.holding.delete(id);
  }
  async submit(spec: JobSpec, handOver?: () => boolean): Promise<number> {
    const sound = spec.meta.renderAudio as { args?: unknown } | undefined;
    if (Array.isArray(sound?.args)) refuseCopyReads("ffmpeg", sound.args, spec.cwd);
    this.over(spec.id); // handed over before: it holds them back once
    this.holding.set(spec.id, holdCopiesBack());
    try {
      await this.listen(); // before the job exists, so its first change cannot be missed
      // Started by the app's rules for the program, as the page's own runner starts it: ffmpeg's, and
      // whisper-cli's DLL folder as its working directory, without which it never loads on Windows.
      const { launchSpec } = await import("./tauri");
      const launch = await launchSpec(spec.program, spec.args, spec.cwd);
      const steps = spec.steps
        ? await Promise.all(
            spec.steps.map(async (args) => (await launchSpec(spec.program, args, spec.cwd)).args),
          )
        : undefined;
      if (copyInTheWay()) await copiesStopped();
      const { invoke } = await import("@tauri-apps/api/core");
      // The last wait is behind: what `handOver` answers now is what the app process is handed.
      if (handOver && !handOver()) throw new HandOverRefused();
      return await invoke<number>(steps?.length ? "jobs_submit_sequence" : "jobs_submit", {
        spec: { ...spec, ...launch, ...(steps ? { steps } : {}) },
      });
    } catch (error) {
      this.over(spec.id);
      throw error;
    }
  }
  kill(id: string): Promise<boolean> {
    return this.invoke<boolean>("jobs_kill", { id });
  }
  async list(): Promise<JobView[]> {
    await this.listen();
    return this.invoke<JobView[]>("jobs_list");
  }
  commit(id: string): Promise<boolean> {
    return this.invoke<boolean>("jobs_commit", { id });
  }
  forget(id: string): Promise<boolean> {
    this.over(id);
    return this.invoke<boolean>("jobs_forget", { id });
  }
  launchId(): Promise<string> {
    return this.invoke<string>("jobs_launch_id");
  }
  subscribe(
    onChange: (job: JobView) => void,
    onStdout?: (id: string, chunk: string) => void,
  ): () => void {
    void this.listen();
    this.changeFns.add(onChange);
    if (onStdout) this.stdoutFns.add(onStdout);
    return () => {
      this.changeFns.delete(onChange);
      if (onStdout) this.stdoutFns.delete(onStdout);
    };
  }
}

let current: Promise<JobSupervisor | null> | null = null;

/** The app's supervisor, or null outside the desktop app (unit tests, the e2e harness, the web
 *  build), where the page runs its processes itself as before. */
export function jobSupervisor(): Promise<JobSupervisor | null> {
  current ??= (async () => {
    if (typeof window === "undefined" || !(window.__TAURI_INTERNALS__ ?? window.__TAURI__))
      return null;
    try {
      const sup = new TauriJobSupervisor();
      await sup.launchId();
      if ((await sup.delivery.protocol()) !== EXPORT_PROTOCOL_VERSION)
        throw new Error("unsupported native exporter protocol");
      return sup;
    } catch (error) {
      throw new Error(
        `desktop exporter is unavailable or outdated; restart with the matching client (${String(error)})`,
      );
    }
  })();
  return current;
}

/** Tests only. */
export function __setJobSupervisor(sup: JobSupervisor | null): void {
  current = Promise.resolve(sup);
}

/** Tests only: back to detecting the app. */
export function __resetJobSupervisor(): void {
  current = null;
}

/** What a run reports when its `handOver` refused it ({@link supervisedRunner}): nothing was handed to the app process. */
export const HAND_OVER_REFUSED = "the render was not handed over: nothing was started";

/** A submission whose `handOver` said no ({@link JobSupervisor.submit}): nothing was handed to the app process. */
export class HandOverRefused extends Error {
  constructor() {
    super(HAND_OVER_REFUSED);
    this.name = "HandOverRefused";
  }
}

/** A runner whose first ffmpeg run becomes job `id` in the supervisor, so the process outlives
 *  the page; anything else (the ffprobe that checks the result) runs on `base` as usual. Resolves
 *  like the runner it replaces: when the process ends, with its code and output, or "cancelled"
 *  once `signal` aborts. If the page dies first, the next page finds the job by its id. `handOver`, when given, is asked by the
 *  supervisor after its last wait before the job is handed over (its launch prepared, its IPC loaded), with nothing awaited between its
 *  answer and the hand-over: false hands nothing over, and the run resolves as a process that never started ({@link HAND_OVER_REFUSED}). */
export function supervisedRunner(
  base: CommandRunner,
  sup: JobSupervisor,
  job: { id: string; lane: string; meta: Record<string, unknown>; handOver?: () => boolean },
): CommandRunner {
  let used = false;
  const runner: CommandRunner = {
    runSequence(steps, signal, cwd, onStdout, audio) {
      if (used || !steps.length)
        return Promise.resolve({
          code: -1,
          stdout: "",
          stderr: "render sequence already submitted or empty",
        });
      used = true;
      return runAsJob(
        sup,
        {
          id: job.id,
          lane: job.lane,
          program: "ffmpeg",
          args: steps[0].args,
          steps: steps.slice(1).map((step) => step.args),
          cwd: cwd ?? null,
          meta: {
            ...job.meta,
            scratch: cwd ?? null,
            ...(audio ? { renderAudio: { args: [...audio.args], duration: audio.duration } } : {}),
          },
        },
        signal,
        onStdout,
        job.handOver,
      );
    },
    run(program, args, signal, cwd, onStdout) {
      if (program !== "ffmpeg" || used) return base.run(program, args, signal, cwd, onStdout);
      used = true;
      return runAsJob(
        sup,
        {
          id: job.id,
          lane: job.lane,
          program: "ffmpeg",
          args,
          cwd: cwd ?? null,
          // The scratch dir goes with the job: a page that commits it later has to remove it.
          meta: { ...job.meta, scratch: cwd ?? null },
        },
        signal,
        onStdout,
        job.handOver,
      );
    },
  };
  if (sup.delivery && job.lane === "export")
    durableScratchRunners.set(runner, { delivery: sup.delivery, id: job.id });
  return runner;
}

const durableScratchRunners = new WeakMap<
  CommandRunner,
  { delivery: ExportDeliveryPort; id: string }
>();
export function jobOwnsScratch(runner: CommandRunner): boolean {
  return durableScratchRunners.has(runner);
}

export function stageJobScratch(
  runner: CommandRunner,
  files: readonly AssFile[],
  fonts: readonly string[],
): Promise<string> {
  const owner = durableScratchRunners.get(runner);
  if (!owner) throw new Error("render staging requires its admitted native owner");
  return owner.delivery.stageScratch(owner.id, files, fonts);
}

/** Run `spec` as a job of the app process and resolve the way a CommandRunner reports a process:
 *  when it ends, with its code and output, or "cancelled" once `signal` aborts (the job is killed).
 *  If the page dies first, the job runs on, and the next page finds it by its id. `handOver` goes to the supervisor's `submit`: refused,
 *  nothing started, and the run resolves as such a process ({@link HAND_OVER_REFUSED}). */
export function runAsJob(
  sup: JobSupervisor,
  spec: JobSpec,
  signal?: AbortSignal,
  onStdout?: (chunk: string) => void,
  handOver?: () => boolean,
): Promise<CommandResult> {
  if (signal?.aborted) return Promise.resolve({ code: -1, stdout: "", stderr: "cancelled" });
  return new Promise<CommandResult>((resolve) => {
    let done = false;
    const finish = (r: CommandResult) => {
      if (done) return;
      done = true;
      stop();
      signal?.removeEventListener("abort", onAbort);
      // A job Windows would not let start is told as the page's runs are (helperBlocked.ts, art-daddy/backlog#757). Not
      // the speech engine's: its one launch place reads how its own start ended (transcribe.ts, speechEngineStart.ts).
      resolve(spec.program === "whisper-cli" ? r : (windowsBlocked(spec.program, r) ?? r));
    };
    const stop = sup.subscribe(
      (v) => {
        if (v.id === spec.id && v.state === "exited") finish(jobResult(v));
      },
      (id, chunk) => {
        if (id !== spec.id || !onStdout) return;
        try {
          onStdout(chunk);
        } catch {
          /* a progress consumer must never fail the job */
        }
      },
    );
    const onAbort = () => void sup.kill(spec.id).catch(() => undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    sup
      .submit(spec, handOver)
      .then(async () => {
        // Cancelled while the job was being handed over: the kill may have reached the
        // supervisor before the job did, so send it again now that the job exists.
        if (signal?.aborted) await sup.kill(spec.id).catch(() => false);
        // It may have ended before this page was listening for it.
        const now = (await sup.list()).find((v) => v.id === spec.id);
        if (now?.state === "exited") finish(jobResult(now));
      })
      .catch((e) =>
        finish(
          e instanceof HandOverRefused
            ? { code: -1, stdout: "", stderr: HAND_OVER_REFUSED }
            : { code: -1, stdout: "", stderr: `could not start ${spec.program}: ${String(e)}` },
        ),
      );
  });
}

/** Resolve with job `id` once it has ended (at once if it already has), or null when the app
 *  process does not have it. Shared by every page that follows a job it did not start. */
export function whenJobEnds(sup: JobSupervisor, id: string): Promise<JobView | null> {
  return new Promise((resolve) => {
    let done = false;
    const end = (v: JobView | null) => {
      if (done) return;
      done = true;
      stop();
      resolve(v);
    };
    const stop = sup.subscribe((v) => {
      if (v.id === id && v.state === "exited") end(v);
    });
    // It may have ended before this page was listening.
    void sup.list().then(
      (all) => {
        const now = all.find((v) => v.id === id);
        if (!now) end(null);
        else if (now.state === "exited") end(now);
      },
      () => end(null),
    );
  });
}
