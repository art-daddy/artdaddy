import { describe, expect, it } from "vitest";

import { CONTINUE_PROMPT } from "../agent/cutReply";
import {
  buildRequests,
  isRestoreRecord,
  mapRequests,
  requestsForHistory,
  restoreOffer,
  transcriptForRound,
  unansweredCalls,
  type Turn,
} from "./chatTranscript";
import type { Timeline } from "../timeline/model";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function turn(over: Partial<Turn> = {}): Turn {
  return { id: "t1", userText: "hi", attachments: [], parts: [], status: "done", ...over };
}

describe("mapRequests <-> buildRequests", () => {
  it("round-trips id / text / attachments / undone", () => {
    const turns = [
      turn({ id: "a", userText: "one", undone: true }),
      turn({
        id: "b",
        userText: "two",
        attachments: [{ path: "m.mp4", kind: "video", caption: "clip" }],
      }),
    ];
    const round = mapRequests(buildRequests(turns));
    expect(round.map((t) => t.id)).toEqual(["a", "b"]);
    expect(round[0].undone).toBe(true);
    expect(round[1].attachments[0]).toEqual({ path: "m.mp4", kind: "video", caption: "clip" });
  });

  it("defaults a missing message to empty + done", () => {
    const [t] = mapRequests([{ id: "x" }] as Any);
    expect(t.userText).toBe("");
    expect(t.status).toBe("done");
    expect(t.attachments).toEqual([]);
  });

  it("preserves a terminal failure through JSON serialization and reload", () => {
    const error = { kind: "error", error: "The connection was interrupted.", code: "network" };
    const saved = JSON.parse(
      JSON.stringify(buildRequests([turn({ status: "error", parts: [error] })])),
    );
    const [restored] = mapRequests(saved);
    expect(restored.status).toBe("error");
    expect(restored.parts).toEqual([error]);
  });

  it("does not make a successful continuation failed because an earlier error remains in history", () => {
    const parts = [
      { kind: "error", error: "Connection interrupted." },
      { kind: "text", text: "Finished." },
    ];
    const [restored] = mapRequests(buildRequests([turn({ status: "done", parts })]));
    expect(restored.status).toBe("done");
    expect(restored.parts).toEqual(parts);
  });

  it("keeps a cut-short retry interrupted even when its last authoritative part is the earlier failure", () => {
    const [restored] = mapRequests(
      buildRequests([
        turn({
          status: "streaming",
          parts: [
            { kind: "error", error: "Connection interrupted." },
            { kind: "text", text: "Trying", partial: true },
          ],
        }),
      ]),
    );
    expect(restored.status).toBe("interrupted");
    expect(restored.parts).toEqual([{ kind: "error", error: "Connection interrupted." }]);
  });

  it("never writes a streamed fragment into the transcript", () => {
    // Deltas are live presentation. A partial that outlives its round (a tool-call round
    // streams prose that never becomes a `text` part) would otherwise be persisted AND
    // re-sent to the model as history it never produced.
    const t = turn({
      parts: [
        { kind: "reasoning", text: "settled" },
        { kind: "text", text: "half a sen", partial: true },
        { kind: "tool_call", name: "add_clips" },
      ],
    });

    const [req] = buildRequests([t]);

    expect(req.response).toEqual([
      { kind: "reasoning", text: "settled" },
      { kind: "tool_call", name: "add_clips" },
    ]);
  });

  it("keeps the finished part when a partial of the same kind sits beside it", () => {
    const t = turn({
      parts: [
        { kind: "text", text: "stale stream", partial: true },
        { kind: "text", text: "the real answer" },
      ],
    });

    expect(buildRequests([t])[0].response).toEqual([{ kind: "text", text: "the real answer" }]);
  });
});

