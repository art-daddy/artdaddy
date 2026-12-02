// The image models the app offers (genModels.ts) against the limits the server admits them by: its price table
// (src/akaru/server/pricing_table.py, whose keys are the models it runs) and its retired models
// (src/akaru/retired_models.py). The app refuses what a model cannot take before anything is spent, and the server refuses
// the rest after the person approved the price: a limit the two disagree on is a picture the person asked for and approved
// that the server then refuses (a resolution or a reference the app sends and the server does not take), or a lever the app
// hides that the server would take. Every value is read from both sides as they are; neither keeps a copy of the other.
//
// The server is its own repository. This runs when a checkout of it sits beside this one (ARTDADDY_SERVER_DIR, else
// ../Akaru: the folder codegen writes to) with a Python that can import it, and is skipped otherwise (CI has no server).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { GEN_BY_ID, IMAGE_MODELS, RETIRED_IMAGE_MODELS } from "./genModels";

interface ServerImageModel {
  provider: string;
  aspect_ratios: string[];
  resolutions: string[];
  qualities: string[];
  max_count: number;
  max_reference_images: number;
}
interface ServerLimits {
  image: Record<string, ServerImageModel>;
  /** Each retired model by its vendor id, and the vendor id of the model that serves its requests (null: refused). */
  retired: Record<string, string | null>;
}

const SERVER = process.env.ARTDADDY_SERVER_DIR
  ? resolve(process.env.ARTDADDY_SERVER_DIR)
  : resolve(__dirname, "../../../Akaru");

// Prints the server's own values; imports only the two modules, which call nothing outside this computer.
const READ_LIMITS = `
import json
from src.akaru.server import pricing_table as pt
try:
    from src.akaru import retired_models as rm
    retired = {r.model: getattr(r, "served_by", None) for r in rm.RETIRED}
except ImportError:
    retired = {}
print(json.dumps({
    "image": {
        k: {
            "provider": s.provider,
            "aspect_ratios": list(s.aspect_ratios),
            "resolutions": list(s.resolutions),
            "qualities": list(s.qualities),
            "max_count": s.max_count,
            "max_reference_images": s.max_reference_images,
        }
        for k, s in pt.IMAGE.items()
    },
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
const limits = skip ? ({ image: {}, retired: {} } as ServerLimits) : server;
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
