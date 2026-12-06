// The drawings the SVG drawer times, and how it draws them (media/svgDraw.ts drawPrepared, planning with
// media/svgPicture.ts planDrawing), in a browser made up here that keeps what it draws, as Chromium's software drawing
// keeps what a filter fed by noise made (art-daddy/artdaddy#131): an image drawn again exactly as it was drawn before, from
// the same part of it onto the same size, comes back in a tenth of a millisecond, whatever it cost the first time. The
// planner's first look must draw exactly what it drew before the drawer learnt to draw a repeat anew (e583c3ad): the same
// drawings, from the same part of the picture, at the same sizes, as many, and to the same decision. Its second look,
// which draws its trials again and again, and the yardstick must time every drawing as one the browser draws.
import { describe, expect, it, vi } from "vitest";

import { drawPrepared } from "./svgDraw";
import { SVG_YARDSTICK, SVG_YARDSTICK_MS, type DrawingEngine } from "./svgPicture";

const ENGINES: DrawingEngine[] = ["chromium", "webkit"];
/** What each engine's web view calls itself: the drawer tells them apart by the name. */
const CALLED: Record<DrawingEngine, string> = {
  chromium:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 " +
    "Safari/537.36 Edg/131.0.0.0",
  webkit:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
};

/** A picture of `width` x `height` pixels, which the PC the times were set on draws at a share of its full size (each
 *  edge) in `cost(share)` ms. */
interface Fixture {
  width: number;
  height: number;
  cost: (share: number) => number;
}

/** One drawing the drawer asked of the made-up browser: of the picture or of the yardstick; from which part of the image
 *  ("whole", or x,y,width,height); onto a canvas of which size; whether it was handed back kept; and what the drawer did
 *  with it: read a pixel of it back to time it, or made the PNG of it. */
interface Drawing {
  of: "picture" | "yardstick";
  from: string;
  size: string;
  kept: boolean;
  use?: "timed" | "png";
}

/** Draw `picture` with the drawer in a browser made up for it, in `engine`'s web view, on a clock of its own: each drawing
 *  takes as long as the PC takes for it (the yardstick that PC's own time for it), or, when the same image was drawn
 *  exactly so before, a tenth of a millisecond. Every drawing, in order. */
async function drawnIn(engine: DrawingEngine, picture: Fixture): Promise<Drawing[]> {
  let clock = 0;
  const drawings: Drawing[] = [];
  const blobs = new Map<string, Blob>();
  const before = new Set<string>();
  let images = 0;
  class MadeUpImage {
    readonly id = ++images;
    src = "";
    naturalWidth = 0;
    naturalHeight = 0;
    yardstick = false;
    async decode(): Promise<void> {
      const text = await blobs.get(this.src)?.text();
      if (text === undefined) throw new Error(`nothing at ${this.src}`);
      const edge = (name: string) =>
        Number(new RegExp(`^<svg[^>]*\\s${name}="(\\d+)"`).exec(text)?.[1]);
      this.yardstick = text === SVG_YARDSTICK;
      this.naturalWidth = edge("width");
      this.naturalHeight = edge("height");
    }
  }
  const canvas = () => {
    let drawn: Drawing | undefined;
    const made = {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: (img: MadeUpImage, ...at: number[]) => {
          const way = `${img.id}:${at.join(",")}`;
          const kept = before.has(way);
          before.add(way);
          // The width it is drawn at, last but one whether the part of the image is given or not.
          const share = at[at.length - 2] / picture.width;
          clock += kept ? 0.1 : img.yardstick ? SVG_YARDSTICK_MS[engine] : picture.cost(share);
          drawn = {
            of: img.yardstick ? "yardstick" : "picture",
            from: at.length === 4 ? "whole" : at.slice(0, 4).join(","),
            size: `${made.width}x${made.height}`,
            kept,
          };
          drawings.push(drawn);
        },
        getImageData: () => {
          if (drawn) drawn.use = "timed";
          return { data: new Uint8ClampedArray(4) };
        },
      }),
      toBlob: (done: (png: Blob | null) => void) => {
        if (drawn) drawn.use = "png";
        done(new Blob([new Uint8Array([137, 80, 78, 71])]));
      },
    };
    return made;
  };
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(CALLED[engine]);
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    const url = `blob:made-up/${blobs.size + 1}`;
    blobs.set(url, blob as Blob);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.stubGlobal("Image", MadeUpImage);
  const create = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tag: string) =>
    tag === "canvas" ? canvas() : create(tag)) as unknown as typeof document.createElement);
  const { width, height } = picture;
  const markup =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}"/></svg>`;
  await drawPrepared({ markup, width, height });
  return drawings;
}

/** The first look, as the drawer drew it: each of its drawings (the canvas it was drawn onto, and the part of the picture it
 *  was drawn from), and what came of it: a second look (the next drawing is the yardstick's), or the picture drawn. */
