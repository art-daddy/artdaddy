// The whole-frame preview <-> export parity cases (art-daddy/backlog#83), described once for the
// three places that use them: the generator that writes the media and the references
// (scripts/genParityFixtures.ts), the smoke lane that holds the EXPORT to the references
// (src/preview/parity.smoke.e2e.ts) and the browser lane that holds the PREVIEW to the same
// references (e2e/ui/parity.spec.ts, through preview-probe-parity.html). Dev only.
//
// One frozen answer, held from both sides, as the rotation fixtures are: a reference is a frame of
// the REAL export (ffmpeg's decode of the exported file), pooled into block means
// (src/test/frameParity.ts) so it stays small and drops the sub-pixel detail neither painter
// promises. Never drawn by hand and never regenerated to make a test pass.
import type { Clip, Timeline, Track } from "../timeline/model";

/** Where the media and the references live (served by the browser lane's dev server too). */
export const PARITY_DIR = "e2e/ui/fixtures/parity";

/** The project every case is drawn in: 16:9 like most projects, small enough to keep the lanes fast
 *  while a default-size caption (6% of the height, 22 px) is still a readable line. */
export const PARITY_CANVAS = { width: 640, height: 360, fps: 30 } as const;

/** A reference holds the mean of every BLOCK x BLOCK square of the frame: 160 x 90 for the canvas. */
export const PARITY_BLOCK = 4;

/** The media every case is built from, made by the shipped ffmpeg (scripts/genParityFixtures.ts). */
export const PARITY_MEDIA = {
  /** 320x180 H.264 (High, tagged BT.709), 60 frames at 30 fps: four flat quadrants (one a grey ramp)
   *  and a white bar that moves 4 px a frame, so a frame shown at the wrong time is a different
   *  picture. */
  clipA: "clip_a.mp4",
  /** 320x180 H.264, 60 frames: six coloured stripes and a dark bar moving down 2 px a frame. */
  clipB: "clip_b.mp4",
  /** 640x360 H.264 (the canvas size, so neither painter scales it), 60 frames: fine grey stripes,
   *  4 px wide, and nothing moves. A filter meant to leave a sharp, still picture alone shows
   *  plainly whether it does. */
  detail: "detail.mp4",
  /** 400x300 (4:3) PNG: a diagonal split, an orange disc and a light border. */
  still: "still.png",
  /** 640x120 PNG with transparency, a lower-third banner: a half-transparent white bar with a solid
   *  yellow tab at its left end. */
  banner: "banner.png",
} as const;
export type ParityMedia = keyof typeof PARITY_MEDIA;

/** How a case names its media: a library id in the export, the file's own name in the preview. */
export type MediaRef = (media: ParityMedia) => string;

export interface ParityCase {
  name: string;
  /** What a person does that this case stands for. */
  what: string;
  /** The project frames compared (a reference each). */
  frames: readonly number[];
  timeline(ref: MediaRef): Timeline;
  /** A KNOWN mismatch from the preview hub's table: the preview is expected NOT to match the
   *  export here, and its test is an expected failure that goes red the day the preview matches. */
  known?: string;
  /** The picture depends on the platform (a system font): the reference was made here, and both
   *  halves hold it on this platform only. */
  platform?: NodeJS.Platform;
  /** The EXPORT's picture depends on the processor (ffmpeg draws its noise another way on arm64):
   *  the reference was made on this architecture, and the export half holds it there only. */
  exportArch?: NodeJS.Architecture;
  /** A mismatch found in one browser engine only (the engine Playwright names): the preview test
   *  is an expected failure in that engine and a plain test in the others. */
  knownIn?: Partial<Record<"chromium" | "webkit", string>>;
  /** The known mismatch is that the preview never draws this frame at all: its test expects the
   *  draw itself to fail, where any other case's undrawn picture fails for real. */
  undrawn?: boolean;
}

/** The reference file of one compared frame, relative to PARITY_DIR. */
export const referenceName = (name: string, frame: number): string => `ref/${name}@${frame}.png`;

