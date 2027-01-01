//! Which of the shipped app's places a build may use. Only a PRODUCTION build of the shipped app gets them. Every other
//! build is a test build and gets places of its own, so a dev or QA build can never open, change or sign out of the
//! owner's (art-daddy/backlog#465, #442 and #99).
//!
//! Two kinds of place, one rule:
//! - What Tauri derives from the app's identifier. That is the app data, local data, config, cache and log folders (the
//!   native export journal and work folder, the page's cache, runtime health, the Linux file sign-in), the web view's
//!   data folder on Windows and Linux (every localStorage key, the pending browser sign-in among them) and the
//!   single-instance lock. Tauri reads every one of them from one value, the identifier of the config the app runs
//!   with. [`isolate`] gives a test build another identifier before the app is built from that config, so all of them
//!   differ at once, and ones added later follow. It also puts the dev sign-in link in place of the shipped one in a
//!   test build's config, so a test build neither registers nor takes the shipped link and signs in through its own.
//!   On macOS it gives a dev build of the shipped config
//!   a web view store of its own: WKWebView keeps a window's default store by the bundle's identifier, which a
//!   `tauri build --debug` bundle of that config carried until build.rs refused to make one (bundle_identity.rs). macOS
//!   11 to 13 has no stores of an app's choosing: there such a bundle would share the installed app's (a known limit).
//! - What our own code names: the data folder (every project, the project list, the speech model), the saved sign-in's
//!   credential service and the browser helper's profile. [`Profile`] carries them. The shipped names come from one
//!   branch only, and a test build's names cannot equal them.
//!
//! A production build is decided from facts of the binary itself, never from a setting someone could forget: the
//! release profile (no debug assertions), serving its own bundled page (`tauri build` turns on tauri's
//! `custom-protocol` feature; `tauri dev` and a plain `cargo build` do not), under exactly the shipped identifier. All
//! three, or it is a test build: `tauri dev` (also with `--release`), `tauri build --debug`, the QA lanes' `cargo build`
//! under their own identifiers, and a release build under any other identifier. No variable picks production, and a
//! production build runs with its config exactly as it was compiled.
//!
//! One test build is installed on other people's computers: the testers' app, known by [`TESTER_IDENTIFIER`] however it
//! is built. Its places are a test build's; its sign-in link, its sign-in page and its lack of an update feed are its
//! own ([`Kind::Tester`]), so nothing it does reaches the shipped app, its sign-in page or its releases.

use std::path::{Path, PathBuf};

/// The shipped app's identifier (`identity.bundleIdentifier` in src/brand.json).
pub const SHIPPED_IDENTIFIER: &str = "com.artdaddy.app";
/// The shipped app's sign-in link scheme: tauri.conf.json `plugins.deep-link`, and the link src/api/desktopAuth.ts takes.
pub const SHIPPED_LINK_SCHEME: &str = "artdaddy";
/// A test build's sign-in link scheme in place of [`SHIPPED_LINK_SCHEME`] (`identity.devBuild.linkScheme` in
/// src/brand.json; src-tauri/tauri.dev.conf.json registers it for a dev bundle). Only test builds register it.
pub const DEV_LINK_SCHEME: &str = "artdaddy-dev";
/// The page the shipped app's browser sign-in opens. It hands every code to [`SHIPPED_LINK_SCHEME`], so a test build
/// never opens it: the code would go to the installed app.
pub const SHIPPED_SIGN_IN_PAGE: &str = "https://artdaddy.app/auth?";
/// The testers' app's identifier (`identity.testerBuild` in src/brand.json; src-tauri/tauri.tester.conf.json builds it):
/// an installed app of its own beside the shipped one, which talks to a server of its own.
pub const TESTER_IDENTIFIER: &str = "com.artdaddy.tester";
/// The testers' app's sign-in link scheme (`identity.testerBuild.linkScheme`). No other build registers it.
pub const TESTER_LINK_SCHEME: &str = "artdaddy-test";
/// The page the testers' app signs in on, and the only origin it opens. It hands every code to [`TESTER_LINK_SCHEME`].
pub const TESTER_SIGN_IN_PAGE: &str = "https://artdaddytesters.z29.web.core.windows.net/";
/// A test build run by a lane writes its sign-in page's address to this file instead of opening the system browser,
/// so a run never opens a page in the owner's browser; the lane plays the browser. A production build never reads it.
pub const TEST_SIGN_IN_PAGE_FILE: &str = "ARTDADDY_TEST_SIGN_IN_PAGE_FILE";
/// What a dev or debug build of the shipped config runs under instead of [`SHIPPED_IDENTIFIER`]: its own folders, web
/// view storage and single-instance lock. The QA lanes build under identifiers of their own (`com.artdaddy.qa.*`).
pub const TEST_IDENTIFIER: &str = "com.artdaddy.dev";
/// The web view store of a dev build of the shipped config on macOS 14 and later (any 16 bytes, the same every run, so
/// what it stores stays between runs). Older macOS has no stores of an app's choosing and keeps the default one.
const TEST_WEB_STORE: [u8; 16] = [0x31, 0x73, 0x55, 0xa8, 0xc4, 0x07, 0x6a, 0xb4, 0xa2, 0xdf, 0x7b, 0x25, 0x85, 0x04, 0x3f, 0x94];
/// Must match `identity.dataFolder` in src/brand.json (brand.drift.test.ts enforces it).
pub const DATA_FOLDER: &str = "ArtDaddy";
/// Must match `identity.legacyDataFolders`. Only ever append: dropping a name orphans whoever is still on it.
pub const LEGACY_DATA_FOLDERS: &[&str] = &["Akaru"];
/// Must match `identity.testDataFolder`: where every test build keeps its data, beside the shipped folder.
pub const TEST_DATA_FOLDER: &str = "ArtDaddy-test";
/// The shipped app's saved sign-in lives under this service in the OS credential store.
pub const KEYCHAIN_SERVICE: &str = "com.artdaddy.app";
/// A test build's credential service is its own identifier with this on the end.
pub const TEST_KEYCHAIN_SUFFIX: &str = ".test-build";
/// Under the app's config folder, where a test build keeps a sign-in saved to a file (Linux with no credential store).
const TEST_TOKEN_FOLDER: &str = "test-build";
/// The script the page gets before any of its own, `{production}` standing for `true` or `false`, and in the testers' app
/// for [`TESTER_ANSWER`]. The page reads it in src/platform/buildProfile.ts, whose test runs this very text. A property
/// the page cannot reassign.
const PAGE_SCRIPT: &str =
  r#"try { Object.defineProperty(window, "__ARTDADDY_BUILD__", { value: Object.freeze({ production: {production} }) }); } catch (_) {}"#;

