import { create } from "zustand";
import { authedFetch } from "../api/auth";
import { identityEpoch } from "../api/identity";
import { noteServerAnswered } from "../api/serverContact";
import { apiBase, onApiBaseChange } from "../api/config";
import { catalogIdentity } from "../contract";
import { ArtDaddyError } from "../lib/errors";
import { platform } from "../platform";

type CompatibilityStatus = "checking" | "allowed" | "required" | "unverified";
type SavedCompatibility = { id: string; build: string; supported: boolean };
interface CompatibilityState {
  status: CompatibilityStatus;
  error: string | null;
  check: () => Promise<void>;
}

let epoch = 0;
const requiredBuilds = new Set<string>();
const supportedBuilds = new Set<string>();
const pendingChecks = new Map<string, number>();
const key = (): string =>
  `artdaddy.compatibility:${apiBase()}:${catalogIdentity()}:${__ARTDADDY_RELEASE__}`;
function saved(cacheKey: string): SavedCompatibility | null {
  try {
    const value = JSON.parse(localStorage.getItem(cacheKey) ?? "null") as SavedCompatibility | null;
    return value?.id === catalogIdentity() &&
      value.build === __ARTDADDY_RELEASE__ &&
      typeof value.supported === "boolean"
      ? value
      : null;
  } catch {
    throw new CompatibilityStorageError(
      "Couldn't read offline permission safely. Restore app storage access and retry.",
    );
  }
}

function persist(cacheKey: string, supported: boolean): void {
  try {
    localStorage.setItem(
      cacheKey,
      JSON.stringify({ id: catalogIdentity(), build: __ARTDADDY_RELEASE__, supported }),
    );
  } catch {
    if (!supported) {
      try {
        localStorage.removeItem(cacheKey);
      } catch {}
    }
  }
}

class CompatibilityStorageError extends Error {}

function beginCheck(cacheKey: string, alreadyAllowed: boolean): void {
  const previous = saved(cacheKey);
  if (previous?.supported) {
    try {
      localStorage.removeItem(cacheKey);
      if (localStorage.getItem(cacheKey) !== null)
        throw new Error("the old receipt was not cleared");
    } catch {
      throw new CompatibilityStorageError(
        "Couldn't clear offline permission safely. Restore app storage access and retry.",
      );
    }
    supportedBuilds.add(cacheKey);
  } else if (previous?.supported === false) {
    requiredBuilds.add(cacheKey);
    supportedBuilds.delete(cacheKey);
  }
  if (alreadyAllowed && !requiredBuilds.has(cacheKey)) supportedBuilds.add(cacheKey);
  pendingChecks.set(cacheKey, (pendingChecks.get(cacheKey) ?? 0) + 1);
}

function remember(cacheKey: string, supported: boolean): void {
  if (supported) {
    requiredBuilds.delete(cacheKey);
    supportedBuilds.add(cacheKey);
    if (!pendingChecks.has(cacheKey)) persist(cacheKey, true);
  } else {
    requiredBuilds.add(cacheKey);
    supportedBuilds.delete(cacheKey);
    persist(cacheKey, false);
  }
}

function finishCheck(cacheKey: string): void {
  const remaining = (pendingChecks.get(cacheKey) ?? 1) - 1;
  if (remaining > 0) pendingChecks.set(cacheKey, remaining);
  else {
    pendingChecks.delete(cacheKey);
    if (requiredBuilds.has(cacheKey)) persist(cacheKey, false);
    else if (supportedBuilds.has(cacheKey)) persist(cacheKey, true);
  }
}

/** How long a question to the service may take, and how long an answer that came before its check is kept. */
const ANSWER_WITHIN_MS = 15_000;
type ServiceAnswer = { catalog_id?: unknown; supported?: unknown; required_update?: unknown };

async function askService(service: string, signal: AbortSignal): Promise<ServiceAnswer> {
  const response = await authedFetch(`${service}/client/compatibility`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({ catalog_id: catalogIdentity() }),
  });
  noteServerAnswered();
  if (!response.ok) throw new Error("Couldn't verify this build. Check your connection and retry.");
  return response.json();
}

/** One question to the service with its own whole time to answer, counted from when it leaves: waiting for an earlier
 *  question takes none of it. */
async function askInTime(service: string): Promise<ServiceAnswer> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      askService(service, controller.signal),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error("The compatibility check timed out. Check your connection and retry."));
        }, ANSWER_WITHIN_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