type Extra = Partial<Clip> & Record<string, unknown>;

function video(
  id: string,
  media: ParityMedia,
  ref: MediaRef,
  at: [number, number],
  extra: Extra = {},
) {
  const [tin, tout] = at;
  const sourceIn = typeof extra.source_in === "number" ? extra.source_in : 0;
  return {
    id,
    kind: "video" as const,
    media_ref: ref(media),
    source_in: sourceIn,
    source_out: sourceIn + (tout - tin),
    timeline_in: tin,
    timeline_out: tout,
    ...extra,
  };
}

function image(
  id: string,
  media: ParityMedia,
  ref: MediaRef,
  at: [number, number],
  extra: Extra = {},
) {
  return {
    id,
    kind: "image" as const,
    media_ref: ref(media),
    timeline_in: at[0],
    timeline_out: at[1],
    ...extra,
  };
}

function text(id: string, at: [number, number], extra: Extra): Clip {
  return { id, kind: "text", timeline_in: at[0], timeline_out: at[1], ...extra } as Clip;
}

const track = (id: string, kind: Track["kind"], z: number, clips: unknown[]): Track =>
  ({ id, kind, z, clips }) as Track;

const timeline = (...tracks: Track[]): Timeline => ({
  units: "frames",
  canvas: { ...PARITY_CANVAS },
  tracks,
});

/** A box on the canvas: centre and size as fractions of it (the model's transform). */
const box = (x: number, y: number, w: number, h = w) => ({
  transform: { position: { x, y }, scale_x: w, scale_y: h },
});

/** A clip (clip_a unless named) over the whole canvas, carrying `extra`: the base of most look
 *  cases. */
const lookCase = (
  name: string,
  what: string,
  extra: Extra,
  known?: string,
  frames: readonly number[] = [15],
  media: ParityMedia = "clipA",
): ParityCase => ({
  name,
  what,
  frames,
  known,
  timeline: (ref) => timeline(track("v1", "video", 0, [video("a", media, ref, [0, 30], extra)])),
});

/** Found by this suite on 26 Nov 2026 and not in the hub's table: reported to the scrum master with
 *  the two frames, and held here as expected failures like the table's rows. */
const FOUND = "found 26 Nov, not in the hub table";

/** The caption add_captions writes for one spoken line: a run per word, timed in seconds from the
 *  card's start, centred 90% down the frame, in the default look. */
function caption(id: string, words: string[], at: [number, number], extra: Extra = {}): Clip {
  return text(id, at, {
    content: words.map((w, i) => ({ text: w, t_in: i * 0.1, t_out: (i + 1) * 0.1 })),
    caption_group: "cap_parity",
    transform: { position: { x: 0.5, y: 0.9 } },
    ...extra,
  });
}

