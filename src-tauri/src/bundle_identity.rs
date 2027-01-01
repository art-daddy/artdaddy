//! A debug bundle is never the shipped app (art-daddy/backlog#465). `tauri build --debug` compiles a debug build that
//! serves its own page and then bundles it into an installer, and an installer made from the shipped config installs
//! into the installed app's folder, closes the running app by its process name and takes its `artdaddy://` sign-in
//! link. build.rs reads the config the bundle is made from and refuses to compile such a build while it carries any of
//! the shipped app's names; a dev or QA bundle is made with src-tauri/tauri.dev.conf.json instead. Shared with build.rs
//! (`#[path]`), so it uses nothing but serde_json.

use serde_json::Value;

/// The shipped app's names, as the release config carries them (src/brand.json `identity`; brand.drift.test.ts).
pub const SHIPPED_IDENTIFIER: &str = "com.artdaddy.app";
/// The installer's folder, its uninstall entry, its shortcuts and the macOS `.app` are named after it.
pub const SHIPPED_PRODUCT_NAME: &str = "artdaddy";
/// The executable a bundle carries, unless `mainBinaryName` renames it: cargo's binary, `artdaddy`, like the shipped
/// app's. The Windows installer closes every running process of that name before it installs.
pub const SHIPPED_MAIN_BINARY: &str = "artdaddy";
pub const SHIPPED_LINK_SCHEME: &str = "artdaddy";
/// The testers' app's identifier (build_profile.rs; src-tauri/tauri.tester.conf.json).
pub const TESTER_IDENTIFIER: &str = "com.artdaddy.tester";

/// Tauri's merge of a config patch (tauri.<platform>.conf.json, then `--config`, which reaches cargo as TAURI_CONFIG):
/// RFC 7396, objects merge key by key, null removes, anything else replaces.
pub fn merge(doc: &mut Value, patch: &Value) {
  let Value::Object(patch) = patch else {
    *doc = patch.clone();
    return;
  };
  if !doc.is_object() {
    *doc = Value::Object(Default::default());
  }
  let map = doc.as_object_mut().expect("an object");
  for (key, value) in patch {
    if value.is_null() {
      map.remove(key);
    } else {
      merge(map.entry(key.clone()).or_insert(Value::Null), value);
    }
  }
}

/// Every link scheme the config registers for the desktop.
pub fn link_schemes(config: &Value) -> Vec<String> {
  let desktop = &config["plugins"]["deep-link"]["desktop"];
  let protocols = match desktop {
    Value::Array(list) => list.clone(),
    one => vec![one.clone()],
  };
  protocols
    .iter()
    .flat_map(|p| p["schemes"].as_array().cloned().unwrap_or_default())
    .filter_map(|s| s.as_str().map(str::to_string))
    .collect()
}

/// Whether `name` is `shipped` as an OS that ignores case (Windows, macOS) or drops a name's trailing dots and spaces
/// (Windows) reads it.
fn same(name: &str, shipped: &str) -> bool {
  name.trim().trim_end_matches(['.', ' ']).eq_ignore_ascii_case(shipped)
}

/// The shipped app's names a bundle made from `config` would carry. `cargo_bin` is the binary cargo builds: the
/// bundle's main binary when the config does not rename it, and Tauri's product name when the config names none.
pub fn shipped_names(config: &Value, cargo_bin: &str) -> Vec<String> {
  let mut found = Vec::new();
  if let Some(id) = config["identifier"].as_str() {
    if same(id, SHIPPED_IDENTIFIER) {
      found.push(format!("the identifier {id:?}"));
    }
  }
  let product = config["productName"].as_str().unwrap_or(cargo_bin);
  if same(product, SHIPPED_PRODUCT_NAME) {
    found.push(format!("the product name {product:?}"));
  }
  let binary = config["mainBinaryName"].as_str().unwrap_or(cargo_bin);
  if same(binary, SHIPPED_MAIN_BINARY) {
    found.push(format!("the main binary {binary:?}"));
  }
  for scheme in link_schemes(config) {
    if same(&scheme, SHIPPED_LINK_SCHEME) {
      found.push(format!("the sign-in link {scheme}://"));
    }
  }
  found
}

