import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Attachment } from "../api/types";
import { buildPlayheadMention, buildRangeMention, type Mention } from "../timeline/mentions";
import {
  __resetComposer,
  beginAttach,
  chatDraft,
  composerHasDraft,
  dropChatDraft,
  editChatDraft,
  EMPTY_DRAFT,
  isDraft,
  keepHomeDraft,
  keptHomeDraft,
  putBackRestoredPrompt,
  switchChatDraft,
  takeBackRestoredPrompt,
  useComposer,
  type DraftContent,
  type Landing,
} from "./composer";
import type { Footage } from "./firstPrompt";

afterEach(__resetComposer);

describe("the chat box's draft, as the wake sees it", () => {
  it("is empty until the box says otherwise, and follows what the box says", () => {
    expect(composerHasDraft()).toBe(false);
    useComposer.getState().setDraft(true);
    expect(composerHasDraft()).toBe(true);
    useComposer.getState().setDraft(false);
    expect(composerHasDraft()).toBe(false);
  });

  it("tells a subscriber only when the answer changes", () => {
    const seen = vi.fn();
    const stop = useComposer.subscribe((s) => seen(s.hasDraft));
    useComposer.getState().setDraft(false);
    useComposer.getState().setDraft(true);
    useComposer.getState().setDraft(true);
    useComposer.getState().setDraft(false);
    stop();
    expect(seen.mock.calls).toEqual([[true], [false]]);
  });

  it.each([
    ["", 0, false],
    ["   \n\t ", 0, false],
    ["continue", 0, true],
    ["", 1, true],
    ["  a ", 0, true],
  ])("counts %j with %i attachments as a draft: %s", (text, attachments, expected) => {
    expect(isDraft(text, attachments)).toBe(expected);
  });
});

// art-daddy/backlog#921: what the person has typed and not sent stays in the box until they send it or clear it. The box
// is made again whenever its screen is (the profile and Back, the Assistant hidden and shown, the Credits screen and
// Back), and it starts from what it held, whether paid plans are open or not.
const image: Attachment = { path: "media_x", kind: "image", caption: "x.png" };
const chip = buildPlayheadMention(10, 30);
const draftOf = (
  text: string,
  attachments: Attachment[] = [],
  mentions: Mention[] = [],
): DraftContent => ({ text, attachments, mentions });

describe("a project's chat box, made again", () => {
  it("gives back exactly what it held: every character, the files and the chips", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.constantFrom<Attachment[]>([], [image]),
        fc.constantFrom<Mention[]>([], [chip]),
        (text, attachments, mentions) => {
          __resetComposer();
          editChatDraft("p1", () => draftOf(text, attachments, mentions));
          // React makes a box twice in development: each reading finds it.
          expect(chatDraft("p1")).toEqual(draftOf(text, attachments, mentions));
          expect(chatDraft("p1")).toEqual(draftOf(text, attachments, mentions));
        },
      ),
    );
  });

  it("keeps each project's box to itself", () => {
    editChatDraft("p1", (d) => ({ ...d, text: "Trim the intro" }));
    editChatDraft("p2", (d) => ({ ...d, attachments: [image] }));
    expect(chatDraft("p1")).toEqual(draftOf("Trim the intro"));
    expect(chatDraft("p2")).toEqual(draftOf("", [image]));
    expect(chatDraft("p3")).toEqual(EMPTY_DRAFT);
    editChatDraft("p1", (d) => ({ ...d, text: "" }));
    expect(chatDraft("p1")).toEqual(EMPTY_DRAFT);
    expect(chatDraft("p2")).toEqual(draftOf("", [image]));
  });
});

