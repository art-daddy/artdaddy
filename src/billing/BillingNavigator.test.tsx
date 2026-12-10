// The link back from the payment page brings the billing screen forward, once, wherever the app is, and only under
// the billing grant it was asked under.
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("./store", () => ({ useBilling: { getState: () => ({ refresh: mocks.refresh }) } }));

import { endBilling, grantBilling } from "../test/billingKit";
import BillingNavigator from "./BillingNavigator";
import { __resetBillingRequests, handleBillingLink, requestBillingScreen } from "./returnLink";

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}
const where = () => screen.getByTestId("where").textContent;

function mount(path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <BillingNavigator />
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  grantBilling();
});
afterEach(() => {
  __resetBillingRequests();
  mocks.refresh.mockReset();
  endBilling();
});

describe("BillingNavigator", () => {
  it("brings the billing screen forward when something asks for it", () => {
    mount("/p/some-project");
    act(() => requestBillingScreen("open"));
    expect(where()).toBe("/billing");
  });

  it("does the same for the link back from the payment page", () => {
    mount("/");
    act(() => void handleBillingLink("artdaddy://billing/return"));
    expect(where()).toBe("/billing");
  });

  it("acts on a request made before it existed (the app was started by the link)", () => {
    requestBillingScreen("return");
    mount("/");
    expect(where()).toBe("/billing");
  });

  it("when the screen is already open it asks it to look again, because it will not remount", () => {
    mount("/billing");
    act(() => requestBillingScreen("return"));
    expect(where()).toBe("/billing");
    expect(mocks.refresh).toHaveBeenCalledWith({ quiet: true, force: true });
  });

  it("when the screen is already open, a plain request changes nothing", () => {
    mount("/billing");
    act(() => requestBillingScreen("open"));
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("does not look again by itself when it navigates (the screen reads the account as it opens)", () => {
    mount("/");
    act(() => requestBillingScreen("return"));
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("acts on a request once: showing up again later does not replay it", () => {
    const first = mount("/");
    act(() => requestBillingScreen("return"));
    expect(where()).toBe("/billing");
    first.unmount();
    mount("/");
    expect(where()).toBe("/");
  });

  it("does nothing when nobody asked", () => {
    mount("/p/x");
    expect(where()).toBe("/p/x");
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("does nothing for a request made before billing ended, even once it opens again", () => {
    requestBillingScreen("return");
    endBilling();
    grantBilling();
    mount("/");
    expect(where()).toBe("/");
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});
