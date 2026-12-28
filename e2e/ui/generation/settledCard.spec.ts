// #338: a call that names no model gets every setting filled in before the person is asked: the
// Allow card names what will be made, and an Allow sends exactly that. "What to leave out" shows on
// the card and goes in the request once, on a model with a field for it and on one without.
import { readFileSync } from "node:fs";

import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { callTools, type Round } from "../agent-and-models/lib/reply";
import type { AgentRig } from "../agent-and-models/lib/qa";
import { imageAnswer, musicAnswer, videoAnswer, voiceAnswer } from "./lib/genDesk";
import { expect, test, WAKE_LEAD, type GenRig } from "./lib/gen";

const FOUR_SECONDS = readFileSync("e2e/ui/generation/fixtures/media/four_seconds.mp4");

type Call = { name: string; arguments: Record<string, unknown> };
type Told = Round["toolResults"];

/** Every model round: the call the person's message asks for, else words. */
function scripted(asks: Record<string, Call>, told: Told) {
  const reply = (round: Round) => {
    if (round.toolResults.length) {
      told.push(...round.toolResults);
      return plainText("Okay.");
    }
    if (!round.userText.startsWith(WAKE_LEAD)) {
      const said = Object.keys(asks).find((k) => round.userText.includes(k));
      if (said) return callTools([asks[said]]);
    }
    return plainText("Noted.");
  };
  return Array.from({ length: 40 }, () => reply);
}

