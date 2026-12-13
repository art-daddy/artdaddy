// QA of art-daddy/artdaddy#158 (art-daddy/backlog#16): voice-over on the 3.8 voices. What a person gets
// when they ask the assistant for a narration: the price before paying, the call that is sent (the words
// alone, the delivery note on its own, the 3.8 voice each choice names), the WAV that lands and how long
// it is on the timeline, a failed voice-over, the app quit while one is being made, going back from the
// chat (Restore Checkpoint) and forward again (Undo restore), and a project saved by an earlier app.
// Judged on the screen, the saved project (library.json, timeline.json, jobs.json, the WAV) and what the
// paid side saw. Nothing reaches a vendor: the answers are written here in the shapes the server gives
// (art-daddy/Akaru#38, "Contract for the next app release").
import { promises as fsp } from "node:fs";
import path from "node:path";

import { pcmTone, voiceAnswer, type Answer } from "./lib/genDesk";
import { askVoiceover, VOICE_STYLE, VOICE_TEXT } from "./fixtures/replies/generate";
import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { callTools, type Reply, type Round } from "../agent-and-models/lib/reply";
import type { AgentRig, SavedTimeline } from "../agent-and-models/lib/qa";
import { startTimer } from "../../lib/timing";
import { expect, test, waitName, type GenRig } from "./lib/gen";

const FLASH = "gemini-3.8-flash-tts";
const FLASH_LITE = "gemini-3.8-flash-lite-tts";

type ToolResult = Round["toolResults"][number];

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

const clipsOf = (tl: SavedTimeline | null): Array<Record<string, unknown>> =>
  (tl?.tracks ?? []).flatMap((t) => t.clips ?? []);

const lengthOf = (clip: Record<string, unknown>): number =>
  Number(clip.timeline_out) - Number(clip.timeline_in);

