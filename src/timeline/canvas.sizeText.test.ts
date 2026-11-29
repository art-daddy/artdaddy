// set_project_settings' `size`, written as the JSON text of a size (art-daddy/backlog#209).
//
// `size` takes an object ({width, height} or a preset) or the "WIDTHxHEIGHT" text. Some models,
// driving the app over MCP, write the object as its JSON text ('{"width": 1920, "height": 1080}')
// and null as the text "null" (meaning "leave the canvas alone", as the parameter says). The
// resolver refused both ("size '...' is not a canvas"), the agent sent it again in another form,
// and each such call cost a round trip and a failed tool call. The rule: the JSON text of a size
// reads as that size, with exactly the result the size itself gives; any other text is refused
// as before, in the same words.
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { setContract, type Catalog } from "../contract";
import catalog from "../contract/catalog.json";
import { ASPECT, MAX_EDGE, MIN_EDGE, QUALITY_SHORT, resolveCanvas } from "./canvas";

const PORTRAIT = { width: 1080, height: 1920, fps: 30 };

describe("the calls models sent over MCP", () => {
  it("the size object written as JSON text resizes the canvas as the object does", () => {
    // Word for word what was sent, fps "null" included.
    const sent = { size: '{"width": 1920, "height": 1080}', fps: "null" };
    expect(resolveCanvas(sent, PORTRAIT)).toEqual({ width: 1920, height: 1080, fps: 30 });
    expect(resolveCanvas(sent, PORTRAIT)).toEqual(
      resolveCanvas({ size: { width: 1920, height: 1080 }, fps: "null" }, PORTRAIT),
    );
    // And the retry the agent fell back on, which always worked.
    expect(resolveCanvas(sent, PORTRAIT)).toEqual(
      resolveCanvas({ fps: "null", size: "1920x1080" }, PORTRAIT),
    );
  });

  it('a frame-rate change with size "null" changes the frame rate and leaves the canvas alone', () => {
    const sent = { fps: 24, size: "null" };
    expect(resolveCanvas(sent, PORTRAIT)).toEqual({ width: 1080, height: 1920, fps: 24 });
    expect(resolveCanvas(sent, PORTRAIT)).toEqual(resolveCanvas({ fps: 24, size: null }, PORTRAIT));
  });

  it('"WIDTHxHEIGHT" written as JSON text, quotes and all, reads as the text', () => {
    expect(resolveCanvas({ size: '"1080x1080"' }, PORTRAIT)).toEqual(
      resolveCanvas({ size: "1080x1080" }, PORTRAIT),
    );
  });
});

describe("what the JSON text of a size reads as", () => {
  it("a preset, a preset pair, explicit pixels with a disagreeing preset (the note included)", () => {
    for (const size of [
      { aspect_ratio: "1:1" },
      { aspect_ratio: "16:9", quality: "720p" },
      { width: 1080, height: 1080, aspect_ratio: "16:9" },
    ])
      expect(resolveCanvas({ size: JSON.stringify(size) }, PORTRAIT)).toEqual(
        resolveCanvas({ size }, PORTRAIT),
      );
  });

  it("numbers written as text inside it read as the numbers, as they would in the object itself", () => {
    expect(resolveCanvas({ size: '{"width": "1920", "height": "1080"}' }, PORTRAIT)).toEqual({
      width: 1920,
      height: 1080,
      fps: 30,
    });
  });

  it("a size the resolver refuses as an object is refused the same way as its text", () => {
    for (const size of [{ width: 1, height: 1 }, {}, { width: 1280 }, { aspect_ratio: "2:1" }])
      expect(resolveCanvas({ size: JSON.stringify(size) }, PORTRAIT)).toEqual(
        resolveCanvas({ size }, PORTRAIT),
      );
  });

  it("null alone changes nothing, so it is refused, as size null is", () => {
    expect(resolveCanvas({ size: "null" }, PORTRAIT)).toEqual(
      resolveCanvas({ size: null }, PORTRAIT),
    );
    expect("error" in resolveCanvas({ size: "null" }, PORTRAIT)).toBe(true);
  });

  it("only text is read: a list holding a size's JSON text is still no size", () => {
    expect(resolveCanvas({ size: ['{"width": 1920, "height": 1080}'], fps: 24 }, PORTRAIT)).toEqual(
      { width: 1080, height: 1920, fps: 24 },
    );
  });
});

