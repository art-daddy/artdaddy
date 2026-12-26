// The door's own answers: what manage_project does over MCP (the door answers it itself, and its `open` and `create`
// switch the app, which the app's own tool never does), and what happens when the app
// is signed out or must update WHILE a call is on its way in. A gate checked at the door and then not again lets a call that
// started before the change run after it, so these change the state at the moment it can really change: while the tool host
// starts, while a project is being created, or while it opens.
//
// The door (`dispatch`), the tool host, the registry and the sign-in and update stores are real; the project list, the open
// documents and the tools themselves are stand-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  activeId: "p1" as string | null,
  /** The project last opened, which is all the store's `active` is. */
  openedId: "p1",
  projects: [{ id: "p1", name: "First cut" }] as Array<{ id: string; name: string }>,
  created: [] as unknown[][],
  renamed: [] as unknown[][],
  duplicated: [] as unknown[][],
  calls: [] as string[],
  /** Whether a project's document opens when the app is sent to it. */
  documentOpens: true,
  /** Each runs once: as the project list is read (the request has passed the door by then), while the tool host starts,
   *  while a project is being created, while the bridge waits for a document. */
  whileReadingProjects: null as null | (() => void),
  whileHostStarts: null as null | (() => void),
  whileCreating: null as null | (() => void),
  whileDocumentOpens: null as null | (() => void),
  routes: [] as string[],
}));

const once = (
  key: "whileReadingProjects" | "whileHostStarts" | "whileCreating" | "whileDocumentOpens",
) => {
  const run = h[key];
  h[key] = null;
  run?.();
};

vi.mock("../platform", () => ({
  platform: { name: "tauri", capabilities: { localTools: true, fileSystem: true }, apiBaseUrl: "" },
}));
vi.mock("../store/projects", () => ({
  useProjects: {
    getState: () => {
      once("whileReadingProjects");
      return {
        activeId: h.activeId,
        active: h.projects.find((p) => p.id === h.openedId) ?? null,
        projects: h.projects,
        refresh: async () => undefined,
        // The store's own: a project it makes is the active one at once, before anything opens it.
        create: async (...args: unknown[]) => {
          h.created.push(args);
          once("whileCreating");
          const made = { id: "made_1", name: String(args[0]) };
          h.projects = [...h.projects, made];
          h.activeId = made.id;
          return made;
        },
        // The store's own: rename changes the name in the list; duplicate adds the copy and never opens it.
        rename: async (id: string, name: string) => {
          h.renamed.push([id, name]);
          h.projects = h.projects.map((p) => (p.id === id ? { ...p, name } : p));
        },
        duplicate: async (id: string, name?: string) => {
          h.duplicated.push([id, name]);
          const source = h.projects.find((p) => p.id === id);
          const copy = { id: "copy_1", name: name ?? `${source?.name ?? id} copy` };
          h.projects = [...h.projects, copy];
          return copy;
        },
      };
    },
  },
}));
vi.mock("../project/openDocuments", () => ({
  openDocumentById: () => {
    once("whileDocumentOpens");
    return h.documentOpens ? {} : undefined;
  },
}));
vi.mock("../tools", async () => {
  const { ClientToolRegistry } = await import("../tools/registry");
  const { toolDefinitions } = await import("../contract");
  return {
    ClientToolRegistry,
    createToolRegistry: () => {
      const registry = new ClientToolRegistry();
      for (const { name } of toolDefinitions())
        registry.register(name, () => {
          h.calls.push(name);
          return { ok: true };
        });
      return registry;
    },
  };
});
vi.mock("../tools/dataRoot", async (original) => ({
  ...(await original<typeof import("../tools/dataRoot")>()),
  projectDirFor: async () => "C:/proj",
}));
vi.mock("../tools/tauri", async () => {
  const { MemFs, makeRunner } = await import("../test/timelineKit");
  const { ProjectStoreAccess } = await import("../tools/store");
  return {
    makeTauriContext: async () => {
      once("whileHostStarts");
      return { store: new ProjectStoreAccess("C:/proj", new MemFs()), runner: makeRunner() };
    },
  };
});

