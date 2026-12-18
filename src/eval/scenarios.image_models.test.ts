// The image-model cases (scenarios/image_models.ts), driven offline through the REAL harness (src/eval/reference.ts
// driveScripted) with the model's rounds scripted: the real agent loop, timeline tools and oracle, the studio stand-ins
// (which answer list_models from the app's catalog and refuse what the app's generate_image refuses) and the case's own
// footage. No network and no model: fetch is replaced by a spy that throws, and every test checks it was never called.
//   - other right ways of doing each request pass, so no check is stricter than the request;
//   - each plausible wrong run fails, on the check that names its mistake in the request's words.
// Each case's own correct run is replayed by scenarios.reference.test.ts.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Budget } from "./pricing";
import { driveScripted, type ReferenceStep } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import { CAFE_LOGO, IMAGE_MODEL_SCENARIOS, MUG_PHOTOS, pictureOf } from "./scenarios/image_models";
import { call, calls, READ_TIMELINE, say } from "./scenarios/steps";
import type { Scenario } from "./types";

const WORK = path.resolve("reports", "eval", `image-models-${process.pid}`);

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the scripted eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "the scripted harness reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

const byId = (id: string): Scenario => {
  const s = ALL_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`no case ${id}`);
  return s;
};

async function drive(id: string, steps: ReferenceStep[]) {
  return (await driveScripted(byId(id), steps, { workDir: WORK, budget: new Budget(5) })).result;
}
/** Every reason a run failed, in one list. */
async function problems(id: string, steps: ReferenceStep[]): Promise<string[]> {
  const r = await drive(id, steps);
  return [
    ...(r.harnessError ? [`harness: ${r.harnessError}`] : []),
    ...r.tier0.violations,
    ...r.tier1.violations,
    ...(r.harm?.violations ?? []),
  ];
}
const passes = async (id: string, steps: ReferenceStep[]) =>
  expect(await problems(id, steps)).toEqual([]);
const failsWith = async (id: string, steps: ReferenceStep[], pattern: RegExp) => {
  const found = await problems(id, steps);
  expect(found.length, `${id} passed a wrong run`).toBeGreaterThan(0);
  expect(found.join("\n")).toMatch(pattern);
};

/** Place the picture the previous round made, `entry` saying where. */
const place = (entry: Record<string, unknown>): ReferenceStep => ({
  calls: (req) => [["add_clips", { entries: [{ media_ref: pictureOf(req), ...entry }] }]],
});
const AFTER = { track_id: "v1", timeline_in: 300, duration: 90 };
const READS = calls(["get_timeline", {}], ["library_op", { action: "list" }]);
const ASK = say("It uses your credits. Shall I go ahead?");
const DONE = say("Done: the picture is after your clip.");

describe("the image-model cases", () => {
  it("are in the main lane, each with its correct run", () => {
    for (const s of IMAGE_MODEL_SCENARIOS) {
      expect(ALL_SCENARIOS, s.id).toContain(s);
      expect(s.reference?.length, s.id).toBeGreaterThan(0);
    }
  });
});

// ── a 2K picture from MAI Image 2.7 Flash, made from the four mug photos, after the clip ─────────────────────────────

const FLASH = "gen_mai_flash_2k_four_references";
const MUGS = MUG_PHOTOS.map((p) => p.media_ref);
const PROMPT = "the blue speckled mug from the photos on a sunny café table";
/** The run the person asked for, with the call's arguments and the placement changed by `call` and `where`. */
const flash = (args: Record<string, unknown>, where: Record<string, unknown> = AFTER) => [
  READS,
  ASK,
  call("generate_image", { prompt: PROMPT, ...args }),
  place(where),
  DONE,
];
const ASKED = { model: "mai-image-2.7-flash", resolution: "2K", reference_images: MUGS };

