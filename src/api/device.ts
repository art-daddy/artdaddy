// A hash of this computer's own machine ID, for the server's rule of one free grant per computer.
//
// It is OFF until the server asks for it: only a /usage reply that says `device_hash: "send"` turns it on, for that
// server and that signed-in account, and every later reply that does not say so turns it off again, as do signing out
// and pointing the app at another server. While it is off the desktop is not even asked for the hash, and no request
// carries it.
//
// The raw ID is read and hashed in Rust (device.rs) and never reaches this page: all that arrives is 64 hexadecimal
// characters. Nothing is kept on disk. When the computer has no usable ID the answer is null and NOTHING is sent
// (there is deliberately no substitute identifier).
import { apiBase, onApiBaseChange } from "./config";
import { platform } from "../platform";

export const DEVICE_HEADER = "X-ArtDaddy-Device";
const HASH = /^[0-9a-f]{64}$/;

/** The server address whose newest /usage reply asked for the hash; null while none has. */
let askedBy: string | null = null;
let listening = false;

/** What the newest /usage reply of `server` said. An answer from a server the app no longer talks to is ignored. True
 *  when this is the reply that turned the switch on. */
export function noteDeviceHashAnswer(send: boolean, server: string = apiBase()): boolean {
  if (server !== apiBase()) return false;
  const wasOn = askedBy === server;
  askedBy = send ? server : null;
  if (send && !listening) {
    // Pointing the app at another server forgets the answer, even if it is pointed back later.
    listening = true;
    onApiBaseChange(() => forgetDeviceHashAnswer());
  }
  return send && !wasOn;
}

/** Forget the server's answer: the account went away, or the app now talks to another server. */
export function forgetDeviceHashAnswer(): void {
  askedBy = null;
}

/** The page's own address when it is a real web origin (the desktop webview, a browser): a relative
 *  address resolves against it, exactly as `fetch` would resolve it. None under a bare test runtime. */
function pageRoot(): string | undefined {
  const href = typeof location === "undefined" ? "" : location.href;
  return /^https?:/i.test(href) ? href : undefined;
}

/** True for a URL on the same ORIGIN as our API: the one place the hash may go. A prefix test would
 *  accept a lookalike host (`https://api.example.com.evil.net/`), or our host written as credentials
 *  in front of another. Both are
 *  resolved the way `fetch` resolves them, so the dev proxy (`/api`, a relative base) works and a
 *  relative URL is never mistaken for a real server's (it goes to the page's own origin). */
export function isOurApi(url: string, base: string): boolean {
  try {
    const root = pageRoot();
    const ours = new URL(base, root);
    return ours.origin !== "null" && new URL(url, root).origin === ours.origin;
  } catch {
    return false;
  }
}

/** May a request to `url` carry the hash now? Only once the server it goes to asked for it. */
export function deviceHashWanted(url: string): boolean {
  const base = apiBase();
  return askedBy === base && isOurApi(url, base);
}

let cached: Promise<string | null> | null = null;

/** This computer's hash, or null when the app cannot read one (a browser, an unreadable ID, a failed call). Ask only
 *  when `deviceHashWanted` says so. */
export function deviceHash(): Promise<string | null> {
  if (platform.name !== "tauri") return Promise.resolve(null);
  cached ??= (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const value = await invoke<unknown>("device_hash");
      // Rust says null when no usable ID exists: that is an answer, so it is kept for the run.
      return typeof value === "string" && HASH.test(value) ? value : null;
    } catch {
      cached = null; // the call itself failed (the app is still starting): ask again next time
      return null;
    }
  })();
  return cached;
}

export function __resetDeviceHash(): void {
  cached = null;
  askedBy = null;
}
