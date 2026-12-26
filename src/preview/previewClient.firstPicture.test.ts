// The lines the app's own log gets about first pictures (art-daddy/backlog#277), through the real preview
// client with a stand-in for its worker: whether the wait is told as the thing it was for, whether a
// picture that never comes is told of too, whether a line can carry anything of the person's own, and
// whether the page is left as it was: nothing more sent, no timer running.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPreviewClient, type PreviewClientDeps } from "./previewClient";
import type { PictureFacts, Step } from "./firstPicture";
import { _resetLighterSwitch, setLighterCopies } from "./lighterSwitch";
import { proxyRel } from "./proxyPaths";
import type { PreviewFacts } from "../api/editorEvents";
import { useProxyJobs } from "../store/proxyJobs";
import { emptyTimeline, type Timeline } from "../timeline/model";
import type { ProjectStoreAccess } from "../tools/store";

vi.mock("./fonts", () => ({ loadBundledFonts: vi.fn(async () => undefined) }));

const HOME = "C:/Users/Asha/ArtDaddy/projects";
/** The clock is the stand-in one, so it and the timers move together. */
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const settle = () => wait(0);

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage(message: { type: string }): void {
    if (message.type === "probe") this.emit({ type: "capabilities", webgl2: true, chip: "intel" });
    if (message.type === "dispose") this.emit({ type: "disposed" });
  }
  terminate(): void {}
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
  says(source: string, step: Step, facts?: PictureFacts): void {
    this.emit({ type: "picture", source, step, at: Date.now(), ...(facts ? { facts } : {}) });
  }
}

/** Library ids whose files are `Trip to Goa <id>.mov`; `still` ones are pictures stored as videos. */
const storeOf = (project: string, stills: string[] = []) =>
  ({
    projectDir: `${HOME}/${project}`,
    resolveRef: async (id: string) =>
      `${HOME}/${project}/library/Trip to Goa ${id}.${stills.includes(id) ? "png" : "mov"}`,
    exists: async () => false,
    byteSize: async () => 1024,
  }) as unknown as ProjectStoreAccess;

/** Clips one after another, ten seconds each. */
const timelineOf = (...ids: string[]): Timeline => ({
  ...emptyTimeline(),
  canvas: { width: 1920, height: 1080, fps: 30 },
  tracks: [
    {
      id: "v",
      kind: "video",
      z: 0,
      clips: ids.map((id, i) => ({
        id: `clip-${id}`,
        kind: "video",
        media_ref: id,
        source_in: 0,
        source_out: 300,
        timeline_in: i * 300,
        timeline_out: (i + 1) * 300,
      })),
    },
  ],
});

const original = (id: string) =>
  `http://asset.localhost/${encodeURIComponent(`${HOME}/${id}.mov`)}`;
const copyOf = (id: string) =>
  `http://asset.localhost/${encodeURIComponent(`${HOME}/one/${proxyRel(`library/${id}.mov`)}`)}`;
const DRAWN: PictureFacts = { codec: "avc1", size: "1080p", decoder: "hardware", kept: 1 };

const open: Array<{ dispose(): void }> = [];
function setup(
  resolve: NonNullable<PreviewClientDeps["resolve"]> = async (_s, id) => original(id),
  resolveLighter?: PreviewClientDeps["resolveLighter"],
) {
  const worker = new FakeWorker();
  const lines: string[] = [];
  const sent: PreviewFacts[] = [];
  const canvas = { transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
  const client = createPreviewClient(canvas, {
    createWorker: () => worker as unknown as Worker,
    resolve,
    resolveLighter,
    resolveAnimation: async () => null,
    log: (line) => lines.push(line),
    report: (facts) => sent.push(facts),
    now: () => Date.now(),
  });
  open.push(client);
  /** What a line says, without the words before it. */
  const read = (line: string) =>
    JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
  return { worker, client, lines, sent, read };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  useProxyJobs.setState({ jobs: [] });
});
afterEach(() => {
  for (const client of open.splice(0)) client.dispose();
  expect(vi.getTimerCount(), "a timer is still running").toBe(0);
  vi.useRealTimers();
  _resetLighterSwitch();
  localStorage.clear();
});

