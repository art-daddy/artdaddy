// #338: a setting the model does not have is refused before the person is asked: no card, no price
// question, no paid call, no placeholder, and the reply says which model can.
import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { callTools, type Round } from "../agent-and-models/lib/reply";
import { expect, test } from "./lib/gen";

const CASES: Array<[string, string, Record<string, unknown>, RegExp]> = [
  [
    "a size it does not make (image)",
    "generate_image",
    { prompt: "a kite", model: "gpt-image-1.5", resolution: "4K" },
    /gpt-image-1\.5 has no choice of size, it makes 1K: leave resolution out \(models with 4K: [a-z0-9.-]+/,
  ],
  [
    "a quality it does not have",
    "generate_image",
    { prompt: "a kite", model: "nano-banana-2", quality: "max" },
    /nano-banana-2 has no choice of quality: leave quality out \(models with max: gpt-image-2\.6-sunburst/,
  ],
  [
    "a size it does not make (video)",
    "generate_video",
    { prompt: "a kite", model: "veo-3.1-fast", resolution: "4k" },
    /veo-3\.1-fast resolution must be one of \["720p","1080p"\]; models with 4k: gemini-omni-1\.2-flash/,
  ],
  [
    "a length it does not make",
    "generate_video",
    { prompt: "a kite", duration: 10 },
    /duration must be one of \[4,6,8\] seconds/,
  ],
  [
    "a seed on the default image model",
    "generate_image",
    { prompt: "a kite", seed: 7 },
    /gpt-image-2\.6-sunburst takes no seed: leave seed out, or use a model that takes one: nano-banana, nano-banana-pro,/,
  ],
  [
    "a seed on a music model without one",
    "generate_music",
    { prompt: "calm piano", model: "lyria-3-clip", seed: 7 },
    /lyria-3-clip takes no seed: use a model that takes one \(lyria\)/,
  ],
  [
    "lyrics on a model that takes none",
    "generate_music",
    { prompt: "calm piano", lyrics: "la la la" },
    /lyria takes no lyrics: use a model that takes them \(lyria-3-clip, lyria-3-pro\)/,
  ],
  [
    "a style note on a model that takes none",
    "generate_music",
    { prompt: "calm piano", style_instructions: "lofi" },
    /lyria takes no style_instructions: use a model that takes them \(lyria-3-clip, lyria-3-pro\)/,
  ],
  [
    "vocals from the instrumental model",
    "generate_music",
    { prompt: "calm piano", instrumental: false },
    /lyria takes no vocals: use a model that takes them \(lyria-3-clip, lyria-3-pro\), or leave instrumental on/,
  ],
  [
    "a silent clip on a model that always makes sound",
    "generate_video",
    { prompt: "a kite", generate_audio: false },
    /gemini-omni-1\.2-flash always makes its audio: leave generate_audio on, or choose a Veo model/,
  ],
  [
    "too many reference pictures",
    "generate_image",
    { prompt: "a kite", model: "nano-banana-2-lite", reference_images: ["a", "b"] },
    /nano-banana-2-lite supports at most 1 reference image\(s\) per ArtDaddy request; got 2\./,
  ],
];

test.describe("#338: what a model cannot make is refused before the person is asked", () => {
  test.setTimeout(240_000);

  test("each refusal: no card, nothing priced or sent, and the reply names what to do", async ({
    qa,
    gen,
  }) => {
    const told: Round["toolResults"] = [];
    gen.desk.quote.generate_image = 6;
    gen.desk.quote.generate_video = 40;
    gen.desk.quote.music = 8;
    const reply = (round: Round) => {
      if (round.toolResults.length) {
        told.push(...round.toolResults);
        return plainText("Understood.");
      }
      const i = CASES.findIndex((_, n) => round.userText.includes(`refusal case ${n}.`));
      return i < 0
        ? plainText("Noted.")
        : callTools([{ name: CASES[i][1], arguments: CASES[i][2] }]);
    };
    qa.server.script(...Array.from({ length: 40 }, () => reply));
    const id = await qa.openProject("sweep_qa338_refusals");
    for (const [i, [what, , , says]] of CASES.entries()) {
      const before = { told: told.length, quotes: gen.desk.quotes.length };
      await qa.send(`refusal case ${i}.`);
      let card: string[] = [];
      await expect
        .poll(async () => (await gen.denyButton.isVisible()) || told.length > before.told, {
          timeout: 30_000,
        })
        .toBe(true);
      if (await gen.denyButton.isVisible()) {
        card = await gen.approvalBar.locator("p").allInnerTexts();
        await gen.denyButton.click();
        await expect.poll(() => told.length, { timeout: 30_000 }).toBeGreaterThan(before.told);
      }
      await qa.idle();
      const error = String(told.at(-1)?.result?.error ?? JSON.stringify(told.at(-1)?.result));
      const quotes = gen.desk.quotes.length - before.quotes;
      console.log(
        `[qa338] refusal "${what}" card=${JSON.stringify(card)} quotes=${quotes} reply=${error}`,
      );
      expect.soft(card, `${what}: no card`).toEqual([]);
      expect.soft(quotes, `${what}: no price question`).toBe(0);
      expect.soft(error, `${what}: reply`).toMatch(says);
    }
    expect(gen.desk.calls()).toHaveLength(0);
    expect(await gen.generatedRows(id)).toHaveLength(0);
  });
});