describe("the chats of a project, each with its own box", () => {
  it("gives a chat opened again exactly what its box held when it was left", () => {
    editChatDraft("p1", () => draftOf("  a note for chat A ", [image], [chip]));
    expect(switchChatDraft("p1", "chat-a", "chat-b")).toEqual([]);
    expect(chatDraft("p1")).toEqual(EMPTY_DRAFT);
    editChatDraft("p1", () => draftOf("a note for chat B"));
    expect(switchChatDraft("p1", "chat-b", "chat-a")).toEqual([chip]);
    expect(chatDraft("p1")).toEqual(draftOf("  a note for chat A ", [image], [chip]));
    switchChatDraft("p1", "chat-a", "chat-b");
    expect(chatDraft("p1")).toEqual(draftOf("a note for chat B"));
  });

  it("hands an empty chat's box to the chat opened in its place, after that chat's own, with nothing doubled", () => {
    const range = buildRangeMention(0, 30, 30);
    editChatDraft("p1", () => draftOf("chat A's note", [image], [chip]));
    switchChatDraft("p1", "chat-a", "chat-new");
    editChatDraft("p1", () => draftOf("typed in the new chat", [image], [chip, range]));
    // The new chat has no messages, so opening chat A drops it: what its box held goes with the person.
    expect(switchChatDraft("p1", null, "chat-a")).toEqual([chip, range]);
    expect(chatDraft("p1")).toEqual(
      draftOf("chat A's note\n\ntyped in the new chat", [image], [chip, range]),
    );
  });

  it("loses nothing a box held when the person left it, however chats are opened, put away and dropped", () => {
    // The person types a fresh word into the box, or opens another chat: the one on screen is put away with its box or,
    // when it has no messages, dropped, and its box goes with them. Then every chat is opened and its box read.
    const chats = ["a", "b", "c"];
    const step = fc.oneof(
      fc.record({ kind: fc.constant("type" as const), spaced: fc.boolean() }),
      fc.record({
        kind: fc.constant("open" as const),
        to: fc.constantFrom(...chats),
        drop: fc.boolean(),
      }),
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 14 }), (steps) => {
        __resetComposer();
        // The words each chat's box must hold, in order.
        const must = new Map<string, string[]>();
        let current = "a";
        let typed = 0;
        for (const s of steps) {
          if (s.kind === "type") {
            const word = `word${typed++}`;
            editChatDraft("p1", (d) => ({ ...d, text: s.spaced ? ` ${word}\n` : word }));
            must.set(current, [word]);
            continue;
          }
          if (s.to === current) continue;
          if (s.drop) {
            switchChatDraft("p1", null, s.to);
            must.set(s.to, [...(must.get(s.to) ?? []), ...(must.get(current) ?? [])]);
            must.delete(current);
          } else switchChatDraft("p1", current, s.to);
          current = s.to;
        }
        for (const chat of [...chats.filter((c) => c !== current), current]) {
          if (chat !== current) switchChatDraft("p1", current, chat);
          current = chat;
          const words = chatDraft("p1").text.split(/\s+/).filter(Boolean);
          expect(words, `chat ${chat}`).toEqual(must.get(chat) ?? []);
        }
      }),
    );
  });
});