describe("a line for the first picture of a video", () => {
  it("cuts the wait after a project is opened into what it was for", async () => {
    let found!: () => void;
    const { worker, client, lines, read } = setup(async (_s, id, checking) => {
      checking?.(true);
      await new Promise<void>((done) => (found = done));
      checking?.(false);
      await new Promise((done) => setTimeout(done, 20));
      return original(id);
    });
    client.setStore(storeOf("one"));
    client.render(timelineOf("a"), 0);
    await wait(300);
    found();
    await settle();
    await wait(20);
    await wait(12);
    for (const [step, ms] of [
      ["index", 41],
      ["read", 9],
      ["decoder", 700],
      ["first_frame", 81],
      ["this_frame", 130],
      ["draw", 4],
    ] as const) {
      worker.says("a", step);
      await wait(ms);
    }
    worker.says("a", "drawn", DRAWN);
    worker.emit({ type: "rendered", time: 0 });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^first picture \{/);
    expect(read(lines[0])).toEqual({
      ms: 1_297,
      waits: {
        checks: 300,
        look_up: 20,
        start: 12,
        index: 41,
        read: 9,
        decoder: 700,
        first_frame: 81,
        this_frame: 130,
        draw: 4,
      },
      from: "open",
      file: "mov",
      copy: false,
      ...DRAWN,
      chip: "intel",
    });
  });

  it("tells the wait for a smaller copy apart from the turn before it, and what plays is the copy", async () => {
    let copied = false;
    const { worker, client, lines, read } = setup(async (_s, id) => (copied ? copyOf(id) : null));
    client.setStore(storeOf("one"));
    client.render(timelineOf("a"), 0);
    await settle();
    worker.says("a", "address");
    worker.emit({ type: "rendered", time: 0 });
    await wait(4_000); // two other copies are being made
    useProxyJobs.getState().begin(`${HOME}/one/library/a.mov`, "Trip to Goa a", ["a"]);
    await wait(5_000);
    useProxyJobs.getState().finish(`${HOME}/one/library/a.mov`);
    copied = true;
    client.render(timelineOf("a"), 0); // the page draws the timeline again once a copy is there
    await settle();
    worker.says("a", "first_frame");
    await wait(50);
    worker.says("a", "drawn", { ...DRAWN, size: "720p" });

    expect(lines).toHaveLength(1);
    expect(read(lines[0])).toMatchObject({
      ms: 9_050,
      waits: { copy_turn: 4_000, copy: 5_000, first_frame: 50 },
      file: "mov",
      copy: true,
      size: "720p",
    });
  });

  it("says whether the video was there when the project was opened or came later", async () => {
    const { worker, client, lines, read } = setup();
    client.setStore(storeOf("one"));
    client.render(timelineOf("a"), 0);
    await settle();
    worker.says("a", "drawn", DRAWN);
    client.render(timelineOf("a", "b"), 10);
    await settle();
    await wait(80);
    worker.says("b", "drawn", DRAWN);
    expect(lines.map((line) => read(line)).map(({ from, ms }) => [from, ms])).toEqual([
      ["open", 0],
      ["later", 80],
    ]);
  });

  it("starts when the playhead comes to the video, also while its address is still looked up", async () => {
    const found: Array<() => void> = [];
    const { worker, client, lines, read } = setup(async (_s, id) => {
      await new Promise<void>((done) => found.push(done));
      return original(id);
    });
    client.setStore(storeOf("one"));
    const timeline = timelineOf("a", "b");
    client.render(timeline, 0);
    await wait(500);
    client.render(timeline, 15); // the second clip: nobody waits for the first one now
    await wait(200);
    for (const go of found) go();
    await settle();
    worker.says("b", "drawn", DRAWN);
    worker.says("a", "drawn", DRAWN);
    expect(lines).toHaveLength(1);
    expect(read(lines[0])).toMatchObject({ ms: 200, waits: { look_up: 200 } });
  });

  it("is written once a video, and one hundred times a project at the most", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `v${i}`);
    const { worker, client, lines } = setup();
    client.setStore(storeOf("one"));
    client.render(timelineOf(...ids), 0);
    await settle();
    for (const id of [ids[0], ids[0], ...ids]) {
      worker.says(id, "draw");
      worker.says(id, "drawn", DRAWN);
    }
    expect(lines).toHaveLength(100);
    client.setStore(storeOf("two"));
    client.render(timelineOf("a"), 0);
    await settle();
    worker.says("a", "drawn", DRAWN);
    expect(lines).toHaveLength(101);
  });

  it("says a lighter copy is a copy, wherever it is kept", async () => {
    setLighterCopies(true);
    const lighter = `asset://${HOME}/cache/copies/a.lighter.r1.mp4`;
    const { worker, client, lines, read } = setup(undefined, async () => ({
      url: lighter,
      w: 3840,
      h: 2160,
      clock: { timescale: 30, start: 0, end: 300 },
    }));
    client.setStore(storeOf("one"));
    client.render(timelineOf("a"), 0);
    await settle();
    worker.says("a", "drawn", DRAWN);
    expect(read(lines[0])).toMatchObject({ file: "mov", copy: true });
  });

  it("is not written for a picture that is stored as a video", async () => {
    const { worker, client, lines } = setup();
    client.setStore(storeOf("one", ["logo"]));
    client.render(timelineOf("logo"), 0);
    await settle();
    worker.emit({ type: "rendered", time: 0 });
    await wait(4_000_000);
    expect(lines).toEqual([]);
  });
});

