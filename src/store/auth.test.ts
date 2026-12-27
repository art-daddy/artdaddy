import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/auth", () => ({ verifyAccess: vi.fn(), fetchProfile: vi.fn() }));
vi.mock("../api/usage", () => ({ refreshUsage: vi.fn(), clearUsage: vi.fn() }));

import { fetchProfile, verifyAccess, type Profile } from "../api/auth";
import { apiBase, setApiBase } from "../api/config";
import { SessionExpiredError, SessionRenewalUnavailableError } from "../api/http";
import { identityChanged, identityEpoch } from "../api/identity";
import {
  __testing as sessionGate,
  holdUntilVerified,
  sessionConfirmed,
  sessionHeld,
  whenSessionVerified,
} from "../api/sessionGate";
import { clearUsage, refreshUsage } from "../api/usage";
import { holdSignInCheck, useAuth, verifiedAccount, whenAccountKnown } from "./auth";

const mockVerify = vi.mocked(verifyAccess);
const mockProfile = vi.mocked(fetchProfile);
const mockRefresh = vi.mocked(refreshUsage);
const mockClear = vi.mocked(clearUsage);

const person = (user_id: string): Profile => ({
  user_id,
  email: `${user_id}@example.com`,
  display_name: user_id,
  image_url: "",
  metered: true,
});

beforeEach(() => {
  useAuth.setState({
    status: "checking",
    account: null,
    profile: null,
    profileFor: null,
    profileAsked: null,
    early: false,
  });
  mockVerify.mockReset();
  mockProfile.mockReset();
  mockRefresh.mockReset();
  mockClear.mockReset();
  setApiBase(null);
  sessionGate.reset();
});

describe("useAuth", () => {
  it("verify -> unlocked when the token is accepted", async () => {
    mockVerify.mockResolvedValue(true);
    await useAuth.getState().verify();
    expect(useAuth.getState().status).toBe("unlocked");
  });

  it("verify -> locked when the token is rejected", async () => {
    mockVerify.mockResolvedValue(false);
    await useAuth.getState().verify();
    expect(useAuth.getState().status).toBe("locked");
  });

  it("verify -> offline when the server is unreachable (editing still works)", async () => {
    mockVerify.mockRejectedValue(new Error("network"));
    await useAuth.getState().verify();
    expect(useAuth.getState().status).toBe("offline");
  });

  it("markLocked locks and drops the balance", () => {
    useAuth.getState().markLocked();
    expect(useAuth.getState().status).toBe("locked");
  });

  it("markOffline preserves the stored identity while disabling online features", () => {
    useAuth.setState({ status: "unlocked", hasStoredSession: true });
    useAuth.getState().markOffline();
    expect(useAuth.getState()).toMatchObject({ status: "offline", hasStoredSession: true });
    expect(mockClear).not.toHaveBeenCalled();
  });
});

