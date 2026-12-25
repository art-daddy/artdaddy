// An in-memory stand-in for the app process's job supervisor (src-tauri/src/jobs.rs), with the
// same rules its Rust tests pin: one job per lane at a time, in order; Cancel ends a queued job
// before it starts and kills a running one; commit and forget only after the job ended. A test
// plays the process: it decides what a started job writes, prints and exits with.
import {
  HandOverRefused,
  JOB_PROGRAMS,
  type JobSpec,
  type JobSupervisor,
  type JobView,
  type ExportDelivery,
  type ExportDeliveryPort,
} from "../tools/jobSupervisor";

export class FakeJobs implements JobSupervisor {
  delivery?: ExportDeliveryPort;
  readonly submitted: JobSpec[] = [];
  /** Jobs whose process was started, in order. */
  readonly started: string[] = [];
  readonly killed: string[] = [];
  readonly committed: string[] = [];
  readonly forgotten: string[] = [];
  /** Called when a job starts, as the process would: write its output file here. */
  onStart: (spec: JobSpec) => void | Promise<void> = () => {};
  /** Take a moment to accept a job, as an IPC round trip does. */
  slowSubmit = false;
  private readonly jobs = new Map<string, JobView>();
  private readonly order: string[] = [];
  private readonly lanes = new Map<string, { running: string | null; queue: string[] }>();
  private readonly changeFns = new Set<(v: JobView) => void>();
  private readonly stdoutFns = new Set<(id: string, chunk: string) => void>();
  private readonly resumedFns = new Set<() => void>();
  private readonly copies = new Map<string, Promise<void>>();

  constructor(readonly launch = "launch-test") {}

  restoreJob(view: JobView): void {
    if (!this.jobs.has(view.id)) this.order.push(view.id);
    this.jobs.set(view.id, { ...view });
    this.emit(view.id);
  }

  private emit(id: string): void {
    const v = this.jobs.get(id);
    if (!v) return;
    for (const fn of [...this.changeFns]) fn({ ...v });
  }

  private pump(lane: string): void {
    const l = this.lanes.get(lane);
    if (!l || l.running) return;
    const id = l.queue.shift();
    if (!id) return;
    l.running = id;
    this.started.push(id);
    const v = this.jobs.get(id)!;
    v.state = "running";
    v.started_at = Date.now();
    this.emit(id);
    void this.onStart(this.submitted.find((s) => s.id === id)!);
  }

  async submit(spec: JobSpec, handOver?: () => boolean): Promise<number> {
    if (this.slowSubmit) await new Promise((r) => setTimeout(r, 0));
    // Asked after the last wait, as the app's own supervisor asks it (jobSupervisor.ts).
    if (handOver && !handOver()) throw new HandOverRefused();
    if (!(JOB_PROGRAMS as readonly string[]).includes(spec.program))
      throw new Error(`'${spec.program}' cannot be run as a job`);
    if (this.jobs.has(spec.id)) throw new Error(`job ${spec.id} already exists`);
    this.submitted.push(spec);
    const l = this.lanes.get(spec.lane) ?? { running: null, queue: [] };
    this.lanes.set(spec.lane, l);
    const position = l.queue.length + (l.running ? 1 : 0);
    l.queue.push(spec.id);
    this.order.push(spec.id);
    this.jobs.set(spec.id, {
      id: spec.id,
      lane: spec.lane,
      state: "queued",
      code: null,
      killed: false,
      committed: false,
      meta: spec.meta,
      stdout_tail: "",
      stderr_head: "",
      stderr_elided: 0,
      stderr_tail: "",
      queued_at: Date.now(),
      started_at: null,
      ended_at: null,
    });
    this.emit(spec.id);
    this.pump(spec.lane);
    return position;
  }

  queueCopy(delivery: ExportDelivery): void {
    if (delivery?.source?.kind !== "copy")
      throw new Error("copy requires an admitted library source");
    const id = delivery.id;
    if (this.jobs.has(id)) return;
    this.order.push(id);
    this.jobs.set(id, {
      id,
      lane: "export",
      state: "queued",
      code: null,
      killed: false,
      committed: false,
      meta: {
        kind: "export_copy",
        projectDir: delivery.project_dir,
        destPath: delivery.dest_path,
        stagePath: delivery.stage_path,
        filename: delivery.dest_path.split(/[\\/]/).at(-1),
        copyOf: delivery.source.media_ref,
        startedBy: "elsewhere",
        submittedAt: delivery.created_at,
      },
      stdout_tail: "",
      stderr_head: "",
      stderr_elided: 0,
      stderr_tail: "",
      queued_at: delivery.created_at,
      started_at: null,
      ended_at: null,
    });
    this.emit(id);
  }