/** What people use most, drawn as both painters should draw it. */
export const PARITY_CASES: readonly ParityCase[] = [
  {
    name: "plain",
    what: "a video clip over the whole canvas, at two moments (the bar moves between them)",
    frames: [10, 40],
    timeline: (ref) => timeline(track("v1", "video", 0, [video("a", "clipA", ref, [0, 60])])),
  },
  {
    name: "still",
    what: "a 4:3 photo on a 16:9 canvas: fitted inside, with bars at the sides",
    frames: [15],
    timeline: (ref) => timeline(track("v1", "video", 0, [image("s", "still", ref, [0, 30])])),
  },
  {
    name: "fit-crop",
    what: "a cropped, mirrored clip filling a box (cover), and a photo fitted inside a tall box",
    frames: [12],
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("b", "clipB", ref, [0, 30])]),
        track("v2", "video", 1, [
          video("a", "clipA", ref, [0, 30], {
            fit: "cover",
            crop: { left: 0.1, right: 0.25, top: 0.05, bottom: 0.15 },
            flip: { h: true },
            ...box(0.3, 0.33, 0.45, 0.5),
          }),
        ]),
        track("v3", "video", 2, [
          image("s", "still", ref, [0, 30], { fit: "contain", ...box(0.84, 0.5, 0.25, 0.8) }),
        ]),
      ),
  },
  {
    name: "text-caption",
    what: "a title and a spoken-word caption over a clip",
    frames: [20],
    knownIn: {
      webkit: `${FOUND}: WebKit sets canvas text with textBaseline "middle" about 0.1 em lower than Chromium (5 px at 44 px in Poppins), so the preview draws the title lower than the export; on macOS the caption also comes out heavier`,
    },
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        track("t1", "text", 1, [
          text("title", [0, 30], {
            text: "Parity check",
            style: { font: "Poppins", size: 44, color: "#FFFFFF" },
            transform: { position: { x: 0.5, y: 0.2 } },
          }),
        ]),
        track("captions", "text", 2, [
          caption("cap", ["what", "you", "see", "is", "what", "you", "get"], [0, 30]),
        ]),
      ),
  },
  {
    name: "opacity",
    what: "a half-transparent clip in a box over another clip",
    frames: [15],
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        track("v2", "video", 1, [
          video("b", "clipB", ref, [0, 30], { opacity: 0.5, ...box(0.4, 0.45, 0.55) }),
        ]),
      ),
  },
  {
    // art-daddy/backlog#467: the agent often writes word-by-word captions as one run. The references are frames of the
    // export of the same words written one run per word (what add_captions writes), made at client staging a3b4351e
    // before a run was split into words: one word, two, then all three, a third of the caption each. Before the split
    // the export and the preview both drew the whole line at frames 10 and 30. (With an outline or a box the export
    // still equals these words' export, but the painters' outlines and boxes differ beyond the tolerance even with every
    // word shown, so a styled reveal is not held here.)
    name: "word-reveal-one-run",
    what: "a word-by-word caption written as one run (the word-reveal preset), at each of its three words",
    frames: [10, 30, 50],
    knownIn: {
      webkit:
        'row 18 (art-daddy/backlog#120): WebKit sets canvas text with textBaseline "middle" about 0.1 em lower than Chromium, so the preview draws the caption lower than the export',
    },
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 60])]),
        track("captions", "text", 1, [
          text("cap", [0, 60], {
            content: [{ text: "like and subscribe" }],
            animation: { preset: "word-reveal" },
            style: { size: 44 },
            transform: { position: { x: 0.5, y: 0.85 } },
          }),
        ]),
      ),
  },
  {
    name: "crossfade",
    what: "a crossfade between two clips, a quarter, half and three quarters of the way",
    frames: [40, 45, 50],
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [
          video("a", "clipA", ref, [0, 45]),
          video("b", "clipB", ref, [45, 90], {
            transition_in: { kind: "crossfade", duration: 20 },
          }),
        ]),
      ),
  },
  lookCase("grade-exposure", "an exposure grade (a grade the preview draws)", {
    color: { exposure: 0.6 },
  }),
  // The hub lists these as approximations (rows 3 and 5); measured on 26 Nov they sit inside the
  // tolerance on these pictures, so they are held like any other look.
  lookCase("grade-levels", "levels: lifted blacks and dimmed whites (approximated, row 3)", {
    color: { blacks: 0.4, whites: -0.4 },
  }),
  lookCase("blur", "blur (a shader blur against gblur, row 5)", {
    effects: [{ type: "blur", params: { radius: 6 } }],
  }),
  lookCase("sharpen", "sharpen (a shader unsharp against unsharp 5x5, row 5)", {
    effects: [{ type: "sharpen", params: { sharpness: 1.5 } }],
  }),
];

/** The preview hub's "Known mismatches", each as the case that shows it. Their preview test is an
 *  expected failure; the export half is held to its reference like any other case. */
