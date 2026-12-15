// The branding lane's stand-in for the ArtDaddy server (scenarios/19-branding.mjs, art-daddy/backlog#12): a few accounts, each
// told apart by a test token of this lane's own, and what the server says to each about paid plans (GET /usage, `billing`) and
// about what an export carries (GET /exports/policy). The policy is made the way the server's GET /exports/policy makes it: a
// plan halves the mark and lets the person switch off the mark and the end card, and without a plan the answer is the full
// branding with nothing to switch. Here a plan is this stand-in's word, and the lane changes it (and billing) while the app runs.
//
// It answers only this lane's own tokens. Any other token, or none, gets 503 (never 401 or 403, which would make an app drop a
// saved sign-in), no sign-in route hands out a token, and nothing is ever forwarded anywhere. It records the method, the path,
// whose token it was (an account's name here, "none" or "other", never the token) and the status of each request, never a body.
import http from "node:http";

export const BRANDING_API_PORT = Number(process.env.ARTDADDY_QA_BRANDING_API_PORT || 8297);

/** The mark's size on a plan, against the full mark, as the server answers it. */
const PLAN_WATERMARK_SCALE = 0.5;

/** The lane's accounts. `billing` is what GET /usage says about paid plans: "live", or null for a reply that leaves the field
 *  out (a server with billing off). `plan` is whether the account holds a paid plan. All are metered, as every signed-in
 *  account of the real server is, and none is let off the mark by hand. */
export function accounts() {
  return {
    free: { userId: "qa_wm_free", name: "QA Free", billing: "live", plan: false },
    paid: { userId: "qa_wm_paid", name: "QA Paid", billing: "live", plan: true },
    off: { userId: "qa_wm_off", name: "QA Off", billing: null, plan: false },
    kept: { userId: "qa_wm_kept", name: "QA Kept", billing: "live", plan: true },
    ends: { userId: "qa_wm_ends", name: "QA Ends", billing: "live", plan: true },
  };
}

/** GET /exports/policy for an account, as the server builds it. */
export function policyFor(account) {
  const onPlan = account.plan === true;
  return {
    user_id: account.userId,
    watermark: true,
    end_card: true,
    watermark_scale: onPlan ? PLAN_WATERMARK_SCALE : 1.0,
    watermark_optional: onPlan,
    end_card_optional: onPlan,
  };
}

/** Start the stand-in on 127.0.0.1:`port`. The lane changes an account with `set(key, change)` and the export dialog's view
 *  with `view` ("quick" or "classic": what GET /client/export-flags says about `quick_route`). */
export async function startBrandingServer(port = BRANDING_API_PORT) {
  const table = accounts();
  const byToken = new Map();
  for (const [key, account] of Object.entries(table)) {
    account.token = `qa-wm-${key}-lane-token`;
    byToken.set(account.token, key);
  }
  const state = { view: "quick" };
  const seen = [];
  const started = Date.now();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stand-in");
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      // A request that carries a session asks first; the headers it names are the ones it may send.
      "Access-Control-Allow-Headers": String(req.headers["access-control-request-headers"] || "*"),
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? null;
    const key = bearer === null ? null : (byToken.get(bearer) ?? null);
    const who = bearer === null ? "none" : (key ?? "other");
    let body = "";
    req.on("data", (chunk) => {
      if (body.length < 65536) body += chunk;
    });
    req.on("end", () => {
      const send = (status, value, extra = {}) => {
        seen.push({ at: Date.now() - started, method: req.method, path: url.pathname, who, status });
        res.writeHead(status, { ...cors, "Content-Type": "application/json", ...extra });
        res.end(JSON.stringify(value));
      };
      const refuse = () => send(503, { error: "not served by the branding lane's stand-in" });
      const p = url.pathname;
      if (req.method === "POST" && p === "/client/compatibility") {
        let catalog = null;
        try {
          catalog = JSON.parse(body).catalog_id ?? null;
        } catch {
          /* answered as unsupported below */
        }
        const supported = typeof catalog === "string" && catalog.length > 0;
        send(200, { catalog_id: catalog, supported, required_update: !supported });
        return;
      }
      const account = key ? table[key] : null;
      if (!account || req.method !== "GET") return refuse();
      if (p === "/auth/verify") return send(200, { ok: true, metered: true });
      if (p === "/me")
        return send(200, { metered: true, user_id: account.userId, email: "", display_name: account.name, image_url: "" });
      if (p === "/usage")
        return send(200, {
          metered: true,
          used: 12,
          limit: 500,
          remaining: 488,
          over: false,
          ...(account.billing ? { billing: account.billing } : {}),
        });
      if (p === "/exports/policy") return send(200, policyFor(account), { "Cache-Control": "no-store" });
      if (p === "/client/export-flags") return send(200, { v: 1, flags: { quick_route: state.view === "quick" } });
      return refuse();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  // The export lane ends its process when its run is over; the stand-in never keeps it alive.
  server.unref();
  return {
    url: `http://127.0.0.1:${port}`,
    accounts: table,
    seen,
    get view() {
      return state.view;
    },
    set view(value) {
      if (value !== "quick" && value !== "classic") throw new Error(`no such view: ${value}`);
      state.view = value;
    },
    set(key, change) {
      if (!table[key]) throw new Error(`no such account: ${key}`);
      Object.assign(table[key], change);
    },
    /** The GET /exports/policy requests answered since `from` (an index into `seen`), with `key`'s token when one is named. */
    policyAsks(from = 0, key = undefined) {
      return seen.slice(from).filter((s) => s.path === "/exports/policy" && (key === undefined || s.who === key));
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