/// A build under the shipped identifier carries the shipped product name, or it is not compiled. The product name is
/// the identity the desktop lanes read from a Windows executable before they start one unasked (tauri-build writes it
/// into the version resource; e2e/desktop/webdriver.mjs `pickTestBuild`): a test build's name (`artdaddy-dev`,
/// `artdaddy-qa-<lane>`) compiled under the shipped identifier would be started as a test build and, built for
/// release, run as the shipped app with the installed app's folders and saved sign-in.
pub fn product_name_mismatch(config: &Value, cargo_bin: &str) -> Option<String> {
  let id = config["identifier"].as_str()?;
  let product = config["productName"].as_str().unwrap_or(cargo_bin);
  (same(id, SHIPPED_IDENTIFIER) && !same(product, SHIPPED_PRODUCT_NAME)).then(|| {
    format!(
      "this build would carry the product name {product:?} under the shipped identifier {id:?}: the desktop lanes \
       would take it for a test build by that name, and a release build of it is the shipped app. Give a test build \
       its own identifier too (src-tauri/tauri.dev.conf.json, or a lane's TAURI_CONFIG) (art-daddy/backlog#465)"
    )
  })
}

/// The testers' app is installed beside the shipped one, from a release build, so it carries none of the shipped app's
/// names, or it is not compiled: with one of them its installer would install over the shipped app, close it or take its
/// sign-in link.
pub fn tester_with_shipped_names(config: &Value, cargo_bin: &str) -> Option<String> {
  let id = config["identifier"].as_str()?;
  let names = shipped_names(config, cargo_bin);
  (same(id, TESTER_IDENTIFIER) && !names.is_empty()).then(|| {
    format!(
      "this build of the testers' app ({id:?}) would carry the shipped app's names ({}). Make it with the whole tester \
       overlay: npx tauri build --config src-tauri/tauri.tester.conf.json",
      names.join(", ")
    )
  })
}

