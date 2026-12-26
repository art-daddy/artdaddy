// The decisions behind scripts/licences.mjs, apart so they can be tested without a build.
// The rule: no installer carries a program, library, font or model whose licence text it does not also carry.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  COMPONENTS,
  IGNORED,
  SHIPPED_DEV_PACKAGES,
  SPDX_FALLBACKS,
  SPDX_VERSION,
} from "./licenceComponents.mjs";
import { ffmpegPin, isPinnedBuild, NODE_LICENCE, nodeLicenceBeside, stagedNodeLicence } from "./sidecarStaging.mjs";

/** Where the list and its texts are written, inside src-tauri and inside an installed app's resource folder. */
const OUT = "resources/licences/";

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const nonEmpty = (path) => existsSync(path) && statSync(path).isFile() && statSync(path).size > 0;
const binName = (entry) => entry.split("/").pop();

export function globToRegExp(glob) {
  const body = glob
    .split(/(\*\*|\*)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`);
}

export const matches = (globs, item) => globs.some((glob) => globToRegExp(glob).test(item));

export const unclaimed = (items, components = COMPONENTS) =>
  items.filter((item) => !matches(IGNORED, item) && !components.some((c) => matches(c.covers, item)));

export function walk(dir, prefix) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(join(dir, entry.name), `${prefix}/${entry.name}`)
      : [`${prefix}/${entry.name}`],
  );
}

/** externalBin and resources as tauri reads them for a target: the platform file replaces an array it names. */
export function bundleConfig(root, triple) {
  const dir = join(root, "src-tauri");
  const base = readJson(join(dir, "tauri.conf.json")).bundle ?? {};
  const os = triple.includes("windows") ? "windows" : triple.includes("darwin") ? "macos" : "linux";
  const overlayPath = join(dir, `tauri.${os}.conf.json`);
  const overlay = existsSync(overlayPath) ? (readJson(overlayPath).bundle ?? {}) : {};
  return {
    externalBin: overlay.externalBin ?? base.externalBin ?? [],
    resources: overlay.resources ?? base.resources ?? [],
  };
}

/** What a staged ffmpeg says about itself: its version, its licence and where its source is. */
export function ffmpegFacts(versionOutput, buildconf, pin) {
  const version = /^ff(?:mpeg|probe) version (\S+)/m.exec(versionOutput)?.[1];
  if (!version) throw new Error("ffmpeg -version did not name a version");
  if (buildconf.includes("--enable-nonfree"))
    throw new Error(`ffmpeg ${version} is a nonfree build: it may not be distributed`);
  if (!buildconf.includes("--enable-gpl"))
    throw new Error(`ffmpeg ${version} is not a GPL build, but scripts/licenceComponents.mjs lists it as GPL`);
  const commit = /-g([0-9a-f]{7,40})(?:-|$)/.exec(version)?.[1];
  const release = /^(\d+(?:\.\d+)+)/.exec(version)?.[1];
  if (!commit && !release) throw new Error(`cannot tell which source ffmpeg ${version} was built from`);
  const code = commit
    ? `https://github.com/FFmpeg/FFmpeg/tree/${commit}`
    : `https://ffmpeg.org/releases/ffmpeg-${release}.tar.xz`;
  let recipe = "";
  if (pin && isPinnedBuild(versionOutput, pin)) {
    const url = pin.archives[0].url;
    const tag = /github\.com\/BtbN\/FFmpeg-Builds\/releases\/download\/([^/]+)\//.exec(url)?.[1];
    if (tag) recipe = `https://github.com/BtbN/FFmpeg-Builds/tree/${tag}`;
    else if (url.includes("martin-riedl.de")) recipe = "https://git.martin-riedl.de/ffmpeg/build-script";
  }
  return {
    version,
    licence: buildconf.includes("--enable-version3") ? "GPL-3.0-or-later" : "GPL-2.0-or-later",
    source: recipe ? `${code}\nHow this build was made, with the libraries in it: ${recipe}` : code,
  };
}

export const spdxIds = (expression) => [
  ...new Set(
    String(expression)
      .split(/\s+(?:OR|AND|WITH)\s+|\/|[()]/)
      .map((id) => id.trim())
      .filter(Boolean),
  ),
];

/** Words only a licence's own text has: a file without any of them only points to it. */
const LICENCE_BODY =
  /permission is hereby granted|permission to use, copy, modify|redistribution and use in source and binary|terms and conditions for (use, reproduction|copying)|each contributor hereby grants|unencumbered software|this software is provided ['‘]as-is|creative commons legal code|open font license version/i;

const carriesLicence = (path) => nonEmpty(path) && LICENCE_BODY.test(readFileSync(path, "utf8").replace(/\s+/g, " "));

const licenceFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true })
    .filter(
      (e) => e.isFile() && /^(licen[cs]e|copying|notice|unlicense)/i.test(e.name) && !/\.spdx$/i.test(e.name),
    )
    .map((e) => e.name)
    .sort();

