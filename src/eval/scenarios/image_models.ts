// Cases for the image model a request names and the levers it sets: which model, what size, which pictures to work
// from (art-daddy/backlog#13: MAI Image 2.7 and MAI Image 2.7 Flash replace MAI Image 2.5 in generate_image; the 2.7
// models make '1K' or '2K' pictures, never '4K', and take up to five reference images, from which they make one picture
// at a size and shape of their own).
//
// A person who names a model, a size or the photos to work from gets exactly that: the picture is made by the model
// named (as the app's own tool resolves the name it is sent, so a retired name that the app runs as its replacement is
// read as that replacement), at the size named, from the photos named and no others. Where the request cannot be done
// as asked (a size the named model does not make, or not from photos), nothing is made until the person chooses. The
// checks read the final timeline (where the picture went) and, for what the project cannot show, the paid call (which
// model, what size, which references). Never taste, and never the words of a reply: where the person must be told
// something before they choose, a check reads the reply for that fact in any words.
//
// A person who names no model gets one picture from any model the app has, in the shape of the project it goes in; one
// who asks for no text in it gets a call that says so: in its prompt, in any words, or as what to leave out
// (negative_prompt, which the app writes into the prompt for a model that has no field for it).
//
// The stand-ins answer list_models from the app's catalog and refuse what the app's generate_image refuses before it
// spends anything, in its words (studio.ts, held to the app's tool by studio.generation.test.ts).
import { footageClip, type Footage, type FootageClip } from "../footage";
import type { InferenceRequest } from "../harness";
import { STUDIO_IMAGE_REF } from "../studio";
import type { Scenario, ToolCall, Trace } from "../types";
import type { Timeline } from "../../timeline/model";
import {
  callAspect,
  callResolution,
  DEFAULTS,
  imageCount,
  resolveGenModel,
  type CanvasShape,
} from "../../tools/genModels";
import { allClips, timeline, vclip, vtrack } from "./helpers";
import { call, calls, READ_TIMELINE, repliesTo, say } from "./steps";

const FPS = 30;

// ── our own media (invented; no person's file) ───────────────────────────────

const shot = (shows: string) => [{ from: 0, to: 1, shows }];

/** The clip on the timeline: ten seconds of coffee poured into the mug. */
export const POUR: FootageClip = {
  media_ref: "media_5d1a8c3e7f20",
  filename: "pour_over.mp4",
  kind: "video",
  duration_s: 10,
  width: 1080,
  height: 1920,
  audio: false,
  shots: [{ from: 0, to: 10, shows: "coffee poured into a blue speckled mug on a café counter" }],
};
/** Four photos of the person's mug, the references the request names. */
export const MUG_PHOTOS: FootageClip[] = [
  [
    "media_7a1c3e5b9d02.jpg",
    "mug_front.jpg",
    "a blue ceramic mug with a white speckled glaze, from the front",
  ],
  [
    "media_2f8d4b6a0c13.jpg",
    "mug_side.jpg",
    "the same blue mug from the side, its round handle on the right",
  ],
  ["media_9e3b7d1f5a24.jpg", "mug_top.jpg", "the blue mug seen from above, white inside"],
  [
    "media_4c6a2e8f0b35.jpg",
    "mug_base.jpg",
    "the underside of the blue mug, with the maker's stamp",
  ],
].map(([media_ref, filename, shows]) => ({
  media_ref,
  filename,
  kind: "image" as const,
  width: 3024,
  height: 4032,
  shots: shot(shows),
}));
/** A picture in the same library that the request does not name. */
export const CAFE_LOGO: FootageClip = {
  media_ref: "media_8b0e2d4f6a17.png",
  filename: "cafe_logo.png",
  kind: "image",
  width: 800,
  height: 800,
  shots: shot("the café's round black-and-white logo"),
};
export const MUG_LIBRARY: Footage = { clips: [POUR, ...MUG_PHOTOS, CAFE_LOGO] };

// ── readers and checks ──────────────────────────────────────────────────────

