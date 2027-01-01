// Which backend the app talks to. VITE_API_BASE_URL is frozen into the bundle at
// build time, so it can only ever be the DEFAULT: a shipped desktop app has no .env
// and its server may move between alpha builds. The stored override wins and is read
// at call time — never captured at import — so a change takes effect on the next
// request without a rebuild.
import { shellSaysProduction, shellSaysTesterBuild } from "../platform/buildProfile";

const STORAGE_KEY = "artdaddy.api_base";

/** Trailing slashes off, so `${base}/path` can never produce a double slash. */
function normalize(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

// Not a secret — the build inlines it, so it is readable from any installed app. Committing it
// means a production build with no .env still reaches a real server, and every route there requires
// a session, so an unsigned caller gets 401 rather than anything we pay for.
// Our own name, not the hosting provider's: an installed app keeps this address until it updates, so
// the server can move behind it without a new app, as the update feed can (docs/ARCHITECTURE.md).
// Earlier apps call the same server by the provider's own name. There is no fallback to that name:
// once the server moves it reaches the old one, or nothing, so one person's requests would be split
// between two servers, and a name of ours that stopped answering would go unnoticed.
const PRODUCTION_API = "https://api.artdaddy.app";

/** The production server's earlier name, the hosting provider's own. Never called from here: a generation an earlier
 *  app recorded names it (src/tools/genJobs.ts), and its orders are the production server's wherever that server runs. */
const EARLIER_PRODUCTION_APIS: readonly string[] = [
  "https://akaru-server.ambitioustree-4d826744.centralindia.azurecontainerapps.io",
];

/** The local server: the qa skill's QA server, .env.example and the dispatch tool's .env files. */
const LOCAL_API = "http://127.0.0.1:8000";

// VITE_API_BASE_URL wins when it is set (the release workflows set it, and check the bundle for it). Without it, only
// the shipped app talks to the production server: a page built in production mode, in a shell that says it is the
// shipped app's production build (src-tauri/src/build_profile.rs tells the page before it runs). Every other page
// talks to the local one: a page from the dev server (`npm run dev`, `tauri dev`), a `--mode e2e` bundle, any page in a
// test build's shell (`tauri build --debug`, the lanes' builds, a release build under another identifier) and a page
// with no shell at all. So no build reaches production because nobody set a variable (art-daddy/backlog#442). The unit
// tests name a server of their own (vitest.config.ts).
const SHIPPED_APP = import.meta.env.MODE === "production" && shellSaysProduction();
const NAMED_BY_THE_BUILD: string =
  import.meta.env.VITE_API_BASE_URL ?? (SHIPPED_APP ? PRODUCTION_API : LOCAL_API);

/** The testers' app talks to the one server it was built for: nothing typed or stored moves it. */
export function serverIsFixed(): boolean {
  return shellSaysTesterBuild();
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/\.$/, "");
  } catch {
    return undefined;
  }
}

/** Whether an address is the production server's, by host: the case, the port and the path around the name change
 *  nothing about who answers. */
function isProduction(url: string): boolean {
  const host = hostOf(url);
  return [PRODUCTION_API, ...EARLIER_PRODUCTION_APIS].some((known) => hostOf(known) === host);
}

/** An address no computer has (`.invalid` is reserved for that). A testers' app built for the production server by
 *  mistake reaches nothing with it. Not the local address: the macOS release refuses a page that carries that one. */
const NO_SERVER = "https://no-server.invalid";

const BUILD_DEFAULT = normalize(
  serverIsFixed() && isProduction(NAMED_BY_THE_BUILD) ? NO_SERVER : NAMED_BY_THE_BUILD,
);

function readStored(): string | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v && v.trim() ? normalize(v) : null;
  } catch {
    return null; // non-DOM (tests) / storage disabled
  }
}

let override: string | null = serverIsFixed() ? null : readStored();
const listeners = new Set<(base: string) => void>();

/** The backend origin for the NEXT request. Call it per request — do not cache it. */
export function apiBase(): string {
  return override ?? BUILD_DEFAULT;
}

/** What the build shipped, for "reset to default" and for showing the user. */
export function defaultApiBase(): string {
  return BUILD_DEFAULT;
}

/** Whether two server addresses are one server: the production server is one under each of its names, so what was
 *  recorded against its earlier name is its own. Any other pair is compared as written. */
export function sameServer(a: string, b: string): boolean {
  const server = (url: string) => {
    const base = normalize(url);
    return EARLIER_PRODUCTION_APIS.includes(base) ? PRODUCTION_API : base;
  };
  return server(a) === server(b);
}

export function isApiBaseOverridden(): boolean {
  return override !== null;
}

/** Reject anything that isn't an absolute http(s) origin. A bare host or a typo'd
 *  scheme would otherwise resolve against the page and fail as a confusing 404. */
export function validateApiBase(url: string): string | null {
  const raw = url.trim();
  if (!raw) return "Enter a server address.";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "That isn't a valid address — include http:// or https://";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "The address must start with http:// or https://";
  }
  return null;
}

/** Point the app at a different backend (null restores the build default).
 *  Notifies subscribers so state minted by the OLD server can be discarded. */
export function setApiBase(url: string | null): void {
  if (url !== null) {
    if (serverIsFixed()) throw new Error("This test build keeps to the server it was built for.");
    const problem = validateApiBase(url);
    if (problem) throw new Error(problem);
  }
  const next = url === null ? null : normalize(url);
  if (next === override) return;
  override = next;
  try {
    if (next) localStorage.setItem(STORAGE_KEY, next);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore storage errors (private mode / non-DOM) */
  }
  for (const fn of listeners) fn(apiBase());
}

/** Subscribe to server changes. The auth module uses this to drop a token minted by
 *  a different server — it is meaningless there, and must never be sent onward. */
export function onApiBaseChange(fn: (base: string) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