// The model saw the composed message on the turn's first round; every later round, and every
// round after a reload, must rebuild those same bytes from what was saved.
describe("the model's message survives a save and a reload", () => {
  const composed = turn({
    userText: "cut here",
    mentions: [{ kind: "playhead", frame: 120, fps: 30, timecode: "00:00:04:00" }],
    timelineChanged: true,
  });

  it("rebuilds the same history text after mapRequests(buildRequests(...))", () => {
    const before = requestsForHistory([composed]) as Any[];
    const after = requestsForHistory(
      mapRequests(JSON.parse(JSON.stringify(buildRequests([composed])))),
    ) as Any[];
    expect(after[0].message.text).toBe(before[0].message.text);
    expect(before[0].message.text).toContain("playhead: frame 120");
    expect(before[0].message.text).toContain("changed outside this chat");
  });

  it("sends the folded text only, not the fields it was folded from", () => {
    const [req] = requestsForHistory([composed]) as Any[];
    expect(req.message).not.toHaveProperty("mentions");
    expect(req.message).not.toHaveProperty("timeline_changed");
  });

  it("an older transcript without the fields loads as before", () => {
    const [t] = mapRequests([{ id: "x", message: { text: "hi" } }] as Any);
    expect(t.timelineChanged).toBeFalsy();
    expect(t.stateBlock).toBeUndefined();
    expect(requestsForHistory([t])[0].message?.text).toBe("hi");
  });

  // art-daddy/backlog#80: a chat an earlier version saved named a linked file by its full path. It is read, saved again
  // and sent with the file's ref or own name only, and its message rebuilds the same words at every step.
  it("a file's full path from an earlier version is read, saved and sent as its name only", () => {
    const old = [
      {
        id: "x",
        message: {
          text: "make a reel",
          attachments: [
            {
              path: "C:\\Users\\user\\Asha Verma\\Private\\beach day.mp4",
              kind: "video",
              caption: "beach day.mp4",
            },
            { path: "/Users/user/Movies/Private/song.mp3", kind: "audio" },
            { path: "media_5e2b8c1f9a07", kind: "video", caption: "take 2.mov" },
            { path: "doc_0123456789ab", kind: "document", caption: "brief.pdf" },
          ],
        },
      },
    ] as Any;
    const loaded = mapRequests(old);
    const saved = JSON.parse(JSON.stringify(buildRequests(loaded))) as Any[];
    const sent = requestsForHistory(mapRequests(saved)) as Any[];
    expect(saved[0].message.attachments.map((a: Any) => a.path)).toEqual([
      "beach day.mp4",
      "song.mp3",
      "media_5e2b8c1f9a07",
      "doc_0123456789ab",
    ]);
    expect(sent[0].message.text).toBe((requestsForHistory(loaded) as Any[])[0].message.text);
    for (const what of [loaded, saved, sent].map((v) => JSON.stringify(v)))
      for (const folder of ["Users", "Asha Verma", "Movies", "Private"])
        expect(what).not.toContain(folder);
  });

  describe("the project state the app read for the model", () => {
    const withState = turn({
      userText: "make it punchy",
      stateBlock: '[Project state - read for you by the app just now]\n{"get_timeline":{}}',
    });

    it("stays on the saved turn: every later round, and a reload, show the model the same words", () => {
      const saved = JSON.parse(JSON.stringify(buildRequests([withState]))) as Any[];
      expect(saved[0].message.state_block).toBe(withState.stateBlock);
      const before = requestsForHistory([withState]) as Any[];
      const after = requestsForHistory(mapRequests(saved)) as Any[];
      expect(after[0].message.text).toBe(before[0].message.text);
      expect(before[0].message.text).toContain(withState.stateBlock!);
    });

    it("is sent inside the message text only, never as a field of its own", () => {
      const [req] = requestsForHistory([withState]) as Any[];
      expect(req.message).not.toHaveProperty("state_block");
      expect(req.message).not.toHaveProperty("stateBlock");
    });

    it("a turn without one saves and rebuilds with no trace of one", () => {
      const [req] = buildRequests([turn()]) as Any[];
      expect(req.message).not.toHaveProperty("state_block");
    });
  });

  // UJ-088: what the model was told about files still importing is part of the message it got, so it is saved and rebuilt like the state block.
  describe("the note about files still importing", () => {
    const NOTE =
      "[Imports in progress - read for you by the app just now: 1 file is not in the library yet: big_1.mp4.]";
    const withNote = turn({ userText: "use the clips I just dropped", importNote: NOTE });

    it("stays on the saved turn: every later round, and a reload, show the model the same words", () => {
      const saved = JSON.parse(JSON.stringify(buildRequests([withNote]))) as Any[];
      expect(saved[0].message.import_note).toBe(NOTE);
      const before = requestsForHistory([withNote]) as Any[];
      const after = requestsForHistory(mapRequests(saved)) as Any[];
      expect(after[0].message.text).toBe(before[0].message.text);
      expect(before[0].message.text).toBe(`use the clips I just dropped\n\n${NOTE}`);
    });

    it("is sent inside the message text only, never as a field of its own", () => {
      const [req] = requestsForHistory([withNote]) as Any[];
      expect(req.message).not.toHaveProperty("import_note");
      expect(req.message).not.toHaveProperty("importNote");
    });

    it("a turn without one saves and rebuilds with no trace of one, and an older transcript loads as before", () => {
      const [req] = buildRequests([turn()]) as Any[];
      expect(req.message).not.toHaveProperty("import_note");
      const [t] = mapRequests([{ id: "x", message: { text: "hi" } }] as Any);
      expect(t.importNote).toBeUndefined();
    });
  });
});

