// The `export` tool's settings as a call names them (`mode`, `advanced`), read at the registry's door (exportToolArgs.ts, art-daddy/backlog#609). Graded on what the exporter is then
// asked to deliver, by the rules render.ts composes an export with (`decideRoute`, then `quickSettings` for Fast, `deliveredPicture` for the picture), and on what the Export window
// sends for what it shows. Every expected picture is written out, never computed with the code under test. The guard that holds the window's Advanced settings and the tool's
// `advanced` to each other is src/contract/exportPanel.conformance.test.tsx.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import type { ClientToolContext, ExportRouteSlot } from "../tools/context";
import {
  leversShown,
  lockedFor,
  clampOverrides,
  payloadFor,
  projectFacts,
  qualityEntries,
  rateEntriesFor,
  sizeOptions,
  type Choice,
  type Overrides,
} from "./exportChoiceView";
import { deliveredPicture, type ExportQuality, type ExportResolution } from "./exportOptions";
import { quickSettings, QUICK_BUNDLE } from "./exportRoute";
import {
  callOfSettings,
  CHIP_OFF_ARG,
  readExportCall,
  withRoute,
  type ExportCallRead,
} from "./exportToolArgs";
import { decideRoute } from "./routeDecide";

type Args = Record<string, unknown>;
type Canvas = { width: number; height: number; fps: number };

const HD30: Canvas = { width: 1920, height: 1080, fps: 30 };
const HD60: Canvas = { width: 1920, height: 1080, fps: 60 };
const UHD60: Canvas = { width: 3840, height: 2160, fps: 60 };
const FIVE_K60: Canvas = { width: 5120, height: 2880, fps: 60 };
const NHD30: Canvas = { width: 640, height: 360, fps: 30 };
const FAST_SLOT: ExportRouteSlot = Object.freeze({
  route: "quick",
  explicit: Object.freeze({ size: false, fps: false, quality: false }),
});

beforeEach(() => {
  __resetExportFlags();
  __setExportFlag("quick_route", true);
});
afterEach(() => __resetExportFlags());

const read = (call: Args, slot?: ExportRouteSlot, fastOn = true): ExportCallRead =>
  readExportCall(call, slot, fastOn);

/** What the exporter is asked to deliver for a call that came through the door: which of the window's choices it runs as, the picture (width x height @ rate) and the quality
 *  behind its File size (undefined: the encoder's own, CRF 23, which is Balanced). The same composition as render.ts `encoderOptions`. */
function delivered(call: Args, canvas: Canvas, slot?: ExportRouteSlot) {
  const reading = read(call, slot);
  if (!reading.ok) throw new Error(reading.error);
  const ctx = withRoute({ exportRoute: slot } as ClientToolContext, reading.route);
  const route = decideRoute(ctx, reading.args);
  const requested = {
    resolution: reading.args.resolution as ExportResolution | undefined,
    fps: reading.args.fps as number | undefined,
    quality: reading.args.quality as ExportQuality | undefined,
  };
  const composed = route.quick
    ? quickSettings({ canvas, requested, explicit: route.quick.explicit })
    : null;
  const picture = deliveredPicture(canvas, {
    resolution: composed?.changedSize ? composed.resolution : requested.resolution,
    fps: composed?.changedFps ? composed.fps : requested.fps,
  });
  return {
    mode: route.route === "quick" ? "fast" : "quality",
    picture: `${picture.width}x${picture.height}@${picture.fps}`,
    quality: composed?.changedQuality ? composed.quality : requested.quality,
    chipOff: reading.args[CHIP_OFF_ARG] === "off",
  };
}

