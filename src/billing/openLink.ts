// Open a payment page in the person's own browser.
//
// Only a page the billing link rule allows (./linkPolicy.ts), on every platform. On the desktop this goes through a
// command of ours whose Rust side (billing_links.rs) checks the same rule again and refuses anything else however it is
// asked: the shell plugin's own open command is deliberately not granted to the page. In a browser build the rule here
// is the only check. It says whether the page opened, so the screen can tell the person when it did not.
import { platform } from "../platform";
import { isBillingLink } from "./linkPolicy";

export async function openBillingLink(url: string): Promise<boolean> {
  if (!isBillingLink(url)) return false;
  if (platform.name !== "tauri") {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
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
