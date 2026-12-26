// A stand-in for the app process's export jobs (src-tauri/src/jobs.rs) in the browser lane, for what the person and the assistant are
// told about an export's time: the job protocol the page asks for, the Save As dialog, the export's delivery records, and each job's
// ffmpeg either run on the QA shell's files ("run", so the app records its own measurement) or never ending ("hold", so the export
// card stays up while a test reads it). The pixels are the export lanes' business, not this one's.
import { createHash } from "node:crypto";
import { promises as fsp, readFileSync } from "node:fs";

import type { AgentRig } from "../../agent-and-models/lib/qa";

/** The job supervisor's protocol the app accepts, read from the checkout so a new one fails here loudly. */
const PROTOCOL = (() => {
  const m = /export const EXPORT_PROTOCOL_VERSION = (\d+);/.exec(
    readFileSync("src/tools/jobSupervisor.ts", "utf8"),
  );
  if (!m) throw new Error("src/tools/jobSupervisor.ts no longer says EXPORT_PROTOCOL_VERSION");
  return Number(m[1]);
})();

/** The sidecar each job program runs as, from the same table the app process reads it from. */
const SIDECARS = (() => {
  const m = /pub const SIDECARS[^=]*=\s*&\[([^\]]*)\];/.exec(
    readFileSync("src-tauri/src/jobs.rs", "utf8"),
  );
  if (!m) throw new Error("src-tauri/src/jobs.rs no longer says SIDECARS");
  return new Map([...m[1].matchAll(/\("([^"]+)", "([^"]+)"\)/g)].map((p) => [p[1], p[2]]));
})();

interface JobView {
  id: string;
  lane: string;
  state: "running" | "exited";
  code: number | null;
  killed: boolean;
  committed: boolean;
  meta: Record<string, unknown>;
  stdout_tail: string;
  stderr_head: string;
  stderr_elided: number;
  stderr_tail: string;
  queued_at: number;
  started_at: number;
  ended_at: number | null;
}

interface Delivery {
  version: number;
  id: string;
  project_dir: string;
  stage_path: string;
  dest_path: string;
  state: "prepared" | "verified" | "published" | "cancelled" | "failed";
  identity: { sha256: string; size: number } | null;
  created_at: number;
  followups_done: boolean;
  source: unknown;
}

type Args = Record<string, unknown>;

const GIB = 1024 ** 3;

export class ExportJobsStandIn {
  mode: "hold" | "run" = "hold";
  /** Every job the app submitted, by id. */
  readonly jobs = new Map<string, JobView>();
  /** The ffmpeg command line of every job, in order. */
  readonly commands: string[][] = [];
  private readonly deliveries = new Map<string, Delivery>();

  private constructor(private readonly qa: AgentRig) {}

  static install(qa: AgentRig): ExportJobsStandIn {
    const stand = new ExportJobsStandIn(qa);
    const base = qa.shell.handle.bind(qa.shell);
    qa.shell.handle = async (cmd: string, json: string): Promise<string> => {
      const own = await stand.own(cmd, (JSON.parse(json) ?? {}) as Args, base);
      return own === undefined ? base(cmd, json) : JSON.stringify({ ok: true, value: own ?? null });
    };
    return stand;
  }