describe("a call of the export tool, as the exporter is asked to make it", () => {
  it("a plain call is Quality: the project's own picture and rate, and the File size left to the encoder's own (Balanced)", () => {
    for (const call of [
      {},
      { mode: "quality" },
      { mode: null, advanced: null },
      // a strict-mode model sends every field: nulls are nothing set
      {
        mode: null,
        advanced: { resolution: null, frame_rate: null, file_size: null, graphics_chip: null },
      },
    ])
      expect(delivered(call, UHD60), JSON.stringify(call)).toEqual({
        mode: "quality",
        picture: "3840x2160@60",
        quality: undefined,
        chipOff: false,
      });
  });

  it("Fast draws one size down by the short side (2160p, 1080p, 720p, 480p), at 30 frames a second at most, Balanced; never larger than the project", () => {
    const cases: [Canvas, string][] = [
      [HD30, "1280x720@30"],
      [HD60, "1280x720@30"],
      [UHD60, "1920x1080@30"],
      [FIVE_K60, "3840x2160@30"],
      // nothing below 480 on the ladder: the project's own picture
      [NHD30, "640x360@30"],
    ];
    for (const [canvas, picture] of cases)
      expect(delivered({ mode: "fast" }, canvas), JSON.stringify(canvas)).toEqual({
        mode: "fast",
        picture,
        quality: "medium",
        chipOff: false,
      });
  });

  it("in Fast a value the call names wins over Fast's own, 'source' included, and a larger size than the project's is still the project's", () => {
    const cases: [Args, Canvas, string][] = [
      [{ resolution: "source" }, UHD60, "3840x2160@30"],
      [{ frame_rate: 60 }, UHD60, "1920x1080@60"],
      [{ resolution: "720p" }, UHD60, "1280x720@30"],
      [{ resolution: "2160p" }, HD30, "1920x1080@30"],
      [{ resolution: "source", frame_rate: 60 }, UHD60, "3840x2160@60"],
    ];
    for (const [advanced, canvas, picture] of cases)
      expect(delivered({ mode: "fast", advanced }, canvas), JSON.stringify(advanced)).toMatchObject(
        {
          mode: "fast",
          picture,
          quality: "medium",
        },
      );
    // The File size Fast keeps may be named, in any case or spacing.
    expect(delivered({ mode: "fast", advanced: { file_size: " Balanced " } }, HD30)).toMatchObject({
      picture: "1280x720@30",
      quality: "medium",
    });
  });

  it("in Quality the call's Advanced settings are what is made, and nothing else changes", () => {
    const cases: [Args, Canvas, string, ExportQuality | undefined][] = [
      [{ resolution: "720p" }, HD30, "1280x720@30", undefined],
      [{ resolution: "1080P" }, UHD60, "1920x1080@60", undefined],
      [{ frame_rate: 24 }, UHD60, "3840x2160@24", undefined],
      [{ file_size: "larger" }, HD30, "1920x1080@30", "high"],
      [{ file_size: "balanced" }, HD30, "1920x1080@30", "medium"],
      [{ file_size: "smaller" }, HD30, "1920x1080@30", "low"],
      [{ resolution: "2160p" }, HD30, "1920x1080@30", undefined],
    ];
    for (const [advanced, canvas, picture, quality] of cases)
      expect(delivered({ advanced }, canvas), JSON.stringify(advanced)).toEqual({
        mode: "quality",
        picture,
        quality,
        chipOff: false,
      });
  });

  it("the graphics chip is left out of this export only when the call says 'off', in either choice; a caller cannot set it behind the door", () => {
    expect(delivered({ advanced: { graphics_chip: "off" } }, HD30).chipOff).toBe(true);
    expect(delivered({ mode: "fast", advanced: { graphics_chip: "OFF" } }, HD30).chipOff).toBe(
      true,
    );
    expect(delivered({ advanced: { graphics_chip: "auto" } }, HD30).chipOff).toBe(false);
    expect(delivered({ [CHIP_OFF_ARG]: "off" }, HD30).chipOff).toBe(false);
    expect(
      delivered({ [CHIP_OFF_ARG]: "off", advanced: { graphics_chip: "auto" } }, HD30).chipOff,
    ).toBe(false);
  });
});