// What the router hears: one listener for the whole file, as the app has one.
window.addEventListener("popstate", () => h.routes.push(window.location.pathname));

type Reply = { isError?: boolean; content: Array<{ type: string; text: string }> };

async function call(name: string, args: Record<string, unknown> = {}): Promise<Reply> {
  const { dispatch } = await import("./bridge");
  return (await dispatch({
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  } as never)) as unknown as Reply;
}

beforeEach(async () => {
  vi.resetModules();
  vi.useRealTimers();
  h.activeId = "p1";
  h.openedId = "p1";
  h.projects = [
    { id: "p1", name: "First cut" },
    { id: "p2", name: "Second cut" },
  ];
  h.created.length = 0;
  h.renamed.length = 0;
  h.duplicated.length = 0;
  h.calls.length = 0;
  h.documentOpens = true;
  h.whileReadingProjects = null;
  h.whileHostStarts = null;
  h.whileCreating = null;
  h.whileDocumentOpens = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 200 })),
  );
  window.history.replaceState({}, "", "/p/p1");
  const { useAuth } = await import("../store/auth");
  useAuth.setState({ status: "unlocked", hasStoredSession: true });
  const { useCompatibility } = await import("../update/compatibility");
  useCompatibility.setState({ status: "allowed" });
  // Every module the door loads on its way, loaded now: a test on a fake clock then waits on nothing but that clock.
  // In the app the project store brings timeline/canvas with it; the stand-in above does not.
  await call("manage_project", { action: "current" });
  await Promise.all([
    import("../timeline/canvas"),
    import("../tools/dataRoot"),
    import("../project/openDocuments"),
  ]);
  h.routes.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

/** The reply's text as the JSON object it carries (every answer of the door here is one). */
const body = (reply: Reply): Record<string, unknown> => JSON.parse(reply.content[0].text);

/** Run the fake clock on, in small steps, until `pending` settles or `ms` have passed; whether it settled. */
async function runClock(pending: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false;
  void pending.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let spent = 0; spent < ms && !settled; spent += 100) await vi.advanceTimersByTimeAsync(100);
  return settled;
}

