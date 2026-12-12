// The context size a chat runs at (art-daddy/backlog#229): the model's standard window, or longer sessions once they
// can be chosen. The owner, 11 Dec 2026: "Show it disabled now; turn it on later, remembered per chat". These hold that
// a chat runs at the standard size unless longer sessions were chosen for it while they could be, that nothing is
// stored while they cannot, and that what is stored survives a restart and cannot grow without bound.
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetContextSizes,
  __setLongSessionsAvailable,
  chooseSize,
  chosenSize,
  LONG_SESSIONS_AVAILABLE,
  MAX_REMEMBERED,
  useContextSize,
  useContextSizes,
} from "./contextSize";

const KEY = "artdaddy.contextSize.v1";
const sizeOf = (chatId: string | null | undefined) =>
  chosenSize(useContextSizes.getState(), chatId);
const stored = (): unknown => {
  const raw = localStorage.getItem(KEY);
  return raw === null ? null : JSON.parse(raw);
};

/** The app starting again: a fresh copy of the module, which reads what storage holds. */
async function restart(): Promise<typeof import("./contextSize")> {
  vi.resetModules();
  return import("./contextSize");
}

beforeEach(() => {
  localStorage.clear();
  __resetContextSizes();
});

describe("the size a chat runs at", () => {
  it("is the standard size for every chat until longer sessions are chosen for it, even while they can be", () => {
    __setLongSessionsAvailable(true);
    // Names every object has included: only a choice made for the chat counts.
    for (const id of ["chat-a", "constructor", "toString", "", null, undefined])
      expect(sizeOf(id), String(id)).toBe("standard");
  });

  it("ships with longer sessions off: shown, and not yet a choice", () => {
    expect(LONG_SESSIONS_AVAILABLE).toBe(false);
    expect(useContextSizes.getState().longAvailable).toBe(false);
  });

  it("refuses longer sessions while they cannot be chosen, and stores nothing", () => {
    __setLongSessionsAvailable(false);
    expect(chooseSize("chat-a", "long")).toBe(false);
    expect(sizeOf("chat-a")).toBe("standard");
    expect(useContextSizes.getState().long).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("refuses a chat that has no id yet", () => {
    __setLongSessionsAvailable(true);
    for (const id of [null, undefined, ""]) expect(chooseSize(id, "long"), String(id)).toBe(false);
    expect(useContextSizes.getState().long).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("writes nothing when the standard size is chosen for a chat that never chose longer sessions", () => {
    expect(chooseSize("chat-a", "standard")).toBe(true);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("remembers longer sessions for the one chat they were chosen for", () => {
    __setLongSessionsAvailable(true);
    expect(chooseSize("chat-a", "long")).toBe(true);
    expect(sizeOf("chat-a")).toBe("long");
    expect(sizeOf("chat-b")).toBe("standard");
    expect(stored()).toEqual(["chat-a"]);
  });

  it("keeps the choice after the app starts again", async () => {
    __setLongSessionsAvailable(true);
    chooseSize("chat-a", "long");
    const app = await restart();
    // A restarted app has this build's availability; turned on, as a build that offers them will be.
    app.__setLongSessionsAvailable(true);
    expect(app.chosenSize(app.useContextSizes.getState(), "chat-a")).toBe("long");
    expect(app.chosenSize(app.useContextSizes.getState(), "chat-b")).toBe("standard");
  });

  it("forgets the chat when the standard size is chosen again, even while longer sessions are off", () => {
    __setLongSessionsAvailable(true);
    chooseSize("chat-a", "long");
    chooseSize("chat-b", "long");
    __setLongSessionsAvailable(false);
    expect(chooseSize("chat-a", "standard")).toBe(true);
    expect(stored()).toEqual(["chat-b"]);
    __setLongSessionsAvailable(true);
    expect(sizeOf("chat-a")).toBe("standard");
    expect(sizeOf("chat-b")).toBe("long");
  });

  it("reads the standard size while longer sessions cannot be chosen, whatever was remembered", () => {
    __setLongSessionsAvailable(true);
    chooseSize("chat-a", "long");
    __setLongSessionsAvailable(false);
    expect(sizeOf("chat-a")).toBe("standard");
  });

  it("is followed by a component as it changes", () => {
    const { result } = renderHook(() => useContextSize("chat-a"));
    expect(result.current).toBe("standard");
    act(() => {
      __setLongSessionsAvailable(true);
      chooseSize("chat-a", "long");
    });
    expect(result.current).toBe("long");
    act(() => {
      __setLongSessionsAvailable(false);
    });
    expect(result.current).toBe("standard");
  });

  it("is remembered for at most 200 chats, and the choice made longest ago goes first", () => {
    __setLongSessionsAvailable(true);
    expect(MAX_REMEMBERED).toBe(200);
    for (let i = 0; i < 200; i++) chooseSize(`chat-${i}`, "long");
    chooseSize("chat-0", "long"); // chosen again: now the newest choice
    chooseSize("chat-200", "long"); // the 201st chat
    const kept = stored() as string[];
    expect(kept).toHaveLength(200);
    expect(kept).not.toContain("chat-1");
    expect(kept.slice(-2)).toEqual(["chat-0", "chat-200"]);
    expect(sizeOf("chat-1")).toBe("standard");
    for (const id of ["chat-0", "chat-2", "chat-199", "chat-200"])
      expect(sizeOf(id), id).toBe("long");
    expect(useContextSizes.getState().long).toEqual(kept);
  });

  // Ids that read as whole numbers sort first among an object's keys: the order of the choices must not depend on that.
  it("lets the oldest choice go first whatever the chat ids look like", () => {
    __setLongSessionsAvailable(true);
    chooseSize("chat-old", "long");
    for (let i = 1; i < 200; i++) chooseSize(String(i), "long");
    chooseSize("chat-new", "long");
    expect(sizeOf("chat-old")).toBe("standard");
    expect(sizeOf("1")).toBe("long");
    expect(sizeOf("chat-new")).toBe("long");
    expect((stored() as string[]).at(-1)).toBe("chat-new");
  });

  it("is kept for this session when storage cannot be written", () => {
    __setLongSessionsAvailable(true);
    const full = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      expect(chooseSize("chat-a", "long")).toBe(true);
      expect(sizeOf("chat-a")).toBe("long");
    } finally {
      full.mockRestore();
    }
  });
});

describe("storage that does not read", () => {
  it.each([
    ["torn", "{torn"],
    ["an object", '{"chat-a":"long"}'],
    ["the word alone", '"long"'],
    ["a number", "42"],
    ["null", "null"],
    ["true", "true"],
  ])("counts as nothing remembered: %s", (_what, raw) => {
    localStorage.setItem(KEY, raw);
    __resetContextSizes();
    __setLongSessionsAvailable(true);
    expect(useContextSizes.getState().long).toEqual([]);
    expect(sizeOf("chat-a")).toBe("standard");
  });

  it("keeps only the chat ids it can read, each once, the newest 200", () => {
    const many = Array.from({ length: 250 }, (_, i) => `chat-${i}`);
    localStorage.setItem(
      KEY,
      JSON.stringify(["chat-x", 1, null, "", { id: "chat-y" }, "chat-x", ...many]),
    );
    __resetContextSizes();
    __setLongSessionsAvailable(true);
    const kept = useContextSizes.getState().long;
    expect(kept).toHaveLength(200);
    expect(kept).toEqual(many.slice(-200));
    expect(sizeOf("chat-x")).toBe("standard");
    expect(sizeOf("chat-249")).toBe("long");
  });

  it("counts as nothing remembered when storage cannot be read at all", () => {
    __setLongSessionsAvailable(true);
    chooseSize("chat-a", "long");
    const shut = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    try {
      __resetContextSizes();
      expect(useContextSizes.getState().long).toEqual([]);
    } finally {
      shut.mockRestore();
    }
  });
});
