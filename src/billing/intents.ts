// The request id of a purchase, kept across a retry.
//
// Every request that creates something at Dodo carries a UUID the person's intent owns. When an
// answer is lost (a dropped connection, a timeout, the app closing), the same UUID goes out again
// and the server hands back what it made, instead of making a second checkout. A NEW intent gets a
// new UUID. So an id lives only as long as a retry could need it: it is dropped when the request
// succeeded (a later purchase of the same thing is a different intent, and re-sending the old id
// would return the old, already-paid checkout) and when it is older than a few minutes.
export const INTENT_TTL_MS = 10 * 60 * 1000;
const STORED_INTENTS = "artdaddy.billing.intents.v1";

export interface IntentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface Stored {
  id: string;
  at: number;
}

const memoryItems = new Map<string, string>();

/** The webview's storage, with the session's memory behind it: when storage refuses a write (full,
 *  or blocked) a retry in the same session still finds its id, rather than getting a new one. */
const resilientStorage: IntentStorage = {
  getItem: (key) => {
    try {
      const stored = globalThis.localStorage?.getItem(key);
      if (stored !== null && stored !== undefined) return stored;
    } catch {
      /* fall through to memory */
    }
    return memoryItems.get(key) ?? null;
  },
  setItem: (key, value) => {
    memoryItems.set(key, value);
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      /* the memory copy above is what a retry in this session needs */
    }
  },
};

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

function read(storage: IntentStorage): Record<string, Stored> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORED_INTENTS) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const kept: Record<string, Stored> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const v = value as Partial<Stored> | null;
      if (v && typeof v.id === "string" && typeof v.at === "number")
        kept[key] = { id: v.id, at: v.at };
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

const young = (entry: Stored, now: number): boolean =>
  now - entry.at >= 0 && now - entry.at < INTENT_TTL_MS;

/** The id for this intent: the one already issued if it is still young, else a new one. */
export function intentId(
  key: string,
  now: number = Date.now(),
  storage: IntentStorage = resilientStorage,
): string {
  const entries = read(storage);
  const current = entries[key];
  if (current && young(current, now)) return current.id;
  const next: Record<string, Stored> = {};
  for (const [k, v] of Object.entries(entries)) if (young(v, now)) next[k] = v;
  next[key] = { id: newRequestId(), at: now };
  write(storage, next);
  return next[key].id;
}

/** Forget an intent: its request finished, so the next purchase of the same thing is a new one. */
export function clearIntent(key: string, storage: IntentStorage = resilientStorage): void {
  const entries = read(storage);
  if (key in entries) {
    delete entries[key];
    write(storage, entries);
  }
}

export const planIntent = (plan: string): string => `plan:${plan}`;
export const topupIntent = (usd: number): string => `topup:${usd}`;
export const changeIntent = (plan: string): string => `change:${plan}`;

export function __resetIntents(): void {
  memoryItems.clear();
  try {
    globalThis.localStorage?.removeItem(STORED_INTENTS);
  } catch {
    /* no storage to clear */
  }
}
