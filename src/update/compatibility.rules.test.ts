// The build gate: whether this installed build may still work, as the selected service decides, and what the app
// remembers of that decision for a later launch without a connection. Each test checks what a person gets (the gate's
// status, the sentence it shows, whether a paid request leaves the app) and what a restart keeps, never how the module
// keeps it: the saved verdicts are found by what they hold, not by their key.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { catalogIdentity } from "../contract";
import { setApiBase } from "../api/config";
import { identityChanged } from "../api/identity";

const platform = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({ platform }));
vi.mock("../api/auth", () => ({
  authedFetch: (url: string, init: RequestInit) => fetch(url, init),
  fetchBesideSignIn: (url: string, init: RequestInit) => fetch(url, init),
}));

import {
  ClientUpdateRequiredError,
  askBesideSignIn,
  assertCompatibleClient,
  compatibilityAllowsWork,
  fetchCompatibleClient,
  markUpdateRequired,
  useCompatibility,
} from "./compatibility";

let serviceNumber = 0;
let service = "";
/** Point the app at a service it has never asked, so no earlier test's verdict applies. */
function useNewService(): string {
  service = `https://gate-${++serviceNumber}.example`;
  setApiBase(service);
  useCompatibility.setState({ status: "checking", error: null });
  return service;
}

beforeEach(() => {
  localStorage.clear();
  platform.name = "tauri";
  useNewService();
});
afterEach(() => {
  setApiBase(null);
  vi.useRealTimers();
});

const gate = () => useCompatibility.getState();
const check = () => gate().check();
const verdict = (supported: boolean): Response =>
  new Response(
    JSON.stringify({ catalog_id: catalogIdentity(), supported, required_update: !supported }),
  );

/** Every request the app sends goes to `handler`, the service as this test plays it. */
function serve(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const transport = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal("fetch", transport);
  return transport;
}
const goOffline = () => serve(() => Promise.reject(new TypeError("Failed to fetch")));

/** A service that answers only when the test says so. */
function hold() {
  const pending: Array<{
    init?: RequestInit;
    reply: (response: Response) => void;
    fail: (error: unknown) => void;
  }> = [];
  const transport = serve(
    (_url, init) => new Promise<Response>((reply, fail) => pending.push({ init, reply, fail })),
  );
  return { transport, pending };
}

/** The verdicts saved for a later launch, wherever the app keeps them. */
function savedVerdicts(
  storage: Storage = localStorage,
): Array<{ key: string; value: Record<string, unknown> }> {
  const out: Array<{ key: string; value: Record<string, unknown> }> = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key === null) continue;
    try {
      const value: unknown = JSON.parse(storage.getItem(key) ?? "null");
      if (value && typeof value === "object" && "supported" in value)
        out.push({ key, value: value as Record<string, unknown> });
    } catch {
      // not a verdict
    }
  }
  return out;
}

/** The app closed and opened again: nothing in memory survives, only what it saved. */
async function restart() {
  vi.resetModules();
  return import("./compatibility");
}

/** Storage that keeps working except for the operations `broken` replaces. Returns the real storage underneath. */
function storageWith(broken: Partial<Pick<Storage, "getItem" | "setItem" | "removeItem">>) {
  const disk = localStorage;
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => disk.getItem(k),
    setItem: (k: string, v: string) => disk.setItem(k, v),
    removeItem: (k: string) => disk.removeItem(k),
    key: (i: number) => disk.key(i),
    get length() {
      return disk.length;
    },
    ...broken,
  });
  return disk;
}