function resolvePackage(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dir === dirname(dir)) return null;
  }
}

/** The npm packages whose code is in the app: the dependencies and theirs, and the few development ones listed. */
export function npmPackages(root, extra = SHIPPED_DEV_PACKAGES) {
  const own = readJson(join(root, "package.json"));
  const queue = [
    ...Object.keys(own.dependencies ?? {}).map((name) => ({ name, from: root, deps: true })),
    ...extra.map((name) => ({ name, from: root, deps: false })),
  ];
  const found = new Map();
  while (queue.length) {
    const { name, from, deps } = queue.shift();
    const dir = resolvePackage(name, from);
    if (!dir) throw new Error(`${name} is not installed (npm ci)`);
    if (found.has(dir)) continue;
    const pkg = readJson(join(dir, "package.json"));
    const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
    found.set(dir, {
      name,
      version: pkg.version,
      licence: pkg.license ?? pkg.licenses?.map((l) => l.type).join(" OR "),
      dir,
      authors: author ? [author] : [],
      source: `https://www.npmjs.com/package/${name}/v/${pkg.version}`,
    });
    if (deps) for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push({ name: dep, from: dir, deps });
  }
  return [...found.values()];
}

/** The crates linked into the app, from `cargo metadata` (build and dev dependencies are not). */
export function cargoPackages(metadata) {
  const packages = new Map(metadata.packages.map((p) => [p.id, p]));
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
  const root = metadata.resolve.root;
  const seen = new Set([root]);
  const queue = [root];
  while (queue.length) {
    for (const dep of nodes.get(queue.shift())?.deps ?? []) {
      if (seen.has(dep.pkg) || !dep.dep_kinds.some((k) => k.kind === null)) continue;
      seen.add(dep.pkg);
      queue.push(dep.pkg);
    }
  }
  seen.delete(root);
  return [...seen].map((id) => {
    const p = packages.get(id);
    return {
      name: p.name,
      version: p.version,
      licence: p.license ?? (p.license_file ? "see its license file" : undefined),
      dir: dirname(p.manifest_path),
      licenceFile: p.license_file,
      authors: p.authors ?? [],
      source: `https://crates.io/crates/${p.name}/${p.version}`,
    };
  });
}

/** One library's entry: its own licence files, plus the standard texts of the licence it declares when those
 *  files carry none of it. */
export function libraryEntry(root, pkg, problems) {
  const files = licenceFiles(pkg.dir);
  if (pkg.licenceFile && !files.includes(pkg.licenceFile)) files.push(pkg.licenceFile);
  const entry = {
    name: pkg.name,
    version: pkg.version,
    group: "library",
    licence: pkg.licence,
    source: pkg.source,
    covers: [],
    texts: files.map((f) => ({ title: f, path: join(pkg.dir, f) })),
  };
  const addStandardTexts = (why) => {
    for (const id of spdxIds(pkg.licence)) {
      if (!SPDX_FALLBACKS.includes(id)) {
        problems.push(
          `${pkg.name} ${pkg.version} ${why} and there is no standard text for "${id}": add it to SPDX_FALLBACKS`,
        );
        continue;
      }
      entry.texts.push({ title: `${id} (standard text)`, path: join(root, "licences", "texts", `spdx-${id}.txt`) });
    }
  };
  if (!pkg.licence) problems.push(`${pkg.name} ${pkg.version} declares no license`);
  else if (!entry.texts.length) {
    entry.note = `This package ships no license file: below is the standard text of the license it declares.${
      pkg.authors.length ? ` Its authors: ${pkg.authors.join(", ")}.` : ""
    }`;
    addStandardTexts("ships no license file");
  } else if (!/^see /i.test(pkg.licence) && !entry.texts.some((t) => carriesLicence(t.path))) {
    // siphasher's only file, COPYING, names LICENSE-MIT and LICENSE-APACHE, which its crate does not ship.
    addStandardTexts("ships a notice without the license text");
  }
  return entry;
}

/** Playwright's ffmpeg. Its build recipe is private (browser_patches/ffmpeg left the public repository in 2022), so
 *  the source named is FFmpeg's release tag and the libraries linked into it, at the versions the binary names. */
