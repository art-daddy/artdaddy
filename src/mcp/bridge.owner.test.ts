// An outside agent's call is the request of whoever was signed in when it came in (art-daddy/backlog#224). It waits for the
// project before it runs, and someone else can sign in meanwhile: nothing paid may start in their name.
//
// The door, the tool host, the registry, the real generation tools, the real job runner and the real send run; only the
// network is a stand-in, so nothing is paid and nothing leaves the test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setClerkTokenProvider, verifyAccess } from "../api/auth";
import { identityChanged } from "../api/identity";
import { __testing as gate, holdUntilVerified } from "../api/sessionGate";
import { clearUsage } from "../api/usage";
import { useAuth } from "../store/auth";
import { nameOn, tokenFor } from "../test/signInKit";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs, whenGenerationsSettle } from "../tools/genJobs";
import { closeToolHost } from "../tools/host";
import { dispatch } from "./bridge";

const h = vi.hoisted(() => ({
  /** What the server got: `METHOD path`, and whom the token on it names. */
  received: [] as string[],
  /** What happens while the call waits for the project's tools to be ready, and for its document to open. */
  whileToolsStart: async () => {},
  whileDocumentOpens: async () => {},
  opening: null as Promise<void> | null,
  open: false,
}));

vi.mock("../store/projects", () => ({
  useProjects: {
    getState: () => ({
      activeId: "p1",
      active: { id: "p1", name: "QA" },
      projects: [{ id: "p1", name: "QA" }],
      refresh: async () => undefined,
    }),
  },
}));
vi.mock("../project/openDocuments", async (original) => ({
  ...(await original<typeof import("../project/openDocuments")>()),
  openDocumentById: () => {
    h.opening ??= h.whileDocumentOpens().then(() => void (h.open = true));
    return h.open ? {} : undefined;
  },
}));
vi.mock("../tools", async () => {
  const { ClientToolRegistry } = await import("../tools/registry");
  const { registerGenerationTools } = await import("../tools/generation");
  return {
    ClientToolRegistry,
    createToolRegistry: (getCtx: () => ClientToolContext | null) => {
      const registry = new ClientToolRegistry();
      registerGenerationTools(registry, getCtx);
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
      await h.whileToolsStart();
      return { store: new ProjectStoreAccess("C:/proj", new MemFs()), runner: makeRunner() };
    },
  };
});

/** The token of the session the app holds. */
let token = "";
/** `account` signs in while the app runs, and the server confirms it, or has yet to be asked. */
async function signsIn(account: string, how: "confirmed" | "not yet confirmed", nth = 1) {
  identityChanged();
  token = tokenFor(account, nth);
  if (how === "confirmed") await verifyAccess();
}

/** The agent asks for a picture, which is paid for. */
async function askForAPicture(): Promise<{ isError?: boolean; text: string }> {
  const reply = (await dispatch({
    id: 1,
    method: "tools/call",
    params: { name: "generate_image", arguments: { prompt: "a red kite over the sea" } },
  } as never)) as { isError?: boolean; content: Array<{ text: string }> };
  await whenGenerationsSettle();
  return { isError: reply.isError, text: reply.content[0].text };
}
const paid = () => h.received.filter((request) => /^POST .*\/ai\//.test(request));

beforeEach(async () => {
  h.received.length = 0;
  h.whileToolsStart = async () => {};
  h.whileDocumentOpens = async () => {};
  h.opening = null;
  h.open = false;
  clearUsage();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      h.received.push(`${(init?.method ?? "GET").toUpperCase()} ${pathname} ${nameOn(init)}`);
      return new Response(pathname === "/auth/verify" ? '{"ok":true}' : "{}", { status: 200 });
    }),
  );
  setClerkTokenProvider(async () => token);
  window.history.replaceState({}, "", "/p/p1");
  useAuth.setState({ status: "unlocked", hasStoredSession: true });
  token = tokenFor("user_a");
  holdUntilVerified();
  await verifyAccess();
});
afterEach(async () => {
  await whenGenerationsSettle();
  __resetProjectJobs();
  closeToolHost();
  clearUsage();
  gate.reset();
  setClerkTokenProvider(null);
  useAuth.setState({ status: "checking", account: null, profile: null, hasStoredSession: false });
  vi.unstubAllGlobals();
});

describe("an outside agent's paid call that waits for the project", () => {
  it.each([
    ["its tools start", "whileToolsStart", "confirmed"],
    ["its document opens", "whileDocumentOpens", "confirmed"],
    ["its tools start", "whileToolsStart", "not yet confirmed"],
    ["its document opens", "whileDocumentOpens", "not yet confirmed"],
  ] as const)(
    "pays nothing in the name of someone who signs in while %s (%s, %s)",
    async (_, wait, how) => {
      h[wait] = () => signsIn("user_b", how);
      const reply = await askForAPicture();
      expect(paid()).toEqual([]);
      if (how === "confirmed") {
        expect(reply.isError).toBe(true);
        expect(JSON.parse(reply.text)).toEqual({
          tool: "generate_image",
          ran: false,
          reason: "another account signed in while this call waited, so it did not run",
          remedy:
            "call this again if it is still needed: it then runs for the account that is signed in now",
        });
      }
    },
  );

  it("runs for the one who signed in again meanwhile, when it is the account that was signed in as it came in", async () => {
    h.whileToolsStart = () => signsIn("user_a", "confirmed", 2);
    expect((await askForAPicture()).isError).toBe(false);
    expect(paid()).toHaveLength(1);
    expect(paid()[0]).toMatch(/ user_a \(token 2\)$/);
  });

  it("runs for whoever is signed in when nobody else signs in meanwhile", async () => {
    expect((await askForAPicture()).isError).toBe(false);
    expect(paid()).toHaveLength(1);
    expect(paid()[0]).toMatch(/ user_a$/);
  });
});
