// A video's lighter copy on its way to the compositor (lighterCopy.ts, art-daddy/backlog#335), from the file on disk to
// the message the runtime gets: when it is given, when it goes, and that the page asks for it nowhere else.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LIGHTER_CLOCK, LIGHTER_ROOT, LighterDisk, putLighterCopy } from "../test/lighterDisk";
import { ProjectDisk } from "../test/projectDisk";
import { emptyTimeline, type Timeline } from "../timeline/model";
import { _resetAppCaches } from "../tools/appCache";
import { ProjectStoreAccess } from "../tools/store";
import { highH264DecodesCorrectly } from "./h264Support";
import { hevcDecodesCorrectly, hevcRefused } from "./hevcSupport";
import { _resetLighterSwitch, announceLighterCopies, setLighterCopies } from "./lighterSwitch";
import { createPreviewClient } from "./previewClient";
import type { PreviewInbound, PreviewOutbound } from "./protocol";
import { posterRel, proxyRel, webNoRel, webOkRel } from "./proxyPaths";
import {
  _resetAssetAccess,
  clearSourceUrlCache,
  resolvePosterUrl,
  resolvePreviewUrl,
  resolveSourceUrl,
  setAssetAccessGrant,
  setAssetUrlConverter,
} from "./resolve";

vi.mock("./h264Support", () => ({ highH264DecodesCorrectly: vi.fn() }));
vi.mock("./hevcSupport", () => ({ hevcDecodesCorrectly: vi.fn(), hevcRefused: vi.fn() }));
vi.mock("./fonts", () => ({ loadBundledFonts: vi.fn(async () => undefined) }));
vi.mock("../api/editorEvents", async (original) => ({
  ...(await original<typeof import("../api/editorEvents")>()),
  recordPreview: vi.fn(),
}));

const PROJECT = "C:/proj";
const FILE = `${PROJECT}/library/holiday.mp4`;
const ORIGINAL = `asset://${FILE}`;
const ANSWERS = { h264: true, hevc: false };
const UHD = { w: 3840, h: 2160, clock: LIGHTER_CLOCK };
/** A video that is not in the project's folder. */
const LINKED = "C:/Users/me/Videos/holiday.mp4";
/** When the video was written. */
const WRITTEN = 1_800_000_000_000;

type Render = Extract<PreviewInbound, { type: "render" }>;

/** The runtime's end of the line. */
class Runtime {
  readonly renders: Render[] = [];
  onmessage: ((e: MessageEvent<PreviewOutbound>) => void) | null = null;
  onerror = null;
  postMessage(message: PreviewInbound): void {
    if (message.type === "probe") this.say({ type: "capabilities", webgl2: true });
    if (message.type === "render") this.renders.push(message);
  }
  say(data: PreviewOutbound): void {
    this.onmessage?.({ data } as MessageEvent<PreviewOutbound>);
  }
  terminate(): void {}
}

const timeline = (): Timeline => ({
  ...emptyTimeline(),
  tracks: [
    {
      id: "v",
      kind: "video",
      z: 0,
      clips: [
        {
          id: "c",
          kind: "video",
          media_ref: "holiday",
          source_in: 0,
          source_out: 90,
          timeline_in: 0,
          timeline_out: 90,
        },
      ],
    },
  ],
});

const opened: Array<() => void> = [];
/** Long enough for everything a message leads to: all of it is on a disk in memory. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A project with one 4K video the preview plays itself, on `disk`: a file of its own, or the one at `linked`. */
async function project(disk: LighterDisk, dir = PROJECT, linked?: string) {
  const file = linked ?? `${dir}/library/holiday.mp4`;
  disk.put(file, "the original");
  disk.written.set(ProjectDisk.key(file), WRITTEN);
  disk.put(`${dir}/${webOkRel(file, ANSWERS)}`, "");
  disk.put(
    `${dir}/internals/library.json`,
    JSON.stringify({
      clips: [
        linked
          ? { id: "holiday", kind: "video", path: linked, external: true }
          : { id: "holiday", kind: "video", path: "library/holiday.mp4" },
      ],
    }),
  );
  const store = new ProjectStoreAccess(dir, disk);
  return { store, version: (await store.fileVersion(file))! };
}