export const KNOWN_MISMATCH_CASES: readonly ParityCase[] = [
  lookCase(
    "custom-filter",
    "a raw ffmpeg filter (custom effect)",
    { effects: [{ type: "custom", params: { expr: "negate" } }] },
    "row 1: a filter string has no WebGL path; the preview draws the clip as if it had none",
  ),
  lookCase(
    "wheels",
    "colour wheels: a cool push in the shadows, a warm push in the highlights",
    { color: { shadowsHue: 210, shadowsAmount: 0.8, highsHue: 30, highsAmount: 0.8 } },
    "row 2: the colour wheels are not in the preview's shader",
  ),
  lookCase(
    "vibrance",
    "vibrance",
    { color: { vibrance: 1.5 } },
    "row 2: vibrance is not in the preview's shader",
  ),
  lookCase(
    "grade-primaries",
    "brightness, contrast and saturation",
    { color: { brightness: 0.06, contrast: 1.2, saturation: 1.35 } },
    `${FOUND}: the preview grades in RGB, ffmpeg's eq in YUV; saturated colours come out stronger in the preview`,
  ),
  {
    name: "alpha-png",
    what: "a lower-third banner whose PNG is half transparent, at its own size",
    frames: [15],
    known: `${FOUND}: the preview darkens a half-transparent pixel twice (its bitmap is premultiplied, the shader reads it as straight alpha)`,
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        // 640x120 across the bottom third: drawn 1:1, so no scaler stands between the two painters.
        track("v2", "video", 1, [
          image("l", "banner", ref, [0, 30], box(0.5, 300 / 360, 1, 120 / 360)),
        ]),
      ),
  },
  {
    name: "blend",
    what: "a photo blended with screen and a clip blended with multiply over a clip",
    frames: [15],
    known: `row 6 and ${FOUND}: the export blends screen and multiply per YUV plane (magenta and green casts); the preview follows the formulas`,
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        track("v2", "video", 1, [
          image("s", "still", ref, [0, 30], { blend: "screen", ...box(0.28, 0.5, 0.45) }),
        ]),
        track("v3", "video", 2, [
          video("b", "clipB", ref, [0, 30], { blend: "multiply", ...box(0.72, 0.5, 0.45) }),
        ]),
      ),
  },
  lookCase(
    "temperature",
    "white balance temperature",
    { color: { temperature: 3200 } },
    "row 3: temperature is a fixed RGB gain in the preview, colortemperature in the export",
  ),
  lookCase(
    "tint",
    "white balance tint",
    { color: { tint: 0.6 } },
    "row 3: tint is a green gain in the preview, colorbalance in the export",
  ),
  lookCase(
    "highlights-shadows",
    "highlights pulled down, shadows lifted",
    { color: { highlights: -0.8, shadows: 0.8 } },
    "row 3: highlights and shadows are a smoothstep lift in the preview, a curve in the export",
  ),
  lookCase(
    "curves",
    "an S-curve for contrast",
    {
      color: {
        masterCurve: [
          [0, 0.05],
          [0.4, 0.15],
          [0.6, 0.85],
          [1, 0.95],
        ],
      },
    },
    "row 3: the preview joins the curve's points with straight lines (a 256-step ramp); ffmpeg's curves draws a smooth spline through them",
  ),
  lookCase(
    "motion-blur",
    "motion blur on a clip whose fine stripes stand still",
    { effects: [{ type: "motion", params: { frames: 8 } }] },
    "row 4: the export averages earlier frames (tmix), so what stands still stays sharp; a stateless draw smears the whole picture sideways",
    [15],
    "detail",
  ),
  lookCase(
    "denoise",
    "strong denoise on fine, sharp stripes",
    { effects: [{ type: "denoise", params: { strength: 20 } }] },
    "row 4: hqdn3d in the export leaves clean edges; the preview's stand-in blurs them",
    [15],
    "detail",
  ),
  {
    ...lookCase(
      "held-frame",
      "a clip of a still scene, paused on a frame its decoder holds back (a P-frame after three B-frames)",
      {},
      `${FOUND}: paused there, the preview never gets the frame (it feeds the decoder 4 samples past the playhead, too few to push a frame held for reordering out); the export shows it`,
      [20],
      "detail",
    ),
    undrawn: true,
  },
  lookCase(
    "glow",
    "glow",
    { glow: 60 },
    "row 5: an additive ring bloom in the preview, a bloom sub-graph in the export",
  ),
  lookCase(
    "clarity",
    "clarity and dehaze",
    { effects: [{ type: "clarity", params: { clarity: 0.8, dehaze: 0.8 } }] },
    "row 5: wide shader unsharp and contrast in the preview, unsharp 7x7 and eq in the export",
  ),
  {
    ...lookCase(
      "grain",
      "film grain",
      { effects: [{ type: "grain", params: { grain: 40 } }] },
      "row 5: hash noise in the preview, ffmpeg's noise filter in the export",
    ),
    // macos-15 (arm64) exported this 4.9 levels apart from the x64 reference, max 32 (26 Nov).
    exportArch: "x64",
  },
  lookCase(
    "vignette",
    "vignette",
    { effects: [{ type: "vignette", params: { vignette: 0.8 } }] },
    "row 5: a smoothstep falloff over the clip in the preview, ffmpeg's vignette in the export",
  ),
  {
    name: "blend-overlay",
    what: "a photo blended with overlay over a clip",
    frames: [15],
    known:
      "row 6: fixed-function blending cannot express overlay, so the preview draws it as normal",
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        track("v2", "video", 1, [image("s", "still", ref, [0, 30], { blend: "overlay" })]),
      ),
  },
  {
    name: "past-end-transition",
    what: "a clip placed past the end of its file, crossfading into the next clip",
    frames: [66],
    known:
      "row 9: at an outgoing transition the export holds the file's last frame (tpad), the preview shows nothing",
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [
          // clip_a has 60 frames; this clip asks for 70.
          video("a", "clipA", ref, [0, 70]),
          video("b", "clipB", ref, [70, 100], {
            transition_in: { kind: "crossfade", duration: 20 },
          }),
        ]),
      ),
  },
  {
    name: "two-line-caption",
    what: "a caption of two lines",
    frames: [15],
    known:
      "row 10: the preview spaces lines 1.25 em apart, libass one cell (about 1.76 em in Poppins)",
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        track("t1", "text", 1, [
          text("lines", [0, 30], {
            text: "the first line\nand the second",
            style: { font: "Poppins", size: 36, color: "#FFFFFF" },
            transform: { position: { x: 0.5, y: 0.5 } },
          }),
        ]),
      ),
  },
  {
    name: "run-style",
    what: "a caption with one word in another colour",
    frames: [15],
    known: "row 11: the preview draws a caption's runs as one line in the base style",
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        track("captions", "text", 1, [
          caption("cap", ["only", "this", "word", "is", "red"], [0, 30], {
            content: [
              { text: "only" },
              { text: "THIS", style: { color: "#FF2020" } },
              { text: "word" },
              { text: "is" },
              { text: "red" },
            ],
            style: { size: 40 },
          }),
        ]),
      ),
  },
  {
    name: "raw-ass",
    what: "a title restyled with a raw ASS override",
    frames: [15],
    known: "row 11: the preview ignores raw_ass and draws the clip's own text in its style",
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        track("t1", "text", 1, [
          text("title", [0, 30], {
            text: "Parity check",
            raw_ass: "{\\c&H2020FF&\\fs60}Parity check",
            style: { font: "Poppins", size: 44, color: "#FFFFFF" },
            transform: { position: { x: 0.5, y: 0.5 } },
          }),
        ]),
      ),
  },
  {
    name: "fallback-face",
    what: "Chinese, which none of the bundled faces covers",
    frames: [15],
    known:
      "row 12: a glyph no bundled face has falls back to the webview's face in the preview and to libass's system face in the export",
    // Both fallbacks are the platform's: the reference is the Windows export, held on Windows only.
    platform: "win32",
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        track("t1", "text", 1, [
          text("title", [0, 30], {
            text: "你好世界，欢迎回来",
            style: { size: 44, color: "#FFFFFF" },
            transform: { position: { x: 0.5, y: 0.5 } },
          }),
        ]),
      ),
  },
  // art-daddy/backlog#276: a photo that turns while it zooms (Rotate and Scale keyframes, Fit cover) and fades in, over a
  // clip, late in the fade and after it. Its references were written from the export of the code before that fix
  // (client staging b1281cb8, the turn's scale2ref route), so the export half also holds that the fix left the picture as
  // it was. Inside the picture's unturned box the two painters agree (e2e/ui/export/turningPhoto.spec.ts holds that).
  // Outside it they differ (found 1 Dec 2026 by the QA of art-daddy/artdaddy#68): the preview's scissor, made for ffmpeg's
  // rotate ow=iw:oh=ih, cuts the turned corners off, while the export's rotate is the diagonal's size and keeps them; the
  // hub's row 15 says both painters cut it.
  {
    name: "turning-zoom",
    what: "a photo that turns and zooms while it fades in, over a clip (Rotate and Scale keyframes, Fit cover)",
    frames: [16, 24],
    known:
      "art-daddy/backlog#300: The preview cuts a turned picture off at its unturned box, while the export keeps the whole turned picture",
    // macos-15 (arm64) exported frame 16 1.91 levels apart from the x64 reference, max 28 at a turned edge (1 Dec).
    exportArch: "x64",
    timeline: (ref) =>
      timeline(
        track("v1", "video", 0, [video("a", "clipA", ref, [0, 30])]),
        track("v2", "video", 1, [
          image("s", "still", ref, [0, 30], {
            fit: "cover",
            fade: { in: 20 },
            rotate: [
              { t: 0, v: 0 },
              { t: 29, v: 24 },
            ],
            transform: {
              position: { x: 0.5, y: 0.5 },
              scale: [
                { t: 0, v: 0.5 },
                { t: 29, v: 0.8 },
              ],
            },
          }),
        ]),
      ),
  },
];

