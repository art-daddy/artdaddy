// QA only (branch qa/exporter-609-mac), never merged. run.sh copies this file into src/timeline/ of each arm's checkout.
// One "window" is one vitest process: one project (E1 or E4), one chip setting and one arm (base or cand), which exports
// each of MAC255_LABELS in turn through the real export door (the export tool, the queue, the job supervisor played by
// FakeJobs). Every job is run by the app crate's native test program (jobs::tests::render_sequence_real_artifact) on the
// shipped ffmpeg. One JSON line per export goes to MAC255_OUT.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag, __setHeldOffByBuild } from "../api/exportFlags";
import { useExportJob } from "../store/exportJob";
import { FakeJobs } from "../test/fakeJobs";
import { shippedSidecar } from "../test/sidecars";
import { agentToolContext } from "../tools/agentStore";
import type { ClientToolContext } from "../tools/context";
import {
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "../tools/__e2e";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { joinPath } from "../tools/store";
import { ensureTimeline } from "./engine";
import { exportToolCall } from "./exportItems";
import { localDeliveryPort, whenExportEnds, whenExportsSettle } from "./exportQueue";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";

type Rec = Record<string, unknown>;

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});
// Chip on: this Mac's media engine (VideoToolbox) as passed. Off: no chip, what Graphics chip set to Off gives the chooser.
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: vi.fn(async (sizeClass: string) =>
      process.env.MAC255_CHIP === "off"
        ? { chip: null, events: [] }
        : {
            chip: {
              maker: "apple" as const,
              adapter: {
                maker: "apple" as const,
                device: process.env.MAC255_CPUFAMILY || "0",
                driver: process.env.MAC255_MACOS || "0",
              },
              sizeClass,
              ok: true as const,
              result: "passed" as const,
              ssimMilli: 0,
              ms: 0,
            },
            events: [],
          },
    ),
  };
});
vi.mock("../api/exportEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/exportEvents")>()),
  reportExport: async () => undefined,
}));

const PROJECT = env("MAC255_PROJECT") as "E1" | "E4";
const CHIP = env("MAC255_CHIP") as "on" | "off";
const ARM = env("MAC255_ARM") as "base" | "cand";
const LABELS = env("MAC255_LABELS").split(",");
const WINDOW = env("MAC255_WINDOW");
const OUT = env("MAC255_OUT");
const MEDIA = env("MAC255_MEDIA");
const KEEP = env("MAC255_KEEP");
const ROOT = path.join(env("MAC255_WORK"), WINDOW);
const EXE = env("MAC255_NATIVE_EXE");
const FF = shippedSidecar("ffmpeg")!;
const FP = shippedSidecar("ffprobe")!;
// The native test program's own ceiling for one job is 15 minutes (jobs.rs: 1_000..=900_000).
const WAIT_MS = "900000";

/** The export door this tree has: the new one (art-daddy/artdaddy#255) reads `mode` and `advanced`. */
const DOOR = (() => {
  const file = path.join(process.cwd(), "src", "timeline", "exportToolArgs.ts");
  return existsSync(file) && readFileSync(file, "utf8").includes("export function readExportCall(") ? "new" : "old";
})();
/** Fast as each tree's own Export window sends it: source size asked, Fast's defaults. */
const callOf = (name: string): Rec =>
  DOOR === "old"
    ? { name, resolution: "source", quality: "medium" }
    : { name, mode: "fast", advanced: { resolution: "source", file_size: "balanced" } };
const FAST = Object.freeze({
  route: "quick",
  explicit: Object.freeze({ size: false, fps: false, quality: false }),
});

/** E1: three hard cuts of 10 s of a 4K 30 fps clip. E4: two 10 s cuts of a 4K 60 fps clip. No sound in either. */
const PROJECTS = {
  E1: { file: "talk_4k30.mp4", fps: 30, cuts: [[0, 10, 0], [10, 20, 300], [20, 30, 600]] }, // prettier-ignore
  E4: { file: "busy_4k60.mp4", fps: 60, cuts: [[5, 15, 0], [35, 45, 600]] },
};

const log = (line: string) => console.log(`[mac255 ${WINDOW}] ${line}`);
const record = (row: Rec) => appendFileSync(OUT, `${JSON.stringify(row)}\n`);

interface Project {
  ctx: ClientToolContext;
  canvas: { width: number; height: number; fps: number };
}