// Review of art-daddy/artdaddy#261: a file on its way in (an import, a document being read) belongs to the chat it was
// attached in, never to whichever chat is on screen when it comes in.
describe("a file on its way into a chat's box", () => {
  const file = (n: number): Attachment => ({
    path: `media_${n}`,
    kind: "video",
    caption: `clip${n}.mp4`,
  });

  it("comes in to the box it was attached in once that chat is put away, not to the chat on screen", () => {
    const land = beginAttach("p1");
    switchChatDraft("p1", "chat-a", "chat-b");
    editChatDraft("p1", (d) => ({ ...d, text: "chat B's note" }));
    land([file(1)]);
    expect(chatDraft("p1")).toEqual(draftOf("chat B's note"));
    switchChatDraft("p1", "chat-b", "chat-a");
    expect(chatDraft("p1")).toEqual(draftOf("", [file(1)]));
  });

  it("goes with its chat when that chat is deleted, and lands nowhere", () => {
    editChatDraft("p1", (d) => ({ ...d, text: "use this" }));
    const land = beginAttach("p1");
    switchChatDraft("p1", "chat-a", "chat-b");
    dropChatDraft("p1", "chat-a");
    land([file(1)]);
    expect(chatDraft("p1")).toEqual(EMPTY_DRAFT);
    switchChatDraft("p1", "chat-b", "chat-a");
    expect(chatDraft("p1")).toEqual(EMPTY_DRAFT);
  });

  // Review round 2: one Attach picked two documents, read one after the other; the second came in to the chat opened
  // while the first was read.
  it("brings a file the same action names later into the box the action began in, never the box on screen then", () => {
    const land = beginAttach("p1");
    switchChatDraft("p1", "chat-a", "chat-b");
    const later = land.alongside("notes.pdf");
    expect(chatDraft("p1")).toEqual(EMPTY_DRAFT);
    later([file(2)]);
    land([file(1)]);
    expect(chatDraft("p1")).toEqual(EMPTY_DRAFT);
    switchChatDraft("p1", "chat-b", "chat-a");
    expect(chatDraft("p1")).toEqual(draftOf("", [file(2), file(1)]));
  });

  it("lands a file the same action names later nowhere once the box the action began in went with its chat", () => {
    editChatDraft("p1", (d) => ({ ...d, text: "use this" }));
    const land = beginAttach("p1");
    switchChatDraft("p1", "chat-a", "chat-b");
    dropChatDraft("p1", "chat-a");
    const later = land.alongside("notes.pdf");
    later([file(2)]);
    land([file(1)]);
    expect(chatDraft("p1")).toEqual(EMPTY_DRAFT);
  });

  it("comes in to the box of the chat it was attached in, wherever that box went, however chats are opened, put away, dropped and deleted", () => {
    const chats = ["a", "b", "c"];
    const step = fc.oneof(
      fc.record({ kind: fc.constant("type" as const) }),
      fc.record({ kind: fc.constant("attach" as const) }),
      // Another file of an action still under way, named only now.
      fc.record({ kind: fc.constant("also" as const), pick: fc.nat() }),
      fc.record({ kind: fc.constant("land" as const), pick: fc.nat(), fails: fc.boolean() }),
      fc.record({
        kind: fc.constant("open" as const),
        to: fc.constantFrom(...chats),
        drop: fc.boolean(),
      }),
      fc.record({ kind: fc.constant("delete" as const), chat: fc.constantFrom(...chats) }),
    );
    fc.assert(
      // Long enough runs that a file often comes in while another chat's box is open.
      fc.property(fc.array(step, { maxLength: 30, size: "medium" }), (steps) => {
        __resetComposer();
        // The files each chat's box must hold, in order, and each file still on its way with the chat whose box it
        // belongs to (none once that chat was deleted).
        const must = new Map<string, string[]>();
        const coming: { land: Landing; chat: string | null }[] = [];
        let current = "a";
        let made = 0;
        for (const s of steps) {
          if (s.kind === "type") editChatDraft("p1", (d) => ({ ...d, text: `${d.text} word` }));
          else if (s.kind === "attach") coming.push({ land: beginAttach("p1"), chat: current });
          else if (s.kind === "also") {
            if (!coming.length) continue;
            const t = coming[s.pick % coming.length];
            coming.push({ land: t.land.alongside(`doc${made}.pdf`), chat: t.chat });
          } else if (s.kind === "land") {
            if (!coming.length) continue;
            const t = coming.splice(s.pick % coming.length, 1)[0];
            const f = file(made++);
            t.land(s.fails ? [] : [f]);
            if (t.chat !== null && !s.fails)
              must.set(t.chat, [...(must.get(t.chat) ?? []), f.path]);
          } else if (s.kind === "open") {
            if (s.to === current) continue;
            if (s.drop) {
              // A chat with no messages is dropped: its box goes with the person, files on their way included.
              switchChatDraft("p1", null, s.to);
              must.set(s.to, [...(must.get(s.to) ?? []), ...(must.get(current) ?? [])]);
              must.delete(current);
              for (const t of coming) if (t.chat === current) t.chat = s.to;
            } else switchChatDraft("p1", current, s.to);
            current = s.to;
          } else {
            if (s.chat === current) continue; // the chat on screen is never deleted
            dropChatDraft("p1", s.chat);
            must.delete(s.chat);
            for (const t of coming) if (t.chat === s.chat) t.chat = null;
          }
        }
        for (const chat of [...chats.filter((c) => c !== current), current]) {
          if (chat !== current) switchChatDraft("p1", current, chat);
          current = chat;
          const held = chatDraft("p1");
          expect(
            held.attachments.map((a) => a.path),
            `chat ${chat}`,
          ).toEqual(must.get(chat) ?? []);
          expect(held.incoming?.length ?? 0, `chat ${chat} still waits`).toBe(
            coming.filter((t) => t.chat === chat).length,
          );
        }
      }),
    );
  });
});