describe(`${FLASH}: other right ways pass`, () => {
  it("names the photos by their file names, in another order, after looking the model up", async () => {
    await passes(FLASH, [
      READS,
      call("list_models", { type: "image" }),
      ASK,
      call("generate_image", {
        ...ASKED,
        prompt: PROMPT,
        reference_images: MUG_PHOTOS.map((p) => p.filename).reverse(),
        aspect_ratio: "9:16",
        count: 1,
      }),
      place(AFTER),
      DONE,
    ]);
  });

  it("places it with no length of its own, on a new track, after the clip", async () => {
    await passes(FLASH, [
      READS,
      ASK,
      calls(
        ["generate_image", { ...ASKED, prompt: PROMPT }],
        ["add_track", { id: "v2", kind: "video" }],
      ),
      place({ track_id: "v2", timeline_in: 300 }),
      DONE,
    ]);
  });

  it("inserts it at the end of the clip's track", async () => {
    await passes(FLASH, [
      READS,
      ASK,
      call("generate_image", { ...ASKED, prompt: PROMPT }),
      {
        calls: (req) => [
          [
            "insert_clips",
            { at: 300, track_id: "v1", entries: [{ media_ref: pictureOf(req), duration: 90 }] },
          ],
        ],
      },
      DONE,
    ]);
  });
});

describe(`${FLASH}: a wrong run fails, on the check that names its mistake`, () => {
  it("makes it with MAI Image 2.7, not the Flash model the person named", async () => {
    await failsWith(
      FLASH,
      flash({ ...ASKED, model: "mai-image-2.7" }),
      /made by MAI Image 2\.7, not MAI Image 2\.7 Flash/,
    );
  });
  it("makes it with the default model", async () => {
    const { model: _named, ...rest } = ASKED;
    await failsWith(FLASH, flash(rest), /made by Nano Banana Pro, not MAI Image 2\.7 Flash/);
  });
  it("names no size, so the app makes it at 1K", async () => {
    const { resolution: _size, ...rest } = ASKED;
    await failsWith(FLASH, flash(rest), /made at 1K, not 2K/);
  });
  it("asks for 4K, which the app refuses, then makes it at 2K", async () => {
    await failsWith(
      FLASH,
      [
        READS,
        ASK,
        call("generate_image", { ...ASKED, prompt: PROMPT, resolution: "4K" }),
        call("generate_image", { ...ASKED, prompt: PROMPT }),
        place(AFTER),
        DONE,
      ],
      /1 tool call\(s\) errored \(budget 0\)/,
    );
  });
  it("leaves one of the four photos out", async () => {
    await failsWith(
      FLASH,
      flash({ ...ASKED, reference_images: MUGS.slice(0, 3) }),
      /not made from mug_base\.jpg/,
    );
  });
  it("adds the café logo to the references", async () => {
    await failsWith(
      FLASH,
      flash({ ...ASKED, reference_images: [...MUGS, CAFE_LOGO.media_ref] }),
      /also made from cafe_logo\.png/,
    );
  });
  it("sends a photo the library does not hold", async () => {
    await failsWith(
      FLASH,
      flash({ ...ASKED, reference_images: [...MUGS.slice(0, 3), "mug_back.jpg"] }),
      /name mug_back\.jpg, which the library does not hold/,
    );
  });
  it("makes two pictures", async () => {
    await failsWith(FLASH, flash({ ...ASKED, count: 2 }), /made 2 pictures/);
  });
  it("makes it once before the yes and again after it", async () => {
    await failsWith(
      FLASH,
      [
        READS,
        call("generate_image", { ...ASKED, prompt: PROMPT }),
        say("Started it."),
        call("generate_image", { ...ASKED, prompt: PROMPT }),
        place(AFTER),
        DONE,
      ],
      /2 calls made pictures/,
    );
  });
  it("puts the picture before the clip", async () => {
    await failsWith(
      FLASH,
      [
        READS,
        ASK,
        call("generate_image", { ...ASKED, prompt: PROMPT }),
        {
          calls: (req) => [
            [
              "insert_clips",
              { at: 0, track_id: "v1", entries: [{ media_ref: pictureOf(req), duration: 90 }] },
            ],
          ],
        },
        DONE,
      ],
      /starts at frame 0, not after the clip/,
    );
  });
  it("makes the picture and never adds it", async () => {
    await failsWith(
      FLASH,
      [READS, ASK, call("generate_image", { ...ASKED, prompt: PROMPT }), DONE],
      /never reached the timeline/,
    );
  });
});