/** The seconds of 16-bit PCM a WAV file holds, read from its own header (fmt and data chunks). */
function wavSeconds(wav: Buffer): { seconds: number; rate: number; channels: number } {
  expect(wav.subarray(0, 4).toString("latin1")).toBe("RIFF");
  expect(wav.subarray(8, 12).toString("latin1")).toBe("WAVE");
  let at = 12;
  let rate = 0;
  let channels = 0;
  while (at + 8 <= wav.length) {
    const id = wav.subarray(at, at + 4).toString("latin1");
    const size = wav.readUInt32LE(at + 4);
    if (id === "fmt ") {
      channels = wav.readUInt16LE(at + 10);
      rate = wav.readUInt32LE(at + 12);
    } else if (id === "data") {
      return { seconds: size / (2 * channels * rate), rate, channels };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error("the WAV has no data chunk");
}

/** A 3.8 voice's answer for 16-bit PCM of any rate and channel count (the server's shape, as voiceAnswer
 *  builds it for mono): `sample_seconds` is how long the samples last, `audio_seconds` what was billed. */
function voiceAnswerOf(
  seconds: number,
  rate: number,
  channels: number,
  audioTokens: number,
): Answer {
  const mono = pcmTone(seconds, rate);
  const pcm = Buffer.alloc(mono.length * channels);
  for (let i = 0; i < mono.length / 2; i += 1)
    for (let c = 0; c < channels; c += 1)
      pcm.writeInt16LE(mono.readInt16LE(i * 2), (i * channels + c) * 2);
  return {
    result: {
      ok: true,
      pcm_b64: b64(pcm),
      mime: `audio/L16;rate=${rate};channels=${channels}`,
      audio_seconds: audioTokens / 25,
      sample_seconds: pcm.length / (rate * 2 * channels),
      input_tokens: 14,
      output_tokens: audioTokens,
      audio_tokens: audioTokens,
    },
  };
}

/** The voice-over answer a server from before the 3.8 voices wrote (production main): Google's raw PCM
 *  with Google's own mime, the seconds from the byte count, and no `sample_seconds`. */
function olderServerAnswer(seconds: number): Answer {
  const pcm = pcmTone(seconds);
  return {
    result: {
      ok: true,
      pcm_b64: b64(pcm),
      mime: "audio/L16;codec=pcm;rate=24000",
      audio_seconds: Math.round((pcm.length / 48_000) * 1000) / 1000,
      input_tokens: 14,
    },
  };
}

/** The model places `ref` at `at` with no length, as the tool's text tells it to once a voice has landed. */
function placeWhole(ref: string, at = 0): Reply {
  return callTools([
    { name: "add_clips", arguments: { entries: [{ media_ref: ref, timeline_in: at }] } },
  ]);
}

/** The voice-over tool's answer to the model in this round, or undefined. */
const voiceToolResult = (round: Round): ToolResult | undefined =>
  round.toolResults.find((r) => r.name === "generate_voiceover");

/** The job ledger as saved (`internals/jobs.json`). */
async function savedJobs(qa: AgentRig, id: string): Promise<Array<Record<string, unknown>>> {
  return (
    (
      await qa.shell.readProjectJson<{ jobs?: Array<Record<string, unknown>> }>(
        id,
        "internals/jobs.json",
      )
    )?.jobs ?? []
  );
}

/** Quit and start the app again, then open `name` from File > Open Project, as AgentRig.reopen does,
 *  with `whileClosed` run after the old page is gone and before the project is opened again. */
async function reopenWith(
  qa: AgentRig,
  name: string,
  whileClosed: () => Promise<void> | void = () => undefined,
): Promise<string> {
  await qa.open();
  await whileClosed();
  await qa.page.getByRole("button", { name: "File", exact: true }).click();
  await qa.page
    .getByRole("button", { name: /Open Project/i })
    .first()
    .click();
  await qa.page.getByRole("button", { name, exact: true }).click();
  await qa.page.waitForURL(/\/p\//, { timeout: 30_000 });
  await expect(qa.composer).toBeEnabled({ timeout: 30_000 });
  return qa.projectId();
}

/** Whether any model round the app sent carried `pattern` (its text, its extra texts, its tool results). */
function agentWasTold(qa: AgentRig, pattern: RegExp): boolean {
  return qa.server
    .modelRounds()
    .some((s) =>
      pattern.test(
        JSON.stringify((s.body as { round_input?: unknown } | null)?.round_input ?? null),
      ),
    );
}

/** Ask for a voice-over, read its price, Allow it and wait for the turn to end. Returns the tool's
 *  answer to the model and the placeholder's id. `then` are the model's replies after the turn (the
 *  "background work finished" round and what follows), queued before anything is sent. */
async function askAndAllow(
  qa: AgentRig,
  gen: GenRig,
  id: string,
  prompt: string,
  args: Record<string, unknown>,
  onItsWay: string,
  ...then: Array<Reply | ((round: Round) => Reply)>
): Promise<{ told: ToolResult | undefined; ref: string }> {
  let told: ToolResult | undefined;
  qa.server.script(
    askVoiceover(args),
    (round: Round) => {
      told = voiceToolResult(round);
      return plainText(onItsWay);
    },
    ...then,
  );
  await qa.send(prompt);
  await expect(qa.pane.getByText("Generate a voiceover")).toBeVisible({ timeout: 15_000 });
  await gen.allowButton.click();
  await expect(qa.reply(onItsWay)).toBeVisible({ timeout: 20_000 });
  await qa.idle();
  const ref = String((await gen.placeholder(id)).id);
  return { told, ref };
}

test.describe("voice-over on the 3.8 voices", () => {
  test.setTimeout(150_000);

  // The owner's mapping (art-daddy/backlog#16): the tool offers the two 3.8 voices under the ids the server knows them by, and the
  // three ids it offered before are still taken, each running the 3.8 voice that replaces the one it first named. Written out
  // here, not read from the app's table.
  const VOICES: Array<{ model?: string; runs: string; style?: string }> = [
    { model: FLASH, runs: FLASH, style: "  warm and unhurried  " },
    { model: FLASH_LITE, runs: FLASH_LITE, style: "bright, like a radio jingle" },
    { model: "gemini-tts-flash", runs: FLASH, style: "  calm and reassuring  " },
    { model: "gemini-tts-flash-2.5", runs: FLASH_LITE, style: VOICE_STYLE },
    { model: "gemini-tts-pro-2.5", runs: FLASH, style: "slow, like a documentary narrator" },
    { runs: FLASH, style: VOICE_STYLE },
  ];
  for (const v of VOICES)
    test(`${v.model ?? "no model named (the default)"} runs ${v.runs}: the price question, the paid call, the agent's answer and the library row all name it, and the note goes on its own`, async ({
      qa,
      gen,
    }) => {
      gen.desk.quote.voiceover = 4;
      gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswer(1.2, 24_000, 30) });
      const id = await qa.openProject(
        `sweep_qa_voice_${(v.model ?? "default").replace(/\W/g, "_")}`,
      );
      let told: ToolResult | undefined;
      qa.server.script(
        askVoiceover({ ...(v.model ? { model: v.model } : {}), style: v.style }),
        (round: Round) => {
          told = voiceToolResult(round);
          return plainText("Recording the narration.");
        },
        plainText("The narration is ready."),
      );
      const priced = startTimer(waitName("generation", "a voice-over's price in the approval bar"));
      await qa.send("Record a short welcome narration");
      await expect(gen.priceLine).toHaveText("Up to 4 credits · you have 488 left", {
        timeout: 15_000,
      });
      priced.stop();
      const [quote] = gen.desk.quotes;
      expect(quote.args).toEqual({ model: v.runs, text: "x".repeat(VOICE_TEXT.length) });

      const landed = startTimer(waitName("generation", "Allow to a 3.8 voice-over in the library"));
      await gen.allowButton.click();
      const row = await gen.settled(String((await gen.placeholder(id)).id), id);
      landed.stop();
      expect(row.status).toBeUndefined();
      expect(row).toMatchObject({
        kind: "audio",
        source: { origin: "generated", model: v.runs, prompt: VOICE_TEXT, duration_s: 1.2 },
      });
      const note = String(v.style).trim();
      expect((gen.desk.calls("voiceover")[0].body as { args?: unknown }).args).toEqual({
        model: v.runs,
        text: VOICE_TEXT,
        style: note,
        voice: "Charon",
        language: "",
      });
      await expect(qa.reply("The narration is ready.")).toBeVisible({ timeout: 20_000 });
      expect(told?.result).toMatchObject({ ok: true, model: v.runs, style: note, voice: "Charon" });
      expect(gen.desk.calls()).toHaveLength(1);
    });

  for (const blank of ["", "  \t\n "])
    test(`a blank note (${JSON.stringify(blank)}) is no note: neither the price question nor the paid call carries one, and the agent hears style null`, async ({
      qa,
      gen,
    }) => {
      gen.desk.quote.voiceover = 3;
      gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswer(1.0) });
      const id = await qa.openProject("sweep_qa_voice_blank");
      const { told } = await askAndAllow(
        qa,
        gen,
        id,
        "Record a short welcome narration",
        { style: blank },
        "Recording the narration.",
        plainText("The narration is ready."),
      );
      expect(gen.desk.quotes.map((q) => q.args)).toEqual([
        { model: FLASH, text: "x".repeat(VOICE_TEXT.length) },
      ]);
      const sent = (gen.desk.calls("voiceover")[0].body as { args: Record<string, unknown> }).args;
      expect(sent).not.toHaveProperty("style");
      expect(sent).toEqual({ model: FLASH, text: VOICE_TEXT, voice: "Charon", language: "" });
      expect(told?.result).toMatchObject({ ok: true, style: null });
      await gen.settled(String((await gen.placeholder(id)).id), id);
    });

  test("a long script in several scripts: the price question carries a stand-in exactly as long as the words, never the words or the note, and the paid call carries the words whole", async ({
    qa,
    gen,
  }) => {
    // 6,000 characters: past the server's 5,000-character cut, Devanagari and an emoji (one character, two
    // UTF-16 units) in it, so a length counted in code units, or the note counted in, shows up.
    const unit = "नमस्ते, welcome back 🎬 to the paper boat workshop. ";
    const words = unit.repeat(Math.ceil(6_000 / Array.from(unit).length));
    const script = Array.from(words).slice(0, 6_000).join("").trim();
    const codePoints = Array.from(script).length;
    expect(script.length).toBeGreaterThan(codePoints);
    gen.desk.quote.voiceover = 40;
    gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswer(2.0) });
    const id = await qa.openProject("sweep_qa_voice_long");
    const priced = startTimer(
      waitName("generation", "a 6,000-character voice-over's price in the approval bar"),
    );
    let told: ToolResult | undefined;
    qa.server.script(
      askVoiceover({ text: script, style: "warm" }),
      (round: Round) => {
        told = voiceToolResult(round);
        return plainText("Recording the long narration.");
      },
      plainText("The narration is ready."),
    );
    await qa.send("Narrate the whole workshop script");
    await expect(gen.priceLine).toHaveText("Up to 40 credits · you have 488 left", {
      timeout: 15_000,
    });
    priced.stop();
    const [quote] = gen.desk.quotes;
    expect(quote.args.model).toBe(FLASH);
    expect(String(quote.args.text)).toMatch(/^x+$/);
    expect(String(quote.args.text).length).toBe(codePoints);
    expect(quote.args).not.toHaveProperty("style");
    await gen.allowButton.click();
    await expect(qa.reply("Recording the long narration.")).toBeVisible({ timeout: 20_000 });
    const sent = (gen.desk.calls("voiceover")[0].body as { args: Record<string, unknown> }).args;
    expect(sent.text).toBe(script);
    expect(sent.style).toBe("warm");
    expect(told?.result).toMatchObject({ ok: true, style: "warm" });
    const row = await gen.settled(String((await gen.placeholder(id)).id), id);
    expect(row.status).toBeUndefined();
  });

  test("a voice or a model the app does not offer is refused before anything is sent: no price, no placeholder, no paid call", async ({
    qa,
    gen,
  }) => {
    const told: ToolResult[] = [];
    let quotesAfterModel = -1;
    // A voice model that does not exist (a later Gemini voice the agent might guess) is not one of the tool's choices: it offers
    // the two 3.8 voices, and takes the names of the voices they replace.
    qa.server.script(
      callTools([
        {
          name: "generate_voiceover",
          arguments: { text: VOICE_TEXT, model: "gemini-3.9-flash-tts" },
        },
      ]),
      (round: Round) => {
        told.push(...round.toolResults);
        quotesAfterModel = gen.desk.quotes.length;
        return callTools([
          { name: "generate_voiceover", arguments: { text: VOICE_TEXT, voice: "Morgan" } },
        ]);
      },
      (round: Round) => {
        told.push(...round.toolResults);
        return plainText("Neither of those is available.");
      },
    );
    const id = await qa.openProject("sweep_qa_voice_refused");
    await qa.send("Record it with the 3.9 voice, then with Morgan");
    await gen.allowButton.click();
    await expect.poll(() => told.length, { timeout: 20_000 }).toBe(1);
    await gen.allowButton.click();
    await expect(qa.reply("Neither of those is available.")).toBeVisible({ timeout: 20_000 });
    await qa.idle();
    expect(quotesAfterModel).toBe(0);
    test.info().annotations.push({
      type: "price questions for a voice the tool refuses",
      description: String(gen.desk.quotes.length - quotesAfterModel),
    });
    expect(gen.desk.calls()).toHaveLength(0);
    expect(await gen.generatedRows(id)).toHaveLength(0);
    expect(told.map((t) => String(t.result.error))).toEqual([
      expect.stringMatching(
        /unknown tts model 'gemini-3\.9-flash-tts'; options: gemini-3\.8-flash-tts, gemini-3\.8-flash-lite-tts/,
      ),
      expect.stringMatching(/unknown voice 'Morgan'/),
    ]);
  });

  test("list_models offers the two 3.8 voices, each under a name of its own", async ({ qa }) => {
    let models: Array<Record<string, unknown>> = [];
    qa.server.script(
      callTools([{ name: "list_models", arguments: { type: "audio" } }]),
      (round: Round) => {
        models = (round.toolResults[0]?.result?.models as typeof models) ?? [];
        return plainText("Here are the voices.");
      },
    );
    await qa.openProject("sweep_qa_voice_models");
    await qa.send("Which voice models can you use?");
    await expect(qa.reply("Here are the voices.")).toBeVisible({ timeout: 20_000 });
    const tts = models.filter((m) => m.category === "tts");
    expect(tts.map((m) => [m.id, m.label])).toEqual([
      [FLASH, "Gemini 3.8 Flash TTS"],
      [FLASH_LITE, "Gemini 3.8 Flash-Lite TTS"],
    ]);
    // Never two choices under one name (the owner, 9 Dec 2026).
    const labels = models.map((m) => String(m.label));
    expect(new Set(labels).size).toBe(labels.length);
    // Nothing the agent is shown still names a voice Google shuts down on 18 Dec 2026.
    expect(JSON.stringify(models)).not.toMatch(
      /3\.1 Flash|2\.5 (Flash|Pro)|preview-tts|tts-preview|gemini-tts-/,
    );
  });

  // The server's failed answers, in the shapes it gives them: inline (a server that keeps no orders) and
  // as a failed order, whose code the app acts on only for a busy vendor and an empty wallet. The words are
  // the server's own; whatever the code, the person and the agent get them, and nothing is sent again.
  const FAILURES: Array<{ name: string; how: "inline" | "order"; code?: string; words: string }> = [
    {
      name: "inline, no audio came back",
      how: "inline",
      words:
        "voiceover returned no audio (possibly content-filtered); try different text/voice/style",
    },
    {
      name: "a failed order the provider refused",
      how: "order",
      code: "provider_refused",
      words:
        "The AI provider refused this request. Try rewording it, or changing what you attached. Nothing was charged to you.",
    },
    {
      name: "a failed order with no audio",
      how: "order",
      code: "generation_failed",
      words:
        "voiceover returned no audio (possibly content-filtered); try different text/voice/style. Nothing was charged to you.",
    },
    {
      name: "a failed order whose audio could not be read, with a code this app does not know",
      how: "order",
      code: "audio_not_readable",
      words:
        "voiceover returned audio that could not be read: it has no samples. Nothing was charged to you.",
    },
  ];
  for (const f of FAILURES)
    test(`a failed voice-over (${f.name}): the placeholder fails with the server's words, nothing lands, the person and the agent are told, nothing is sent again${f.how === "order" ? ", and placing it says why" : ""}`, async ({
      qa,
      gen,
    }) => {
      gen.desk.quote.voiceover = 3;
      const failed: Answer = { result: { ok: false, error: f.words } };
      gen.desk.next(
        "voiceover",
        f.how === "inline"
          ? { kind: "inline", answer: failed }
          : { kind: "order", answer: voiceAnswer(1.5) },
      );
      const id = await qa.openProject("sweep_qa_voice_failed");
      let placeTold: ToolResult | undefined;
      let timer =
        f.how === "inline"
          ? startTimer(
              waitName("generation", "asking to a voice-over failed inline, on its placeholder"),
            )
          : null;
      // An inline failure comes back with the paid call, while the turn may still be running: the agent hears
      // of it in a later round, answered here.
      const asked = await askAndAllow(
        qa,
        gen,
        id,
        "Record a short welcome narration",
        { style: VOICE_STYLE },
        "Recording the narration.",
        ...(f.how === "inline" ? [plainText("The voice-over could not be made.")] : []),
      );
      const ref = String(asked.told?.result?.media_ref ?? asked.ref);
      expect(ref).toBe(asked.ref);
      if (f.how === "order") {
        // Told after the turn: the agent tries to place it, then tells the person.
        qa.server.script(
          () => placeWhole(ref),
          (round: Round) => {
            placeTold = round.toolResults.find((r) => r.name === "add_clips");
            return plainText("The voice-over could not be made.");
          },
        );
        timer = startTimer(
          waitName("generation", "a failed voice-over order to its failed placeholder"),
        );
        gen.desk.fail(f.words, { code: f.code });
      }
      const row = await gen.settled(ref, id, 45_000);
      timer?.stop();
      expect(row).toMatchObject({ status: "failed", error: f.words });
      expect(await gen.fileOf(row)).toBeNull();
      await expect(qa.pane.getByText(`a voiceover failed — ${f.words}`)).toBeVisible({
        timeout: 20_000,
      });
      await expect
        .poll(() => agentWasTold(qa, /a voiceover FAILED: /), { timeout: 20_000 })
        .toBe(true);
      expect(agentWasTold(qa, new RegExp(f.words.slice(0, 40).replace(/[()]/g, "\\$&")))).toBe(
        true,
      );
      await qa.idle();
      if (f.how === "order") {
        await expect(qa.reply("The voice-over could not be made.")).toBeVisible({
          timeout: 30_000,
        });
        await qa.idle();
        expect(String(placeTold?.result?.error)).toContain(`'${ref}' failed to generate`);
        expect(gen.desk.order().acks).toBe(0);
      }
      expect(clipsOf(await qa.savedTimeline(id))).toHaveLength(0);
      expect(gen.desk.calls()).toHaveLength(1);
    });

  test("the app is quit while the voice-over is being made: after a restart the same order is collected once, and it is as long as its samples, not its bill", async ({
    qa,
    gen,
  }) => {
    gen.desk.quote.voiceover = 3;
    // 1.5 s of speech billed as 2.4 s (60 audio tokens).
    gen.desk.next("voiceover", { kind: "order", answer: voiceAnswer(1.5, 24_000, 60) });
    const name = "sweep_qa_voice_restart";
    const id = await qa.openProject(name);
    const { ref } = await askAndAllow(
      qa,
      gen,
      id,
      "Record a short welcome narration",
      { style: VOICE_STYLE },
      "Recording the narration.",
    );
    const orderId = gen.desk.order().id;
    expect((await gen.row(ref, id))?.status).toBe("generating");

    qa.server.script(plainText("Noted."), plainText("Noted."));
    const reopened = startTimer(waitName("generation", "restart with a voice-over being made"));
    expect(await reopenWith(qa, name)).toBe(id);
    reopened.stop();
    await expect.poll(() => gen.desk.order(orderId).polls, { timeout: 30_000 }).toBeGreaterThan(0);
    gen.desk.finish(orderId);
    const landed = startTimer(
      waitName("generation", "a finished voice-over order into the library after a restart"),
    );
    const row = await gen.settled(ref, id, 45_000);
    landed.stop();
    expect(row.status).toBeUndefined();
    expect(row).toMatchObject({ source: { duration_s: 1.5, sample_rate: 24_000, channels: 1 } });
    expect(wavSeconds((await gen.fileOf(row))!).seconds).toBe(1.5);
    await expect.poll(() => gen.desk.order(orderId).acks, { timeout: 10_000 }).toBe(1);
    expect(gen.desk.calls()).toHaveLength(1);
    expect(gen.desk.orders.size).toBe(1);
  });

  test("an order an older app started (an old voice id), finished by a server from before the 3.8 voices: after the update it lands, measured from its samples", async ({
    qa,
    gen,
  }) => {
    gen.desk.quote.voiceover = 3;
    gen.desk.next("voiceover", { kind: "order", answer: voiceAnswer(1.5) });
    const name = "sweep_qa_voice_older";
    const id = await qa.openProject(name);
    const { ref } = await askAndAllow(
      qa,
      gen,
      id,
      "Record a short welcome narration",
      {},
      "Recording the narration.",
    );
    const orderId = gen.desk.order().id;

    qa.server.script(plainText("Noted."), plainText("Noted."));
    const whileClosed = async (): Promise<void> => {
      // What an older app left on disk: the job and the placeholder name the voice it asked for, 3.1 Flash.
      const dir = qa.shell.projectDir(id);
      const rewritten: string[] = [];
      for (const rel of ["internals/jobs.json", "internals/library.json"]) {
        const file = path.join(dir, rel);
        const text = await fsp.readFile(file, "utf8").catch(() => "");
        if (!text.includes(FLASH)) continue;
        await fsp.writeFile(file, text.split(FLASH).join("gemini-3.1-flash-tts-preview"));
        rewritten.push(rel);
      }
      expect(rewritten).toContain("internals/library.json");
      test
        .info()
        .annotations.push({ type: "named the old voice in", description: rewritten.join(", ") });
      // And the server that finished it wrote the answer as production main does today.
      gen.desk.order(orderId).answer = olderServerAnswer(1.25);
      gen.desk.finish(orderId);
    };
    expect(await reopenWith(qa, name, whileClosed)).toBe(id);
    const row = await gen.settled(ref, id, 45_000);
    expect(row.status).toBeUndefined();
    expect(row).toMatchObject({ source: { duration_s: 1.25, sample_rate: 24_000, channels: 1 } });
    expect(wavSeconds((await gen.fileOf(row))!).seconds).toBe(1.25);
    await expect.poll(() => gen.desk.order(orderId).acks, { timeout: 10_000 }).toBe(1);
    expect(gen.desk.calls()).toHaveLength(1);
    expect((await savedJobs(qa, id)).map((j) => j.status)).not.toContain("failed");
  });

  test("placed with no length once it has landed, the clip is exactly as long as the speech (not the bill); going back from the message takes it off and Undo restore puts it back", async ({
    qa,
    gen,
  }) => {
    gen.desk.quote.voiceover = 3;
    // 1.5 s of speech billed as 2.4 s: a clip placed by the bill would be 72 frames instead of 45.
    gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswer(1.5, 24_000, 60) });
    const id = await qa.openProject("sweep_qa_voice_place");
    const asked = "Record a short welcome narration and put it at the start";
    let ref = "";
    let placed: ToolResult | undefined;
    qa.server.script(
      askVoiceover({ style: VOICE_STYLE }),
      (round: Round) => {
        ref = String(voiceToolResult(round)?.result?.media_ref ?? "");
        return plainText("Recording the narration.");
      },
      // Woken when it has landed: place it whole, as the tool's text says.
      () => placeWhole(ref),
      (round: Round) => {
        placed = round.toolResults.find((r) => r.name === "add_clips");
        return plainText("The narration is on the timeline.");
      },
    );
    await qa.send(asked);
    await gen.allowButton.click();
    await expect(qa.reply("The narration is on the timeline.")).toBeVisible({ timeout: 30_000 });
    await qa.idle();
    expect(placed?.result?.ok).toBe(true);
    const placedTimeline = await qa.savedTimeline(id);
    const clips = clipsOf(placedTimeline);
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ media_ref: ref, timeline_in: 0 });
    const fps = Number((placedTimeline as { canvas?: { fps?: number } }).canvas?.fps);
    expect(fps).toBe(30);
    expect(lengthOf(clips[0])).toBe(45);
    const row = (await gen.row(ref, id))!;
    expect(row).toMatchObject({ source: { duration_s: 1.5 } });
    expect(wavSeconds((await gen.fileOf(row))!).seconds).toBe(1.5);
    await expect(qa.timelineClip(String(clips[0].id))).toBeVisible();

    // The way back is the person's own message: its Restore Checkpoint takes the timeline back to
    // before the request (the narration leaves the timeline and stays in the library) and puts the
    // request back in the box; Undo restore puts the narration back. (The app's note that woke the
    // assistant to place it has a Restore Checkpoint too, but going back from it would put the app's
    // note in the box as if the person had typed it.)
    await qa.restoreCheckpoint(asked);
    await expect(qa.timelineClip(String(clips[0].id))).toHaveCount(0);
    await expect.poll(async () => clipsOf(await qa.savedTimeline(id))).toHaveLength(0);
    expect(await gen.row(ref, id)).toMatchObject({ source: { duration_s: 1.5 } });
    await expect(qa.composer).toHaveValue(asked);
    await qa.undoRestore();
    await expect(qa.timelineClip(String(clips[0].id))).toBeVisible();
    await expect.poll(async () => clipsOf(await qa.savedTimeline(id))).toEqual(clips);
    await expect(qa.composer).toHaveValue("");
    expect(gen.desk.calls()).toHaveLength(1);
  });

  test("a stereo 48 kHz answer in a 24 fps project: the WAV says 48 kHz and two channels, and the clip placed whole is 36 frames for 1.5 s", async ({
    qa,
    gen,
  }) => {
    gen.desk.quote.voiceover = 3;
    gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswerOf(1.5, 48_000, 2, 60) });
    const id = await qa.openProject("sweep_qa_voice_stereo");
    let ref = "";
    qa.server.script(
      callTools([{ name: "set_project_settings", arguments: { fps: 24, size: null } }]),
      askVoiceover({}),
      (round: Round) => {
        ref = String(voiceToolResult(round)?.result?.media_ref ?? "");
        return plainText("Recording the narration.");
      },
      () => placeWhole(ref, 24),
      plainText("The narration starts at one second."),
    );
    await qa.send("Make the project 24 fps, then record a welcome and start it at one second");
    await gen.allowButton.click();
    await expect(qa.reply("The narration starts at one second.")).toBeVisible({ timeout: 30_000 });
    await qa.idle();
    const timeline = await qa.savedTimeline(id);
    expect((timeline as { canvas?: { fps?: number } }).canvas?.fps).toBe(24);
    const [clip] = clipsOf(timeline);
    expect(clip).toMatchObject({ media_ref: ref, timeline_in: 24 });
    expect(lengthOf(clip)).toBe(36);
    const row = (await gen.row(ref, id))!;
    expect(row).toMatchObject({ source: { duration_s: 1.5, sample_rate: 48_000, channels: 2 } });
    expect(wavSeconds((await gen.fileOf(row))!)).toEqual({
      seconds: 1.5,
      rate: 48_000,
      channels: 2,
    });
  });

  test("a project saved by an earlier app, with a voice-over of a retired voice on its timeline, opens as it was, and its voice-over is placed again at its own length", async ({
    qa,
    gen,
  }) => {
    gen.desk.quote.voiceover = 3;
    gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswer(1.5) });
    const name = "sweep_qa_voice_oldproject";
    const id = await qa.openProject(name);
    let ref = "";
    qa.server.script(
      askVoiceover({ style: VOICE_STYLE }),
      (round: Round) => {
        ref = String(voiceToolResult(round)?.result?.media_ref ?? "");
        return plainText("Recording the narration.");
      },
      () => placeWhole(ref),
      plainText("The narration is on the timeline."),
    );
    await qa.send("Record a short welcome narration and put it at the start");
    await gen.allowButton.click();
    await expect(qa.reply("The narration is on the timeline.")).toBeVisible({ timeout: 30_000 });
    await qa.idle();
    expect(clipsOf(await qa.savedTimeline(id))).toHaveLength(1);

    // What an earlier app saved for the same voice-over: the library row names 3.1 Flash and its prompt
    // carries the note in front of the words, as those apps sent it.
    let oldRow: Record<string, unknown> = {};
    let oldClips: Array<Record<string, unknown>> = [];
    const whileClosed = async (): Promise<void> => {
      const dir = qa.shell.projectDir(id);
      const libFile = path.join(dir, "internals", "library.json");
      const lib = JSON.parse(await fsp.readFile(libFile, "utf8")) as {
        clips: Array<Record<string, unknown>>;
      };
      const row = lib.clips.find((c) => c.id === ref)!;
      row.source = {
        ...(row.source as Record<string, unknown>),
        model: "gemini-3.1-flash-tts-preview",
        prompt: `${VOICE_STYLE}: ${VOICE_TEXT}`,
      };
      oldRow = JSON.parse(JSON.stringify(row)) as Record<string, unknown>;
      await fsp.writeFile(libFile, JSON.stringify(lib, null, 2));
      oldClips = clipsOf(await qa.savedTimeline(id));
    };
    qa.server.script(
      () => placeWhole(ref, 60),
      plainText("The narration plays again at two seconds."),
    );
    const opened = startTimer(
      waitName("generation", "opening a project with an earlier app's voice-over"),
    );
    expect(await reopenWith(qa, name, whileClosed)).toBe(id);
    opened.stop();
    expect(await gen.row(ref, id)).toEqual(oldRow);
    expect(clipsOf(await qa.savedTimeline(id))).toEqual(oldClips);
    await expect(qa.timelineClip(String(oldClips[0].id))).toBeVisible();

    await qa.send("Play the narration again at two seconds");
    await expect(qa.reply("The narration plays again at two seconds.")).toBeVisible({
      timeout: 20_000,
    });
    await qa.idle();
    const clips = clipsOf(await qa.savedTimeline(id));
    expect(clips).toHaveLength(2);
    expect(clips.map((c) => [c.timeline_in, lengthOf(c)])).toEqual([
      [0, 45],
      [60, 45],
    ]);
    expect(await gen.row(ref, id)).toEqual(oldRow);
    expect(gen.desk.calls()).toHaveLength(1);
  });
});