describe("the question the gate asks", () => {
  it("asks the selected service, by a JSON POST, about this build's own catalog", async () => {
    // The service as the server implements the route: anything else is not the question it answers.
    const transport = serve((url, init) => {
      const body = JSON.parse(String(init?.body ?? "null")) as { catalog_id?: unknown } | null;
      const json = new Headers(init?.headers).get("content-type") === "application/json";
      return url === `${service}/client/compatibility` &&
        init?.method === "POST" &&
        json &&
        body?.catalog_id === catalogIdentity()
        ? verdict(true)
        : new Response("no such route", { status: 404 });
    });
    await check();
    expect(gate()).toMatchObject({ status: "allowed", error: null });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("which answers decide the build", () => {
  it("a refusal about this catalog locks the build until it is updated", async () => {
    serve(() => verdict(false));
    await check();
    expect(gate()).toMatchObject({ status: "required", error: null });
    expect(compatibilityAllowsWork()).toBe(false);
    expect(() => assertCompatibleClient()).toThrow(ClientUpdateRequiredError);
  });

  it("any answer other than a clear yes or no about this catalog leaves a new build unverified, and says why", async () => {
    const decisive = (body: Record<string, unknown>) =>
      body.catalog_id === catalogIdentity() &&
      ((body.supported === true && body.required_update === false) ||
        (body.supported === false && body.required_update === true));
    const flag = fc.oneof(
      fc.boolean(),
      fc.constantFrom<unknown>(undefined, null, 0, 1, "true", "false", [], {}),
    );
    const id = fc.oneof(
      fc.constant(catalogIdentity()),
      fc.string(),
      fc.constantFrom<unknown>(undefined, null, 0),
    );
    const mine = catalogIdentity();
    await fc.assert(
      fc.asyncProperty(
        fc.record({ catalog_id: id, supported: flag, required_update: flag }, { requiredKeys: [] }),
        async (body) => {
          fc.pre(!decisive(body));
          useNewService();
          serve(() => new Response(JSON.stringify(body)));
          await check();
          expect(gate().status).toBe("unverified");
          expect(gate().error).toMatch(/invalid compatibility result/);
          expect(compatibilityAllowsWork()).toBe(false);
        },
      ),
      {
        numRuns: 80,
        // The near misses, every run: a yes that says an update is required, a no that says none is, a missing flag,
        // and verdicts that are only truthy or falsy.
        examples: [
          [{ catalog_id: mine, supported: true, required_update: true }],
          [{ catalog_id: mine, supported: false, required_update: false }],
          [{ catalog_id: mine, supported: true }],
          [{ catalog_id: mine, supported: "true", required_update: false }],
          [{ catalog_id: mine, supported: 0, required_update: true }],
          [{ catalog_id: `${mine} `, supported: true, required_update: false }],
          [{}],
        ],
      },
    );
  });

  it("an error status is never a verdict, even when its body approves the build", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 400, max: 599 }), async (status) => {
        useNewService();
        serve(
          () =>
            new Response(
              JSON.stringify({
                catalog_id: catalogIdentity(),
                supported: true,
                required_update: false,
              }),
              { status },
            ),
        );
        await check();
        expect(gate().status).toBe("unverified");
        expect(gate().error).toMatch(/Couldn't verify this build/);
      }),
      { numRuns: 25 },
    );
  });
});

