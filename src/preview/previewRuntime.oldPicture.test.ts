// What is on the stage while a video's reader has not got to the picture that is wanted (art-daddy/backlog#119). The one
// before it may stay for a moment, in its own clip and in the one that takes its place on the track; then the poster shows.
// Where no poster is loaded it stays. A picture of another moment, or of a file the clip has no more, looks right and is
// not what the export writes. And whether what nobody sees any more is let go. The renderer is a stand-in that keeps its
// textures by name, the reader one that takes as long as it is told to get to another place.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startPreviewRuntime, type PreviewScope } from "./previewRuntime";
import type { PreviewInbound } from "./protocol";
import { emptyTimeline, type Clip, type Timeline } from "../timeline/model";

interface Reader {
  closed: boolean;
  /** When it has got to where it was sent. */
  there: number;
}
const state = vi.hoisted(() => ({
  /** What each texture shows: "film.jpg", or "film.mp4 60" for that picture of the file. */
  textures: new Map<string, string>(),
  /** What the layers of the last draw showed, from the bottom up. */
  stage: "",
  readers: [] as Reader[],
  takes: 0, // ms a reader needs to get to another place
  broken: "", // the file that cannot be read
  loaded: [] as string[], // photos and posters
}));
vi.mock("./renderer", () => ({
  PreviewRenderer: class {
    lost = false;
    setTexture = (name: string, picture: { shows: string }) =>
      void state.textures.set(name, picture.shows);
    hasTexture = (name: string) => state.textures.has(name);
    dropTextures = (match: (name: string) => boolean) => {
      for (const name of [...state.textures.keys()]) if (match(name)) state.textures.delete(name);
    };
    render = ({ layers }: { layers: Array<{ source: string }> }) => {
      state.stage = layers.map((l) => state.textures.get(l.source) ?? "nothing").join(" + ");
    };
    dispose = () => undefined;
  },
}));
vi.mock("./loader", () => ({
  loadImage: async (url: string) => {
    if (url === state.broken) throw new Error("cannot be read");
    state.loaded.push(url);
    return { bitmap: { shows: url, close: () => undefined }, dims: { w: 160, h: 90 } };
  },
}));
vi.mock("./videoSource", () => ({
  VideoSource: class implements Reader {
    dims = { w: 160, h: 90 };
    end = 1000;
    codecFamily = "avc1";
    keptBack = 0;
    waitsFor = "first_frame";
    at = -Infinity; // the number of the picture it was sent to
    there = 0;
    closed = false;
    constructor(private readonly url: string) {
      state.readers.push(this);
    }
    whenReady = async () => {
      if (this.url === state.broken) throw new Error("cannot be read");
    };
    get wants() {
      return (this.at / 30) * 1e6;
    }
    pump = (seconds: number) => {
      const at = Math.floor(seconds * 30 + 0.001);
      if (at < this.at || at > this.at + 8) this.there = performance.now() + state.takes;
      this.at = at;
    };
    nearestFrame = () =>
      this.url !== state.broken && performance.now() >= this.there
        ? { timestamp: this.wants, shows: `${this.url} ${this.at}` }
        : null;
    idle = () => {
      this.at = -Infinity;
    };
    close = () => {
      this.closed = true;
    };
  },
}));

const FPS = 30;
/** A clip of `ref`: on the timeline from `at` for `long`, from `from` of its file. All in seconds. */
const clip = (id: string, at: number, long: number, from = 0, ref = "film"): Clip => ({
  id,
  kind: ref === "photo" ? "image" : "video",
  media_ref: ref,
  source_in: from * FPS,
  source_out: (from + long) * FPS,
  timeline_in: at * FPS,
  timeline_out: (at + long) * FPS,
});
/** A track for each list of clips, the first at the bottom. */
const tracks = (...rows: Clip[][]): Timeline => ({
  ...emptyTimeline(160, 90, FPS),
  tracks: rows.map((clips, z) => ({ id: `v${z}`, kind: "video", z, clips })),
});
const URLS: Record<string, string> = { film: "film.mp4", photo: "photo.png" };
const POSTERS: Record<string, string> = { film: "film.jpg" };

