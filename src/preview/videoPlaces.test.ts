// Which decoder shows which place of a file, tried with projects and playheads nobody thought of. Two things must hold whatever
// the project, the machine and the budget: the preview never holds more than its budget, and once the playhead stands still
// every layer comes to its own picture and nothing is started any more.
import fc from "fast-check";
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

const DECODER_BYTES = 17 * PICTURE_BYTES;
const MOST_LAYERS = 9;

const seconds = (from: number, to: number) =>
  fc.integer({ min: from * 20, max: to * 20 }).map((n) => n / 20);
const tiles = fc.array(
  fc.record({
    file: fc.constantFrom("a.mp4", "b.mp4", "c.mp4"),
    from: seconds(0, 2),
    scale: fc.constantFrom(0.2, 0.5, 1),
  }),
  { minLength: 1, maxLength: MOST_LAYERS },
);
type Step = { seek: number; turns: number } | { play: number } | { edit: Tile[] };
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ seek: seconds(0, 2), turns: fc.integer({ min: 1, max: 12 }) }),
  fc.record({ play: seconds(0, 1.5) }),
  fc.record({ edit: tiles }),
);

/** What the layers on the canvas show, and what they should. */
const shown = (stage: Stage, project: Tile[], time: number) => {
  const should = expected(project, time);
  return { is: new Map([...should.keys()].map((z) => [z, stage.shown(z)[0]])), should };
};

describe("whatever the project, the machine and the budget", () => {
  it("the budget holds, and every layer comes to its own picture and to rest", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          first: tiles,
          steps: fc.array(step, { maxLength: 10 }),
          decoders: fc.integer({ min: 1, max: MOST_LAYERS }),
          picturesPerTurn: fc.constantFrom(2, Infinity),
          readMs: fc.constantFrom(0, 20),
        }),
        async ({ first, steps, decoders, picturesPerTurn, readMs }) => {
          // A little over what it says: the part decoders leave to the rest.
          const budget = (decoders * DECODER_BYTES + MOST_LAYERS * TEXTURE_BYTES) * (16 / 15);
          closeStage(); // the one before, when it failed half way
          const stage = new Stage(startPreviewRuntime, budget);
          stage.picturesPerTurn = picturesPerTurn;
          stage.readMs = readMs;
          let layers: Tile[] = first;
          let time = 0;
          stage.show(project(layers));
          for (const one of steps) {
            if ("edit" in one) {
              layers = one.edit;
              stage.show(project(layers), time);
              await stage.turns(2);
            } else if ("play" in one) {
              await stage.play(one.play, (time = one.play + 0.3));
            } else {
              stage.seek((time = one.seek));
              await stage.turns(one.turns);
            }
            for (const { source, shows } of stage.renderer?.drawn ?? [])
              if (shows !== undefined) expect(source).toMatch(/^[abc]\.mp4/);
          }
          for (let waited = 0; waited < 1500; waited += 25) {
            await stage.turns(25);
            const { is, should } = shown(stage, layers, time);
            if ([...should].every(([z, picture]) => is.get(z) === picture)) break;
          }
          const { is, should } = shown(stage, layers, time);
          expect(is).toEqual(should);
          await stage.turns(60);
          const made = stage.made;
          await stage.turns(150);
          expect(stage.made).toBe(made);
          const stalls = stage.messages.filter((message) => message.type === "stalled");
          expect(stalls.at(-1)?.stalled ?? false).toBe(false);
          expect(stage.peak).toBeLessThanOrEqual(budget);
          closeStage();
          expect(stage.bytes()).toBeLessThanOrEqual(budget);
        },
      ),
      { numRuns: 40 },
    );
  }, 120_000);
});

describe("a picture that never comes", () => {
  it("holds up no other layer, does not count as behind for ever, and is not asked for on every turn", async () => {
    const stage = new Stage(startPreviewRuntime, DECODER_BYTES * 1.5 + 4 * TEXTURE_BYTES);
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
    const stalls = stage.messages.filter((message) => message.type === "stalled");
    expect(stalls.at(-1)).toEqual({ type: "stalled", stalled: false });
    const made = stage.made;
    await stage.turns(300);
    expect(stage.made - made).toBeLessThanOrEqual(6);
  });

  it("not on every turn with one layer either", async () => {
    const stage = new Stage(startPreviewRuntime);
    const broken = pictureAt(1);
    stage.lost = (timestamp) => timestamp === broken;
    stage.show(project([{ file: "broken.mp4", from: 1 }]));
    await stage.turns(300);
    expect(stage.made).toBeLessThanOrEqual(7);
    await stage.play(1 / 30, 1);
    expect(stage.shown(0)).toEqual([pictureAt(2)]);
  });
});