/** The preview of `store`, drawn at `time`. */
async function show(store: ProjectStoreAccess, time = 0) {
  const runtime = new Runtime();
  const canvas = { transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
  const client = createPreviewClient(canvas, { createWorker: () => runtime as unknown as Worker });
  opened.push(() => client.dispose());
  client.setStore(store);
  const drawn = timeline();
  client.render(drawn, time);
  await settle();
  return {
    client,
    runtime,
    seek: (to: number) => client.render(drawn, to),
    /** Where the runtime was last told to read the video, and the size it was told with it. */
    last: () => {
      const { urls, time: at } = runtime.renders.at(-1)!;
      return { url: urls.holiday, shown: runtime.renders.at(-1)!.lighter?.holiday, at };
    },
  };
}

let disk: LighterDisk;
let grants: Array<[string, boolean]> = [];
beforeEach(() => {
  vi.mocked(highH264DecodesCorrectly).mockResolvedValue(ANSWERS.h264);
  vi.mocked(hevcDecodesCorrectly).mockResolvedValue(ANSWERS.hevc);
  vi.mocked(hevcRefused).mockResolvedValue(true);
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  localStorage.clear();
  _resetLighterSwitch();
  _resetAssetAccess();
  clearSourceUrlCache();
  grants = [];
  setAssetAccessGrant(async (path, directory) => void grants.push([path, directory]));
  setAssetUrlConverter((path) => `asset://${path}`);
  disk = new LighterDisk();
});
afterEach(() => {
  for (const close of opened.splice(0)) close();
  _resetLighterSwitch();
  _resetAppCaches();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("a finished lighter copy", () => {
  it("is not looked for while they are switched off, as the app ships: the message is what it always was", async () => {
    const { store, version } = await project(disk);
    await putLighterCopy(disk, store, version);
    const asked = vi.spyOn(store, "lighterCopies");
    const { last, runtime } = await show(store);
    expect(last()).toMatchObject({ url: ORIGINAL });
    expect(Object.keys(runtime.renders[0])).not.toContain("lighter");
    expect(asked).not.toHaveBeenCalled();
    expect(grants.map(([path]) => path)).not.toContain(LIGHTER_ROOT);
  });

  it("is what the compositor reads once they are on, with the size and the clock of its original and nothing else changed", async () => {
    const { store, version } = await project(disk);
    disk.put(`${PROJECT}/${posterRel(FILE)}`, "poster");
    const copy = await putLighterCopy(disk, store, version);
    const before = await show(store);
    setLighterCopies(true);
    await settle();
    expect(before.last()).toEqual({ url: `asset://${copy}`, shown: UHD, at: 0 });
    // The web view may read the copies' folder now, and that was asked for.
    expect(grants).toContainEqual([LIGHTER_ROOT, true]);
    const [plain, lighter] = [before.runtime.renders[0], before.runtime.renders.at(-1)!];
    expect({ ...lighter, urls: plain.urls, lighter: undefined }).toEqual({
      ...plain,
      lighter: undefined,
    });
  });

  it("is handed to nobody else who asks for the video", async () => {
    const { store, version } = await project(disk);
    disk.put(`${PROJECT}/${posterRel(FILE)}`, "poster");
    const copy = await putLighterCopy(disk, store, version);
    setLighterCopies(true);
    const { last } = await show(store);
    expect(last().url).toBe(`asset://${copy}`);
    const others = [
      await store.resolveRef("holiday"),
      await store.resolveMediaRef("holiday"),
      await resolveSourceUrl(store, "holiday"),
      await resolvePreviewUrl(store, "holiday"),
      await resolvePosterUrl(store, "holiday"),
    ];
    expect(others).toEqual([
      FILE,
      FILE,
      ORIGINAL,
      ORIGINAL,
      `asset://${PROJECT}/${posterRel(FILE)}`,
    ]);
  });

  it("comes by itself when it is finished while the project is open, where the playhead is by then", async () => {
    const { store, version } = await project(disk);
    setLighterCopies(true);
    const { last, seek, runtime } = await show(store, 1);
    expect(last()).toEqual({ url: ORIGINAL, shown: undefined, at: 1 });
    seek(2.5);
    const copy = await putLighterCopy(disk, store, version);
    expect(runtime.renders).toHaveLength(1);
    announceLighterCopies();
    await settle();
    expect(last()).toEqual({ url: `asset://${copy}`, shown: UHD, at: 2.5 });
  });

  it("is found even when it was finished while the answer was on its way", async () => {
    const { store, version } = await project(disk);
    setLighterCopies(true);
    let answer!: () => void;
    const asking = new Promise<void>((resolve) => (answer = resolve));
    // The first look-up finds none, and says so only after the copy has been finished and shown.
    vi.spyOn(store, "fileVersion").mockImplementationOnce(async () => {
      await asking;
      return null;
    });
    const { client, last, runtime } = await show(store);
    expect(runtime.renders).toHaveLength(0);
    const copy = await putLighterCopy(disk, store, version);
    announceLighterCopies();
    await settle();
    answer();
    await settle();
    expect(last()).toMatchObject({ url: `asset://${copy}`, shown: UHD });
    client.render(timeline(), 0); // an edit: what was found is asked for again
    await settle();
    expect(last()).toMatchObject({ url: `asset://${copy}`, shown: UHD });
  });

  it("goes when they are switched off, and comes back when they are switched on", async () => {
    const { store, version } = await project(disk);
    const copy = await putLighterCopy(disk, store, version);
    setLighterCopies(true);
    const { last } = await show(store);
    for (const on of [false, true, false]) {
      setLighterCopies(on);
      await settle();
      expect(last().url).toBe(on ? `asset://${copy}` : ORIGINAL);
      expect(last().shown).toEqual(on ? UHD : undefined);
    }
  });

  it("is not used for a video that plays from its preview copy: that one is as light", async () => {
    const { store, version } = await project(disk);
    await disk.remove(`${PROJECT}/${webOkRel(FILE, ANSWERS)}`);
    disk.put(`${PROJECT}/${webNoRel(FILE, ANSWERS)}`, "");
    disk.put(`${PROJECT}/${proxyRel(FILE)}`, "preview copy");
    await putLighterCopy(disk, store, version);
    setLighterCopies(true);
    const { last } = await show(store);
    expect(last()).toEqual({
      url: `asset://${PROJECT}/${proxyRel(FILE)}`,
      shown: undefined,
      at: 0,
    });
  });

  it("of what the file was before it was changed is never shown", async () => {
    const { store, version } = await project(disk);
    await putLighterCopy(disk, store, version);
    disk.put(FILE, "another film under the same name");
    setLighterCopies(true);
    const { last } = await show(store);
    expect(last()).toMatchObject({ url: ORIGINAL, shown: undefined });
  });

  it.each<[string, boolean, (store: ProjectStoreAccess, disk: LighterDisk) => void]>([
    ["is found", true, () => undefined],
    [
      "costs nobody their picture when the folder cannot be asked for",
      false,
      (_, later) => (later.lighterDir = () => Promise.reject(new Error())),
    ],
    [
      "costs nobody their picture when its size cannot be read",
      false,
      (again) => vi.spyOn(again, "byteSize").mockRejectedValue(new Error()),
    ],
  ])("in an app that is started again %s", async (_, found, given) => {
    const { store, version } = await project(disk);
    const copy = await putLighterCopy(disk, store, version);
    await (await store.lighterCopies())!.flush();
    _resetAppCaches();
    const later = disk.restarted();
    const again = new ProjectStoreAccess(PROJECT, later);
    given(again, later);
    setLighterCopies(true);
    expect((await show(again)).last().url).toBe(found ? `asset://${copy}` : ORIGINAL);
  });
});

describe.each([
  ["of the project's own", FILE, undefined],
  ["linked from elsewhere", LINKED, LINKED],
])("the copy of a video %s that is replaced where it lies while it is shown", (_, file, linked) => {
  // Not `setTimeout`: what the test waits for is a disk in memory.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] }));
  afterEach(() => void vi.useRealTimers());

  /** By one as large, in the same second. */
  const replace = () => {
    disk.put(file, "the_original");
    disk.written.set(ProjectDisk.key(file), WRITTEN + 400);
  };
  const shown = async () => {
    const { store, version } = await project(disk, PROJECT, linked);
    const copy = await putLighterCopy(disk, store, version);
    setLighterCopies(true);
    const preview = await show(store);
    expect(preview.last().url).toBe(`asset://${copy}`);
    return { ...preview, store, copy };
  };

  it("goes with the next edit", async () => {
    const { client, last } = await shown();
    replace();
    vi.setSystemTime(Date.now() + 1_000);
    client.render(timeline(), 0);
    await settle();
    expect(last()).toMatchObject({ url: `asset://${file}`, shown: undefined });
  });

  it("goes by itself when nobody edits, and the copy of what lies there now comes", async () => {
    const { store, copy, last } = await shown();
    replace();
    await vi.advanceTimersByTimeAsync(3_000);
    await settle();
    expect(last()).toMatchObject({ url: `asset://${file}`, shown: undefined });
    const next = await putLighterCopy(disk, store, (await store.fileVersion(file))!);
    announceLighterCopies();
    await settle();
    expect(next).not.toBe(copy);
    expect(last().url).toBe(`asset://${next}`);
  });

  it("stays while nobody touches the file, which is not looked at any more once the copy is not shown", async () => {
    const { client, store, copy, last, runtime } = await shown();
    const looked = vi.spyOn(store, "fileStamp");
    await vi.advanceTimersByTimeAsync(9_000);
    await settle();
    expect(last().url).toBe(`asset://${copy}`);
    expect(runtime.renders, "drawn again for nothing").toHaveLength(1);
    expect(looked).toHaveBeenCalled();
    client.render({ ...emptyTimeline(), tracks: [] }, 0);
    await settle();
    looked.mockClear();
    await vi.advanceTimersByTimeAsync(9_000);
    await settle();
    expect(looked).not.toHaveBeenCalled();
  });
});

describe("a lighter copy the runtime could not read", () => {
  it("gives way to the original, in every project and for as long as the app runs, and stays on the disk", async () => {
    const { store, version } = await project(disk);
    const copy = await putLighterCopy(disk, store, version);
    setLighterCopies(true);
    const { last, runtime } = await show(store, 1);
    expect(last().url).toBe(`asset://${copy}`);
    runtime.say({ type: "lighterFailed", source: "holiday", url: last().url });
    runtime.say({ type: "lighterFailed", source: "holiday", url: last().url }); // said twice
    await settle();
    expect(last()).toEqual({ url: ORIGINAL, shown: undefined, at: 1 });

    announceLighterCopies(); // another video's copy is finished
    await settle();
    expect(last().url).toBe(ORIGINAL);
    const other = await project(disk, "C:/other");
    expect(other.version, "the same video in another project").toBe(version);
    expect((await show(other.store)).last().url).toBe("asset://C:/other/library/holiday.mp4");
    expect(await disk.exists(copy)).toBe(true);
  });

  it("is told to nobody but the switch: it is no failure of the video", async () => {
    const { recordPreview } = await import("../api/editorEvents");
    vi.mocked(recordPreview).mockClear();
    const { store, version } = await project(disk);
    await putLighterCopy(disk, store, version);
    setLighterCopies(true);
    const { last, runtime } = await show(store);
    runtime.say({ type: "lighterFailed", source: "holiday", url: last().url });
    await settle();
    expect(recordPreview).not.toHaveBeenCalled();
  });
});

it("a preview that has been closed asks for nothing when the copies change", async () => {
  const { store } = await project(disk);
  setLighterCopies(true);
  const { client, runtime } = await show(store);
  client.dispose();
  const asked = vi.spyOn(store, "resolveRef");
  announceLighterCopies();
  await settle();
  expect(runtime.renders).toHaveLength(1);
  expect(asked).not.toHaveBeenCalled();
});
