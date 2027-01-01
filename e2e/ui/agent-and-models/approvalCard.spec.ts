// The card that asks before something paid, something from the internet or a delete: it can be read and answered at every width
// the chat can have, its buttons do not move under the pointer, and a delete says which file. Judged by lib/askCard.ts on the
// drawn page. Nothing paid is called: every card is denied, and the prices are the fake server's.
import path from "node:path";

import { plainText } from "./fixtures/replies/plainText";
import { callsThatAsk, ROOMS, takeRoom, wrongWith, type Call, type Room } from "./lib/askCard";
import { expect, test, type AgentRig } from "./lib/qa";
import { callTools } from "./lib/reply";

const MEDIA = path.resolve("e2e/ui/agent-and-models/fixtures/media");
/** A file name with nowhere to break a line. */
const LONG_NAME = "harbour_at_dawn_final_cut_with_every_correction_from_tuesday_v12.png";
const QUESTION =
  "Which of the people at the long table speaks first, and does anyone answer before the door opens? "
    .repeat(5)
    .slice(0, 400);
const ADDRESS = `https://video.example.org/watch?id=${"aB3dE5gH7j".repeat(10)}`.slice(0, 120);
const LEAVE_OUT = "text, watermark, blurry faces";
const SENTENCE = "I'll take care of that now, as you asked, and tell you when it is done.";

/** The longest a card gets: every setting a picture or a video can name. The other tools are asked with a long text. */
const LONGEST: Record<string, Record<string, unknown>> = {
  generate_image: {
    model: "gpt-image-2.6-sunburst",
    aspect_ratio: "16:9",
    resolution: "1K",
    quality: "medium",
    count: 4,
    negative_prompt: LEAVE_OUT,
  },
  generate_video: {
    model: "gemini-omni-1.2-flash",
    aspect_ratio: "16:9",
    resolution: "1080p",
    duration: 8,
    generate_audio: true,
    negative_prompt: LEAVE_OUT,
  },
  generate_music: { prompt: QUESTION },
  video_ask: { media_ref: "media_gone" },
  video_find_moment: { media_ref: "media_gone" },
  download_video: { url: ADDRESS, output_name: "harbour" },
  get_page_image: { url: ADDRESS },
};

/** A call as long as its card gets. */
const call = (name: string): Call => ({
  name,
  arguments: { prompt: QUESTION, ...LONGEST[name] },
});
const remove = (id: string | string[]): Call => ({
  name: "library_op",
  arguments: { action: "delete", id },
});
const priced = (c: Call) => c.name.startsWith("generate_");

/** The dearest call and a full account: the longest line of price a card has. */
function dear(qa: AgentRig): void {
  qa.server.usage = { ...qa.server.usage, limit: 10_000, used: 1111.12, remaining: 8888.88 };
  qa.server.aiAnswer = (name) =>
    name.endsWith("/quote")
      ? { status: 200, body: { priced: true, credits: 888.88 } }
      : { status: 503, body: { detail: { error: "internal_error" } } };
}

/** Attach a file under this name, and return its library id. Two of the same bytes are one file to the library. */
async function attachAs(qa: AgentRig, name: string, file = "still.png"): Promise<string> {
  qa.shell.pickFiles([await qa.shell.addMedia(path.join(MEDIA, file), name)]);
  await qa.page.getByTitle("Attach", { exact: true }).click();
  const row = async () => (await qa.savedAssets()).find((a) => JSON.stringify(a).includes(name));
  await expect.poll(row, { timeout: 20_000 }).toBeTruthy();
  return String((await row())?.id);
}

const deny = (qa: AgentRig) => qa.pane.getByRole("button", { name: "Deny", exact: true });
const prices = (qa: AgentRig) => qa.pane.getByText(/^(Up to|About) [\d.]+ credits?/);

/** Ask with each of `rounds` in turn, do `look` at the cards of each, and deny them all. */
async function ask(
  qa: AgentRig,
  rounds: Call[][],
  look: (calls: Call[], round: number) => Promise<void>,
): Promise<void> {
  qa.server.script(...rounds.map((calls) => callTools(calls, SENTENCE)), plainText("Left it all."));
  const left = (answers: number) =>
    expect.poll(() => qa.server.unused, { timeout: 15_000 }).toBe(answers);
  await qa.send("Try it all");
  for (const [i, calls] of rounds.entries()) {
    await left(rounds.length - i);
    await expect(deny(qa)).toHaveCount(calls.length, { timeout: 15_000 });
    await look(calls, i);
    for (const _ of calls) await deny(qa).first().click();
  }
  await left(0);
  await qa.idle();
}

