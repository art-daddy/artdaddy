import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { COMPONENTS, SILERO_VERSION, WHISPER_VERSION } from "./licenceComponents.mjs";
import {
  bundleConfig,
  collect,
  fetchList,
  ffmpegFacts,
  libraryEntry,
  matches,
  npmPackages,
  unclaimed,
  verifyBundle,
  walk,
} from "./licenceStaging.mjs";
import { FFMPEG_PINS } from "./sidecarStaging.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(repo, path), "utf8");
const TRIPLES = ["x86_64-pc-windows-msvc", "aarch64-apple-darwin", "x86_64-unknown-linux-gnu"];
const LICENCES = "resources/licences/**/*";

describe("what the installers carry, against the licence list", () => {
  it.each(TRIPLES)("every program and resource of the %s installer has an entry", (triple) => {
    const { externalBin, resources } = bundleConfig(repo, triple);
    const literal = (glob) => glob.split("*")[0];
    for (const bin of externalBin)
      expect(COMPONENTS.some((c) => matches(c.covers, `bin:${bin.split("/").pop()}`)), bin).toBe(true);
    for (const entry of resources.filter((r) => r !== LICENCES))
      expect(
        COMPONENTS.some((c) =>
          entry.includes("*")
            ? c.covers.some((glob) => literal(glob).startsWith(literal(entry)))
            : matches(c.covers, entry),
        ),
        entry,
      ).toBe(true);
    expect(resources).toContain(LICENCES);
  });

  it("covers every font and brand file in the repository", () => {
    const files = ["fonts", "brand"].flatMap((folder) =>
      walk(join(repo, "src-tauri", "resources", folder), `resources/${folder}`),
    );
    expect(files).toContain("resources/fonts/Anton-Regular.ttf");
    expect(unclaimed(files)).toEqual([]);
  });

  it("has a licence text for every npm package the app ships", () => {
    const problems = [];
    const texts = npmPackages(repo).flatMap((pkg) => libraryEntry(repo, pkg, problems).texts);
    expect(problems).toEqual([]);
    expect(texts.map((t) => t.path).filter((path) => !existsSync(path) || !statSync(path).size)).toEqual([]);
  });

  it("is written by every installer build", () => {
    const config = JSON.parse(read("src-tauri/tauri.conf.json"));
    expect(config.build.beforeBuildCommand).toContain("npm run licences");
    expect(JSON.parse(read("package.json")).scripts.licences).toBe("node scripts/licences.mjs");
  });

  it("has every committed text for the versions pinned now (npm run licences -- --fetch)", () => {
    const committed = [
      ...fetchList().map((f) => `licences/texts/${f.file}`),
      ...COMPONENTS.flatMap((c) => c.texts.filter((t) => t.repo).map((t) => t.repo)),
    ];
    const missing = committed.filter((f) => !existsSync(join(repo, f)) || !statSync(join(repo, f)).size);
    expect(missing).toEqual([]);
  });

  it("names the whisper.cpp and voice filter versions the installers really build and carry", () => {
    const fetchScript = read("scripts/fetch-sidecars.mjs");
    expect(fetchScript).toContain(`WHISPER_UPSTREAM_TAG = "${WHISPER_VERSION}"`);
    expect(fetchScript).toContain(`WHISPER_VULKAN_TAG = "whisper-vulkan-${WHISPER_VERSION}-`);
    for (const workflow of ["linux-release.yml", "macos-release.yml"])
      expect(/whisper_ref:[\s\S]{0,300}?default: "([^"]+)"/.exec(read(`.github/workflows/${workflow}`))?.[1]).toBe(
        WHISPER_VERSION,
      );
    expect(read("src/tools/speechVoiceFilter.ts")).toContain(`file: "ggml-silero-${SILERO_VERSION}.bin"`);
  });

  it.each(Object.entries(FFMPEG_PINS))("can say where the source of the pinned %s ffmpeg is", (_, pin) => {
    const facts = ffmpegFacts(
      `ffmpeg version ${pin.version}-x Copyright`,
      "configuration: --enable-gpl --enable-version3",
      pin,
    );
    expect(facts.licence).toBe("GPL-3.0-or-later");
    expect(facts.source).toMatch(/^https:\/\/(github\.com\/FFmpeg\/FFmpeg\/tree\/|ffmpeg\.org\/releases\/)/);
    expect(facts.source).toMatch(/How this build was made.*https:/);
  });
});