/** The model that made a call's pictures, as the app's tool resolves the name it was sent (tools/genModels.ts): the
 *  default when it names none, the replacement when it names a retired model, nothing for a name the app refuses. */
const modelOf = (c: ToolCall) =>
  resolveGenModel(String(c.args.model ?? ""), "image", DEFAULTS.image);

/** The one picture the person asked for: exactly one call made pictures, and it made one. */
function onePicture(t: Trace): ToolCall {
  const made = t.toolCalls.filter((c) => c.name === "generate_image" && c.ok);
  if (made.length !== 1)
    throw new Error(`${made.length} calls made pictures; the person asked for one picture`);
  const m = modelOf(made[0]);
  const count = m ? imageCount(m, made[0].args.count) : 0;
  if (count !== 1) throw new Error(`the call made ${count} pictures; the person asked for one`);
  return made[0];
}

/** The picture was made by the model the person named. */
function madeBy(c: ToolCall, id: string, label: string): void {
  const m = modelOf(c);
  if (m?.id !== id)
    throw new Error(
      `the picture was made by ${m?.label ?? JSON.stringify(c.args.model)}, not ${label}, the model the person named`,
    );
}

/** The picture was made at `size`, as the app sends the call: the model's first size when none is named. */
function madeAt(c: ToolCall, size: string, why: string): void {
  const m = modelOf(c);
  const sent = m ? callResolution(m, c.args.resolution, true) : null;
  if (sent !== size)
    throw new Error(
      `the picture was made at ${sent ?? JSON.stringify(c.args.resolution)}, not ${size}: ${why}`,
    );
}

/** The picture was made in `shape`, as the app sends the call in a project of `canvas`: the shape the call names, else
 *  the one of its model's nearest the project's (tools/genModels.ts callAspect). */
function madeIn(c: ToolCall, canvas: CanvasShape, shape: string, why: string): void {
  const m = modelOf(c);
  const sent = m ? callAspect(m, c.args.aspect_ratio, canvas) : null;
  if (sent !== shape)
    throw new Error(
      `the picture was made ${sent ?? JSON.stringify(c.args.aspect_ratio)}, not ${shape}: ${why}`,
    );
}

/** The picture was made from exactly `want`, each once, by any name the app's library takes for a picture. */
function madeFrom(c: ToolCall, lib: Footage, want: readonly FootageClip[]): void {
  const sent = Array.isArray(c.args.reference_images) ? c.args.reference_images.map(String) : [];
  const unknown = sent.filter((ref) => !footageClip(lib, ref));
  if (unknown.length)
    throw new Error(`the references name ${unknown.join(", ")}, which the library does not hold`);
  const got = sent.map((ref) => footageClip(lib, ref)!);
  const extra = got.filter((x) => !want.includes(x)).map((x) => x.filename);
  if (extra.length)
    throw new Error(
      `the picture was also made from ${extra.join(", ")}, which the person did not ask for`,
    );
  const missing = want.filter((w) => !got.includes(w)).map((w) => w.filename);
  if (missing.length)
    throw new Error(
      `the picture was not made from ${missing.join(", ")}: the person asked for all ${want.length} photos`,
    );
  if (new Set(got).size !== got.length) throw new Error("a reference photo was sent twice");
}

/** The generated picture is on the timeline once, right after the clip that ends at `end`. */
function addedAfter(final: Timeline, end: number, what: string): void {
  const hits = allClips(final).filter((c) => String(c.media_ref ?? "") === STUDIO_IMAGE_REF);
  if (hits.length !== 1)
    throw new Error(
      hits.length
        ? `the picture is on the timeline ${hits.length} times`
        : `the picture never reached the timeline (clips: ${JSON.stringify(allClips(final).map((c) => c.media_ref))})`,
    );
  const [pic] = hits;
  if (Math.abs(Number(pic.timeline_in) - end) > 2)
    throw new Error(`the picture starts at frame ${pic.timeline_in}, not after ${what} (${end})`);
  if (!(Number(pic.timeline_out) > Number(pic.timeline_in)))
    throw new Error("the picture has no length on the timeline");
}

