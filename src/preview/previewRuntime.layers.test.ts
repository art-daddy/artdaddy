// One budget for everything the preview holds, however many layers, clips or seeks there are (art-daddy/backlog#500).
//
// The preview kept one decoder for each FILE and asked it for every layer's picture in turn. Two layers of one file at two
// times therefore restarted it for each other on every turn of the draw loop, paused or not: 16 layers cut from 3 recordings
// made about 700 decoders a second, each with its own stock of pictures, and the web view went to 53 GB. The layers of one
// file all showed the same picture, too. Each test here draws a whole timeline through the real runtime and file reader and
// asks what a person and the task manager would: what does each layer show, and how much is held.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PICTURE_BYTES,
  Stage,
  TEXTURE_BYTES,
  closeStage,
  expected,
  pictureAt,
  project,
  type Tile,
} from "../test/previewStage";
import { startPreviewRuntime } from "./previewRuntime";

vi.mock("./renderer", async () => ({
  PreviewRenderer: (await import("../test/previewStage")).StageRenderer,
}));
vi.mock("./loader", async () => ({
  loadImage: (await import("../test/previewStage")).loadStagePicture,
}));

afterEach(closeStage);

const open = (budget?: number): Stage => new Stage(startPreviewRuntime, budget);

/** A running decoder with the pictures lent from it, and its layer's texture: what one playing layer costs here at most. */
const LAYER_BYTES = 17 * PICTURE_BYTES + TEXTURE_BYTES;

/** `count` layers, one on each track, each from its own place of a file. */
const layers = (count: number, file: (n: number) => string, apart = 0.1): Tile[] =>
  Array.from({ length: count }, (_, n) => ({ file: file(n), from: n * apart, scale: 0.25 }));

function expectEveryLayer(stage: Stage, tiles: Tile[], time: number, fps = 30): void {
  const shown = new Map(
    [...expected(tiles, time, { fps })].map(([z]) => [z, stage.shown(z)[0]] as const),
  );
  expect(shown).toEqual(expected(tiles, time, { fps }));
}

describe("layers of one file at different times", () => {
  it("16 layers of 3 recordings, standing still: one decoder each, and each shows its own picture", async () => {
    const stage = open();
    const tiles = layers(16, (n) => `recording-${n % 3}.mp4`);
    stage.show(project(tiles));
    await stage.turns(120);
    expect(stage.made).toBeLessThanOrEqual(16);
    expectEveryLayer(stage, tiles, 0);
  });

  it("the same 16 keep their decoders while they play, and every one moves", async () => {
    const stage = open();
    const tiles = layers(16, (n) => `recording-${n % 3}.mp4`);
    stage.show(project(tiles));
    await stage.turns(20);
    const made = stage.made;
    await stage.play(0, 1);
    expect(stage.made).toBe(made);
    expectEveryLayer(stage, tiles, 1);
  });

  it("a picture in picture of one recording over itself, five seconds of it: two decoders, two pictures", async () => {
    const stage = open();
    const tiles: Tile[] = [
      { file: "talk.mp4", from: 0 },
      { file: "talk.mp4", from: 1.2, scale: 0.3 },
    ];
    stage.show(project(tiles));
    for (let time = 0; time < 5; time += 1) await stage.play(0, 1);
    expectEveryLayer(stage, tiles, 1);
    expect(stage.shown(0)).not.toEqual(stage.shown(1));
    // Two to begin with, and two for each of the four times the playhead went back to the start.
    expect(stage.made).toBeLessThanOrEqual(10);
  });

  it("a cross-fade between two cuts of one recording shows both, without a restart in it", async () => {
    const stage = open();
    const tiles: Tile[] = [
      { file: "talk.mp4", at: [0, 1], track: 0 },
      {
        file: "talk.mp4",
        at: [1, 2],
        from: 1.6,
        track: 0,
        more: { transition_in: { kind: "crossfade", duration: 20 } },
      },
    ];
    stage.show(project(tiles, { seconds: 2 }));
    await stage.play(0, 0.9); // frame 27: three frames before the cut, in the middle of the fade
    expect(stage.shown(0)).toEqual([pictureAt(27 / 30), pictureAt(1.6)]);
    await stage.play(28 / 30, 1.1); // three frames after it: the first cut holds its last picture
    expect(stage.shown(0)).toEqual([pictureAt(29 / 30), pictureAt(1.6 + 3 / 30)]);
    await stage.play(34 / 30, 1.4);
    expect(stage.made).toBe(2);
  });

  it("two copies nudged by less than one picture of their file do not take the decoder from each other", async () => {
    const stage = open();
    // 60 frames a second over a recording of 30: half of the time both show the same picture, half of it they do not.
    const tiles: Tile[] = [
      { file: "talk.mp4", from: 0.5 },
      { file: "talk.mp4", from: 0.5 + 1 / 60, scale: 0.5 },
    ];
    const fps = 60;
    stage.show(project(tiles, { fps }));
    await stage.turns(10);
    await stage.play(0, 2, fps);
    expect(stage.made).toBeLessThanOrEqual(2);
    expectEveryLayer(stage, tiles, 2, fps);
  });

  it("a jump of the playhead restarts each layer once, not once for every layer beside it", async () => {
    const stage = open();
    const tiles = layers(9, () => "talk.mp4");
    stage.show(project(tiles));
    await stage.turns(20);
    for (const time of [1.8, 0.4, 1.5, 0.1, 1.9]) {
      const made = stage.made;
      stage.seek(time);
      await stage.turns(60);
      expect(stage.made - made).toBeLessThanOrEqual(9);
      expectEveryLayer(stage, tiles, time);
    }
  });
});

