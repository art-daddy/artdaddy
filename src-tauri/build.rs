// The pure checks of what may be compiled; their tests run with the app's (`cargo test bundle_identity`).
#[path = "src/bundle_identity.rs"]
#[allow(dead_code)]
mod bundle_identity;

fn main() {
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
    cc::Build::new()
      .file("src/macos_quit.m")
      .file("src/macos_activity.m")
      .flag("-fobjc-arc")
      .compile("artdaddy_macos_quit");
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rerun-if-changed=src/macos_quit.m");
    println!("cargo:rerun-if-changed=src/macos_activity.m");
  }
  refuse_what_must_not_be_compiled();
  tauri_build::build()
}

/// `tauri build --debug` must not make an installer of the shipped app, and no build may carry another product name
/// under the shipped identifier (bundle_identity.rs `refusal`). The config is read as tauri_build reads it, which also
/// tells cargo to run this again when it changes.
fn refuse_what_must_not_be_compiled() {
  let var = |name: &str| std::env::var(name).unwrap_or_default();
  let read = |path: &str| -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    Some(serde_json::from_str(&text).unwrap_or_else(|e| panic!("{path}: {e}")))
  };
  let (profile, tauri_dev) = (var("PROFILE"), var("DEP_TAURI_DEV"));
  let mut config = read("tauri.conf.json").expect("tauri.conf.json");
  if let Some(platform) = read(&format!("tauri.{}.conf.json", var("CARGO_CFG_TARGET_OS"))) {
    bundle_identity::merge(&mut config, &platform);
  }
  if let Ok(patch) = std::env::var("TAURI_CONFIG") {
    let patch = serde_json::from_str(&patch).unwrap_or_else(|e| panic!("TAURI_CONFIG: {e}"));
    bundle_identity::merge(&mut config, &patch);
  }
  if let Some(why) = bundle_identity::refusal(&profile, &tauri_dev, &config, &var("CARGO_PKG_NAME")) {
    panic!("{why}");
  }
}
