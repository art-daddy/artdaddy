/**
 * `npm run kit:segments`: measures whether this PC's graphics chip may encode a long export in pieces
 * (art-daddy/backlog#603). How to run it is `HELP` in segmentKitRules.ts, and so is what counts as a pass; this file makes
 * the test films, runs the app's own commands (src/timeline/render.ts builds them) and asks ffmpeg what came out.
 *
 * A maker that was never measured is filled in for this process alone (src/test/asIfMeasured.ts), so what runs is what the
 * change that lets it in would ship. Each run writes into a new folder of its own, under reports/qa/segment-kit in this
 * repository, which git ignores, or under `--out`, and removes only what it made there. The test films are kept in
 * reports/qa/segment-kit/media for the next run. Nothing is sent anywhere.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync } from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { asIfMeasured } from "../../src/test/asIfMeasured";
import { shippedSidecarPath } from "../../src/test/sidecars";
import { noteDecodedFrames } from "../../src/timeline/decodedFrames";
import { chipVideoArgs } from "../../src/timeline/exportEncoder";
import { GIB, ceilingBytes } from "../../src/timeline/exportPlan";
import { SEGMENTS_AT_ONCE, SEGMENT_MAKERS, segmentScratchBytes } from "../../src/timeline/exportSegments";
import { toSecondsView } from "../../src/timeline/frames";
import { KEYFRAME_GRIDS } from "../../src/timeline/keyframeGrid";
import { buildLeanRenderCommand, rebuildWithin, type RenderPlan } from "../../src/timeline/render";
import { segmentsAtOnce } from "../../src/timeline/segmentMakers";
import type { CommandRunner } from "../../src/tools/command";
import { ffmpegPolicy } from "../../src/tools/ffmpegPolicy";
import * as rules from "./segmentKitRules";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const HOME = path.join(ROOT, "reports", "qa", "segment-kit");

/** Once the run has a folder, what is said is written down there too: should a later step fail, the times before it are not lost. */
let log: string | null = null;
function say(text: string): void {
  const line = `${new Date().toTimeString().slice(0, 8)}  ${text}`;
  console.log(line);
  if (log !== null) appendFileSync(log, `${clean(line)}\n`);
}

/** `text` without this PC's own folders, so that the results can be handed on as they are. */
const clean = (text: string): string =>
  rules.withoutFolders(text, [
    [ROOT, "<repo>"],
    [os.homedir(), "<home>"],
  ]);

// ---- Programs ----

interface Ended {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Running {
  child: ChildProcess;
  /** How it ended, whatever its exit code. */
  ended: Promise<Ended>;
  /** What it wrote; an exit code other than 0 is an error here. */
  done: Promise<string>;
}

interface Start {
  cwd?: string;
  /** The program reads its standard input from the caller. */
  input?: boolean;
  /** The caller reads its standard output itself. */
  output?: boolean;
}

const live = new Set<ChildProcess>();
let interrupted = false;

function begin(program: string, args: readonly string[], { cwd = ROOT, input, output }: Start = {}): Running {
  if (interrupted) throw new Error("stopped by hand");
  const child = spawn(program, [...args], {
    cwd,
    windowsHide: true,
    stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
  });
  live.add(child);
  let stdout = "";
  let stderr = "";
  if (!output) child.stdout!.setEncoding("utf8").on("data", (text: string) => (stdout += text));
  child.stderr!.setEncoding("utf8").on("data", (text: string) => (stderr = (stderr + text).slice(-65_536)));
  const ended = new Promise<Ended>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  }).finally(() => live.delete(child));
  const done = ended.then(({ code, stdout: wrote, stderr: said }) => {
    if (code !== 0)
      throw new Error(`${path.basename(program)} ended with ${code}: ${said.trim().slice(-1500)}\n  ${args.join(" ")}`);
    return wrote;
  });
  // Looked at later, or not at all where another program's failure came first.
  done.catch(() => undefined);
  return { child, ended, done };
}

const tools = { ffmpeg: "", ffprobe: "" };
const ffmpeg = (args: readonly string[], start?: Start): Running =>
  begin(tools.ffmpeg, ffmpegPolicy("ffmpeg", [...args]), start);
const ffprobe = (args: readonly string[]): Promise<string> => begin(tools.ffprobe, ["-v", "error", ...args]).done;

/** What the app's own planner asks its questions through. */
const runner = {
  run: async (program: string, args: string[], _signal?: AbortSignal, cwd?: string) => {
    const tool = program === "ffprobe" ? tools.ffprobe : tools.ffmpeg;
    const { code, stdout, stderr } = await begin(tool, ffmpegPolicy(program, args), { cwd }).ended;
    return { code: code ?? -1, stdout, stderr };
  },
} as unknown as CommandRunner;

/** `work`, given up as soon as `guard` fails: what `work` waits for may never come then. */
const unlessFails = <T>(work: Promise<T>, guard: Promise<unknown>): Promise<T> =>
  Promise.race([work, guard.then(() => work)]);

/** The ffmpeg that was asked for; else the one this repository pins, which its own script fetches when it is not here yet; else, where it
 *  cannot be fetched, the installed app's. */
