// What the generation tools offer every model in their schemas (src/contract/catalog.json), held to what each model in
// genModels.ts lets the tool send. The agent reads the schema, not the table: a lever the schema offers every model and
// one model lacks is a call refused after the person approved it, and a model that sends a blank or another model's
// vendor id makes a picture or a voice other than the one that was picked and priced. Only the paid call is faked.
import { beforeAll, describe, expect, it, vi } from "vitest";

import catalog from "../contract/catalog.json";
import iso from "./__fixtures__/iso639-2.json";

vi.mock("../api/ai", () => ({
  callAiProxy: vi.fn(),
  toB64: () => "b64",
  fromB64: () => new Uint8Array([1]),
}));
vi.mock("./geminiEncode", () => ({ encodeImageForGemini: vi.fn(async () => "/encoded.jpg") }));
vi.mock("./genJobs", () => ({ submitGeneration: vi.fn() }));

// The first load of these modules is the slow one (they are transformed then): done once here, so that a test's own
// fresh load only runs them again, well inside a test's time on a busy machine.
beforeAll(async () => {
  await Promise.all([
    import("./registry"),
    import("./generation"),
    import("./audio"),
    import("./genModels"),
  ]);
}, 120_000);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface Prop {
  enum?: unknown[];
  description?: string;
}
const TOOLS = (
  catalog as unknown as {
    tools: Array<{
      name: string;
      description?: string;
      parameters?: { properties?: Record<string, Prop> };
    }>;
  }
).tools;
function param(name: string, key: string): Prop {
  const found = TOOLS.find((t) => t.name === name)?.parameters?.properties?.[key];
  if (!found) throw new Error(`the catalog has no ${name}.${key}`);
  return found;
}
const offered = (name: string): string[] => (param(name, "model").enum ?? []) as string[];

/** The tools, from a fresh load of their files. The model tables are built when genModels.ts loads, and the mutation run
 *  only sees a test read load-time code when the test itself did the loading. */
async function load() {
  vi.resetModules();
  const ai = await import("../api/ai");
  const jobs = await import("./genJobs");
  const models = await import("./genModels");
  const { ClientToolRegistry } = await import("./registry");
  const { registerGenerationTools } = await import("./generation");
  const { registerAudioTools } = await import("./audio");
  const proxy = vi.mocked(ai.callAiProxy);
  // No vendor in a test: the "provider" refuses, which a submitted job swallows the way the real settle does.
  proxy
    .mockReset()
    .mockResolvedValue({ result: { ok: false, error: "no vendor in a test" } } as Any);
  vi.mocked(jobs.submitGeneration)
    .mockReset()
    .mockImplementation(async (spec: Any) => {
      try {
        await spec.run({ orderId: "0".repeat(32), orderAccepted: () => undefined });
      } catch {
        /* the job's failure, not the tool's reply */
      }
      return {
        media_refs: Array.from({ length: spec.count as number }, (_, i) => `media_${i}`),
        job_id: "job",
      };
    });
  const ctx = {
    store: {
      resolveMediaRef: async (ref: string) => `/library/${ref}.png`,
      readBytes: async () => new Uint8Array([1]),
    },
    runner: { run: vi.fn() },
  } as Any;
  const registry = new ClientToolRegistry();
  registerGenerationTools(registry, () => ctx);
  registerAudioTools(registry, () => ctx);
  return {
    models,
    run: (name: string, args: Record<string, unknown>): Promise<Any> => registry.run(name, args),
    /** What the last call asked the server to make, and the pictures it carried. */
    sent: (): Any => proxy.mock.calls.at(-1)?.[1] as Any,
  };
}