describe("a first picture that does not come", () => {
  it("is told of four times while it is waited for, with what it waits for", async () => {
    const { worker, client, lines, read } = setup();
    client.setStore(storeOf("one"));
    client.render(timelineOf("a"), 0);
    await settle();
    worker.says("a", "first_frame");
    await wait(7_200_000);
    expect(lines.every((line) => line.startsWith("no picture yet {"))).toBe(true);
    expect(lines.map((line) => read(line)).map(({ ms, on }) => [ms, on])).toEqual([
      [10_000, "first_frame"],
      [60_000, "first_frame"],
      [600_000, "first_frame"],
      [3_600_000, "first_frame"],
    ]);
  });

  it("says why, where the preview said it", async () => {
    const { worker, client, lines, read } = setup();
    client.setStore(storeOf("one"));
    client.render(timelineOf("a"), 0);
    await settle();
    worker.says("a", "index");
    worker.emit({ type: "failure", source: "a", reason: "read_failed", codec: "" });
    await wait(10_000);
    expect(read(lines[0])).toMatchObject({ on: "index", failure: "read_failed" });
  });

  it("is told of when the preview as a whole has died", async () => {
    const { worker, client, lines, read } = setup();
    client.setStore(storeOf("one"));
    client.render(timelineOf("a"), 0);
    await settle();
    worker.emit({ type: "error", message: "context lost" });
    await wait(10_000);
    expect(lines.map((line) => read(line))).toMatchObject([
      { on: "start", failure: "worker_failed" },
    ]);
  });

  it("is not told of once nobody waits: the playhead moved on, or the project was closed", async () => {
    const { worker, client, lines } = setup();
    client.setStore(storeOf("one"));
    client.render(timelineOf("a"), 0);
    await settle();
    worker.says("a", "read");
    await wait(9_000);
    worker.says("a", "left");
    await wait(60_000);
    worker.says("a", "read");
    await wait(9_000);
    client.setStore(null);
    await wait(60_000);
    expect(lines).toEqual([]);
  });
});

describe("a video the page has no address for", () => {
  const FILE = `${HOME}/one/library/Trip to Goa a.mov`;
  /** The drive its file is on, whether its smaller copy is there, and the answers the drive owes while it is `slow`. */
  function onDrive() {
    const drive = { file: "there" as "there" | "gone" | "silent", copied: false, slow: false };
    const owed: Array<() => void> = [];
    const { client, ...rest } = setup(async (_s, id) => (drive.copied ? copyOf(id) : null));
    const store = storeOf("one");
    store.resolveRef = async () => {
      if (drive.slow) await new Promise<void>((answer) => owed.push(answer));
      if (drive.file === "silent") throw new Error("the drive does not answer");
      return drive.file === "there" ? FILE : null;
    };
    client.setStore(store);
    /** The page draws the timeline again, as it does when something about its files has changed. */
    const again = async () => {
      client.render(timelineOf("a"), 0);
      await settle();
    };
    return { ...rest, drive, owed, again };
  }

  it("waits for its file while that is not there, and for a copy only when it is", async () => {
    const { worker, lines, read, drive, again } = onDrive();
    drive.copied = true;
    await again();
    worker.says("a", "read");
    await wait(1_000);
    Object.assign(drive, { file: "gone", copied: false }); // the drive is pulled out
    await again();
    worker.says("a", "first_frame"); // said before the worker had heard of it
    worker.says("a", "address");
    await wait(4_000);
    drive.file = "there"; // it is back, and its copy has to be made again
    await again();
    await wait(5_000);
    expect(lines.map((line) => read(line))).toMatchObject([
      { on: "copy_turn", failure: "unresolved" },
    ]);
    expect(read(lines[0]).waits).toEqual({ read: 1_000, offline: 4_000, copy_turn: 5_000 });
  });

  it("waits for its own file, however long another one is looked for", async () => {
    let found!: () => void;
    const { client, lines, read } = setup(async (_s, id) => {
      if (id === "b") await new Promise<void>((done) => (found = done));
      return id === "b" ? original(id) : null;
    });
    const store = storeOf("one");
    store.resolveRef = async (id: string) => (id === "a" ? null : `${HOME}/one/library/${id}.mov`);
    client.setStore(store);
    client.render(timelineOf("a", "b"), 0);
    await wait(3_000);
    found();
    await wait(7_000);
    expect(lines.map((line) => read(line))).toMatchObject([
      { on: "offline", waits: { offline: 10_000 } },
    ]);
  });

  it("is only looked for where the drive does not answer: nobody can tell", async () => {
    const { lines, read, drive, again } = onDrive();
    drive.file = "silent";
    await again();
    await wait(10_000);
    expect(lines.map((line) => read(line))).toMatchObject([
      { on: "look_up", waits: { look_up: 10_000 } },
    ]);
    expect(read(lines[0])).not.toHaveProperty("failure");
  });

  it("no longer waits for a copy being made when making it has failed", async () => {
    const { lines, read, again } = onDrive();
    await again();
    useProxyJobs.getState().begin(FILE, "Trip to Goa a", ["a"]);
    await wait(3_000);
    useProxyJobs.getState().finish(FILE); // there is none, so nothing makes the page look again
    await wait(7_000);
    expect(lines.map((line) => read(line))).toMatchObject([
      { on: "copy_turn", waits: { copy: 3_000, copy_turn: 7_000 } },
    ]);
  });

  it("has one after all: what the drive answers late about the time before is not heard", async () => {
    const { worker, lines, read, drive, owed, again } = onDrive();
    await again();
    drive.slow = true;
    await again();
    drive.copied = true;
    await again();
    worker.says("a", "read");
    expect(owed.length).toBeGreaterThan(0);
    for (const answer of owed) answer();
    await wait(10_000);
    expect(lines.map((line) => read(line))).toMatchObject([
      { on: "read", waits: { read: 10_000 } },
    ]);
  });
});

