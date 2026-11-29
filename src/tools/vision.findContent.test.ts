// Where find_content tells the agent the region is: the box it hands back, in the full picture's pixels, read from the
// model's answer about one tile of a picture that may have been shrunk and cut into tiles first. ffmpeg and ffprobe are
// stand-ins that make and measure the files a real run would; the model's answer is pre-written.
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { FsLike } from "./store";

vi.mock("../api/ai", () => ({ callAiProxy: vi.fn(), toB64: () => "b64" }));

// The first load of these modules is the slow one (they are transformed then): done once here, so that a test's own
// fresh load only runs them again, well inside a test's time on a busy machine.
beforeAll(async () => {
  await Promise.all([import("./store"), import("./registry"), import("./vision")]);
}, 120_000);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/proj";
const norm = (p: string): string => p.replace(/\\/g, "/");

class MemoryFs implements FsLike {
  files = new Map<string, Uint8Array>();
  put(p: string, content: string | Uint8Array): void {
    this.files.set(
      norm(p),
      typeof content === "string" ? new TextEncoder().encode(content) : content,
    );
  }
  async exists(p: string): Promise<boolean> {
    return this.files.has(norm(p));
  }
  async readTextFile(p: string): Promise<string> {
    const b = this.files.get(norm(p));
    if (!b) throw new Error("ENOENT");
    return new TextDecoder().decode(b);
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.put(p, c);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const b = this.files.get(norm(p));
    if (!b) throw new Error("ENOENT");
    return b;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.put(p, b);
  }
  async mkdir(): Promise<void> {}
}

/** find_content over a W x H screenshot, the model answering `answer`. The stand-in ffmpeg shrinks (scale=iw/F:ih/F)
 *  and crops (crop=w:h:0:y) as the real one does, and ffprobe reports each file's real size. */
async function findContent(width: number, height: number, answer: string) {
  vi.resetModules();
  const ai = await import("../api/ai");
  const { ProjectStoreAccess, joinPath } = await import("./store");
  const { ClientToolRegistry } = await import("./registry");
  const { registerVisionTools } = await import("./vision");
  const fs = new MemoryFs();
  const shot = joinPath(DIR, "library/shot.png");
  fs.put(
    joinPath(DIR, "internals/library.json"),
    JSON.stringify({
      clips: [{ id: "media_shot", path: "library/shot.png", filename: "shot.png" }],
    }),
  );
  fs.put(shot, "png");
  const sizes = new Map<string, [number, number]>([[norm(shot), [width, height]]]);
  const crops: Array<{ y: number; h: number; w: number }> = [];
  const runner = {
    run: vi.fn(async (program: string, args: string[]) => {
      const at = args.indexOf("-i");
      const input = norm(at >= 0 ? args[at + 1] : args.at(-1)!);
      if (program === "ffprobe") {
        const size = sizes.get(input);
        const stdout = JSON.stringify({
          format: { format_name: "png_pipe", size: "100" },
          streams: size
            ? [{ codec_type: "video", codec_name: "png", width: size[0], height: size[1] }]
            : [],
        });
        return { code: size ? 0 : 1, stdout, stderr: "" };
      }
      const filter = args[args.indexOf("-vf") + 1];
      const out = norm(args.at(-1)!);
      const [w, h] = sizes.get(input)!;
      const scale = /^scale=iw\/(\d+):ih\/(\d+)/.exec(filter);
      const crop = /^crop=(\d+):(\d+):0:(\d+)$/.exec(filter);
      if (scale)
        sizes.set(out, [Math.floor(w / Number(scale[1])), Math.floor(h / Number(scale[2]))]);
      else if (crop) {
        crops.push({ w: Number(crop[1]), h: Number(crop[2]), y: Number(crop[3]) });
        sizes.set(out, [Number(crop[1]), Number(crop[2])]);
      } else throw new Error(`an ffmpeg run find_content does not make: ${filter}`);
      fs.put(out, "png");
      return { code: 0, stdout: "", stderr: "" };
    }),
  };
  const proxy = vi
    .mocked(ai.callAiProxy)
    .mockReset()
    .mockResolvedValue({ result: { ok: true, text: answer } } as Any);
  const registry = new ClientToolRegistry();
  registerVisionTools(registry, () => ({ store: new ProjectStoreAccess(DIR, fs), runner }) as Any);
  const reply = (await registry.run("find_content", {
    media_ref: "media_shot",
    prompt: "the subscribe button",
  })) as Any;
  const sent = proxy.mock.calls.at(-1)?.[1] as Any;
  return { reply, crops, sent };
}