describe("the levers the generate_video schema offers every model", () => {
  const REFS = Number(
    /Up to (\d+) library asset ids/.exec(
      param("generate_video", "reference_images").description ?? "",
    )?.[1],
  );

  it("are taken by every video model the schema offers: a first frame, a first and a last frame, reference shots", async () => {
    const { run, sent } = await load();
    expect(REFS).toBeGreaterThan(1);
    const wrong: string[] = [];
    for (const model of offered("generate_video")) {
      const base = { prompt: "a red kite", model };
      let reply = await run("generate_video", { ...base, start_frame: "still" });
      if (
        reply.ok !== true ||
        sent()?.args.start_frame !== "start_frame" ||
        !sent()?.media.start_frame
      )
        wrong.push(`${model}, first frame: ${reply.error ?? "not sent"}`);
      reply = await run("generate_video", { ...base, start_frame: "first", end_frame: "last" });
      if (reply.ok !== true || sent()?.args.end_frame !== "end_frame" || !sent()?.media.end_frame)
        wrong.push(`${model}, first and last frame: ${reply.error ?? "not sent"}`);
      const refs = Array.from({ length: REFS }, (_, i) => `subject_${i}`);
      reply = await run("generate_video", { ...base, reference_images: refs });
      if (
        reply.ok !== true ||
        sent()?.args.reference_images?.length !== REFS ||
        sent()?.args.duration !== 8
      )
        wrong.push(`${model}, ${REFS} reference shots: ${reply.error ?? "not sent at 8 s"}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("the reference images the generate_image schema offers every model", () => {
  it("are taken by every image model the schema offers, at least one, as many as list_models says, and no more", async () => {
    const { run, sent } = await load();
    const listed = new Map(
      ((await run("list_models", { type: "image" })).models as Any[]).map((m) => [
        m.id,
        m.max_reference_images,
      ]),
    );
    const wrong: string[] = [];
    for (const model of offered("generate_image")) {
      const most = listed.get(model);
      if (!Number.isInteger(most) || most < 1) {
        wrong.push(`${model}: list_models says it takes ${most} reference images`);
        continue;
      }
      const refs = Array.from({ length: most }, (_, i) => `look_${i}`);
      const reply = await run("generate_image", {
        prompt: "a red kite",
        model,
        reference_images: refs,
      });
      if (reply.ok !== true || sent()?.args.reference_images?.length !== most)
        wrong.push(`${model} with ${most}: ${reply.error ?? "not sent"}`);
      const over = await run("generate_image", {
        prompt: "a red kite",
        model,
        reference_images: [...refs, "one_more"],
      });
      if (over.ok !== false || !String(over.error).includes(`at most ${most} reference image`))
        wrong.push(`${model} with ${most + 1}: ${over.error ?? "taken"}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("the vendor model each offered model runs", () => {
  // A model the agent names wrongly is refused with the list to pick from: that list is the one the schema offers.
  it("is refused, for a model no schema offers, with the models the schema does offer", async () => {
    const { run } = await load();
    const refused: Array<[string, Record<string, unknown>]> = [
      ["generate_image", { prompt: "a red kite", model: "nope" }],
      ["generate_video", { prompt: "a red kite", model: "nope" }],
      ["generate_voiceover", { text: "Hello there.", model: "nope" }],
      ["generate_music", { prompt: "a calm bed", model: "nope" }],
    ];
    for (const [name, args] of refused) {
      const reply = await run(name, args);
      expect(reply.ok, name).toBe(false);
      const options = /options: ([^)]*)\)?$/.exec(String(reply.error))?.[1].split(", ");
      expect(options?.sort(), `${name}: ${reply.error}`).toEqual([...offered(name)].sort());
    }
  });

  // The server routes a call by its provider; a vendor id of another family is a call to the wrong vendor.
  const FAMILY: Record<string, RegExp> = {
    gemini: /^(gemini|veo)-/,
    "gpt-image": /^gpt-image-/,
    mai: /^MAI-/,
  };

  it("is a vendor id of the model's own provider, and no other offered model's", async () => {
    const { run, sent } = await load();
    const ids = new Map<string, string>();
    const wrong: string[] = [];
    for (const name of ["generate_image", "generate_video"])
      for (const model of offered(name)) {
        const reply = await run(name, { prompt: "a red kite", model });
        const { provider, backend_id } = sent()?.args ?? {};
        if (reply.ok !== true || !FAMILY[provider]?.test(backend_id ?? ""))
          wrong.push(`${model}: ${provider} ${JSON.stringify(backend_id)}`);
        else if (ids.has(backend_id))
          wrong.push(`${model} runs ${backend_id}, as ${ids.get(backend_id)} does`);
        else ids.set(backend_id, model);
      }
    expect(ids.size).toBeGreaterThan(8);
    expect(wrong).toEqual([]);
  });

  // Google shuts the voices the three voice ids first named down on 18 Dec 2026 (3.1 Flash TTS, 2.5 Flash TTS, 2.5 Pro TTS).
  // Each id runs the 3.8 voice that replaces the one it named, by the owner's mapping (art-daddy/backlog#16): written out here,
  // not read from genModels.ts, so a table that drifts from his choice cannot pass. Two ids run one voice by that choice; every
  // song is still a vendor model of its own.
  const VOICE_RUNS: Record<string, string> = {
    "gemini-tts-flash": "gemini-3.8-flash-tts",
    "gemini-tts-flash-2.5": "gemini-3.8-flash-lite-tts",
    "gemini-tts-pro-2.5": "gemini-3.8-flash-tts",
  };

  it("is, for a voice, the 3.8 voice that replaces the one its id named, and for a song a vendor id of its own", async () => {
    const { run, sent } = await load();
    expect([...offered("generate_voiceover")].sort()).toEqual(Object.keys(VOICE_RUNS).sort());
    for (const model of offered("generate_voiceover")) {
      const reply = await run("generate_voiceover", { text: "Hello there.", model });
      expect(reply.ok, `${model}: ${reply.error}`).toBe(true);
      expect(reply.model, model).toBe(VOICE_RUNS[model]);
      expect(sent()?.args.model, `${model}: the call runs what the reply names`).toBe(reply.model);
    }
    const ran = new Map<string, string>();
    for (const model of offered("generate_music")) {
      const reply = await run("generate_music", { prompt: "a calm bed", model });
      expect(reply.ok, `${model}: ${reply.error}`).toBe(true);
      expect(reply.model, model).toMatch(/^lyria-/);
      ran.set(reply.model, model);
    }
    expect(ran.size, "two offered music models run the same vendor model").toBe(
      offered("generate_music").length,
    );
  });
});

describe("the languages list_models says a voiceover speaks", () => {
  const TWO_LETTER = new Set((iso.rows as string[][]).map((row) => row[2]));

  it("are real language codes, each once, among them the ones the schema gives as examples", async () => {
    const { run } = await load();
    const tts = ((await run("list_models", { type: "audio" })).models as Any[]).filter(
      (m) => m.category === "tts",
    );
    expect(tts.length).toBeGreaterThan(0);
    const examples = [
      ...(param("generate_voiceover", "language").description ?? "").matchAll(/'([a-z]{2})'/g),
    ].map((m) => m[1]);
    expect(examples.length).toBeGreaterThan(1);
    for (const model of tts) {
      const languages = model.languages as string[];
      expect(languages.length, model.id).toBeGreaterThan(50);
      expect(new Set(languages).size, `${model.id} lists a language twice`).toBe(languages.length);
      expect(
        languages.filter((code) => !(TWO_LETTER.has(code) || /^[a-z]{3}$/.test(code))),
        `${model.id}: not a language code`,
      ).toEqual([]);
      for (const code of [...examples, "en"]) expect(languages, model.id).toContain(code);
    }
  });
});