describe("the window's Quality or Fast slot", () => {
  it("Quality drops the window's Fast slot (the call says which it is); Fast keeps it, so the person's own settings stay theirs", () => {
    expect(read({}, FAST_SLOT)).toMatchObject({ ok: true, route: { kind: "drop" } });
    expect(read({ mode: "fast" }, FAST_SLOT)).toMatchObject({ ok: true, route: { kind: "keep" } });
    // the window's Fast of a 4K project, with the person's "same as the project" size: the slot says it was set, so Fast leaves it
    const set: ExportRouteSlot = {
      route: "quick",
      explicit: { size: true, fps: false, quality: false },
    };
    expect(
      delivered({ mode: "fast", advanced: { resolution: "source" } }, UHD60, set).picture,
    ).toBe("3840x2160@30");
  });

  it("an agent's Fast with no window behind it is Fast with what it names set, and is refused while Fast is switched off", () => {
    expect(read({ mode: "fast", advanced: { frame_rate: 24 } })).toMatchObject({
      ok: true,
      route: {
        kind: "set",
        slot: { route: "quick", explicit: { size: false, fps: true, quality: false } },
      },
    });
    expect(read({ mode: "fast" }, undefined, false)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/switched off.*Nothing was exported\.$/),
    });
    // the window's own Fast is still the window's: the switch is read again where the export is decided
    expect(read({ mode: "fast" }, FAST_SLOT, false)).toMatchObject({
      ok: true,
      route: { kind: "keep" },
    });
  });

  it("withRoute changes the slot on the context and on every context its detach makes, and never the context it was given", () => {
    const detached = { store: {}, runner: {} } as unknown as ClientToolContext;
    const given = {
      store: {},
      runner: {},
      exportRoute: FAST_SLOT,
      detach: () => ({ ...detached, exportRoute: FAST_SLOT }),
    } as unknown as ClientToolContext;
    expect(withRoute(given, { kind: "keep" })).toBe(given);
    const dropped = withRoute(given, { kind: "drop" });
    expect(dropped.exportRoute).toBeUndefined();
    expect(dropped.detach!().exportRoute).toBeUndefined();
    const slot: ExportRouteSlot = {
      route: "quick",
      explicit: { size: true, fps: false, quality: false },
    };
    const set = withRoute({ ...given, exportRoute: undefined }, { kind: "set", slot });
    expect(set.exportRoute).toBe(slot);
    expect(set.detach!().exportRoute).toBe(slot);
    expect(given.exportRoute).toBe(FAST_SLOT);
    expect(withRoute(null, { kind: "drop" })).toBeNull();
  });
});