async function findTools(asked: string | null): Promise<void> {
  const beside = (file: string): string =>
    path.join(path.dirname(file), path.basename(file).replace("ffmpeg", "ffprobe"));
  const installed = path.join(process.env.LOCALAPPDATA ?? "", "artdaddy", "artdaddy-ffmpeg.exe");
  const places = asked === null ? [shippedSidecarPath("ffmpeg"), installed] : [asked];
  if (asked === null) {
    say("fetching the app's ffmpeg, unless it is here already");
    const script = [path.join("scripts", "fetch-sidecars.mjs"), "--only", "ffmpeg"];
    await begin(process.execPath, script).done.catch((error: unknown) => say(messageOf(error)));
  }
  const found = places.find((file) => existsSync(file) && existsSync(beside(file)));
  if (found === undefined) throw new Error(`no ffmpeg with an ffprobe beside it at ${places.join(" or ")}`);
  tools.ffmpeg = found;
  tools.ffprobe = beside(found);
}

// ---- One export, the two ways the app runs it ----

interface Pipe {
  name: string;
  opened: Promise<net.Socket>;
  close: () => void;
}

let pipesMade = 0;

/** A Windows pipe that one program reads from this process. */
async function openPipe(): Promise<Pipe> {
  const name = `\\\\.\\pipe\\artdaddy-kit-${process.pid}-${++pipesMade}`;
  const server = net.createServer();
  const opened = new Promise<net.Socket>((resolve) => {
    server.once("connection", (socket) => {
      server.close();
      resolve(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(name, resolve);
  });
  return { name, opened, close: () => server.close() };
}

/** Runs the command of one part, or of the sound, and carries what it writes into the reader's pipe, which closes once the command ended well. */
async function feed(args: readonly string[], pipe: Pipe, reader: Promise<Ended>, dir: string): Promise<void> {
  const writer = ffmpeg(rules.intoPipe(args), { cwd: dir, output: true });
  const from = writer.child.stdout!;
  const to = await Promise.race([pipe.opened, reader.then(() => null)]);
  if (to === null) from.resume();
  else {
    // A reader that has all its pictures may close before the last part's end: what is left is thrown away, as in the app.
    to.on("error", () => undefined).once("close", () => from.unpipe(to).resume());
    from.pipe(to, { end: false });
  }
  await writer.done;
  to?.destroySoon();
}

/**
 * The single, as the app runs a streamed plan (src-tauri/src/jobs/stream.rs): its last command first, then its sound and, one
 * after another, its parts, each through a pipe the last command reads. With `instead`, that command runs in the last one's
 * place, and what it writes goes to `into`.
 */
async function drawWhole(plan: RenderPlan, dir: string, instead?: readonly string[], into?: Running): Promise<void> {
  const last = instead ?? plan.args;
  if (plan.transport === undefined) {
    await ffmpeg(last, { cwd: dir }).done;
    return;
  }
  const steps = plan.steps ?? [];
  const parts = await Promise.all(steps.map(() => openPipe()));
  const sound = plan.audio ? await openPipe() : null;
  try {
    const listed = steps.map(({ args }, part) => ({ pipe: parts[part].name, seconds: rules.lengthOf(args) }));
    await fsp.writeFile(path.join(dir, "parts.ffconcat"), rules.pipesConcat(listed));
    const reader = ffmpeg(rules.throughPipes(last, "parts.ffconcat", sound?.name ?? null), {
      cwd: dir,
      output: into !== undefined,
    });
    const inTurn = async (): Promise<void> => {
      for (const [part, { args }] of steps.entries()) await feed(args, parts[part], reader.ended, dir);
    };
    const work: Promise<unknown>[] = [inTurn()];
    if (sound) work.push(feed(plan.audio!.args, sound, reader.ended, dir));
    if (into)
      work.push(
        pipeline(reader.child.stdout!, into.child.stdin!).catch(async (error: unknown) => {
          await into.done; // It says why it stopped reading.
          throw error;
        }),
      );
    await unlessFails(Promise.all(work), reader.done);
    await reader.done;
  } finally {
    for (const pipe of sound ? [...parts, sound] : parts) pipe.close();
  }
}

/** The pieces, as the app runs a segmented plan: its sound and its segments in their order, `atOnce` of them together, then the join. */
async function drawPieces(plan: RenderPlan, dir: string, atOnce: number): Promise<void> {
  const waiting = [...(plan.steps ?? [])];
  const lane = async (): Promise<void> => {
    for (let step = waiting.shift(); step; step = waiting.shift()) await ffmpeg(step.args, { cwd: dir }).done;
  };
  await Promise.all(Array.from({ length: atOnce }, lane));
  await ffmpeg(plan.args, { cwd: dir }).done;
}

/** A folder in the run's scratch with the files a plan's commands read by name. */
async function folderFor(plan: RenderPlan, dir: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true });
  for (const { name, content } of plan.assFiles) await fsp.writeFile(path.join(dir, name), content);
  return dir;
}

// ---- The PC ----

/** Runs a PowerShell script. No double quotes in it: they do not survive the command line. */
const powershell = (script: string, start?: Start): Running =>
  begin("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ProgressPreference = 'SilentlyContinue'; ${script}`], start);
const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;

interface Windows extends rules.PowerWords {
  video: rules.VideoChip[];
  processor: string;
  windows: string;
  /** How many ArtDaddy apps are open. */
  apps: number;
}

async function askWindows(): Promise<Windows> {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$os = Get-CimInstance Win32_OperatingSystem",
    "$facts = @{}",
    "$power = [System.Windows.Forms.SystemInformation]::PowerStatus",
    "$facts.line = [string]$power.PowerLineStatus",
    "$facts.battery = [string]$power.BatteryChargeStatus",
    "$facts.video = @(Get-CimInstance Win32_VideoController | ForEach-Object { @{ name = $_.Name; driver = $_.DriverVersion } })",
    "$facts.processor = @(Get-CimInstance Win32_Processor)[0].Name.Trim()",
    "$facts.windows = $os.Caption + ' ' + $os.Version",
    "$facts.apps = @(Get-Process -Name 'artdaddy' -ErrorAction SilentlyContinue).Count",
    "ConvertTo-Json -InputObject $facts -Depth 3 -Compress",
  ];
  return JSON.parse(await powershell(script.join("; ")).done) as Windows;
}

/** The share of the processor in use over the next `seconds`. */
async function busyFor(seconds: number): Promise<number> {
  const before = os.cpus();
  await sleep(1000 * seconds);
  return rules.busyShare(before, os.cpus());
}

/** Writes down once a second, until this process ends, how many of the kit's ffmpegs run and what memory they hold; and keeps the PC awake as
 *  long. Gives back a look at the lines so far. */
function watch(): () => string[] {
  const dll = "'[DllImport(' + [char]34 + 'kernel32.dll' + [char]34 + ')] public static extern uint SetThreadExecutionState(uint flags);'";
  const script = [
    `Add-Type -Namespace Kit -Name Power -MemberDefinition (${dll})`,
    // ES_CONTINUOUS and ES_SYSTEM_REQUIRED: this program needs the PC awake until it ends.
    "$null = [Kit.Power]::SetThreadExecutionState([uint32]2147483649)",
    `while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { ` +
      `$all = @(Get-Process -Name ${quoted(path.basename(tools.ffmpeg, ".exe"))} -ErrorAction SilentlyContinue | ` +
      `Where-Object { $_.Path -eq ${quoted(tools.ffmpeg)} }); ` +
      "$used = 0; $asked = 0; foreach ($one in $all) { $used += $one.WorkingSet64; $asked += $one.PrivateMemorySize64 }; " +
      "[Console]::Out.WriteLine(('{0} {1} {2}' -f $all.Count, $used, $asked)); Start-Sleep -Seconds 1 }",
  ];
  const lines: string[] = [];
  const { child } = powershell(script.join("; "), { output: true });
  child.stdout!.setEncoding("utf8").on("data", (text: string) => lines.push(text));
  return () => lines;
}

/** A second of the maker's chip encoding a test picture by the app's own options, or why it does not. */
async function whyNot(maker: rules.KitMaker, tier: rules.KitOptions["tier"]): Promise<string | null> {
  const picture = ["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1"];
  const encoder = encodeOf(maker, tier);
  const { code, stderr } = await ffmpeg(["-loglevel", "error", ...picture, ...encoder, "-f", "null", "-"]).ended;
  if (code === 0) return null;
  return rules.whyRefused(encoder[1], stderr) || `ffmpeg ended with ${code}`;
}

/** The encoder options the app writes for a maker's chip (src/timeline/exportEncoder.ts). */
function encodeOf(maker: rules.KitMaker, tier: rules.KitOptions["tier"]): string[] {
  const { codec, pixFmt, rate } = chipVideoArgs(maker, tier);
  return ["-c:v", codec, "-pix_fmt", pixFmt, ...rate];
}

/** The makers whose chip did not encode here, each with why. */
type Refused = { maker: rules.KitMaker; why: string }[];

async function chooseMaker({ maker, tier }: rules.KitOptions): Promise<{ maker: rules.KitMaker; refused: Refused }> {
  const refused: Refused = [];
  for (const one of maker === null ? rules.KIT_MAKERS : [maker]) {
    const why = await whyNot(one, tier);
    if (why === null) return { maker: one, refused };
    say(`no ${one} chip that encodes here: ${why}`);
    refused.push({ maker: one, why });
  }
  throw new Error(`no ${maker ?? "NVIDIA, Intel or AMD"} chip encodes on this PC with this ffmpeg and driver`);
}

// ---- The test films ----

interface Films {
  sources: string[];
  music: string;
}

/** How deep each source looks into the Mandelbrot set: four pictures full of fine detail, each unlike the others. */
const DEPTHS = [0.05, 0.01, 0.002, 0.0005];

/** ffmpeg's commands for an edit's sources. Each is a minute of one detailed picture that drifts, with another part of it drifting the other
 *  way over its middle and a camera's noise over both, in HD video's colours and named as such. */
function recipes({ width, height }: rules.EditSpec): string[][] {
  const stills = DEPTHS.map((depth, which) => [
    ...["-f", "lavfi", "-i", `mandelbrot=s=${width * 1.5}x${height * 1.5}:start_scale=${depth}:end_scale=${depth}:rate=1`],
    ...["-frames:v", "1", `still${which}.png`],
  ]);
  const drift = (size: string, slow: number, way: "+" | "-"): string =>
    `crop=${size}:x='(iw-ow)/2*(1${way}sin(n/${slow}))':y='(ih-oh)/2*(1${way}cos(n/${slow + 31}))'`;
  const tags = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
  const films = DEPTHS.map((_, which) => [
    ...["-i", `still${which}.png`, "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=60"],
    "-filter_complex",
    `[0:v]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,loop=loop=-1:size=1:start=0,settb=AVTB,` +
      `setpts=N/(${rules.KIT_FPS}*TB),split[far][near];[far]${drift(`${width}:${height}`, 90 + 17 * which, "+")}[back];` +
      `[near]${drift(`${width / 2}:${height / 2}`, 150 + 13 * which, "-")}[front];` +
      `[back][front]overlay=x=${width / 4}:y=${height / 4},noise=alls=4:allf=t,` +
      `setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv[v]`,
    ...["-map", "[v]", "-map", "1:a", "-r", `${rules.KIT_FPS}`, "-frames:v", `${rules.SOURCE_FRAMES}`],
    ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-g", "30", "-pix_fmt", "yuv420p", ...tags],
    ...["-c:a", "aac", "-b:a", "128k", "-t", "60", `source${which}.mp4`],
  ]);
  const music = ["-f", "lavfi", "-i", "sine=frequency=220:beep_factor=4:sample_rate=48000:duration=600", "-ac", "2", "music.wav"];
  return [...stills, ...films, music];
}

/** The films of an edit, made once and kept for the next run. Each recipe has a folder of its own, so none is emptied. */
async function filmsOf(spec: rules.EditSpec, version: string): Promise<Films> {
  const commands = recipes(spec);
  const recipe = [version, ...commands.map((args) => args.join(" "))].join("\n");
  const dir = path.join(HOME, "media", `${spec.name}-${createHash("sha256").update(recipe).digest("hex").slice(0, 12)}`);
  const made = path.join(dir, "recipe.txt");
  if ((await fsp.readFile(made, "utf8").catch(() => "")) !== recipe) {
    say(`${spec.name}: making the test films, a few minutes, once`);
    await fsp.mkdir(dir, { recursive: true });
    for (const args of commands) await ffmpeg(["-y", "-loglevel", "error", ...args], { cwd: dir }).done;
    await fsp.writeFile(made, recipe);
  }
  return {
    sources: DEPTHS.map((_, which) => path.join(dir, `source${which}.mp4`)),
    music: path.join(dir, "music.wav"),
  };
}

// ---- The app's plan of an edit ----

/** The name the app's export writes to before it is done. */
const FILM = "film.partial";

interface Asked {
  spec: rules.EditSpec;
  films: Films;
  maker: rules.KitMaker;
  tier: rules.KitOptions["tier"];
  /** The most memory the export's programs may use, from what was free when the edit began. */
  ceiling: number;
}

async function brandingOf({ brand }: rules.EditSpec): Promise<Record<string, string | number>> {
  const file = (name: string): string => path.join(ROOT, "src-tauri", "resources", "brand", name);
  const endcard = file(`endcard-${brand}.mp4`);
  const seconds = await ffprobe(["-show_entries", "format=duration", "-of", "csv=p=0", endcard]);
  return { watermark: file(`watermark-${brand}.png`), endcard, endcardDuration: Number(seconds) };
}

/** The plan the Export dialog's Fast choice gets on this chip: in pieces where the app may, or whole. */
async function planOf({ spec, films, maker, tier, ceiling }: Asked, how: { pieces: boolean; branded: boolean }): Promise<RenderPlan> {
  const timeline = toSecondsView(rules.editTimeline(spec, films.sources, films.music));
  const store = { byteSize: async (file: string) => (await fsp.stat(file)).size };
  await noteDecodedFrames({ store, runner } as unknown as Parameters<typeof noteDecodedFrames>[0], timeline, {
    deadline: new AbortController().signal,
    cancel: undefined,
  });
  const plan = await buildLeanRenderCommand({ runner }, timeline, FILM, {
    engine: "auto",
    mode: "fast",
    chip: maker,
    quality: tier,
    ...(how.branded ? { branding: await brandingOf(spec) } : {}),
    ...(how.pieces ? {} : { segments: false }),
  } as unknown as Parameters<typeof buildLeanRenderCommand>[3]);
  return rebuildWithin(plan, ceiling) ?? plan;
}

// ---- What came out ----

const read = (dir: string, name: string): Promise<string> => fsp.readFile(path.join(dir, name), "utf8");

async function hashOf(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file, { highWaterMark: 1 << 20 }), hash);
  return hash.digest("hex");
}

