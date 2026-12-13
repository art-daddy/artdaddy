//! Which pages the app may open in the user's browser for billing: Dodo's hosted checkout and
//! customer portal, and a few pages of our own. Nothing else, whatever the webview asks for.
//!
//! The server only ever hands out links on Dodo's own hosts, so this list is the same rule seen from
//! the other side: a second lock on the same door. The page applies the same rule before it asks
//! (src/billing/linkPolicy.ts, the only check in a browser build); one table of cases,
//! src/billing/billingLinks.cases.json, is run against both, so the two cannot drift apart. It is
//! deliberately a parser and not a prefix test. A bare prefix such as
//! `https://checkout.dodopayments.com` also matches `https://checkout.dodopayments.com.evil.com`,
//! and a browser reads `https://evil.com\@checkout.dodopayments.com/` as a visit to `evil.com`.
//! So the host is cut out first and judged on its own, and anything a browser might read two ways
//! (a backslash, a credential, a port, a space, a control or non-ASCII character) is refused.

/// Dodo's hosted pages are on this domain and its subdomains (`checkout.`, `test.checkout.`, the
/// customer portal), the same rule the server applies before it hands a link to the app.
const PROVIDER_DOMAIN: &str = "dodopayments.com";

/// Our own site, and the only pages of it billing links to: the rules a buyer should be able to
/// read before paying. An exact match: no query, no fragment, no deeper path.
const OWN_HOST: &str = "artdaddy.app";
const OWN_PAGES: &[&str] = &["pricing", "terms", "refunds", "privacy"];

/// Longer than any real hosted link, short enough that a flood is refused outright.
const MAX_LEN: usize = 2048;