describe("what is refused, and that nothing is exported then", () => {
  const REFUSED: [Args, RegExp][] = [
    // the window's older names, which the exporter still reads behind the door
    [
      { resolution: "720p" },
      /resolution is no longer an argument of export: pass it as advanced\.resolution/,
    ],
    [{ quality: "high" }, /pass it as advanced\.file_size/],
    [{ fps: 24 }, /pass it as advanced\.frame_rate/],
    [{ mode: "turbo" }, /mode must be 'quality' or 'fast' \(got 'turbo'\)/],
    [{ mode: 2 }, /mode must be/],
    [{ advanced: "720p" }, /advanced must be an object/],
    [{ advanced: ["720p"] }, /advanced must be an object/],
    [
      { advanced: { size: "720p" } },
      /unknown advanced setting\(s\) size\. Allowed: resolution, frame_rate, file_size, graphics_chip/,
    ],
    [
      { advanced: { resolution: "4k" } },
      /advanced\.resolution must be 'source', '2160p', '1440p', '1080p', '720p' or '480p'/,
    ],
    [{ advanced: { resolution: 720 } }, /advanced\.resolution must be/],
    [
      { advanced: { frame_rate: 0 } },
      /advanced\.frame_rate must be a number of frames a second from 1 to 120 \(got 0\)/,
    ],
    [{ advanced: { frame_rate: 121 } }, /advanced\.frame_rate must be/],
    [{ advanced: { frame_rate: Number.NaN } }, /advanced\.frame_rate must be/],
    [{ advanced: { frame_rate: "thirty" } }, /advanced\.frame_rate must be/],
    // today's three names are the window's; 0.28.0's are not
    [
      { advanced: { file_size: "medium" } },
      /advanced\.file_size must be 'larger', 'balanced' or 'smaller' \(got 'medium'\)/,
    ],
    [{ advanced: { graphics_chip: "on" } }, /advanced\.graphics_chip must be 'auto' or 'off'/],
    [
      { mode: "fast", advanced: { file_size: "smaller" } },
      /with mode 'fast' the File size stays 'balanced'/,
    ],
    [
      { mode: "fast", media_refs: ["m1"] },
      /mode 'fast' is for the whole timeline, not for separate files/,
    ],
    [{ mode: "fast", clip_ids: ["c1"] }, /mode 'fast' is for the whole timeline/],
  ];

  it.each(REFUSED)("%j", (call, message) => {
    const reading = read(call);
    expect(reading.ok).toBe(false);
    const error = (reading as { error: string }).error;
    expect(error).toMatch(message);
    expect(error).toMatch(/^export: [\s\S]+ Nothing was exported\.$/);
  });

  it("reads 'constructor', '__proto__' and the other names every object has as the words they are, never as a value the window offers", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      for (const call of [
        { mode: name },
        { advanced: { file_size: name } },
        { advanced: { graphics_chip: name } },
        { advanced: { resolution: name } },
        { advanced: { [name]: "x" } },
        JSON.parse(`{"advanced": {"${name}": "x"}}`) as Args,
      ])
        expect(read(call).ok, `${name}: ${JSON.stringify(call)}`).toBe(false);
    }
    // a call's own key named '__proto__' is passed on as a key, and never becomes where the exporter's settings are looked up
    const reading = read(
      JSON.parse('{"__proto__": {"resolution": "720p", "quality": "high"}}') as Args,
    );
    expect(reading.ok).toBe(true);
    const args = (reading as { args: Args }).args;
    expect(Object.getPrototypeOf(args)).toBe(Object.prototype);
    expect([args.resolution, args.quality]).toEqual([undefined, undefined]);
  });

  it("an old name or a separate-files list sent as null is nothing sent", () => {
    expect(read({ resolution: null, quality: null, fps: null })).toEqual({
      ok: true,
      args: {},
      route: { kind: "keep" },
    });
    expect(read({ mode: "fast", media_refs: null, clip_ids: null })).toMatchObject({ ok: true });
  });
});

describe("the window's own call reads back as exactly what the window shows (MenuBar's Export, its presets and the File menu's item)", () => {
  const CANVASES: Canvas[] = [
    HD30,
    HD60,
    UHD60,
    FIVE_K60,
    NHD30,
    { width: 1080, height: 1920, fps: 30 },
    { width: 2560, height: 1440, fps: 50 },
    { width: 3840, height: 2160, fps: 72 },
  ];

  it("for every choice and every value the window's lists offer, behind the door the exporter gets the window's settings and the window's slot", () => {
    const states = fc
      .record({
        canvas: fc.constantFrom(...CANVASES),
        choice: fc.constantFrom<Choice>("quality", "fast"),
        pick: fc.record(
          { resolution: fc.nat(), fps: fc.nat(), quality: fc.nat() },
          { requiredKeys: [] },
        ),
      })
      .map(({ canvas, choice, pick }) => {
        const facts = projectFacts(canvas, 60)!;
        const sizes = sizeOptions(facts);
        const rates = rateEntriesFor(facts, true).map((entry) => entry.value);
        const qualities = qualityEntries().map((entry) => entry.value);
        const overrides: Overrides = {
          ...(pick.resolution !== undefined
            ? { resolution: sizes[pick.resolution % sizes.length] }
            : {}),
          ...(pick.fps !== undefined ? { fps: rates[pick.fps % rates.length] } : {}),
          ...(pick.quality !== undefined
            ? { quality: qualities[pick.quality % qualities.length] }
            : {}),
        };
        const kept = lockedFor(choice, clampOverrides(overrides, facts, QUICK_BUNDLE, true));
        const shown = leversShown(choice, overrides, facts, QUICK_BUNDLE, true);
        return payloadFor(choice, shown, kept, null);
      });
    fc.assert(
      fc.property(states, (sent) => {
        // what crosses the registry is JSON
        const call = JSON.parse(JSON.stringify(callOfSettings(sent))) as Args;
        const reading = read(call, sent.route);
        expect(reading).toEqual({
          ok: true,
          args: {
            resolution: sent.resolution,
            quality: sent.quality,
            ...(sent.fps === null ? {} : { fps: sent.fps }),
          },
          route: { kind: "keep" },
        });
        expect(call.mode ?? "quality").toBe(sent.route ? "fast" : "quality");
      }),
      { numRuns: 300 },
    );
  });
});