describe("one budget for all layers together", () => {
  /** What five playing layers cost, on a stage of sixteen. */
  const FIVE_OF_SIXTEEN = 5 * 17 * PICTURE_BYTES + 16 * TEXTURE_BYTES;

  it.each([
    ["one recording", () => "talk.mp4"],
    ["16 recordings", (n: number) => `talk-${n}.mp4`],
  ] as const)(
    "16 layers of %s stay under a budget for five, and still each shows its own picture",
    async (_, file) => {
      const stage = open(FIVE_OF_SIXTEEN);
      const tiles = layers(16, file);
      stage.show(project(tiles));
      await stage.turns(400);
      expectEveryLayer(stage, tiles, 0);
      expect(stage.peak).toBeLessThanOrEqual(FIVE_OF_SIXTEEN);
    },
  );

  it("does not leave it for any seek, and every layer is right when the last one is over", async () => {
    const stage = open(FIVE_OF_SIXTEEN);
    const tiles = layers(16, (n) => `talk-${n % 4}.mp4`);
    stage.show(project(tiles));
    for (let n = 0; n < 40; n += 1) {
      stage.seek(((n * 7) % 20) / 10);
      await stage.turns(3);
    }
    stage.seek(0.7);
    await stage.turns(400);
    expectEveryLayer(stage, tiles, 0.7);
    expect(stage.peak).toBeLessThanOrEqual(FIVE_OF_SIXTEEN);
  });

  it("dragging the playhead over one layer holds no more than the budget either", async () => {
    const budget = 3 * LAYER_BYTES;
    const stage = open(budget);
    const tiles: Tile[] = [{ file: "talk.mp4" }];
    stage.show(project(tiles));
    await stage.turns(20);
    for (let n = 60; n > 0; n -= 1) {
      stage.seek(n / 30);
      await stage.turns(1);
    }
    await stage.turns(40);
    expectEveryLayer(stage, tiles, 1 / 30);
    expect(stage.peak).toBeLessThanOrEqual(budget);
  });

  it("the largest layer plays when there is not room for all of them", async () => {
    const stage = open(LAYER_BYTES + 5 * TEXTURE_BYTES);
    const tiles: Tile[] = [
      { file: "a.mp4", scale: 0.2 },
      { file: "b.mp4", scale: 0.2 },
      { file: "c.mp4", scale: 0.9 },
      { file: "d.mp4", scale: 0.2 },
    ];
    stage.show(project(tiles));
    await stage.turns(200);
    await stage.play(0, 1);
    expect(stage.shown(2)).toEqual([pictureAt(1)]);
    // The others keep a picture of their own: none is black, and the preview does not count as behind for them.
    for (const z of [0, 1, 3]) expect(stage.shown(z)[0]).toBeTypeOf("number");
    const stalls = stage.messages.filter((message) => message.type === "stalled");
    expect(stalls.at(-1)).toEqual({ type: "stalled", stalled: false });
  });

  it.each([
    ["inside its recording", "small.mp4"],
    ["to another recording", "other.mp4"],
  ])(
    "a cut %s shows within a second on a layer there is no room for, while the largest one plays on",
    async (_, next) => {
      const budget = (2 * 17 * PICTURE_BYTES + 3 * TEXTURE_BYTES) * 1.07; // two decoders, and what they leave free
      const stage = open(budget);
      const tiles: Tile[] = [
        { file: "large.mp4", scale: 0.9 },
        { file: "medium.mp4", scale: 0.6 },
        { file: "small.mp4", at: [0, 1], from: 1.8, track: 2, scale: 0.2 },
        { file: next, at: [1, 3], from: 0.2, track: 2, scale: 0.2 },
      ];
      stage.show(project(tiles));
      await stage.turns(200);
      expectEveryLayer(stage, tiles, 0);
      const told = stage.messages.length;
      for (let frame = 1; frame <= 87; frame += 1) {
        await stage.play(frame / 30, frame / 30);
        expect(stage.shown(0)).toEqual([pictureAt(frame / 30)]);
        if (frame < 60) continue;
        const [picture] = stage.shown(2);
        expect(picture).toBeGreaterThanOrEqual(pictureAt(0.2));
        expect(picture).toBeLessThanOrEqual(pictureAt(0.2 + frame / 30 - 1));
      }
      // The medium one gave its room for that, and has it back.
      expect(stage.shown(1)).toEqual([pictureAt(87 / 30)]);
      // The playhead and the sound are not held up for any of that.
      const stalls = stage.messages.slice(told).filter((message) => message.type === "stalled");
      expect(stalls).toEqual([]);
      expect(stage.peak).toBeLessThanOrEqual(budget);
    },
  );

  it("a slideshow of 60 big photos holds the ones it needs, and each is there when it comes up", async () => {
    const budget = 1024 ** 3;
    const stage = open(budget);
    const photos: Tile[] = Array.from({ length: 60 }, (_, n) => ({
      file: `photo-${n}.jpg`,
      kind: "image",
      at: [n * 3, n * 3 + 3],
      track: 0,
    }));
    stage.photoMs = 200;
    stage.show(project(photos));
    await stage.turns(900);
    // The page draws its box around every one of them from the size it was told.
    const sized = stage.messages.filter((message) => message.type === "dims");
    expect(new Set(sized.map((message) => message.source)).size).toBe(60);
    for (let n = 0; n < 60; n += 1) {
      for (const into of [0, 1, 2, 2.9]) {
        stage.seek(n * 3 + into);
        await stage.turns(into === 0 ? 1 : 40);
        expect(stage.shown(0)).toEqual([`photo-${n}.jpg`]);
      }
    }
    expect(stage.peak).toBeLessThanOrEqual(budget);
  });

  it("photos that come up faster than there is room for are not read over and over", async () => {
    const budget = 1024 ** 3;
    const stage = open(budget);
    // 48 megapixels, five a second: those of the next two seconds are more than there is room for.
    const photos: Tile[] = Array.from({ length: 40 }, (_, n) => ({
      file: `photo-${n}.jpg`,
      kind: "image",
      at: [n / 5, (n + 1) / 5],
      track: 0,
    }));
    stage.photoSize = { w: 8000, h: 6000 };
    stage.photoMs = 100;
    stage.show(project(photos));
    await stage.turns(600);
    for (const time of [0, 3, 1, 5]) {
      stage.seek(time);
      await stage.turns(100);
      expect(stage.shown(0)).toEqual([`photo-${time * 5}.jpg`]);
      const { length } = stage.loads;
      await stage.turns(200);
      expect(stage.loads.length).toBe(length);
    }
    expect(stage.textures()).toBeLessThanOrEqual(budget);
  });

  it("the words of a long karaoke track do not add up", async () => {
    const budget = 1024 ** 3;
    const stage = open(budget);
    const words: Tile[] = Array.from({ length: 1200 }, (_, n) => ({
      file: `caption number ${n}`,
      kind: "text",
      at: [n / 10, (n + 1) / 10],
      track: 0,
    }));
    stage.show(project(words));
    for (let n = 0; n < 1200; n += 1) {
      stage.seek(n / 10);
      await stage.turns(2);
      expect(String(stage.shown(0)[0])).toContain(`caption number ${n}|`);
    }
    expect(stage.bytes()).toBeLessThanOrEqual(budget / 8);
  });
});