/// What the testers' app's page is told: a test build, and which one.
const TESTER_ANSWER: &str = "false, tester: true";

/// Whether this binary is built the way `tauri build` builds the shipped app, its identifier aside.
pub const PRODUCTION_BUILD: bool = !cfg!(debug_assertions) && !tauri::is_dev();

/// Which build this is. Only the first gets the shipped app's places; the other two are test builds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
  /// A production build of the shipped app.
  Shipped,
  /// The testers' app, in every build of it.
  Tester,
  /// Every other build: a dev build, a QA lane's.
  Developer,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Profile {
  /// `<OS data folder>/<data_folder>` holds every project and the project list.
  pub data_folder: &'static str,
  /// Older names of `data_folder`, moved into it at startup. A test build has none, so it never moves a folder.
  pub legacy_data_folders: &'static [&'static str],
  /// The OS credential store's service for the saved sign-in.
  pub keychain_service: String,
  kind: Kind,
}

impl Profile {
  pub fn is_production(&self) -> bool {
    self.kind == Kind::Shipped
  }

  /// The folder whose `auth/refresh-token` holds a sign-in saved to a file (Linux with no credential store), given the
  /// app's config folder. The shipped app keeps it where it always has; every test build keeps its own one level down.
  #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
  pub fn token_folder(&self, config_dir: PathBuf) -> PathBuf {
    if self.is_production() {
      config_dir
    } else {
      config_dir.join(TEST_TOKEN_FOLDER)
    }
  }

  /// The browser sidecar's profile folder to hand it (`ARTDADDY_BROWSER_PROFILE_DIR`), given the OS data folder; None
  /// leaves the sidecar's own default, the shipped app's, which on macOS and Linux sits inside its data folder.
  pub fn browser_profiles(&self, data_dir: &Path) -> Option<PathBuf> {
    (!self.is_production()).then(|| data_dir.join(self.data_folder).join("browser-profiles"))
  }

  /// The link scheme of this build's browser sign-in.
  fn link_scheme(&self) -> &'static str {
    match self.kind {
      Kind::Shipped => SHIPPED_LINK_SCHEME,
      Kind::Tester => TESTER_LINK_SCHEME,
      Kind::Developer => DEV_LINK_SCHEME,
    }
  }

  /// The link that brings this build's browser sign-in back: the one src/api/desktopAuth.ts takes, whatever other schemes
  /// a lane registers. What comes back through the app's own door is handed over as this link (sign_in_return.rs).
  pub fn sign_in_link(&self) -> String {
    format!("{}://auth/callback", self.link_scheme())
  }

  /// What the page is told before it runs: whether this is the shipped app, and whether it is the testers'. Its server
  /// and its browser sign-in follow it (src/api/config.ts, src/api/desktopAuth.ts).
  pub fn page_script(&self) -> String {
    let answer = match self.kind {
      Kind::Shipped => "true",
      Kind::Tester => TESTER_ANSWER,
      Kind::Developer => "false",
    };
    PAGE_SCRIPT.replace("{production}", answer)
  }

  /// Whether this build may ask the update feed. The feed offers the shipped app, which an update would put in the place
  /// of the testers' app, so that one never asks: a newer one is installed by hand.
  pub fn takes_updates(&self) -> bool {
    self.kind != Kind::Tester
  }

  /// Whether this build may open `url` for its browser sign-in. The shipped app: only its sign-in page on artdaddy.app,
  /// exactly as before. The testers' app: only a page on [`TESTER_SIGN_IN_PAGE`]'s origin. Any other test build: only a
  /// page on this computer (a stand-in's), never the shipped app's page, whose code goes to the installed app's link. No
  /// page on artdaddy.app hands a code to [`DEV_LINK_SCHEME`] yet.
  pub fn may_open_sign_in_page(&self, url: &str) -> bool {
    match self.kind {
      Kind::Shipped => return url.starts_with(SHIPPED_SIGN_IN_PAGE),
      Kind::Tester => return is_on_origin_of(TESTER_SIGN_IN_PAGE, url),
      Kind::Developer => {}
    }
    if url.starts_with(SHIPPED_SIGN_IN_PAGE) {
      return false;
    }
    let Ok(parsed) = tauri::Url::parse(url) else {
      return false;
    };
    let host = parsed.host_str().unwrap_or_default();
    let loopback = host.eq_ignore_ascii_case("localhost")
      || host.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| ip.is_loopback())
      || host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .and_then(|h| h.parse::<std::net::Ipv6Addr>().ok())
        .is_some_and(|ip| ip.is_loopback());
    matches!(parsed.scheme(), "http" | "https") && loopback
  }
}

