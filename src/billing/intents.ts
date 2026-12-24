// The request id of a purchase, kept until the server says how the purchase ended.
//
// Every request that creates something at Dodo carries a UUID the person's intent owns. When an answer is lost (a
// dropped connection, a timeout, the app closing), the same UUID goes out again and the server hands back what it made
// (or makes it now, under that same id), instead of making a second purchase. So an id is replaced only when the
// SERVER has said how its purchase ended: paid, refused outright, or a payment that failed without taking money (see
// ./store.ts). Time alone never replaces it: an answer that has not come back for an hour is still an answer that may
// have created something.
//
// An id outlives the session only when storage took it. When storage refuses a write the session goes on with the ids it
// has in memory, and `intentsStored` says that a restart would lose them, so nobody is promised a safe retry after one.
//
// Ids belong to the server and the account they were made for: another account on this computer, or another server,
// never sends (or clears) them. Writing one is billing work, so it is done only under the billing grant (./session.ts),
// checked right before the write.
import { assertBilling, type BillingGrant } from "./session";

const STORED_INTENTS = "artdaddy.billing.intents.v2";

export interface IntentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface Stored {
  id: string;
}

const memoryItems = new Map<string, string>();
/** What storage did not take the last time it was written. The copy it may still have is from before that. */
const refused = new Set<string>();

/** The webview's storage, with the session's memory behind it: when storage refuses a write (full,
 *  or blocked) a retry in the same session still finds its id, rather than getting a new one or the
 *  one from before. */
const resilientStorage: IntentStorage = {
  getItem: (key) => {
    if (!refused.has(key)) {
      try {
        const stored = globalThis.localStorage?.getItem(key);
        if (stored !== null && stored !== undefined) return stored;
      } catch {
        /* fall through to memory */
      }
    }
    return memoryItems.get(key) ?? null;
  },
  setItem: (key, value) => {
    memoryItems.set(key, value);
    try {
      globalThis.localStorage.setItem(key, value);
      refused.delete(key);
    } catch {
      refused.add(key); // the memory copy above is what a retry in this session needs
    }
  },
};

/** Whether the ids held now would still be there after a restart. */
export const intentsStored = (): boolean => refused.size === 0;

/** A version-4 UUID, from the platform when it has one. */
export function newRequestId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
  return [
    hex.slice(0, 4).join(""),
    hex.slice(4, 6).join(""),
    hex.slice(6, 8).join(""),
    hex.slice(8, 10).join(""),
    hex.slice(10).join(""),
  ].join("-");
}

/** Where one intent of one account on one server is kept. */
const slot = (server: string, account: string, key: string): string =>
  JSON.stringify([server, account, key]);

function read(storage: IntentStorage): Record<string, Stored> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORED_INTENTS) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const kept: Record<string, Stored> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const v = value as Partial<Stored> | null;
      if (v && typeof v.id === "string" && v.id !== "") kept[key] = { id: v.id };
    }
    return kept;
  } catch {
    return {};
  }
}

function write(storage: IntentStorage, entries: Record<string, Stored>): void {
  try {
    storage.setItem(STORED_INTENTS, JSON.stringify(entries));
  } catch {
    /* a full or refused store only costs the retry its memory */
  }
}

/** The id for this purchase: the one already issued until the server has said how it ended, else a new one. */
export function intentId(
  grant: BillingGrant,
  account: string,
  key: string,
  storage: IntentStorage = resilientStorage,
): string {
  const entries = read(storage);
  const name = slot(grant.server, account, key);
  const held = entries[name];
  if (held) return held.id;
  const id = newRequestId();
  assertBilling(grant);
  write(storage, { ...entries, [name]: { id } });
  return id;
}

/** The id held for this purchase, or null when there is none. It only looks: no id is made for it. */
export function heldIntent(
  grant: BillingGrant,
  account: string,
  key: string,
  storage: IntentStorage = resilientStorage,
): string | null {
  return read(storage)[slot(grant.server, account, key)]?.id ?? null;
}

/** Forget an intent whose purchase the server has said is over (paid, refused outright, or failed without taking
 *  money): the next purchase of the same thing is a new one. Only that id: one issued since is left alone. */
export function clearIntent(
  grant: BillingGrant,
  account: string,
  key: string,
  id: string,
  storage: IntentStorage = resilientStorage,
): void {
  const entries = read(storage);
  const name = slot(grant.server, account, key);
  if (entries[name]?.id !== id) return;
  delete entries[name];
  assertBilling(grant);
  write(storage, entries);
}

export const planIntent = (plan: string): string => `plan:${plan}`;
export const topupIntent = (usd: number): string => `topup:${usd}`;
export const changeIntent = (plan: string): string => `change:${plan}`;

export function __resetIntents(): void {
  memoryItems.clear();
  refused.clear();
  try {
    globalThis.localStorage?.removeItem(STORED_INTENTS);
  } catch {
    /* no storage to clear */
  }
}