export function playwrightFfmpegFacts(versionOutput, binary) {
  const version = /^ffmpeg version (n(\d+(?:\.\d+)+)-playwright-build-\d+)/m.exec(versionOutput);
  const configuration = /^configuration: (.*)$/m.exec(versionOutput)?.[1];
  if (!version || !configuration) throw new Error("cannot tell which source Playwright's ffmpeg was built from");
  const linked = [
    ["libvpx", /WebM Project VP[89] Encoder v(\d+(?:\.\d+)+)/, "https://chromium.googlesource.com/webm/libvpx/+/refs/tags/v"],
    ["zlib", /deflate (\d+(?:\.\d+)+) Copyright/, "https://github.com/madler/zlib/tree/v"],
  ]
    .filter(([name]) => configuration.includes(`--enable-${name}`))
    .map(([name, marker, tags]) => {
      const found = marker.exec(binary)?.[1];
      if (!found) throw new Error(`cannot tell which ${name} is linked into Playwright's ffmpeg`);
      return `${name} ${found}, linked in: ${tags}${found}`;
    });
  return {
    version: version[1],
    source: [`https://github.com/FFmpeg/FFmpeg/tree/n${version[2]}`, ...linked].join("\n"),
    buildConfiguration: versionOutput,
  };
}

const fill = (template, version) => template.replaceAll("{version}", version ?? "");

/** The texts committed under licences/texts/ and where each was taken from. */
export function fetchList(components = COMPONENTS) {
  return [
    ...components.flatMap((c) =>
      c.texts
        .filter((t) => t.url)
        .map((t) => ({ id: c.id, file: fill(t.file, c.version), url: fill(t.url, c.version) })),
    ),
    ...SPDX_FALLBACKS.map((id) => ({
      id: "spdx",
      file: `spdx-${id}.txt`,
      url: `https://raw.githubusercontent.com/spdx/license-list-data/${SPDX_VERSION}/text/${id}.txt`,
    })),
  ];
}

/** The licence of exactly the Node.js that is bundled: the copy fetch-sidecars kept of it, else this machine's
 *  Node install when it is the same version, else upstream's at that tag. */
async function nodeLicence(version, staged, node, fetchBytes) {
  if (nonEmpty(staged) && NODE_LICENCE.test(readFileSync(staged, "utf8"))) return readFileSync(staged);
  if (node.version === `v${version}`) {
    const path = nodeLicenceBeside(node.execPath);
    if (path) return readFileSync(path);
  }
  const url = `https://raw.githubusercontent.com/nodejs/node/v${version}/LICENSE`;
  const bytes = await fetchBytes(url);
  if (!NODE_LICENCE.test(String(bytes))) throw new Error(`${url} is not Node's license`);
  return bytes;
}

function factsOf(component, { binaries, files, tauriDir, triple, run }) {
  const playwright = join(tauriDir, "resources", "node_modules", "playwright-core");
  switch (component.facts) {
    case "ffmpeg": {
      const path = binaries.get(component.covers[0]);
      return ffmpegFacts(run(path, ["-version"]), run(path, ["-hide_banner", "-buildconf"]), ffmpegPin(triple));
    }
    case "playwright-ffmpeg": {
      const program = globToRegExp("resources/ms-playwright/ffmpeg-*/ffmpeg-*");
      const found = files.filter((f) => program.test(f));
      if (found.length !== 1) throw new Error(`expected one staged Playwright ffmpeg, found ${found.length}`);
      const path = join(tauriDir, found[0]);
      return playwrightFfmpegFacts(run(path, ["-version"]), readFileSync(path, "latin1"));
    }
    case "node": {
      const version = run(binaries.get(component.covers[0]), ["--version"]).trim().replace(/^v/, "");
      return { version, source: `https://github.com/nodejs/node/tree/v${version}` };
    }
    case "playwright": {
      const { version } = readJson(join(playwright, "package.json"));
      return { version, source: `https://github.com/microsoft/playwright/tree/v${version}` };
    }
    case "chromium": {
      const version = readJson(join(playwright, "browsers.json")).browsers.find(
        (b) => b.name === "chromium-headless-shell",
      )?.browserVersion;
      return { version, source: `https://chromium.googlesource.com/chromium/src/+/refs/tags/${version}` };
    }
    default:
      return {};
  }
}

/** Writes src-tauri/resources/licences/ for what is staged. Throws, listing every problem, and then leaves no
 *  list behind, when anything bundled has no licence text. */
