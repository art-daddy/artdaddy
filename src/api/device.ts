// A hash of this computer's own machine ID, for the server's rule of one free grant per computer.
//
// It is OFF until the server asks for it: only a /usage reply that says `device_hash: "send"` turns it on, for that
// server and that signed-in account, and every later reply that does not say so turns it off again, as does any change
// of account or server (src/api/identity.ts): signing out, signing in, pointing the app at another server. While it is
// off the desktop is not even asked for the hash, and no request carries it.
//
// The raw ID is read and hashed in Rust (device.rs) and never reaches this page: all that arrives is 64 hexadecimal
// characters. Nothing is kept on disk, and nothing is kept past the account and server it was read for: the read is
// tied to the permission it was made under, a change drops it (a read still out is not kept either, and one that has
// not reached the desktop yet does not ask it), and Rust keeps nothing between calls. When the computer has no usable
// ID the answer is null and NOTHING is sent (there is deliberately no substitute identifier).
import { apiBase } from "./config";
import { identityEpoch, onIdentityChange } from "./identity";
import { platform } from "../platform";

export const DEVICE_HEADER = "X-ArtDaddy-Device";
const HASH = /^[0-9a-f]{64}$/;

/** The server, and the identity on it, whose newest /usage reply asked for the hash. A new object every time it is
 *  turned on, so a permission from before a change can never pass for the one after it. */
export interface DevicePermit {
  readonly server: string;
  readonly epoch: number;
}

let asked: DevicePermit | null = null;
interface HashRead {
  permit: DevicePermit;
  hash: Promise<string | null>;
}
let read: HashRead | null = null;
let listening = false;

function forget(): void {
  asked = null;
  read = null;
}

/** What the newest /usage reply of `server`, sent under identity `epoch`, said. An answer for a server or an identity
 *  the app no longer acts for is ignored. True when this is the reply that turned the switch on. */
export function noteDeviceHashAnswer(send: boolean, server: string, epoch: number): boolean {
  if (server !== apiBase() || epoch !== identityEpoch()) return false;
  const wasOn = asked !== null && asked.server === server && asked.epoch === epoch;
  if (!send) forget();
  else if (!wasOn) asked = { server, epoch };
  if (send && !listening) {
    // A change of account or server forgets the answer and the hash read for it, even if the same server or account
    // comes back later.
    listening = true;
    onIdentityChange(forget);
  }
  return send && !wasOn;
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

/** The permission a request to `url` would carry the hash under, now; null when it may not carry it. */
export function devicePermit(url: string): DevicePermit | null {
  const permit = asked;
  if (permit === null || permit.server !== apiBase() || permit.epoch !== identityEpoch())
    return null;
  return isOurApi(url, permit.server) ? permit : null;
}

/** May a request to `url` carry the hash now? Only once the server it goes to asked for it. */
export function deviceHashWanted(url: string): boolean {
  return devicePermit(url) !== null;
}

/** This computer's hash, read for `permit`, or null when the app cannot read one (a browser, an unreadable ID, a failed
 *  call). Read once per permission: a new account or server reads it again. Ask only under a permit from
 *  `devicePermit`, and check it still holds before the hash is used. */
export function deviceHash(permit: DevicePermit): Promise<string | null> {
  if (platform.name !== "tauri") return Promise.resolve(null);
  if (read !== null && read.permit === permit) return read.hash;
  const mine: HashRead = { permit, hash: Promise.resolve(null) };
  mine.hash = askTheDesktop(mine);
  read = mine;
  return mine.hash;
}

/** Is `permit` still the permission in force: the one the newest answer gave, for the server and the identity the app
 *  acts for now? */
function stillAsked(permit: DevicePermit): boolean {
  return asked === permit && permit.server === apiBase() && permit.epoch === identityEpoch();
}

async function askTheDesktop(mine: HashRead): Promise<string | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    // The last moment before the machine ID is read: a permission that ended while the call was getting ready (a
    // sign-out, a change of server, a reply that stopped asking) asks the desktop nothing at all.
    if (!stillAsked(mine.permit)) return null;
    const value = await invoke<unknown>("device_hash");
    // Rust says null when no usable ID exists: that is an answer, so it is kept while the permission lasts.
    return typeof value === "string" && HASH.test(value) ? value : null;
  } catch {
    // The call itself failed (the app is still starting): ask again next time.
    if (read === mine) read = null;
    return null;
  }
}

export function __resetDeviceHash(): void {
  forget();
}
