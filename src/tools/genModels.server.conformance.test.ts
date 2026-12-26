// The image, video and voice models the app offers (genModels.ts) against the limits the server admits them by: its price table
// (src/akaru/server/pricing_table.py, whose keys are the models it runs), its retired models (src/akaru/retired_models.py)
// and its own check of the request (src/akaru/server/ai_pricing.py). The app refuses what a model cannot take before anything is
// spent, or writes it into the prompt (what to leave out, on a model without a field for it), and the server refuses the rest
// after the person approved the price: a limit the two disagree on is a picture the person asked for and approved that the
// server then refuses (a resolution or a reference the app sends and the server does not take), or a lever the app hides that
// the server would take. Every value is read from both sides as they are; neither keeps a copy of the other.
//
// The server is its own repository. This runs when a checkout of it sits beside this one (ARTDADDY_SERVER_DIR, else
// ../Akaru: the folder codegen writes to) with a Python that can import it, and is skipped otherwise (CI has no server).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  GEN_BY_ID,
  IMAGE_MODELS,
  RETIRED_IMAGE_MODELS,
  resolveTtsBackend,
  TTS_MODELS,
  VIDEO_MODELS,
} from "./genModels";

interface ServerImageModel {
  provider: string;
  aspect_ratios: string[];
  resolutions: string[];
  qualities: string[];
  max_count: number;
  max_reference_images: number;
  /** Whether the server's own request check refuses a call that carries the `negative_prompt` field. */
  refuses_negative_prompt: boolean;
}
/** A video model the server prices, and which of a few calls the app may send it the server refuses (`refused`, by name:
 *  `silent`, `negative_prompt`, `frames_<seconds>`, `references_<count>`), from the server's own request check. */
interface ServerVideoModel {
  provider: string;
  aspect_ratios: string[];
  resolutions: string[];
  durations: number[];
  refused: string[];
}
interface ServerLimits {
  image: Record<string, ServerImageModel>;
  video: Record<string, ServerVideoModel>;
  /** The voice models the server prices, by vendor id. */
  tts: string[];
  /** Each retired model by its vendor id, and the vendor id of the model that serves its requests (null: refused). */
  retired: Record<string, string | null>;
}

const SERVER = process.env.ARTDADDY_SERVER_DIR
  ? resolve(process.env.ARTDADDY_SERVER_DIR)
  : resolve(__dirname, "../../../Akaru");

/** The most reference pictures the app sends with a video, on any model. */
const MOST_REFERENCES = Math.max(...VIDEO_MODELS.map((m) => m.max_reference_images ?? 0));

// Prints the server's own values; imports only the three modules, which call nothing outside this computer. A call is put
// through the server's own request check (ai_pricing.validate_and_clamp), the one that refuses it after the person approved.
const READ_LIMITS = `
import json
from src.akaru.server import pricing_table as pt
try:
    from src.akaru import retired_models as rm
    retired = {r.model: getattr(r, "served_by", None) for r in rm.RETIRED}
except ImportError:
    retired = {}
from src.akaru.server import ai_pricing as ap

def refuses(tool, k, s, extra):
    try:
        ap.validate_and_clamp(tool, {"provider": s.provider, "backend_id": k, "prompt": "a van", **extra})
    except ap.ProxyRejected:
        return True
    return False

def refused(k, s):
    calls = {
        "silent": {"generate_audio": False},
        "negative_prompt": {"negative_prompt": "shaky"},
    }
    for n in range(1, ${MOST_REFERENCES} + 1):
        calls["references_%d" % n] = {"reference_images": ["vref%d" % i for i in range(n)], "duration": 8}
    for d in s.durations:
        calls["frames_%d" % d] = {"start_frame": "start_frame", "end_frame": "end_frame", "duration": d}
    return [name for name, extra in calls.items() if refuses("generate_video", k, s, extra)]

print(json.dumps({
    "image": {
        k: {
            "provider": s.provider,
            "aspect_ratios": list(s.aspect_ratios),
            "resolutions": list(s.resolutions),
            "qualities": list(s.qualities),
            "max_count": s.max_count,
            "max_reference_images": s.max_reference_images,
            "refuses_negative_prompt": refuses("generate_image", k, s, {"negative_prompt": "shaky"}),
        }
        for k, s in pt.IMAGE.items()
    },
    "video": {
        k: {
            "provider": s.provider,
            "aspect_ratios": list(s.aspect_ratios),
            "resolutions": list(s.resolutions),
            "durations": list(s.durations),
            "refused": refused(k, s),
        }
        for k, s in pt.VIDEO.items()
    },
    "tts": list(pt.TTS.keys()),
    "retired": retired,
}))
`;