let send: (message: PreviewInbound) => void;
let dispose: () => void;
const show = (timeline: Timeline, time: number, urls = URLS, posters = POSTERS): void =>
  send({ type: "render", timeline, time, urls, posters });
const seek = (time: number): void => send({ type: "seek", time });

/** What is on the stage in the next `ms`, each thing once in a row, from what is there now on. At every draw the playhead
 *  is where `playhead` says, or it rests. */
async function during(ms: number, playhead?: (ms: number) => number): Promise<string[]> {
  const seen = [state.stage];
  for (let passed = 0; passed < ms; passed += 16) {
    if (playhead) seek(playhead(passed));
    await vi.advanceTimersByTimeAsync(16);
    if (state.stage !== seen.at(-1)) seen.push(state.stage);
  }
  return seen;
}
/** The preview at rest, with everything it wants there. */
async function start(timeline: Timeline, time: number, posters = POSTERS): Promise<void> {
  show(timeline, time, URLS, posters);
  await during(50);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  state.textures.clear();
  Object.assign(state, { stage: "", readers: [], takes: 0, broken: "", loaded: [] });
  const scope: PreviewScope = { onmessage: null, postMessage: () => undefined };
  dispose = startPreviewRuntime(scope);
  send = (message) => scope.onmessage?.({ data: message } as MessageEvent<PreviewInbound>);
  send({ type: "init", canvas: {} as OffscreenCanvas });
});
afterEach(() => {
  dispose();
  vi.useRealTimers();
});

