// The one place the app's names live. Two groups, and the split is the point.
//
//   BRAND    — what people read. Change any of it freely; nothing on disk moves.
//   IDENTITY — what the OS, the updater and existing installs match on. Changing
//              one of these is a migration, not a rename.
//
// Static files can't import this module (tauri.conf.json, index.html, Cargo.toml,
// package.json, capabilities/default.json are read by tools that run before any
// bundler). They carry copies, and `brand.drift.test.ts` fails if a copy disagrees
// — without that guard this file would be decorative the first time someone edits
// a config directly.
import brand from "./brand.json";

export const BRAND = brand.brand;

/** Frozen names. Each one has a cost written next to it; pay it deliberately.
 *
 *  - `bundleIdentifier` — how Windows and macOS decide "same app?". Still
 *    `com.artdaddy.app` on purpose: changing it strands every install that can
 *    currently auto-update, and they would need a manual reinstall, forever.
 *    It is invisible to users, so there is nothing to gain by touching it.
 *  - `dataFolder` — `<appData>/<dataFolder>` holds every project of the shipped
 *    app. Renaming it hides people's work unless `legacyDataFolders` carries the
 *    old name and the startup migration moves it (src-tauri/src/lib.rs).
 *  - `legacyDataFolders` — every name this app has ever stored data under, oldest
 *    last. Only ever append; dropping an entry orphans whoever is still on it.
 *  - `testDataFolder` — `<appData>/<testDataFolder>` holds the projects of every
 *    other build: dev builds and the QA lanes' builds, under any identifier. Only
 *    a production build of the shipped app uses `dataFolder`
 *    (src-tauri/src/build_profile.rs), so a test build never opens, changes or
 *    signs out of the owner's.
 *  - `linkScheme` — the sign-in link the browser hands back to the shipped app
 *    (`artdaddy://auth/callback`, src/api/desktopAuth.ts). Installers register it;
 *    the sign-in page on artdaddy.app sends every code to it.
 *  - `devBuild` — the names every other build carries instead: a dev or QA bundle
 *    is made with them (src-tauri/tauri.dev.conf.json), so its installer never
 *    installs over, closes or takes the link of the installed app, and a dev
 *    build signs in through `devBuild.linkScheme` (art-daddy/backlog#465).
 *  - `testerBuild` — the names of the testers' app: a release build made with
 *    src-tauri/tauri.tester.conf.json and installed beside the shipped app. Its
 *    installers, its data, its sign-in link and its entry in an agent's settings
 *    are all found by these names.
 *  - `legacyProductNames` — every `productName` this app has been INSTALLED under.
 *    Windows NSIS keys its uninstall entry and install directory by product name,
 *    not by `bundleIdentifier`, so a rename installs a SECOND copy unless the
 *    installer uninstalls the old one first (src-tauri/installer-hooks.nsh).
 *    Only ever append.
 *  - `sidecarPrefix` — must equal the filename prefix actually staged in
 *    src-tauri/binaries. A mismatch fails at runtime, not at build.
 *  - `envPrefix` — dev/CI overrides (`*_DATA_DIR`) and the deployed server's
 *    variables share it. Deliberately still `ARTDADDY`: renaming it is a production
 *    deploy change, not a client rebrand.
 */
export const IDENTITY = brand.identity;

/** Extension for an exported project bundle, e.g. `My Reel.artdaddy.zip`. */
export const PACKAGE_EXT = `${BRAND.packageInfix}.zip`;