/** The server's limits, or why they cannot be read here. */
function readServer(): ServerLimits | string {
  if (!existsSync(join(SERVER, "src/akaru/server/pricing_table.py")))
    return `no server checkout at ${SERVER}`;
  const python = [join(SERVER, ".venv/Scripts/python.exe"), join(SERVER, ".venv/bin/python")].find(
    (path) => existsSync(path),
  );
  const run = spawnSync(python ?? "python", ["-c", READ_LIMITS], {
    cwd: SERVER,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (run.error || run.status !== 0) {
    const why = String(run.error ?? run.stderr).trim();
    // No Python, or one without the server's libraries, cannot answer; anything else is the server's own failure.
    if (
      run.error ||
      run.status === 9009 ||
      /ModuleNotFoundError|No module named|Python was not found/.test(why)
    )
      return `no Python that can import the server at ${SERVER}: ${why.split("\n").at(-1)}`;
    throw new Error(`reading the server's limits at ${SERVER} failed: ${why}`);
  }
  return JSON.parse(run.stdout) as ServerLimits;
}

const server = readServer();
const skip = typeof server === "string";
const limits = skip ? ({ image: {}, video: {}, tts: [], retired: {} } as ServerLimits) : server;
if (skip) console.info(`genModels.server.conformance: skipped, ${server}`);

describe.skipIf(skip)(
  `the image models the app offers, against the server's limits (${SERVER})`,
  () => {
    it.each(IMAGE_MODELS.map((m) => [m.id, m] as const))(
      "%s runs on the server as itself, with the levers and limits the app offers",
      (_id, m) => {
        const row = limits.image[m.backend_id];
        expect(row, `the server does not run ${m.backend_id}`).toBeDefined();
        expect(
          Object.keys(limits.retired),
          `the server has ${m.backend_id} as retired, so it would not run it as itself`,
        ).not.toContain(m.backend_id);
        expect(row.provider, "provider").toBe(m.provider);
        expect(row.max_reference_images, "reference images").toBe(m.max_reference_images);
        // In order: a model's first resolution is the one the app sends when none is asked for.
        expect(row.resolutions, "resolutions").toEqual(m.resolutions ?? []);
        expect([...row.aspect_ratios].sort(), "aspect ratios").toEqual([...m.aspect_ratios].sort());
        expect([...row.qualities].sort(), "qualities").toEqual([...(m.qualities ?? [])].sort());
        expect(row.max_count, "pictures a call").toBe(m.max_images ?? 1);
        // The app sends the field only to a model it says takes one, and writes a line into the prompt for the others.
        if (m.supports_negative_prompt)
          expect(row.refuses_negative_prompt, "the negative_prompt field the app sends").toBe(
            false,
          );
      },
    );

    // An installed older app still sends the retired vendor id, and the server serves it; this app maps the same name before
    // it sends anything (RETIRED_IMAGE_MODELS). Both have to land on one model, or the same request makes different
    // pictures at different prices depending on which app sent it.
    it("serves a retired model with the replacement this app runs for it", () => {
      for (const [gone, by] of Object.entries(RETIRED_IMAGE_MODELS)) {
        const vendorId = Object.keys(limits.retired).find((model) => model.toLowerCase() === gone);
        expect(vendorId, `the server does not know ${gone} as retired`).toBeDefined();
        expect(limits.retired[vendorId!], `what the server runs for ${vendorId}`).toBe(
          GEN_BY_ID[by]?.backend_id,
        );
      }
    });
  },
);

describe.skipIf(skip)(
  `the video models the app offers, against the server's limits (${SERVER})`,
  () => {
    it.each(VIDEO_MODELS.map((m) => [m.id, m] as const))(
      "%s runs on the server as itself, which takes the calls the app sends and refuses the ones it refuses",
      (_id, m) => {
        const row = limits.video[m.backend_id];
        expect(row, `the server does not run ${m.backend_id}`).toBeDefined();
        expect(
          Object.keys(limits.retired),
          `the server has ${m.backend_id} as retired, so it would not run it as itself`,
        ).not.toContain(m.backend_id);
        expect(row.provider, "provider").toBe(m.provider);
        // In order: a call that names no resolution is made, and priced, at the model's first.
        expect(row.resolutions, "resolutions").toEqual(m.resolutions ?? []);
        expect([...row.aspect_ratios].sort(), "aspect ratios").toEqual([...m.aspect_ratios].sort());
        expect(
          (m.durations ?? []).filter((seconds) => !row.durations.includes(seconds)),
          "lengths the app offers that the server does not make",
        ).toEqual([]);
        expect(
          row.refused.includes("silent"),
          "a silent clip, which the app has to refuse first where the server does",
        ).toBe(m.can_be_silent === false);
        expect(
          row.refused.includes("negative_prompt"),
          "the negative_prompt field, which the app sends only where the server takes it",
        ).toBe(!m.supports_negative_prompt);
        // A first and last frame at every length the app offers, and as many references as the app sends (always 8 s).
        if (m.supports_end_frame)
          for (const seconds of m.durations ?? [])
            expect(row.refused, `a first and last frame at ${seconds} s`).not.toContain(
              `frames_${seconds}`,
            );
        if (m.supports_reference_images)
          expect(row.refused, `${m.max_reference_images} reference images`).not.toContain(
            `references_${m.max_reference_images}`,
          );
      },
    );
  },
);

/** The voice each of the app's old voice ids ran before the 3.8 voices, which an installed older app still sends for that choice
 *  (frozen: Google shuts these down on 18 Dec 2026). This app takes the same old ids and runs their replacement itself. */
const VOICE_BEFORE_38: Record<string, string> = {
  "gemini-tts-flash": "gemini-3.1-flash-tts-preview",
  "gemini-tts-flash-2.5": "gemini-2.5-flash-preview-tts",
  "gemini-tts-pro-2.5": "gemini-2.5-pro-preview-tts",
};

describe.skipIf(skip)(`the voice models the app offers, against the server's (${SERVER})`, () => {
  // A voice the server does not price is refused (400) after the person approved the price, on every voice-over.
  it.each(TTS_MODELS.map((m) => [m.id, m.backend_id] as const))(
    "%s runs on the server as itself (%s)",
    (_id, backend) => {
      expect(limits.tts, `the server does not run ${backend}`).toContain(backend);
      expect(
        Object.keys(limits.retired),
        `the server has ${backend} as retired, so it would not run it as itself`,
      ).not.toContain(backend);
    },
  );

  // From Google's shutdown the server serves an older app's call for an old voice with a 3.8 voice; this app sends that
  // voice itself, for the old id and for the old voice's own name. The same choice has to land on the same voice, at the same
  // price, whichever app sent it.
  it("serves an older app's voice with the 3.8 voice this app runs for the same choice", () => {
    for (const [id, before] of Object.entries(VOICE_BEFORE_38)) {
      expect(
        Object.keys(limits.retired),
        `the server does not know ${before} as retired`,
      ).toContain(before);
      expect(limits.retired[before], `what the server runs for ${before}`).toBe(
        resolveTtsBackend(id),
      );
      expect(resolveTtsBackend(before), `what this app runs for ${before}`).toBe(
        limits.retired[before],
      );
    }
  });
});