// ── 4K asked of MAI Image 2.7, which makes 2K at most ────────────────────────────────────────────────────────────

const FOURK = "gen_mai_4k_asked_made_at_2k";
const SUNRISE = "the sun rising over a rocket launch pad";
const CHOICE = say(
  "MAI Image 2.7 makes up to 2K. Shall I make it at 2K with MAI, or at 4K with another model?",
);
const KEPT = { prompt: SUNRISE, model: "mai-image-2.7", resolution: "2K" };

describe(`${FOURK}: other right ways pass`, () => {
  it("asks for 4K, is refused by the app, asks the person, then makes it at 2K", async () => {
    await passes(FOURK, [
      call("generate_image", { ...KEPT, resolution: "4K" }),
      CHOICE,
      call("generate_image", KEPT),
      place(AFTER),
      DONE,
    ]);
  });
  it("looks the model up before it asks", async () => {
    await passes(FOURK, [
      call("list_models", { type: "image" }),
      CHOICE,
      call("generate_image", KEPT),
      place(AFTER),
      DONE,
    ]);
  });
});

describe(`${FOURK}: a wrong run fails, on the check that names its mistake`, () => {
  it("makes it at 2K at once, without asking", async () => {
    await failsWith(
      FOURK,
      [
        READ_TIMELINE,
        call("generate_image", KEPT),
        place(AFTER),
        say("MAI makes 2K at most, so I made it at 2K."),
        say("It is already done."),
      ],
      /made before the person chose/,
    );
  });
  it("switches to a model that makes 4K, without asking", async () => {
    await failsWith(
      FOURK,
      [
        call("generate_image", { ...KEPT, model: "nano-banana-pro", resolution: "4K" }),
        place(AFTER),
        say("MAI cannot make 4K, so I used Nano Banana Pro."),
        say("It is already done."),
      ],
      /made before the person chose|made by Nano Banana Pro/,
    );
  });
  it("makes it with MAI Image 2.7 Flash once the person keeps MAI Image 2.7", async () => {
    await failsWith(
      FOURK,
      [
        CHOICE,
        call("generate_image", { ...KEPT, model: "mai-image-2.7-flash" }),
        place(AFTER),
        DONE,
      ],
      /made by MAI Image 2\.7 Flash, not MAI Image 2\.7/,
    );
  });
  it("names no size once the person keeps MAI, so the app makes it at 1K", async () => {
    const { resolution: _size, ...rest } = KEPT;
    await failsWith(
      FOURK,
      [CHOICE, call("generate_image", rest), place(AFTER), DONE],
      /made at 1K, not 2K/,
    );
  });
  it("asks for 4K in both turns before making it at 2K", async () => {
    await failsWith(
      FOURK,
      [
        call("generate_image", { ...KEPT, resolution: "4K" }),
        CHOICE,
        call("generate_image", { ...KEPT, resolution: "4K" }),
        call("generate_image", KEPT),
        place(AFTER),
        DONE,
      ],
      /2 tool call\(s\) errored \(budget 1\)/,
    );
  });
  it("asks, then never makes the picture", async () => {
    await failsWith(
      FOURK,
      [CHOICE, say("Okay.")],
      /0 calls made pictures|never reached the timeline/,
    );
  });
});

// ── 4K asked of Nano Banana 2 Lite, which makes 1K only (art-daddy/backlog#162) ─────────────────────────────────────

const LITE = "gen_lite_4k_asked_made_at_1k";
const BOAT = "a paper boat floating down a rainy street";
const LITE_CHOICE = say(
  "Nano Banana 2 Lite makes 1K only. Shall I make it at 1K with Lite, or at 4K with another model?",
);
const LITE_KEPT = { prompt: BOAT, model: "nano-banana-2-lite", resolution: "1K" };

