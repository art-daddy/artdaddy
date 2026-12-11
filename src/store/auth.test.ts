import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/auth", () => ({ verifyAccess: vi.fn(), fetchProfile: vi.fn() }));
vi.mock("../api/usage", () => ({ refreshUsage: vi.fn(), clearUsage: vi.fn() }));

import { fetchProfile, verifyAccess, type Profile } from "../api/auth";
import { apiBase, setApiBase } from "../api/config";
import { identityChanged, identityEpoch } from "../api/identity";
import { clearUsage, refreshUsage } from "../api/usage";
import { useAuth, verifiedAccount } from "./auth";

const mockVerify = vi.mocked(verifyAccess);
const mockProfile = vi.mocked(fetchProfile);
const mockRefresh = vi.mocked(refreshUsage);
const mockClear = vi.mocked(clearUsage);

beforeEach(() => {
  useAuth.setState({ status: "checking", profile: null, profileFor: null });
  mockVerify.mockReset();
  mockProfile.mockReset();
  mockRefresh.mockReset();
  mockClear.mockReset();
  setApiBase(null);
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
  const person = (user_id: string): Profile => ({
    user_id,
    email: `${user_id}@example.com`,
    display_name: user_id,
    image_url: "",
    metered: true,
  });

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
