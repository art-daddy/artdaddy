// Static config files can't import src/brand.ts — the tools that read them (tauri,
// vite, cargo, npm) run before any bundler. So they carry copies of the app's names.
// This walks every copy and fails if one drifts.
//
// It is deliberately a CONFORMANCE test over the real files on disk, not a snapshot:
// a snapshot would happily record the drift and go green.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BRAND, IDENTITY } from "./brand";
import { HANG_TIMEOUT_MS, readAhead } from "./test/busyPc";
import { PRODUCTION_HOSTS } from "./test/networkGuard";
import { brandRatio, endcardFile, watermarkFile, type BrandRatio } from "./timeline/branding";
import { MARK_CORNER } from "./timeline/brandingChoice";

const root = resolve(__dirname, "..");
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");
const readJson = (p: string): any => JSON.parse(read(p));

describe("the app's names have one source of truth", () => {
  it("tauri.conf.json matches brand.json", () => {
    const conf = readJson("src-tauri/tauri.conf.json");
    expect(conf.productName).toBe(BRAND.productName);
    expect(conf.identifier).toBe(IDENTITY.bundleIdentifier);
    expect(conf.app.windows[0].title).toBe(BRAND.displayName);
  });

  it("every filesystem scope points at the current data folder", () => {
    const want = [`$DATA/${IDENTITY.dataFolder}`, `$DATA/${IDENTITY.dataFolder}/**`];

    const asset = readJson("src-tauri/tauri.conf.json").app.security.assetProtocol.scope;
    expect(asset).toEqual(expect.arrayContaining(want));

    const fsScope = readJson("src-tauri/capabilities/default.json")
      .permissions.flatMap((p: any) => (typeof p === "object" && p.allow ? p.allow : []))
      .map((e: any) => (typeof e === "object" ? e.path : e))
      .filter(Boolean);
    expect(fsScope).toEqual(expect.arrayContaining(want));

    // A scope left pointing at a previous name silently keeps the old folder
    // reachable, which is exactly how two data roots start diverging.
    for (const old of IDENTITY.legacyDataFolders) {
      expect(asset).not.toContain(`$DATA/${old}`);
      expect(fsScope).not.toContain(`$DATA/${old}`);
    }
  });

  it("the sidecar is declared under the name that is actually staged", () => {
    const bin = `binaries/${IDENTITY.sidecarPrefix}-browser`;
    const conf = readJson("src-tauri/tauri.conf.json");
    expect(conf.bundle.externalBin).toContain(bin);
    expect(conf.bundle.resources).toContain(`resources/${IDENTITY.sidecarPrefix}-browser.mjs`);

    // The capability file no longer names sidecars: the app's runner (sidecar_run) accepts exactly
    // the externalBin list above, and the page holds no shell grant (capabilities.test.ts).
    const named = JSON.stringify(readJson("src-tauri/capabilities/default.json"));
    // The legacy sidecar name, kept deliberately: this guard exists to prove no capability or
    // config still names it. Renaming it to the CURRENT prefix empties the filter and the loop
    // asserts nothing at all.
    for (const legacy of ["akaru-browser"].filter(
      (n) => n !== `${IDENTITY.sidecarPrefix}-browser`,
    )) {
      expect(named).not.toContain(legacy);
      expect(JSON.stringify(conf)).not.toContain(legacy);
    }
  });

  it("package name and window title match the brand", () => {
    expect(readJson("package.json").name).toBe(`${BRAND.productName}-client`);
    expect(read("index.html")).toContain(`<title>${BRAND.displayName}</title>`);
  });

  it("the MCP server advertises the brand name", () => {
    // Users paste this into their Claude/Cursor config, so it is user-visible. Anchored to the
    // one const rather than an inline literal: mcp.rs's own test spelled the name out a second
    // time and went on asserting the pre-rename value for weeks, red and unrun.
    expect(read("src-tauri/src/mcp.rs")).toContain(
      `const SERVER_NAME: &str = "${BRAND.mcpServerName}";`,
    );
  });

  it("the native macOS menu carries the brand name", () => {
    // Rust can't import brand.json, and this menu is the first thing a Mac user reads.
    const rs = read("src-tauri/src/lib.rs");
    expect(rs).toContain(`"${BRAND.displayName}"`);
    expect(rs).toContain(`"About ${BRAND.displayName}"`);
  });

  it("the startup migration knows the same folder names as the resolver", () => {
    // These two disagreeing is the one bug that loses people's projects: the app would
    // move the data somewhere the TypeScript side never looks.
    const rs = read("src-tauri/src/build_profile.rs");
    expect(rs).toContain(`pub const SHIPPED_IDENTIFIER: &str = "${IDENTITY.bundleIdentifier}";`);
    expect(rs).toContain(`pub const DATA_FOLDER: &str = "${IDENTITY.dataFolder}";`);
    const legacy = IDENTITY.legacyDataFolders.map((n) => `"${n}"`).join(", ");
    expect(rs).toContain(`pub const LEGACY_DATA_FOLDERS: &[&str] = &[${legacy}];`);
  });

  it("test builds keep their data in a folder of their own, beside the shipped app's", () => {
    // The shell names it to the page (build_profile.rs) and the lanes look in it (e2e/desktop/webdriver.mjs). The
    // shipped folder or an old name of it here would put every dev and QA build back in the owner's projects.
    expect(read("src-tauri/src/build_profile.rs")).toContain(
      `pub const TEST_DATA_FOLDER: &str = "${IDENTITY.testDataFolder}";`,
    );
    expect(IDENTITY.testDataFolder).toMatch(/^[A-Za-z0-9][A-Za-z0-9 ._-]*[A-Za-z0-9]$/);
    for (const shipped of [IDENTITY.dataFolder, ...IDENTITY.legacyDataFolders])
      expect(IDENTITY.testDataFolder.toLowerCase()).not.toBe(shipped.toLowerCase());
  });

  it("the bundled browser sidecar keeps its profile under the same data folder", () => {
    // esbuild inlines this script into a standalone resource, so it can't read brand.json
    // at runtime and has to carry a literal.
    const mjs = read(`scripts/${IDENTITY.sidecarPrefix}-browser.mjs`);
    for (const old of IDENTITY.legacyDataFolders) {
      expect(mjs).not.toContain(`"${old}", "browser-profiles"`);
    }
    expect(mjs).toContain(`"${IDENTITY.dataFolder}", "browser-profiles"`);
  });

  it("no desktop e2e lane looks for projects under a retired data folder", () => {
    // Every one of them had `APPDATA/ArtDaddy/projects` frozen in. Reads got ENOENT (the MCP
    // behaviour lane failed on it) and cleanups silently deleted nothing, so each run left
    // its projects behind in the REAL root. They derive the path now; this stops the next
    // rename from re-freezing it.
    const dir = resolve(root, "e2e/desktop");
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".mjs"))) {
      const src = readFileSync(resolve(dir, f), "utf8");
      for (const old of [...IDENTITY.legacyDataFolders, IDENTITY.dataFolder]) {
        expect(`${f}: ${src}`).not.toContain(`"${old}", "projects"`);
      }
    }
  });

  // Lanes run test builds, which keep their data in identity.testDataFolder. A lane finds that folder, and anything of
  // the owner's it only compares, through e2e/desktop/webdriver.mjs (testDataRoot, projectsRoot, refuseOwnerData),
  // never by building a path into the shipped app's folder itself: lanes with it frozen in read, cleaned and deleted
  // the owner's projects (art-daddy/backlog#465; the timeline sweep purged every sweep_ folder there).
  const names = [IDENTITY.dataFolder, ...IDENTITY.legacyDataFolders]
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const q = "[\"'`]";
  const shippedDataPaths = (src: string): string[] => {
    const flat = src.replace(/\s+/g, " ");
    const rules = [
      // "ArtDaddy", "projects" (or models, browser-profiles, projects.json)
      new RegExp(
        `${q}(?:${names})${q} ?, ?${q}(?:projects|models|browser-profiles|projects\\.json)${q}`,
        "g",
      ),
      // the OS data folder, then the shipped folder's name as its own string
      new RegExp(
        `(?:APPDATA|Application Support|XDG_DATA_HOME|\\.local${q} ?, ?${q}share|userData)[^;]{0,120}?${q}(?:${names})${q}`,
        "g",
      ),
      // a path written out: %APPDATA%\ArtDaddy, AppData/Roaming/ArtDaddy, Application Support/ArtDaddy
      new RegExp(
        `(?:%APPDATA%|AppData[\\\\/]+Roaming|Application Support|\\.local[\\\\/]+share)[\\\\/]+(?:${names})(?=[\\\\/"'\`) ]|$)`,
        "g",
      ),
    ];
    return rules.flatMap((rule) => [...flat.matchAll(rule)].map((m) => m[0]));
  };

  it("the lane check finds a path into the shipped data folder however it is written, and nothing else", () => {
    const owner = IDENTITY.dataFolder;
    const test = IDENTITY.testDataFolder;
    const caught = [
      `const MODEL = path.join(process.env.APPDATA ?? "", "${owner}", "models", "ggml-small.bin");`,
      `const root = path.join(process.env.APPDATA ?? "", "${owner}", "projects");`,
      `await mkdir(path.join(os.homedir(), "Library", "Application Support", "${owner}"), {`,
      `const PROJECTS = path.join(\n  process.env.APPDATA ?? path.join(process.env.HOME ?? "", ".config"),\n  "${owner}",\n  "projects",\n);`,
      `assert.ok(await present(path.join(userData, '${owner}')));`,
      `path.join(home, ".local", "share", \`${owner}\`)`,
      `// the speech model in the app's data folder (%APPDATA%\\${owner}\\models)`,
      `// under ~/Library/Application Support/${owner}/projects`,
      ...IDENTITY.legacyDataFolders.map(
        (old) => `path.join(process.env.APPDATA, "${old}", "projects")`,
      ),
    ];
    for (const line of caught) expect(shippedDataPaths(line), line).not.toEqual([]);
    const fine = [
      `const box = nativeDialog(app.pid, ["-Kind", "message", "-Title", "${owner}", "-Button", "OK"]);`,
      `const appWindow = found.windows.find((w) => w.title === "${owner}");`,
      `const MODEL = path.join(testDataRoot(), "models", "ggml-small.bin");`,
      `// the speech model in the test builds' folder (%APPDATA%\\${test}\\models)`,
      `path.join(process.env.LOCALAPPDATA, "${owner}Qa", "packages")`,
      `const SHARED_PROMPT = "You are ${owner}";`,
    ];
    for (const line of fine) expect(shippedDataPaths(line), line).toEqual([]);
  });

  it(
    "no real-app lane builds a path into the shipped app's data folder itself",
    async () => {
      const lanes: string[] = [];
      const walk = (dir: string): void => {
        for (const e of readdirSync(resolve(root, dir), { withFileTypes: true })) {
          const rel = `${dir}/${e.name}`;
          if (e.isDirectory()) walk(rel);
          else if (/\.(mjs|cjs|js|ts|ps1)$/.test(e.name)) lanes.push(rel);
        }
      };
      for (const dir of ["e2e/desktop", "scripts/uisweep", "scripts/qa"]) walk(dir);
      expect(lanes.length).toBeGreaterThan(50);
      const text = await readAhead(lanes.map((f) => resolve(root, f)));
      const found = lanes.flatMap((f) =>
        shippedDataPaths(text(resolve(root, f))).map((hit) => `${f}: ${hit}`),
      );
      expect(found).toEqual([]);
    },
    HANG_TIMEOUT_MS,
  );

  it("no desktop e2e lane hardcodes the app binary name either", () => {
    // Same failure, different constant: the product rename left `app.exe` in target/debug,
    // and the lanes went on driving that stale build.
    const dir = resolve(root, "e2e/desktop");
    const binary = `${readJson("src-tauri/tauri.conf.json").productName}.exe`;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".mjs"))) {
      const src = readFileSync(resolve(dir, f), "utf8");
      // The hint text in an error message may name it; a path built from it may not.
      expect(`${f}: ${src}`).not.toContain(`profile, "app.exe"`);
      expect(`${f}: ${src}`).not.toContain(`profile, "${binary}"`);
    }
  });

  it("the OS-level helpers look for the process the app actually runs as", () => {
    // `-Process app` / `Get-Process app` found no window after the rename, so raise.ps1 printed
    // "noapp" and exited 1. Every lane that needs the real window — OS drag-and-drop, the import
    // progress and hang watchers — had been failing on that, not on the product.
    const dir = resolve(root, "e2e/desktop");
    const name = readJson("src-tauri/tauri.conf.json").productName;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".mjs") || n.endsWith(".ps1"))) {
      const src = readFileSync(resolve(dir, f), "utf8");
      expect(`${f}: ${src}`).not.toContain(`"-Process", "app"`);
      expect(`${f}: ${src}`).not.toContain(`$Process = "app"`);
      expect(`${f}: ${src}`).not.toContain("Get-Process app ");
    }
    // ...and the default the scripts fall back to is the real one.
    for (const f of ["raise.ps1", "hangWatch.ps1", "osDrop.ps1"]) {
      expect(`${f}`).toBeTruthy();
      expect(readFileSync(resolve(dir, f), "utf8")).toContain(`$Process = "${name}"`);
    }
  });

  // The landing page moved to its own repository, taking three guards with it: that it
  // advertises the version actually shipped (its installer URLs carry the version and 404 on
  // release day if they lead), that its social card is byte-identical to the shipped end card,
  // and that its palette matches the tokens here. Nothing in THIS repo can assert those any
  // more. They are a release-checklist item now, which is weaker than a test, and saying so is
  // better than leaving a skipped test that reads as covered.

  it("everything that names the website names the same one", () => {
    // artdaddy.in went dead while the end card, the Claude Desktop manifest and the landing
    // page each kept their own copy of it, so every export advertised a domain that did not
    // resolve. The domain is a brand token now; these are the copies that cannot import it.
    const site = BRAND.site;
    expect(site).toMatch(/^[a-z0-9-]+\.[a-z.]+$/);

    const mcpb = readJson("mcpb/manifest.json");
    expect(mcpb.homepage).toBe(`https://${site}`);
    expect(mcpb.author.url).toBe(`https://${site}`);

    // The end card renders WORD + the site's suffix. Nothing else re-renders that video, so
    // without this the generator could keep emitting a domain the rest of the repo retired.
    const gen = read("scripts/brand-video.mjs");
    expect(gen).not.toMatch(/const SUFFIX = "\./);
    expect(gen).toContain("cfg.brand.site");
  });

  it("the updater polls a host we own, not a storage vendor's", () => {
    // The endpoint is baked in at BUILD time, so every installed copy asks the URL it shipped
    // with, forever. Point it at a vendor hostname and leaving that vendor silently ends
    // updates for everyone already installed — a failed check is deliberately non-fatal, so
    // nothing surfaces and there is no way to reach them. A rename already put a
    // `*.blob.core.windows.net` hostname here that did not even resolve.
    const endpoints: string[] = readJson("src-tauri/tauri.conf.json").plugins.updater.endpoints;
    expect(endpoints.length).toBeGreaterThan(0);
    for (const ep of endpoints) {
      expect(new URL(ep).host, `${ep} is not on a domain we control`).toBe(BRAND.site);
    }
  });

  it("the update feed stays where every installed app looks for it, apart from the API's name", () => {
    // Polled for ever by every installed app, so it never moves: it is a file the website serves. The API has a name of
    // its own for a server that may move behind it, and moving one must not take the other along.
    expect(readJson("src-tauri/tauri.conf.json").plugins.updater.endpoints).toEqual([
      `https://${BRAND.site}/updates/latest.json`,
    ]);
  });

  /** The production server as src/api/config.ts writes it: what the shipped app calls when no variable names one. */
  const shippedServer = (): string => {
    const value = read("src/api/config.ts").match(/const PRODUCTION_API\s*=\s*"([^"]+)"/)?.[1];
    if (!value) throw new Error("src/api/config.ts no longer writes PRODUCTION_API as one string");
    return value;
  };
  const isLoopback = (url: string): boolean =>
    /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(url);
  /** Every server a build or a lane is pointed at, where it is set; the lanes' stand-ins on this machine left out. Every
   *  workflow is read, not a list of them: the list this replaced missed windows-release.yml and linux-release.yml. */
  const buildPaths = (): { where: string; value: string }[] => {
    const paths: { where: string; value: string }[] = [];
    const workflows = readdirSync(resolve(root, ".github/workflows"))
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => `.github/workflows/${name}`);
    for (const file of [...workflows, "codemagic.yaml"]) {
      const text = read(file);
      for (const match of text.matchAll(
        /^[ \t]*(VITE_API_BASE_URL|ARTDADDY_SERVER):[ \t]*["']?([^"'\s#]+)/gm,
      )) {
        const line = text.slice(0, match.index).split("\n").length;
        if (!isLoopback(match[2]))
          paths.push({ where: `${file}:${line} ${match[1]}`, value: match[2] });
      }
    }
    for (const file of ["vitest.config.ts", "vitest.smoke.config.ts"]) {
      const value = read(file).match(/VITE_API_BASE_URL:\s*"([^"]+)"/)?.[1];
      if (!value) throw new Error(`${file} no longer sets VITE_API_BASE_URL`);
      paths.push({ where: `${file} VITE_API_BASE_URL`, value });
    }
    return paths;
  };

  it("the shipped app's server is on a domain we own, not the hosting provider's", () => {
    // An installed app keeps the address it shipped with until it updates. Ours, the server can move behind it (another
    // region, another provider) the way the update feed can; a provider's name ends where its server does.
    expect(new URL(shippedServer()).origin).toBe(`https://api.${BRAND.site}`);
  });

  it("every build path talks to the same backend", () => {
    // The backend's address is inlined at BUILD time and lives in copies no bundler can reach:
    // the production default, the release and end-to-end workflows, codemagic and the test
    // configs. The brand rename rewrote all of them to a host that was never created, so a
    // released build would 404 on every call and sign-in would be impossible — while a
    // developer's .env kept pointing at the real one, so nothing looked wrong locally.
    const shipped = shippedServer();
    const paths = buildPaths();
    const releases = readdirSync(resolve(root, ".github/workflows")).filter((name) =>
      /-release\.ya?ml$/.test(name),
    );
    expect(releases.length).toBeGreaterThan(0);
    for (const name of releases) {
      const named = paths.some(({ where }) => where.startsWith(`.github/workflows/${name}:`));
      expect(named, `${name} names no server for what it builds`).toBe(true);
    }
    const elsewhere = paths.filter(({ value }) => value.replace(/\/+$/, "") !== shipped);
    expect(elsewhere, `these name another backend than ${shipped}`).toEqual([]);
  });

  it("the website's sign-in page and its test name the production server by one of its names", () => {
    // The page is the website's (the landing repo serves a byte-for-byte copy, checked below), so it moves to our own
    // name with the website, in a change of its own once that name answers and before the server moves. Until then it
    // may name the hosting provider's, which reaches the same server.
    const page = read("auth-broker/index.html").match(/const API_BASE = "([^"]+)"/)?.[1];
    if (!page) throw new Error("auth-broker/index.html no longer sets API_BASE");
    expect(read("scripts/auth-broker.test.ts")).toContain(`"${page}"`);
    const host = new URL(page).hostname;
    expect(PRODUCTION_HOSTS.has(host), `${host} is not a name of the production server`).toBe(true);
  });

  it("the test network guard refuses every server a build path names", () => {
    // A server a build or a lane is pointed at is one a test could reach (src/test/networkGuard.ts).
    for (const { where, value } of [
      { where: "src/api/config.ts PRODUCTION_API", value: shippedServer() },
      ...buildPaths(),
    ]) {
      const host = new URL(value).hostname;
      expect(PRODUCTION_HOSTS.has(host), `${where}: ${host} is not refused`).toBe(true);
    }
  });

  it("the sign-in page the website serves is the one this repo maintains", () => {
    // The broker is coupled to the deep-link scheme and the server's /auth/desktop routes,
    // so it is maintained here — but artdaddy.app is published from the landing repo, which
    // carries the copy users actually load. Two copies of one page: a fix applied here and
    // not there leaves the app opening a stale sign-in flow, and nothing local looks wrong.
    const served = resolve(root, "../akaru-landing/landing/auth/index.html");
    if (!existsSync(served)) return; // sibling checkout absent (CI); the pre-push hook has it
    expect(readFileSync(served, "utf8")).toBe(read("auth-broker/index.html"));
  });

  // A dev or QA bundle is a different app from the installed one wherever its installer or the OS tells apps apart
  // (art-daddy/backlog#465): the identifier, the product name (the install folder, the uninstall entry, the shortcuts,
  // the macOS .app, the Linux package), the executable (the Windows installer closes every running process of that
  // name) and the sign-in link it registers. It is made with src-tauri/tauri.dev.conf.json; only the release is made
  // without it (src-tauri/src/bundle_identity.rs refuses `tauri build --debug` of the shipped config).
  const devOverlay = (): any => readJson("src-tauri/tauri.dev.conf.json");
  const schemesOf = (conf: any): string[] => {
    const desktop = conf?.plugins?.["deep-link"]?.desktop;
    return (Array.isArray(desktop) ? desktop : [desktop]).flatMap((p: any) => p?.schemes ?? []);
  };

  it("the shipped app's sign-in link and the dev build's names are written the same everywhere", () => {
    const shipped = readJson("src-tauri/tauri.conf.json");
    expect(schemesOf(shipped)).toEqual([IDENTITY.linkScheme]);
    const dev = IDENTITY.devBuild;
    const rs = read("src-tauri/src/build_profile.rs");
    expect(rs).toContain(`pub const SHIPPED_LINK_SCHEME: &str = "${IDENTITY.linkScheme}";`);
    expect(rs).toContain(`pub const DEV_LINK_SCHEME: &str = "${dev.linkScheme}";`);
    // What comes back through the app's own door (sign_in_return.rs) reaches the page as the link it takes, below.
    expect(rs).toContain('format!("{}://auth/callback"');
    expect(rs).toContain(`pub const TEST_IDENTIFIER: &str = "${dev.bundleIdentifier}";`);
    const bundle = read("src-tauri/src/bundle_identity.rs");
    expect(bundle).toContain(
      `pub const SHIPPED_IDENTIFIER: &str = "${IDENTITY.bundleIdentifier}";`,
    );
    expect(bundle).toContain(`pub const SHIPPED_PRODUCT_NAME: &str = "${BRAND.productName}";`);
    expect(bundle).toContain(`pub const SHIPPED_MAIN_BINARY: &str = "${BRAND.productName}";`);
    expect(bundle).toContain(`pub const SHIPPED_LINK_SCHEME: &str = "${IDENTITY.linkScheme}";`);
    // The binary cargo builds is the shipped app's executable name (Cargo.toml), which a dev bundle renames.
    expect(read("src-tauri/Cargo.toml")).toMatch(
      new RegExp(`^name = "${BRAND.productName}"$`, "m"),
    );
    const auth = read("src/api/desktopAuth.ts");
    expect(auth).toContain(`const DEEP_LINK_PREFIX = "${IDENTITY.linkScheme}://auth/callback";`);
    expect(auth).toContain(`link: "${dev.linkScheme}://auth/callback",`);
  });

  it("a dev or QA bundle carries none of the shipped app's names", () => {
    const overlay = devOverlay();
    const dev = IDENTITY.devBuild;
    expect(overlay.identifier).toBe(dev.bundleIdentifier);
    expect(overlay.productName).toBe(dev.productName);
    expect(overlay.mainBinaryName).toBe(dev.productName);
    expect(schemesOf(overlay)).toEqual([dev.linkScheme]);
    // Never signed for the updater: no installed app may take it for an update.
    expect(overlay.bundle?.createUpdaterArtifacts).toBe(false);
    const shipped = [
      IDENTITY.bundleIdentifier,
      BRAND.productName,
      IDENTITY.linkScheme,
      ...IDENTITY.legacyProductNames,
    ];
    for (const name of [
      overlay.identifier,
      overlay.productName,
      overlay.mainBinaryName,
      ...schemesOf(overlay),
    ]) {
      for (const theirs of shipped) expect(name.toLowerCase(), name).not.toBe(theirs.toLowerCase());
    }
    // Identity only: everything a bundle is built from stays the release's.
    expect(Object.keys(overlay).sort()).toEqual(
      ["bundle", "identifier", "mainBinaryName", "plugins", "productName"].sort(),
    );
    expect(Object.keys(overlay.bundle)).toEqual(["createUpdaterArtifacts"]);
    expect(Object.keys(overlay.plugins)).toEqual(["deep-link"]);
  });

  // The testers' app is the release under names of its own, installed beside it (src-tauri/tauri.tester.conf.json).
  const TESTER_OVERLAY = "src-tauri/tauri.tester.conf.json";

  it("the testers' app is the release with its own names, and is offered no update", () => {
    const overlay = readJson(TESTER_OVERLAY);
    const shipped = readJson("src-tauri/tauri.conf.json");
    const tester = IDENTITY.testerBuild;
    expect(overlay.identifier).toBe(tester.bundleIdentifier);
    expect(overlay.productName).toBe(tester.productName);
    expect(overlay.mainBinaryName).toBe(tester.productName);
    expect(schemesOf(overlay)).toEqual([tester.linkScheme]);
    // An overlay replaces a list whole, so its window is a copy: the release's in everything but the title.
    expect(overlay.app).toEqual({
      windows: shipped.app.windows.map((w: any) => ({ ...w, title: tester.displayName })),
    });
    expect(overlay.bundle).toEqual({ createUpdaterArtifacts: false });
    expect(overlay.plugins.updater).toEqual({ endpoints: [] });
    expect(Object.keys(overlay.plugins).sort()).toEqual(["deep-link", "updater"]);
    expect(Object.keys(overlay).sort()).toEqual(
      ["app", "bundle", "identifier", "mainBinaryName", "plugins", "productName"].sort(),
    );
    // No other app of ours on the computer answers to one of these names.
    const names = (app: {
      bundleIdentifier: string;
      productName: string;
      linkScheme: string;
    }): string[] =>
      [app.bundleIdentifier, app.productName, app.linkScheme].map((n) => n.toLowerCase());
    const others = [
      ...names({ ...IDENTITY, productName: BRAND.productName }),
      ...names(IDENTITY.devBuild),
      ...IDENTITY.legacyProductNames,
      BRAND.mcpServerName,
    ];
    for (const name of names(tester)) expect(others, name).not.toContain(name);
    // The desktop side and the page know it by the same names.
    const rs = read("src-tauri/src/build_profile.rs") + read("src-tauri/src/bundle_identity.rs");
    expect(rs).toContain(`pub const TESTER_IDENTIFIER: &str = "${tester.bundleIdentifier}";`);
    expect(rs).toContain(`pub const TESTER_LINK_SCHEME: &str = "${tester.linkScheme}";`);
    expect(read("src/api/desktopAuth.ts")).toContain(
      `link: "${tester.linkScheme}://auth/callback",`,
    );
  });

  /** Every `tauri build` this repository runs or tells someone to run: in a workflow, a script, a package script or a
   *  document, with its continuation lines joined. A mention in prose ("what `tauri build` bundles") is not one. */
  const tauriBuilds = async (): Promise<{ file: string; section: string; command: string }[]> => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(resolve(root, dir), { withFileTypes: true })) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!["node_modules", "target", "dist", ".git", "coverage", "reports"].includes(e.name))
            walk(rel);
        } else if (/\.(ya?ml|mjs|cjs|js|ts|ps1|sh|md|json)$/.test(e.name)) files.push(rel);
      }
    };
    for (const dir of [".github", "scripts", "e2e", "docs"]) walk(dir);
    files.push("package.json", "codemagic.yaml", "README.md", "CONTRIBUTING.md");
    const present = files.filter((f) => existsSync(resolve(root, f)));
    const text = await readAhead(present.map((f) => resolve(root, f)));
    const found: { file: string; section: string; command: string }[] = [];
    for (const file of present) {
      const lines = text(resolve(root, file)).split(/\r?\n/);
      let section = "";
      for (let i = 0; i < lines.length; i++) {
        if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) section = lines[i].trim().slice(0, -1);
        if (!buildsABundle(lines[i])) continue;
        let command = lines[i];
        for (let j = i; /(\\|\s`)\s*$/.test(lines[j]) && j + 1 < lines.length; j++)
          command += ` ${lines[j + 1].trim()}`;
        found.push({ file, section, command });
      }
    }
    return found;
  };
  /** A line that runs `tauri build` or `tauri bundle` (or tells someone to): the words followed by its options, the end
   *  of the command (a line end, a continuation, a closing quote, `&&`, `;`), or the CLI's arguments in a spawn call. A
   *  workflow step's `name:` only names one. `tauri bundle` packs a binary built earlier, so build.rs never sees it:
   *  this scan is its only guard. */
  const buildsABundle = (line: string): boolean =>
    !/^\s*-?\s*name:/.test(line) &&
    /tauri (?:build|bundle)(?=\s*$|\s+--|\s*\\\s*$|\s+`\s*$|"|\s*&&|\s*;)|["']tauri["']\s*,\s*["'](?:build|bundle)["']/.test(
      line,
    );

  it("finds a build however it is written, and no mention in prose", () => {
    for (const command of [
      "npx tauri build --debug",
      "npx tauri bundle --debug --bundles nsis",
      "  npx tauri build --bundles dmg \\",
      "& npx tauri build --bundles nsis",
      "npx tauri build `",
      '"release": "npm run smoke && tauri build",',
      'spawnSync("npx", ["tauri", "build", "--debug"])',
      "npx tauri build",
    ])
      expect(buildsABundle(command), command).toBe(true);
    for (const prose of [
      "# and nothing in `tauri build` regenerates it.",
      "// (`vite build --mode e2e`, what `tauri build` bundles",
      "# A tauri build that cannot sign still leaves a perfectly convincing installer behind.",
      "(tauri build would fail at bundling)",
      "from a previous run are reused and `npx tauri build`",
      "      - name: tauri build",
    ])
      expect(buildsABundle(prose), prose).toBe(false);
  });

  it(
    "every bundle this repository builds is the release, the testers' app, or is made with the dev overlay",
    async () => {
      const all = await tauriBuilds();
      const testers = all.filter((b) =>
        b.command.includes("--config src-tauri/tauri.tester.conf.json"),
      );
      // Made by the release workflows alone, when they are started for it (scripts/ci/testerBuild.test.mjs).
      expect(testers.map((b) => b.file).sort()).toEqual([
        ".github/workflows/linux-release.yml",
        ".github/workflows/macos-release.yml",
        ".github/workflows/windows-release.yml",
      ]);
      const builds = all.filter((b) => !testers.includes(b));
      const release = (b: { file: string; section: string }) =>
        [
          ".github/workflows/windows-release.yml",
          ".github/workflows/macos-release.yml",
          ".github/workflows/linux-release.yml",
          "package.json",
        ].includes(b.file) ||
        (b.file === "codemagic.yaml" && b.section === "macos-release");
      const releases = builds
        .filter(release)
        .map((b) => `${b.file}${b.file === "codemagic.yaml" ? `#${b.section}` : ""}`);
      // The release builds, each where it has always been. One that moves must be looked at again, not missed.
      expect(releases.sort()).toEqual(
        [
          ".github/workflows/linux-release.yml",
          ".github/workflows/linux-release.yml",
          ".github/workflows/macos-release.yml",
          ".github/workflows/windows-release.yml",
          "codemagic.yaml#macos-release",
          "package.json",
        ].sort(),
      );
      for (const b of builds.filter(release)) {
        for (const identity of [
          "tauri.dev.conf.json",
          "identifier",
          "productName",
          "mainBinaryName",
          "deep-link",
        ])
          expect(b.command, `${b.file}: the release build changes ${identity}`).not.toContain(
            identity,
          );
      }
      const others = builds.filter((b) => !release(b));
      expect(
        others.length,
        "no other build was found: the search is broken",
      ).toBeGreaterThanOrEqual(4);
      for (const b of others)
        expect(
          b.command,
          `${b.file}${b.section ? ` (${b.section})` : ""} builds a bundle of the shipped app`,
        ).toContain("--config src-tauri/tauri.dev.conf.json");
    },
    HANG_TIMEOUT_MS,
  );

  it("the installer hook, if wired, uninstalls every product name the app shipped under", () => {
    // NSIS keys its uninstall entry and install dir by PRODUCT NAME, not by the bundle
    // identifier — a real 0.6.0 install registers under "akaru" at %LOCALAPPDATA%\artdaddy, so
    // the rename lands a SECOND app unless the installer removes the old one.
    //
    // Deliberately NOT wired for 0.7.0: the hook runs BEFORE install, and a 0.6.0 user's
    // projects are still under the old data folder that the app only migrates at first launch.
    // Until a real upgrade proves the uninstaller leaves app data alone, two Add/Remove entries
    // beat deleting someone's work. The file stays so the next release can enable it.
    const hookFile = "src-tauri/installer-hooks.nsh";
    expect(() => read(hookFile), "the hook was deleted rather than parked").not.toThrow();
    const hook = read(hookFile);
    for (const old of IDENTITY.legacyProductNames ?? []) {
      expect(hook, `installer never uninstalls '${old}'`).toContain(`Uninstall\\${old}"`);
    }
    expect(hook).not.toContain(`Uninstall\\${BRAND.productName}"`);

    // If it IS wired, it must point at the file above rather than a stale path.
    const nsis = readJson("src-tauri/tauri.conf.json").bundle?.windows?.nsis;
    if (nsis?.installerHooks) expect(`src-tauri/${nsis.installerHooks}`).toBe(hookFile);
  });

  it("the bundled brand assets are the ones in brand/video, byte for byte", () => {
    // src-tauri/resources/brand is a STAGED COPY: `tauri build` bundles from there, and
    // nothing in the build regenerates it. Re-authoring the end card and forgetting to stage
    // it ships the OLD branding to every user while the repo shows the new one — the same
    // trap the browser sidecar already paid for once.
    const ratios = ["16x9", "1x1", "9x16"];
    const names = ratios.flatMap((r) => [`watermark-${r}.png`, `endcard-${r}.mp4`]);
    for (const name of names) {
      const source = readFileSync(resolve(root, "brand/video", name));
      const staged = readFileSync(resolve(root, "src-tauri/resources/brand", name));
      expect(staged.equals(source), `${name} in resources/brand is stale`).toBe(true);
    }
  });

  it("every ratio the renderer can choose has an asset staged for it", () => {
    // The picker is a table; verifying one entry is evidence about that entry only. A canvas
    // whose ratio maps to a file nobody staged exports unbranded and says so in a warning
    // nobody reads.
    const cases: [number, number][] = [
      [1920, 1080],
      [1080, 1080],
      [1080, 1920],
      [720, 1280],
      [3840, 2160],
      [0, 0],
    ];
    for (const [w, h] of cases) {
      const r = brandRatio(w, h);
      expect(() =>
        readFileSync(resolve(root, "src-tauri/resources/brand", watermarkFile(r))),
      ).not.toThrow();
      expect(() =>
        readFileSync(resolve(root, "src-tauri/resources/brand", endcardFile(r))),
      ).not.toThrow();
    }
  });

  it("a mark drawn smaller keeps the corner the artwork puts the bug in, for every ratio", () => {
    // A paid plan's mark is the same artwork drawn smaller (art-daddy/backlog#12), placed so that the bug's right and bottom edges stay
    // where brand-video.mjs draws them. The app holds that point in a table of its own: an artwork whose inset or edge moved would take
    // the smaller mark out of its corner while every full-size export still looked right.
    const gen = read("scripts/brand-video.mjs");
    const inset = Number(/^const INSET = ([\d.]+);$/m.exec(gen)?.[1]);
    expect(gen).toContain("const x = w * (1 - INSET) - (lw + gap + tw);");
    expect(gen).toContain("const yMid = h * (1 - s.edgePct) - H / 2;");
    const edges = [...gen.matchAll(/\{ id: "(\w+)", w: \d+, h: \d+, edgePct: ([\d.]+),/g)].map(
      (m) => ({ ratio: m[1] as BrandRatio, edge: Number(m[2]) }),
    );
    expect(edges.map((e) => e.ratio).sort()).toEqual(Object.keys(MARK_CORNER).sort());
    for (const { ratio, edge } of edges) {
      expect(MARK_CORNER[ratio].x, ratio).toBeCloseTo(1 - inset, 12);
      expect(MARK_CORNER[ratio].y, ratio).toBeCloseTo(1 - edge, 12);
    }
  });
});
