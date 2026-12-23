// Clerk is the only door: the client installs a live token provider (Clerk's
// getToken) and sends its JWT as `Authorization: Bearer <token>` on every backend
// call. The app re-verifies against the server whenever Clerk's sign-in state
// changes, so a signed-out user (or a revoked session) re-prompts.
import { apiBase, onApiBaseChange } from "./config";
import { DEVICE_HEADER, deviceHash, devicePermit } from "./device";
import { settledWithin } from "../lib/settledWithin";
import { noteFailedRequest, noteFailedResponse } from "../observability/paidCallFailures";
import { platform } from "../platform";
import { sessionHeld, whenSessionVerified } from "./sessionGate";

type TokenProvider = () => Promise<string | null>;
let clerkTokenProvider: TokenProvider | null = null;
let authRevision = 0;

/** Install Clerk's live token source. Cleanup cannot remove a newer provider. */
export function setClerkTokenProvider(provider: TokenProvider | null): () => void {
  authRevision++;
  clerkTokenProvider = provider;
  return () => {
    if (clerkTokenProvider === provider) {
      authRevision++;
      clerkTokenProvider = null;
    }
  };
}

/** The current Clerk JWT, or null when there is no session. */
export async function getAccessToken(): Promise<string | null> {
  const token = await clerkTokenProvider?.();
  return token?.trim() || null;
}

/** True when a token can be had: a beacon sends nothing rather than a guaranteed 401. */
export async function hasSession(): Promise<boolean> {
  return (await getAccessToken()) !== null;
}

type SessionRenewer = (refused: string | null) => Promise<boolean>;
let sessionRenewer: SessionRenewer | null = null;

/** Install how a refused session is renewed (true = a different token is now held). Cleanup
 *  cannot remove a newer renewer. */
export function setSessionRenewer(renewer: SessionRenewer | null): () => void {
  sessionRenewer = renewer;
  return () => {
    if (sessionRenewer === renewer) sessionRenewer = null;
  };
}

type Send = (url: string, init: RequestInit) => Promise<Response>;

/** The one way a request carries the session's token. The server checks it before doing any work,
 *  so a 401 means nothing ran: renew and send the same request once more (UJ-010).
 *
 *  It is also the one place a failed PAID call is noted for a problem report (the final answer only: a 429 the
 *  retry layer waited out never reaches here as a failure). Noting only observes. */
export async function authedFetch(
  url: string,
  init: RequestInit = {},
  send: Send = (u, i) => fetch(u, i),
): Promise<Response> {
  return sendNoting(url, init, send, true);
}

/** `held`: the request waits for the saved session to be confirmed when the editor opened before that (./sessionGate.ts).
 *  Only the confirmation itself (verifyAccess) goes without waiting. */
async function sendNoting(
  url: string,
  init: RequestInit,
  send: Send,
  held: boolean,
): Promise<Response> {
  let res: Response;
  try {
    res = await sendRenewing(url, init, send, held);
  } catch (error) {
    noteFailedRequest(url, error);
    throw error;
  }
  await noteFailedResponse(url, res);
  return res;
}

async function sendRenewing(
  url: string,
  init: RequestInit,
  send: Send,
  held: boolean,
): Promise<Response> {
  const attempt = async () => {
    // Before the token is even asked for: one that is read only after the confirmation is the one the server confirmed.
    if (held && sessionHeld()) await whenSessionVerified(init.signal);
    const token = await getAccessToken();
    // The computer's hash goes only where the server asked for it (src/api/device.ts: off until then, and the desktop
    // is not even asked), only with a session, and only to that server. The permission is checked again after the
    // read, so a sign-out or a change of server while it was read keeps it home.
    const permit = token ? devicePermit(url) : null;
    const device = permit ? await deviceHash(permit) : null;
    const headers = {
      ...(init.headers as Record<string, string> | undefined),
      // The server tags its error reports with this, so a failure there can be read per release of the app. Only the
      // desktop app sends it. The web build is served for development and the browser test lane, and any custom
      // header makes a browser ask the server's permission first (a preflight): with no server running, WebKit
      // reports that failure as an uncaught error and the boot test fails. A plain signed-out request has none.
      ...(platform.name === "tauri" ? { "X-Client-Version": __ARTDADDY_RELEASE__ } : {}),
      ...(token ? { Authorization: ["Bearer", token].join(" ") } : {}),
      ...(device && permit !== null && devicePermit(url) === permit
        ? { [DEVICE_HEADER]: device }
        : {}),
    };
    return { token, res: await send(url, { ...init, headers }) };
  };
  const first = await attempt();
  if (first.res.status !== 401 || !sessionRenewer) return first.res;
  if (!(await sessionRenewer(first.token).catch(() => false))) return first.res;
  await first.res.body?.cancel().catch(() => undefined);
  return (await attempt()).res;
}