export async function collect({ root, triple, run, node, cargoMetadata, fetchBytes, components = COMPONENTS }) {
  const tauriDir = join(root, "src-tauri");
  const out = join(tauriDir, OUT);
  rmSync(join(out, "index.json"), { force: true });
  rmSync(join(out, "texts"), { recursive: true, force: true });

  const problems = [];
  const ext = triple.includes("windows") ? ".exe" : "";
  const binaries = new Map(
    bundleConfig(root, triple).externalBin.map((e) => [`bin:${binName(e)}`, join(tauriDir, `${e}-${triple}${ext}`)]),
  );
  for (const [item, path] of binaries) if (!nonEmpty(path)) problems.push(`${item} is not staged at ${path}`);
  const files = walk(join(tauriDir, "resources"), "resources").filter((f) => !f.startsWith(OUT));
  const items = [...binaries.keys(), ...files];
  for (const item of unclaimed(items, components))
    problems.push(`${item} is bundled but no entry in scripts/licenceComponents.mjs covers it`);

  const entries = [];
  for (const component of components) {
    if (!component.always && !items.some((item) => matches(component.covers, item))) continue;
    const { id, name, group, note, covers } = component;
    let facts = { version: component.version, licence: component.licence, source: component.source };
    try {
      facts = { ...facts, ...factsOf(component, { binaries, files, tauriDir, triple, run }) };
    } catch (error) {
      problems.push(`${id}: ${error.message}`);
      continue;
    }
    const { buildConfiguration, ...shown } = facts;
    const texts = [];
    for (const text of component.texts) {
      if (text.when && text.when !== facts.licence) continue;
      if (text.buildConfiguration) {
        texts.push({ title: "Build configuration (ffmpeg -version)", bytes: Buffer.from(buildConfiguration) });
      } else if (text.node) {
        try {
          texts.push({
            title: "LICENSE",
            bytes: await nodeLicence(facts.version, stagedNodeLicence(tauriDir, triple), node, fetchBytes),
          });
        } catch (error) {
          problems.push(`${id}: ${error.message}`);
        }
      } else if (text.staged) {
        const found = files.filter((f) => globToRegExp(text.staged).test(f));
        if (!found.length) problems.push(`${id}: nothing staged matches ${text.staged}`);
        for (const f of found) texts.push({ title: f.split("/").pop(), path: join(tauriDir, f) });
      } else if (text.repo) {
        texts.push({ title: text.repo.split("/").pop(), path: join(root, text.repo) });
      } else {
        const file = fill(text.file, component.version);
        texts.push({ title: file, path: join(root, "licences", "texts", file) });
      }
    }
    if (!texts.length) problems.push(`${id} has no license text`);
    entries.push({ name, group, note, covers, ...shown, texts });
  }

  const libraries = [...npmPackages(root), ...cargoPackages(cargoMetadata())]
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
    .map((pkg) => libraryEntry(root, pkg, problems));
  entries.push(...libraries);

  for (const entry of entries)
    for (const text of entry.texts)
      if (!text.bytes) {
        if (nonEmpty(text.path)) text.bytes = readFileSync(text.path);
        else
          problems.push(
            `${entry.name}: the license text ${text.path} is missing or empty (npm run licences -- --fetch gets the committed ones)`,
          );
      }
  if (problems.length) throw new Error(`licences: ${problems.length} problem(s)\n - ${problems.join("\n - ")}`);

  mkdirSync(join(out, "texts"), { recursive: true });
  for (const entry of entries)
    entry.texts = entry.texts.map(({ title, bytes }) => {
      const file = `texts/${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.txt`;
      writeFileSync(join(out, file), bytes);
      return { title, file };
    });
  const index = { triple, components: entries };
  writeFileSync(join(out, "index.json"), JSON.stringify(index, null, 1));
  return index;
}

/** What is wrong with an installed or unpacked app's licence list; empty when nothing is. */
export function verifyBundle(resourceDir, externalBin) {
  const dir = join(resourceDir, OUT);
  let index;
  try {
    index = readJson(join(dir, "index.json"));
  } catch {
    return [`there is no license list at ${join(dir, "index.json")}`];
  }
  const problems = [];
  for (const c of index.components) {
    if (!c.texts?.length) problems.push(`${c.name} has no license text`);
    for (const t of c.texts ?? [])
      if (!nonEmpty(join(dir, t.file))) problems.push(`${c.name}: ${t.file} is missing or empty`);
  }
  const covers = index.components.flatMap((c) => c.covers ?? []);
  const items = [
    ...externalBin.map((e) => `bin:${binName(e)}`),
    ...walk(join(resourceDir, "resources"), "resources").filter((f) => !f.startsWith(OUT)),
  ];
  for (const item of items)
    if (!matches(IGNORED, item) && !matches(covers, item)) problems.push(`${item} is in the app with no license`);
  return problems;
}