  private async own(
    cmd: string,
    a: Args,
    base: (cmd: string, json: string) => Promise<string>,
  ): Promise<unknown> {
    const id = String(a.id ?? "");
    switch (cmd) {
      case "jobs_export_protocol":
        return PROTOCOL;
      // A PC with room: what the app's pre-start check reads before it asks anything about time or space.
      case "jobs_export_resources":
        return {
          total_memory_bytes: 16 * GIB,
          available_memory_bytes: 8 * GIB,
          scratch_free_bytes: 200 * GIB,
          destination_free_bytes: 200 * GIB,
          budgets: {
            memoryBytes: 8 * GIB,
            temporaryBytes: 200 * GIB,
            executionSeconds: 8 * 60 * 60,
          },
          adapters: [],
        };
      // A dialog answers with this computer's spelling of a path, which in this shell is POSIX. The app asks with
      // backslashes on a Windows user agent, which Playwright's chromium has on every OS.
      case "plugin:dialog|save":
        return String((a.options as Args | undefined)?.defaultPath ?? "").replace(/\\/g, "/");
      case "jobs_list":
        return [...this.jobs.values()];
      case "jobs_export_intents":
        return [...this.deliveries.values()];
      case "jobs_submit":
      case "jobs_submit_sequence":
        return this.submit((a.spec ?? {}) as Args, base);
      case "jobs_kill": {
        const job = this.jobs.get(id);
        if (!job || job.state === "exited") return false;
        job.killed = true;
        await this.end(job, -1, "", "");
        return true;
      }
      case "jobs_commit": {
        const job = this.jobs.get(id);
        if (job) job.committed = true;
        return Boolean(job);
      }
      case "jobs_forget":
        return this.jobs.delete(id);
      case "jobs_prepare_export": {
        const value: Delivery = {
          version: 1,
          id,
          project_dir: String(a.projectDir),
          stage_path: String(a.stagePath),
          dest_path: String(a.destPath),
          state: "prepared",
          identity: null,
          created_at: Date.now(),
          followups_done: false,
          source: a.source,
        };
        this.deliveries.set(id, value);
        return value;
      }
      case "jobs_stage_render_scratch": {
        const dir = `/qa-home/tmp/export-${id}`;
        await fsp.mkdir(this.qa.shell.real(dir), { recursive: true });
        for (const file of (a.files ?? []) as Array<{ name: string; content: string }>)
          await fsp.writeFile(this.qa.shell.real(`${dir}/${file.name}`), file.content);
        return dir;
      }
      case "jobs_verify_export": {
        const value = this.delivery(id);
        const bytes = await fsp.readFile(this.qa.shell.real(value.stage_path));
        value.identity = {
          sha256: createHash("sha256").update(bytes).digest("hex"),
          size: bytes.length,
        };
        value.state = "verified";
        return value;
      }
      case "jobs_publish_export": {
        const value = this.delivery(id);
        if (value.state !== "published")
          await fsp.rename(
            this.qa.shell.real(value.stage_path),
            this.qa.shell.real(value.dest_path),
          );
        value.state = "published";
        return value;
      }
      case "jobs_cancel_export":
      case "jobs_fail_export": {
        const value = this.deliveries.get(id);
        if (!value || value.state === "published") return false;
        value.state = cmd === "jobs_cancel_export" ? "cancelled" : "failed";
        return true;
      }
      case "jobs_complete_export":
        this.delivery(id).followups_done = true;
        return true;
      default:
        return undefined;
    }
  }

  private delivery(id: string): Delivery {
    const value = this.deliveries.get(id);
    if (!value) throw new Error(`no export intent ${id}`);
    return value;
  }

  private async submit(spec: Args, base: (cmd: string, json: string) => Promise<string>) {
    const now = Date.now();
    const job: JobView = {
      id: String(spec.id),
      lane: String(spec.lane ?? "export"),
      state: "running",
      code: null,
      killed: false,
      committed: false,
      meta: (spec.meta ?? {}) as Record<string, unknown>,
      stdout_tail: "",
      stderr_head: "",
      stderr_elided: 0,
      stderr_tail: "",
      queued_at: now,
      started_at: now,
      ended_at: null,
    };
    this.jobs.set(job.id, job);
    const steps = (Array.isArray(spec.steps) && spec.steps.length ? spec.steps : [spec.args]).map(
      (args) => (Array.isArray(args) ? args.map(String) : []),
    );
    this.commands.push(...steps);
    if (this.mode === "run")
      void (async () => {
        await this.emit("jobs:changed", job);
        let stdout = "";
        for (const [i, args] of steps.entries()) {
          const run = JSON.parse(
            await base(
              "sidecar_run",
              JSON.stringify({
                program: SIDECARS.get(String(spec.program)),
                args,
                cwd: spec.cwd,
                runId: `${job.id}-${i}`,
              }),
            ),
          ) as { value: { code: number; stdout: string; stderr: string } };
          stdout += run.value.stdout;
          if (run.value.code !== 0) return this.end(job, run.value.code, stdout, run.value.stderr);
        }
        await this.emit("jobs:stdout", { id: job.id, chunk: stdout });
        await this.end(job, 0, stdout, "");
      })();
    return 0;
  }

  private async end(job: JobView, code: number, stdout: string, stderr: string): Promise<void> {
    Object.assign(job, {
      state: "exited",
      code,
      stdout_tail: stdout.slice(-4000),
      stderr_head: stderr.slice(-4000),
      ended_at: Date.now(),
    });
    await this.emit("jobs:changed", job);
  }

  private async emit(event: string, payload: unknown): Promise<void> {
    await this.qa.page
      .evaluate(
        ({ e, p }) =>
          (
            window as unknown as { __qaShell?: { emit(e: string, p: unknown): void } }
          ).__qaShell?.emit(e, p),
        { e: event, p: payload },
      )
      .catch(() => undefined); // the page went away (a reload): the next page lists the jobs
  }
}