describe("a gate that closes while a call is on its way in", () => {
  it("the person signs out while the tool host starts: refused, named as sign-in, and nothing runs", async () => {
    const { useAuth } = await import("../store/auth");
    h.whileHostStarts = () => useAuth.setState({ status: "locked", hasStoredSession: false });
    const reply = await call("get_timeline");
    expect(reply.isError).toBe(true);
    expect(body(reply)).toMatchObject({ tool: "get_timeline", ran: false });
    expect(String(body(reply).reason)).toMatch(/sign-in screen/);
    expect(h.calls, "a tool ran for a signed-out app").toEqual([]);
  });

  it("an update becomes required while the project opens: refused at once, named as the update, and nothing runs", async () => {
    const { useCompatibility } = await import("../update/compatibility");
    h.documentOpens = false;
    h.whileDocumentOpens = () => useCompatibility.setState({ status: "required" });
    const started = Date.now();
    const reply = await call("get_timeline");
    // Not after the 15 s the bridge gives a document to open: the update is known at once.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(reply.isError).toBe(true);
    expect(body(reply)).toMatchObject({ ran: false });
    expect(String(body(reply).reason)).toMatch(/required update/);
    expect(h.calls, "a tool ran on a build that must update").toEqual([]);
  });

  it("an update becomes required while manage_project creates a project: it is created, not opened, and the reply says why", async () => {
    const { useCompatibility } = await import("../update/compatibility");
    h.whileCreating = () => useCompatibility.setState({ status: "required" });
    window.history.replaceState({}, "", "/");
    const reply = await call("manage_project", { action: "create", name: "Trailer" });
    expect(h.created).toHaveLength(1);
    expect(reply.isError).toBe(true);
    expect(body(reply)).toMatchObject({ created: "made_1", name: "Trailer", ready: false });
    expect(String(body(reply).reason)).toMatch(/requires an update/);
    expect(window.location.pathname, "a build that must update opened the project").toBe("/");
  });

  it("the person signs out as manage_project opens a project: refused, named as sign-in, and the app stays where it was", async () => {
    const { useAuth } = await import("../store/auth");
    h.whileReadingProjects = () => useAuth.setState({ status: "locked", hasStoredSession: false });
    window.history.replaceState({}, "", "/");
    const reply = await call("manage_project", { action: "open", id: "p2" });
    expect(reply.isError, "a signed-out app reported a project as opened").toBe(true);
    expect(body(reply)).toMatchObject({ opened: "p2", ready: false });
    expect(String(body(reply).reason)).toMatch(/sign-in screen/);
    expect(String(body(reply).remedy)).toMatch(/sign in/);
    expect(window.location.pathname).toBe("/");
  });

  it("an update becomes required while manage_project opens a project: the reply names the update, not a slow open", async () => {
    const { useCompatibility } = await import("../update/compatibility");
    h.documentOpens = false;
    h.whileDocumentOpens = () => useCompatibility.setState({ status: "required" });
    const reply = await call("manage_project", { action: "open", id: "p2" });
    expect(reply.isError).toBe(true);
    expect(body(reply)).toMatchObject({ ran: false });
    expect(String(body(reply).reason)).toMatch(/required update/);
  });

  it("the door refuses a signed-out app and says that nothing ran", async () => {
    const { useAuth } = await import("../store/auth");
    useAuth.setState({ status: "locked", hasStoredSession: false });
    const reply = await call("get_timeline");
    expect(reply.isError).toBe(true);
    expect(body(reply).ran).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it("manage_project is refused on a build that must update, before it lists, opens or creates anything", async () => {
    const { useCompatibility } = await import("../update/compatibility");
    useCompatibility.setState({ status: "required" });
    window.history.replaceState({}, "", "/");
    for (const args of [
      { action: "list" },
      { action: "open", id: "p1" },
      { action: "open", project_id: "p1" },
      { action: "create", name: "X" },
      { action: "rename", name: "X" },
      { action: "duplicate" },
    ]) {
      const reply = await call("manage_project", args);
      expect(reply.isError, JSON.stringify(args)).toBe(true);
      expect(body(reply).ran, JSON.stringify(args)).toBe(false);
    }
    expect(h.created).toEqual([]);
    expect(h.renamed).toEqual([]);
    expect(h.duplicated).toEqual([]);
    expect(h.routes).toEqual([]);
  });
});

describe("manage_project", () => {
  it("list: every project by id and name, and which one is open", async () => {
    const reply = await call("manage_project", { action: "list" });
    expect(reply.isError).toBe(false);
    expect(body(reply)).toEqual({
      active_id: "p1",
      projects: [
        { id: "p1", name: "First cut" },
        { id: "p2", name: "Second cut" },
      ],
    });
  });

  it("open: sends the app to the project the way a click does, and says it is ready once its document is open", async () => {
    window.history.replaceState({}, "", "/");
    const reply = await call("manage_project", { action: "open", id: "p2" });
    expect(window.location.pathname).toBe("/p/p2");
    expect(h.routes, "the router was told").toEqual(["/p/p2"]);
    expect(reply.isError).toBe(false);
    expect(body(reply)).toEqual({ opened: "p2", ready: true });
  });

  it("open: a project whose document never opens is reported as not ready, as an error that says what to do", async () => {
    vi.useFakeTimers();
    h.documentOpens = false;
    const pending = call("manage_project", { action: "open", id: "p2" });
    expect(await runClock(pending, 20_000)).toBe(true);
    const reply = await pending;
    expect(reply.isError).toBe(true);
    expect(body(reply)).toMatchObject({ opened: "p2", ready: false });
    expect(String(body(reply).reason)).toMatch(/did not finish opening/);
    expect(String(body(reply).remedy)).toMatch(/action='current'/);
  });

  it("open: a project still opening is waited for, and not given up on before its time", async () => {
    vi.useFakeTimers();
    h.documentOpens = false;
    const pending = call("manage_project", { action: "open", id: "p2" });
    expect(await runClock(pending, 10_000), "gave up on a project that was still opening").toBe(
      false,
    );
    h.documentOpens = true;
    expect(await runClock(pending, 1_000)).toBe(true);
    expect(body(await pending)).toEqual({ opened: "p2", ready: true });
  });

  it("create: makes the project with the name, aspect and fps asked for, opens it and says so", async () => {
    window.history.replaceState({}, "", "/");
    const reply = await call("manage_project", {
      action: "create",
      name: "  Trailer  ",
      aspect: "16:9",
      fps: 25,
    });
    expect(h.created).toEqual([["Trailer", "16:9", 25]]);
    expect(window.location.pathname).toBe("/p/made_1");
    expect(reply.isError).toBe(false);
    expect(body(reply)).toEqual({ created: "made_1", name: "Trailer", ready: true });
  });

  it("create: an fps written as plain text is passed on as that number", async () => {
    // A number written as text is read as the number at every numeric parameter
    // (art-daddy/backlog#209), manage_project's fps included, though the bridge answers that tool
    // itself. Until then "25" was not passed on at all.
    await call("manage_project", { action: "create", name: "T", fps: "25" });
    expect(h.created).toEqual([["T", undefined, 25]]);
  });

  it.each([
    [{ action: "open" }, /open requires 'project_id'/],
    [{ action: "open", id: "" }, /open requires 'project_id'/],
    [
      { action: "open", project_id: "C:\\Users\\me\\Videos\\Trip" },
      /a folder path is not a project id/,
    ],
    [{ action: "create" }, /create requires 'name'/],
    [{ action: "create", name: "   " }, /create requires 'name'/],
    // A shape the app's own create does not know is refused, where it used to make a 9:16 project without a word.
    [{ action: "create", name: "T", aspect: "vertical" }, /unknown aspect 'vertical'/],
    [{ action: "create", name: "T", quality: "8K" }, /unknown quality '8K'/],
    [{ action: "rename" }, /rename requires 'name'/],
    [{ action: "rename", name: "X", project_id: "nope" }, /project not found: nope/],
    [{ action: "duplicate", project_id: "nope" }, /project not found: nope/],
    [{ action: "remove" }, /unknown action 'remove'/],
    [{}, /unknown action ''/],
    // An argument the tool does not have, which the call would then be made without: the rename landed on the open project
    // instead of p2, and the project was made vertical.
    [
      { action: "rename", project: "p2", name: "X" },
      /unknown param\(s\) project\. Allowed: .*project_id.*\. Call manage_project with action 'list'/,
    ],
    [{ action: "duplicate", project: "p2" }, /unknown param\(s\) project\./],
    [
      { action: "create", name: "T", aspect_ratio: "16:9" },
      /unknown param\(s\) aspect_ratio\. Allowed: .*\baspect\b/,
    ],
    // A project named with nothing in it is a mistake, not the open project.
    [{ action: "rename", project_id: "", name: "X" }, /project id is required/],
    [{ action: "rename", project_id: "  ", name: "X" }, /project id is required/],
    [{ action: "rename", id: "", name: "X" }, /project id is required/],
    [{ action: "duplicate", project_id: "" }, /project id is required/],
    // Opening closes the project on the person's screen, so an id no project has is refused before that.
    [{ action: "open", project_id: "nope" }, /project not found: nope/],
    [{ action: "open", id: "nope" }, /project not found: nope/],
    // A rate the app cannot make, which became another one without a word (art-daddy/backlog#262).
    [{ action: "create", name: "T", fps: 500 }, /fps must be a whole number between 1 and 120/],
    [{ action: "create", name: "T", fps: -24 }, /fps must be a whole number between 1 and 120/],
    [{ action: "create", name: "T", fps: "-24" }, /fps must be a whole number between 1 and 120/],
    [{ action: "create", name: "T", fps: 29.97 }, /fps must be a whole number .*got 29\.97/],
    [{ action: "create", name: "T", fps: "25 fps" }, /fps must be a whole number .*got "25 fps"/],
  ])("refuses %j without creating, changing or opening anything", async (args, why) => {
    window.history.replaceState({}, "", "/");
    const reply = await call("manage_project", args);
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(why);
    expect(h.created).toEqual([]);
    expect(h.renamed).toEqual([]);
    expect(h.duplicated).toEqual([]);
    expect(h.routes).toEqual([]);
    expect(window.location.pathname).toBe("/");
  });

  it("create: a size scales the shape asked for, or 9:16 when none is named; with neither the store makes its own", async () => {
    await call("manage_project", { action: "create", name: "A", aspect: "1:1", quality: "720p" });
    await call("manage_project", { action: "create", name: "B", quality: "4K" });
    await call("manage_project", { action: "create", name: "C" });
    expect(h.created).toEqual([
      ["A", "1:1", undefined, undefined, "720p"],
      ["B", "9:16", undefined, undefined, "4K"],
      ["C", undefined, undefined],
    ]);
  });

  it("open: a project named by project_id or, as scripts written before it still send, by id", async () => {
    window.history.replaceState({}, "", "/");
    expect(body(await call("manage_project", { action: "open", project_id: "p2" }))).toEqual({
      opened: "p2",
      ready: true,
    });
    // Both named: project_id is the one read.
    expect(
      body(await call("manage_project", { action: "open", project_id: "p1", id: "p2" })),
    ).toEqual({ opened: "p1", ready: true });
    expect(window.location.pathname).toBe("/p/p1");
  });

  it("rename: the open project when none is named, or the one named; the app stays where it is", async () => {
    const first = await call("manage_project", { action: "rename", name: "  Final cut  " });
    expect(first.isError).toBe(false);
    expect(body(first)).toEqual({ renamed: "p1", name: "Final cut" });
    const second = await call("manage_project", {
      action: "rename",
      project_id: "p2",
      name: "B-roll",
    });
    expect(body(second)).toEqual({ renamed: "p2", name: "B-roll" });
    expect(h.renamed).toEqual([
      ["p1", "Final cut"],
      ["p2", "B-roll"],
    ]);
    expect(h.routes, "a rename moved the app").toEqual([]);
  });

  it.each([
    ["no project was open yet", () => (h.activeId = null)],
    // The start screen after a project was closed: the store still names the last one, which is not on the screen.
    ["the start screen is showing", () => (h.documentOpens = false)],
  ])(
    "rename and duplicate that name no project while %s: refused, and nothing changes",
    async (_when, close) => {
      close();
      for (const [verb, args] of [
        ["rename", { action: "rename", name: "X" }],
        ["rename", { action: "rename", name: "X", project_id: null }],
        ["duplicate", { action: "duplicate" }],
      ] as const) {
        const reply = await call("manage_project", args);
        expect(reply.isError, JSON.stringify(args)).toBe(true);
        expect(reply.content[0].text, JSON.stringify(args)).toContain(
          `no project is open to ${verb}: say which project.`,
        );
      }
      expect(h.renamed).toEqual([]);
      expect(h.duplicated).toEqual([]);
      // One that is named needs nothing open.
      const named = await call("manage_project", { action: "rename", id: "p2", name: "B-roll" });
      expect(body(named)).toEqual({ renamed: "p2", name: "B-roll" });
    },
  );

  it("duplicate: copies the open project as a new one in the list, and nothing switches", async () => {
    const reply = await call("manage_project", { action: "duplicate", name: "Backup" });
    expect(reply.isError).toBe(false);
    expect(body(reply)).toMatchObject({ created: "copy_1", name: "Backup", copied_from: "p1" });
    expect(String(body(reply).note)).toMatch(
      /Nothing switched: the open project is still "First cut"/,
    );
    expect(h.duplicated).toEqual([["p1", "Backup"]]);
    expect(h.routes, "a duplicate opened the copy").toEqual([]);
    expect(window.location.pathname).toBe("/p/p1");
  });

  it("current: a project that is no longer in the list is reported with no name, not as a failure", async () => {
    h.activeId = "gone";
    const reply = await call("manage_project", { action: "current" });
    expect(reply.isError).toBe(false);
    expect(body(reply)).toEqual({ active_id: "gone", name: null });
  });

  it.each([
    ["list_projects", "list"],
    ["new_project", "create"],
    ["open_project", "open"],
    ["rename_project", "rename"],
    ["duplicate_project", "duplicate"],
  ])(
    "a call by the replaced name %s is told to call manage_project action '%s', before the open project is asked for, and nothing runs",
    async (old, action) => {
      // No project open: the answer still names the tool to call, not "No project is open".
      h.activeId = null;
      window.history.replaceState({}, "", "/");
      const reply = await call(old, { project_id: "p1", name: "X" });
      expect(reply.isError).toBe(true);
      expect(reply.content[0].text).toContain(`call manage_project with action '${action}'`);
      expect(reply.content[0].text).toMatch(/Nothing was done\.$/);
      expect(h.calls).toEqual([]);
      expect(h.created).toEqual([]);
      expect(h.renamed).toEqual([]);
      expect(h.duplicated).toEqual([]);
      expect(window.location.pathname).toBe("/");
    },
  );

  // `open` learned that "ready: false" travelling alone, as a success, made an agent carry on while every write went to
  // the project that was still active (art-daddy/backlog#108). `create` answered a project that was made but did not
  // open (a slow disk, a project before it that could not be saved) the same way, so the agent went on to edits that
  // never reached the new project. Now it is an error that says what to do.
  it("create: a project that was created but did not open is an error that says what to do", async () => {
    vi.useFakeTimers();
    h.documentOpens = false;
    const pending = call("manage_project", { action: "create", name: "Trailer" });
    expect(await runClock(pending, 20_000)).toBe(true);
    const reply = await pending;
    expect(body(reply)).toMatchObject({ created: "made_1", ready: false });
    expect(reply.isError, "a project that did not open was reported as a success").toBe(true);
    expect(String(body(reply).reason)).toMatch(/did not finish opening/);
    expect(String(body(reply).remedy)).toMatch(/action='open' with project_id 'made_1'/);
    // It is the active project all the same, and `current` calls it by its own name, not by the one open before.
    expect(body(await call("manage_project", { action: "current" }))).toEqual({
      active_id: "made_1",
      name: "Trailer",
    });
  });

  it("create: a project made while the app shows its sign-in screen says to sign in, then open it", async () => {
    const { useAuth } = await import("../store/auth");
    h.whileCreating = () => useAuth.setState({ status: "locked", hasStoredSession: false });
    const reply = await call("manage_project", { action: "create", name: "Trailer" });
    expect(h.created).toHaveLength(1);
    expect(reply.isError).toBe(true);
    expect(body(reply)).toMatchObject({ created: "made_1", ready: false });
    expect(String(body(reply).reason)).toMatch(/sign-in screen/);
    expect(String(body(reply).remedy)).toMatch(
      /^sign in in the ArtDaddy window, then call manage_project action='open'/,
    );
  });
});