const TRIPLE = "x86_64-unknown-linux-gnu";
const FIXTURE = [
  {
    id: "ffmpeg",
    name: "FFmpeg",
    group: "program",
    facts: "ffmpeg",
    covers: ["bin:artdaddy-ffmpeg"],
    texts: [{ repo: "LICENSE" }],
  },
  {
    id: "node",
    name: "Node.js",
    group: "program",
    facts: "node",
    covers: ["bin:artdaddy-browser"],
    texts: [{ node: true }],
  },
  {
    id: "font-a",
    name: "A",
    group: "font",
    licence: "OFL-1.1",
    covers: ["resources/fonts/A.ttf"],
    texts: [{ file: "a-OFL.txt", url: "https://example.invalid/OFL.txt" }],
  },
];

describe("the collector", () => {
  const roots = [];
  afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

  function fixture() {
    mkdirSync(join(repo, "reports"), { recursive: true });
    const root = mkdtempSync(join(repo, "reports", "licences-test-"));
    roots.push(root);
    const put = (path, text) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), typeof text === "string" ? text : JSON.stringify(text));
    };
    put("package.json", { dependencies: { dep: "1.0.0" } });
    put("node_modules/dep/package.json", { version: "1.0.0", license: "MIT", dependencies: { bare: "2.0.0" } });
    put("node_modules/dep/LICENSE", "dep: Permission is hereby granted");
    put("node_modules/bare/package.json", { version: "2.0.0", license: "(MIT OR Apache-2.0)", author: "Ann" });
    put("node_modules/tailwindcss/package.json", { version: "3.0.0", license: "MIT" });
    put("node_modules/tailwindcss/LICENSE", "tailwind: Permission is hereby granted");
    put("crates/c/LICENSE-MIT", "crate: Permission is hereby granted");
    put("licences/texts/spdx-MIT.txt", "MIT text");
    put("licences/texts/spdx-Apache-2.0.txt", "Apache text");
    put("licences/texts/a-OFL.txt", "OFL text");
    put("LICENSE", "GPL text");
    const externalBin = ["binaries/artdaddy-ffmpeg", "binaries/artdaddy-browser"];
    put("src-tauri/tauri.conf.json", { bundle: { externalBin, resources: ["resources/fonts/*"] } });
    for (const bin of externalBin) put(`src-tauri/${bin}-${TRIPLE}`, "bytes");
    put("src-tauri/resources/fonts/A.ttf", "font");

    const crate = (id, name) => ({
      id,
      name,
      version: "1.0.0",
      license: "MIT",
      manifest_path: join(root, "crates", id, "Cargo.toml"),
    });
    const options = {
      root,
      triple: TRIPLE,
      components: FIXTURE,
      node: { version: "v1.0.0", execPath: join(root, "bin", "node") },
      run: (path, [argument]) =>
        path.includes("browser")
          ? "v99.0.0\n"
          : argument === "-version"
            ? "ffmpeg version 9.0.2-test"
            : "configuration: --enable-gpl --enable-version3",
      fetchBytes: async () => Buffer.from("Node.js is licensed for use as follows"),
      cargoMetadata: () => ({
        packages: [crate("app", "app"), crate("c", "linked-crate"), crate("b", "build-only-crate")],
        resolve: {
          root: "app",
          nodes: [
            {
              id: "app",
              deps: [
                { pkg: "c", dep_kinds: [{ kind: null }] },
                { pkg: "b", dep_kinds: [{ kind: "build" }] },
              ],
            },
            { id: "c", deps: [] },
            { id: "b", deps: [] },
          ],
        },
      }),
    };
    return { root, put, options, resourceDir: join(root, "src-tauri"), externalBin };
  }

  it("writes a text for every bundled program, font and linked library, and the app's copy verifies", async () => {
    const { options, resourceDir, externalBin } = fixture();
    const { components } = await collect(options);
    expect(components.map((c) => c.name)).toEqual(["FFmpeg", "Node.js", "A", "bare", "dep", "linked-crate", "tailwindcss"]);
    const texts = (name) =>
      components
        .find((c) => c.name === name)
        .texts.map((t) => readFileSync(join(resourceDir, "resources/licences", t.file), "utf8"));
    expect(texts("Node.js")).toEqual(["Node.js is licensed for use as follows"]);
    expect(texts("bare")).toEqual(["MIT text", "Apache text"]);
    expect(texts("linked-crate")).toEqual(["crate: Permission is hereby granted"]);
    expect(components.find((c) => c.name === "bare").note).toContain("Ann");
    expect(verifyBundle(resourceDir, externalBin)).toEqual([]);
  });

  it("adds the standard texts when a package's own file only points to its license", async () => {
    const { put, options } = fixture();
    put(
      "node_modules/bare/COPYING",
      "Licensed under the Apache License, Version 2.0 <LICENSE-APACHE> or the MIT license <LICENSE-MIT>.",
    );
    const { components } = await collect(options);
    expect(components.find((c) => c.name === "bare").texts.map((t) => t.title)).toEqual([
      "COPYING",
      "MIT (standard text)",
      "Apache-2.0 (standard text)",
    ]);
  });

  /** Stages Playwright's ffmpeg as `bundle:browser` does, with the given program bytes. */
  function stagePlaywrightFfmpeg({ put, options }, binary) {
    put("src-tauri/resources/ms-playwright/ffmpeg-1013/ffmpeg-linux", binary);
    put("src-tauri/resources/ms-playwright/ffmpeg-1013/COPYING.LGPLv2.1", "LGPL text");
    options.components = [...FIXTURE, COMPONENTS.find((c) => c.id === "playwright-ffmpeg")];
    const run = options.run;
    options.run = (path, args) =>
      path.includes("ms-playwright")
        ? "ffmpeg version n7.0.1-playwright-build-1013 Copyright\nconfiguration: --enable-libvpx --enable-zlib\n"
        : run(path, args);
  }

  it("names upstream FFmpeg and the libraries linked into Playwright's, with its build configuration", async () => {
    const made = fixture();
    stagePlaywrightFfmpeg(made, "\0WebM Project VP9 Encoder v1.14.1\0 deflate 1.3.1 Copyright 1995-2024\0");
    const { components } = await collect(made.options);
    const entry = components.find((c) => c.name === "FFmpeg build that comes with Playwright");
    expect(entry.source.split("\n")).toEqual([
      "https://github.com/FFmpeg/FFmpeg/tree/n7.0.1",
      "libvpx 1.14.1, linked in: https://chromium.googlesource.com/webm/libvpx/+/refs/tags/v1.14.1",
      "zlib 1.3.1, linked in: https://github.com/madler/zlib/tree/v1.3.1",
    ]);
    const texts = entry.texts.map((t) => readFileSync(join(made.resourceDir, "resources/licences", t.file), "utf8"));
    expect(texts[0]).toContain("configuration: --enable-libvpx --enable-zlib");
    expect(texts[1]).toBe("LGPL text");
  });

  it("takes Node's licence through a linked install, and from what fetch-sidecars kept, with no network", async () => {
    const { root, put, options, resourceDir } = fixture();
    options.fetchBytes = async () => {
      throw new Error("no network");
    };
    const nodeText = async () => {
      const { components } = await collect(options);
      const [{ file }] = components.find((c) => c.name === "Node.js").texts;
      return readFileSync(join(resourceDir, "resources/licences", file), "utf8");
    };
    // nvm and Homebrew run node through a link: the LICENSE is beside the real install, not beside the link.
    put("node-home/bin/node", "bytes");
    put("node-home/LICENSE", "Node.js is licensed (installed)");
    symlinkSync(join(root, "node-home", "bin"), join(root, "linked"), "junction");
    options.node = { version: "v99.0.0", execPath: join(root, "linked", "node") };
    expect(await nodeText()).toBe("Node.js is licensed (installed)");
    // The build runs another patch of Node than the one staged: the copy fetch-sidecars kept of it.
    put(`src-tauri/licence-staging/node-${TRIPLE}.LICENSE`, "Node.js is licensed (staged)");
    options.node = { version: "v99.0.1", execPath: join(root, "linked", "node") };
    expect(await nodeText()).toBe("Node.js is licensed (staged)");
  });

  it("gives an ffmpeg built without version3 the GPL 2 text", async () => {
    const { put, options, resourceDir } = fixture();
    put("licences/texts/ffmpeg-GPL-2.0.txt", "GPL 2 text");
    const { texts } = COMPONENTS.find((c) => c.id === "ffmpeg");
    options.components = [{ ...FIXTURE[0], texts }, ...FIXTURE.slice(1)];
    const run = options.run;
    options.run = (path, args) => (args.includes("-buildconf") ? "configuration: --enable-gpl" : run(path, args));
    const ffmpeg = (await collect(options)).components.find((c) => c.name === "FFmpeg");
    expect(ffmpeg.licence).toBe("GPL-2.0-or-later");
    expect(ffmpeg.texts.map((t) => readFileSync(join(resourceDir, "resources/licences", t.file), "utf8"))).toEqual([
      "GPL 2 text",
    ]);
  });

  it("finds a lost text and a bundled file nobody listed in an installed app", async () => {
    const { put, options, resourceDir, externalBin } = fixture();
    const { components } = await collect(options);
    rmSync(join(resourceDir, "resources/licences", components[0].texts[0].file));
    put("src-tauri/resources/extra.exe", "program");
    const problems = verifyBundle(resourceDir, [...externalBin, "binaries/artdaddy-new"]).join("\n");
    expect(problems).toContain("FFmpeg: texts/");
    expect(problems).toContain("resources/extra.exe is in the app with no license");
    expect(problems).toContain("bin:artdaddy-new is in the app with no license");
  });

  it.each([
    [
      "a bundled file no entry covers",
      ({ put }) => put("src-tauri/resources/tool.exe", "program"),
      /resources\/tool\.exe is bundled but no entry/,
    ],
    [
      "a program added to externalBin with no entry",
      ({ put, externalBin }) => {
        put("src-tauri/tauri.conf.json", { bundle: { externalBin: [...externalBin, "binaries/new"] } });
        put(`src-tauri/binaries/new-${TRIPLE}`, "bytes");
      },
      /bin:new is bundled but no entry/,
    ],
    [
      "a committed text that was never fetched",
      ({ root }) => rmSync(join(root, "licences/texts/a-OFL.txt")),
      /a-OFL\.txt is missing or empty/,
    ],
    [
      "an ffmpeg that is not the GPL build the list says",
      ({ options }) => {
        const run = options.run;
        options.run = (path, args) => (args.includes("-buildconf") ? "configuration: --disable-x" : run(path, args));
      },
      /not a GPL build/,
    ],
    [
      "a licence page that is not Node's",
      ({ options }) => (options.fetchBytes = async () => Buffer.from("404: Not Found")),
      /is not Node's license/,
    ],
    [
      "a package with no licence file under a licence we have no text for",
      ({ put }) => put("node_modules/bare/package.json", { version: "2.0.0", license: "Proprietary" }),
      /no standard text for "Proprietary"/,
    ],
    [
      "a Playwright ffmpeg that does not say which libvpx is in it",
      (made) => stagePlaywrightFfmpeg(made, "deflate 1.3.1 Copyright"),
      /cannot tell which libvpx/,
    ],
  ])("stops the build on %s, leaving no list", async (_, breakIt, message) => {
    const made = fixture();
    await collect(made.options);
    breakIt(made);
    await expect(collect(made.options)).rejects.toThrow(message);
    expect(existsSync(join(made.resourceDir, "resources/licences/index.json"))).toBe(false);
  });
});