export const ALL_PARITY_CASES: readonly ParityCase[] = [...PARITY_CASES, ...KNOWN_MISMATCH_CASES];

/** art-daddy/backlog#467: a reveal (a word-by-word caption) and, at some of its frames, a still caption of exactly what
 *  the export's step draws then. Each painter must draw the reveal as it draws that still caption: the export's steps
 *  are held to the stills' in renderPlan.wordReveal.test.ts, the preview's pictures in the browser lane
 *  (e2e/ui/parity.spec.ts). There the preview is compared with itself, so the two painters' own differences (the
 *  hub's rows) do not enter. */
export interface RevealCase {
  name: string;
  what: string;
  /** The frame, holding one caption with these fields. */
  timeline(clip: Extra): Timeline;
  /** The reveal's own fields. */
  reveal: Extra;
  /** A frame, and the fields of the still caption the reveal draws as then. */
  stills: ReadonlyArray<readonly [number, Extra]>;
}

/** One caption, frames 0 to 180, set left and from the top in a frame of `width` x 480, so a line of a reveal starts
 *  where the same line of a still caption does. */
const revealFrame =
  (width: number, size: number) =>
  (clip: Extra): Timeline => ({
    units: "frames",
    canvas: { width, height: 480, fps: 30 },
    tracks: [
      track("captions", "text", 0, [
        text("cap", [0, 180], {
          style: { size, align: "left", anchor_v: "top" },
          transform: { position: { x: 0.5, y: 0.1 } },
          ...clip,
        }),
      ]),
    ],
  });