describe("any other text is refused as before, in the same words", () => {
  const refusal = (text: string) =>
    `size '${text}' is not a canvas. Pass "WIDTHxHEIGHT" (e.g. "1080x1920") or {width, height}.`;

  it.each([
    '{"width": 1920, "height": 1080', // broken JSON
    "[1920, 1080]", // a list is not a size
    "1920", // nor is one number
    '"widescreen"', // nor text that is not WIDTHxHEIGHT
    '"null"', // the text null written as text
    "NULL",
    "None",
    "undefined",
    "{width: 1920, height: 1080}", // not JSON
    "true",
    "",
    // Near misses of WIDTHxHEIGHT itself
    "abc1080x1920",
    "1080x1920px",
    "1080ax1920",
    "1080x1920a",
    "1080x",
  ])("%j", (text) => {
    expect(resolveCanvas({ size: text, fps: 24 }, PORTRAIT)).toEqual({ error: refusal(text) });
  });
});

describe("with a catalog that does not describe size", () => {
  // The JSON text is still read as the object; only the numbers written as text inside it, which
  // are read by the catalog's description of size, stay text.
  afterEach(() => setContract(catalog as Catalog));

  it.each([
    ["no such tool", { tools: [] }],
    ["no parameters", { tools: [{ name: "set_project_settings" }] }],
    [
      "no properties",
      { tools: [{ name: "set_project_settings", parameters: { type: "object" } }] },
    ],
  ])("%s", (_name, cat) => {
    setContract(cat as Catalog);
    expect(resolveCanvas({ size: '{"width": 1920, "height": 1080}' }, PORTRAIT)).toEqual({
      width: 1920,
      height: 1080,
      fps: 30,
    });
  });
});

describe("properties", () => {
  const RUNS = { numRuns: 300, seed: 0x209 } as const;
  const edge = fc.integer({ min: MIN_EDGE - 100, max: MAX_EDGE + 100 });
  const size = fc.oneof(
    fc.record({ width: edge, height: edge }),
    fc.record(
      {
        aspect_ratio: fc.constantFrom(...Object.keys(ASPECT), "2:1"),
        quality: fc.constantFrom(...Object.keys(QUALITY_SHORT), "8K"),
      },
      { requiredKeys: [] },
    ),
    fc.record(
      { width: edge, height: edge, aspect_ratio: fc.constantFrom(...Object.keys(ASPECT)) },
      { requiredKeys: ["width", "height"] },
    ),
  );
  const fps = fc.option(fc.integer({ min: -5, max: 200 }), { nil: undefined });
  const cur = fc.record({
    width: fc.integer({ min: MIN_EDGE, max: MAX_EDGE }),
    height: fc.integer({ min: MIN_EDGE, max: MAX_EDGE }),
    fps: fc.integer({ min: 1, max: 120 }),
  });

  it("a size written as JSON text gives exactly what the size gives, refusals included", () => {
    fc.assert(
      fc.property(size, fps, cur, (s, f, c) => {
        expect(resolveCanvas({ size: JSON.stringify(s), fps: f }, c)).toEqual(
          resolveCanvas({ size: s, fps: f }, c),
        );
      }),
      RUNS,
    );
  });

  it("WIDTHxHEIGHT written as JSON text, and null written as text, give what they give", () => {
    // Two to five digits a side: the shape WIDTHxHEIGHT takes (the bounds are the resolver's).
    const side = fc.integer({ min: 10, max: 99_999 });
    fc.assert(
      fc.property(side, side, fps, cur, (w, h, f, c) => {
        expect(resolveCanvas({ size: JSON.stringify(`${w}x${h}`), fps: f }, c)).toEqual(
          resolveCanvas({ size: `${w}x${h}`, fps: f }, c),
        );
        expect(resolveCanvas({ size: "null", fps: f }, c)).toEqual(
          resolveCanvas({ size: null, fps: f }, c),
        );
      }),
      RUNS,
    );
  });

  it("text that is neither WIDTHxHEIGHT nor the JSON of a size is refused with that text", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" })), (text) => {
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        const aSize =
          json === null ||
          (typeof json === "object" && !Array.isArray(json)) ||
          (typeof json === "string" && /^\s*\d{2,5}\s*[x×]\s*\d{2,5}\s*$/.test(json));
        fc.pre(!aSize && !/^\s*\d{2,5}\s*[x×]\s*\d{2,5}\s*$/.test(text));
        const r = resolveCanvas({ size: text, fps: 24 }, PORTRAIT);
        expect("error" in r && r.error.startsWith(`size '${text}' is not a canvas`)).toBe(true);
      }),
      RUNS,
    );
  });
});