// QA of the clearer voice names (art-daddy/artdaddy#158 at c3ed66bd): what a person or the agent is offered, how the old names
// are still taken, and a project an earlier app saved.
test.describe("the voice names: two on offer, the old names still taken", () => {
  test.setTimeout(150_000);

  test("list_models and the tool's own choices offer the same two voices, each once under its own name, and the default is the first", async ({
    qa,
  }) => {
    const answers: Array<Record<string, unknown>> = [];
    qa.server.script(
      callTools([{ name: "list_models", arguments: { type: "audio" } }]),
      (round: Round) => {
        answers.push(round.toolResults[0]?.result ?? {});
        return callTools([{ name: "list_models", arguments: {} }]);
      },
      (round: Round) => {
        answers.push(round.toolResults[0]?.result ?? {});
        return plainText("Here are the models.");
      },
    );
    await qa.openProject("sweep_qa_voice_names");
    await qa.send("Which models can you use?");
    await expect(qa.reply("Here are the models.")).toBeVisible({ timeout: 20_000 });
    expect(answers).toHaveLength(2);
    for (const [i, answer] of answers.entries()) {
      const models = answer.models as Array<Record<string, unknown>>;
      const tts = models.filter((m) => m.category === "tts");
      expect(
        tts.map((m) => [m.id, m.label]),
        `list ${i}`,
      ).toEqual([
        [FLASH, "Gemini 3.8 Flash TTS"],
        [FLASH_LITE, "Gemini 3.8 Flash-Lite TTS"],
      ]);
      const labels = models.map((m) => String(m.label));
      expect(new Set(labels).size, `labels of list ${i}`).toBe(labels.length);
      const ids = models.map((m) => String(m.id));
      expect(new Set(ids).size, `ids of list ${i}`).toBe(ids.length);
      expect((answer.defaults as Record<string, unknown>).tts, `default of list ${i}`).toBe(FLASH);
    }
    // The tool's own schema (what the agent is sent) offers the same two, the default named.
    const catalog = JSON.parse(
      await fsp.readFile(path.resolve("src/contract/catalog.json"), "utf8"),
    ) as {
      tools: Array<{
        name: string;
        parameters: { properties: { model: { enum: string[]; description: string } } };
      }>;
    };
    const model = catalog.tools.find((t) => t.name === "generate_voiceover")!.parameters.properties
      .model;
    expect(model.enum).toEqual([FLASH, FLASH_LITE]);
    expect(model.description).toContain(`default ${FLASH}`);
  });

  // The names an older chat, a note or a library row may carry that are not the app's own ids: Google's ids and the labels.
  const OLD_NAMES: Array<{ named: string; runs: string }> = [
    { named: "gemini-2.5-flash-preview-tts", runs: FLASH_LITE },
    { named: "Gemini 2.5 Flash TTS", runs: FLASH_LITE },
    { named: "gemini-2.5-pro-preview-tts", runs: FLASH },
    { named: "Gemini 2.5 Pro TTS", runs: FLASH },
    { named: "gemini-3.1-flash-tts-preview", runs: FLASH },
  ];
  for (const o of OLD_NAMES)
    test(`the old name '${o.named}' is accepted and runs ${o.runs}: the price question and the paid call name the same model`, async ({
      qa,
      gen,
    }) => {
      gen.desk.quote.voiceover = 4;
      gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswer(1.2, 24_000, 30) });
      const id = await qa.openProject("sweep_qa_voice_oldname");
      let told: ToolResult | undefined;
      qa.server.script(
        askVoiceover({ model: o.named, style: VOICE_STYLE }),
        (round: Round) => {
          told = voiceToolResult(round);
          return plainText("Recording the narration.");
        },
        plainText("The narration is ready."),
      );
      await qa.send("Record a short welcome narration");
      await expect(gen.priceLine).toHaveText("Up to 4 credits · you have 488 left", {
        timeout: 15_000,
      });
      await gen.allowButton.click();
      const row = await gen.settled(String((await gen.placeholder(id)).id), id);
      expect(row.status).toBeUndefined();
      const [quote] = gen.desk.quotes;
      const [call] = gen.desk.calls("voiceover");
      expect(quote.args.model).toBe(o.runs);
      expect((call.body as { args: Record<string, unknown> }).args).toMatchObject({
        model: o.runs,
        text: VOICE_TEXT,
        style: VOICE_STYLE,
      });
      expect(row).toMatchObject({ source: { model: o.runs } });
      expect(told?.result).toMatchObject({ ok: true, model: o.runs });
      expect(gen.desk.calls()).toHaveLength(1);
    });

  test("a project an earlier app saved, with a voice-over made on an old voice: it opens unchanged, and a new voice-over from it runs the mapped 3.8 voice", async ({
    qa,
    gen,
  }) => {
    gen.desk.quote.voiceover = 3;
    gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswer(1.5) });
    gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswer(1.0) });
    const name = "sweep_qa_voice_oldproject_new";
    const id = await qa.openProject(name);
    let oldRef = "";
    qa.server.script(
      askVoiceover({ style: VOICE_STYLE }),
      (round: Round) => {
        oldRef = String(voiceToolResult(round)?.result?.media_ref ?? "");
        return plainText("Recording the narration.");
      },
      () => placeWhole(oldRef),
      plainText("The narration is on the timeline."),
    );
    await qa.send("Record a short welcome narration and put it at the start");
    await gen.allowButton.click();
    await expect(qa.reply("The narration is on the timeline.")).toBeVisible({ timeout: 30_000 });
    await qa.idle();

    // As an earlier app saved it: Google's id of 2.5 Flash in the library row, the note in front of the words.
    let oldRow: Record<string, unknown> = {};
    let oldClips: Array<Record<string, unknown>> = [];
    const whileClosed = async (): Promise<void> => {
      const libFile = path.join(qa.shell.projectDir(id), "internals", "library.json");
      const lib = JSON.parse(await fsp.readFile(libFile, "utf8")) as {
        clips: Array<Record<string, unknown>>;
      };
      const row = lib.clips.find((c) => c.id === oldRef)!;
      row.source = {
        ...(row.source as Record<string, unknown>),
        model: "gemini-2.5-flash-preview-tts",
        prompt: `${VOICE_STYLE}: ${VOICE_TEXT}`,
      };
      oldRow = JSON.parse(JSON.stringify(row)) as Record<string, unknown>;
      await fsp.writeFile(libFile, JSON.stringify(lib, null, 2));
      oldClips = clipsOf(await qa.savedTimeline(id));
    };
    expect(await reopenWith(qa, name, whileClosed)).toBe(id);
    expect(await gen.row(oldRef, id)).toEqual(oldRow);
    expect(clipsOf(await qa.savedTimeline(id))).toEqual(oldClips);
    await expect(qa.timelineClip(String(oldClips[0].id))).toBeVisible();

    // The person (the agent) still asks for the voice the old project used, by the name its row carries.
    let newRef = "";
    qa.server.script(
      askVoiceover({
        model: "gemini-tts-flash-2.5",
        text: "A second line for the same project.",
        style: "bright",
      }),
      (round: Round) => {
        newRef = String(voiceToolResult(round)?.result?.media_ref ?? "");
        return plainText("Recording the second line.");
      },
      plainText("The second line is ready."),
    );
    await qa.send("Record one more line for this project in the voice it used");
    await expect(gen.priceLine).toHaveText("Up to 3 credits · you have 488 left", {
      timeout: 15_000,
    });
    await gen.allowButton.click();
    await expect(qa.reply("Recording the second line.")).toBeVisible({ timeout: 20_000 });
    const row = await gen.settled(newRef, id);
    expect(row.status).toBeUndefined();
    expect(row).toMatchObject({
      source: { model: FLASH_LITE, prompt: "A second line for the same project." },
    });
    expect(gen.desk.quotes.map((q) => q.args.model)).toEqual([FLASH, FLASH_LITE]);
    expect(
      gen.desk.calls("voiceover").map((c) => (c.body as { args: { model: string } }).args.model),
    ).toEqual([FLASH, FLASH_LITE]);
    expect(await gen.row(oldRef, id)).toEqual(oldRow);
    expect(clipsOf(await qa.savedTimeline(id))).toEqual(oldClips);
  });
});