const still = (lines: string[]): Extra => ({ text: lines.join("\n") });

export const REVEAL_CASES: readonly RevealCase[] = [
  {
    // Japanese written with spaces, as one run: the frame is narrow enough to wrap it onto four lines, and a space
    // that ends a line rides on that line's last word. Round 1 of #467 drew each line after the first a character or
    // two of the next word early in the preview (at frame 75 "京都 横" where the export shows "京都").
    name: "wrapped-japanese",
    what: "a word-by-word caption in Japanese written with spaces, wrapped onto four lines, at each of its words",
    timeline: revealFrame(320, 60),
    reveal: {
      content: [{ text: "東京 大阪 京都 横浜 神戸 名古屋" }],
      animation: { build: "word-by-word" },
    },
    stills: [
      [15, still(["東京"])],
      [45, still(["東京 大阪"])],
      [75, still(["東京 大阪", "京都"])],
      [105, still(["東京 大阪", "京都 横浜"])],
      [135, still(["東京 大阪", "京都 横浜", "神戸"])],
      [165, still(["東京 大阪", "京都 横浜", "神戸", "名古屋"])],
    ],
  },
  {
    // One run in its own colour (art-daddy/backlog#480): the export reveals it a word at a time, each word in the run's
    // colour, and the preview reveals the same words (it draws them in the caption's colour, the hub's row 11, as it
    // draws the still captions: the two are compared for which words show). Round 2 of #467 drew it whole in both.
    name: "styled-one-run",
    what: "a word-by-word caption written as one run in its own colour, at each of its words",
    timeline: revealFrame(640, 40),
    reveal: {
      content: [{ text: "Like and subscribe", style: { color: "#ff0000" } }],
      animation: { build: "word-by-word" },
    },
    stills: [
      [15, { content: [{ text: "Like", style: { color: "#ff0000" } }] }],
      [75, { content: [{ text: "Like and", style: { color: "#ff0000" } }] }],
      [165, { content: [{ text: "Like and subscribe", style: { color: "#ff0000" } }] }],
    ],
  },
  {
    // Two runs in looks of their own (#480): each run's words come on one at a time. Before, the preview revealed a run
    // at a time (both words of the first run at frame 30, where the export's step shows one) and the export drew the
    // whole line throughout.
    name: "styled-runs",
    what: "a word-by-word caption of two runs in their own colours, two words each, at each of its words",
    timeline: revealFrame(640, 40),
    reveal: {
      content: [
        { text: "Like and", style: { color: "#ff2020" } },
        { text: "subscribe now", style: { color: "#20ff20", bold: true } },
      ],
      animation: { build: "word-by-word" },
    },
    stills: [
      [30, { content: [{ text: "Like", style: { color: "#ff2020" } }] }],
      [60, { content: [{ text: "Like and", style: { color: "#ff2020" } }] }],
      [
        100,
        {
          content: [
            { text: "Like and", style: { color: "#ff2020" } },
            { text: "subscribe", style: { color: "#20ff20", bold: true } },
          ],
        },
      ],
      [
        170,
        {
          content: [
            { text: "Like and", style: { color: "#ff2020" } },
            { text: "subscribe now", style: { color: "#20ff20", bold: true } },
          ],
        },
      ],
    ],
  },
  {
    // A hero word, as add_captions writes one (#480): a run per word, one of them the hero. The export now reveals it
    // at its time in the emphasis colour (it drew the whole line before). The preview draws a reveal's words in the
    // emphasis colour (row 11), so the stills are drawn in it too: compared for which words show, not for colour.
    name: "hero-word",
    what: "a word-by-word caption written a run per word with a hero word, at each of its words",
    timeline: revealFrame(640, 40),
    reveal: {
      content: [{ text: "Like" }, { text: "and", emphasis: true }, { text: "subscribe" }],
      animation: { build: "word-by-word", emphasis: { kind: "color", color: "#ffd400" } },
    },
    stills: (
      [
        [15, "Like"],
        [75, "Like and"],
        [165, "Like and subscribe"],
      ] as const
    ).map(([frame, words]): readonly [number, Extra] => [
      frame,
      { text: words, style: { size: 40, align: "left", anchor_v: "top", color: "#ffd400" } },
    ]),
  },
];