/// Whether `url` really is a page on `page`'s origin: both parsed, never compared as text, since
/// `https://page.example.evil.example/` and `https://page.example@evil.example/` begin like `https://page.example`. An
/// address that names a user, or that the parser had to rewrite (a backslash, a space, a tab), is refused too, so the
/// browser it is handed to cannot read another host in it.
fn is_on_origin_of(page: &str, url: &str) -> bool {
  let (Ok(page), Ok(parsed)) = (tauri::Url::parse(page), tauri::Url::parse(url)) else {
    return false;
  };
  parsed.origin() == page.origin() && parsed.username().is_empty() && parsed.password().is_none() && parsed.as_str() == url
}

/// The places a build under `identifier` may use. `production_build` is [`PRODUCTION_BUILD`] in the app; it is an
/// argument so every kind of build can be checked from one test binary.
pub fn resolve(identifier: &str, production_build: bool) -> Profile {
  if production_build && identifier == SHIPPED_IDENTIFIER {
    return Profile {
      data_folder: DATA_FOLDER,
      legacy_data_folders: LEGACY_DATA_FOLDERS,
      keychain_service: KEYCHAIN_SERVICE.to_string(),
      kind: Kind::Shipped,
    };
  }
  Profile {
    data_folder: TEST_DATA_FOLDER,
    legacy_data_folders: &[],
    keychain_service: format!("{identifier}{TEST_KEYCHAIN_SUFFIX}"),
    kind: if identifier == TESTER_IDENTIFIER { Kind::Tester } else { Kind::Developer },
  }
}

/// Makes `config`, the one the app was compiled with, a test build's unless this is a production build of the shipped
/// app, and returns the build's places. Called once, before the app is built from the config: everything Tauri and its
/// plugins derive from the identifier is derived after this. `production_build` is [`PRODUCTION_BUILD`] in the app.
pub fn isolate(config: &mut tauri::Config, production_build: bool) -> Profile {
  if production_build && config.identifier == SHIPPED_IDENTIFIER {
    return resolve(SHIPPED_IDENTIFIER, true);
  }
  if could_name_shipped_folders(&config.identifier) {
    config.identifier = TEST_IDENTIFIER.to_string();
    for window in &mut config.app.windows {
      window.data_store_identifier.get_or_insert(TEST_WEB_STORE);
    }
  }
  let profile = resolve(&config.identifier, production_build);
  swap_shipped_link(&mut config.plugins, profile.link_scheme());
  profile
}

/// Whether a folder named `identifier` could be one of the shipped app's: the shipped identifier as an OS that ignores
/// case (Windows, macOS) or drops a name's trailing dots and spaces (Windows) reads it, or anything but a plain
/// identifier. Plain is what Tauri documents (ASCII letters, digits, dots and hyphens), starting with a letter or digit,
/// which leaves no separator, `..`, 8.3 short name or stream suffix for a folder name to hide in.
fn could_name_shipped_folders(identifier: &str) -> bool {
  let plain = identifier.starts_with(|c: char| c.is_ascii_alphanumeric())
    && identifier.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
  !plain || identifier.trim_end_matches(['.', ' ']).eq_ignore_ascii_case(SHIPPED_IDENTIFIER)
}

/// Puts the build's `own` link in place of the shipped sign-in link scheme in the deep-link plugin's desktop schemes. A
/// test build then registers no handler for the shipped link (a Windows debug build and every Linux build register their
/// schemes at start) and takes no link of it from its command line; a dev build of the shipped config registers and takes
/// [`DEV_LINK_SCHEME`] instead, its own browser sign-in's. Any other scheme (a lane's own) stays.
fn swap_shipped_link(plugins: &mut tauri::utils::config::PluginConfig, own: &str) {
  let Some(desktop) = plugins.0.get_mut("deep-link").and_then(|deep_link| deep_link.get_mut("desktop")) else {
    return;
  };
  let protocols: Vec<&mut serde_json::Value> = match desktop {
    serde_json::Value::Array(list) => list.iter_mut().collect(),
    one => vec![one],
  };
  for protocol in protocols {
    if let Some(serde_json::Value::Array(schemes)) = protocol.get_mut("schemes") {
      let mut kept: Vec<serde_json::Value> = Vec::new();
      for scheme in schemes.drain(..) {
        let shipped = scheme.as_str().is_some_and(|s| s.trim().eq_ignore_ascii_case(SHIPPED_LINK_SCHEME));
        let scheme = if shipped { serde_json::Value::from(own) } else { scheme };
        if !kept.contains(&scheme) {
          kept.push(scheme);
        }
      }
      *schemes = kept;
    }
  }
}