describe("what a restart remembers", () => {
  it("a fresh launch holds work until the service has answered", async () => {
    const app = await restart();
    expect(app.useCompatibility.getState()).toMatchObject({ status: "checking", error: null });
    expect(app.compatibilityAllowsWork()).toBe(false);
  });

  it("a build the service never verified gains nothing from a failed check, even across a restart", async () => {
    goOffline();
    await check();
    expect(gate().status).toBe("unverified");
    expect(savedVerdicts()).toEqual([]);
    const app = await restart();
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("unverified");
  });

  it("a verified build stays usable offline after a restart, and after the one after that", async () => {
    serve(() => verdict(true));
    await check();
    goOffline();
    for (let launch = 1; launch <= 2; launch++) {
      const app = await restart();
      await app.useCompatibility.getState().check();
      expect(app.useCompatibility.getState().status, `offline launch ${launch}`).toBe("allowed");
    }
  });

  it("a refusal holds across a restart while the service is unreachable", async () => {
    serve(() => verdict(false));
    await check();
    goOffline();
    const app = await restart();
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("required");
    expect(app.compatibilityAllowsWork()).toBe(false);
  });

  it("an approval after a refusal unlocks the build, also after a restart", async () => {
    serve(() => verdict(false));
    await check();
    serve(() => verdict(true));
    await check();
    expect(gate().status).toBe("allowed");
    goOffline();
    const app = await restart();
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("allowed");
  });

  const otherBuild: Array<[string, Record<string, unknown>]> = [
    ["another build", { build: "artdaddy@0.0.1-older" }],
    ["another catalog", { id: "the-catalog-of-another-build" }],
  ];

  it.each([
    ...otherBuild,
    ["a verdict that is not a yes or a no", { supported: "true" }],
    ["a verdict that is a number", { supported: 1 }],
  ])("a saved permission for %s unlocks nothing after a restart", async (_case, change) => {
    serve(() => verdict(true));
    await check();
    const [saved] = savedVerdicts();
    expect(saved, "the verified build saved its permission").toBeDefined();
    localStorage.setItem(saved.key, JSON.stringify({ ...saved.value, ...change }));
    goOffline();
    const app = await restart();
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("unverified");
  });

  it.each(otherBuild)(
    "a saved refusal for %s does not condemn this build",
    async (_case, change) => {
      serve(() => verdict(false));
      await check();
      const [saved] = savedVerdicts();
      expect(saved, "the refused build saved its refusal").toBeDefined();
      localStorage.setItem(saved.key, JSON.stringify({ ...saved.value, ...change }));
      goOffline();
      const app = await restart();
      await app.useCompatibility.getState().check();
      expect(app.useCompatibility.getState().status).toBe("unverified");
    },
  );
});

describe("storage the gate cannot trust", () => {
  it("storage that will not forget an old permission stops the check before it asks the service", async () => {
    serve(() => verdict(true));
    await check();
    storageWith({ removeItem: () => undefined });
    const transport = serve(() => verdict(true));
    await check();
    expect(transport).not.toHaveBeenCalled();
    expect(gate().status).toBe("unverified");
    expect(gate().error).toMatch(/clear offline permission safely/);
  });

  it("a paid request is refused before it leaves when an old permission cannot be cleared", async () => {
    serve(() => verdict(true));
    await check();
    storageWith({ removeItem: () => undefined });
    const transport = serve(() => new Response("{}"));
    await expect(
      fetchCompatibleClient(`${service}/ai/generate_image`, { method: "POST" }),
    ).rejects.toThrow(/clear offline permission safely/);
    expect(transport).not.toHaveBeenCalled();
    expect(gate().status).toBe("unverified");
  });

  it("a check that cannot read storage leaves even a verified build unverified, and says why", async () => {
    serve(() => verdict(true));
    await check();
    storageWith({
      getItem: () => {
        throw new Error("read refused");
      },
    });
    const transport = serve(() => verdict(true));
    await check();
    expect(transport).not.toHaveBeenCalled();
    expect(gate().status).toBe("unverified");
    expect(gate().error).toMatch(/read offline permission safely/);
  });
});

