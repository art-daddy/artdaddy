// Everything the installers carry that needs a licence text, and where each text comes from.
//
// `covers` names bundled items: "bin:<externalBin name>" or a path under src-tauri (the path inside the app's resource
// folder). scripts/licences.mjs fails the build when a bundled item is covered by no entry here, or when an entry
// whose items are bundled has no text. npm packages and Rust crates are not listed: they are read from the install.
//
// Text sources: `repo` a file of this repository; `file` + `url` a copy committed under licences/texts/, fetched with
// `npm run licences -- --fetch` (never typed by hand); `staged` a file inside a bundled package; `node` the licence of
// the Node.js version that is bundled; `buildConfiguration` what the staged program says it was built with.
import { YT_DLP_PIN } from "./sidecarStaging.mjs";

/** The whisper.cpp the three installers build; a test holds it equal to fetch-sidecars.mjs and the release workflows. */
export const WHISPER_VERSION = "v1.9.2";
/** The voice filter model's version; a test holds it equal to the pinned file name. */
export const SILERO_VERSION = "v6.2.0";
/** Its upstream tag, which leaves the patch zero out. */
const SILERO_TAG = SILERO_VERSION.replace(/\.0$/, "");
export const SPDX_VERSION = "v3.25.0";

/** The standard texts used for a package or crate that ships no licence file of its own. */
export const SPDX_FALLBACKS = [
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSL-1.0",
  "CC0-1.0",
  "ISC",
  "LLVM-exception",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "Unicode-3.0",
  "Unicode-DFS-2016",
  "Unlicense",
  "Zlib",
];

/** Development packages whose own code ends up in the shipped app (tailwindcss: the base styles). */
export const SHIPPED_DEV_PACKAGES = ["tailwindcss"];

/** Files beside bundled items that are not software. */
export const IGNORED = ["resources/ms-playwright/.links/**", "resources/ms-playwright/debug.log", "**/.DS_Store"];