async function videoOf(file: string): Promise<rules.VideoFacts> {
  const packets = await ffprobe(["-select_streams", "v:0", "-show_entries", "packet=pts_time,dts,size,flags", "-of", "compact=p=0", file]);
  return rules.videoFacts(rules.parsePackets(packets), rules.KIT_FPS);
}

async function factsOf(file: string): Promise<rules.FileFacts> {
  const { frames, keys, offTime, outOfOrder } = await videoOf(file);
  const seconds = Number(await ffprobe(["-show_entries", "format=duration", "-of", "csv=p=0", file]));
  const sound = await ffmpeg(["-loglevel", "error", "-i", file, "-map", "0:a:0", "-f", "md5", "-"]).done;
  return { frames, keys, offTime, outOfOrder, seconds, bytes: (await fsp.stat(file)).size, soundMd5: sound.trim() };
}

/** What a player must know before it decodes the first picture: the settings two joined streams must share. */
async function settingsOf(file: string): Promise<rules.StreamSettings> {
  const names = [
    ...["codec_name", "profile", "level", "width", "height", "pix_fmt", "has_b_frames", "refs", "field_order"],
    ...["color_range", "color_space", "color_transfer", "color_primaries", "chroma_location", "r_frame_rate"],
    ...["extradata_size", "extradata_hash"],
  ];
  const asked = ["-select_streams", "v:0", "-show_data_hash", "sha256", "-show_entries", `stream=${names.join(",")}`];
  const { streams } = JSON.parse(await ffprobe([...asked, "-of", "json", file])) as { streams: rules.StreamSettings[] };
  return streams[0];
}