describe("what a line can hold", () => {
  // The words the privacy text lists, one by one (art-daddy/backlog#277). A new one is a new thing
  // written about a person's PC or files: it belongs in that list first.
  const WORDS: Record<string, "number" | "boolean" | RegExp> = {
    ms: "number",
    on: /^(look_up|checks|offline|copy_turn|copy|start|index|read|decoder|first_frame|this_frame|draw)$/,
    from: /^(open|later)$/,
    file: /^(mp4|m4v|mov|webm|mkv|avi|other)$/,
    copy: "boolean",
    codec: /^[a-z0-9]{0,8}$/i,
    size: /^(720p|1080p|1440p|4k|bigger)$/,
    decoder: /^(hardware|software|unknown)$/,
    kept: "number",
    chip: /^(amd|nvidia|intel|apple|qualcomm|software|other|unknown)$/,
    failure: /^[a-z_]+$/,
  };

  it("is only these words and numbers, and nothing goes out that did not before", async () => {
    let copied = false;
    const { worker, client, lines, sent, read } = setup(async (_s, id) =>
      id === "a" ? original(id) : copied ? copyOf(id) : null,
    );
    client.setStore(storeOf("one"));
    client.render(timelineOf("a", "b"), 0);
    await settle();
    worker.says("a", "decoder");
    worker.emit({ type: "failure", source: "a", reason: "decoder_error", codec: "avc1" });
    await wait(10_000);
    worker.says("a", "drawn", DRAWN);
    worker.emit({ type: "firstFrame", source: "a" });
    worker.says("a", "left");
    worker.says("b", "address");
    await wait(12_000);
    copied = true;
    client.render(timelineOf("a", "b"), 10);
    await settle();
    worker.says("b", "draw");
    worker.says("b", "drawn", DRAWN);

    expect(lines).toHaveLength(4);
    const seen = new Set<string>();
    for (const line of lines) {
      const { waits, ...rest } = read(line);
      for (const [wait, ms] of Object.entries(waits as object)) {
        expect(wait).toMatch(WORDS.on as RegExp);
        expect(ms).toBeTypeOf("number");
      }
      for (const [key, value] of Object.entries(rest)) {
        seen.add(key);
        const word = WORDS[key];
        expect(word, `${key} is not in the list`).toBeDefined();
        if (word instanceof RegExp) expect(value).toMatch(word);
        else expect(value).toBeTypeOf(word);
      }
      expect(line).not.toMatch(/Asha|Goa|Users|localhost|clip-|project/i);
    }
    expect([...seen].sort()).toEqual(Object.keys(WORDS).sort());
    expect(sent.map((facts) => facts.what)).toEqual(["failure", "first_frame"]);
  });

  it("comes from files that name nothing that sends", () => {
    for (const name of ["firstPicture.ts", "firstPictureLog.ts", "../platform/appLog.ts"])
      expect(readFileSync(join(__dirname, name), "utf8"), name).not.toMatch(
        /"[^"]*\/api\/(?!core)|\bfetch\b|sendBeacon|XMLHttpRequest|WebSocket/,
      );
  });
});