// A reload or a crash mid-turn used to leave a turn that read as finished with no answer: the
// transcript kept no status, and every turn loaded as "done".
describe("a turn cut short reads as cut short after a reload", () => {
  it.each(["streaming", "awaiting", "interrupted"] as const)(
    "a %s turn comes back interrupted",
    (status) => {
      const [t] = mapRequests(buildRequests([turn({ status })]));
      expect(t.status).toBe("interrupted");
    },
  );

  it.each(["done", "error"] as const)(
    "an old %s turn without an error part loads as done",
    (status) => {
      const [t] = mapRequests(buildRequests([turn({ status })]));
      expect(t.status).toBe("done");
    },
  );

  it("an older transcript with no mark loads as done", () => {
    expect(mapRequests([{ id: "x", response: [] }] as Any)[0].status).toBe("done");
  });

  it("the mark never reaches the model's history", () => {
    const [req] = requestsForHistory([turn({ status: "streaming" })]) as Any[];
    expect(req).not.toHaveProperty("unfinished");
  });
});

describe("transcriptForRound", () => {
  it("returns the base transcript unchanged on a fresh user round", () => {
    const base = { requests: [{ id: "r0" }] };
    expect(transcriptForRound(base, { user_text: "hi" } as Any, [])).toBe(base);
  });

  it("drops THIS round's tool_result from the last turn on a follow-up round", () => {
    const turns = [
      turn({ id: "a", parts: [{ kind: "text", text: "x" }] as Any }),
      turn({
        id: "b",
        parts: [
          { kind: "tool_result", call_id: "c1" },
          { kind: "tool_result", call_id: "c2" },
          { kind: "text", text: "done" },
        ] as Any,
      }),
    ];
    const out = transcriptForRound(
      { requests: [] },
      { tool_results: [{ call_id: "c1" }] } as Any,
      turns,
    );
    const last = out.requests[out.requests.length - 1] as Any;
    // c1 (this round's result) removed; c2 + text kept; the earlier turn is intact.
    expect(last.response.map((p: Any) => p.call_id ?? p.kind)).toEqual(["c2", "text"]);
    expect((out.requests[0] as Any).id).toBe("a");
  });
});

// A session killed mid-tool loses its in-memory debt with the process, and the provider
// refuses every later request until each call it issued has an output. The transcript
// outlives the crash, so the debt is recovered from it.
describe("unansweredCalls", () => {
  it("owes an output for a call the crash left unanswered", () => {
    const turns = [
      turn({ id: "a", parts: [{ kind: "tool_call", call_id: "old", name: "x" }] as Any }),
      turn({
        id: "b",
        parts: [
          { kind: "tool_call", call_id: "c1", name: "get_timeline" },
          { kind: "tool_result", call_id: "c1" },
          { kind: "tool_call", call_id: "c2", name: "add_track" },
        ] as Any,
      }),
    ];
    const owed = unansweredCalls(turns);
    // c1 was answered; c2 was not. `old` is in a COMPLETED turn — answering a call the
    // provider has long forgotten would be a new error, not a repair.
    expect(owed.map((o) => o.call_id)).toEqual(["c2"]);
    expect(owed[0].name).toBe("add_track");
    expect((owed[0].result as { ok?: boolean }).ok).toBe(false);
  });

  // The failure direction: a healthy transcript must owe nothing, or every message would
  // carry phantom results.
  it("owes nothing when every call was answered", () => {
    const turns = [
      turn({
        id: "b",
        parts: [
          { kind: "tool_call", call_id: "c1", name: "get_timeline" },
          { kind: "tool_result", call_id: "c1" },
          { kind: "text", text: "done" },
        ] as Any,
      }),
    ];
    expect(unansweredCalls(turns)).toEqual([]);
    expect(unansweredCalls([])).toEqual([]);
  });

  // The strand that kept refusing every later request: `takeUnsentResults()` CLEARS the
  // in-memory debt, so a send that then failed to reach the provider dropped it — and once
  // another turn followed, reading only the last turn could no longer see it.
  it("recovers a debt stranded behind a later turn that never reached the provider", () => {
    const turns = [
      turn({
        id: "stopped",
        parts: [{ kind: "tool_call", call_id: "orphan", name: "add_clips" }] as Any,
      }),
      turn({ id: "wake", parts: [{ kind: "text", text: "a job finished" }] as Any }),
    ];
    expect(unansweredCalls(turns).map((o) => o.call_id)).toEqual(["orphan"]);
  });

  // ...but an answered call is proof the provider accepted a round, so nothing before it is
  // still owed. Re-answering earns the OPPOSITE refusal, which this app has also seen.
  it("stops at the last accepted round rather than reaching back forever", () => {
    const turns = [
      turn({ id: "ancient", parts: [{ kind: "tool_call", call_id: "old", name: "x" }] as Any }),
      turn({
        id: "accepted",
        parts: [
          { kind: "tool_call", call_id: "c1", name: "get_timeline" },
          { kind: "tool_result", call_id: "c1" },
        ] as Any,
      }),
      turn({
        id: "stopped",
        parts: [{ kind: "tool_call", call_id: "orphan", name: "add_clips" }] as Any,
      }),
    ];
    expect(unansweredCalls(turns).map((o) => o.call_id)).toEqual(["orphan"]);
  });

  it("keeps every owed call from one interrupted round, in order", () => {
    const turns = [
      turn({
        id: "stopped",
        parts: [
          { kind: "tool_call", call_id: "a", name: "add_clips" },
          { kind: "tool_call", call_id: "b", name: "add_track" },
        ] as Any,
      }),
    ];
    expect(unansweredCalls(turns).map((o) => o.call_id)).toEqual(["a", "b"]);
  });
});