describe("the picture before the one that is wanted", () => {
  it("stays for a second at most when the playhead jumps inside its clip", async () => {
    await start(tracks([clip("one", 0, 10)]), 2);
    state.takes = 300;
    seek(6);
    expect(await during(400)).toEqual(["film.mp4 60", "film.mp4 180"]);
    state.takes = Infinity;
    seek(3);
    expect(await during(900)).toEqual(["film.mp4 180"]);
    expect(await during(200)).toEqual(["film.mp4 180", "film.jpg"]);
  });

  // A step back in a long group: the decoder begins again at the keyframe before. The poster would be another scene.
  it("stays beside the one that is wanted for ten seconds at most", async () => {
    await start(tracks([clip("one", 0, 10)]), 2);
    state.takes = 5000;
    seek(59 / FPS);
    expect(await during(5100)).toEqual(["film.mp4 60", "film.mp4 59"]);
    state.takes = Infinity;
    seek(58 / FPS);
    expect(await during(9900)).toEqual(["film.mp4 59"]);
    expect(await during(200)).toEqual(["film.mp4 59", "film.jpg"]);
  });

  it("stays for ten seconds at most while the playhead is dragged", async () => {
    await start(tracks([clip("one", 0, 300)]), 2);
    state.takes = Infinity;
    const drag = (ms: number): number => 2 + ms / 50;
    expect(await during(9900, drag)).toEqual(["film.mp4 60"]);
    expect(await during(300, (ms) => drag(9900 + ms))).toEqual(["film.mp4 60", "film.jpg"]);
  });

  // The clips of one recording: every click on another of them would blink.
  it("stays for a second at most when it jumps to another clip of the same file on its track, then the poster shows", async () => {
    await start(tracks([clip("one", 0, 10), clip("far", 10, 10, 50)]), 2);
    state.takes = 300;
    seek(15);
    expect(await during(400)).toEqual(["film.mp4 60", "film.mp4 1650"]);
    state.takes = Infinity;
    seek(3);
    expect(await during(900)).toEqual(["film.mp4 1650"]);
    expect(await during(200)).toEqual(["film.mp4 1650", "film.jpg"]);
  });

  // On the real app a far click was black for up to 7 s where the app before showed the picture it had.
  it("stays while no poster is loaded, however long the next takes, also after another file was there", async () => {
    const timeline = tracks([
      clip("one", 0, 10),
      clip("far", 10, 10, 50),
      clip("other", 20, 10, 0, "other"),
    ]);
    show(timeline, 2, { ...URLS, other: "other.mp4" }, {});
    await during(50);
    state.takes = Infinity;
    seek(15);
    expect(await during(12_000)).toEqual(["film.mp4 60"]);
    seek(25);
    expect(await during(50)).toEqual(["film.mp4 60", "nothing"]);
    seek(3);
    expect(await during(2000)).toEqual(["nothing", "film.mp4 60"]);
    state.takes = 300;
    seek(7);
    expect(await during(400)).toEqual(["film.mp4 60", "film.mp4 210"]);
  });

  it("goes at once when it jumps to a clip of the same file on another track", async () => {
    await start(tracks([clip("one", 0, 10)], [clip("inset", 10, 10, 50)]), 2);
    state.takes = 300;
    seek(15);
    expect(await during(16)).toEqual(["film.mp4 60", "film.jpg"]);
    expect(await during(400)).toEqual(["film.jpg", "film.mp4 1650"]);
  });

  // The film goes on from it there, and the poster would blink in at every cut inside one file.
  it.each([
    ["a cut", undefined],
    ["a dissolve", { kind: "crossfade", duration: 30 }],
  ])(
    "stays while %s inside one file is played over, until the next is there",
    async (_what, transition_in) => {
      await start(tracks([clip("one", 0, 5), { ...clip("two", 5, 10, 50), transition_in }]), 4.3);
      state.takes = 300;
      const seen = await during(2000, (ms) => 4.3 + ms / 1000);
      expect(seen.join()).not.toMatch(/jpg|nothing/);
      expect(seen.at(-1)).toMatch(/^film.mp4 15\d\d$/);
    },
  );

  it("stays over a cut that is played over for ten seconds at most", async () => {
    await start(tracks([clip("one", 0, 5), clip("two", 5, 20, 50)]), 4.9);
    state.takes = Infinity;
    const play = (ms: number): number => 4.9 + ms / 1000;
    expect((await during(9900, play)).at(-1)).toBe("film.mp4 149");
    expect(await during(300, (ms) => play(9900 + ms))).toEqual(["film.mp4 149", "film.jpg"]);
  });

  it("stays under a playhead at rest when an edit puts another part of the file there, for a second at most", async () => {
    await start(tracks([clip("one", 0, 10)]), 3);
    state.takes = 300;
    show(tracks([clip("new", 0, 10, 50)]), 3);
    expect(await during(400)).toEqual(["film.mp4 90", "film.mp4 1590"]);
    state.takes = Infinity;
    show(tracks([clip("newer", 0, 10, 20)]), 3);
    expect(await during(900)).toEqual(["film.mp4 1590"]);
    expect(await during(200)).toEqual(["film.mp4 1590", "film.jpg"]);
  });

  const one = clip("one", 0, 10);
  const inset = clip("inset", 5, 5, 50);
  const cut = [clip("a", 0, 5), clip("b", 5, 5, 20)];
  const cutInset = [clip("c", 0, 5, 50), clip("d", 5, 5, 70)];
  it.each([
    ["one comes on above it", 0, tracks([one], [inset])],
    ["one comes on above it", 300, tracks([one], [inset])],
    ["both are cut at once", 0, tracks(cut, cutInset)],
    ["both are cut at once", 300, tracks(cut, cutInset)],
  ])(
    "is never shown by a layer of its file that is at another moment: %s (it takes %i ms)",
    async (_what, takes, timeline) => {
      await start(timeline, 4.9);
      state.takes = takes;
      const seen = await during(4000, (ms) => 4.9 + ms / 1000);
      expect(seen.at(-1)).toContain(" + ");
      for (const [below, above = "film.jpg"] of seen.map((stage) => stage.split(" + "))) {
        expect(below).toMatch(/^film.jpg$|^film.mp4 \d{3}$/);
        expect(above).toMatch(/^film.jpg$|^film.mp4 \d{4}$/);
      }
    },
  );

  it("is shown by every layer that is at its moment", async () => {
    await start(tracks([clip("one", 0, 10)], [clip("copy", 0, 10)]), 2);
    state.takes = 300;
    seek(6);
    const both = ["film.mp4 60 + film.mp4 60", "film.mp4 180 + film.mp4 180"];
    expect(await during(400)).toEqual(both);
  });

  it("stays for good when it is the one that is wanted and the decoder stops", async () => {
    await start(tracks([clip("one", 0, 10)]), 2);
    state.readers[0].there = Infinity;
    expect(await during(5000)).toEqual(["film.mp4 60"]);
  });
});