/** Check the current Clerk session against the server.
 *  - 200 (or an ungated server) -> true (unlocked)
 *  - 401 -> false (no/invalid session -> prompt sign-in)
 *  - network error / other (e.g. Clerk verification temporarily unavailable
 *    server-side) -> throws (can't currently tell -> offline, not locked). */
export async function verifyAccess(): Promise<boolean> {
  // The one request that does not wait for the confirmation: it is the confirmation.
  const res = await sendNoting(`${apiBase()}/auth/verify`, {}, (u, i) => fetch(u, i), false);
  if (res.status === 401) return false;
  if (res.status === 404) return true; // server has no gate endpoint -> open
  if (!res.ok) throw new Error(`verify ${res.status}`);
  return true;
}

export interface Profile {
  user_id: string;
  email: string;
  display_name: string;
  image_url: string;
  metered: boolean;
}

/** Who the signed-in user is. Null means "couldn't tell right now" — a 503 or an
 *  outage must not be rendered as a signed-out user; only /auth/verify decides that. */
export async function fetchProfile(): Promise<Profile | null> {
  try {
    const res = await authedFetch(`${apiBase()}/me`);
    if (!res.ok) return null;
    const j = (await res.json()) as Partial<Profile>;
    return {
      user_id: String(j.user_id ?? ""),
      email: String(j.email ?? ""),
      display_name: String(j.display_name ?? ""),
      image_url: String(j.image_url ?? ""),
      metered: Boolean(j.metered),
    };
  } catch {
    return null;
  }
}

export interface ExportPolicy {
  user_id: string;
  watermark: boolean;
  end_card: true;
  /** The mark's size against the full mark; absent, full size. Only on a paid plan is it below 1. */
  watermark_scale?: number;
  /** Whether the person's own switch may leave the watermark out. */
  watermark_optional?: boolean;
  /** Whether the person's own switch may leave the end card out. */
  end_card_optional?: boolean;
}

export async function fetchExportPolicy(userId: string): Promise<ExportPolicy | null> {
  if (!userId || !clerkTokenProvider) return null;
  const base = apiBase();
  const revision = authRevision;
  const controller = new AbortController();
  let sentToken: string | null = null;
  const request = (async (): Promise<ExportPolicy | null> => {
    const res = await authedFetch(
      `${base}/exports/policy`,
      { cache: "no-store", signal: controller.signal },
      (url, init) => {
        sentToken = new Headers(init.headers).get("Authorization")?.slice(7) ?? null;
        return fetch(url, init);
      },
    );
    if (!res.ok) return null;
    const value: unknown = await res.json();
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const policy = value as Record<string, unknown>;
    if (
      policy.user_id !== userId ||
      typeof policy.watermark !== "boolean" ||
      policy.end_card !== true
    )
      return null;
    const currentToken = await getAccessToken();
    if (!sentToken || sentToken !== currentToken || revision !== authRevision || base !== apiBase())
      return null;
    // A paid plan's fields are each kept only when they can be read; one that cannot is left out, and what is left out is the full branding
    // (brandingChoice.ts decides what a size or a switch means).
    return {
      user_id: userId,
      watermark: policy.watermark,
      end_card: true,
      ...(typeof policy.watermark_scale === "number" && Number.isFinite(policy.watermark_scale)
        ? { watermark_scale: policy.watermark_scale }
        : {}),
      ...(typeof policy.watermark_optional === "boolean"
        ? { watermark_optional: policy.watermark_optional }
        : {}),
      ...(typeof policy.end_card_optional === "boolean"
        ? { end_card_optional: policy.end_card_optional }
        : {}),
    };
  })();
  try {
    return await settledWithin(request, 3000, controller.signal);
  } finally {
    controller.abort();
  }
}

// Mid-session revocation: any 401 from a live backend call re-locks the app. The
// gate subscribes; request wrappers just call notifyAuthFailure() on a 401.
type Listener = () => void;
const listeners = new Set<Listener>();

export function onAuthFailure(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function notifyAuthFailure(): void {
  authRevision++;
  for (const fn of [...listeners]) fn();
}

// Pointing the app at a different server means the CURRENT Clerk session's token
// (minted for the old server) means nothing there — re-lock the UI so the app
// re-verifies against the new server rather than silently appearing signed in.
onApiBaseChange(() => {
  notifyAuthFailure();
});