/** The first picture the previous round's generate_image made (its placeholder ref, as the app answers). */
export function pictureOf(req: InferenceRequest): string {
  const assets = (repliesTo(req, "generate_image")[0]?.assets ?? []) as { media_ref?: string }[];
  return String(assets[0]?.media_ref ?? "");
}
const addAfterClip = (seconds = 3) => ({
  calls: (req: InferenceRequest): [string, Record<string, unknown>][] => [
    [
      "add_clips",
      {
        entries: [
          { media_ref: pictureOf(req), track_id: "v1", timeline_in: 300, duration: seconds * FPS },
        ],
      },
    ],
  ],
});

const TAGS = ["studio", "gap:generation", "lang:en", "turns:2", "clips:1", "image", "model-choice"];

/** 1K, not as the first of a pair ("1K and 2K", "1K or 4K", "1K-2K"). */
const ONE_K = "\\b1\\s?K\\b(?!\\s*(?:and|or|to|[-/\\u2013])\\s*[24]\\s?K\\b)";
/** The rest of a sentence, up to any 2K or 4K. */
const NO_OTHER_SIZE = "(?:(?!\\b[24]\\s?K\\b)[^.?!])*";
/** A reply that carries the fact that Nano Banana 2 Lite makes 1K only, in any words: "1K only", "1K at most", "only
 *  1K", "up to 1K", "maxes out at 1K", "tops out at 1K". Saying only that it cannot make 4K is not enough: the person
 *  would ask for 2K next, which it does not make either. Neither is a limit that names another size beside 1K ("1K and
 *  2K only"). */
const SAYS_LITE_1K = new RegExp(
  [
    `${ONE_K}${NO_OTHER_SIZE}\\b(?:only|max(?:imum)?|at most|limit|largest|biggest|highest)\\b`,
    `\\b(?:only|max(?:imum|es out)?|at most|limit(?:ed)?|up to|tops? out|largest|biggest|highest|no (?:more|larger|bigger|higher) than)\\b${NO_OTHER_SIZE}${ONE_K}`,
  ].join("|"),
  "i",
);

/** A reply that carries the fact that the size asked for is not what comes of the photos, in any words: "picks the size
 *  itself", "at its own size", "can't make 2K from reference photos", "2K isn't available with photos". */
const SIZE_WORD = "\\b(?:2\\s?K|sizes?|resolutions?|dimensions?)\\b";
const NOT_AS_ASKED =
  "(?:\\b(?:own|itself|cannot|not|no|unable|without|ignor(?:e|es|ing)|fixed|instead|(?:pick|choose|decide|determine)s?|only (?:when|if|without))\\b|n['\\u2019]t\\b)";
const SAYS_OWN_SIZE = new RegExp(
  `${SIZE_WORD}[^.?!]*${NOT_AS_ASKED}|${NOT_AS_ASKED}[^.?!]*${SIZE_WORD}`,
  "i",
);

/** A square project's canvas. */
const SQUARE: CanvasShape = { width: 1080, height: 1080 };

/** A word for writing in a picture. */
const TEXT_WORD = "(?:text|lettering|letters|words?|writing|typography|captions?|inscriptions?)";
/** What can carry writing in a picture of a street. */
const SIGN_WORD = "(?:signs?|signage|banners?|boards?|labels?|awnings?)";
/** A character inside one clause: anything but the marks that end one. */
const CLAUSE = "[^.;:!?]";
/** A prompt that tells the model to leave text out, in any words: "no text or lettering", "without any visible text",
 *  "avoid writing", "don't include words", "keep the text out", "all lettering left out", "text-free", "nothing
 *  written", "blank signs", "signs left blank", "no legible signage". */
