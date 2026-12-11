// Open a billing page (a payment page, the billing portal, one of our rule pages) in the person's own browser.
//
// Billing work, so it happens only under the billing grant it was asked under (./session.ts), checked last, right
// before the browser is asked (after the desktop command was loaded): a sign-out, a change of server or billing
// closing in between opens nothing. And only for a page the billing link rule allows (./linkPolicy.ts), on every
// platform: on the desktop the command's own Rust side (billing_links.rs) checks the same rule again and refuses
// anything else however it is asked (the shell plugin's own open command is deliberately not granted to the page); in
// a browser build this is the only check. It says whether the page opened, so the screen can tell the person when it
// did not.
import { platform } from "../platform";
import { isBillingLink } from "./linkPolicy";
import { billingAllowed, billingGrant, type BillingGrant } from "./session";

export async function openBillingLink(
  url: string,
  grant: BillingGrant | null = billingGrant(),
): Promise<boolean> {
  if (!isBillingLink(url)) return false;
  if (platform.name !== "tauri") {
    if (!billingAllowed(grant)) return false;
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    if (!billingAllowed(grant)) return false;
    await invoke("open_billing_link", { url });
    return true;
  } catch {
    return false;
  }
}

/** The rule pages the screen links to. Our own site, exact paths: the link rule allows only these. */
export const RULE_PAGES = {
  pricing: "https://artdaddy.app/pricing",
  terms: "https://artdaddy.app/terms",
  refunds: "https://artdaddy.app/refunds",
} as const;
