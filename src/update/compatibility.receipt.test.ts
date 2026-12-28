// The editor opens at once on a saved sign-in (art-daddy/backlog#224) only on the receipt a check of this very build on
// this server left: the server said it was supported. Each start is a fresh module over the storage the last one left.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogIdentity } from "../contract";
import { setApiBase } from "../api/config";

vi.mock("../platform", () => ({ platform: { name: "tauri" } }));
vi.mock("../api/auth", () => ({
  authedFetch: (url: string, init: RequestInit) => fetch(url, init),
}));

const answer = (supported: boolean): Response =>
  new Response(
    JSON.stringify({ catalog_id: catalogIdentity(), supported, required_update: !supported }),
  );

/** A new start of the app pointed at `at`: the module afresh, the storage as the last start left it. */
async function start(at: string) {
  setApiBase(at); // saved where the next start reads it, before that start loads
  vi.resetModules();
  return import("./compatibility");
}

/** A start whose build check the server answered `supported`, leaving its receipt behind. */
async function startChecked(at: string, supported: boolean) {
  const app = await start(at);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer(supported)),
  );
  await app.useCompatibility.getState().check();
  expect(app.useCompatibility.getState().status).toBe(supported ? "allowed" : "required");
}

let serverNumber = 0;
let server = "";
beforeEach(() => {
  localStorage.clear();
  server = `https://receipt-${++serverNumber}.example`;
});
afterEach(() => {
  setApiBase(null);
  vi.unstubAllGlobals();
});

describe("allowFromReceipt", () => {
  it("lets the next start work at once on the receipt this build got from this server", async () => {
    await startChecked(server, true);
    const app = await start(server);
    expect(app.allowFromReceipt()).toBe(true);
    expect(app.useCompatibility.getState().status).toBe("allowed");
    expect(app.compatibilityAllowsWork()).toBe(true);
  });

  it("does not, with no receipt, with a refused one, or with another server's", async () => {
    const none = await start(server);
    expect(none.allowFromReceipt()).toBe(false);
    expect(none.compatibilityAllowsWork()).toBe(false);

    await startChecked(server, false);
    const refused = await start(server);
    expect(refused.allowFromReceipt()).toBe(false);
    expect(refused.compatibilityAllowsWork()).toBe(false);

    await startChecked(server, true);
    const elsewhere = await start(`${server}.other`);
    expect(elsewhere.allowFromReceipt()).toBe(false);
    expect(elsewhere.compatibilityAllowsWork()).toBe(false);
  });

  it("does not on a damaged receipt, which it removes: the check asks as on a first start", async () => {
    await startChecked(server, true);
    const key = `artdaddy.compatibility:${server}:${catalogIdentity()}:${__ARTDADDY_RELEASE__}`;
    expect(localStorage.getItem(key)).not.toBeNull();
    localStorage.setItem(key, "{");
    const app = await start(server);
    expect(app.allowFromReceipt()).toBe(false);
    expect(app.compatibilityAllowsWork()).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();

    const transport = vi.fn(async () => answer(true));
    vi.stubGlobal("fetch", transport);
    await app.useCompatibility.getState().check();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(app.useCompatibility.getState().status).toBe("allowed");
    expect((await start(server)).allowFromReceipt()).toBe(true);
  });

  it("keeps the editor open while the first check runs, until its answer moves it", async () => {
    await startChecked(server, true);
    const app = await start(server);
    app.allowFromReceipt();
    let reply!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (reply = resolve))),
    );
    const check = app.useCompatibility.getState().check();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(app.useCompatibility.getState().status).toBe("allowed");
    reply(answer(false));
    await check;
    expect(app.useCompatibility.getState().status).toBe("required");
    expect(app.compatibilityAllowsWork()).toBe(false);
  });

  // A start without a connection has its check fail before the server was asked: that is no answer.
  it.each([
    ["yes", true, "allowed"],
    ["no", false, "required"],
  ])(
    "keeps the editor open through a check that got no answer and while the next one runs, until the server says %s",
    async (_, supported, status) => {
      await startChecked(server, true);
      const app = await start(server);
      app.allowFromReceipt();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new TypeError("Failed to fetch");
        }),
      );
      await app.useCompatibility.getState().check();
      expect(app.useCompatibility.getState().status).toBe("allowed");

      let reply!: (response: Response) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise<Response>((resolve) => (reply = resolve))),
      );
      const again = app.useCompatibility.getState().check();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      expect(app.useCompatibility.getState().status).toBe("allowed");
      reply(answer(supported));
      await again;
      expect(app.useCompatibility.getState().status).toBe(status);
      expect(app.compatibilityAllowsWork()).toBe(supported);
    },
  );

  it("leaves a start that waited for its check as it was: each later check comes before the work", async () => {
    const app = await start(server);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(true)),
    );
    await app.useCompatibility.getState().check();
    let reply!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (reply = resolve))),
    );
    const again = app.useCompatibility.getState().check();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(app.useCompatibility.getState().status).toBe("checking");
    reply(answer(true));
    await again;
    expect(app.useCompatibility.getState().status).toBe("allowed");
  });
});