/** Several commands, two at a time. */
async function byTwos<T>(items: readonly T[], run: (item: T, at: number) => Promise<void>): Promise<void> {
  const waiting = [...items.entries()];
  const lane = async (): Promise<void> => {
    for (let next = waiting.shift(); next; next = waiting.shift()) await run(next[1], next[0]);
  };
  await Promise.all([lane(), lane()]);
}

/** Reads each piece by itself: the pictures its encoder is handed, the ones it decodes to, and its stream settings. */
async function readPieces(plan: RenderPlan, dir: string, starts: readonly number[], frames: number) {
  const pieces = (plan.steps ?? []).filter(({ role }) => role === "segment");
  const unreadable: string[] = [];
  const settings: rules.StreamSettings[] = [];
  await byTwos(pieces, async ({ args }, at) => {
    const file = args[args.length - 1];
    await ffmpeg(rules.picturesOnly(args, ["-f", "framemd5", `${file}.handed`]), { cwd: dir }).done;
    const alone = ["-i", file, "-map", "0:v:0", "-fps_mode", "passthrough", "-c:v", "rawvideo", "-f", "framemd5"];
    const { code, stderr } = await ffmpeg(["-y", "-loglevel", "error", ...alone, `${file}.alone`], { cwd: dir }).ended;
    if (code !== 0 || stderr.trim() !== "") unreadable.push(`piece ${at}: ${stderr.trim().slice(-300) || code}`);
    const held = rules.parseFrameHashes(await read(dir, `${file}.alone`)).length;
    const due = (starts[at + 1] ?? frames) - starts[at];
    if (held !== due) unreadable.push(`piece ${at} has ${held} pictures, not ${due}`);
    settings[at] = await settingsOf(path.join(dir, file));
  });
  const all = async (what: string): Promise<string[]> => {
    const lists = await Promise.all(pieces.map(({ args }) => read(dir, `${args[args.length - 1]}.${what}`)));
    return lists.flatMap(rules.parseFrameHashes);
  };
  return { handed: await all("handed"), alone: await all("alone"), unreadable, settings };
}