describe("a saved value that is no verdict", () => {
  /** A verified build whose saved permission then reads `damage(it)`. */
  async function damagedReceipt(damage: (receipt: string) => string): Promise<string> {
    serve(() => verdict(true));
    await check();
    const [{ key }] = savedVerdicts();
    localStorage.setItem(key, damage(localStorage.getItem(key)!));
    return key;
  }

  it.each<[string, (receipt: string) => string]>([
    ["cut off halfway", (receipt) => receipt.slice(0, receipt.length / 2)],
    ["empty", () => ""],
    ["null", () => "null"],
    ["a bare true", () => "true"],
    ["a yes that names no build", () => '{"supported":true}'],
    ["a yes that is a word", (receipt) => receipt.replace("true", '"true"')],
  ])(
    "%s: it is removed, the service is asked as on a first start, and offline stays locked",
    async (_case, damage) => {
      const key = await damagedReceipt(damage);
      const offline = goOffline();
      const app = await restart();
      await app.useCompatibility.getState().check();
      expect(offline).toHaveBeenCalledTimes(1);
      expect(app.useCompatibility.getState()).toMatchObject({
        status: "unverified",
        error: "Failed to fetch",
      });
      expect(app.compatibilityAllowsWork()).toBe(false);
      expect(localStorage.getItem(key)).toBeNull();

      serve(() => verdict(true));
      await app.useCompatibility.getState().check();
      expect(app.useCompatibility.getState().status).toBe("allowed");
      goOffline();
      const next = await restart();
      await next.useCompatibility.getState().check();
      expect(next.useCompatibility.getState().status).toBe("allowed");
    },
  );

  it("a damaged refusal is never a permission: the service's no locks the build again", async () => {
    serve(() => verdict(false));
    await check();
    const [{ key }] = savedVerdicts();
    localStorage.setItem(key, "{");
    goOffline();
    const app = await restart();
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("unverified");
    expect(app.compatibilityAllowsWork()).toBe(false);

    serve(() => verdict(false));
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("required");
    localStorage.setItem(key, "{");
    goOffline();
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("required");
  });

  it("does not lock a running app: a paid request is sent and the permission is saved again", async () => {
    await damagedReceipt(() => "{");
    const transport = serve(() => new Response("{}"));
    await fetchCompatibleClient(`${service}/ai/generate_image`, { method: "POST" });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(gate().status).toBe("allowed");
    expect(savedVerdicts().map((saved) => saved.value.supported)).toEqual([true]);
  });

  it("storage that will not forget it stops the check, as for an old permission", async () => {
    await damagedReceipt(() => "{");
    storageWith({ removeItem: () => undefined });
    const transport = serve(() => verdict(true));
    const app = await restart();
    await app.useCompatibility.getState().check();
    expect(transport).not.toHaveBeenCalled();
    expect(app.useCompatibility.getState().status).toBe("unverified");
    expect(app.useCompatibility.getState().error).toMatch(/clear offline permission safely/);
  });
});