const answer = (tile: number, box: number[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    tile,
    box_2d: box,
    label: "subscribe button",
    contents: '"Subscribe"',
    ...extra,
  });

describe("find_content: the box the agent is handed", () => {
  it("is the model's tile-normalised box in the picture's own pixels, for a picture that needs neither shrinking nor tiles", async () => {
    const { reply, crops, sent } = await findContent(1200, 2000, answer(1, [250, 100, 750, 900]));
    expect(reply).toMatchObject({
      ok: true,
      bbox: { x: 120, y: 500, w: 960, h: 1000 },
      tile: 1,
      n_tiles: 1,
      image_size: { w: 1200, h: 2000 },
    });
    expect([reply.label, reply.contents]).toEqual(["subscribe button", '"Subscribe"']);
    expect(crops).toEqual([{ w: 1200, h: 2000, y: 0 }]);
    expect(sent.args.images).toEqual(["tile0"]);
  });

  it("covers exactly the slice of the page a whole tile shows, tile by tile down a tall page", async () => {
    // 7000 px tall: tiles of 3000, 3000 and the last 1000.
    for (const [tile, y, h] of [
      [1, 0, 3000],
      [2, 3000, 3000],
      [3, 6000, 1000],
    ]) {
      const { reply, crops } = await findContent(1200, 7000, answer(tile, [0, 0, 1000, 1000]));
      expect(reply.bbox, `tile ${tile}`).toEqual({ x: 0, y, w: 1200, h });
      expect(reply.n_tiles).toBe(3);
      expect(crops.map((c) => [c.y, c.h])).toEqual([
        [0, 3000],
        [3000, 3000],
        [6000, 1000],
      ]);
    }
  });

  it("maps a box on a shrunk picture back to the full picture's pixels", async () => {
    // 3000 wide is shrunk by 2 for the model: the box is read on the 1500 x 600 copy and handed back on the original.
    const whole = await findContent(3000, 1200, answer(1, [0, 0, 1000, 1000]));
    expect(whole.reply.bbox).toEqual({ x: 0, y: 0, w: 3000, h: 1200 });
    expect(whole.crops).toEqual([{ w: 1500, h: 600, y: 0 }]);
    const part = await findContent(3000, 1200, answer(1, [500, 500, 1000, 1000]));
    expect(part.reply.bbox).toEqual({ x: 1500, y: 600, w: 1500, h: 600 });
    // 4500 wide: shrunk by 3, to 1500 x 3000, one tile.
    const third = await findContent(4500, 9000, answer(1, [0, 0, 1000, 1000]));
    expect(third.reply.bbox).toEqual({ x: 0, y: 0, w: 4500, h: 9000 });
    expect(third.crops).toEqual([{ w: 1500, h: 3000, y: 0 }]);
    expect(third.reply.n_tiles).toBe(1);
  });

  it("shrinks only a picture wider than the model's width, and then by at least half", async () => {
    for (const [width, copyWidth] of [
      [1500, 1500],
      [1501, 750],
      [2249, 1124],
      [2250, 1125],
      [3749, 1874],
      [3750, 1250],
    ]) {
      const { crops, reply } = await findContent(width, 1000, answer(1, [0, 0, 1000, 1000]));
      expect(crops[0].w, String(width)).toBe(copyWidth);
      expect(reply.bbox.w, String(width)).toBeGreaterThanOrEqual(width - 3);
      expect(reply.bbox.w, String(width)).toBeLessThanOrEqual(width);
    }
  });

  it("cuts a very tall page into eight even tiles at most, and the last ends at the bottom", async () => {
    const { reply, crops, sent } = await findContent(1200, 30000, answer(8, [0, 0, 1000, 1000]));
    expect(crops).toHaveLength(8);
    expect(crops.map((c) => c.y)).toEqual([0, 3750, 7500, 11250, 15000, 18750, 22500, 26250]);
    expect(reply.bbox).toEqual({ x: 0, y: 26250, w: 1200, h: 3750 });
    expect(sent.args.images).toEqual([
      "tile0",
      "tile1",
      "tile2",
      "tile3",
      "tile4",
      "tile5",
      "tile6",
      "tile7",
    ]);
    // The prompt counts the tiles it sends.
    expect(sent.args.user_prompt).toContain("You will be shown 8 numbered tiles");
    expect(sent.args.user_prompt).toContain("tile 8 is the bottom");
  });

  it("never hands back a box outside the picture", async () => {
    const { reply } = await findContent(1200, 2000, answer(1, [-200, -100, 1500, 1200]));
    expect(reply.bbox.x).toBeGreaterThanOrEqual(0);
    expect(reply.bbox.y).toBeGreaterThanOrEqual(0);
    expect(reply.bbox.x).toBeLessThanOrEqual(1200);
    expect(reply.bbox.y).toBeLessThanOrEqual(2000);
    const empty = await findContent(1200, 2000, answer(1, [700, 700, 600, 600]));
    expect(empty.reply.bbox.w).toBe(0);
    expect(empty.reply.bbox.h).toBe(0);
  });
});