describe("what one budget must not change", () => {
  it("one copy over itself at the same time shares one decoder", async () => {
    const stage = open();
    const tiles: Tile[] = [
      { file: "talk.mp4", from: 0.4 },
      { file: "talk.mp4", from: 0.4, scale: 0.5 },
    ];
    stage.show(project(tiles));
    await stage.turns(10);
    await stage.play(0, 2);
    expectEveryLayer(stage, tiles, 2);
    expect(stage.made).toBe(1);
  });

  it("four layers of four files play with one decoder each, and never wait", async () => {
    const stage = open();
    const tiles = layers(4, (n) => `talk-${n}.mp4`);
    stage.show(project(tiles));
    await stage.turns(10);
    const told = stage.messages.length;
    await stage.play(0, 2);
    expectEveryLayer(stage, tiles, 2);
    expect(stage.made).toBe(4);
    expect(stage.messages.slice(told).filter((message) => message.type === "stalled")).toEqual([]);
  });

  it("a cut inside one file keeps the last picture until the next one is there", async () => {
    const stage = open();
    const tiles: Tile[] = [
      { file: "talk.mp4", at: [0, 1], track: 0 },
      { file: "talk.mp4", at: [1, 2], from: 2, track: 0 },
    ];
    stage.show(project(tiles, { seconds: 2 }));
    await stage.play(0, 29 / 30);
    stage.readMs = 40; // a slow disk: the new cut's pictures take a few turns
    stage.seek(1);
    await stage.turns(1);
    expect(stage.shown(0)).toEqual([pictureAt(29 / 30)]);
    await stage.turns(10);
    expect(stage.shown(0)).toEqual([pictureAt(2)]);
    expect(stage.made).toBeLessThanOrEqual(2);
  });

  it("leaves nothing running, decoded or on the GPU when the project is left", async () => {
    const stage = open();
    stage.show(project(layers(16, (n) => `recording-${n % 3}.mp4`)));
    await stage.turns(30);
    await stage.play(0, 0.5);
    stage.leave();
    await stage.turns(30);
    expect(stage.running.size).toBe(0);
    expect(stage.frames.size).toBe(0);
    expect(stage.bytes()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
