// The context size a chat runs at, chosen in the message box's "Effort · Window" panel: the model's standard window
// (272K for the GPT chat models) or longer sessions (1M). The owner, 11 Dec 2026: "Show it disabled now; turn it on
// later, remembered per chat". So longer sessions can be chosen only while they are available (off until the quota
// allows; who turns them on, and how the request carries the choice, is not decided yet), and a choice is remembered
// per chat, by its transcript id, in this app's own storage. Only the chats that chose longer sessions are written
// down, oldest choice first, so nothing is stored while longer sessions stay off.
import { create } from "zustand";

export type ContextSize = "standard" | "long";

/** The longer sessions' window, in tokens. */
export const LONG_WINDOW = 1_000_000;

/** Whether this build lets a chat choose longer sessions: not until the quota allows (the spec's open question 2). */
export const LONG_SESSIONS_AVAILABLE = false;

const KEY = "artdaddy.contextSize.v1";
/** The most chats a choice is remembered for; the oldest choice goes first. */
export const MAX_REMEMBERED = 200;

function load(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    const ids = raw.filter((id): id is string => typeof id === "string" && id.length > 0);
    return [...new Set(ids)].slice(-MAX_REMEMBERED);
  } catch {
    return [];
  }
}

function save(long: readonly string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(long));
  } catch {
    // Storage full or switched off: the choice lasts until the app closes.
  }
}

export interface ContextSizeState {
  /** The chats that chose longer sessions, oldest choice first. */
  long: readonly string[];
  longAvailable: boolean;
}

export const useContextSizes = create<ContextSizeState>(() => ({
  long: load(),
  longAvailable: LONG_SESSIONS_AVAILABLE,
}));

/** The size a chat runs at: the one remembered for it while that size can be chosen, else the standard. */
export function chosenSize(
  state: ContextSizeState,
  chatId: string | null | undefined,
): ContextSize {
  return chatId && state.longAvailable && state.long.includes(chatId) ? "long" : "standard";
}

/** Remember a chat's size. False, and nothing changes, for longer sessions while they cannot be chosen, and for a
 *  chat that has no id yet. */
export function chooseSize(chatId: string | null | undefined, size: ContextSize): boolean {
  const state = useContextSizes.getState();
  if (!chatId || (size === "long" && !state.longAvailable)) return false;
  const others = state.long.filter((id) => id !== chatId);
  if (size === "standard" && others.length === state.long.length) return true;
  const long = size === "long" ? [...others, chatId].slice(-MAX_REMEMBERED) : others;
  useContextSizes.setState({ long });
  save(long);
  return true;
}

/** The size the given chat runs at, for a component. */
export function useContextSize(chatId: string | null | undefined): ContextSize {
  return useContextSizes((s) => chosenSize(s, chatId));
}

/** Tests only: what turning longer sessions on (or off again) would do. */
export function __setLongSessionsAvailable(available: boolean): void {
  useContextSizes.setState({ longAvailable: available });
}

/** Tests only: start again from what storage holds, with this build's availability. */
export function __resetContextSizes(): void {
  useContextSizes.setState({ long: load(), longAvailable: LONG_SESSIONS_AVAILABLE });
}
