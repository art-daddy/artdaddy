// What list_models tells the agent about the generation models, against what the generation tools do with a call that follows
// it. The tool texts name no model and no limit: they send the agent to list_models (src/contract/catalog.json), so a model, a
// default, a size, a length or a count the reply gives and the tool does not honour is a generation that fails, or does
// something else than what the person was told, after they approved its price. Every check reads the real reply and drives the
// real tools through the registry, with only the paid call faked below them; none keeps a copy of a list. The pictures a call
// carries (frames, references) and the vendor model it runs are in genModels.offer.conformance.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/ai", () => ({
  callAiProxy: vi.fn(),
  toB64: () => "b64",
  fromB64: () => new Uint8Array([1]),
}));
vi.mock("./geminiEncode", () => ({ encodeImageForGemini: vi.fn() }));
vi.mock("./genJobs", () => ({ submitGeneration: vi.fn() }));

import { callAiProxy } from "../api/ai";
import catalog from "../contract/catalog.json";
import { registerAudioTools } from "./audio";
import type { ClientToolContext } from "./context";
import { registerGenerationTools } from "./generation";
import { submitGeneration } from "./genJobs";
import { AUDIO_BY_ID, type CanvasShape, GEN_BY_ID } from "./genModels";
import { ClientToolRegistry } from "./registry";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface Prop {
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  description?: string;
}
interface Tool {
  name: string;
  description?: string;
  parameters?: { properties?: Record<string, Prop> };
}

const TOOLS = (catalog as unknown as { tools: Tool[] }).tools;
function tool(name: string): Tool {
  const found = TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(`the catalog has no ${name}`);
  return found;
}
function param(name: string, key: string): Prop {
  const found = tool(name).parameters?.properties?.[key];
  if (!found) throw new Error(`${name} has no ${key} parameter in the catalog`);
  return found;
}

/** The four kinds of model list_models reports, the tool that runs each, and the least a call to it says. */
const MAKES = {
  image: { tool: "generate_image", least: { prompt: "a red kite" } },
  video: { tool: "generate_video", least: { prompt: "a red kite" } },
  tts: { tool: "generate_voiceover", least: { text: "Hello there." } },
  music: { tool: "generate_music", least: { prompt: "a calm bed" } },
} as const;
type Kind = keyof typeof MAKES;
const KINDS = Object.keys(MAKES) as Kind[];
const PICTURES = ["image", "video"] as const;

/** A row of list_models' reply: a model, and what the agent is told about it. */
interface Row {
  id: string;
  label: string;
  kind: "image" | "video" | "audio";
  category?: "tts" | "music";
  [fact: string]: Any;
}
const kindOf = (row: Row): Kind => (row.kind === "audio" ? row.category! : row.kind);

const proxy = vi.mocked(callAiProxy);
const submit = vi.mocked(submitGeneration);