describe("a clip whose file is not the one it was", () => {
  const timeline = tracks([clip("one", 0, 10)]);

  it("shows nothing of the old one from the next draw on", async () => {
    await start(timeline, 2);
    state.takes = 300;
    show(timeline, 2, { film: "other.mp4" }, { film: "other.jpg" });
    expect(await during(16)).toEqual(["film.mp4 60", "other.jpg"]);
    expect(await during(400)).toEqual(["other.jpg", "other.mp4 60"]);
    expect(state.readers.map((reader) => reader.closed)).toEqual([true, false]);
  });

  it.each([
    ["video", "film", "film.mp4 60"],
    ["photo", "photo", "photo.png"],
  ])("shows nothing at all when the new %s cannot be read", async (_what, ref, old) => {
    const one = tracks([clip("one", 0, 10, 0, ref)]);
    await start(one, 2, {});
    state.broken = "broken";
    show(one, 2, { [ref]: "broken" }, {});
    expect(await during(5000)).toEqual([old, "nothing"]);
  });

  it("shows its poster when it may not be played as it is any more", async () => {
    await start(timeline, 2);
    show(timeline, 2, {});
    expect(await during(16)).toEqual(["film.mp4 60", "film.jpg"]);
    expect(state.readers[0].closed).toBe(true);
  });

  it("keeps the poster while the copy that can be played takes over", async () => {
    state.takes = 300;
    show(timeline, 2, {});
    await during(50);
    show(timeline, 2, { film: "copy.mp4" });
    expect(await during(400)).toEqual(["film.jpg", "copy.mp4 60"]);
    expect(state.loaded).toEqual(["film.jpg"]);
  });
});

describe("what nobody sees any more is let go", () => {
  // A 4K picture takes 33 MB of graphics memory: with one kept for every file ever visited, sixty files took 2 GB.
  it("the picture of each clip the playhead has left", async () => {
    const files = Array.from({ length: 12 }, (_, i) => `file${i}`);
    const named = (type: string) => Object.fromEntries(files.map((f) => [f, `${f}.${type}`]));
    show(tracks(files.map((f, i) => clip(f, i, 1, 0, f))), 0, named("mp4"), named("jpg"));
    for (const i of files.keys()) {
      seek(i + 0.5);
      await during(32);
      const pictures = [...state.textures.values()].filter((shows) => shows.includes(".mp4"));
      expect(pictures).toEqual([`file${i}.mp4 15`]);
    }
    state.takes = 300;
    seek(0.5);
    expect(await during(400)).toEqual(["file11.mp4 15", "file0.jpg", "file0.mp4 15"]);
  });

  it("everything of a file no clip uses, and an undo brings it back", async () => {
    const timeline = tracks([clip("one", 0, 10)]);
    await start(timeline, 2);
    show(tracks([]), 2);
    expect(await during(16)).toEqual(["film.mp4 60", ""]);
    expect(state.readers[0].closed).toBe(true);
    expect([...state.textures.keys()]).toEqual([]);
    state.takes = 300;
    show(timeline, 2);
    expect(await during(400)).toEqual(["", "film.jpg", "film.mp4 60"]);
  });
});