function firstLook(drawings: Drawing[]): { drawings: string[]; then: string } {
  const read = drawings.findIndex((d) => d.of === "yardstick");
  const first = read < 0 ? drawings : drawings.slice(0, read);
  const png = first.find((d) => d.use === "png");
  return {
    drawings: first.filter((d) => d.use === "timed").map((d) => `${d.size} ${d.from}`),
    then: read >= 0 ? "a second look" : png ? `drawn at ${png.size}` : "nothing drawn",
  };
}

describe("the drawings the drawer times, in a browser that hands back what it kept", () => {
  const FIXTURES: Record<string, Fixture> = {
    // The review of round 4 (art-daddy/artdaddy#131): 400 ms whatever the size, and 1,000 ms more growing with the area at
    // full size. Before, the first look drew its first trial twice, the second time kept, and one more, and its trials
    // said the picture would not draw in time; drawn anew the second time, it drew seven and drew the picture whole.
    "the review's: 400 ms, and 1,000 ms more growing with the area": {
      width: 4096,
      height: 4096,
      cost: (s) => 400 + 1000 * s * s,
    },
    // A card with ten drop shadows, as Chromium draws it on the PC: drawn whole by the first look.
    "a card with ten shadows: 3 ms, and 250 ms more growing with the area": {
      width: 1024,
      height: 683,
      cost: (s) => 3 + 250 * s * s,
    },
    // A morphology that grows with the cube of its size: drawn smaller by the first look.
    "a morphology: 10 ms, and 30 s more growing with the cube of its size": {
      width: 4096,
      height: 4096,
      cost: (s) => 10 + 30_000 * s ** 3,
    },
    // One the PC cannot draw in time even at its smallest size (6.26 s at a quarter of it): a second look, then refused.
    "a heavier morphology: 10 ms, and 400 s more growing with the cube of its size": {
      width: 4096,
      height: 4096,
      cost: (s) => 10 + 400_000 * s ** 3,
    },
  };
  /** Each first look as the drawer drew it on e583c3ad, before it drew a repeat anew, the same in either engine. */
  const BEFORE: Record<string, { drawings: string[]; then: string }> = {
    "the review's: 400 ms, and 1,000 ms more growing with the area": {
      drawings: ["64x64 whole", "64x64 whole", "128x128 whole"],
      then: "a second look",
    },
    "a card with ten shadows: 3 ms, and 250 ms more growing with the area": {
      drawings: [
        "16x11 whole",
        "16x11 whole",
        "32x21 whole",
        "64x43 whole",
        "128x85 whole",
        "256x171 whole",
        "512x342 whole",
      ],
      then: "drawn at 1024x683",
    },
    "a morphology: 10 ms, and 30 s more growing with the cube of its size": {
      drawings: [
        "64x64 whole",
        "64x64 whole",
        "128x128 whole",
        "256x256 whole",
        "512x512 whole",
        "1024x1024 whole",
      ],
      then: "drawn at 2252x2252",
    },
    "a heavier morphology: 10 ms, and 400 s more growing with the cube of its size": {
      drawings: ["64x64 whole", "64x64 whole", "128x128 whole", "256x256 whole", "512x512 whole"],
      then: "a second look",
    },
  };

  for (const [what, picture] of Object.entries(FIXTURES))
    for (const engine of ENGINES)
      it(`draws the first look's trials exactly as before, its warm second drawing of the first included: ${what}, ${engine}`, async () => {
        expect(firstLook(await drawnIn(engine, picture))).toEqual(BEFORE[what]);
      });

  // The second look draws its trials again and again and averages them, and the yardstick likewise: a picture the browser
  // kept, timed among them, would read as a drawing a thousand times quicker (art-daddy/artdaddy#131: sixteen blurs drawn
  // whole 8 s after the computer was read, where 5 s was given).
  it("times every drawing of the second look and of the yardstick as one the browser draws, never a picture it kept", async () => {
    for (const engine of ENGINES) {
      vi.restoreAllMocks();
      const drawings = await drawnIn(
        engine,
        FIXTURES["a heavier morphology: 10 ms, and 400 s more growing with the cube of its size"],
      );
      const read = drawings.findIndex((d) => d.of === "yardstick");
      expect(read, engine).toBeGreaterThan(0);
      const second = drawings.slice(read).filter((d) => d.use === "timed");
      // Drawn again by it: sizes the first look drew, and the yardstick, more than once each.
      const looked = new Set(drawings.slice(0, read).map((d) => d.size));
      expect(
        second.filter((d) => d.of === "picture" && looked.has(d.size)).length,
        engine,
      ).toBeGreaterThan(1);
      expect(second.filter((d) => d.of === "yardstick").length, engine).toBeGreaterThan(1);
      expect(
        second.filter((d) => d.kept).map((d) => `${d.of} ${d.size} ${d.from}`),
        engine,
      ).toEqual([]);
    }
  });
});
