//! Which of the shipped app's places a build may use: its data folder (every project, the project list, the speech
//! model) and its saved sign-in (the OS credential store's entry). Only a PRODUCTION build gets them. Every other build
//! is a test build and gets places of its own, so a dev or QA build can never open, change or sign out of the owner's
//! (art-daddy/backlog#465, #442 and #99).
//!
//! A production build is decided from facts of the binary itself, never from a setting someone could forget: the
//! release profile (no debug assertions), serving its own bundled page (`tauri build` turns on tauri's
//! `custom-protocol` feature; `tauri dev` and a plain `cargo build` do not), under the shipped identifier. All three, or
//! it is a test build: `tauri dev` (also with `--release`), `tauri build --debug`, the QA lanes' `cargo build` under
//! their own identifiers, and a release build under any other identifier. No variable picks production.
//!
//! The shipped names come from one branch only, and a test build's names cannot equal them: its folder is another
//! constant, and its credential service is its identifier with `.test-build` on the end, which the shipped one lacks.

use std::path::{Path, PathBuf};

/// The shipped app's identifier (`identity.bundleIdentifier` in src/brand.json).
pub const SHIPPED_IDENTIFIER: &str = "com.artdaddy.app";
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
  #[cfg(test)]
  pub fn is_production(&self) -> bool {
    self.production
  }

  /// The folder whose `auth/refresh-token` holds a sign-in saved to a file (Linux with no credential store), given the
  /// app's config folder. The shipped app keeps it where it always has; a dev build of the shipped identifier shares
  /// that config folder, so every test build keeps its own one level down.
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

#[cfg(test)]
mod tests {
  use super::*;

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
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    let alphabet: Vec<char> = "com.artdaddy.app-QA_ /\\:é".chars().collect();
    for _ in 0..500 {
      seed ^= seed << 13;
      seed ^= seed >> 7;
      seed ^= seed << 17;
      let len = (seed % 24) as usize;
      ids.push((0..len).map(|i| alphabet[((seed >> (i % 48)) as usize + i) % alphabet.len()]).collect());
    }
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
}