function ok(r: unknown, what: string): Rec {
  const rec = r as Rec;
  expect(rec.ok, `${what}: ${JSON.stringify(rec).slice(0, 600)}`).toBe(true);
  return rec;
}

async function build(): Promise<Project> {
  const spec = PROJECTS[PROJECT];
  const canvas = { width: 3840, height: 2160, fps: spec.fps };
  const dir = joinPath(ROOT, PROJECT);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx = mkCtx(dir);
  await ensureTimeline(ctx.store);
  ok(await setCanvasTool(canvas, ctx), "canvas");
  const ref = await libRef(ctx, path.join(MEDIA, spec.file));
  ok(
    await addClipsTool(
      {
        entries: spec.cuts.map(([from, to, at]) => ({
          media_ref: ref,
          timeline_in: at,
          source_span: [from, to],
          with_audio: false,
        })),
      },
      ctx,
    ),
    "cuts",
  );
  return { ctx, canvas };
}

/** The app crate's native test program, run directly. */
async function runNative(spec: JobSpec): Promise<{ code: number | null; stderr: string }> {
  if (!spec.cwd && spec.steps?.length) throw new Error("a sequence needs its private working directory");
  const dir = spec.cwd ?? (await fsp.mkdtemp(path.join(ROOT, "native-")));
  const file = path.join(dir, "native-spec.json");
  await fsp.writeFile(file, JSON.stringify(spec));
  return new Promise((resolve, reject) => {
    const args = ["jobs::tests::render_sequence_real_artifact", "--ignored", "--exact", "--nocapture"];
    const child = spawn(EXE, args, {
      cwd: path.resolve(process.cwd(), "src-tauri"),
      env: {
        ...process.env,
        ARTDADDY_QA_RENDER_SPEC: file,
        ARTDADDY_QA_FFMPEG: FF,
        ARTDADDY_QA_RENDER_WAIT_MS: WAIT_MS,
      },
    });
    let stderr = "";
    child.stdout.on("data", (chunk) => (stderr += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function probe(file: string): Promise<Rec> {
  const r = await nodeRunner.run(FP, [
    "-v", "error", "-count_packets",
    "-show_entries", "stream=codec_type,codec_name,profile,width,height,r_frame_rate,nb_read_packets,duration,pix_fmt:format=duration,size",
    "-of", "json", file,
  ]); // prettier-ignore
  return JSON.parse(r.stdout || "{}");
}

/** One hash of every decoded picture, so two runs whose files differ can still be told to show the same frames or not. */
async function pictureMd5(file: string): Promise<string> {
  const r = await nodeRunner.run(FF, ["-v", "error", "-i", file, "-map", "0:v:0", "-f", "md5", "-"]);
  return r.stdout.trim();
}

const flag = (command: string[], name: string): string | undefined => {
  const at = command.lastIndexOf(name);
  return at < 0 ? undefined : command[at + 1];
};

/** Short names for the long folders in a command. */
const scrub = (part: string) =>
  [
    [MEDIA, "<media>"],
    [ROOT, "<work>"],
    [process.cwd(), "<tree>"],
    [homedir(), "~"],
  ].reduce((text, [from, to]) => text.split(from).join(to), part);

const native = new Map<string, { ms: number; code: number | null; tail: string }>();
const jobs = new FakeJobs();
let project: Project | null = null;

beforeAll(async () => {
  expect(DOOR, `the ${ARM} tree's export door`).toBe(ARM === "base" ? "old" : "new");
  mkdirSync(path.dirname(OUT), { recursive: true });
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(KEEP, { recursive: true });
  installE2EDocuments();
  __setHeldOffByBuild(false);
  __setExportFlag("quick_route", true);
  jobs.onStart = async (spec) => {
    try {
      const intent = (await jobs.delivery!.list()).find((entry) => entry.id === spec.id);
      const dependencies = intent?.source?.kind === "render" ? intent.source.paths : [];
      const t = performance.now();
      const result = await runNative({ ...spec, meta: { ...spec.meta, dependencies } });
      const ms = performance.now() - t;
      native.set(spec.id, { ms, code: result.code, tail: result.code === 0 ? "" : result.stderr.slice(-2500) });
      jobs.exit(spec.id, result.code, result.stderr);
    } catch (error) {
      jobs.exit(spec.id, -1, String(error));
    }
  };
  __setJobSupervisor(jobs);
  project = await build();
  log(`built ${PROJECT} on the ${DOOR} export door`);
}, 600_000);

afterAll(async () => {
  await whenExportsSettle().catch(() => undefined);
  __resetJobSupervisor();
  await resetE2EDocuments().catch(() => undefined);
  __resetExportFlags();
  __setHeldOffByBuild(null);
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

async function exportOnce(p: Project, label: string): Promise<Rec> {
  const name = `${PROJECT}-${CHIP}-${label}`;
  jobs.delivery = localDeliveryPort(p.ctx.store);
  useExportJob.setState({ engine: "auto", calibrations: [] });
  const base: ClientToolContext = {
    ...p.ctx,
    runner: nodeRunner,
    surface: "app",
    exportRoute: FAST as unknown as ClientToolContext["exportRoute"],
  };
  const before = jobs.submitted.length;
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const call = callOf(name);
  const res = (await exportToolCall(call, agentToolContext(base, new AbortController().signal))) as Rec;
  const ended = res.ok ? ((await whenExportEnds(String(res.job_id ?? ""))) as unknown as Rec | null) : null;
  const totalMs = performance.now() - t0;
  const mine = jobs.submitted.slice(before);
  const last = mine.at(-1);
  const steps = last ? [last.args, ...(last.steps ?? [])] : [];
  const final = steps.at(-1) ?? [];
  const at = final.indexOf("-c:v");
  const meta = last?.meta as Rec | undefined;
  const telemetry = meta?.telemetry as Rec | undefined;
  const done = ended?.state === "done";
  const row: Rec = {
    project: PROJECT,
    chip: CHIP,
    arm: ARM,
    label,
    window: WINDOW,
    door: DOOR,
    call,
    startedAt,
    ok: done,
    state: ended?.state ?? null,
    route: ended?.route ?? null,
    attempt: ended?.attempt ?? null,
    restarted: ended?.restarted ?? null,
    restartReason: ended?.restartReason ?? null,
    error: res.ok ? (done ? null : ended) : res,
    totalS: Number((totalMs / 1000).toFixed(2)),
    nativeS: mine.map((j) => Number(((native.get(j.id)?.ms ?? NaN) / 1000).toFixed(2))),
    nativeCodes: mine.map((j) => native.get(j.id)?.code ?? null),
    nativeTail: mine.map((j) => native.get(j.id)?.tail ?? "").filter(Boolean),
    jobs: mine.length,
    steps: steps.length,
    selection: (meta?.plan as Rec | undefined)?.selection ?? null,
    drawn: (telemetry?.calibration as Rec | undefined)?.workload ?? null,
    choice: telemetry?.choice ?? null,
    reached: telemetry?.quality ?? null,
    encoder: at >= 0 ? final.slice(at, -1).map(scrub) : null,
    stepCodecs: steps.map((s) => flag(s, "-c:v") ?? null),
    commands: steps.map((s) => s.map(scrub)),
  };
  if (done) {
    const file = await p.ctx.store.exportPath(`${name}.mp4`);
    row.bytes = (await fsp.stat(file)).size;
    row.sha256 = await sha256(file);
    row.probe = await probe(file);
    row.pictureMd5 = await pictureMd5(file);
    await fsp.copyFile(file, path.join(KEEP, `${name}.mp4`));
    await fsp.rm(file, { force: true });
  }
  record(row);
  log(
    `${label}: ${done ? "done" : `NOT DONE (${String(ended?.state)})`} in ${row.totalS} s (native ${JSON.stringify(row.nativeS)}), ` +
      `engine ${JSON.stringify((row.selection as Rec | null)?.backend ?? null)}, encoder ${JSON.stringify(row.encoder)}, sha ${String(row.sha256 ?? "").slice(0, 12)}`,
  );
  return row;
}

describe(`mac255 window ${WINDOW}`, () => {
  it(
    `exports ${LABELS.join(",")} of ${PROJECT} with the chip ${CHIP}`,
    async () => {
      const rows: Rec[] = [];
      for (const label of LABELS) rows.push(await exportOnce(project!, label));
      for (const row of rows)
        expect(row.ok, `${String(row.label)}: ${JSON.stringify(row.error ?? row.nativeTail).slice(0, 2000)}`).toBe(true);
      for (const row of rows) expect(row.reached, `${String(row.label)}: quality handed to the exporter`).toBe("medium");
    },
    3600_000,
  );
});