const raw = (repo, ref, path) => `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;

const font = (file, family, folder) => ({
  id: `font-${folder}`,
  name: `${family} (font)`,
  group: "font",
  licence: "OFL-1.1",
  covers: [`resources/fonts/${file}`],
  texts: [{ file: `font-${folder}-OFL.txt`, url: raw("google/fonts", "main", `ofl/${folder}/OFL.txt`) }],
});

export const COMPONENTS = [
  {
    id: "artdaddy",
    name: "ArtDaddy",
    group: "app",
    licence: "GPL-3.0-or-later",
    always: true,
    source: "https://github.com/art-daddy/artdaddy",
    covers: ["resources/artdaddy-browser.mjs", "resources/artdaddy.mcpb", "resources/brand/**"],
    texts: [{ repo: "LICENSE" }, { repo: "THIRD-PARTY-NOTICES.md" }],
  },
  {
    id: "ffmpeg",
    name: "FFmpeg (ffmpeg and ffprobe)",
    group: "program",
    licence: "GPL-3.0-or-later",
    facts: "ffmpeg",
    note: "A separate program that ArtDaddy runs. Not changed by us.",
    covers: ["bin:artdaddy-ffmpeg", "bin:artdaddy-ffprobe"],
    // The GPL version the staged build says it is under (ffmpegFacts).
    texts: [
      { repo: "LICENSE", when: "GPL-3.0-or-later" },
      {
        when: "GPL-2.0-or-later",
        file: "ffmpeg-GPL-2.0.txt",
        url: raw("spdx/license-list-data", SPDX_VERSION, "text/GPL-2.0-or-later.txt"),
      },
    ],
  },
  {
    id: "yt-dlp",
    name: "yt-dlp",
    group: "program",
    licence: "Unlicense, with parts under their own licenses",
    version: YT_DLP_PIN.version,
    source: `https://github.com/yt-dlp/yt-dlp/tree/${YT_DLP_PIN.version}`,
    note: "A separate program that ArtDaddy runs. Not changed by us.",
    covers: ["bin:artdaddy-yt-dlp"],
    texts: [
      { file: "yt-dlp-{version}-LICENSE.txt", url: raw("yt-dlp/yt-dlp", "{version}", "LICENSE") },
      {
        file: "yt-dlp-{version}-THIRD_PARTY_LICENSES.txt",
        url: raw("yt-dlp/yt-dlp", "{version}", "THIRD_PARTY_LICENSES.txt"),
      },
    ],
  },
  {
    id: "whisper.cpp",
    name: "whisper.cpp (speech to text)",
    group: "program",
    licence: "MIT",
    version: WHISPER_VERSION,
    source: `https://github.com/ggml-org/whisper.cpp/tree/${WHISPER_VERSION}`,
    note: "Built by us from this source, with the changes in scripts/smoke-whisper.mjs of ArtDaddy's source.",
    covers: [
      "bin:artdaddy-whisper-cli",
      "resources/whisper/ggml*.dll",
      "resources/whisper/whisper*.dll",
      "resources/whisper/parakeet*.dll",
    ],
    texts: [{ file: "whisper.cpp-{version}-LICENSE.txt", url: raw("ggml-org/whisper.cpp", "{version}", "LICENSE") }],
  },
  {
    id: "vc-runtime",
    name: "Microsoft Visual C++ runtime",
    group: "program",
    licence: "Microsoft redistributable terms",
    covers: [
      "resources/whisper/msvcp140.dll",
      "resources/whisper/vcruntime140.dll",
      "resources/whisper/vcruntime140_1.dll",
      "resources/whisper/vcomp140.dll",
    ],
    texts: [{ repo: "licences/vc-runtime.txt" }],
  },
  {
    id: "silero-vad",
    name: "Silero voice activity detector (model)",
    group: "program",
    licence: "MIT",
    version: SILERO_VERSION,
    source: `https://github.com/snakers4/silero-vad/tree/${SILERO_TAG}`,
    covers: ["resources/speech/ggml-silero-*.bin"],
    texts: [{ file: "silero-vad-{version}-LICENSE.txt", url: raw("snakers4/silero-vad", SILERO_TAG, "LICENSE") }],
  },
  {
    id: "node",
    name: "Node.js",
    group: "program",
    licence: "MIT, with parts under their own licenses",
    facts: "node",
    covers: ["bin:artdaddy-browser"],
    texts: [{ node: true }],
  },
  {
    id: "playwright",
    name: "Playwright",
    group: "program",
    licence: "Apache-2.0",
    facts: "playwright",
    covers: ["resources/node_modules/playwright-core/**", "resources/ms-playwright/winldd-*/**"],
    texts: [
      { staged: "resources/node_modules/playwright-core/LICENSE" },
      { staged: "resources/node_modules/playwright-core/NOTICE" },
      { staged: "resources/node_modules/playwright-core/ThirdPartyNotices.txt" },
    ],
  },
  {
    id: "chromium",
    name: "Chromium (headless shell)",
    group: "program",
    licence: "BSD-3-Clause, with parts under their own licenses",
    facts: "chromium",
    covers: ["resources/ms-playwright/chromium_headless_shell-*/**"],
    texts: [{ staged: "resources/ms-playwright/chromium_headless_shell-*/**LICENSE.headless_shell" }],
  },
  {
    id: "playwright-ffmpeg",
    name: "FFmpeg build that comes with Playwright",
    group: "program",
    licence: "LGPL-2.1-or-later",
    facts: "playwright-ffmpeg",
    covers: ["resources/ms-playwright/ffmpeg-*/**"],
    texts: [{ buildConfiguration: true }, { staged: "resources/ms-playwright/ffmpeg-*/**COPYING.LGPLv2.1" }],
  },
  {
    id: "rust-std",
    name: "Rust standard library",
    group: "library",
    licence: "MIT OR Apache-2.0",
    always: true,
    source: "https://github.com/rust-lang/rust",
    covers: [],
    texts: [
      { file: "rust-LICENSE-MIT.txt", url: raw("rust-lang/rust", "master", "LICENSE-MIT") },
      { file: "rust-LICENSE-APACHE.txt", url: raw("rust-lang/rust", "master", "LICENSE-APACHE") },
    ],
  },
  font("Anton-Regular.ttf", "Anton", "anton"),
  font("BebasNeue-Regular.ttf", "Bebas Neue", "bebasneue"),
  font("Oswald-VF.ttf", "Oswald", "oswald"),
  font("PlayfairDisplay-VF.ttf", "Playfair Display", "playfairdisplay"),
  font("Poppins-Regular.ttf", "Poppins", "poppins"),
];
