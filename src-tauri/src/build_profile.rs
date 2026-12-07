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
//!   differ at once, and ones added later follow. It also takes the shipped sign-in link scheme out of a test build's
//!   config, so a test build neither registers nor takes that link. On macOS it gives a dev build of the shipped config
//!   a web view store of its own: WKWebView keeps a window's default store by the bundle's identifier, which a
//!   `tauri build --debug` bundle of that config still carries.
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

use std::path::{Path, PathBuf};

/// The shipped app's identifier (`identity.bundleIdentifier` in src/brand.json).
pub const SHIPPED_IDENTIFIER: &str = "com.artdaddy.app";
/// The shipped app's sign-in link scheme: tauri.conf.json `plugins.deep-link`, and the link src/api/desktopAuth.ts takes.
pub const SHIPPED_LINK_SCHEME: &str = "artdaddy";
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
/// The script the page gets before any of its own, `{production}` standing for `true` or `false`. The page reads it in
/// src/platform/buildProfile.ts, whose test runs this very text. A property the page cannot reassign.
const PAGE_SCRIPT: &str =
  r#"try { Object.defineProperty(window, "__ARTDADDY_BUILD__", { value: Object.freeze({ production: {production} }) }); } catch (_) {}"#;

/// Whether this binary is built the way `tauri build` builds the shipped app, its identifier aside.
pub const PRODUCTION_BUILD: bool = !cfg!(debug_assertions) && !tauri::is_dev();

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Profile {
  /// `<OS data folder>/<data_folder>` holds every project and the project list.
  pub data_folder: &'static str,
  /// Older names of `data_folder`, moved into it at startup. A test build has none, so it never moves a folder.
  pub legacy_data_folders: &'static [&'static str],
  /// The OS credential store's service for the saved sign-in.
  pub keychain_service: String,
  production: bool,
}

impl Profile {
  pub fn is_production(&self) -> bool {
    self.production
  }

  /// The folder whose `auth/refresh-token` holds a sign-in saved to a file (Linux with no credential store), given the
  /// app's config folder. The shipped app keeps it where it always has; every test build keeps its own one level down.
  #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
  pub fn token_folder(&self, config_dir: PathBuf) -> PathBuf {
    if self.production {
      config_dir
    } else {
      config_dir.join(TEST_TOKEN_FOLDER)
    }
  }

  /// The browser sidecar's profile folder to hand it (`ARTDADDY_BROWSER_PROFILE_DIR`), given the OS data folder; None
  /// leaves the sidecar's own default, the shipped app's, which on macOS and Linux sits inside its data folder.
  pub fn browser_profiles(&self, data_dir: &Path) -> Option<PathBuf> {
    (!self.production).then(|| data_dir.join(self.data_folder).join("browser-profiles"))
  }

  /// What the page is told before it runs: whether this is the shipped app. Its default server and its browser sign-in
  /// follow it (src/api/config.ts, src/api/desktopAuth.ts).
  pub fn page_script(&self) -> String {
    PAGE_SCRIPT.replace("{production}", if self.production { "true" } else { "false" })
  }
}

/// The places a build under `identifier` may use. `production_build` is [`PRODUCTION_BUILD`] in the app; it is an
/// argument so every kind of build can be checked from one test binary.
pub fn resolve(identifier: &str, production_build: bool) -> Profile {
  if production_build && identifier == SHIPPED_IDENTIFIER {
    return Profile {
      data_folder: DATA_FOLDER,
      legacy_data_folders: LEGACY_DATA_FOLDERS,
      keychain_service: KEYCHAIN_SERVICE.to_string(),
      production: true,
    };
  }
  Profile {
    data_folder: TEST_DATA_FOLDER,
    legacy_data_folders: &[],
    keychain_service: format!("{identifier}{TEST_KEYCHAIN_SUFFIX}"),
    production: false,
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
  drop_shipped_link(&mut config.plugins);
  resolve(&config.identifier, production_build)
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

/// Takes the shipped sign-in link scheme out of the deep-link plugin's desktop schemes. A test build then registers no
/// handler for it (a Windows debug build and every Linux build register their schemes at start) and takes no link of
/// it from its command line. Any other scheme (a lane's own) stays.
fn drop_shipped_link(plugins: &mut tauri::utils::config::PluginConfig) {
  let Some(desktop) = plugins.0.get_mut("deep-link").and_then(|deep_link| deep_link.get_mut("desktop")) else {
    return;
  };
  let protocols: Vec<&mut serde_json::Value> = match desktop {
    serde_json::Value::Array(list) => list.iter_mut().collect(),
    one => vec![one],
  };
  for protocol in protocols {
    if let Some(serde_json::Value::Array(schemes)) = protocol.get_mut("schemes") {
      schemes.retain(|scheme| !scheme.as_str().is_some_and(|s| s.trim().eq_ignore_ascii_case(SHIPPED_LINK_SCHEME)));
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
    assert_eq!(link_schemes(&running), Vec::<String>::new());
    assert_eq!(running["app"]["windows"][0]["dataStoreIdentifier"], json!(TEST_WEB_STORE));
    let mut changed = Vec::new();
    differences(&as_tauri_writes_it(&compiled), &running, "", &mut changed);
    assert_eq!(
      changed,
      ["/app/windows/0/dataStoreIdentifier", "/identifier", "/plugins/deep-link/desktop/schemes"],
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
    for (desktop, kept) in [
      (json!({ "schemes": ["artdaddy"] }), vec![]),
      (json!({ "schemes": ["ArtDaddy", "artdaddy-qa-x"] }), vec!["artdaddy-qa-x"]),
      (json!({ "schemes": [" artdaddy ", "ARTDADDY"] }), vec![]),
      (json!([{ "schemes": ["artdaddy"] }, { "schemes": ["artdaddy-qa-y", "artdaddy"] }]), vec!["artdaddy-qa-y"]),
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
    // The link `isolate` drops is the one the shipped config registers.
    assert_eq!(link_schemes(&shipped_config()), [SHIPPED_LINK_SCHEME]);
    assert_eq!(shipped_config()["identifier"], SHIPPED_IDENTIFIER);
  }
}
