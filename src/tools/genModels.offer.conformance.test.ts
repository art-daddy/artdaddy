// What list_models offers of each model, held to what that model in genModels.ts lets the tool send: the pictures a call
// carries, the vendor model it runs, the voices the app no longer offers and the languages. The agent reads the reply, not the
// table: a picture the reply says a model takes and the tool refuses is a call refused after the person approved it, and a
// model that sends a blank or another model's vendor id makes a picture or a voice other than the one that was picked and
// priced. Only the paid call is faked. The shapes, sizes, lengths, counts and defaults are in genModels.conformance.test.ts.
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
  const run = (name: string, args: Record<string, unknown>): Promise<Any> =>
    registry.run(name, args);
  return {
    models,
    run,
    /** The models of a kind, each as list_models offers it. */
    offered: async (kind: "image" | "video" | "tts" | "music"): Promise<Any[]> =>
      ((await run("list_models", {})).models as Any[]).filter(
        (m) => (m.category ?? m.kind) === kind,
      ),
    /** What the last call asked the server to make, and the pictures it carried. */
    sent: (): Any => proxy.mock.calls.at(-1)?.[1] as Any,
  };
}

const names = (what: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${what}_${i}`);

describe("the pictures list_models says a video model takes", () => {
  it("are sent by the models it says take them: a first frame, a first and a last frame, as many references as it says at the length it says", async () => {
    const { run, sent, offered } = await load();
    const wrong: string[] = [];
    for (const row of await offered("video")) {
      const base = { prompt: "a red kite", model: row.id };
      let reply = await run("generate_video", { ...base, start_frame: "still" });
      const first = sent()?.args.start_frame === "start_frame" && !!sent()?.media.start_frame;
      if ((reply.ok === true && first) !== row.supports_start_frame)
        wrong.push(`${row.id}, first frame: ${reply.error ?? "not sent"}`);
      reply = await run("generate_video", { ...base, start_frame: "first", end_frame: "last" });
      const last = sent()?.args.end_frame === "end_frame" && !!sent()?.media.end_frame;
      if ((reply.ok === true && last) !== row.supports_end_frame)
        wrong.push(`${row.id}, first and last frame: ${reply.error ?? "not sent"}`);
      if (!row.supports_reference_images) continue;
      const most = row.max_reference_images;
      reply = await run("generate_video", { ...base, reference_images: names("look", most) });
      if (
        reply.ok !== true ||
        sent()?.args.reference_images?.length !== most ||
        sent()?.args.duration !== row.reference_seconds
      )
        wrong.push(
          `${row.id}, ${most} references: ${reply.error ?? `not sent at ${row.reference_seconds} s`}`,
        );
    }
    expect(wrong).toEqual([]);
  });

  // One picture too many, or any on a model that takes none, has to cost nothing and be answered with what the model does take.
  it("are refused past what it says, before anything is asked of the server", async () => {
    const { run, sent, offered } = await load();
    const wrong: string[] = [];
    const caps = new Set<number>();
    for (const row of await offered("video")) {
      const most: number = row.supports_reference_images ? row.max_reference_images : 0;
      caps.add(most);
      const reply = await run("generate_video", {
        prompt: "a red kite",
        model: row.id,
        reference_images: names("look", most + 1),
      });
      const says = most ? `at most ${most} reference image` : "does not support reference images";
      if (reply.ok !== false || !String(reply.error).includes(says))
        wrong.push(`${row.id} with ${most + 1}: ${reply.error ?? "taken"}`);
    }
    expect(wrong).toEqual([]);
    expect(sent()).toBeUndefined();
    expect(caps.has(0), "a model that takes none").toBe(true);
    expect(caps.size, "models that take some").toBeGreaterThan(1);
  });

  // The server runs Veo on Vertex AI, whose guide gives "up to three images of a single person, character, or product". An
  // agent that is not told asks for the hero and the rival in one call.
  it("all show one subject on the Veo models, and the reply says so", async () => {
    const { offered } = await load();
    const veo = (await offered("video")).filter(
      (row) => row.id.startsWith("veo-") && row.supports_reference_images,
    );
    expect(veo.length).toBeGreaterThan(0);
    for (const row of veo)
      expect(row.reference_images_of, row.id).toMatch(
        /\b(?:the same|a single|one) (?:person|subject)\b/,
      );
  });
});

describe("the reference images the generate_image schema offers every model", () => {
  it("are taken by every image model, at least one, as many as list_models says, and no more", async () => {
    const { run, sent, offered } = await load();
    const wrong: string[] = [];
    for (const { id: model, max_reference_images: most } of await offered("image")) {
      if (!Number.isInteger(most) || most < 1) {
        wrong.push(`${model}: list_models says it takes ${most} reference images`);
        continue;
      }
      const reply = await run("generate_image", {
        prompt: "a red kite",
        model,
        reference_images: names("look", most),
      });
      if (reply.ok !== true || sent()?.args.reference_images?.length !== most)
        wrong.push(`${model} with ${most}: ${reply.error ?? "not sent"}`);
      const over = await run("generate_image", {
        prompt: "a red kite",
        model,
        reference_images: names("look", most + 1),
      });
      if (over.ok !== false || !String(over.error).includes(`at most ${most} reference image`))
        wrong.push(`${model} with ${most + 1}: ${over.error ?? "taken"}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("the vendor model each offered model runs", () => {
  // A model the agent names wrongly is refused with the list to pick from: the models list_models offers.
  it("is refused, for a model list_models does not have, with the ones it has", async () => {
    const { run, offered } = await load();
    const refused = [
      ["generate_image", "image", { prompt: "a red kite", model: "nope" }],
      ["generate_video", "video", { prompt: "a red kite", model: "nope" }],
      ["generate_voiceover", "tts", { text: "Hello there.", model: "nope" }],
      ["generate_music", "music", { prompt: "a calm bed", model: "nope" }],
    ] as const;
    for (const [name, kind, args] of refused) {
      const reply = await run(name, args);
      expect(reply.ok, name).toBe(false);
      const options = /options: ([^)]*)\)?$/.exec(String(reply.error))?.[1].split(", ");
      expect(options?.sort(), `${name}: ${reply.error}`).toEqual(
        (await offered(kind)).map((m) => m.id).sort(),
      );
    }
  });

  // The server routes a call by its provider; a vendor id of another family is a call to the wrong vendor.
  const FAMILY: Record<string, RegExp> = {
    gemini: /^(gemini|veo)-/,
    "gpt-image": /^gpt-image-/,
    mai: /^MAI-/,
  };

  it("is a vendor id of the model's own provider, and no other offered model's", async () => {
    const { run, sent, offered } = await load();
    const ids = new Map<string, string>();
    const wrong: string[] = [];
    for (const kind of ["image", "video"] as const)
      for (const { id: model } of await offered(kind)) {
        const reply = await run(`generate_${kind}`, { prompt: "a red kite", model });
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

  it("is, for a voice or a song, a vendor id of its own that the reply names", async () => {
    const { run, offered } = await load();
    const ran = new Map<string, string>();
    const voices = await offered("tts");
    const music = await offered("music");
    for (const { id: model } of voices) {
      const reply = await run("generate_voiceover", { text: "Hello there.", model });
      expect(reply.ok, `${model}: ${reply.error}`).toBe(true);
      expect(reply.model, model).toMatch(/^gemini-[a-z0-9.-]*tts/);
      ran.set(reply.model, model);
    }
    for (const { id: model } of music) {
      const reply = await run("generate_music", { prompt: "a calm bed", model });
      expect(reply.ok, `${model}: ${reply.error}`).toBe(true);
      expect(reply.model, model).toMatch(/^lyria-/);
      ran.set(reply.model, model);
    }
    expect(ran.size, "two offered models run the same vendor model").toBe(
      voices.length + music.length,
    );
  });

  // Google shuts the voices the app offered until now down on 18 Dec 2026. Every name the app offered or recorded them under (its
  // id, Google's id, the label) still runs, as the 3.8 voice that replaces it by the owner's mapping (art-daddy/backlog#16):
  // 3.1 Flash TTS and 2.5 Pro TTS by 3.8 Flash, 2.5 Flash TTS by 3.8 Flash-Lite. Written out here, not read from genModels.ts,
  // so a table that drifts from his choice cannot pass; and each replacement is a voice list_models offers.
  const RETIRED_VOICES: Record<string, string> = {
    "gemini-tts-flash": "gemini-3.8-flash-tts",
    "gemini-3.1-flash-tts-preview": "gemini-3.8-flash-tts",
    "Gemini Flash TTS": "gemini-3.8-flash-tts",
    "gemini-tts-pro-2.5": "gemini-3.8-flash-tts",
    "gemini-2.5-pro-preview-tts": "gemini-3.8-flash-tts",
    "Gemini 2.5 Pro TTS": "gemini-3.8-flash-tts",
    "gemini-tts-flash-2.5": "gemini-3.8-flash-lite-tts",
    "gemini-2.5-flash-preview-tts": "gemini-3.8-flash-lite-tts",
    "Gemini 2.5 Flash TTS": "gemini-3.8-flash-lite-tts",
  };

  it("is, for a voice the app no longer offers, the 3.8 voice that replaces it", async () => {
    const { run, sent, offered } = await load();
    const voices = (await offered("tts")).map((m) => m.id);
    const wrong: string[] = [];
    for (const [name, runs] of Object.entries(RETIRED_VOICES)) {
      expect(voices, `${name} is retired, so it is not offered`).not.toContain(name);
      expect(voices, `${runs} is offered`).toContain(runs);
      const reply = await run("generate_voiceover", { text: "Hello there.", model: name });
      if (reply.ok !== true || reply.model !== runs || sent()?.args.model !== runs)
        wrong.push(`${name}: ${reply.error ?? `ran ${reply.model}, sent ${sent()?.args.model}`}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("the languages list_models says a voiceover speaks", () => {
  const TWO_LETTER = new Set((iso.rows as string[][]).map((row) => row[2]));

  it("are real language codes, each once, among them the ones the schema gives as examples", async () => {
    const { offered } = await load();
    const tts = await offered("tts");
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