/// Why a build must not be compiled, or None. In any profile, one whose product name is not the shipped app's under the
/// shipped identifier ([`product_name_mismatch`]), and the testers' app with any of the shipped app's names
/// ([`tester_with_shipped_names`]). And a debug build serving its own page with any of the shipped app's names:
/// `profile` is cargo's PROFILE and `tauri_dev` is tauri's `dev` (DEP_TAURI_DEV), and `"debug"` with `"false"` is what
/// only `tauri build --debug` makes. `tauri dev` and a plain `cargo build` load their page from the dev server and make
/// no installer; a release build is the release.
pub fn refusal(profile: &str, tauri_dev: &str, config: &Value, cargo_bin: &str) -> Option<String> {
  if let Some(why) = product_name_mismatch(config, cargo_bin).or_else(|| tester_with_shipped_names(config, cargo_bin)) {
    return Some(why);
  }
  if profile != "debug" || tauri_dev != "false" {
    return None;
  }
  let names = shipped_names(config, cargo_bin);
  (!names.is_empty()).then(|| {
    format!(
      "this debug build would be bundled with the shipped app's names ({}): its installer would install over the \
       installed ArtDaddy, close it and take its sign-in link. Make a debug or QA bundle with the dev overlay: \
       npx tauri build --debug --config src-tauri/tauri.dev.conf.json (art-daddy/backlog#465)",
      names.join(", ")
    )
  })
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn file(name: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(name);
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{name}: {e}"))).unwrap()
  }

  /// The config `tauri build` bundles on `platform`: tauri.conf.json, the platform's file when there is one, then each
  /// `--config` in order.
  fn bundled(platform: &str, overlays: &[Value]) -> Value {
    let mut config = file("tauri.conf.json");
    let platform_file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("tauri.{platform}.conf.json"));
    if platform_file.exists() {
      merge(&mut config, &file(&format!("tauri.{platform}.conf.json")));
    }
    for overlay in overlays {
      merge(&mut config, overlay);
    }
    config
  }

  const PLATFORMS: [&str; 3] = ["windows", "macos", "linux"];

  #[test]
  fn the_release_config_is_the_shipped_app_on_every_platform() {
    for platform in PLATFORMS {
      let config = bundled(platform, &[]);
      assert_eq!(config["identifier"], "com.artdaddy.app", "{platform}");
      assert_eq!(config["productName"], "artdaddy", "{platform}");
      assert!(config.get("mainBinaryName").is_none(), "{platform}: the release must keep cargo's binary name");
      assert_eq!(link_schemes(&config), ["artdaddy"], "{platform}");
      assert_eq!(shipped_names(&config, "artdaddy").len(), 4, "{platform}: {:?}", shipped_names(&config, "artdaddy"));
      // `tauri build` (release) is the release, whatever it carries.
      assert_eq!(refusal("release", "false", &config, "artdaddy"), None);
    }
  }

  #[test]
  fn a_bundle_made_with_the_dev_overlay_carries_none_of_the_shipped_names() {
    for platform in PLATFORMS {
      let config = bundled(platform, &[file("tauri.dev.conf.json")]);
      assert_eq!(shipped_names(&config, "artdaddy"), Vec::<String>::new(), "{platform}");
      assert_eq!(config["bundle"]["createUpdaterArtifacts"], false, "{platform}: a dev bundle is never update-signed");
      assert_eq!(refusal("debug", "false", &config, "artdaddy"), None, "{platform}");
      // What every bundling step keeps from the release config, the overlay leaves alone.
      let release = bundled(platform, &[]);
      for kept in ["version", "build", "app"] {
        assert_eq!(config[kept], release[kept], "{platform}: the overlay changed {kept}");
      }
      assert_eq!(config["bundle"]["externalBin"], release["bundle"]["externalBin"], "{platform}");
      assert_eq!(config["bundle"]["resources"], release["bundle"]["resources"], "{platform}");
      assert_eq!(config["plugins"]["updater"], release["plugins"]["updater"], "{platform}");
    }
  }

  #[test]
  fn a_bundle_made_with_the_tester_overlay_carries_none_of_the_shipped_names_and_no_update_feed() {
    for platform in PLATFORMS {
      let config = bundled(platform, &[file("tauri.tester.conf.json")]);
      assert_eq!(config["identifier"], TESTER_IDENTIFIER, "{platform}");
      assert_eq!(shipped_names(&config, "artdaddy"), Vec::<String>::new(), "{platform}");
      assert_eq!(config["bundle"]["createUpdaterArtifacts"], false, "{platform}: a tester bundle is never update-signed");
      assert_eq!(config["plugins"]["updater"]["endpoints"], json!([]), "{platform}: it has a feed to ask");
      for (profile, dev) in [("release", "false"), ("release", "true"), ("debug", "false"), ("debug", "true")] {
        assert_eq!(refusal(profile, dev, &config, "artdaddy"), None, "{platform} {profile} {dev}");
      }
      // Everything else is the release's, the window's title aside.
      let release = bundled(platform, &[]);
      for kept in ["version", "build"] {
        assert_eq!(config[kept], release[kept], "{platform}: the overlay changed {kept}");
      }
      let mut window = config["app"]["windows"][0].clone();
      assert_eq!(window["title"], "ArtDaddy Test", "{platform}");
      window["title"] = release["app"]["windows"][0]["title"].clone();
      assert_eq!(json!([window]), release["app"]["windows"], "{platform}: the overlay changed the window");
      assert_eq!(config["app"]["security"], release["app"]["security"], "{platform}");
      for kept in ["externalBin", "resources", "targets", "icon"] {
        assert_eq!(config["bundle"][kept], release["bundle"][kept], "{platform}: the overlay changed {kept}");
      }
    }
  }

  #[test]
  fn the_testers_app_is_never_compiled_with_a_shipped_name() {
    // Each of these installers would install over the shipped app, close it or take its sign-in link.
    for (left_out, expected) in [("productName", "product name"), ("mainBinaryName", "main binary"), ("plugins", "artdaddy://")] {
      let mut overlay = file("tauri.tester.conf.json");
      overlay.as_object_mut().unwrap().remove(left_out).unwrap_or_else(|| panic!("the overlay has no {left_out}"));
      for (profile, dev) in [("release", "false"), ("debug", "false"), ("debug", "true")] {
        let why = refusal(profile, dev, &bundled("windows", &[overlay.clone()]), "artdaddy")
          .unwrap_or_else(|| panic!("compiled without {left_out} ({profile}, tauri dev {dev})"));
        assert!(why.contains(expected), "{left_out}: {why}");
      }
    }
  }

  #[test]
  fn tauri_build_debug_of_the_shipped_config_is_refused_and_says_how_to_bundle() {
    for platform in PLATFORMS {
      let why = refusal("debug", "false", &bundled(platform, &[]), "artdaddy").expect("refused");
      for name in ["\"com.artdaddy.app\"", "product name", "main binary", "artdaddy://", "tauri.dev.conf.json"] {
        assert!(why.contains(name), "{platform}: {why}");
      }
    }
  }

  #[test]
  fn a_lane_identity_alone_is_not_enough_for_a_debug_bundle() {
    // What the lanes' TAURI_CONFIG changes (e2e/desktop/*/app.mjs): the identifier and the link. Its installer would
    // still install into the shipped app's folder and close the running app by its binary's name.
    let lane = json!({ "identifier": "com.artdaddy.qa.export", "plugins": { "deep-link": { "desktop": { "schemes": ["artdaddy-qa-export"] } } } });
    let names = shipped_names(&bundled("windows", &[lane.clone()]), "artdaddy");
    assert_eq!(names, ["the product name \"artdaddy\"", "the main binary \"artdaddy\""]);
    assert!(refusal("debug", "false", &bundled("windows", &[lane]), "artdaddy").is_some());
  }

  #[test]
  fn of_the_shipped_config_only_a_debug_build_serving_its_own_page_is_refused() {
    let shipped = bundled("windows", &[]);
    // `tauri dev`, `cargo build`, `cargo test`: the page comes from the dev server and nothing is bundled.
    assert_eq!(refusal("debug", "true", &shipped, "artdaddy"), None);
    // `tauri build`, `tauri dev --release`, `cargo test --release --features tauri/custom-protocol`.
    assert_eq!(refusal("release", "false", &shipped, "artdaddy"), None);
    assert_eq!(refusal("release", "true", &shipped, "artdaddy"), None);
    assert!(refusal("debug", "false", &shipped, "artdaddy").is_some());
  }

  #[test]
  fn the_shipped_names_are_found_however_a_config_spells_them() {
    for (patch, expected) in [
      (json!({ "identifier": "COM.ARTDADDY.APP" }), "the identifier"),
      (json!({ "identifier": " com.artdaddy.app. " }), "the identifier"),
      (json!({ "productName": "ArtDaddy" }), "the product name"),
      (json!({ "mainBinaryName": "ARTDADDY " }), "the main binary"),
      (json!({ "plugins": { "deep-link": { "desktop": [{ "schemes": ["x-dev"] }, { "schemes": ["ArtDaddy"] }] } } }), "sign-in link"),
    ] {
      let mut config = file("tauri.dev.conf.json");
      merge(&mut config, &patch);
      let names = shipped_names(&config, "artdaddy");
      assert!(names.iter().any(|n| n.contains(expected)), "{patch}: {names:?}");
    }
    // A config that names no product or binary falls back to cargo's binary, the shipped one.
    assert_eq!(shipped_names(&json!({}), "artdaddy").len(), 2);
    assert_eq!(shipped_names(&json!({}), "artdaddy-dev"), Vec::<String>::new());
  }

  #[test]
  fn the_shipped_identifier_is_never_compiled_with_a_test_product_name() {
    // The desktop lanes start a Windows build unasked by the product name compiled into it (webdriver.mjs pickTestBuild).
    for product in ["artdaddy-dev", "artdaddy-qa-timing", "ArtDaddy Studio"] {
      let config = bundled("windows", &[json!({ "productName": product })]);
      for (profile, dev) in [("release", "false"), ("release", "true"), ("debug", "false"), ("debug", "true")] {
        let why = refusal(profile, dev, &config, "artdaddy")
          .unwrap_or_else(|| panic!("{product:?} under the shipped identifier was compiled ({profile}, tauri dev {dev})"));
        assert!(why.contains(product) && why.contains("com.artdaddy.app"), "{why}");
      }
    }
    // However the identifier is spelled; and a config that names no product is cargo's, the shipped one.
    let spelled = bundled("windows", &[json!({ "identifier": "COM.ArtDaddy.App.", "productName": "artdaddy-dev" })]);
    assert!(refusal("release", "false", &spelled, "artdaddy").is_some());
    assert_eq!(refusal("release", "false", &json!({ "identifier": "com.artdaddy.app" }), "artdaddy"), None);
    // The release itself, the dev overlay and a QA lane's identity are compiled.
    assert_eq!(refusal("release", "false", &bundled("windows", &[]), "artdaddy"), None);
    assert_eq!(refusal("release", "false", &bundled("windows", &[file("tauri.dev.conf.json")]), "artdaddy"), None);
    let qa = json!({ "identifier": "com.artdaddy.qa.timing", "productName": "artdaddy-qa-timing" });
    for (profile, dev) in [("release", "false"), ("debug", "true"), ("debug", "false")] {
      let config = bundled("windows", &[qa.clone()]);
      let names = shipped_names(&config, "artdaddy");
      // A QA lane's debug bundle still carries cargo's binary and the shipped link, so that one stays refused.
      assert_eq!(refusal(profile, dev, &config, "artdaddy").is_some(), profile == "debug" && dev == "false", "{profile} {dev}: {names:?}");
    }
  }

  #[test]
  fn merge_is_tauris() {
    let mut doc = json!({ "a": { "b": 1, "c": [1, 2] }, "d": "x" });
    merge(&mut doc, &json!({ "a": { "c": [3], "e": null }, "d": null, "f": { "g": true } }));
    assert_eq!(doc, json!({ "a": { "b": 1, "c": [3] }, "f": { "g": true } }));
  }
}
