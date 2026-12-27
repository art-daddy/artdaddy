// Minimal W3C WebDriver client for the Tauri desktop lane.
//
// WebdriverIO cannot be installed on this machine (registry.npmjs.org fails the TLS handshake
// and its tree is not in the npm cache), but nothing here needs it: `tauri-driver` is a plain
// W3C WebDriver server, and `fetch` is enough to speak it. The Actions API below is REAL pointer
// input delivered to the app window only — unlike synthetic OS-level mouse events, it cannot
// land in another application if the app loses focus.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(here, "..", "..");
const BASE = "http://127.0.0.1:4444";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The app's MCP port (src-tauri/src/mcp.rs DEFAULT_PORT). */
export const MCP_PORT = 19787;

function portTaken(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** Whether something already listens on the MCP port. Only one app can hold it, so a lane that talks MCP checks this
 *  BEFORE it launches its app: if another ArtDaddy (an installed one) holds the port, every call would reach that
 *  app and its projects, never the one under test. */
export function mcpPortTaken(port = MCP_PORT) {
  return portTaken(port);
}

/** The executables the app is built as, from the configs that name them: cargo's (`shipped`, which the shipped config
 *  keeps) and the dev overlay's (`dev`, src-tauri/tauri.dev.conf.json). */
function binaryNames() {
  const ext = process.platform === "win32" ? ".exe" : "";
  const nameIn = (file) => {
    const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", file), "utf8"));
    return `${conf.mainBinaryName || conf.productName}${ext}`;
  };
  return { shipped: nameIn("tauri.conf.json"), dev: nameIn("tauri.dev.conf.json") };
}

/** What each file was compiled as, read from the file and never by starting it (art-daddy/backlog#465). On Windows, the
 *  product name tauri-build writes into an executable's version resource from the config's `productName` (ProductName;
 *  a rename or a link leaves it as it is). build.rs compiles no other product name under the shipped identifier
 *  (src-tauri/src/bundle_identity.rs), so a test build's product name comes with a test identifier. In a macOS app, its
 *  Info.plist's bundle identifier. Null for a file that carries neither: a plain binary elsewhere, or no executable at
 *  all. */
export function compiledIdentities(files) {
  const found = new Map(files.map((file) => [file, null]));
  if (process.platform === "win32" && files.length) {
    // `|` cannot appear in a Windows path, so the list needs no parsing that could fold it into one item.
    const list = Buffer.from(files.join("|"), "utf8").toString("base64");
    const script = [
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
      `$files = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${list}')).Split('|')`,
      "$names = @(foreach ($f in $files) { try { [string][Diagnostics.FileVersionInfo]::GetVersionInfo($f).ProductName } catch { '' } })",
      "ConvertTo-Json -InputObject $names -Compress",
    ].join("; ");
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
    let names = [];
    try {
      names = r.status === 0 ? [JSON.parse(r.stdout)].flat() : [];
    } catch {
      names = [];
    }
    files.forEach((file, i) => {
      if (typeof names[i] === "string" && names[i].trim()) found.set(file, { kind: "product name", value: names[i] });
    });
  }
  if (process.platform === "darwin") {
    for (const file of files) {
      const app = /^(.*?\.app)(?:\/|$)/.exec(file)?.[1];
      const plist = app && path.join(app, "Contents", "Info.plist");
      const id = plist && existsSync(plist)
        ? /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(readFileSync(plist, "utf8"))?.[1]
        : undefined;
      if (id) found.set(file, { kind: "bundle identifier", value: id });
    }
  }
  return found;
}

/** A test build's compiled identity: the dev overlay's (product name and identifier in src/brand.json
 *  `identity.devBuild`) or a QA lane's (`<productName>-qa-<lane>`, `com.artdaddy.qa.<lane>`). Never the shipped app's. */
function isTestIdentity(id) {
  if (!id) return false;
  const { brand, identity: names } = JSON.parse(readFileSync(path.join(root, "src", "brand.json"), "utf8"));
  if (id.kind === "product name") {
    const qa = `${brand.productName}-qa-`;
    return id.value === names.devBuild.productName || (id.value.startsWith(qa) && id.value.length > qa.length);
  }
  const qa = `${names.bundleIdentifier.split(".").slice(0, 2).join(".")}.qa.`;
  return id.value === names.devBuild.bundleIdentifier || (id.value.startsWith(qa) && id.value.length > qa.length);
}

const samePath = (a, b) =>
  process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

/** The build in `target` a lane may start without being told which: the newest test build, verified (art-daddy/backlog#465).
 *  Each candidate is followed through every junction and symbolic link, on its folders and on the file, and judged by
 *  where it really is and by the identity compiled into it, never by its name. A release build under the shipped name
 *  can be the shipped app itself, which keeps the installed app's folders and saved sign-in, so it is never started;
 *  nor is a build whose compiled identity is not a test build's, or cannot be read. Only ARTDADDY_APP_BINARY names a
 *  build to start regardless. `names` narrows the candidates to `shipped` (cargo's name) and/or `dev` (the overlay's);
 *  `identities` reads compiled identities (compiledIdentities). Returns the real path picked and every refusal. */
export function pickTestBuild({
  target = path.join(root, "src-tauri", "target"),
  names = ["shipped", "dev"],
  identities = compiledIdentities,
} = {}) {
  const exe = binaryNames();
  const candidates = [];
  if (names.includes("dev")) candidates.push(path.join(target, "debug", exe.dev), path.join(target, "release", exe.dev));
  // A release build under the shipped name is refused below; it is a candidate so that the refusal names it.
  if (names.includes("shipped")) candidates.push(path.join(target, "debug", exe.shipped), path.join(target, "release", exe.shipped));
  const refused = [];
  const found = [];
  for (const candidate of candidates) {
    let real;
    try {
      real = realpathSync.native(candidate);
    } catch {
      continue; // nothing there, or a link to nothing
    }
    const via = samePath(real, candidate) ? null : real;
    if (!statSync(real).isFile()) {
      refused.push({ candidate, via, why: "it is not a file" });
    } else if (
      path.basename(path.dirname(real)).toLowerCase() === "release" &&
      path.basename(real).toLowerCase() === exe.shipped.toLowerCase()
    ) {
      refused.push({ candidate, via, why: "a release build under the shipped name, which can be the shipped app itself" });
    } else {
      found.push({ candidate, via, real });
    }
  }
  const read = found.length ? identities(found.map((f) => f.real)) : new Map();
  const verified = [];
  for (const f of found) {
    const id = read.get(f.real) ?? null;
    if (isTestIdentity(id)) verified.push(f);
    else
      refused.push({
        candidate: f.candidate,
        via: f.via,
        why: id
          ? `its compiled ${id.kind} is "${id.value}", not a test build's`
          : "it carries no compiled identity to verify (no version resource, or no app bundle around it)",
      });
  }
  verified.sort((a, b) => statSync(b.real).mtimeMs - statSync(a.real).mtimeMs);
  return { picked: verified[0]?.real ?? null, refused };
}

/** What to say when no test build was picked: how to make one, how to name one, and each build left out and why. */
export function noTestBuild(refused = []) {
  return [
    "no verified test build of the app to start, so none was started.",
    "  Build one under the dev identity:  npx tauri dev --config src-tauri/tauri.dev.conf.json  (stop it once the window opens)",
    "    or a dev bundle:  npx tauri build --debug --config src-tauri/tauri.dev.conf.json",
    "  Or name a build that runs under an identity of its own:  ARTDADDY_APP_BINARY=<path to it>",
    ...refused.map((r) => `  Not started: ${r.candidate}${r.via ? ` (really ${r.via})` : ""}: ${r.why}.`),
  ].join("\n");
}

export function appBinary() {
  const explicit = process.env.ARTDADDY_APP_BINARY;
  if (explicit) return explicit;
  // Take the name from the config that produced the binary. Hardcoding it meant the product
  // rename left `app.exe` behind in target/debug, and every desktop lane went on driving that
  // stale build -- passing, against code that was days old. The lanes' own process lookups
  // (appProcessName) expect cargo's name, so the dev overlay's builds are left to wdio.conf.mjs.
  const { picked, refused } = pickTestBuild({ names: ["shipped"] });
  if (picked) return picked;
  throw new Error(noTestBuild(refused));
}

/** The app's OS process name (no extension) — what Get-Process answers to. The helper scripts
 *  defaulted to "app", so every OS-level lane silently found no window after the rename. */
export function appProcessName() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  return conf.mainBinaryName || conf.productName;
}