/** What is wrong with the cards of each round in each of `rooms`, one line for each round and room with something wrong.
 *  `draft`: what stands in the text box meanwhile. */
async function faults(
  qa: AgentRig,
  rounds: Call[][],
  { rooms = ROOMS, draft = "" }: { rooms?: Room[]; draft?: string } = {},
): Promise<string[]> {
  const wrong: string[] = [];
  await ask(qa, rounds, async (calls) => {
    const expected = calls.filter(priced).length;
    await expect(prices(qa)).toHaveCount(expected);
    for (const room of rooms) {
      await takeRoom(qa, room);
      if (draft) {
        // The text box gets its height as they type, so they type it in this room.
        await qa.composer.clear();
        await qa.composer.fill(draft);
      }
      const found = await wrongWith(qa, { prices: expected });
      if (found.length)
        wrong.push(`${room.name}, ${calls.map((c) => c.name).join(" + ")}: ${found.join("; ")}`);
    }
  });
  return wrong;
}

test.describe("the card that asks", () => {
  test.setTimeout(300_000);

  test.beforeEach(async ({ qa }) => {
    dear(qa);
    await qa.openProject();
  });

  test("every call that asks can be read and answered at every width of the chat", async ({
    qa,
  }) => {
    const id = await attachAs(qa, LONG_NAME);
    const asks = await callsThatAsk(qa.page, QUESTION);
    expect(asks.length, "the tools that ask").toBeGreaterThan(10);
    const rounds = asks.map(({ name, arguments: args }) =>
      name === "library_op" ? [remove(id)] : [{ name, arguments: { ...args, ...LONGEST[name] } }],
    );
    expect(await faults(qa, [...rounds, [remove([id, id, id, id])]])).toEqual([]);
  });

  test("so can several that wait together, and one beside a long message", async ({ qa }) => {
    const id = await attachAs(qa, LONG_NAME);
    const all = [call("generate_image"), call("video_ask"), remove(id)];
    expect(await faults(qa, [all])).toEqual([]);
    const rounds = all.map((one) => [one]);
    expect(await faults(qa, rounds, { draft: QUESTION })).toEqual([]);
  });

  test("so they can with the text half as large again", async ({ qa }) => {
    const id = await attachAs(qa, LONG_NAME);
    // What a larger text does to a page: every size here follows that of the page. The smallest window has no room left
    // then, for the text box either.
    await qa.page.addStyleTag({ content: "html { font-size: 150% }" });
    const rooms = ROOMS.filter((room) => room.window.width > 900);
    const all = [call("generate_image"), call("video_ask"), remove(id)];
    expect(await faults(qa, [...all.map((one) => [one]), all], { rooms })).toEqual([]);
  });

  test("the buttons stay where they are when the price arrives", async ({ qa }) => {
    const quote = qa.server.aiAnswer;
    qa.server.aiAnswer = (name, body) =>
      name === "generate_video/quote"
        ? quote(name, body)
        : { status: 200, body: { priced: true, credits: 5 } };
    let come = () => {};
    let price = Promise.resolve();
    await qa.page.route("**/ai/*/quote", async (route) => {
      await price;
      await route.fallback();
    });
    const places = () =>
      qa.pane
        .getByRole("button", { name: /^(Allow|Deny)$/ })
        .evaluateAll((buttons) =>
          buttons.map((b) => [b.getBoundingClientRect().left, b.getBoundingClientRect().top]),
        );
    const all = ["generate_image", "generate_video", "generate_music"].map(call);
    const rounds = ROOMS.flatMap((room) => [
      { room, calls: all.slice(0, 1) },
      { room, calls: all },
    ]);
    const hold = () => (price = new Promise((resolve) => (come = resolve)));
    hold();
    await ask(
      qa,
      rounds.map(({ calls }) => calls),
      async (calls, i) => {
        await takeRoom(qa, rounds[i].room);
        await expect(prices(qa)).toHaveCount(0);
        const before = await places();
        come();
        await expect(prices(qa)).toHaveCount(calls.length);
        expect(await places(), `${rounds[i].room.name}, ${calls.length} waiting`).toEqual(before);
        hold();
      },
    );
  });

  test("a delete says which file, not what the assistant said", async ({ qa }) => {
    const names = ["harbour at dawn.png", "still life, take 2.mp4"];
    const ids = [await attachAs(qa, names[0]), await attachAs(qa, names[1], "two_seconds.mp4")];
    await ask(qa, [[remove(ids[0]), remove(ids[1]), remove(ids)]], async () => {
      const subjects = qa.pane.getByText(/^“.*”$/);
      await expect(subjects).toHaveText(
        [...names, `2 items: ${names.join(", ")}`].map((n) => `“${n}”`),
      );
    });
  });
});