// What "Undo restore" brings back. The store's journeys are in chatSessions.test.ts and ChatView.recovery.test.tsx;
// these pin the choices the offer makes on its own.
describe("restoreOffer", () => {
  const tl = (label: string) => ({ fps: 30, tracks: [], label }) as unknown as Timeline;
  const shown = (id: string, over: Partial<Turn> = {}) =>
    turn({ id, checkpoint: tl(`${id}-before`), timelineAfter: tl(`${id}-after`), ...over });
  const hidden = (id: string, over: Partial<Turn> = {}) => shown(id, { undone: true, ...over });

  it("offers nothing while the chat's last turn is shown, even with hidden turns before it", () => {
    expect(restoreOffer(null, [shown("a"), shown("b")])).toBeNull();
    expect(restoreOffer(null, [hidden("a"), shown("b")])).toBeNull();
    expect(restoreOffer(null, [])).toBeNull();
    // A restore the chat has moved past: a message was sent after it.
    const passed = { turnId: "a", before: tl("screen"), hid: ["a"] };
    expect(restoreOffer(passed, [hidden("a"), shown("b")])).toBeNull();
  });

  it("offers the chat's restore while it names the first of the turns hidden at the end", () => {
    const record = { turnId: "b", before: tl("screen"), hid: ["b", "c"] };
    expect(restoreOffer(record, [shown("a"), hidden("b"), hidden("c")])).toBe(record);
  });

  // b was hidden by a restore, then c was sent, so the chat moved past b; then c was restored before. c's record is the
  // newest restore, and what it replaced (c's work and any hand edit) is what Undo restore must bring back.
  it("offers the newest restore first, also when turns the chat moved past are hidden before it", () => {
    const record = { turnId: "c", before: tl("screen"), hid: ["c"] };
    expect(restoreOffer(record, [shown("a"), hidden("b"), hidden("c")])).toBe(record);
  });

  it("without a record for a turn hidden at the end, offers the first hidden turn alone, with the timeline it ended on", () => {
    for (const record of [
      null,
      { turnId: "a", before: tl("screen"), hid: ["a"] }, // its turn is shown
      { turnId: "x", before: tl("screen"), hid: ["x"] }, // names no turn of this chat
    ])
      expect(restoreOffer(record, [shown("a"), hidden("b"), hidden("c")])).toEqual({
        turnId: "b",
        before: tl("b-after"),
        hid: ["b"],
      });
  });

  it("brings a turn that never recorded an end back to where the next turn began, else replaces nothing", () => {
    const cut = { timelineAfter: null };
    expect(restoreOffer(null, [hidden("a", cut), hidden("b")])?.before).toEqual(tl("b-before"));
    expect(restoreOffer(null, [shown("z"), hidden("a", cut)])?.before).toBeNull();
  });

  it("replaces no timeline for a turn that never replaced one", () => {
    expect(restoreOffer(null, [hidden("a", { checkpoint: null })])).toEqual({
      turnId: "a",
      before: null,
      hid: ["a"],
    });
  });

  // Only the person's own message moves the chat past a restore: the app's own turns after the hidden ones (a background
  // job that finished) leave the way back open (art-daddy/artdaddy#288, review round 1).
  describe("with the app's own turns after the hidden ones", () => {
    const app = (id: string, over: Partial<Turn> = {}) => shown(id, { system: true, ...over });
    const record = { turnId: "b", before: tl("screen"), hid: ["b", "c"] };

    it("still offers the restore, past one of them or several", () => {
      expect(restoreOffer(record, [shown("a"), hidden("b"), hidden("c"), app("j")])).toBe(record);
      expect(restoreOffer(record, [shown("a"), hidden("b"), hidden("c"), app("j"), app("k")])).toBe(
        record,
      );
    });

    it("without a record, offers the first hidden turn alone, with the timeline it ended on", () => {
      expect(restoreOffer(null, [shown("a"), hidden("b"), hidden("c"), app("j")])).toEqual({
        turnId: "b",
        before: tl("b-after"),
        hid: ["b"],
      });
      // A turn that never recorded an end comes back to where the next hidden turn began, never where the app's began.
      const cut = { timelineAfter: null };
      expect(
        restoreOffer(null, [shown("a"), hidden("b", cut), hidden("c"), app("j")])?.before,
      ).toEqual(tl("c-before"));
      expect(restoreOffer(null, [shown("a"), hidden("b", cut), app("j")])?.before).toBeNull();
    });

    it("with turns hidden on both sides of an app's turn, offers the ones at the end", () => {
      const turns = [shown("a"), hidden("b"), app("j"), hidden("c")];
      const onB = { turnId: "b", before: tl("screen"), hid: ["b"] };
      expect(restoreOffer(onB, turns)).toEqual({ turnId: "c", before: tl("c-after"), hid: ["c"] });
      const onC = { turnId: "c", before: tl("screen"), hid: ["c"] };
      expect(restoreOffer(onC, turns)).toBe(onC);
    });

    it("ends at the person's own message, before or after them: what was hidden is then gone for good", () => {
      for (const turns of [
        [shown("a"), hidden("b"), hidden("c"), app("j"), shown("d")],
        [shown("a"), hidden("b"), hidden("c"), shown("d"), app("j")],
      ]) {
        expect(restoreOffer(record, turns)).toBeNull();
        expect(restoreOffer(null, turns)).toBeNull();
      }
    });

    // "Continue" under a reply cut at its length limit is a message the app writes, but the person pressed it, and it
    // carries on the reply the restore left last: brought back, the hidden turns would come between that reply and the
    // rest of it. It ends the way back as the person's own message does.
    it("ends at the Continue the person pressed, as at their own message; a restore made after one is still offered", () => {
      const pressed = app("k", { userText: CONTINUE_PROMPT });
      for (const turns of [
        [shown("a"), hidden("b"), hidden("c"), pressed],
        [shown("a"), hidden("b"), hidden("c"), app("j"), pressed],
        [shown("a"), hidden("b"), hidden("c"), pressed, app("j")],
      ]) {
        expect(restoreOffer(record, turns)).toBeNull();
        expect(restoreOffer(null, turns)).toBeNull();
      }
      expect(restoreOffer(record, [shown("a"), pressed, hidden("b"), hidden("c")])).toBe(record);
    });

    // A summary made in the app's turn was made without the hidden turns, and the model reads only what comes after the
    // summary in force: turns brought back before it would be shown to the person and never to the model.
    it("ends at an app's turn holding a summary in force; not at one whose summary was undone, nor one that only cleared", () => {
      const compaction = (method: "summary" | "cleared", over: Record<string, unknown> = {}) => ({
        kind: "compaction",
        id: `k-${method}`,
        method,
        cleared: [],
        ...(method === "summary" ? { summary_text: "what was said before" } : {}),
        ...over,
      });
      const after = (part: Record<string, unknown>) => [
        shown("a"),
        hidden("b"),
        hidden("c"),
        app("j", { parts: [part as Any] }),
      ];
      expect(restoreOffer(record, after(compaction("summary")))).toBeNull();
      expect(restoreOffer(null, after(compaction("summary")))).toBeNull();
      expect(restoreOffer(record, after(compaction("summary", { undone: true })))).toBe(record);
      expect(restoreOffer(record, after(compaction("cleared")))).toBe(record);
    });
  });
});

describe("isRestoreRecord", () => {
  it("accepts a record with the restore it was made on top of, and refuses one whose earlier restore is malformed", () => {
    const base = { turnId: "a", before: null, hid: ["a"] };
    expect(isRestoreRecord({ ...base, prev: { turnId: "b", before: null, hid: ["b"] } })).toBe(
      true,
    );
    expect(isRestoreRecord({ ...base, prev: { turnId: 7, hid: [] } })).toBe(false);
    expect(isRestoreRecord(base)).toBe(true); // what an older build wrote
  });
});