interface EarlyQuestion {
  readonly answer: Promise<ServiceAnswer | null>;
  readonly epoch: number;
  readonly identity: number;
}
let earlyQuestion: EarlyQuestion | null = null;

/** Ask about this build while a sign-in's session is still being checked, so the person does not wait for one answer and
 *  then for the other. It decides nothing: the answer is only kept for the next `check`, which runs once the session has
 *  settled, as always, and which asks for itself when this one failed or anything it was asked under has changed. */
export function askBesideSignIn(): void {
  const asked: EarlyQuestion = {
    answer: askInTime(apiBase()).catch(() => null),
    epoch,
    identity: identityEpoch(),
  };
  earlyQuestion = asked;
  setTimeout(() => {
    if (earlyQuestion === asked) earlyQuestion = null;
  }, ANSWER_WITHIN_MS);
}

/** The early question's answer, once, and only while the check that would ask now would ask the same thing: the same
 *  server and sign-in, with no other check or refusal of this build since. */
function takeEarlyAnswer(): Promise<ServiceAnswer | null> | null {
  const asked = earlyQuestion;
  earlyQuestion = null;
  return asked !== null && asked.epoch === epoch && asked.identity === identityEpoch()
    ? asked.answer
    : null;
}

export const useCompatibility = create<CompatibilityState>((set) => ({
  status: "checking",
  error: null,
  check: async () => {
    const early = takeEarlyAnswer(); // before this check makes itself the newest
    const token = ++epoch;
    const service = apiBase();
    const cacheKey = key();
    const alreadyAllowed = useCompatibility.getState().status === "allowed";
    let started = false;
    set({ status: "checking", error: null });
    try {
      beginCheck(cacheKey, alreadyAllowed);
      started = true;
      const result = (early === null ? null : await early) ?? (await askInTime(service));
      if (
        result.catalog_id !== catalogIdentity() ||
        typeof result.supported !== "boolean" ||
        result.required_update !== !result.supported
      ) {
        throw new Error("The service returned an invalid compatibility result.");
      }
      if (token !== epoch || service !== apiBase()) return;
      remember(cacheKey, result.supported);
      set({ status: result.supported ? "allowed" : "required", error: null });
    } catch (error) {
      if (token !== epoch || service !== apiBase()) return;
      set({
        status: requiredBuilds.has(cacheKey)
          ? "required"
          : error instanceof CompatibilityStorageError
            ? "unverified"
            : supportedBuilds.has(cacheKey)
              ? "allowed"
              : "unverified",
        error: error instanceof Error ? error.message : "Couldn't verify this build.",
      });
    } finally {
      if (started) finishCheck(cacheKey);
    }
  },
}));

onApiBaseChange(() => {
  epoch += 1;
  useCompatibility.setState({
    status: "unverified",
    error: "Verify this build with the selected service before continuing.",
  });
});

export function markUpdateRequired(): void {
  epoch += 1;
  remember(key(), false);
  useCompatibility.setState({ status: "required", error: null });
}

export function compatibilityAllowsWork(): boolean {
  return platform.name !== "tauri" || useCompatibility.getState().status === "allowed";
}

export class ClientUpdateRequiredError extends ArtDaddyError {
  readonly code = "client_update_required";
  readonly expected = true;
  constructor() {
    super(
      "This build requires an update. The request was not submitted; do not retry AI tools on this build.",
    );
    markUpdateRequired();
  }
  get userMessage(): string {
    return "Update ArtDaddy before continuing. This request was not submitted.";
  }
}

export function assertCompatibleClient(): void {
  if (compatibilityAllowsWork()) return;
  if (useCompatibility.getState().status === "required") throw new ClientUpdateRequiredError();
  throw new Error(
    "ArtDaddy is checking build compatibility. No tool was run; retry after the check completes.",
  );
}

export async function fetchCompatibleClient(url: string, init: RequestInit): Promise<Response> {
  assertCompatibleClient();
  if (platform.name !== "tauri") return fetch(url, init);
  const service = apiBase();
  const cacheKey = key();
  try {
    beginCheck(cacheKey, true);
  } catch (error) {
    useCompatibility.setState({ status: "unverified", error: String(error) });
    throw error;
  }
  try {
    const response = await fetch(url, init);
    if (response.status === 426) {
      remember(cacheKey, false);
      if (service === apiBase()) markUpdateRequired();
    }
    if (!response.ok && service !== apiBase())
      throw new Error(
        "The previous service refused this request after the selected service changed.",
      );
    return response;
  } finally {
    finishCheck(cacheKey);
  }
}
