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
/** Ten characters, the most that a price of a thousandth of a credit or more is written with (src/api/usage.ts, formatCredits). */
const LONGEST_PRICE = 0.00888888;
/** The height of a line of the card's small text, in pixels: this much above the buttons looks like something missing. */
const EMPTY_LINE = 16;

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

/** A larger text, which every size on the page follows. */
const enlarge = (qa: AgentRig, percent: number) =>
  qa.page.addStyleTag({ content: `html { font-size: ${percent}% }` });

/** Ask with each of `rounds` in turn and do `look` at the cards of each, which says how many of them it answered. The rest are
 *  denied with the keyboard: with the mouse, answers this close together are one gesture. */
async function ask(
  qa: AgentRig,
  rounds: Call[][],
  look: (calls: Call[], round: number) => Promise<number | void>,
): Promise<void> {
  qa.server.script(...rounds.map((calls) => callTools(calls, SENTENCE)), plainText("Left it all."));
  const left = (answers: number) =>
    expect.poll(() => qa.server.unused, { timeout: 15_000 }).toBe(answers);
  await qa.send("Try it all");
  for (const [i, calls] of rounds.entries()) {
    await left(rounds.length - i);
    await expect(deny(qa)).toHaveCount(calls.length, { timeout: 15_000 });
    const answered = (await look(calls, i)) ?? 0;
    for (const _ of calls.slice(answered)) await deny(qa).first().press("Enter");
  }
  await left(0);
  await qa.idle();
}

/** What is wrong with the cards of each round in each of `rooms`, one line for each round and room with something wrong.
 *  `draft`: what stands in the text box meanwhile. `cramped`: the rooms hold no whole card (lib/askCard.ts). */