beforeEach(() => {
  // No vendor in a test: the "provider" refuses, which a submitted job swallows the way the real settle does.
  proxy
    .mockReset()
    .mockResolvedValue({ result: { ok: false, error: "no vendor in a test" } } as Any);
  submit.mockReset().mockImplementation(async (spec: Any) => {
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
});

/** The app with a project of this shape open, or with one whose shape cannot be read. */
const appWith = (canvas?: CanvasShape): ClientToolContext =>
  ({
    store: { projectDir: "C:/proj", readText: async () => JSON.stringify({ canvas }) },
    runner: { run: vi.fn() },
  }) as unknown as ClientToolContext;

/** A call as the agent makes it: the tool's reply, what the server was asked to make, and whether anything was started. */
async function call(name: string, args: Record<string, unknown> = {}, canvas?: CanvasShape) {
  proxy.mockClear();
  submit.mockClear();
  const registry = new ClientToolRegistry();
  const ctx = appWith(canvas);
  registerGenerationTools(registry, () => ctx);
  registerAudioTools(registry, () => ctx);
  const reply = (await registry.run(name, args)) as Any;
  return {
    reply,
    sent: (proxy.mock.calls.at(-1)?.[1] as Any)?.args as Any,
    started: submit.mock.calls.length > 0 || proxy.mock.calls.length > 0,
  };
}
/** The least a generation of this kind can say, and these arguments besides. */
const make = (kind: Kind, args: Record<string, unknown> = {}, canvas?: CanvasShape) =>
  call(MAKES[kind].tool, { ...MAKES[kind].least, ...args }, canvas);
/** What list_models says about the models of a kind (all of them without one). */
async function listed(kind?: Kind, canvas?: CanvasShape): Promise<Row[]> {
  const { reply } = await call("list_models", {}, canvas);
  return (reply.models as Row[]).filter((row) => !kind || kindOf(row) === kind);
}
/** The model a reply says it ran, by the id list_models gives it: the voice and music tools report the vendor's own. */
const ran = (kind: Kind, reply: Any): string | undefined =>
  kind === "image" || kind === "video"
    ? reply.model
    : Object.values(AUDIO_BY_ID).find((m) => m.category === kind && m.backend_id === reply.model)
        ?.id;

describe("the models list_models names", () => {
  it("each run, as that model, in the tool of their kind", async () => {
    const rows = await listed();
    const wrong: string[] = [];
    for (const row of rows) {
      const { reply } = await make(kindOf(row), { model: row.id });
      if (reply.ok !== true || ran(kindOf(row), reply) !== row.id)
        wrong.push(`${row.id}: ${reply.error ?? `ran ${reply.model}`}`);
    }
    expect(wrong).toEqual([]);
    expect([...new Set(rows.map(kindOf))].sort()).toEqual([...KINDS].sort());
  });

  // The agent leaves the model out on the reply's word for what it then gets; the person is quoted and charged for whichever
  // really runs. The reply says it three ways: `defaults`, the row marked default:true, and the first row of its kind.
  it.each(KINDS)("have one default for %s, the one a call that names none runs", async (kind) => {
    const { reply } = await call("list_models");
    const rows = (reply.models as Row[]).filter((row) => kindOf(row) === kind);
    const made = await make(kind);
    expect(made.reply.ok).toBe(true);
    const id = ran(kind, made.reply);
    expect({
      defaults: reply.defaults[kind],
      marked: rows.filter((row) => row.default).map((row) => row.id),
      first: rows[0].id,
    }).toEqual({ defaults: id, marked: [id], first: id });
  });

  it("are filtered by each kind there is, and nothing else", async () => {
    const kinds = [...new Set((await listed()).map((row) => row.kind))].sort();
    expect([...param("list_models", "type").enum!].sort()).toEqual(kinds);
  });

  // The owner's rule (9 Dec 2026, art-daddy/backlog#16): never two choices under one name. Two voice ids once listed as "Gemini
  // 3.8 Flash TTS", and the agent (and the person it tells) could not say which was which.
  it("never give two choices under one name, nor one id twice", async () => {
    const rows = await listed();
    const twice = (values: string[]) => values.filter((v, i) => values.indexOf(v) !== i);
    expect(twice(rows.map((row) => row.label.trim().toLowerCase()))).toEqual([]);
    expect(twice(rows.map((row) => row.id))).toEqual([]);
    expect(rows.length).toBeGreaterThan(10);
  });
});

/** The arguments list_models gives a model's values for, by the fact that lists them. */
const LISTS = {
  aspect_ratio: "aspect_ratios",
  duration: "durations",
  resolution: "resolutions",
  quality: "qualities",
};

describe("the shapes, lengths, sizes and qualities list_models gives a model", () => {
  // A size only other models make must not cost anything: the person would pay for less than was asked. It has to be answered with
  // the sizes this one makes and, for a size or a quality, with a model that makes it. A model without a list has no such lever: it
  // takes the one size it makes, and refuses any other (what was said of nano-banana-2-lite and what it did once differed,
  // art-daddy/backlog#162).
  it.each(PICTURES)(
    "are the ones it is sent (%s); another model's is refused before anything starts, naming a model that makes it",
    async (kind) => {
      const rows = await listed(kind);
      const wrong: string[] = [];
      const seen = { sent: 0, refused: 0 };
      const chosen = ["resolution", "quality"];
      for (const [arg, fact] of Object.entries(LISTS)) {
        const values = [...new Set(rows.flatMap((row) => (row[fact] ?? []) as unknown[]))];
        for (const row of rows)
          for (const value of values) {
            const { reply, sent, started } = await make(kind, { model: row.id, [arg]: value });
            const own = row[fact] as unknown[] | undefined;
            const at = `${row.id}, ${arg} ${value}`;
            const maker = rows.some(
              (other) =>
                other.id !== row.id &&
                (other[fact] as unknown[] | undefined)?.includes(value) &&
                String(reply.error).includes(other.id),
            );
            if (!own && value === GEN_BY_ID[row.id].fixed_resolution) {
              if (reply.ok !== true || sent?.[arg] !== undefined)
                wrong.push(`${at}, the one it makes: ${reply.error ?? `sent ${sent?.[arg]}`}`);
            } else if (!own) {
              seen.refused += 1;
              if (reply.ok !== false || started || !maker)
                wrong.push(`${at}, no ${fact} listed: ${reply.error ?? `sent ${sent?.[arg]}`}`);
            } else if (own.includes(value)) {
              seen.sent += 1;
              if (reply.ok !== true || sent?.[arg] !== value)
                wrong.push(`${at}, listed: ${reply.error ?? `sent ${sent?.[arg]}`}`);
            } else {
              seen.refused += 1;
              const named = [row.id, ...own].every((v) => String(reply.error).includes(String(v)));
              if (reply.ok !== false || started || !named || (chosen.includes(arg) && !maker))
                wrong.push(`${at}, not listed: ${reply.error ?? `sent ${sent?.[arg]}`}`);
            }
          }
      }
      expect(wrong).toEqual([]);
      expect(seen.sent).toBeGreaterThan(rows.length);
      expect(seen.refused).toBeGreaterThan(0);
    },
  );

  const SHAPES: Record<string, CanvasShape | undefined> = {
    "no shape to follow": undefined,
    "a wide project": { width: 1920, height: 1080 },
    "a tall project": { width: 1080, height: 1920 },
    "a square project": { width: 1080, height: 1080 },
  };
  // What the agent tells the person they get when they did not say: it has to be what is sent, in the project that is open.
  it.each(PICTURES)("have the defaults a call that names none is sent with (%s)", async (kind) => {
    const wrong: string[] = [];
    for (const [shape, canvas] of Object.entries(SHAPES))
      for (const row of await listed(kind, canvas)) {
        const { sent } = await make(kind, { model: row.id }, canvas);
        for (const arg of Object.keys(LISTS)) {
          // A clip names no size, and is made and priced at the model's first (genModels.server.conformance.test.ts).
          const none = kind === "video" && arg === "resolution" ? row.resolutions?.[0] : undefined;
          const got = sent?.[arg] ?? none;
          if (got !== row[`default_${arg}`])
            wrong.push(`${row.id} in ${shape}: ${arg} said ${row[`default_${arg}`]}, sent ${got}`);
        }
      }
    expect(wrong).toEqual([]);
  });

  // The schema closes this one list, so it must not promise a length a model does not make, nor hide one it does.
  it("give every video model the lengths the schema offers, with one default", async () => {
    const { enum: lengths, description } = param("generate_video", "duration");
    for (const row of await listed("video")) {
      expect(row.durations, row.id).toEqual(lengths);
      expect(description, row.id).toContain(`(default ${row.default_duration})`);
    }
  });
});

describe("what else list_models says a model can do", () => {
  // A count the schema allows that a model cannot make is cut down without a word: the person asked for four pictures, approved
  // four, and got fewer.
  it("every image model makes every count the schema allows, up to its max_images", async () => {
    const { minimum, maximum } = param("generate_image", "count");
    const wrong: string[] = [];
    for (const row of await listed("image")) {
      if (row.max_images !== maximum) wrong.push(`${row.id}: max_images ${row.max_images}`);
      for (let n = minimum!; n <= maximum!; n++) {
        const { reply, sent } = await make("image", { model: row.id, count: n });
        if (reply.count !== n || reply.assets?.length !== n || sent?.count !== n)
          wrong.push(`${row.id} asked for ${n}: ${reply.error ?? `made ${reply.count}`}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(maximum).toBeGreaterThan(1);
  });

  // What to leave out is never refused and never lost: it is in the request once, in the model's own field or as the prompt's last
  // line. A model that got it twice, or in a field it has not, would be told something else than the person approved.
  it.each(PICTURES)(
    "what to leave out reaches every %s model exactly once, in its own field or at the end of the prompt",
    async (kind) => {
      const wrong: string[] = [];
      const ways = new Set<string>();
      for (const row of await listed(kind)) {
        const least = MAKES[kind].least as { prompt: string };
        const { reply, sent } = await make(kind, {
          model: row.id,
          negative_prompt: "text on screen",
        });
        const field = GEN_BY_ID[row.id].supports_negative_prompt === true;
        ways.add(field ? "field" : "line");
        const times = JSON.stringify(sent ?? {}).split("text on screen").length - 1;
        const held = field
          ? sent?.negative_prompt === "text on screen" && sent?.prompt === least.prompt
          : sent?.prompt === `${least.prompt}\nDo not include: text on screen.` &&
            !("negative_prompt" in (sent ?? {}));
        if (reply.ok !== true || times !== 1 || !held || Boolean(reply.note) === field)
          wrong.push(`${row.id}: ${reply.error ?? `${times} times in ${JSON.stringify(sent)}`}`);
        const blank = await make(kind, { model: row.id, negative_prompt: "  " });
        if (blank.sent?.prompt !== least.prompt || blank.sent?.negative_prompt)
          wrong.push(`${row.id}, blank: ${JSON.stringify(blank.sent)}`);
      }
      expect(wrong).toEqual([]);
      expect([...ways].sort(), "both ways are walked").toEqual(["field", "line"]);
    },
  );

  it("list_models no longer makes the agent choose a model by where it takes what to leave out", async () => {
    for (const row of await listed())
      expect(row, row.id).not.toHaveProperty("supports_negative_prompt");
  });

  it("a silent clip comes from the video models that say they can; the others refuse it before anything starts", async () => {
    const wrong: string[] = [];
    for (const row of await listed("video")) {
      const loud = await make("video", { model: row.id });
      const { reply, sent, started } = await make("video", {
        model: row.id,
        generate_audio: false,
      });
      const held = row.can_be_silent
        ? reply.ok === true && sent?.generate_audio === false
        : reply.ok === false && !started && /generate_audio/.test(reply.error);
      if (!held || loud.sent?.generate_audio !== true)
        wrong.push(`${row.id}: ${reply.error ?? `sent ${sent?.generate_audio}`}`);
    }
    expect(wrong).toEqual([]);
  });

  it("a voice model speaks in every voice it lists, in its default one when none is named, and in no other", async () => {
    const wrong: string[] = [];
    for (const row of await listed("tts")) {
      const voices = Object.entries(row.voices as Record<string, string>);
      expect(voices.length, row.id).toBeGreaterThan(20);
      for (const [voice, vibe] of voices) {
        const { reply, sent } = await make("tts", { model: row.id, voice });
        if (reply.ok !== true || sent?.voice !== voice || !vibe.trim())
          wrong.push(`${row.id} as ${voice} (${vibe}): ${reply.error ?? `sent ${sent?.voice}`}`);
      }
      const unnamed = await make("tts", { model: row.id });
      if (unnamed.sent?.voice !== row.default_voice)
        wrong.push(`${row.id}: ${row.default_voice} by default, sent ${unnamed.sent?.voice}`);
      const other = await make("tts", { model: row.id, voice: "Nobody" });
      if (other.reply.ok !== false || other.started) wrong.push(`${row.id} spoke as Nobody`);
    }
    expect(wrong).toEqual([]);
  });

  it("a music model sings the lyrics and follows the style note when it says it does; the others refuse them before anything starts", async () => {
    const wrong: string[] = [];
    const seen = { sung: 0, refused: 0 };
    const rows = await listed("music");
    for (const row of rows) {
      for (const [fact, arg, words] of [
        ["supports_lyrics", "lyrics", "la la hey"],
        ["supports_style_instructions", "style_instructions", "whispered"],
      ] as const) {
        const { reply, sent, started } = await make("music", { model: row.id, [arg]: words });
        const takers = rows.filter((other) => other[fact]).map((other) => other.id);
        if (row[fact]) seen.sung += 1;
        else seen.refused += 1;
        const held = row[fact]
          ? reply.ok === true && String(sent?.prompt).includes(words)
          : reply.ok === false && !started && takers.every((id) => reply.error.includes(id));
        if (!held) wrong.push(`${row.id}, ${arg}: ${reply.error ?? `sent ${sent?.prompt}`}`);
      }
      const bed = await make("music", { model: row.id, instrumental: true });
      if (String(bed.sent?.prompt).includes("instrumental") !== row.supports_instrumental)
        wrong.push(`${row.id}: supports_instrumental ${row.supports_instrumental}`);
    }
    expect(wrong).toEqual([]);
    expect(Math.min(seen.sung, seen.refused)).toBeGreaterThan(0);
  });
});

/** Every property name of a schema, at any depth. */
const propertiesOf = (schema: Any): string[] =>
  schema && typeof schema === "object"
    ? [...Object.keys(schema.properties ?? {}), ...Object.values(schema).flatMap(propertiesOf)]
    : [];
const wordsOf = (t: Tool): string => JSON.stringify([t.description, t.parameters]);

describe("the tool texts leave the models to list_models", () => {
  it.each(KINDS)("the %s tool's text sends the agent there first", (kind) => {
    expect(tool(MAKES[kind].tool).description).toMatch(/^Call list_models first: /);
  });

  // A second list of the models or their limits goes stale: the Lite models were once added to the app and not to the texts
  // (art-daddy/backlog#162, art-daddy/backlog#163).
  it("no tool text names a model", async () => {
    const names = (await listed()).flatMap((row) => [
      row.id,
      row.label,
      (GEN_BY_ID[row.id] ?? AUDIO_BY_ID[row.id]).backend_id,
    ]);
    const naming = TOOLS.flatMap((t) =>
      names
        .filter((name) => wordsOf(t).toLowerCase().includes(name.toLowerCase()))
        .map((name) => `${t.name}: ${name}`),
    );
    expect(naming).toEqual([]);
  });

  it.each(KINDS)("the %s tool closes no list but the lengths every model makes", (kind) => {
    const { properties } = tool(MAKES[kind].tool).parameters!;
    const closed = Object.entries(properties!).filter(([, p]) => p.enum);
    expect(closed.map(([key]) => key)).toEqual(kind === "video" ? ["duration"] : []);
  });

  // "one of the model's resolutions", "whose can_be_silent is true": a fact the text sends the agent to look up has to be one
  // the reply gives for that kind of model.
  it.each(KINDS)("every fact the %s tool's text names is one the reply gives", async (kind) => {
    const real = new Set([
      ...TOOLS.map((t) => t.name),
      ...TOOLS.flatMap((t) => propertiesOf(t.parameters)),
      ...(await listed(kind)).flatMap((row) => Object.keys(row)),
    ]);
    const named: string[] =
      wordsOf(tool(MAKES[kind].tool)).match(
        /\b[a-z]+(?:_[a-z]+)+\b|(?<=the model's )\w+|(?<=list_models ')\w+/g,
      ) ?? [];
    expect(named).toContain("list_models");
    expect([...new Set(named)].filter((name) => !real.has(name))).toEqual([]);
  });
});