/** The app's names, from brand.json for the same reason as the binary name: every desktop lane had `APPDATA/Akaru/projects`
 *  frozen in, which is the LEGACY folder. The reads got ENOENT and the cleanups deleted nothing, quietly littering the real
 *  root. src-tauri/src/build_profile.rs carries the same names (brand.drift.test.ts holds them together). */
function identity() {
  return JSON.parse(readFileSync(path.join(root, "src", "brand.json"), "utf8")).identity;
}

/** The OS folder apps keep their data in, as Tauri's `dataDir()` finds it: %APPDATA% on Windows, ~/Library/Application
 *  Support on macOS, $XDG_DATA_HOME or ~/.local/share on Linux. */
export function appDataBase() {
  const base =
    process.platform === "win32"
      ? process.env.APPDATA
      : process.platform === "darwin"
        ? process.env.HOME && path.join(process.env.HOME, "Library", "Application Support")
        : process.env.XDG_DATA_HOME || (process.env.HOME && path.join(process.env.HOME, ".local", "share"));
  if (!base) throw new Error("no app data folder: APPDATA (Windows) or HOME is not set");
  return base;
}

/** The same folder for this user's account, whatever the environment says: a test may point APPDATA or HOME elsewhere,
 *  and on Windows the real app ignores APPDATA and asks the OS. */