async function faults(
  qa: AgentRig,
  rounds: Call[][],
  { rooms = ROOMS, draft = "", cramped = false } = {},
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
      const found = await wrongWith(qa, { prices: expected, cramped });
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

  // A tenth larger, so that a card never just fits: the letters of a Linux desktop are wider than those of Windows.
  for (const [percent, size] of [
    [100, ""],
    [110, ", and with the text a tenth larger"],
  ] as const)
    test(`so can several that wait together, and one beside a long message${size}`, async ({
      qa,
    }) => {
      const id = await attachAs(qa, LONG_NAME);
      await enlarge(qa, percent);
      const all = [call("generate_image"), call("video_ask"), remove(id)];
      expect(await faults(qa, [all])).toEqual([]);
      const rounds = [all, ...all.map((one) => [one])];
      expect(await faults(qa, rounds, { draft: QUESTION })).toEqual([]);
    });

  test("so they can with the text half as large again", async ({ qa }) => {
    const id = await attachAs(qa, LONG_NAME);
    await enlarge(qa, 150);
    const all = [call("generate_image"), call("video_ask"), remove(id)];
    const rounds = [...all.map((one) => [one]), all];
    const small = ROOMS.filter((room) => room.window.width === 900);
    const rooms = ROOMS.filter((room) => !small.includes(room));
    expect(await faults(qa, rounds, { rooms })).toEqual([]);
    // The smallest window has no room for a whole card then. The buttons and the text box win what there is.
    expect(await faults(qa, rounds, { rooms: small, draft: QUESTION, cramped: true })).toEqual([]);
  });

  test("the buttons stay where they are when the price arrives, and when none does", async ({
    qa,
  }) => {
    let come = () => {};
    let answer = Promise.resolve();
    const hold = () => (answer = new Promise((resolve) => (come = resolve)));
    await qa.page.route("**/ai/*/quote", async (route) => {
      await answer;
      await route.fallback();
    });
    const places = () =>
      qa.pane
        .getByRole("button", { name: /^(Allow|Deny)$/ })
        .evaluateAll((buttons) =>
          buttons.map((b) => [b.getBoundingClientRect().left, b.getBoundingClientRect().top]),
        );
    /** The most empty space between the last words of a card and its buttons; none when they stand beside them. */
    const hole = () =>
      deny(qa).evaluateAll((buttons) =>
        Math.max(
          ...buttons.map((b) => {
            let card: Element = b;
            while (!/wants to:/.test(card.textContent ?? "")) card = card.parentElement!;
            const words = [...card.querySelectorAll("p")].filter((p) => p.textContent?.trim());
            const end = Math.max(...words.map((p) => p.getBoundingClientRect().bottom));
            return Math.round(b.getBoundingClientRect().top - end);
          }),
        ),
      );
    const all = ["generate_image", "generate_video", "generate_music"].map(call);
    // In the first of these the longest price takes a line more than most.
    const rooms: Room[] = [
      { name: "1440 window", window: { width: 1440, height: 900 }, chat: "usual" },
      ...ROOMS,
    ];
    const rounds = rooms.flatMap((room) =>
      [all.slice(0, 1), all].flatMap((calls) => [
        { room, calls, priced: true },
        { room, calls, priced: false },
      ]),
    );
    const wrong: string[] = [];
    hold();
    await ask(
      qa,
      rounds.map(({ calls }) => calls),
      async (calls, i) => {
        const { room, priced } = rounds[i];
        const at = `${room.name}, ${calls.length} waiting, ${priced ? "a price" : "none"}`;
        qa.server.aiAnswer = () => ({ status: 200, body: { priced, credits: LONGEST_PRICE } });
        await takeRoom(qa, room);
        await expect(prices(qa)).toHaveCount(0);
        const before = JSON.stringify(await places());
        const asked = qa.server.requests("/ai/").length;
        come();
        await expect.poll(() => qa.server.requests("/ai/").length - asked).toBe(calls.length);
        hold();
        await expect(prices(qa)).toHaveCount(priced ? calls.length : 0);
        if (!priced) {
          const closes = expect.poll(hole, { timeout: 2_000 }).toBeLessThan(EMPTY_LINE);
          await closes.catch(async () => wrong.push(`${at}: a hole of ${await hole()} px`));
        }
        if (JSON.stringify(await places()) !== before) wrong.push(`${at}: the buttons moved`);
      },
    );
    expect(wrong).toEqual([]);
  });

  // The card that is answered goes, and another can slide to where the pointer is: the one under it when the cards fill their
  // room, the one above it when they do not.
  test("a double-click answers one card, and the next press the next", async ({ qa }) => {
    const looks = (prompt: string): Call => ({
      name: "video_ask",
      arguments: { media_ref: "media_gone", prompt },
    });
    const [tall, low] = [looks(QUESTION), looks("Who speaks first?")];
    const rounds = ROOMS.slice(1, 3).flatMap((room) =>
      [
        [tall, tall],
        [tall, low],
        [low, tall],
      ].flatMap((calls) => [0, 1].map((pressed) => ({ room, calls, pressed }))),
    );
    const wrong: string[] = [];
    await ask(
      qa,
      rounds.map(({ calls }) => calls),
      async (calls, i) => {
        const { room, pressed } = rounds[i];
        await takeRoom(qa, room);
        const name = Math.floor(i / 2) % 2 ? "Deny" : "Allow";
        const button = qa.pane.getByRole("button", { name, exact: true });
        await button.nth(pressed).scrollIntoViewIfNeeded();
        const box = (await button.nth(pressed).boundingBox())!;
        // Its two presses begin 120 ms apart.
        await qa.page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2, { delay: 60 });
        const left = await button.count();
        if (left !== 1) {
          const heights = calls.map((c) => (c === tall ? "tall" : "low")).join(" over ");
          wrong.push(`${room.name}, ${heights}, ${name} on card ${pressed + 1}: ${left} left`);
          return calls.length - left;
        }
        await qa.page.waitForTimeout(700); // a press of its own, not the rest of the gesture
        await button.click();
        await expect(button).toHaveCount(0);
        return calls.length;
      },
    );
    expect(wrong).toEqual([]);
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