  async runCopy(id: string, write: () => Promise<void>): Promise<void> {
    const existing = this.copies.get(id);
    if (existing) return existing;
    const job = this.jobs.get(id);
    if (!job || job.meta.kind !== "export_copy") throw new Error("copy requires native admission");
    job.state = "running";
    job.started_at = Date.now();
    this.emit(id);
    const copy = (async () => {
      try {
        await write();
        this.exit(id, 0);
      } catch (error) {
        this.exit(id, -1, String(error));
        throw error;
      }
    })();
    this.copies.set(id, copy);
    return copy;
  }

  /** The process prints to stdout. */
  stdout(id: string, chunk: string): void {
    const v = this.jobs.get(id)!;
    v.stdout_tail += chunk;
    for (const fn of [...this.stdoutFns]) fn(id, chunk);
  }

  /** The process exits. A job that failed (not cancelled) names, as the app process does, the evidence of the step it failed on
   *  (`failed_step_stderr`): `failedStep` when the test gives one, or else all of `stderr`, the output of a job of one step.
   *  `null` names no step, as the app process does when the job failed outside every step (a recovery it refused). */
  exit(id: string, code: number | null, stderr = "", failedStep?: string | null): void {
    const v = this.jobs.get(id);
    if (!v || v.state === "exited") return;
    v.state = "exited";
    v.code = code;
    v.stderr_head = stderr;
    const step =
      failedStep === null
        ? undefined
        : (failedStep ?? (code !== 0 && !v.killed ? stderr : undefined));
    if (step === undefined) delete v.failed_step_stderr;
    else v.failed_step_stderr = step;
    v.ended_at = Date.now();
    const l = this.lanes.get(v.lane);
    if (l?.running === id) l.running = null;
    this.emit(id);
    this.pump(v.lane);
  }

  async kill(id: string): Promise<boolean> {
    const v = this.jobs.get(id);
    if (!v || v.state === "exited") return false;
    this.killed.push(id);
    v.killed = true;
    if (v.state === "queued") {
      const l = this.lanes.get(v.lane);
      if (l) l.queue = l.queue.filter((q) => q !== id);
      v.state = "exited";
      v.ended_at = Date.now();
      this.emit(id);
    } else {
      // A killed process exits non-zero, a moment later.
      queueMicrotask(() => this.exit(id, 255));
    }
    return true;
  }

  async list(): Promise<JobView[]> {
    return this.order.flatMap((id) => {
      const v = this.jobs.get(id);
      return v ? [{ ...v }] : [];
    });
  }

  async commit(id: string): Promise<boolean> {
    const v = this.jobs.get(id);
    if (!v || v.state !== "exited") return false;
    v.committed = true;
    this.committed.push(id);
    this.emit(id);
    return true;
  }

  async forget(id: string): Promise<boolean> {
    const v = this.jobs.get(id);
    if (!v || v.state !== "exited") return false;
    this.jobs.delete(id);
    this.forgotten.push(id);
    return true;
  }

  async launchId(): Promise<string> {
    return this.launch;
  }

  subscribe(
    onChange: (v: JobView) => void,
    onStdout?: (id: string, chunk: string) => void,
  ): () => void {
    this.changeFns.add(onChange);
    if (onStdout) this.stdoutFns.add(onStdout);
    return () => {
      this.changeFns.delete(onChange);
      if (onStdout) this.stdoutFns.delete(onStdout);
    };
  }

  onResumed(handler: () => void): () => void {
    this.resumedFns.add(handler);
    return () => {
      this.resumedFns.delete(handler);
    };
  }

  /** The app process took back an export that waited for its drive. */
  resumed(): void {
    for (const fn of [...this.resumedFns]) fn();
  }

  view(id: string): JobView | undefined {
    const v = this.jobs.get(id);
    return v ? { ...v } : undefined;
  }

  /** The page is gone: nothing it was listening with hears anything again. The jobs go on. */
  pageDied(): void {
    this.changeFns.clear();
    this.stdoutFns.clear();
    this.resumedFns.clear();
  }
}