async function newProjectShaped(qa: AgentRig, name: string, aspect: string): Promise<void> {
  await qa.open();
  await qa.page.getByRole("button", { name: "File", exact: true }).click();
  await qa.page
    .getByRole("button", { name: /New Project/i })
    .first()
    .click();
  await qa.page.getByPlaceholder("Project name…").fill(name);
  // The dialog's: the start screen behind it has an Aspect box of its own.
  await qa.page.locator('select[aria-label="Aspect"]').selectOption(aspect);
  await qa.page.getByRole("button", { name: /^Create$/ }).click();
  await qa.page.waitForURL(/\/p\//, { timeout: 30_000 });
  await expect(qa.composer).toBeEnabled({ timeout: 30_000 });
}

/** The bar's lines once it has its price. */
async function cardLines(gen: GenRig): Promise<string[]> {
  await expect(gen.denyButton).toBeVisible({ timeout: 20_000 });
  await expect(gen.priceLine).toBeVisible({ timeout: 10_000 });
  return gen.approvalBar.locator("p").allInnerTexts();
}

/** Send, read the card, Allow, and return the request that was sent once its result landed. */
async function allowAndSent(
  qa: AgentRig,
  gen: GenRig,
  say: string,
  proxy: string,
  told: Told,
): Promise<{ card: string[]; sent: Record<string, unknown> }> {
  const before = gen.desk.calls(proxy).length;
  const replies = told.length;
  const rows = (await gen.generatedRows()).length;
  await qa.send(say);
  const card = await cardLines(gen);
  await gen.allowButton.click();
  await expect.poll(() => gen.desk.calls(proxy).length, { timeout: 30_000 }).toBe(before + 1);
  await expect.poll(() => told.length, { timeout: 30_000 }).toBeGreaterThan(replies);
  await expect
    .poll(async () => (await gen.generatedRows()).filter((r) => !r.status).length, {
      timeout: 40_000,
    })
    .toBeGreaterThan(rows);
  await qa.idle();
  return { card, sent: gen.desk.calls(proxy)[before].body.args as Record<string, unknown> };
}

test.describe("#338: the card names what will be made, and that is what is sent", () => {
  test.setTimeout(240_000);

  for (const aspect of ["16:9", "9:16", "1:1"]) {
    test(`no model named, a ${aspect} project: picture, video, voice-over and music`, async ({
      qa,
      gen,
    }) => {
      const videoShape = aspect === "16:9" ? "16:9" : "9:16"; // Omni has no square.
      gen.desk.quote.generate_image = 6;
      gen.desk.quote.generate_video = 40;
      gen.desk.quote.voiceover = 2;
      gen.desk.quote.music = 8;
      gen.desk.next("generate_image", { kind: "inline", answer: imageAnswer() });
      gen.desk.next("generate_video", { kind: "inline", answer: videoAnswer(FOUR_SECONDS) });
      gen.desk.next("voiceover", { kind: "inline", answer: voiceAnswer(1.5) });
      gen.desk.next("music", { kind: "inline", answer: musicAnswer(2) });
      const told: Told = [];
      const asks: Record<string, Call> = {
        "a picture of a red kite": { name: "generate_image", arguments: { prompt: "a red kite" } },
        "a clip of a paper boat": { name: "generate_video", arguments: { prompt: "a paper boat" } },
        "read this line aloud": {
          name: "generate_voiceover",
          arguments: { text: "The river runs to the sea." },
        },
        "a calm music bed": { name: "generate_music", arguments: { prompt: "calm piano" } },
      };
      qa.server.script(...scripted(asks, told));
      await newProjectShaped(qa, `sweep_qa338_shape_${aspect.replace(":", "x")}`, aspect);

      const cases = [
        {
          say: "a picture of a red kite",
          proxy: "generate_image",
          line: `GPT Image 2.5 Sunburst · ${aspect} · 1K · high · 1 picture`,
          price: "About 6 credits · you have 488 left",
          sent: {
            backend_id: "gpt-image-2.5-sunburst",
            aspect_ratio: aspect,
            quality: "high",
            count: 1,
            prompt: "a red kite",
          },
        },
        {
          say: "a clip of a paper boat",
          proxy: "generate_video",
          line: `Gemini Omni 1.2 Flash · ${videoShape} · 720p · 8 s · with sound`,
          price: "About 40 credits · you have 488 left",
          sent: {
            backend_id: "gemini-omni-1.2-flash",
            aspect_ratio: videoShape,
            duration: 8,
            generate_audio: true,
            prompt: "a paper boat",
          },
        },
        {
          say: "read this line aloud",
          proxy: "voiceover",
          line: "Gemini 3.8 Flash TTS · voice Charon",
          price: "About 2 credits · you have 488 left",
          sent: {
            model: "gemini-3.8-flash-tts",
            voice: "Charon",
            text: "The river runs to the sea.",
          },
        },
        {
          say: "a calm music bed",
          proxy: "music",
          line: "Lyria",
          price: "Up to 8 credits · you have 488 left",
          // The app words the instrumental default into the prompt, as staging does.
          sent: { backend_id: "lyria-002", prompt: "instrumental, calm piano" },
        },
      ];
      for (const c of cases) {
        const { card, sent } = await allowAndSent(qa, gen, c.say, c.proxy, told);
        const quoted = gen.desk.quotes.filter((q) => q.proxy === c.proxy).at(-1)?.args;
        console.log(`[qa338] ${aspect} ${c.proxy} card=${JSON.stringify(card)}`);
        console.log(`[qa338] ${aspect} ${c.proxy} sent=${JSON.stringify(sent)}`);
        console.log(`[qa338] ${aspect} ${c.proxy} quoted=${JSON.stringify(quoted)}`);
        expect.soft(card, `${c.proxy}: settings line`).toContain(c.line);
        expect.soft(card, `${c.proxy}: price line`).toContain(c.price);
        expect.soft(card, `${c.proxy}: says it spends`).toContain("This spends your credits.");
        expect.soft(sent, `${c.proxy}: request`).toMatchObject(c.sent);
        // Nothing sent that the card names differently.
        if (sent.resolution !== undefined)
          expect.soft(card.join("\n"), `${c.proxy}: size`).toContain(` · ${sent.resolution} · `);
        if (c.proxy === "generate_video")
          expect.soft(sent.resolution ?? "720p", "video size sent").toBe("720p");
      }
    });
  }

  test("what to leave out: on the card, and in the request exactly once", async ({ qa, gen }) => {
    const leave = "purple frogs and watermarks";
    const line = `Do not include: ${leave}.`;
    const models: Array<[string, string, boolean]> = [
      ["generate_image", "", false],
      ["generate_video", "", false],
      ["generate_image", "nano-banana-pro", true],
      ["generate_video", "veo-3.1-fast", true],
      ["generate_image", "mai-image-2.7", false],
    ];
    gen.desk.quote.generate_image = 6;
    gen.desk.quote.generate_video = 40;
    gen.desk.next(
      "generate_image",
      ...Array.from({ length: 3 }, () => ({ kind: "inline" as const, answer: imageAnswer() })),
    );
    gen.desk.next(
      "generate_video",
      ...Array.from({ length: 2 }, () => ({
        kind: "inline" as const,
        answer: videoAnswer(FOUR_SECONDS),
      })),
    );
    const told: Told = [];
    const asks: Record<string, Call> = {};
    models.forEach(([name, model], i) => {
      asks[`leave-out case ${i}.`] = {
        name,
        arguments: { prompt: "a quiet pond", negative_prompt: leave, ...(model ? { model } : {}) },
      };
    });
    qa.server.script(...scripted(asks, told));
    await qa.openProject("sweep_qa338_leaveout");
    for (const [i, [name, model, hasField]] of models.entries()) {
      const { card, sent } = await allowAndSent(qa, gen, `leave-out case ${i}.`, name, told);
      console.log(`[qa338] leave ${model || "default"} ${name} card=${JSON.stringify(card)}`);
      console.log(`[qa338] leave ${model || "default"} ${name} sent=${JSON.stringify(sent)}`);
      const where = `${model || "default"} ${name}`;
      expect.soft(card, `${where}: card`).toContain(line);
      const times = JSON.stringify(sent).split("purple frogs").length - 1;
      expect.soft(times, `${where}: times in the request`).toBe(1);
      if (hasField) {
        expect.soft(sent.negative_prompt, `${where}: field`).toBe(leave);
        expect.soft(sent.prompt, `${where}: words`).toBe("a quiet pond");
      } else {
        expect.soft(sent.negative_prompt, `${where}: no field`).toBeUndefined();
        expect.soft(sent.prompt, `${where}: words`).toBe(`a quiet pond\n${line}`);
      }
    }
  });
});