/** Draws the true pictures once more and holds both exports against them, frame by frame. */
async function compare(single: RenderPlan, dir: string, films: { single: string; pieces: string }, every: number) {
  const threads = Math.max(2, Math.ceil(os.cpus().length / 3));
  const judge = ffmpeg(rules.compareArgs({ ...films, threads, every }), { cwd: dir, input: true });
  const pictures = rules.picturesOnly(single.args, ["-f", "nut", "pipe:1"]);
  const drawing = drawWhole(single, await folderFor(single, path.join(dir, "true")), pictures, judge);
  await unlessFails(drawing, judge.done);
  await judge.done;
  const distances = async (name: (typeof rules.SCORED)[number]): Promise<rules.Distances> => ({
    psnr: rules.parsePsnr(await read(dir, `${name}.psnr`)),
    vmaf: rules.parseVmaf(await read(dir, `${name}.json`)),
  });
  const hashes = async (name: (typeof rules.HASHED)[number]): Promise<string[]> =>
    rules.parseFrameHashes(await read(dir, `${name}.md5`));
  return {
    single: await distances("single_true"),
    pieces: await distances("pieces_true"),
    apart: await distances("pieces_single"),
    hashes: { true: await hashes("true"), single: await hashes("single"), pieces: await hashes("pieces") },
  };
}

// ---- One edit, measured ----

const RUNS = ["single", "pieces", "pieces", "single"] as const;

/** What a run writes its answers through. */
interface Bench {
  asked: Asked;
  interval: number;
  trial: boolean;
  /** The folder of the results; what the edit needs meanwhile is in `work` in it. */
  out: string;
  samples: () => string[];
}

async function timedRun(arm: (typeof RUNS)[number], plan: RenderPlan, dir: string, { asked, samples }: Bench): Promise<rules.TimedRun> {
  await folderFor(plan, dir);
  const seen = samples().length;
  const used = process.cpuUsage();
  const start = performance.now();
  if (arm === "single") await drawWhole(plan, dir);
  else await drawPieces(plan, dir, segmentsAtOnce(asked.maker, SEGMENTS_AT_ONCE));
  const seconds = (performance.now() - start) / 1000;
  const { user, system } = process.cpuUsage(used);
  const memory = rules.parseSamples(samples().slice(seen).join(""));
  const film = path.join(dir, FILM);
  const { size: bytes } = await fsp.stat(film);
  return { arm, seconds, bytes, sha256: await hashOf(film), ...memory, kitCpuSeconds: (user + system) / 1e6 };
}

/** How far apart the chip's own key frames are in what the app exports, read from a whole export of the edit's first minute or so. */
async function intervalFor(asked: Asked, dir: string): Promise<number> {
  const spec = { ...asked.spec, cuts: Math.ceil(2000 / asked.spec.cutFrames) };
  const plan = await planOf({ ...asked, spec }, { pieces: false, branded: false });
  await drawWhole(plan, await folderFor(plan, dir));
  const { frames, keys } = await videoOf(path.join(dir, FILM));
  const interval = rules.intervalOf(keys, frames);
  if (interval === null)
    throw new Error(
      `this chip's key frames are not evenly spaced, so no piece can be told where the whole export has one: ` +
        `of ${frames} pictures these are key frames: ${keys.slice(0, 20).join(", ")}`,
    );
  return interval;
}