/// Hands the page [`Profile::page_script`] before any of its own scripts run.
pub fn plugin<R: tauri::Runtime>(profile: &Profile) -> tauri::plugin::TauriPlugin<R> {
  tauri::plugin::Builder::new("build-profile").js_init_script(profile.page_script()).build()
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::{json, Value};

  const CONFIG: &str = "/home/owner/.config/com.artdaddy.app";
  const DATA: &str = "/home/owner/.local/share";

  type Places = (&'static str, Vec<&'static str>, String, PathBuf, Option<PathBuf>);

  fn places(p: &Profile) -> Places {
    (
      p.data_folder,
      p.legacy_data_folders.to_vec(),
      p.keychain_service.clone(),
      p.token_folder(PathBuf::from(CONFIG)),
      p.browser_profiles(Path::new(DATA)),
    )
  }

  // The shipped app's places as they were before test builds got their own (client staging a3b4351e: lib.rs
  // DATA_FOLDER, LEGACY_DATA_FOLDERS, KEYCHAIN_SERVICE and token_vaults, which kept the file sign-in in the config
  // folder itself; the browser sidecar was handed no profile folder). Written out, not taken from the constants above,
  // so a change to a constant fails here instead of moving every installed app's projects and sign-in.
  fn frozen_shipped() -> Places {
    ("ArtDaddy", vec!["Akaru"], "com.artdaddy.app".to_string(), PathBuf::from(CONFIG), None)
  }

  /// Every shipped name a test build must never be given.
  fn assert_test_build(identifier: &str, p: &Profile) {
    let (config, data) = (Path::new(CONFIG), Path::new(DATA));
    assert!(!p.is_production(), "{identifier}: called a production build");
    let shipped_folders = ["ArtDaddy", "Akaru"];
    for shipped in &shipped_folders {
      assert!(!p.data_folder.eq_ignore_ascii_case(shipped), "{identifier}: test build given the folder {shipped}");
    }
    assert!(!p.data_folder.contains(['/', '\\']), "{identifier}: a folder name, not a path");
    assert!(p.legacy_data_folders.is_empty(), "{identifier}: a test build must never move a folder");
    assert_ne!(p.keychain_service, "com.artdaddy.app", "{identifier}: test build given the shipped sign-in");
    assert!(p.keychain_service.ends_with(".test-build"), "{identifier}: {}", p.keychain_service);
    assert_ne!(p.token_folder(config.to_path_buf()), config, "{identifier}: test build given the shipped sign-in file");
    let browser = p.browser_profiles(data).expect("a test build names its own browser profile");
    for shipped in &shipped_folders {
      assert!(!browser.starts_with(data.join(shipped)), "{identifier}: browser profile inside {shipped}");
    }
  }

  #[test]
  fn the_shipped_app_keeps_every_place_it_had() {
    let p = resolve("com.artdaddy.app", true);
    assert!(p.is_production());
    assert_eq!(places(&p), frozen_shipped());
  }

  #[test]
  fn a_dev_build_of_the_shipped_app_gets_none_of_its_places() {
    // `tauri dev`, `tauri dev --release`, `tauri build --debug` and a plain `cargo build` under the shipped identifier.
    let p = resolve("com.artdaddy.app", false);
    assert_test_build("com.artdaddy.app (dev)", &p);
    assert_eq!(p.data_folder, "ArtDaddy-test");
    assert_eq!(p.keychain_service, "com.artdaddy.app.test-build");
  }

  #[test]
  fn a_qa_identity_gets_none_of_them_even_in_a_release_build() {
    // The lanes' identities (e2e/desktop and scripts/qa), in a dev build and in a release build.
    for id in [
      "com.artdaddy.qa.mcp",
      "com.artdaddy.qa.timing",
      "com.artdaddy.qa.export",
      "com.artdaddy.qa.preview",
      "com.artdaddy.qa.exporter-1765100000000",
      "com.artdaddy.qa.phase6-1765100000000",
    ] {
      for production_build in [false, true] {
        let p = resolve(id, production_build);
        assert_test_build(id, &p);
        assert_eq!(p.keychain_service, format!("{id}.test-build"), "each QA identity keeps its own sign-in");
      }
    }
  }

  #[test]
  fn only_the_exact_shipped_identifier_in_a_production_build_gets_the_shipped_places() {
    // Near misses of the shipped identifier, and identifiers generated at random: none of them is the shipped app.
    let mut ids: Vec<String> = [
      "",
      "com.artdaddy.app ",
      " com.artdaddy.app",
      "com.artdaddy.app.",
      "COM.ARTDADDY.APP",
      "com.artdaddy.app\0",
      "com.artdaddy.ap",
      "com.artdaddy.app.test",
      "com.artdaddy.app.test-build",
      "com.akaru.app",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    ids.extend(random_identifiers());
    let others: Vec<&String> = ids.iter().filter(|id| id.as_str() != "com.artdaddy.app").collect();
    let mut services = std::collections::HashSet::new();
    for id in &others {
      for production_build in [false, true] {
        assert_test_build(id, &resolve(id, production_build));
      }
      services.insert(resolve(id, false).keychain_service);
    }
    // Different identities never share a sign-in.
    let distinct: std::collections::HashSet<&&String> = others.iter().collect();
    assert_eq!(services.len(), distinct.len());
  }

  /// 500 identifiers drawn from the shipped one's letters and the characters a path could hide in.
  fn random_identifiers() -> Vec<String> {
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    let alphabet: Vec<char> = "com.artdaddy.app-QA_ /\\:é".chars().collect();
    (0..500)
      .map(|_| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let len = (seed % 24) as usize;
        (0..len).map(|i| alphabet[((seed >> (i % 48)) as usize + i) % alphabet.len()]).collect()
      })
      .collect()
  }

  #[test]
  fn this_binary_is_the_shipped_app_only_when_compiled_like_tauri_build() {
    // Says which kind it is (`--nocapture`), so a run shows which branch below it checked.
    println!(
      "this test binary: PRODUCTION_BUILD = {PRODUCTION_BUILD} (debug assertions {}, tauri dev {})",
      cfg!(debug_assertions),
      tauri::is_dev()
    );
    let p = resolve(SHIPPED_IDENTIFIER, PRODUCTION_BUILD);
    if cfg!(debug_assertions) || tauri::is_dev() {
      // `cargo test`, as `tauri dev` and the lanes' `cargo build` compile: a test build.
      assert!(!PRODUCTION_BUILD, "a debug or dev binary must be a test build");
      assert_test_build("this test binary", &p);
    } else {
      // `cargo test --release --features tauri/custom-protocol`: compiled the way `tauri build` compiles the app.
      assert!(PRODUCTION_BUILD, "a release binary serving its own page is the shipped app");
      assert_eq!(places(&p), frozen_shipped());
    }
  }

  // ---- The config the app runs with (`isolate`) ----

  /// tauri.conf.json as it is in this repository: the config `tauri build` and `tauri dev` compile in.
  fn shipped_config() -> Value {
    serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json parses")
  }

  /// A config as a lane's TAURI_CONFIG makes it: the shipped one with another identifier and desktop link schemes.
  fn config_with(identifier: &str, desktop_links: Value) -> Value {
    let mut config = shipped_config();
    config["identifier"] = json!(identifier);
    config["plugins"]["deep-link"]["desktop"] = desktop_links;
    config
  }

  /// `isolate` on `config`, as the app runs it: what the app runs with, and the places it gets.
  fn run_with(config: &Value, production_build: bool) -> (Value, Profile) {
    let mut parsed: tauri::Config = serde_json::from_value(config.clone()).expect("a config tauri accepts");
    let profile = isolate(&mut parsed, production_build);
    (serde_json::to_value(&parsed).unwrap(), profile)
  }

  /// The config as tauri itself writes it out, to compare like with like.
  fn as_tauri_writes_it(config: &Value) -> Value {
    serde_json::to_value(serde_json::from_value::<tauri::Config>(config.clone()).unwrap()).unwrap()
  }

  /// Every desktop link scheme the deep-link plugin will register and take.
  fn link_schemes(config: &Value) -> Vec<String> {
    let desktop = &config["plugins"]["deep-link"]["desktop"];
    let protocols = desktop.as_array().cloned().unwrap_or_else(|| vec![desktop.clone()]);
    protocols
      .iter()
      .flat_map(|p| p["schemes"].as_array().cloned().unwrap_or_default())
      .map(|s| s.as_str().unwrap_or_default().to_string())
      .collect()
  }

  /// The JSON pointers at which `a` and `b` differ.
  fn differences(a: &Value, b: &Value, at: &str, out: &mut Vec<String>) {
    match (a, b) {
      (Value::Object(x), Value::Object(y)) => {
        let keys: std::collections::BTreeSet<&String> = x.keys().chain(y.keys()).collect();
        for k in keys {
          differences(x.get(k).unwrap_or(&Value::Null), y.get(k).unwrap_or(&Value::Null), &format!("{at}/{k}"), out);
        }
      }
      (Value::Array(x), Value::Array(y)) if x.len() == y.len() => {
        for (i, (p, q)) in x.iter().zip(y).enumerate() {
          differences(p, q, &format!("{at}/{i}"), out);
        }
      }
      _ if a != b => out.push(at.to_string()),
      _ => {}
    }
  }

  /// What a test build must never run with: an identifier whose folder Windows or macOS would take for the shipped
  /// app's (case ignored, trailing dots and spaces dropped), or one with anything but letters, digits, dots and hyphens
  /// in it; or the shipped link.
  fn assert_runs_as_a_test_build(what: &str, running: &Value, profile: &Profile) {
    let identifier = running["identifier"].as_str().unwrap();
    let as_a_folder = identifier.trim_end_matches(['.', ' ']).to_ascii_lowercase();
    assert_ne!(as_a_folder, "com.artdaddy.app", "{what}: runs under {identifier:?}");
    assert!(
      !identifier.is_empty() && identifier.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-'),
      "{what}: runs under {identifier:?}"
    );
    for scheme in link_schemes(running) {
      assert!(!scheme.trim().eq_ignore_ascii_case("artdaddy"), "{what}: takes the shipped link ({scheme:?})");
    }
    assert_test_build(what, profile);
    assert_eq!(profile.page_script(), PAGE_SCRIPT.replace("{production}", "false"), "{what}: the page is told");
  }

  #[test]
  fn a_production_build_of_the_shipped_app_runs_with_its_config_as_compiled() {
    let compiled = shipped_config();
    let (running, profile) = run_with(&compiled, true);
    assert_eq!(running, as_tauri_writes_it(&compiled), "a production build's config must not change");
    assert_eq!(running["identifier"], "com.artdaddy.app");
    assert_eq!(link_schemes(&running), ["artdaddy"]);
    assert_eq!(places(&profile), frozen_shipped());
    assert!(profile.page_script().contains("production: true"));
  }

  #[test]
  fn a_dev_build_of_the_shipped_config_runs_under_an_identity_of_its_own_and_nothing_else_changes() {
    let compiled = shipped_config();
    let (running, profile) = run_with(&compiled, false);
    assert_runs_as_a_test_build("dev build", &running, &profile);
    assert_eq!(running["identifier"], "com.artdaddy.dev");
    assert_eq!(profile.keychain_service, "com.artdaddy.dev.test-build");
    assert_eq!(link_schemes(&running), ["artdaddy-dev"], "a dev build signs in through its own link");
    assert_eq!(running["app"]["windows"][0]["dataStoreIdentifier"], json!(TEST_WEB_STORE));
    let mut changed = Vec::new();
    differences(&as_tauri_writes_it(&compiled), &running, "", &mut changed);
    assert_eq!(
      changed,
      ["/app/windows/0/dataStoreIdentifier", "/identifier", "/plugins/deep-link/desktop/schemes/0"],
      "only the identity may change"
    );
  }

  #[test]
  fn an_identifier_that_could_name_the_shipped_apps_folders_is_never_run_under() {
    // The shipped identifier as Windows or macOS would read it as a folder name, and identifiers that are no plain name.
    let aliases = [
      "com.artdaddy.app",
      "COM.ARTDADDY.APP",
      "Com.ArtDaddy.App",
      "com.artdaddy.app.",
      "com.artdaddy.app...",
      "com.artdaddy.app. .",
      "com.artdaddy.app ",
      "",
      ".",
      "..",
      "../com.artdaddy.app",
      "x/../com.artdaddy.app",
      "x\\..\\com.artdaddy.app",
      "com.artdaddy.app\\",
      "com.artdaddy.app/",
      "COMART~1.APP",
      "com.artdaddy.app::$DATA",
      "com.artdaddy.app:x",
      "com.artdaddy.app\0",
      "com.artdaddy.\u{0430}pp",
      "com.artdaddy.app\u{200b}",
    ];
    for alias in aliases {
      for production_build in [false, true] {
        if production_build && alias == SHIPPED_IDENTIFIER {
          continue; // the shipped app's own production build
        }
        let what = format!("{alias:?} ({})", if production_build { "release" } else { "debug" });
        let (running, profile) = run_with(&config_with(alias, json!({ "schemes": ["artdaddy"] })), production_build);
        assert_runs_as_a_test_build(&what, &running, &profile);
        assert_eq!(running["identifier"], "com.artdaddy.dev", "{what}");
      }
    }
  }

  #[test]
  fn a_lane_keeps_its_own_identity_and_link_and_is_told_it_is_a_test_build_in_a_release_build_too() {
    for (identifier, scheme) in [
      ("com.artdaddy.qa.export", "artdaddy-qa-export"),
      ("com.artdaddy.qa.timing", "artdaddy-qa-timing"),
      ("com.artdaddy.qa.mcp", "artdaddy-qa-mcp"),
      ("com.artdaddy.qa.exporter-1765100000000", "artdaddy-exporter-qa"),
      ("com.artdaddy.qa.phase6-1765100000000", "artdaddy-phase6-qa"),
      ("com.artdaddy.app.test-build", "artdaddy-test"),
      ("com.artdaddy.dev", "artdaddy-dev"),
    ] {
      let compiled = config_with(identifier, json!({ "schemes": [scheme] }));
      for production_build in [false, true] {
        let (running, profile) = run_with(&compiled, production_build);
        assert_runs_as_a_test_build(identifier, &running, &profile);
        assert_eq!(running, as_tauri_writes_it(&compiled), "{identifier}: a lane's config is its own");
        assert_eq!(profile.keychain_service, format!("{identifier}.test-build"));
      }
    }
  }

  #[test]
  fn no_test_build_takes_the_shipped_link_however_its_config_names_it() {
    // The shipped link becomes the dev link, once; a lane's own link stays as it was.
    for (desktop, kept) in [
      (json!({ "schemes": ["artdaddy"] }), vec!["artdaddy-dev"]),
      (json!({ "schemes": ["ArtDaddy", "artdaddy-qa-x"] }), vec!["artdaddy-dev", "artdaddy-qa-x"]),
      (json!({ "schemes": [" artdaddy ", "ARTDADDY"] }), vec!["artdaddy-dev"]),
      (json!({ "schemes": ["artdaddy-dev", "artdaddy"] }), vec!["artdaddy-dev"]),
      (
        json!([{ "schemes": ["artdaddy"] }, { "schemes": ["artdaddy-qa-y", "artdaddy"] }]),
        vec!["artdaddy-dev", "artdaddy-qa-y", "artdaddy-dev"],
      ),
      (json!({ "schemes": ["artdaddy-qa-z"] }), vec!["artdaddy-qa-z"]),
      (json!({ "schemes": [] }), vec![]),
    ] {
      for identifier in ["com.artdaddy.qa.links", "com.artdaddy.app"] {
        for production_build in [false, true] {
          let compiled = config_with(identifier, desktop.clone());
          if production_build && identifier == SHIPPED_IDENTIFIER {
            continue; // the shipped app's own production build: its link is its own
          }
          let (running, profile) = run_with(&compiled, production_build);
          assert_runs_as_a_test_build(&format!("{identifier} {desktop}"), &running, &profile);
          assert_eq!(link_schemes(&running), kept, "{identifier} {desktop}");
        }
      }
    }
    // A config with no deep-link plugin at all is left as it is.
    let mut bare = shipped_config();
    bare["identifier"] = json!("com.artdaddy.qa.bare");
    bare["plugins"].as_object_mut().unwrap().remove("deep-link");
    assert_eq!(run_with(&bare, false).0, as_tauri_writes_it(&bare));
  }

  #[test]
  fn the_names_a_test_build_runs_under_are_none_of_the_shipped_apps() {
    assert!(!could_name_shipped_folders(TEST_IDENTIFIER));
    assert!(!TEST_IDENTIFIER.starts_with("com.artdaddy.qa."), "the lanes' family is theirs");
    // The link `isolate` swaps out is the one the shipped config registers, and the one it swaps in is another.
    assert_eq!(link_schemes(&shipped_config()), [SHIPPED_LINK_SCHEME]);
    assert_eq!(shipped_config()["identifier"], SHIPPED_IDENTIFIER);
    assert!(!DEV_LINK_SCHEME.eq_ignore_ascii_case(SHIPPED_LINK_SCHEME));
    assert!(DEV_LINK_SCHEME.starts_with(|c: char| c.is_ascii_lowercase()));
    assert!(DEV_LINK_SCHEME.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "+-.".contains(c)));
    // A dev bundle is made under the same identity a dev build runs under (tauri.dev.conf.json).
    let overlay: Value = serde_json::from_str(include_str!("../tauri.dev.conf.json")).unwrap();
    assert_eq!(overlay["identifier"], TEST_IDENTIFIER);
    assert_eq!(link_schemes(&overlay), [DEV_LINK_SCHEME]);
  }

  /// The config the testers' app is made from: tauri.conf.json with tauri.tester.conf.json over it.
  fn tester_config() -> Value {
    let mut config = shipped_config();
    let overlay: Value = serde_json::from_str(include_str!("../tauri.tester.conf.json")).expect("the overlay parses");
    crate::bundle_identity::merge(&mut config, &overlay);
    config
  }

  #[test]
  fn the_testers_app_is_a_test_build_with_a_link_of_its_own_and_no_update_feed() {
    let compiled = tester_config();
    for production_build in [false, true] {
      let (running, profile) = run_with(&compiled, production_build);
      assert_eq!(running, as_tauri_writes_it(&compiled), "it runs with its config as compiled");
      assert_eq!(running["identifier"], "com.artdaddy.tester");
      assert_eq!(link_schemes(&running), ["artdaddy-test"]);
      // A test build's places, its own sign-in among them.
      assert_test_build("the testers' app", &profile);
      assert_eq!(profile.data_folder, "ArtDaddy-test");
      assert_eq!(profile.keychain_service, "com.artdaddy.tester.test-build");
      assert_eq!(profile.sign_in_link(), "artdaddy-test://auth/callback");
      assert_eq!(profile.page_script(), PAGE_SCRIPT.replace("{production}", "false, tester: true"));
      assert!(!profile.takes_updates(), "the feed offers the shipped app, which would take its place");
      // A config that still named the shipped link would take the testers' link for it, never the developers'.
      let (running, _) = run_with(&config_with(TESTER_IDENTIFIER, json!({ "schemes": ["artdaddy"] })), production_build);
      assert_eq!(link_schemes(&running), ["artdaddy-test"]);
    }
    // No other build is the testers' app, and every other build asks the feed as it did.
    for (identifier, production_build) in [
      (SHIPPED_IDENTIFIER, true),
      (SHIPPED_IDENTIFIER, false),
      ("com.artdaddy.dev", true),
      ("com.artdaddy.qa.export", true),
      ("com.artdaddy.tester2", true),
    ] {
      let other = resolve(identifier, production_build);
      assert!(other.takes_updates(), "{identifier}");
      assert!(!other.page_script().contains("tester"), "{identifier}");
      assert_ne!(other.sign_in_link(), "artdaddy-test://auth/callback", "{identifier}");
    }
  }

  // ---- The browser sign-in page a build may open (`open_desktop_auth`) ----

  #[test]
  fn the_testers_app_opens_only_the_page_that_is_really_on_its_own_origin() {
    for production_build in [false, true] {
      let tester = resolve(TESTER_IDENTIFIER, production_build);
      for url in [
        "https://artdaddytesters.z29.web.core.windows.net/",
        "https://artdaddytesters.z29.web.core.windows.net/?code_challenge=x&code_challenge_method=S256&state=y&attempt=z",
      ] {
        assert!(tester.may_open_sign_in_page(url), "refused {url}");
      }
      for url in [
        // Another host that begins, or reads, like it.
        "https://artdaddytesters.z29.web.core.windows.net.evil.example/?state=y",
        "https://artdaddytesters.z29.web.core.windows.net@evil.example/?state=y",
        "https://artdaddytesters.z29.web.core.windows.net:x@evil.example/",
        "https://evil.example/https://artdaddytesters.z29.web.core.windows.net/",
        "https://evil.example/?u=https://artdaddytesters.z29.web.core.windows.net/",
        "https://evil.example#https://artdaddytesters.z29.web.core.windows.net/",
        "https://z29.web.core.windows.net/",
        "https://other.z29.web.core.windows.net/",
        "https://x.artdaddytesters.z29.web.core.windows.net/",
        // The right host written so that another program could read another one.
        "https://artdaddytesters.z29.web.core.windows.net\\@evil.example/",
        "https://artdaddytesters.z29.web.core.windows.net\\.evil.example/",
        "https://evil.example@artdaddytesters.z29.web.core.windows.net/",
        "https:\\\\artdaddytesters.z29.web.core.windows.net/",
        "https://artdaddytesters.z29.web.core.windows.net/\n--flag",
        " https://artdaddytesters.z29.web.core.windows.net/",
        // Another scheme or port is another origin.
        "http://artdaddytesters.z29.web.core.windows.net/?state=y",
        "https://artdaddytesters.z29.web.core.windows.net:8443/",
        "ftp://artdaddytesters.z29.web.core.windows.net/",
        // The other builds' pages, and no page at all.
        "https://artdaddy.app/auth?code_challenge=x&state=y",
        "http://127.0.0.1:8790/auth?state=y",
        "http://localhost:5173/auth?state=y",
        "artdaddy-test://auth/callback?code=x&state=y",
        "file:///C:/Windows/System32/calc.exe",
        "javascript:alert(1)",
        "",
      ] {
        assert!(!tester.may_open_sign_in_page(url), "opened {url:?}");
      }
    }
  }

  #[test]
  fn a_sign_in_comes_back_as_the_builds_own_link_never_as_the_other_ones() {
    assert_eq!(resolve(SHIPPED_IDENTIFIER, true).sign_in_link(), "artdaddy://auth/callback");
    for test_build in [resolve(SHIPPED_IDENTIFIER, false), resolve("com.artdaddy.qa.export", true)] {
      assert_eq!(test_build.sign_in_link(), "artdaddy-dev://auth/callback");
    }
  }

  #[test]
  fn the_shipped_app_opens_its_own_sign_in_page_and_nothing_else() {
    let shipped = resolve(SHIPPED_IDENTIFIER, true);
    assert!(shipped.may_open_sign_in_page("https://artdaddy.app/auth?code_challenge=x&state=y"));
    for url in [
      "https://artdaddy.app/auth",
      "https://artdaddy.app/authx?state=y",
      "http://artdaddy.app/auth?state=y",
      "http://127.0.0.1:8790/auth?state=y",
      "http://localhost:5173/auth?state=y",
      "https://artdaddytesters.z29.web.core.windows.net/?state=y",
      "artdaddy-dev://auth/callback?code=x",
    ] {
      assert!(!shipped.may_open_sign_in_page(url), "the shipped app opened {url}");
    }
  }

  #[test]
  fn a_test_build_opens_only_a_sign_in_page_on_this_computer_never_the_shipped_apps() {
    for test_build in [resolve(SHIPPED_IDENTIFIER, false), resolve("com.artdaddy.qa.export", true)] {
      for url in [
        "http://127.0.0.1:8790/auth?code_challenge=x&state=y",
        "http://localhost:8790/auth?state=y",
        "https://127.0.0.1/auth?state=y",
        "http://127.0.0.2:9/x",
        "http://[::1]:8790/auth?state=y",
      ] {
        assert!(test_build.may_open_sign_in_page(url), "refused {url}");
      }
      for url in [
        // The shipped app's page: its code goes to the installed app's link.
        "https://artdaddy.app/auth?code_challenge=x&state=y",
        "https://artdaddy.app/auth?",
        // Not this computer, or not a web page.
        "https://artdaddytesters.z29.web.core.windows.net/?state=y",
        "https://example.com/auth?state=y",
        "http://127.0.0.1.example.com/auth",
        "http://localhost.example.com/auth",
        "http://user@127.0.0.1@example.com/auth",
        "file:///C:/Windows/System32/calc.exe",
        "ms-msdt:/id",
        "artdaddy-dev://auth/callback?code=x&state=y",
        "javascript:alert(1)",
        "",
        "127.0.0.1:8790/auth",
      ] {
        assert!(!test_build.may_open_sign_in_page(url), "opened {url:?}");
      }
    }
  }
}