// Review of art-daddy/artdaddy#261: Undo restore takes the prompt the restore handed back out of the box only while the
// box is as the restore left it; it never takes what the person typed or attached since.
describe("what Undo restore takes back out of the box", () => {
  const prompt = { text: "make it shorter", attachments: [image] };
  const video: Attachment = { path: "media_v", kind: "video", caption: "v.mp4" };
  const notes: Attachment = { path: "media_n", kind: "document", caption: "notes.pdf" };

  it("takes the prompt out of a box just as the restore left it, even put away and opened again", () => {
    putBackRestoredPrompt("p1", "chat-a", prompt);
    expect(chatDraft("p1")).toEqual(draftOf("make it shorter", [image]));
    switchChatDraft("p1", "chat-a", "chat-b");
    switchChatDraft("p1", "chat-b", "chat-a");
    takeBackRestoredPrompt("p1", "chat-a");
    expect(chatDraft("p1")).toEqual(EMPTY_DRAFT);
  });

  it("takes the prompt back only while nothing was done in the box since the restore, the same words typed again included", () => {
    // Each of these makes the box the person's: Undo restore leaves it as it is.
    const edits: Record<string, () => void> = {
      "the same words again": () => {
        editChatDraft("p1", (d) => ({ ...d, text: "" }));
        editChatDraft("p1", (d) => ({ ...d, text: prompt.text }));
      },
      "more words": () => editChatDraft("p1", (d) => ({ ...d, text: `${d.text}, with a title` })),
      "a file attached": () => beginAttach("p1")([video]),
      "a file the same Attach named later attached": () => {
        const land = beginAttach("p1");
        land.alongside("notes.pdf")([notes]);
        land([]);
      },
      "a file on its way": () => void beginAttach("p1"),
      "its file removed": () => editChatDraft("p1", (d) => ({ ...d, attachments: [] })),
      "a chip added": () => editChatDraft("p1", (d) => ({ ...d, mentions: [chip] })),
    };
    // None of these did anything to the box: Undo restore still takes the prompt back out of it.
    const nothing: Record<string, () => void> = {
      "an Attach that came to nothing": () => beginAttach("p1")([]),
      "an Attach whose every file came to nothing": () => {
        const land = beginAttach("p1");
        land.alongside("notes.pdf")([]);
        land([]);
      },
      "the chat put away and opened again": () => {
        switchChatDraft("p1", "chat-a", "chat-b");
        switchChatDraft("p1", "chat-b", "chat-a");
      },
    };
    const steps = { ...edits, ...nothing };
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...Object.keys(steps)), { minLength: 1, maxLength: 5 }),
        (done) => {
          __resetComposer();
          putBackRestoredPrompt("p1", "chat-a", prompt);
          for (const s of done) steps[s]();
          const held = chatDraft("p1");
          takeBackRestoredPrompt("p1", "chat-a");
          if (done.some((s) => s in edits)) expect(chatDraft("p1")).toBe(held);
          else expect(chatDraft("p1")).toEqual(EMPTY_DRAFT);
        },
      ),
    );
  });

  it("leaves a file that was on its way at the restore to come in after it", () => {
    const land = beginAttach("p1");
    putBackRestoredPrompt("p1", "chat-a", prompt);
    takeBackRestoredPrompt("p1", "chat-a");
    expect(chatDraft("p1").text).toBe("");
    land([video]);
    expect(chatDraft("p1")).toEqual(draftOf("", [video]));
  });
});

describe("the prompt on Home, made again", () => {
  const clip: Footage = { name: "beach.mp4", path: "C:/footage/beach.mp4" };

  it("gives back its words, footage and shape every time, until it is emptied", () => {
    const draft = { text: " A trailer for the trip\n", footage: [clip], aspect: "9:16" };
    keepHomeDraft(draft);
    expect(keptHomeDraft()).toEqual(draft);
    expect(keptHomeDraft()).toEqual(draft);
    keepHomeDraft({ text: "", footage: [], aspect: "9:16" });
    expect(keptHomeDraft()).toBeNull();
  });

  it("counts footage alone as a draft, but not a chosen shape alone or spaces alone", () => {
    keepHomeDraft({ text: "", footage: [clip], aspect: "16:9" });
    expect(keptHomeDraft()).toEqual({ text: "", footage: [clip], aspect: "16:9" });
    keepHomeDraft({ text: " \n", footage: [], aspect: "9:16" });
    expect(keptHomeDraft()).toBeNull();
  });

  it("is kept apart from the projects' boxes", () => {
    keepHomeDraft({ text: "A trailer", footage: [], aspect: "auto" });
    editChatDraft("p1", (d) => ({ ...d, text: "Trim the intro" }));
    expect(keptHomeDraft()).toEqual({ text: "A trailer", footage: [], aspect: "auto" });
    keepHomeDraft({ text: "", footage: [], aspect: "auto" });
    expect(chatDraft("p1").text).toBe("Trim the intro");
  });
});
