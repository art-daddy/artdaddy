// What each action a person takes by hand counts as in the editing counts (api/editorEvents.ts), read from a fresh load of
// editorCommands.ts in each test: its table is built when the file loads, and the mutation run only sees a test read
// load-time code when the test itself did the loading. handEdits.test.ts walks the real store; this holds the table's words
// to the counts' own list.
import { beforeAll, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// The first load of these modules is the slow one (they are transformed then): done once here, so that a test's own
// fresh load only runs them again, well inside a test's time on a busy machine.
beforeAll(async () => {
  await Promise.all([import("./editorCommands"), import("../api/editorEvents")]);
}, 120_000);

async function load() {
  vi.resetModules();
  const [commands, events] = await Promise.all([
    import("./editorCommands"),
    import("../api/editorEvents"),
  ]);
  return {
    HAND_EDIT_KIND: commands.HAND_EDIT_KIND as Record<string, unknown>,
    countHandEdits: commands.countHandEdits,
    EDIT_KINDS: events.EDIT_KINDS as readonly string[],
  };
}

/** Every kind a rule gives: its fixed kind, or what its function gives for each shape of what an action is handed. */
function kindsOf(rule: unknown): string[] {
  if (rule === null) return [];
  if (typeof rule !== "function") return [rule as string];
  const given: Any[] = [
    undefined,
    {},
    { duplicate: true },
    { color: "#fff" },
    { text: "hi" },
    { volume: 1 },
  ];
  return given.map((second) => (rule as (...args: Any[]) => string)("c1", second));
}

describe("what a hand action counts as", () => {
  it("is a kind the editing counts know, or nothing, for every action", async () => {
    const { HAND_EDIT_KIND, EDIT_KINDS } = await load();
    const actions = Object.entries(HAND_EDIT_KIND);
    expect(actions.length).toBeGreaterThan(25);
    const unknown = actions.flatMap(([action, rule]) =>
      kindsOf(rule)
        .filter((kind) => !EDIT_KINDS.includes(kind))
        .map((kind) => `${action}: ${JSON.stringify(kind)}`),
    );
    expect(unknown).toEqual([]);
  });

  it("counts a moved clip as a move, and an Alt-dragged copy of one as an addition", async () => {
    const { HAND_EDIT_KIND } = await load();
    const rule = HAND_EDIT_KIND.moveClip as (...args: Any[]) => string;
    expect([
      rule("c1", { toTimelineIn: 5 }),
      rule("c1", { duplicate: true }),
      rule("c1", undefined),
    ]).toEqual(["move", "add", "move"]);
  });

  it("counts a change of a clip's properties by the names it sets: its look, its text, or a setting", async () => {
    const { HAND_EDIT_KIND } = await load();
    const rule = HAND_EDIT_KIND.setClipProperties as (...args: Any[]) => string;
    expect([
      rule("c1", { color: { brightness: 1 } }),
      rule("c1", { effects: [] }),
      rule("c1", { text: "x" }),
      rule("c1", { style: {} }),
      rule("c1", { volume: 0.5 }),
      rule("c1", null),
    ]).toEqual(["effect", "effect", "text", "text", "property", "property"]);
  });

  it("names the actions that change nothing in the project, so they are never counted", async () => {
    const { HAND_EDIT_KIND } = await load();
    expect(
      Object.keys(HAND_EDIT_KIND)
        .filter((action) => HAND_EDIT_KIND[action] === null)
        .sort(),
    ).toEqual(["clipSourceFrames", "copyClip", "processImport"]);
  });
});

describe("counting an action when it is taken", () => {
  it("counts it once, as what it is, under the open project, and hands back what the action does", async () => {
    const { countHandEdits } = await load();
    const record = vi.fn();
    let project = "p1";
    const actions = countHandEdits(
      {
        trimClip: async (id: string) => `trimmed ${id}`,
        copyClip: () => "copied",
        moveClip: (_id: string, opts: Any) => opts,
        notAnAction: () => "untouched",
        setCanvas: 5 as Any,
      },
      () => project,
      record,
    );
    expect(await actions.trimClip("c1")).toBe("trimmed c1");
    expect(actions.copyClip()).toBe("copied");
    expect(actions.moveClip("c1", { duplicate: true })).toEqual({ duplicate: true });
    expect(actions.notAnAction()).toBe("untouched");
    expect(actions.setCanvas).toBe(5);
    expect(record.mock.calls).toEqual([
      ["trim", "p1"],
      ["add", "p1"],
    ]);
    project = "";
    await actions.trimClip("c2");
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("never lets a count that fails stop the action", async () => {
    const { countHandEdits } = await load();
    const actions = countHandEdits(
      { splitClip: () => "split" },
      () => "p1",
      () => {
        throw new Error("the counts are full");
      },
    );
    expect(actions.splitClip()).toBe("split");
  });
});