function accountDataBase() {
  let home;
  try {
    home = os.userInfo().homedir;
  } catch {
    return null;
  }
  if (!home) return null;
  if (process.platform === "win32") return path.join(home, "AppData", "Roaming");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support");
  return path.join(home, ".local", "share");
}

/** The shipped app's data folders: the owner's projects, project list and speech model, under its current name and every
 *  older one. Only a production build uses them (build_profile.rs); a lane may READ them to compare before and after,
 *  and refuseOwnerData stops anything else. */
export function ownerDataRoots() {
  const { dataFolder, legacyDataFolders } = identity();
  const bases = [...new Set([appDataBase(), accountDataBase()].filter(Boolean))];
  return bases.flatMap((base) => [dataFolder, ...legacyDataFolders].map((folder) => path.join(base, folder)));
}

/** `p` resolved, through any symlink or junction as far as it exists, with case folded where the file system ignores it. */
function comparable(p) {
  let head = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      head = realpathSync.native(head);
      break;
    } catch {
      const parent = path.dirname(head);
      if (parent === head) break;
      rest.unshift(path.basename(head));
      head = parent;
    }
  }
  const full = path.join(head, ...rest);
  return process.platform === "linux" ? full : full.toLowerCase();
}

/** Whether `inner` is `outer` or inside it (both comparable). */
function within(inner, outer) {
  const rel = path.relative(outer, inner);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Throws when `p` is one of the owner's data folders, is inside one, or holds one (a recursive delete of it would reach
 *  his projects): a lane that would touch them stops before it does (art-daddy/backlog#465). Returns `p`. */
export function refuseOwnerData(p, what = "a lane's path") {
  const target = comparable(p);
  for (const owner of ownerDataRoots()) {
    const theirs = comparable(owner);
    if (within(target, theirs) || within(theirs, target))
      throw new Error(
        `refused: ${what} ${p} would touch ${owner}, the shipped app's data folder (the owner's projects). A lane runs a ` +
          `test build, which keeps its data in ${identity().testDataFolder} (art-daddy/backlog#465).`,
      );
  }
  return p;
}

/** Where every test build keeps its data: a dev build, a QA lane's build, any build but a production build of the shipped
 *  app (`identity.testDataFolder`; build_profile.rs). */
export function testDataRoot() {
  return refuseOwnerData(path.join(appDataBase(), identity().testDataFolder), "the test builds' data folder");
}

/** A path in the test builds' data folder, checked whole, through every link on the way, so a folder in it that is a
 *  link or junction into the owner's data cannot carry a lane there (art-daddy/backlog#465). */
export function testDataPath(...segments) {
  return refuseOwnerData(path.join(testDataRoot(), ...segments), `the test builds' ${segments.join("/")}`);
}

/** Where the app under test keeps its projects (the project list `projects.json` sits beside this folder). Every lane
 *  builds or drives a test build, so this is the test builds' folder, never the owner's, checked whole: a `projects`
 *  that is a junction into the owner's folder would otherwise hand a lane's sweep his projects. */
export function projectsRoot() {
  return testDataPath("projects");
}

/** The shipped app's projects folder, for a lane that runs a PRODUCTION build (scripts/qa/linuxNative.mjs, the release
 *  candidate in XDG folders of its own), and only when its data folder is a throwaway one under a temp folder (the OS's,
 *  /tmp, or the CI runner's): anywhere else it is the owner's, and this throws. */
export function productionProjectsRoot() {
  const base = appDataBase();
  const temps = [os.tmpdir(), process.platform === "win32" ? null : "/tmp", process.env.RUNNER_TEMP]
    .filter(Boolean)
    .map(comparable);
  const here = comparable(base);
  if (!temps.some((temp) => here !== temp && within(here, temp)))
    throw new Error(
      `refused: a production build's projects under ${base} are the owner's; a lane may run one only with its data ` +
        `folder under a temp folder (art-daddy/backlog#465)`,
    );
  return path.join(base, identity().dataFolder, "projects");
}

async function call(method, url, body, timeoutMs) {
  const res = await fetch(BASE + url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${method} ${url} -> non-JSON ${res.status}: ${text.slice(0, 300)}`);
  }
  if (json.value?.error) {
    throw new Error(`${method} ${url} -> ${json.value.error}: ${json.value.message?.slice(0, 300)}`);
  }
  return json.value;
}

/** Stops a process and everything it started (Windows does not stop a killed process's children). */
function stopTree(proc) {
  if (proc.exitCode !== null || !proc.pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  else proc.kill("SIGKILL");
}

/** Starts tauri-driver (4444), which runs the Edge WebDriver (4445) as its child, and waits until it answers.
 *
 *  Lanes run back to back (the nightly timing run) met two failures here: killing tauri-driver alone left that child
 *  running and holding 4445, and a pair started while the previous one was still letting go of its ports found the
 *  new Edge WebDriver unable to bind ("Only one usage of each socket address") and tauri-driver never answering. So
 *  `driver.kill()` stops the whole tree on Windows, a start waits for both ports, and a pair that does not answer
 *  within 30 s is stopped and started again (three tries). */
export async function startDriver() {
  const native = process.env.MSEDGEDRIVER || "msedgedriver";
  for (let attempt = 1; attempt <= 3; attempt++) {
    for (let i = 0; i < 80 && ((await portTaken(4444)) || (await portTaken(4445))); i++) await sleep(250);
    const proc = spawn("tauri-driver", ["--native-driver", native], { stdio: ["ignore", "pipe", "pipe"] });
    proc.stderr.on("data", (d) => process.stderr.write(`[tauri-driver] ${d}`));
    if (process.platform === "win32") {
      const killOne = proc.kill.bind(proc);
      proc.kill = (signal) => {
        stopTree(proc);
        return killOne(signal);
      };
    }
    // Poll the status endpoint rather than sleeping a fixed time.
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        await call("GET", "/status", undefined, 3_000);
        return proc;
      } catch {
        await sleep(250);
      }
    }
    proc.kill();
    process.stderr.write(`[tauri-driver] did not answer on 4444 (try ${attempt} of 3)\n`);
    await sleep(1_000);
  }
  throw new Error("tauri-driver did not come up on 4444");
}

/** The WebView2 debugging port to ATTACH through instead of letting the Edge WebDriver start the app (see
 *  launchForAttach); 0 when unset, the usual way. */
export const ATTACH_PORT = Number(process.env.ARTDADDY_WEBVIEW2_DEBUG_PORT || 0);

/** The switches the Edge WebDriver starts the app's WebView2 with (read from its browser process, msedgedriver 158),
 *  so an app started for attach on a normal machine runs as one the driver starts: the budgets were timed on those. */
const DRIVER_SWITCHES = [
  "--allow-pre-commit-input",
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-client-side-phishing-detection",
  "--disable-default-apps",
  "--disable-hang-monitor",
  "--disable-popup-blocking",
  "--disable-prompt-on-repost",
  "--disable-sync",
  "--enable-automation",
  "--enable-logging",
  "--log-level=0",
  "--no-first-run",
  "--no-service-autorun",
  "--password-store=basic",
  "--test-type=webdriver",
  "--use-mock-keychain",
];
const DRIVER_DISABLED_FEATURES = ["IgnoreDuplicateNavs", "Prewarm"];

/** The WebView2 arguments for an app started for attach: the app's own (tauri.conf.json; whatever sets arguments
 *  replaces them), the Edge WebDriver's, and the debugging port. */
export function attachBrowserArgs(port = ATTACH_PORT) {
  const own = ownBrowserArgs();
  const ownDisabled = own.find((a) => a.startsWith("--disable-features="))?.slice("--disable-features=".length);
  const disabled = [...(ownDisabled ? ownDisabled.split(",") : []), ...DRIVER_DISABLED_FEATURES];
  return [
    ...own.filter((a) => !a.startsWith("--disable-features=")),
    `--disable-features=${disabled.join(",")}`,
    ...DRIVER_SWITCHES,
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
  ].join(" ");
}

/** The arguments for an ELEVATED machine, which takes them only from HKLM policy (the desktop-e2e job in ci.yml sets
 *  this): the app's own and the debugging port. On GitHub's runner WebView2 ignored the whole policy value once it was
 *  longer than about 250 characters (246 applied, 271 did not), so the driver's switches do not fit in it. */
export function policyBrowserArgs(port = ATTACH_PORT) {
  return [...ownBrowserArgs(), `--remote-debugging-port=${port}`, "--remote-allow-origins=*"].join(" ");
}

function ownBrowserArgs() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  return ((conf.app?.windows ?? []).map((w) => w.additionalBrowserArgs).find(Boolean) ?? "").split(/\s+/).filter(Boolean);
}

/** Starts the app with its WebView2 debugging port open, for the Edge WebDriver to attach to (`debuggerAddress`).
 *
 *  The Edge WebDriver opens that port with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS when it starts the app, and an
 *  ELEVATED WebView2 ignores that variable ("session not created: DevToolsActivePort file doesn't exist"). GitHub's
 *  Windows runners are elevated, so there the port comes from HKLM policy instead (policyBrowserArgs; the desktop-e2e
 *  job in .github/workflows/ci.yml sets it) and the variable serves a normal machine. Like the driver, each launch gets
 *  a fresh WebView2 profile through WEBVIEW2_USER_DATA_FOLDER, which an elevated WebView2 does honour: the app's own
 *  profile keeps what earlier sessions stored (on the lab PC an `artdaddy.api_base` override sent the app's first call
 *  to a closed port). Returns the app's process once a page exists. */
export async function launchForAttach(application, port = ATTACH_PORT) {
  const profile = mkdtempSync(path.join(os.tmpdir(), "artdaddy-attach-"));
  const app = spawn(application, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: attachBrowserArgs(port),
      WEBVIEW2_USER_DATA_FOLDER: profile,
    },
    stdio: "ignore",
  });
  const stop = async () => {
    stopTree(app);
    for (let i = 0; i < 40 && app.exitCode === null; i++) await sleep(250);
    // WebView2 lets go of its profile a moment after the app ends.
    for (let i = 0; i < 20; i++) {
      try {
        rmSync(profile, { recursive: true, force: true });
        return;
      } catch {
        await sleep(500);
      }
    }
  };
  try {
    // The browser answers before the app's window exists, and an attach then finds no page to drive.
    let targets = [];
    await waitFor(
      async () => {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3_000) });
        targets = res.ok ? await res.json() : [];
        return targets.some((t) => t.type === "page" || t.type === "webview");
      },
      { label: `a page on the app's WebView2 debugging port ${port}`, timeout: 120_000, interval: 250 },
    ).catch((error) => {
      const seen = targets.map((t) => `${t.type} ${t.url}`).join(", ") || "none";
      throw new Error(`${error.message} (targets: ${seen})`);
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { app, stop };
}

/** The capabilities that attach the Edge WebDriver to a WebView2 whose debugging port is `port`. tauri-driver passes a
 *  request with no `tauri:options` through as it is. */
export function attachCapabilities(port = ATTACH_PORT) {
  return { browserName: "webview2", "ms:edgeOptions": { debuggerAddress: `127.0.0.1:${port}` } };
}

/** The webview's address, title and the start of its text, for a failure message. */
export async function describePage(s) {
  try {
    const [href, title, text] = await s.exec(
      'return [location.href, document.title, (document.body ? document.body.innerText : "").replace(/\\s+/g, " ").trim().slice(0, 300)];',
    );
    return `${href} ("${title}"): ${text || "(no text)"}`;
  } catch (error) {
    return `nothing readable (${error.message})`;
  }
}

/** Polls `script` in the webview until it returns something truthy, as waitFor does. When it never does, the error says
 *  what the webview shows and a screenshot of the app's window goes beside the run's times (the folder of
 *  ARTDADDY_TIMING_FILE, which CI uploads): a lane that stops before its screen says where it stopped. */
export async function waitInApp(s, script, options = {}) {
  try {
    return await waitFor(() => s.exec(script), options);
  } catch (error) {
    const shot = await saveScreenshot(s, options.label ?? "wait");
    throw new Error(`${error.message}; the webview shows ${await describePage(s)}${shot ? `; screenshot ${shot}` : ""}`);
  }
}

async function saveScreenshot(s, label) {
  try {
    const png = await s.screenshot();
    const dir = process.env.ARTDADDY_TIMING_FILE ? path.dirname(path.resolve(process.env.ARTDADDY_TIMING_FILE)) : os.tmpdir();
    const file = path.join(dir, `${label.replace(/[^\w-]+/g, "_").slice(0, 60)}-${Date.now()}.png`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, Buffer.from(png, "base64"));
    return file;
  } catch {
    return null;
  }
}

/** Waits until the webview holds a page from a real origin. A blank or error page has none ("null"): without this a
 *  lane waits out its whole boot timeout and says only that the app did not boot, not what the webview shows. */
async function waitForPage(s) {
  try {
    await waitFor(async () => (await s.exec("return location.origin;")) !== "null", {
      label: "the app's page",
      interval: 500,
    });
  } catch {
    throw new Error(`the app's page did not load; the webview shows ${await describePage(s)}`);
  }
}

/** A WebDriver session attached to an app that launchForAttach started (`launched`, its debugging port `port`), once
 *  its page has loaded. `quit()` detaches and ends the app; `app` is the app's process, a child of this process (the MCP
 *  lanes bind their requests to its lifetime: mcpLaneHelpers.mjs McpLink). When the attach fails, the app is ended. */
export async function attachSession(launched, port = ATTACH_PORT) {
  let attached;
  try {
    const v = await call("POST", "/session", { capabilities: { alwaysMatch: attachCapabilities(port) } });
    const id = v.sessionId ?? v.capabilities?.sessionId;
    if (!id) throw new Error(`no sessionId in ${JSON.stringify(v).slice(0, 200)}`);
    attached = session(id);
    await waitForPage(attached);
  } catch (error) {
    await attached?.quit();
    await launched.stop();
    throw error;
  }
  const detach = attached.quit;
  attached.quit = async () => {
    await detach();
    await launched.stop();
  };
  attached.app = launched.app;
  return attached;
}

/** A session on the app: started by the Edge WebDriver, or, with ARTDADDY_WEBVIEW2_DEBUG_PORT set, started here and
 *  attached to (launchForAttach, attachSession). Either way `quit()` closes the app, and the app's page has loaded. */
export async function newSession(application) {
  if (ATTACH_PORT) return attachSession(await launchForAttach(application), ATTACH_PORT);
  const v = await call("POST", "/session", {
    capabilities: { alwaysMatch: { "tauri:options": { application } } },
  });
  const id = v.sessionId ?? v.capabilities?.sessionId;
  if (!id) throw new Error(`no sessionId in ${JSON.stringify(v).slice(0, 200)}`);
  const started = session(id);
  try {
    await waitForPage(started);
  } catch (error) {
    await started.quit();
    throw error;
  }
  return started;
}

function session(id) {
  const s = (p) => `/session/${id}${p}`;
  const self = {
    id,
    quit: () => call("DELETE", s("")).catch(() => {}),
    /** Run JS in the webview. `body` is a function source string; args are JSON. */
    exec: (script, args = []) => call("POST", s("/execute/sync"), { script, args }),
    /** The app's window as a base64 PNG (the webview only, never the desktop around it). */
    screenshot: () => call("GET", s("/screenshot")),
    findAll: (css) => call("POST", s("/elements"), { using: "css selector", value: css }),
    async find(css) {
      const els = await self.findAll(css);
      if (!els.length) throw new Error(`no element matches ${css}`);
      return Object.values(els[0])[0];
    },
    click: (elementId) => call("POST", s(`/element/${elementId}/click`), {}),
    type: (elementId, text) => call("POST", s(`/element/${elementId}/value`), { text }),
    /** A REAL pointer drag through the app's own input pipeline. */
    async drag(from, to, steps = 12) {
      const actions = [{ type: "pointerMove", duration: 0, x: Math.round(from.x), y: Math.round(from.y) }, { type: "pointerDown", button: 0 }, { type: "pause", duration: 120 }];
      for (let i = 1; i <= steps; i++) {
        actions.push({
          type: "pointerMove",
          duration: 40,
          x: Math.round(from.x + ((to.x - from.x) * i) / steps),
          y: Math.round(from.y + ((to.y - from.y) * i) / steps),
        });
      }
      actions.push({ type: "pause", duration: 200 }, { type: "pointerUp", button: 0 });
      await call("POST", s("/actions"), {
        actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }],
      });
      await call("DELETE", s("/actions")).catch(() => {});
    },
    /** Centre of the first element matching `css`, in viewport coords. */
    box: (css) =>
      self.exec(
        "const el = document.querySelector(arguments[0]); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };",
        [css],
      ),
  };
  return self;
}

export { sleep };

/** Poll until `fn` returns something truthy. A fixed sleep is a coin toss here: the app boots in
 *  anything from 2s to 10s depending on how warm vite is, and the failure ("no button: File")
 *  looks like a broken selector rather than a race. A COLD dev build (vite transforming the whole
 *  tree on first request) takes far longer than that — measured at ~50s — so the ceiling is
 *  raisable rather than a constant that turns a slow boot into a fake failure. */
const DEFAULT_TIMEOUT = Number(process.env.ARTDADDY_E2E_TIMEOUT_MS || 40_000);
export async function waitFor(fn, { timeout = DEFAULT_TIMEOUT, interval = 300, label = "condition" } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* not ready yet */
    }
    if (Date.now() > end) throw new Error(`timed out after ${timeout}ms waiting for ${label}`);
    await sleep(interval);
  }
}