/** Holds the chip to that interval at other frame rates and qualities of the app, which has one number for all of them. */
async function sameEverywhere({ spec, maker, tier }: Asked, interval: number, dir: string): Promise<void> {
  const film = "other.mp4";
  for (const other of rules.otherEncodes(tier)) {
    const picture = `testsrc2=s=${spec.width}x${spec.height}:r=${other.fps},loop=loop=-1:size=12`;
    const encode = [...encodeOf(maker, other.tier), "-frames:v", `${2 * interval + 1}`];
    await ffmpeg(["-y", "-loglevel", "error", "-f", "lavfi", "-i", picture, ...encode, film], { cwd: dir }).done;
    const { frames, keys } = await videoOf(path.join(dir, film));
    if (rules.intervalOf(keys, frames) !== interval)
      throw new Error(
        `this chip's key frames are ${interval} frames apart at ${rules.KIT_FPS} frames a second and ${tier} quality, but not at ` +
          `${other.fps} and ${other.tier}, and the app has one number for all: of ${frames} pictures these are key frames: ` +
          keys.slice(0, 20).join(", "),
      );
  }
}

/** How many encodes of this picture the chip takes at the same moment, of so many started together. */
async function takenAtOnce({ width, height }: rules.EditSpec, encode: readonly string[], started: number): Promise<number> {
  const picture = ["-re", "-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=30:d=6`];
  const command = ["-loglevel", "error", ...picture, ...encode, "-an", "-f", "null", "-"];
  const ends = await Promise.all(Array.from({ length: started }, () => ffmpeg(command).ended));
  return ends.filter(({ code }) => code === 0).length;
}

/** How many pictures a second the chip encodes with one, two, three and four encodes together, drawing them being no work. */
async function throughputOf(source: string, encode: readonly string[], frames: number): Promise<rules.EditResult["throughput"]> {
  const command = [
    ...["-loglevel", "error", "-i", source, "-vf", "loop=loop=-1:size=12", ...encode],
    ...["-an", "-frames:v", `${frames}`, "-f", "null", "-"],
  ];
  const found: rules.EditResult["throughput"] = [];
  for (const encodes of [1, 2, 3, 4]) {
    const start = performance.now();
    const ends = await Promise.all(Array.from({ length: encodes }, () => ffmpeg(command).ended));
    const seconds = (performance.now() - start) / 1000;
    found.push({ encodes, perSecond: ends.every(({ code }) => code === 0) ? (encodes * frames) / seconds : NaN });
  }
  return found;
}

/** The bytes a segmented export leaves in its scratch before the join: every step's own file. */
async function scratchOf(plan: RenderPlan, dir: string): Promise<number> {
  const sizes = await Promise.all((plan.steps ?? []).map(({ args }) => fsp.stat(path.join(dir, args[args.length - 1]))));
  return sizes.reduce((sum, { size }) => sum + size, 0);
}

async function measureEdit(bench: Bench): Promise<rules.EditResult> {
  const { asked, interval, trial, out } = bench;
  const { spec, maker, tier, ceiling } = asked;
  const dir = path.join(out, "work", spec.name);
  const single = await planOf(asked, { pieces: false, branded: true });
  const pieces = await planOf(asked, { pieces: true, branded: true });
  if (single.transport === undefined || single.segments) throw new Error(`the app does not export the ${spec.name} edit whole in parts`);
  if (!pieces.segments) throw new Error(`the app does not export the ${spec.name} edit in pieces on this chip, its key frames known or not`);
  const starts = pieces.segments.frames.map((_, at, all) => all.slice(0, at).reduce((sum, frames) => sum + frames, 0));
  const commandsOf = ({ audio, steps = [], args }: RenderPlan): string =>
    [...(audio ? [audio] : []), ...steps, { args }].map((step) => `ffmpeg ${step.args.join(" ")}\n\n`).join("");
  await fsp.appendFile(
    path.join(out, "commands.txt"),
    clean(`${spec.name}, whole\n\n${commandsOf(single)}${spec.name}, in pieces\n\n${commandsOf(pieces)}`),
  );

  say(`${spec.name}: how many encodes the chip takes at once`);
  const encode = encodeOf(maker, tier);
  const needed = segmentsAtOnce(maker, SEGMENTS_AT_ONCE);
  let accepted = await takenAtOnce(spec, encode, 8);
  // Eight can take the chip's memory from each other, so too few of them say nothing yet about as many as are needed.
  if (accepted < needed) accepted = await takenAtOnce(spec, encode, needed);
  if (accepted < needed)
    throw new Error(`the chip takes only ${accepted} of the ${needed} encodes of this picture at once that the pieces need`);

  const runs: rules.TimedRun[] = [];
  let scratch = 0;
  for (const arm of RUNS) {
    await sleep(trial ? 2000 : 10_000);
    const first = runs.every((run) => run.arm !== arm);
    const at = path.join(dir, first ? arm : "again");
    const run = await timedRun(arm, arm === "single" ? single : pieces, at, bench);
    runs.push(run);
    say(`${spec.name}: ${arm === "single" ? "whole" : "in pieces"} in ${run.seconds.toFixed(2)} s, ${run.bytes} bytes`);
    if (first && arm === "pieces") scratch = await scratchOf(pieces, at);
    if (!first) await fsp.rm(at, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  const films = { single: "single.mp4", pieces: "pieces.mp4" };
  await fsp.rename(path.join(dir, "single", FILM), path.join(dir, films.single));
  await fsp.rename(path.join(dir, "pieces", FILM), path.join(dir, films.pieces));

  say(`${spec.name}: comparing the pictures`);
  const found = await compare(single, dir, films, spec.name === "4k" ? 5 : 1);
  const frames = found.hashes.true.length;
  const parts = await readPieces(pieces, path.join(dir, "pieces"), starts, frames);
  const [whole, joined] = [await factsOf(path.join(dir, films.single)), await factsOf(path.join(dir, films.pieces))];
  const [wholeSettings, joinedSettings] = [await settingsOf(path.join(dir, films.single)), await settingsOf(path.join(dir, films.pieces))];

  say(`${spec.name}: how much the chip encodes with one to four at once`);
  const throughput = await throughputOf(asked.films.sources[0], encode, spec.name === "4k" ? 600 : 1200);

  const own = rules.encodeOptions(single.args).join(" ");
  const segments = (pieces.steps ?? []).filter(({ role }) => role === "segment");
  // Every fact any version of the count reads: art-daddy/artdaddy#257 and #252 count each encoder's files by its own numbers.
  const counted = {
    ...{ encoder: "chip", encoderId: `chip-${maker}`, maker, quality: tier, sound: true },
    ...{ frames, fps: rules.KIT_FPS, width: spec.width, height: spec.height },
  } as unknown as Parameters<typeof segmentScratchBytes>[0];
  return {
    edit: spec.name,
    title: rules.titleOf(spec),
    picture: { width: spec.width, height: spec.height },
    ...{ frames, starts, runs, single: whole, pieces: joined },
    handed: rules.compareLists(found.hashes.true, parts.handed),
    unreadable: parts.unreadable,
    joined: rules.compareLists(parts.alone, found.hashes.pieces),
    decoded: rules.compareLists(found.hashes.single, found.hashes.pieces),
    settings: [
      ...parts.settings.flatMap((one, at) => rules.settingsDiffer(parts.settings[0], one).map((text) => `piece ${at}: ${text}`)),
      ...rules.settingsDiffer(wholeSettings, joinedSettings).map((text) => `the joined file: ${text}`),
    ],
    options: segments.flatMap(({ args }, at) => {
      const its = rules.encodeOptions(args).join(" ");
      return its === own ? [] : [`piece ${at}: ${its}, not ${own}`];
    }),
    keys: rules.keyFrames(whole.keys, joined.keys, starts, interval),
    faithful: {
      single: rules.faithfulOf(found.single.psnr, found.single.vmaf),
      pieces: rules.faithfulOf(found.pieces.psnr, found.pieces.vmaf),
    },
    joins: rules.joinWindows(starts, found),
    against: rules.againstSingle(found.apart.vmaf, starts[1]),
    atOnce: { accepted, needed },
    throughput,
    ceilingBytes: ceiling,
    scratch: { bytes: scratch, counted: segmentScratchBytes(counted) },
  };
}

// ---- The run ----

/** A new folder `name` in `parent`, or `name-2` and so on where that is taken: what the run writes and removes is its own. */
async function newFolder(parent: string, name: string): Promise<string> {
  await fsp.mkdir(parent, { recursive: true });
  for (let number = 1; ; number++) {
    const folder = path.join(parent, number === 1 ? name : `${name}-${number}`);
    try {
      await fsp.mkdir(folder);
      return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

async function save(result: rules.KitResult, out: string): Promise<void> {
  await fsp.writeFile(path.join(out, "result.json"), clean(JSON.stringify(result, null, 2)));
  await fsp.writeFile(path.join(out, "report.txt"), clean(rules.reportText(result)));
}

async function commitOf(): Promise<string> {
  const copied = rules.commitInName(path.basename(ROOT));
  if (copied !== null) return `${copied} by its folder's name`;
  const git = (...args: string[]): Promise<string> => begin("git", args).done;
  try {
    const head = (await git("rev-parse", "HEAD")).trim();
    return (await git("status", "--porcelain", "--untracked-files=no")).trim() ? `${head} with changes` : head;
  } catch {
    return "not known";
  }
}

/** What this PC is, its other chips, and what would spoil the times of a run on it now. */
async function lookAtPc(
  { maker, refused }: { maker: rules.KitMaker; refused: Refused },
  version: string,
  trial: boolean,
): Promise<{ pc: rules.PcFacts; others: string[]; spoils: string[] }> {
  const asked = await askWindows();
  const busy = await busyFor(trial ? 3 : 10);
  const chips = rules.chipsOf(maker, asked.video);
  const mains = rules.onMains(asked);
  const spoils: string[] = [];
  if (mains !== true) spoils.push(mains === null ? "whether the PC is on mains power is not known" : "the PC runs on its battery");
  if (asked.apps > 0) spoils.push("ArtDaddy is open");
  if (!(busy <= 0.2)) spoils.push(`other programs use ${Math.round(100 * busy)}% of the processor`);
  const pc = {
    chip: chips.map(({ name }) => name).join(" + ") || "not named by Windows",
    driver: chips.map(({ driver }) => driver).join(" + ") || "not known",
    ...{ processor: asked.processor, threads: os.cpus().length, memoryBytes: os.totalmem(), windows: asked.windows },
    ...{ ffmpeg: version, mains, busy },
  };
  return { pc, others: rules.otherChips(maker, asked.video, refused), spoils };
}

async function enoughRoom(folders: readonly string[], { trial, edits }: rules.KitOptions): Promise<void> {
  const needed = (trial ? 10 : edits.includes("4k") ? 40 : 15) * GIB;
  for (const folder of folders) {
    const { bavail, bsize } = await fsp.statfs(folder);
    if (bavail * bsize < needed)
      throw new Error(`${needed / GIB} GB of free disk space are needed at ${folder} and ${Math.floor((bavail * bsize) / GIB)} GB are left`);
  }
}

/** Lets the chip's segments in for this process, where the app does not draw them yet. */
function letIn(maker: rules.KitMaker, codec: string, interval: number): void {
  const known = KEYFRAME_GRIDS.get(codec)?.interval ?? null;
  if (known !== null && known !== interval)
    throw new Error(`the chip's key frames are ${interval} frames apart here and are known as ${known}`);
  if (!(SEGMENT_MAKERS as readonly string[]).includes(maker)) asIfMeasured(maker, interval);
}

async function measure(options: rules.KitOptions, result: rules.KitResult, out: string): Promise<void> {
  const { edits, tier, trial, keep } = options;
  const { maker } = result;
  const samples = watch();
  for (const name of edits) {
    const spec = rules.editSpec(name, trial);
    const films = await filmsOf(spec, result.pc.ffmpeg);
    // Read once: the commands follow from it, and every run of an edit has the same ones.
    const asked = { spec, films, maker, tier, ceiling: ceilingBytes(os.freemem()) };
    say(`${name}: how far apart the chip puts its key frames`);
    const folder = path.join(out, "work", `${name}-interval`);
    const interval = await intervalFor(asked, folder);
    await sameEverywhere(asked, interval, folder);
    if (result.interval === null) letIn(maker, chipVideoArgs(maker, tier).codec, interval);
    else if (result.interval !== interval)
      throw new Error(`the chip's key frames are ${interval} frames apart in ${name} and ${result.interval} before`);
    result.interval = interval;
    const rates = new Set([rules.KIT_FPS, ...rules.otherEncodes(tier).map(({ fps }) => fps)]);
    say(`${name}: a key frame every ${interval} frames, at ${[...rates].sort((a, b) => a - b).join(", ")} frames a second and in every quality`);
    result.edits.push(await measureEdit({ asked, interval, trial, out, samples }));
    await save(result, out);
    if (!trial && rules.onMains(await askWindows()) !== true)
      throw new Error(`the PC was not on mains power at the end of the ${name} edit, so its times say nothing`);
    if (!keep) await clearWork(out);
  }
}

const clearWork = (out: string): Promise<void> =>
  fsp.rm(path.join(out, "work"), { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
function killAll(): void {
  for (const child of live) child.kill();
}

async function main(): Promise<number> {
  const options = rules.readOptions(process.argv.slice(2));
  if (options.help) {
    console.log(rules.HELP);
    return 0;
  }
  if (process.platform !== "win32") throw new Error("the kit runs on Windows, where the app draws long exports in pieces");
  // What was asked for is relative to the caller's folder, and the pinned ffmpeg is looked for from this repository's.
  const asked = options.ffmpeg === null ? null : path.resolve(options.ffmpeg);
  const chosen = options.out === null ? null : path.resolve(options.out);
  process.chdir(ROOT);
  await findTools(asked);
  const chip = await chooseMaker(options);
  const { maker } = chip;
  const encoder = encodeOf(maker, options.tier);
  const [idr] = KEYFRAME_GRIDS.get(encoder[1])?.idr ?? [];
  const known = await ffmpeg(["-hide_banner", "-h", `encoder=${encoder[1]}`]).done;
  if (idr === undefined || !known.includes(`${idr} `)) throw new Error(`this ffmpeg's ${encoder[1]} has no ${idr}`);
  const version = (await ffmpeg(["-version"]).done).split(/\r?\n/)[0];
  say(`${maker}: looking at the PC`);
  const { pc, others, spoils } = await lookAtPc(chip, version, options.trial);
  if (spoils.length > 0 && !options.trial) throw new Error(`the times would say nothing: ${spoils.join("; ")}`);

  const started = new Date().toISOString();
  const out = await newFolder(chosen ?? HOME, `${maker}-${started.slice(0, 19).replaceAll(":", "-")}`);
  await fsp.mkdir(HOME, { recursive: true });
  await enoughRoom([HOME, out], options);
  log = path.join(out, "log.txt");
  const result: rules.KitResult = {
    ...{ version: 1, started, commit: await commitOf(), trial: options.trial, maker, tier: options.tier },
    ...{ encoder: encoder.join(" "), interval: null, pc, warnings: [...others, ...spoils], edits: [], stopped: null },
  };
  try {
    await measure(options, result, out);
  } catch (error) {
    result.stopped = interrupted ? "stopped by hand" : messageOf(error);
  }
  killAll();
  // Before the report is written: a full disk may be what ended the run.
  if (!options.keep) await clearWork(out).catch((error: unknown) => console.error(`${path.join(out, "work")} is left: ${messageOf(error)}`));
  console.log(`\n${rules.reportText(result)}`);
  await save(result, out);
  console.log(`The results: ${out}`);
  return { PASS: 0, TRIAL: 0, FAIL: 1, "NOT MEASURED": 2 }[rules.verdictOf(result).word];
}

process.once("SIGINT", () => {
  interrupted = true;
  killAll();
});
try {
  process.exitCode = await main();
} catch (error) {
  console.error(messageOf(error));
  process.exitCode = 2;
} finally {
  killAll();
}