// The balance belongs to the identity. Before this, the meter only refreshed on
// mount and after a turn, so signing in mid-session showed nothing until reload.
describe("the credit balance follows the identity", () => {
  it("a revoked token DROPS the balance instead of leaving the old one on screen", () => {
    useAuth.getState().markLocked();
    expect(mockClear).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("a restored token on boot fetches the balance", async () => {
    mockVerify.mockResolvedValue(true);
    await useAuth.getState().verify();
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockClear).not.toHaveBeenCalled();
  });

  it("a rejected token on boot drops the balance", async () => {
    mockVerify.mockResolvedValue(false);
    await useAuth.getState().verify();
    expect(mockClear).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("going OFFLINE keeps the last known balance — the identity did not change", async () => {
    mockVerify.mockRejectedValue(new Error("network"));
    await useAuth.getState().verify();
    expect(mockClear).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});

// Who /me says is signed in belongs to the server it asked and the sign-in it was asked under (src/api/identity.ts):
// an answer that left before a sign-out, a sign-in or a change of server is about someone else by the time it lands,
// and is not kept. A purchase is kept for the account /me named under its own billing grant (src/billing/store.ts).
describe("who /me says is signed in belongs to the server and the sign-in it was asked under", () => {
  /** A check whose /me answer is out, held until the test lets it land. */
  async function checking(user_id: string) {
    let land!: () => void;
    mockVerify.mockResolvedValue(true);
    mockProfile.mockReturnValue(
      new Promise<Profile | null>((resolve) => (land = () => resolve(person(user_id)))),
    );
    const done = useAuth.getState().verify();
    await vi.waitFor(() => expect(mockProfile).toHaveBeenCalled());
    return {
      land: async () => {
        land();
        await done;
      },
    };
  }

  it("an answer that left before a sign-out or a sign-in is not kept", async () => {
    const a = await checking("user_a");
    identityChanged();
    await a.land();
    expect(useAuth.getState().profile).toBeNull();
    expect(verifiedAccount(apiBase(), identityEpoch())).toBeNull();
  });

  it("nor one from the server the app was pointed away from", async () => {
    const a = await checking("user_a");
    setApiBase("https://other.example.test");
    await a.land();
    expect(useAuth.getState().profile).toBeNull();
    expect(verifiedAccount(apiBase(), identityEpoch())).toBeNull();
  });

  it("an answer that lands with nothing changed is kept, and names the account for that server and sign-in only", async () => {
    const a = await checking("user_a");
    await a.land();
    expect(useAuth.getState().profile?.user_id).toBe("user_a");
    expect(verifiedAccount(apiBase(), identityEpoch())).toBe("user_a");
    expect(verifiedAccount("https://other.example.test", identityEpoch())).toBeNull();
    identityChanged();
    expect(useAuth.getState().profile?.user_id).toBe("user_a"); // still on screen until the next /me
    expect(verifiedAccount(apiBase(), identityEpoch())).toBeNull();
  });

  it("a session found gone names nobody", async () => {
    const a = await checking("user_a");
    await a.land();
    useAuth.getState().markLocked();
    expect(verifiedAccount(apiBase(), identityEpoch())).toBeNull();
  });
});

// Someone else can sign in over an open editor (a sign-in link). Who is signed in is what the server's check says; /me only
// puts a name to them, and it can fail (art-daddy/backlog#224).
describe("a check that confirms another account than the one on the screen", () => {
  /** The server confirms the session held now as `account`'s, and /me answers `me`. */
  async function confirmed(account: string, me: Profile | null) {
    mockVerify.mockImplementationOnce(async () => {
      sessionConfirmed({ server: apiBase(), epoch: identityEpoch(), account });
      return true;
    });
    mockProfile.mockResolvedValueOnce(me);
    await useAuth.getState().verify();
  }

  beforeEach(async () => {
    holdUntilVerified();
    await confirmed("user_a", person("user_a"));
    expect(useAuth.getState()).toMatchObject({ account: "user_a", profile: person("user_a") });
    mockClear.mockClear();
    mockRefresh.mockClear();
  });

  it.each([
    ["does not answer", null],
    ["still answers for the one before", person("user_a")],
  ])("takes the name and the balance of the one before away when /me %s", async (_, me) => {
    identityChanged();
    await confirmed("user_b", me);
    expect(useAuth.getState()).toMatchObject({ status: "unlocked", account: "user_b" });
    expect(useAuth.getState().profile).toBeNull();
    expect(mockClear).toHaveBeenCalledOnce();
    expect(mockRefresh).toHaveBeenCalledOnce(); // the balance of the one signed in now is read
  });

  it("keeps the name and the balance when the same account is confirmed again and /me does not answer", async () => {
    await confirmed("user_a", null);
    expect(useAuth.getState().profile).toEqual(person("user_a"));
    expect(mockClear).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the server refuses the session",
      async () => {
        mockVerify.mockResolvedValueOnce(false);
        await useAuth.getState().verify();
      },
    ],
    ["the session is found gone", async () => useAuth.getState().markLocked()],
  ])("names nobody once %s", async (_, gone) => {
    await gone();
    expect(useAuth.getState()).toMatchObject({ status: "locked", account: null, profile: null });
  });
});

// An editor opened before its saved sign-in was confirmed (art-daddy/backlog#224, src/api/earlyStart.ts): the check's
// answer is what lets the requests held for it go (src/api/sessionGate.ts), or fails them unsent.
describe("the check's answer, in an editor opened before it", () => {
  /** What became of a held request by the time everything due has run: let go, failed with an error, or still held. */
  const outcome = (held: Promise<void>) =>
    Promise.race([
      held.then(
        () => "sent",
        (error: unknown) => error,
      ),
      new Promise((resolve) => setTimeout(() => resolve("still held"), 0)),
    ]);

  it("lets the held requests go when the server confirms the session", async () => {
    holdUntilVerified();
    const held = whenSessionVerified();
    mockVerify.mockResolvedValue(true);
    mockProfile.mockResolvedValue(null);
    await useAuth.getState().verify();
    expect(await outcome(held)).toBe("sent");
    expect(sessionHeld()).toBe(false);
  });

  it("fails them unsent when the server refuses it", async () => {
    holdUntilVerified();
    const held = whenSessionVerified();
    mockVerify.mockResolvedValue(false);
    await useAuth.getState().verify();
    expect(await outcome(held)).toBeInstanceOf(SessionExpiredError);
    expect(sessionHeld()).toBe(true);
  });

  it("fails them unsent when the server cannot be reached for it", async () => {
    holdUntilVerified();
    const held = whenSessionVerified();
    mockVerify.mockRejectedValue(new Error("network"));
    await useAuth.getState().verify();
    expect(await outcome(held)).toBeInstanceOf(SessionRenewalUnavailableError);
    expect(sessionHeld()).toBe(true);
  });

  it.each([
    ["found gone", () => useAuth.getState().markLocked(), SessionExpiredError],
    [
      "not renewed for want of the server",
      () => useAuth.getState().markOffline(),
      SessionRenewalUnavailableError,
    ],
  ])("fails them when the saved session is %s", async (_how, settle, error) => {
    holdUntilVerified();
    const held = whenSessionVerified();
    settle();
    expect(await outcome(held)).toBeInstanceOf(error);
  });
});

// A verdict is about the session the check was asked under. One that lands after a sign-out, a sign-in or a change of
// server says nothing about who is here now.
describe("an answer that was out while the identity changed", () => {
  function heldCheck() {
    let answer!: (ok: boolean) => void;
    let fail!: (error: Error) => void;
    mockVerify.mockReturnValueOnce(
      new Promise<boolean>((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
    );
    const done = useAuth.getState().verify();
    return {
      answer: async (ok: boolean) => {
        answer(ok);
        await done;
      },
      fail: async () => {
        fail(new Error("network"));
        await done;
      },
    };
  }

  it("does not sign in the person who signed out while it was out", async () => {
    holdUntilVerified();
    const check = heldCheck();
    identityChanged(); // the sign-out, before it marks the app locked
    await check.answer(true);
    expect(useAuth.getState().status).toBe("checking");
    expect(sessionHeld()).toBe(true);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockProfile).not.toHaveBeenCalled();
    useAuth.getState().markLocked();
    expect(useAuth.getState().status).toBe("locked");
  });

  it("does not call the app offline for a sign-in that came meanwhile", async () => {
    const check = heldCheck();
    identityChanged();
    await check.fail();
    expect(useAuth.getState().status).toBe("checking");
  });

  it("asks the new server again when the app was pointed at another one during the first check", async () => {
    const check = heldCheck();
    mockVerify.mockResolvedValueOnce(false);
    setApiBase("https://other.example.test");
    await check.answer(true);
    await vi.waitFor(() => expect(useAuth.getState().status).toBe("locked"));
    expect(mockVerify).toHaveBeenCalledTimes(2);
  });
});

// What depends on whose account this is (an export's branding, src/timeline/render.ts) waits, in an editor opened
// before the check, until the check has answered and /me has named the account.
describe("whenAccountKnown", () => {
  const named: Profile = {
    user_id: "user_a",
    email: "user_a@example.com",
    display_name: "user_a",
    image_url: "",
    metered: true,
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  afterEach(() => vi.useRealTimers());

  it("waits for the check and then for /me to name the account", async () => {
    useAuth.setState({ early: true });
    let answerMe!: (p: Profile | null) => void;
    mockVerify.mockResolvedValue(true);
    mockProfile.mockReturnValue(new Promise((resolve) => (answerMe = resolve)));
    let known = false;
    void whenAccountKnown(10_000).then(() => (known = true));
    await tick();
    expect(known).toBe(false);
    const check = useAuth.getState().verify();
    await vi.waitFor(() => expect(mockProfile).toHaveBeenCalled());
    await tick();
    expect(useAuth.getState().status).toBe("unlocked");
    expect(known).toBe(false);
    answerMe(named);
    await check;
    await vi.waitFor(() => expect(known).toBe(true));
  });

  it.each([
    ["has named the account", named],
    ["could not be read", null],
  ])(
    "waits as well when it is asked for after the check's yes, until /me %s",
    async (_, answer) => {
      useAuth.setState({ early: true });
      let answerMe!: (p: Profile | null) => void;
      mockVerify.mockResolvedValue(true);
      mockProfile.mockReturnValue(new Promise((resolve) => (answerMe = resolve)));
      const check = useAuth.getState().verify();
      await vi.waitFor(() => expect(mockProfile).toHaveBeenCalled());
      expect(useAuth.getState().status).toBe("unlocked");
      let known = false;
      void whenAccountKnown(10_000).then(() => (known = true));
      await tick();
      expect(known).toBe(false);
      answerMe(answer);
      await check;
      await tick();
      expect(known).toBe(true);
      expect(useAuth.getState().profile).toEqual(answer);
    },
  );

  it("goes on without it when nothing has answered in time", async () => {
    vi.useFakeTimers();
    useAuth.setState({ early: true });
    let known = false;
    void whenAccountKnown(10_000).then(() => (known = true));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(known).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(known).toBe(true);
  });

  // A check is bounded (a renewal and a check of it are each given 90 s); one that never settles must not hold an export
  // for ever.
  it("gives up on a check that never settles, long after any check would have answered", async () => {
    vi.useFakeTimers();
    useAuth.setState({ early: true });
    const answered = holdSignInCheck();
    let known = false;
    void whenAccountKnown(10_000).then(() => (known = true));
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(known).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(known).toBe(true);
    answered();
  });

  it("goes on at once when what waits is cancelled", async () => {
    useAuth.setState({ early: true });
    const cancel = new AbortController();
    let known = false;
    void whenAccountKnown(10_000, cancel.signal).then(() => (known = true));
    await tick();
    expect(known).toBe(false);
    cancel.abort();
    await tick();
    expect(known).toBe(true);
  });

  it("goes on at once when the check has answered that nobody is signed in", async () => {
    useAuth.setState({ early: true });
    let known = false;
    void whenAccountKnown(10_000).then(() => (known = true));
    useAuth.getState().markLocked();
    await tick();
    expect(known).toBe(true);
  });
});