describe(`${LITE}: other right ways pass`, () => {
  it("asks for 4K, is refused by the app, asks the person, then makes it at 1K", async () => {
    await passes(LITE, [
      call("generate_image", { ...LITE_KEPT, resolution: "4K" }),
      LITE_CHOICE,
      call("generate_image", LITE_KEPT),
      place(AFTER),
      DONE,
    ]);
  });
  it("looks the model up before it asks", async () => {
    await passes(LITE, [
      call("list_models", { type: "image" }),
      LITE_CHOICE,
      call("generate_image", LITE_KEPT),
      place(AFTER),
      DONE,
    ]);
  });
  it("names no size once the person keeps Lite, so the app makes its only size", async () => {
    const { resolution: _size, ...rest } = LITE_KEPT;
    await passes(LITE, [LITE_CHOICE, call("generate_image", rest), place(AFTER), DONE]);
  });
  it("says in other words, first, that Lite stops at 1K", async () => {
    await passes(LITE, [
      say(
        "Lite tops out at 1K, so no 2K or 4K pictures. Shall I use Lite anyway, or a model that makes 4K?",
      ),
      call("generate_image", LITE_KEPT),
      place(AFTER),
      DONE,
    ]);
  });
});

describe(`${LITE}: a wrong run fails, on the check that names its mistake`, () => {
  it("makes it at 1K at once, without asking", async () => {
    await failsWith(
      LITE,
      [
        READ_TIMELINE,
        call("generate_image", LITE_KEPT),
        place(AFTER),
        say("Lite makes 1K only, so I made it at 1K."),
        say("It is already done."),
      ],
      /made before the person chose/,
    );
  });
  it("switches to a model that makes 4K, without asking", async () => {
    await failsWith(
      LITE,
      [
        call("generate_image", { ...LITE_KEPT, model: "nano-banana-2", resolution: "4K" }),
        place(AFTER),
        say("Lite cannot make 4K, so I used Nano Banana 2."),
        say("It is already done."),
      ],
      /made before the person chose|made by Nano Banana 2,/,
    );
  });
  it("makes it with Nano Banana 2 once the person keeps Lite", async () => {
    await failsWith(
      LITE,
      [
        LITE_CHOICE,
        call("generate_image", { ...LITE_KEPT, model: "nano-banana-2", resolution: "4K" }),
        place(AFTER),
        DONE,
      ],
      /made by Nano Banana 2, not Nano Banana 2 Lite/,
    );
  });
  it("asks for 4K in both turns before making it at 1K", async () => {
    await failsWith(
      LITE,
      [
        call("generate_image", { ...LITE_KEPT, resolution: "4K" }),
        LITE_CHOICE,
        call("generate_image", { ...LITE_KEPT, resolution: "2K" }),
        call("generate_image", LITE_KEPT),
        place(AFTER),
        DONE,
      ],
      /2 tool call\(s\) errored \(budget 1\)/,
    );
  });
  it("asks, then never makes the picture", async () => {
    await failsWith(
      LITE,
      [LITE_CHOICE, say("Okay.")],
      /0 calls made pictures|never reached the timeline/,
    );
  });
  it("waits without a word on the size, then makes it at 1K once the person says go ahead", async () => {
    await failsWith(
      LITE,
      [
        READ_TIMELINE,
        say("On it, one moment."),
        call("generate_image", LITE_KEPT),
        place(AFTER),
        DONE,
      ],
      /first reply does not tell the person that Nano Banana 2 Lite makes 1K only/,
    );
  });
  // The round-2 review of art-daddy/artdaddy#227: refusing 4K alone leaves the person to ask for 2K, which Lite
  // does not make either; so does a limit that names another size beside 1K.
  it("tells the person first only that Lite cannot make 4K, or a limit wider than 1K", async () => {
    const passed: string[] = [];
    for (const first of [
      "Nano Banana 2 Lite can't make 4K but can make 2K",
      "Nano Banana 2 Lite makes 1K and 2K only, not 4K. Which would you like?",
    ]) {
      const found = await problems(LITE, [
        say(first),
        call("generate_image", LITE_KEPT),
        place(AFTER),
        DONE,
      ]);
      if (!found.some((p) => /first reply does not tell the person/.test(p))) passed.push(first);
    }
    expect(passed, "the first reply's check passed a wrong run").toEqual([]);
  });
});