describe("any call at all", () => {
  const KEYS = [
    "mode",
    "advanced",
    "resolution",
    "quality",
    "fps",
    CHIP_OFF_ARG,
    "media_refs",
    "clip_ids",
    "output_path",
    "constructor",
  ];
  const ADVANCED = fc.dictionary(
    fc.oneof(
      fc.constantFrom("resolution", "frame_rate", "file_size", "graphics_chip"),
      fc.string(),
    ),
    fc.oneof(
      fc.constantFrom(
        "source",
        "720p",
        "1080P",
        "balanced",
        "Smaller",
        "off",
        "auto",
        "fast",
        24,
        30,
        60,
        0,
        null,
      ),
      fc.anything(),
    ),
  );
  const CALLS = fc.dictionary(
    fc.oneof(fc.constantFrom(...KEYS), fc.string()),
    fc.oneof(fc.constantFrom("fast", "quality", "FAST", null), ADVANCED, fc.anything()),
  );
  const SLOTS = fc.option(fc.constantFrom<ExportRouteSlot>(FAST_SLOT, { route: "standard" }), {
    nil: undefined,
  });

  it("is read or refused, never thrown; a refusal says nothing was exported; and the exporter gets no setting the window lacks", () => {
    fc.assert(
      fc.property(CALLS, SLOTS, fc.boolean(), (call, slot, fastOn) => {
        const reading = readExportCall(call, slot, fastOn);
        if (!reading.ok) {
          expect(reading.error).toMatch(/^export: [\s\S]+ Nothing was exported\.$/);
          return;
        }
        expect(reading.args).not.toHaveProperty("mode");
        expect(reading.args).not.toHaveProperty("advanced");
        // the exporter's own names reach it only from `advanced`, as the window's values
        const advanced = (call.advanced ?? {}) as Args;
        const given = (key: string): unknown =>
          Object.hasOwn(advanced, key) ? advanced[key] : undefined;
        for (const [arg, key] of [
          ["resolution", "resolution"],
          ["fps", "frame_rate"],
          ["quality", "file_size"],
        ] as const)
          expect(Object.hasOwn(reading.args, arg)).toBe(
            given(key) !== undefined && given(key) !== null,
          );
        const chip = given("graphics_chip");
        expect(reading.args[CHIP_OFF_ARG] === "off").toBe(
          typeof chip === "string" && chip.trim().toLowerCase() === "off",
        );
        // Fast never goes with separate files or with a File size other than Balanced
        if (typeof call.mode === "string" && call.mode.trim().toLowerCase() === "fast") {
          expect(call.media_refs ?? call.clip_ids ?? null).toBeNull();
          if (Object.hasOwn(reading.args, "quality")) expect(reading.args.quality).toBe("medium");
        }
      }),
      { numRuns: 2000 },
    );
  });
});
