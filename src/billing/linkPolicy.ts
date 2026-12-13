// Which pages billing may open in the person's browser: the payment provider's hosted pages (Dodo's checkout, its
// customer portal and payment links, on dodopayments.com and its subdomains) and four pages of our own site. Nothing
// else, however it is asked.
//
// The same rule as the desktop's own check (src-tauri/src/billing_links.rs), which stays the last word on the desktop:
// this copy lets a browser build refuse exactly what the desktop refuses, and lets the page refuse before it asks. One
// table of cases (./billingLinks.cases.json) is run against both, so the two cannot drift apart.
//
// It is deliberately a parser and not a prefix test: `https://checkout.dodopayments.com` is also a prefix of
// `https://checkout.dodopayments.com.evil.com`, and a browser reads `https://evil.com\@checkout.dodopayments.com/` as a
// visit to `evil.com`. So the host is cut out first and judged on its own, and anything a browser might read two ways
// (a backslash, a credential, a port, a space, a control or non-ASCII character) is refused.

const PROVIDER_DOMAIN = "dodopayments.com";
const OWN_HOST = "artdaddy.app";
const OWN_PAGES = ["pricing", "terms", "refunds", "privacy"];
/** Longer than any real hosted link, short enough that a flood is refused outright. */
export const MAX_BILLING_LINK_LENGTH = 2048;

/** A DNS label as Dodo's hosts use them: lower case letters, digits and inner dashes. */
function isLabel(label: string): boolean {
  return /^[a-z0-9-]+$/.test(label) && !label.startsWith("-") && !label.endsWith("-");
}

function isProviderHost(host: string): boolean {
  if (host === PROVIDER_DOMAIN) return true;
  if (!host.endsWith(`.${PROVIDER_DOMAIN}`)) return false;
  return host
    .slice(0, -PROVIDER_DOMAIN.length - 1)
    .split(".")
    .every(isLabel);
}

/** May billing open this URL? */
export function isBillingLink(url: string): boolean {
  if (typeof url !== "string" || url.length > MAX_BILLING_LINK_LENGTH) return false;
  // Printable ASCII only (no space, no control or non-ASCII character), and no backslash anywhere.
  if (!/^[\x21-\x7e]*$/.test(url) || url.includes("\\")) return false;
  if (!url.startsWith("https://")) return false;
  const rest = url.slice("https://".length);
  const cut = rest.search(/[/?#]/);
  const host = cut === -1 ? rest : rest.slice(0, cut);
  const tail = cut === -1 ? "" : rest.slice(cut);
  if (host === "" || /[@:[\]%]/.test(host)) return false;
  if (host === OWN_HOST) return tail.startsWith("/") && OWN_PAGES.includes(tail.slice(1));
  return isProviderHost(host) && tail.startsWith("/");
}