/// A DNS label as Dodo's hosts use them: lower case letters, digits and inner dashes.
fn is_label(label: &str) -> bool {
  !label.is_empty()
    && !label.starts_with('-')
    && !label.ends_with('-')
    && label
      .bytes()
      .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_provider_host(host: &str) -> bool {
  if host == PROVIDER_DOMAIN {
    return true;
  }
  match host.strip_suffix(PROVIDER_DOMAIN) {
    Some(front) => match front.strip_suffix('.') {
      Some(subdomains) => subdomains.split('.').all(is_label),
      None => false,
    },
    None => false,
  }
}

fn is_own_page(path: &str) -> bool {
  match path.strip_prefix('/') {
    Some(page) => OWN_PAGES.contains(&page),
    None => false,
  }
}

/// May the app open this URL for billing?
pub fn is_billing_link(url: &str) -> bool {
  if url.len() > MAX_LEN || !url.bytes().all(|b| b.is_ascii_graphic()) || url.contains('\\') {
    return false;
  }
  let Some(rest) = url.strip_prefix("https://") else {
    return false;
  };
  let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
  let (host, tail) = rest.split_at(authority_end);
  if host.is_empty() || host.contains(['@', ':', '[', ']', '%']) {
    return false;
  }
  if host == OWN_HOST {
    return is_own_page(tail);
  }
  is_provider_host(host) && tail.starts_with('/')
}

/// Open a billing page in the system browser. A command of ours calling the shell plugin's Rust
/// API, like the other link openers: the page is given no `shell:allow-open` capability, so it
/// cannot open anything this file did not approve.
#[tauri::command]
pub fn open_billing_link(app: tauri::AppHandle, url: String) -> Result<(), String> {
  if !is_billing_link(&url) {
    return Err("refused: not a billing page".to_string());
  }
  #[allow(deprecated)]
  {
    use tauri_plugin_shell::ShellExt;
    app.shell().open(url, None).map_err(|e| e.to_string())
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  /// What the server can hand out (a hosted checkout, and a customer portal or payment link on
  /// any Dodo subdomain), plus our own rule pages.
  const ALLOWED: &[&str] = &[
    "https://checkout.dodopayments.com/session/cks_0abc123",
    "https://test.checkout.dodopayments.com/session/cks_0abc123?theme=dark#pay",
    "https://customer.dodopayments.com/login/abc",
    "https://test.customer.dodopayments.com/login/abc",
    "https://pay.dodopayments.com/pl_123",
    "https://dodopayments.com/",
    "https://a-b.c1.dodopayments.com/%20x?y=%2F",
    "https://artdaddy.app/pricing",
    "https://artdaddy.app/terms",
    "https://artdaddy.app/refunds",
    "https://artdaddy.app/privacy",
  ];

  #[test]
  fn every_page_the_server_can_hand_out_is_allowed() {
    for url in ALLOWED {
      assert!(is_billing_link(url), "{url}");
    }
  }

  // The table the page's own check runs too (src/billing/linkPolicy.test.ts): a case added there is judged here.
  #[test]
  fn the_shared_table_is_judged_here_exactly_as_the_page_judges_it() {
    let table: serde_json::Value =
      serde_json::from_str(include_str!("../../src/billing/billingLinks.cases.json")).unwrap();
    let list = |name: &str| -> Vec<String> {
      table[name]
        .as_array()
        .unwrap_or_else(|| panic!("no {name} list"))
        .iter()
        .map(|v| v.as_str().expect("a case is text").to_string())
        .collect()
    };
    let (allowed, refused) = (list("allowed"), list("refused"));
    assert!(allowed.len() >= 10 && refused.len() >= 40);
    for url in &allowed {
      assert!(is_billing_link(url), "{url:?} must be allowed");
    }
    for url in &refused {
      assert!(!is_billing_link(url), "{url:?} must be refused");
    }
  }

  fn assert_all_refused(urls: &[&str]) {
    for url in urls {
      assert!(!is_billing_link(url), "{url:?} must be refused");
    }
  }

  #[test]
  fn somebody_elses_host_is_refused_however_it_is_dressed() {
    assert_all_refused(&[
      "https://checkout.dodopayments.com.evil.com/",
      "https://dodopayments.com.evil.com/",
      "https://evil.com/checkout.dodopayments.com/",
      "https://evil.com/?https://checkout.dodopayments.com/",
      "https://notdodopayments.com/",
      "https://xdodopayments.com/",
      "https://dodopayments.com-evil.com/",
      "https://evildodopayments.com/",
      "https://dodopayments.co/",
      "https://dodopayments.com.au/",
      "https://checkout.dodopayments.org/",
    ]);
  }

  #[test]
  fn two_readings_of_the_same_text_are_refused() {
    assert_all_refused(&[
      "https://evil.com\\@checkout.dodopayments.com/",
      "https://checkout.dodopayments.com\\.evil.com/",
      "https://checkout.dodopayments.com@example.com/",
      // `\u{40}` is `@`: credentials in front of the real host.
      "https://user:pw\u{40}checkout.dodopayments.com/",
      "https://checkout.dodopayments.com:8443/",
      "https://checkout.dodopayments.com:443/",
      "https://checkout.dodopayments.com%2f.evil.com/",
      "https://[::1]/",
    ]);
  }

  #[test]
  fn an_empty_label_is_refused() {
    assert_all_refused(&["https://.dodopayments.com/", "https://a..dodopayments.com/"]);
  }

  #[test]
  fn a_label_cannot_start_or_end_with_a_dash() {
    assert_all_refused(&["https://-a.dodopayments.com/", "https://a-.dodopayments.com/"]);
  }

  #[test]
  fn an_upper_case_host_is_refused() {
    assert_all_refused(&["https://A.dodopayments.com/"]);
  }

  #[test]
  fn a_provider_link_needs_a_path() {
    assert_all_refused(&[
      "https://checkout.dodopayments.com",
      "https://checkout.dodopayments.com?x=1",
    ]);
  }

  #[test]
  fn no_host_at_all_is_refused() {
    assert_all_refused(&["https:///checkout.dodopayments.com/", "https://"]);
  }

  #[test]
  fn only_https_is_accepted() {
    assert_all_refused(&[
      "http://checkout.dodopayments.com/",
      "HTTPS://checkout.dodopayments.com/",
      "//checkout.dodopayments.com/",
      "ftp://checkout.dodopayments.com/",
      "file:///C:/Windows/System32/calc.exe",
      "javascript:alert(1)",
      "vscode:mcp/install?x=1",
      "artdaddy://billing/return",
      "checkout.dodopayments.com/",
      "",
    ]);
  }

  #[test]
  fn only_the_rule_pages_of_our_own_site_are_open() {
    assert_all_refused(&[
      "https://artdaddy.app/",
      "https://artdaddy.app/auth?code_challenge=x",
      "https://artdaddy.app/pricing?x=1",
      "https://artdaddy.app/pricing/",
      "https://artdaddy.app/pricing#plans",
      "https://artdaddy.app/pricing/../auth",
      "https://artdaddy.app/Pricing",
    ]);
  }

  #[test]
  fn other_hosts_that_look_like_ours_are_refused() {
    assert_all_refused(&[
      "https://www.artdaddy.app/pricing",
      "https://artdaddy.app.evil.com/pricing",
      "https://artdaddy.app:8443/pricing",
    ]);
  }

  #[test]
  fn text_that_hides_or_confuses_a_destination_is_refused() {
    for url in [
      "https://checkout.dodopayments.com/ x",
      "https://checkout.dodopayments.com/\tx",
      "https://checkout.dodopayments.com/\nx",
      "https://checkout.dodopayments.com/\r\nHost: evil.com",
      "https://checkout.dodopayments.com/\0",
      "https://checkout.dodopayments.com/\u{7f}",
      "https://checkout.dodopayments.com/é",
      "https://chéckout.dodopayments.com/",
      "https://checkout.dodopayments.com/\u{202e}",
      " https://checkout.dodopayments.com/",
      "https://checkout.dodopayments.com/ ",
    ] {
      assert!(!is_billing_link(url), "{url:?} must be refused");
    }
  }

  #[test]
  fn an_overlong_link_is_refused_and_the_longest_allowed_one_is_not() {
    let head = "https://checkout.dodopayments.com/";
    let longest = format!("{head}{}", "a".repeat(MAX_LEN - head.len()));
    assert!(is_billing_link(&longest));
    assert!(!is_billing_link(&format!("{longest}a")));
  }

  // The rule that must survive a rewrite: a character a browser could read differently, put
  // anywhere in the host of any allowed link, makes it refused. (`/`, `?` and `#` are not in the
  // set: they end the host, which is a different link, judged on its own.)
  #[test]
  fn a_poison_character_anywhere_in_the_host_is_refused() {
    let poison = ['\\', '@', ':', ' ', '\t', '\n', '\r', '\0', '%', '[', ']', 'é'];
    for url in ALLOWED {
      let host_start = "https://".len();
      let host_end = url[host_start..]
        .find(['/', '?', '#'])
        .map_or(url.len(), |i| host_start + i);
      for at in host_start..host_end {
        for p in poison {
          let mutated = format!("{}{}{}", &url[..at], p, &url[at..]);
          assert!(!is_billing_link(&mutated), "{mutated:?} must be refused");
        }
      }
    }
  }

  #[test]
  fn a_letter_added_to_an_allowed_host_changes_the_host_and_is_judged_on_the_new_name() {
    assert!(is_billing_link("https://acheckout.dodopayments.com/x"));
    assert!(!is_billing_link("https://checkout.dodopayments.coma/x"));
    assert!(!is_billing_link("https://checkout.dodopaymentsa.com/x"));
    assert!(!is_billing_link("https://aartdaddy.app/pricing"));
  }
}