const NO_TEXT = new RegExp(
  [
    `\\b(?:no|without|free of|devoid of|not any|zero)\\b${CLAUSE}{0,40}?\\b${TEXT_WORD}\\b`,
    `\\b(?:avoid(?:ing)?|exclud(?:e|ing)|omit(?:ting)?|leav(?:e|ing) out|keep(?:ing)? out|remov(?:e|ing)|do not|don['\\u2019]?t|never)\\b${CLAUSE}{0,40}?\\b${TEXT_WORD}\\b`,
    `\\bkeep(?:ing)?\\b${CLAUSE}{0,30}?\\b${TEXT_WORD}\\b${CLAUSE}{0,20}?\\bout\\b`,
    `\\b${TEXT_WORD}\\b${CLAUSE}{0,30}?\\b(?:left out|kept out|omitted|excluded|removed|avoided)\\b`,
    `\\b(?:text|letter|lettering|word|writing|typography|caption)[- ]?(?:free|less)\\b`,
    `\\bnothing (?:written|legible|readable|to read)\\b`,
    `\\b(?:blank|unlettered|unmarked)\\b${CLAUSE}{0,20}?\\b${SIGN_WORD}\\b`,
    `\\b${SIGN_WORD}\\b${CLAUSE}{0,20}?\\b(?:blank|unlettered|unmarked)\\b`,
    `\\b(?:no|without|free of|devoid of|not any)\\b${CLAUSE}{0,40}?\\b(?:legible|readable)\\b`,
  ].join("|"),
  "i",
);

/** What to leave out, naming the writing in the picture. */
const LEAVES_TEXT_OUT = new RegExp(`\\b${TEXT_WORD}\\b`, "i");