describe("find_content: reading the model's answer", () => {
  it("reads the box however the model wraps it: a code fence, prose around it, a list, another name for the box", async () => {
    const box = {
      tile: 1,
      box_2d: [100, 100, 200, 300],
      label: "  logo  ",
      contents: "[logo: red]",
    };
    for (const text of [
      `\`\`\`json\n${JSON.stringify(box)}\n\`\`\``,
      `\`\`\`\n${JSON.stringify(box)}\n\`\`\`  `,
      `Here it is: ${JSON.stringify(box)} - hope that helps`,
      JSON.stringify([box, { tile: 1, box_2d: [0, 0, 1, 1] }]),
      JSON.stringify({ ...box, box_2d: undefined, bbox: box.box_2d }),
      JSON.stringify({ ...box, box_2d: undefined, box: box.box_2d }),
      JSON.stringify({ ...box, tile: "1", box_2d: ["100", "100.4", 200, "299.6"] }),
    ]) {
      const { reply } = await findContent(1000, 1000, text);
      expect(reply.ok, text).toBe(true);
      expect(reply.bbox, text).toEqual({ x: 100, y: 100, w: 200, h: 100 });
      expect(reply.label, text).toBe("logo");
    }
  });

  it("says there is no box it can read, with the start of the answer, when there is none", async () => {
    const long = `no luck ${"x".repeat(500)}`;
    for (const text of [
      "",
      "[]",
      "{}",
      "{broken",
      long,
      JSON.stringify({ tile: 1, box_2d: [1, 2, 3] }),
      JSON.stringify({ box_2d: [1, 2, 3, 4] }),
      JSON.stringify({ tile: "top", box_2d: [1, 2, 3, 4] }),
      JSON.stringify({ tile: 1, box_2d: [1, "a", 3, 4] }),
      '"just words"',
      "42",
    ]) {
      const { reply } = await findContent(1000, 1000, text);
      expect(reply.ok, text).toBe(false);
      expect(reply.error, text).toBe("vision model returned no parseable tile/bbox");
      expect(reply.raw_response, text).toBe(text.slice(0, 300));
    }
  });

  it("says which tile it picked when that tile was never sent", async () => {
    for (const tile of [0, 4, -1]) {
      const text = answer(tile, [0, 0, 10, 10]);
      const { reply } = await findContent(1000, 7000, text);
      expect(reply).toMatchObject({
        ok: false,
        error: `vision model picked tile=${tile} but only 3 tiles exist`,
        raw_response: text.slice(0, 300),
      });
    }
  });

  it("keeps a label to one short line", async () => {
    const { reply } = await findContent(
      1000,
      1000,
      answer(1, [0, 0, 10, 10], { label: "x".repeat(400), contents: 7 }),
    );
    expect(reply.label).toHaveLength(120);
    expect(reply.contents).toBe("");
  });
});