describe("what the gate shows", () => {
  it("a check in progress holds work, clears the last failure, and is not mistaken for a refusal", async () => {
    goOffline();
    await check();
    expect(gate().error).not.toBeNull();
    const { pending } = hold();
    const checking = check();
    expect(gate()).toMatchObject({ status: "checking", error: null });
    expect(compatibilityAllowsWork()).toBe(false);
    expect(() => assertCompatibleClient()).toThrow(/checking build compatibility/);
    expect(gate().status, "waiting for the answer is not a refusal").toBe("checking");
    pending[0].reply(verdict(true));
    await checking;
    expect(gate().status).toBe("allowed");
  });

  it("a check that stalls gives up after 15 seconds, says so, and cancels its request", async () => {
    vi.useFakeTimers();
    const { pending } = hold();
    const checking = check();
    await vi.advanceTimersByTimeAsync(15_000);
    await checking;
    expect(gate().status).toBe("unverified");
    expect(gate().error).toMatch(/timed out/);
    expect(pending[0].init?.signal?.aborted).toBe(true);
  });

  it("a finished check leaves no timer that could cancel or fail it later", async () => {
    vi.useFakeTimers();
    serve(() => verdict(true));
    await check();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a failure that is not an Error still gives the person a sentence", async () => {
    serve(() => Promise.reject("offline"));
    await check();
    expect(gate().status).toBe("unverified");
    expect(gate().error).toMatch(/Couldn't verify this build/);
  });

  it("switching service asks the person to verify the build with the new one", async () => {
    serve(() => verdict(true));
    await check();
    setApiBase(`https://gate-${++serviceNumber}.example`);
    expect(gate().status).toBe("unverified");
    expect(gate().error).toMatch(/selected service/);
    expect(compatibilityAllowsWork()).toBe(false);
  });
});

describe("answers that arrive late", () => {
  it("a check that fails after a service switch cannot unlock the new service with the old one's permission", async () => {
    serve(() => verdict(true));
    await check();
    const { pending } = hold();
    const checking = check();
    setApiBase(`https://gate-${++serviceNumber}.example`);
    pending[0].fail(new TypeError("Failed to fetch"));
    await checking;
    expect(gate().status).toBe("unverified");
    expect(gate().error).toMatch(/selected service/);
  });

  it("an approval from before a refusal cannot unlock the build while the next check is out", async () => {
    const { pending } = hold();
    const first = check();
    markUpdateRequired();
    const second = check();
    pending[0].reply(verdict(true));
    await first;
    expect(gate().status, "the newer check still decides").toBe("checking");
    expect(compatibilityAllowsWork()).toBe(false);
    pending[1].reply(verdict(false));
    await second;
    expect(gate().status).toBe("required");
  });

  it("the failure of an older check does not decide while a newer one is out", async () => {
    serve(() => verdict(true));
    await check();
    const { pending } = hold();
    const older = check();
    const newer = check();
    pending[0].fail(new TypeError("Failed to fetch"));
    await older;
    expect(gate()).toMatchObject({ status: "checking", error: null });
    pending[1].reply(verdict(false));
    await newer;
    expect(gate().status).toBe("required");
  });

  it("an answer from before switching away and back does not decide the build", async () => {
    const home = service;
    const { pending } = hold();
    const before = check();
    setApiBase(`https://gate-${++serviceNumber}.example`);
    setApiBase(home);
    const checks = [check(), check()];
    pending[0].reply(verdict(true));
    await before;
    expect(gate().status, "only the checks asked after the switch decide").toBe("checking");
    expect(compatibilityAllowsWork()).toBe(false);
    pending[1].reply(verdict(false));
    pending[2].reply(verdict(false));
    await Promise.all(checks);
    expect(gate().status).toBe("required");
  });

  it("a refusal from the previous service after a switch does not condemn the new one, and is remembered for the old one", async () => {
    serve(() => verdict(true));
    await check();
    const old = service;
    const { pending } = hold();
    const request = fetchCompatibleClient(`${old}/ai/generate_image`, { method: "POST" });
    setApiBase(`https://gate-${++serviceNumber}.example`);
    pending[0].reply(new Response("update required", { status: 426 }));
    await expect(request).rejects.toThrow(/previous service refused/);
    expect(gate().status).toBe("unverified");
    expect(gate().error).toMatch(/selected service/);
    setApiBase(old);
    goOffline();
    await check();
    expect(gate().status).toBe("required");
  });

  it("no offline permission is saved while a request that could still refuse the build is out", async () => {
    serve(() => verdict(true));
    await check();
    const paid: Array<(response: Response) => void> = [];
    serve((url) =>
      url === `${service}/client/compatibility`
        ? verdict(true)
        : new Promise<Response>((reply) => paid.push(reply)),
    );
    const request = fetchCompatibleClient(`${service}/ai/generate_video`, { method: "POST" });
    await check();
    expect(gate().status).toBe("allowed");
    expect(savedVerdicts(), "nothing saved while the request is out").toEqual([]);
    paid[0](new Response("update required", { status: 426 }));
    expect((await request).status).toBe(426);
    expect(gate().status).toBe("required");
    expect(savedVerdicts().map((saved) => saved.value.supported)).toEqual([false]);
  });

  it("a check that could not start does not end a request it never began", async () => {
    serve(() => verdict(true));
    await check();
    const paid: Array<(response: Response) => void> = [];
    serve(() => new Promise<Response>((reply) => paid.push(reply)));
    const request = fetchCompatibleClient(`${service}/ai/generate_video`, { method: "POST" });
    const disk = storageWith({
      getItem: () => {
        throw new Error("read refused");
      },
    });
    await check();
    expect(gate().status).toBe("unverified");
    expect(savedVerdicts(disk), "nothing saved while the request is out").toEqual([]);
    paid[0](new Response("{}"));
    await request;
  });

  it("a refusal that storage could not save at first is saved when the last request ends", async () => {
    serve(() => verdict(true));
    await check();
    const paid: Array<(response: Response) => void> = [];
    serve(() => new Promise<Response>((reply) => paid.push(reply)));
    const request = fetchCompatibleClient(`${service}/ai/generate_video`, { method: "POST" });
    let full = true;
    const disk = storageWith({
      setItem: (k: string, v: string) => {
        if (full) throw new Error("disk full");
        disk.setItem(k, v);
      },
    });
    markUpdateRequired();
    full = false;
    paid[0](new Response("{}"));
    await request;
    goOffline();
    const app = await restart();
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("required");
  });
});

// Right after a sign-in the build is asked about while the session is still being checked, so a person does not wait for
// one answer and then for the other. The question only LEAVES early: until the check itself runs (the session has settled
// by then), its answer moves nothing, and it is thrown away when anything it was asked under has changed since.
describe("the question sent beside a sign-in", () => {
  /** Let everything already answered run to its end. */
  const settled = () => new Promise((done) => setTimeout(done, 20));

  it.each([
    ["someone signs out or in", () => identityChanged()],
    ["the app is pointed at another server", () => void useNewService()],
    ["an update becomes required", () => markUpdateRequired()],
    ["fifteen seconds pass", () => vi.advanceTimersByTimeAsync(15_000)],
  ] as Array<[string, () => void | Promise<unknown>]>)(
    "is worth nothing once %s: the check asks again, and the new answer decides",
    async (_case, happens) => {
      vi.useFakeTimers();
      serve(() => verdict(true));
      askBesideSignIn();
      await vi.advanceTimersByTimeAsync(1);
      await happens();
      const transport = serve(() => verdict(false));
      await check();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(gate().status).toBe("required");
      expect(compatibilityAllowsWork()).toBe(false);
    },
  );

  it("of an earlier sign-in never stands in for the one of the newest", async () => {
    const { pending } = hold();
    askBesideSignIn();
    identityChanged(); // another account signs in a moment later
    askBesideSignIn();
    const checking = check();
    pending[0].reply(verdict(true));
    await settled();
    expect(gate().status, "the first account's answer decides nothing").toBe("checking");
    pending[1].reply(verdict(false));
    await checking;
    expect(gate().status).toBe("required");
  });

  it("of a sign-in that is over by the time it answers is not used: the check asks again", async () => {
    const { pending } = hold();
    askBesideSignIn();
    const checking = check();
    identityChanged(); // another account signs in while the check waits for the answer
    pending[0].reply(verdict(true));
    await settled();
    expect(pending).toHaveLength(2);
    pending[1].reply(verdict(false));
    await checking;
    expect(gate().status).toBe("required");
  });

  it("answers one check only: the next one asks again", async () => {
    serve(() => verdict(true));
    askBesideSignIn();
    await check();
    expect(gate().status).toBe("allowed");
    const transport = serve(() => verdict(false));
    await check();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(gate().status).toBe("required");
  });

  it("moves nothing by itself, whatever its answer; the check then believes it and asks nothing more", async () => {
    for (const supported of [true, false]) {
      useNewService();
      const shown: string[] = [];
      const unwatch = useCompatibility.subscribe((state) => shown.push(state.status));
      const transport = serve(() => verdict(supported));
      askBesideSignIn();
      await settled();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(shown, "the answer alone moved the gate").toEqual([]);
      expect(compatibilityAllowsWork()).toBe(false);
      expect(savedVerdicts(), "the answer alone was saved").toEqual([]);
      await check();
      unwatch();
      expect(shown).toEqual(["checking", supported ? "allowed" : "required"]);
      expect(transport).toHaveBeenCalledTimes(1);
      localStorage.clear();
    }
  });

  it("answered with a no, blocks the build like any refusal, also after a restart without a connection", async () => {
    serve(() => verdict(false));
    askBesideSignIn();
    await settled();
    goOffline();
    await check();
    expect(gate()).toMatchObject({ status: "required", error: null });
    const app = await restart();
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("required");
  });

  it("answered about another build's catalog, leaves this one unverified, as a check does", async () => {
    serve(
      () =>
        new Response(
          JSON.stringify({ catalog_id: "another", supported: true, required_update: false }),
        ),
    );
    askBesideSignIn();
    await check();
    expect(gate().status).toBe("unverified");
    expect(gate().error).toMatch(/invalid compatibility result/);
  });

  it.each([
    ["the session is refused", () => new Response("signed out", { status: 401 })],
    ["the server is busy", () => new Response("busy", { status: 503 })],
    ["there is no connection", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["something else answers", () => new Response("<html>a hotel's sign-in page</html>")],
  ] as Array<[string, () => Response | Promise<Response>]>)(
    "that fails (%s) says nothing and costs nothing: the check asks again and decides",
    async (_case, reply) => {
      const first = serve(reply);
      askBesideSignIn();
      await settled();
      expect(first).toHaveBeenCalledTimes(1);
      expect(gate()).toMatchObject({ status: "checking", error: null });
      const transport = serve(() => verdict(true));
      await check();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(gate()).toMatchObject({ status: "allowed", error: null });
    },
  );

  it("still out when the check runs, is waited for and not asked twice", async () => {
    const { transport, pending } = hold();
    askBesideSignIn();
    const checking = check();
    await settled();
    expect(gate().status).toBe("checking");
    pending[0].reply(verdict(true));
    await checking;
    expect(gate().status).toBe("allowed");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is never answered", 15_000, true],
    ["fails after ten seconds", 10_000, false],
  ])(
    "still out when the check runs and then %s, is asked again with the whole fifteen seconds",
    async (_case, after, silent) => {
      vi.useFakeTimers();
      const { pending } = hold();
      askBesideSignIn();
      const checking = check();
      await vi.advanceTimersByTimeAsync(after);
      if (!silent) pending[0].fail(new TypeError("Failed to fetch"));
      await vi.advanceTimersByTimeAsync(14_999);
      expect(pending).toHaveLength(2);
      expect(gate().status).toBe("checking");
      await vi.advanceTimersByTimeAsync(1);
      await checking;
      expect(gate().status).toBe("unverified");
      expect(gate().error).toMatch(/timed out/);
      expect(pending.map((request) => request.init?.signal?.aborted)).toEqual([silent, true]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("a paid request", () => {
  it("on a build that must update is refused before it leaves, as an expected error that says to update", async () => {
    serve(() => verdict(true));
    await check();
    markUpdateRequired();
    const transport = serve(() => new Response("{}"));
    const refusal = await fetchCompatibleClient(`${service}/ai/generate_image`, {
      method: "POST",
    }).catch((error: unknown) => error);
    expect(transport).not.toHaveBeenCalled();
    expect(refusal).toBeInstanceOf(ClientUpdateRequiredError);
    expect(refusal).toMatchObject({
      code: "client_update_required",
      expected: true,
      message: expect.stringMatching(/requires an update/),
    });
    expect((refusal as ClientUpdateRequiredError).userMessage).toMatch(/Update ArtDaddy/);
  });

  it("that the selected service refuses for another reason is handed back to its caller and leaves the build allowed, also after a restart", async () => {
    serve(() => verdict(true));
    await check();
    serve(() => new Response("bad request", { status: 400 }));
    const answer = await fetchCompatibleClient(`${service}/ai/generate_image`, { method: "POST" });
    expect(answer.status).toBe(400);
    expect(gate().status).toBe("allowed");
    goOffline();
    const app = await restart();
    await app.useCompatibility.getState().check();
    expect(app.useCompatibility.getState().status).toBe("allowed");
  });

  it("on the web build is never held by the gate, whatever it last heard", () => {
    platform.name = "web";
    for (const status of ["checking", "unverified", "required"] as const) {
      useCompatibility.setState({ status });
      expect(compatibilityAllowsWork()).toBe(true);
      expect(() => assertCompatibleClient()).not.toThrow();
    }
  });

  it("on the web build is sent even where storage cannot be read (a private window)", async () => {
    platform.name = "web";
    storageWith({
      getItem: () => {
        throw new Error("storage disabled");
      },
    });
    const transport = serve(() => new Response("{}"));
    const answer = await fetchCompatibleClient(`${service}/ai/generate_image`, { method: "POST" });
    expect(answer.status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