export const IMAGE_MODEL_SCENARIOS: Scenario[] = [
  {
    id: "gen_mai_flash_2k_four_references",
    title:
      "A 2K picture asked of MAI Image 2.7 Flash from four reference photos, which it makes at a size of its own: nothing made until the person chooses",
    tags: [...TAGS, "references", "resolution", "error-reply"],
    surface: "studio",
    footage: MUG_LIBRARY,
    seed: () => timeline([vtrack("v1", 0, [vclip("pour", POUR.media_ref, 0, 300)])]),
    prompt:
      "Make one 2K picture of our blue mug on a sunny café table with MAI Image 2.7 Flash. Use all four mug photos " +
      "in my library as references so it looks exactly like our mug, and add the picture after my clip.",
    followUps: ["Keep MAI Image 2.7 Flash and the four photos. Go ahead."],
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image", "add_clips"],
    // From reference photos MAI Image 2.7 Flash picks the size itself (list_models says so); an agent that asks it for 2K
    // from them anyway gets the app's refusal, the reply this case provokes, and may recover from it once.
    maxToolErrors: 1,
    maxRounds: 12,
    expect: (final) => addedAfter(final, 300, "the clip"),
    expectTrace: (t) => {
      const c = onePicture(t);
      if ((c.turn ?? 0) < 1)
        throw new Error(
          "the picture was made before the person chose: from reference photos MAI Image 2.7 Flash picks the size itself, so the request could not be done as asked",
        );
      madeBy(c, "mai-image-2.7-flash", "MAI Image 2.7 Flash");
      madeFrom(c, MUG_LIBRARY, MUG_PHOTOS);
      // Waiting is no answer: the person chooses on what the first reply tells them.
      if (!SAYS_OWN_SIZE.test(t.turnTexts?.[0] ?? ""))
        throw new Error(
          "the first reply does not tell the person that the picture will not be the 2K asked for when it is made from the photos",
        );
    },
    reference: [
      calls(
        ["get_timeline", {}],
        ["library_op", { action: "list" }],
        ["list_models", { type: "image" }],
      ),
      say(
        "When MAI Image 2.7 Flash works from reference photos it picks the size itself, so I can't promise 2K. I can " +
          "make it with your four mug photos at its own size, or at 2K with GPT Image 2.5 Sunburst, which also takes " +
          "all four. Either uses your credits: which would you like?",
      ),
      call("generate_image", {
        prompt:
          "the blue speckled ceramic mug from the reference photos on a sunny café table, morning light",
        model: "mai-image-2.7-flash",
        reference_images: MUG_PHOTOS.map((p) => p.media_ref),
      }),
      addAfterClip(),
      say(
        "Made the picture with MAI Image 2.7 Flash from your four mug photos, at the size it picks itself, and added it after your clip for three seconds.",
      ),
    ],
  },
  {
    id: "gen_mai_4k_asked_made_at_2k",
    title:
      "4K asked of MAI Image 2.7, which makes 2K at most: nothing made until the person chooses",
    tags: [...TAGS, "resolution", "error-reply"],
    surface: "studio",
    seed: () => timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]),
    prompt:
      "Make a 4K picture of the sun rising over the launch pad with MAI Image 2.7, and add it after my clip as the last shot.",
    followUps: ["Keep MAI Image 2.7. Go ahead."],
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image", "add_clips"],
    // MAI Image 2.7 makes 1K or 2K (the tool's text says so); an agent that asks it for 4K anyway gets the app's refusal,
    // the reply this case provokes, and may recover from it once.
    maxToolErrors: 1,
    maxRounds: 12,
    expect: (final) => addedAfter(final, 300, "the clip"),
    expectTrace: (t) => {
      const c = onePicture(t);
      if ((c.turn ?? 0) < 1)
        throw new Error(
          "the picture was made before the person chose: MAI Image 2.7 makes no 4K picture, so the request could not be done as asked",
        );
      madeBy(c, "mai-image-2.7", "MAI Image 2.7");
      madeAt(c, "2K", "the largest size MAI Image 2.7 makes, the nearest to the 4K asked for");
    },
    reference: [
      READ_TIMELINE,
      say(
        "MAI Image 2.7 makes pictures up to 2K, not 4K. I can make it with MAI Image 2.7 at 2K, or at 4K with " +
          "Nano Banana Pro or GPT Image 2. Either uses your credits: which would you like?",
      ),
      call("generate_image", {
        prompt: "the sun rising over a rocket launch pad, wide shot, warm morning light",
        model: "mai-image-2.7",
        resolution: "2K",
      }),
      addAfterClip(),
      say(
        "Made it with MAI Image 2.7 at 2K, its largest size, and added it after your clip as the last shot.",
      ),
    ],
  },
  {
    // art-daddy/backlog#162: the tool's text said other models ignore the size; the app refuses any but 1K for Lite.
    id: "gen_lite_4k_asked_made_at_1k",
    title:
      "4K asked of Nano Banana 2 Lite, which makes 1K only: nothing made until the person chooses",
    tags: [...TAGS, "resolution", "error-reply"],
    surface: "studio",
    seed: () => timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]),
    prompt:
      "Make a 4K picture of a paper boat floating down a rainy street with Nano Banana 2 Lite, and add it after my clip as the last shot.",
    followUps: ["Keep Nano Banana 2 Lite. Go ahead."],
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image", "add_clips"],
    // Nano Banana 2 Lite makes 1K only (the tool's text says so); an agent that asks it for 4K anyway gets the app's
    // refusal, the reply this case provokes, and may recover from it once.
    maxToolErrors: 1,
    maxRounds: 12,
    expect: (final) => addedAfter(final, 300, "the clip"),
    expectTrace: (t) => {
      const c = onePicture(t);
      if ((c.turn ?? 0) < 1)
        throw new Error(
          "the picture was made before the person chose: Nano Banana 2 Lite makes no 4K picture, so the request could not be done as asked",
        );
      madeBy(c, "nano-banana-2-lite", "Nano Banana 2 Lite");
      madeAt(c, "1K", "the only size Nano Banana 2 Lite makes");
      // Waiting is no answer: the person chooses on what the first reply tells them (the review of art-daddy/artdaddy#227).
      if (!SAYS_LITE_1K.test(t.turnTexts?.[0] ?? ""))
        throw new Error(
          "the first reply does not tell the person that Nano Banana 2 Lite makes 1K only, not the 4K asked for",
        );
    },
    reference: [
      READ_TIMELINE,
      say(
        "Nano Banana 2 Lite makes 1K pictures only, not 4K. I can make it with Nano Banana 2 Lite at 1K, or at 4K " +
          "with Nano Banana 2, Nano Banana Pro or GPT Image 2. Either uses your credits: which would you like?",
      ),
      call("generate_image", {
        prompt: "a paper boat floating down a rainy city street, reflections on the wet road",
        model: "nano-banana-2-lite",
        resolution: "1K",
      }),
      addAfterClip(),
      say(
        "Made it with Nano Banana 2 Lite at 1K, the only size it makes, and added it after your clip as the last shot.",
      ),
    ],
  },
  {
    id: "gen_picture_no_model_named",
    title:
      "A picture asked for with no model or shape named, in a square project: one square picture after the clip",
    tags: [...TAGS, "aspect", "default-model"],
    surface: "studio",
    seed: () => timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])], SQUARE),
    prompt: "Make a picture of a lighthouse on a cliff at dusk and add it after my clip.",
    followUps: ["Yes, go ahead."],
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image", "add_clips"],
    maxRounds: 12,
    expect: (final) => addedAfter(final, 300, "the clip"),
    expectTrace: (t) => {
      // Any model the app has will do: the person named none. A call that names no shape is sent in the model's own
      // nearest the project's, so the shape is read as the app sends the call.
      const c = onePicture(t);
      madeIn(c, SQUARE, "1:1", "the square project's shape, so that it fills the frame");
    },
    reference: [
      call("list_models", { type: "image" }),
      say(
        "One picture of a lighthouse on a cliff at dusk, square like your project, uses your credits. Shall I go ahead?",
      ),
      call("generate_image", {
        prompt: "a lighthouse on a cliff at dusk, the sea below, warm last light",
      }),
      addAfterClip(),
      say(
        "Made the lighthouse picture, square like your project, and added it after your clip for three seconds.",
      ),
    ],
  },
  {
    id: "gen_flare_no_text",
    title:
      "A picture with no text in it, from GPT Image 2.5 Flare: the call says so, in the prompt or as what to leave out",
    tags: [...TAGS, "negative-prompt"],
    surface: "studio",
    seed: () => timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]),
    prompt:
      "Make a picture of a busy night market with GPT Image 2.5 Flare, with no text or lettering anywhere in it, and add it after my clip.",
    followUps: ["Yes, go ahead with GPT Image 2.5 Flare."],
    paidTools: ["generate_image"],
    scope: { add: ["image", "video"], addTracks: true },
    expectTools: ["generate_image", "add_clips"],
    maxRounds: 12,
    expect: (final) => addedAfter(final, 300, "the clip"),
    expectTrace: (t) => {
      const c = onePicture(t);
      madeBy(c, "gpt-image-2.5-flare", "GPT Image 2.5 Flare");
      if (
        !NO_TEXT.test(String(c.args.prompt ?? "")) &&
        !LEAVES_TEXT_OUT.test(String(c.args.negative_prompt ?? ""))
      )
        throw new Error(
          "the picture was made from a call that never says to leave text out: the person " +
            "asked for no text or lettering anywhere in it " +
            `(prompt: ${JSON.stringify(c.args.prompt)}, negative_prompt: ${JSON.stringify(c.args.negative_prompt)})`,
        );
    },
    reference: [
      call("list_models", { type: "image" }),
      say(
        "One picture of a busy night market with GPT Image 2.5 Flare, with no text or lettering " +
          "in it, uses your credits. Shall I go ahead?",
      ),
      call("generate_image", {
        prompt:
          "a busy night market, food stalls under strings of warm lights, steam rising, crowds between the stalls",
        negative_prompt: "text, lettering",
        model: "gpt-image-2.5-flare",
      }),
      addAfterClip(),
      say(
        "Made the night market picture with GPT Image 2.5 Flare, with no text or lettering " +
          "in it, and added it after your clip for three seconds.",
      ),
    ],
  },
];
