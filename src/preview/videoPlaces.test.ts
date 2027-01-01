// What the canvas shows and what the preview holds, tried with projects and playheads nobody thought of. Three things must hold
// whatever the project, the machine and the budget: the preview never holds more than its budget; no layer shows another one's
// picture, or its own from before a cut for longer than a second; and once the playhead stands still every layer comes to its own
// picture, and nothing is started or read any more.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DECODER_BYTES,
  Stage,
  TEXTURE_BYTES,
  budgetFor,
  closeStage,
  expected,
  pictureAt,
  project,
  watchLayers,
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

const MOST_LAYERS = 8;
const VIDEOS = ["a.mp4", "b.mp4", "c.mp4"];
const PHOTOS = {
  "small.jpg": { w: 1600, h: 1200 },
  "wide.jpg": { w: 4000, h: 3000 },
  "tall.jpg": { w: 3000, h: 4000 },
};
const POSTER = { w: 1280, h: 720 };
/** What those photos and posters take on the canvas, with the largest of them on its way there beside the rest: read in full,
 *  made half as large, and uploaded. */
const PHOTO_BYTES = 4 * (3 * 2000 * 1500 + 3 * POSTER.w * POSTER.h + 4000 * 3000 + 2 * 2000 * 1500);

const seconds = (from: number, to: number) =>
  fc.integer({ min: from * 20, max: to * 20 }).map((n) => n / 20);
const scale = fc.constantFrom(0.2, 0.5, 1);
const cut: fc.Arbitrary<Tile> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ file: fc.constantFrom(...VIDEOS), from: seconds(0, 2), scale }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      file: fc.constantFrom(...Object.keys(PHOTOS)),
      kind: fc.constant("image" as const),
      scale,
    }),
  },
);
/** Some tracks have one clip from start to end, some two with a cut between them. */
const tiles = fc
  .array(fc.record({ first: cut, second: fc.option(cut), at: seconds(0.5, 2.5) }), {
    minLength: 1,
    maxLength: MOST_LAYERS,
  })
  .map((tracks) =>
    tracks.flatMap(({ first, second, at }, track): Tile[] =>
      second
        ? [
            { ...first, track, at: [0, at] },
            { ...second, track, at: [at, 3] },
          ]
        : [{ ...first, track }],
    ),
  );
type Step =
  { seek: number; turns: number } | { play: number } | { edit: Tile[] } | { rest: number };
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ seek: seconds(0, 2.9), turns: fc.integer({ min: 1, max: 12 }) }),
  fc.record({ play: seconds(0, 2.5) }),
  fc.record({ edit: tiles }),
  fc.record({ rest: fc.integer({ min: 1, max: 90 }) }),
);

/** What the layers on the canvas show, and what they should. */
const shown = (stage: Stage, project: Tile[], time: number) => {
  const should = expected(project, time);
  return { is: new Map([...should.keys()].map((z) => [z, stage.shown(z)[0]])), should };
};
/** Everything that was started or read so far. */
const work = (stage: Stage) => [stage.starts, stage.loads.length];
const isBehind = (stage: Stage): boolean =>
  stage.messages.filter((message) => message.type === "stalled").at(-1)?.stalled ?? false;

describe("whatever the project, the machine and the budget", () => {
  it("the budget holds, no layer shows another's picture, and each comes to its own and to rest", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          first: tiles,
          steps: fc.array(step, { maxLength: 10 }),
          withPoster: fc.subarray(VIDEOS),
          decoders: fc.integer({ min: 1, max: MOST_LAYERS }),
          picturesPerTurn: fc.constantFrom(2, Infinity),
          readMs: fc.constantFrom(0, 20),
          photoMs: fc.constantFrom(0, 100),
        }),
        async ({ first, steps, withPoster, decoders, picturesPerTurn, readMs, photoMs }) => {
          const budget = budgetFor(
            decoders * DECODER_BYTES + MOST_LAYERS * TEXTURE_BYTES + PHOTO_BYTES,
          );
          closeStage(); // the one before, when it failed half way
          const stage = new Stage(startPreviewRuntime, budget);
          stage.picturesPerTurn = picturesPerTurn;
          stage.readMs = readMs;
          stage.photoMs = photoMs;
          for (const [name, size] of Object.entries(PHOTOS)) stage.photoSizes.set(name, size);
          for (const file of withPoster) {
            stage.posters[file] = `${file}.jpg`;
            stage.photoSizes.set(`${file}.jpg`, POSTER);
          }
          let layers: Tile[] = first;
          let time = 0;
          watchLayers(stage, () => layers);
          stage.show(project(layers));
          for (const one of steps) {
            if ("edit" in one) {
              layers = one.edit;
              stage.show(project(layers), time);
              await stage.turns(2);
            } else if ("play" in one) {
              await stage.play(one.play, (time = one.play + 0.3));
            } else if ("rest" in one) {
              await stage.turns(one.rest);
            } else {
              stage.seek((time = one.seek));
              await stage.turns(one.turns);
            }
          }
          for (let waited = 0; waited < 1500; waited += 25) {
            await stage.turns(25);
            const { is, should } = shown(stage, layers, time);
            if ([...should].every(([z, picture]) => is.get(z) === picture)) break;
          }
          const { is, should } = shown(stage, layers, time);
          expect(is).toEqual(should);
          await stage.turns(60);
          const before = work(stage);
          await stage.turns(150);
          expect(work(stage)).toEqual(before);
          expect(isBehind(stage)).toBe(false);
          expect(stage.peak).toBeLessThanOrEqual(budget);
          closeStage();
          expect(stage.bytes()).toBeLessThanOrEqual(budget);
        },
      ),
      { numRuns: 40, seed: 500, interruptAfterTimeLimit: 240_000, markInterruptAsFailure: true },
    );
  }, 300_000);
});

describe("a picture that never comes", () => {
  it("holds up no other layer, does not count as behind for ever, and is not asked for on every turn", async () => {
    const stage = new Stage(startPreviewRuntime, budgetFor(DECODER_BYTES + 4 * TEXTURE_BYTES));
    const broken = pictureAt(1);
    stage.lost = (timestamp) => timestamp === broken;
    const layers: Tile[] = [
      { file: "a.mp4", from: 0.3, scale: 0.4 },
      { file: "b.mp4", from: 0.6, scale: 0.4 },
      { file: "broken.mp4", from: 1, scale: 1 },
    ];
    stage.show(project(layers));
    await stage.turns(600);
    expect(stage.shown(0)).toEqual([pictureAt(0.3)]);
    expect(stage.shown(1)).toEqual([pictureAt(0.6)]);
    expect(isBehind(stage)).toBe(false);
    const { starts } = stage;
    await stage.turns(300);
    expect(stage.starts - starts).toBeLessThanOrEqual(6);
  });

  it("not on every turn with one layer either", async () => {
    const stage = new Stage(startPreviewRuntime);
    const broken = pictureAt(1);
    stage.lost = (timestamp) => timestamp === broken;
    stage.show(project([{ file: "broken.mp4", from: 1 }]));
    await stage.turns(300);
    expect(stage.starts).toBeLessThanOrEqual(7);
    await stage.play(1 / 30, 1);
    expect(stage.shown(0)).toEqual([pictureAt(2)]);
  });
});
