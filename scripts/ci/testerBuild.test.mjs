import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { describe, expect, it, onTestFinished } from "vitest";

import { HANG_TIMEOUT_MS } from "../../src/test/busyPc.ts";
import { PUBLIC_SERVER, TESTER_ENV, notInForce, pageProblems } from "./testerBuild.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => readFileSync(path.join(REPO, file), "utf8").replace(/\r\n/g, "\n");

describe("the page of the testers' app", () => {
  // As the build writes them: config.ts's own constant, and the address the build was given.
  const constant = `const a="${PUBLIC_SERVER}",b=["https://earlier.example"];`;
  const signIn = `const c="${TESTER_ENV.VITE_DEV_SIGN_IN_URL}";`;
  const built = (server) => `${constant}const d="${server}";`;

  it("names the public server once, to compare with, and uses its own", () => {
    expect(pageProblems([built(TESTER_ENV.VITE_API_BASE_URL), signIn])).toEqual([]);
  });

  it("is refused when it uses the public server, another one, or the public sign-in page", () => {
    const text = (...scripts) => pageProblems(scripts).join("\n");
    expect(text(built(PUBLIC_SERVER), signIn)).toMatch(/2 times, not once/);
    // A page that carries both servers still uses the public one somewhere.
    expect(text(built(TESTER_ENV.VITE_API_BASE_URL), built(PUBLIC_SERVER), signIn)).toMatch(
      /3 times, not once/,
    );
    expect(text(built("http://127.0.0.1:8000"), signIn)).toMatch(
      /does not carry VITE_API_BASE_URL/,
    );
    expect(text(built(TESTER_ENV.VITE_API_BASE_URL))).toMatch(
      /does not carry VITE_DEV_SIGN_IN_URL/,
    );
    expect(text()).not.toBe("");
  });

  it("is compared with the address the public app really uses, and opens the one page the desktop side allows", () => {
    expect(read("src/api/config.ts")).toContain(`const PRODUCTION_API = "${PUBLIC_SERVER}";`);
    expect(read("src-tauri/src/build_profile.rs")).toContain(
      `pub const TESTER_SIGN_IN_PAGE: &str = "${TESTER_ENV.VITE_DEV_SIGN_IN_URL}";`,
    );
  });

  it("is not built by a step that still has the public address", () => {
    expect(notInForce(TESTER_ENV)).toEqual([]);
    expect(notInForce({ ...TESTER_ENV, VITE_API_BASE_URL: PUBLIC_SERVER })).toHaveLength(1);
    expect(notInForce({})).toHaveLength(3);
  });
});

describe("a release workflow started for the testers", () => {
  const RELEASES = ["windows-release.yml", "macos-release.yml", "linux-release.yml"];

  /** Every job with the text of its steps, comments left out. */
  const jobsOf = (file) => {
    const jobs = [];
    const lines = read(`.github/workflows/${file}`).split("\n");
    for (const line of lines.slice(lines.indexOf("jobs:") + 1)) {
      if (/^\s*#/.test(line)) continue;
      const name = /^ {2}([\w-]+):$/.exec(line)?.[1];
      if (name) jobs.push({ name, steps: [] });
      else if (/^ {6}- /.test(line)) jobs.at(-1).steps.push(line);
      else if (jobs.at(-1).steps.length > 0)
        jobs.at(-1).steps.push(`${jobs.at(-1).steps.pop()}\n${line}`);
    }
    return jobs;
  };
  /** Whether a step runs in a run with these inputs. What a condition asks of an earlier step is taken as met. */
  const runs = (step, inputs) => {
    const condition = (/^ {6}(?:- | {2})if: (.+)$/m.exec(step)?.[1] ?? "true")
      .replace(/^\$\{\{|\}\}$/g, "")
      .replace(/always\(\)|steps\.[\w.-]+ != '[^']*'/g, "true");
    return Boolean(runInNewContext(condition, { inputs }));
  };
  const steps = (file, inputs) =>
    jobsOf(file)
      .find((job) => job.name === "build")
      .steps.filter((step) => runs(step, inputs));
  const BUILD_ONLY = {
    publish: false,
    enable_auto_update: false,
    checks_only: false,
    artifact_run_id: "",
  };
  const TESTERS = { ...BUILD_ONLY, tester: true };
  const PUBLIC = { ...BUILD_ONLY, tester: false };
  const RELEASE = { ...PUBLIC, publish: true, enable_auto_update: true };
  const builds = (all) => all.filter((step) => /npx tauri build/.test(step));

  /** The inputs a workflow declares, each with a value that asks for what it is there for. */
  const declared = (file) => {
    const [head] = read(`.github/workflows/${file}`).split("\njobs:\n");
    return [...head.matchAll(/^ {6}(\w+):\n((?: {8}.*\n)+)/gm)].map(([, name, rest]) => [
      name,
      /^ {8}type: boolean$/m.test(rest) ? true : "1",
    ]);
  };
  // These say which engine to build, or only describe what another input asks for.
  const HARMLESS = ["tester", "whisper_ref", "release_tag", "artifact_head_sha"];

  // Every other input asks for something a testers' run cannot give: a release, an update, or the check of a build that
  // exists, which fetches the public app. A new input counts as one until it is listed above.
  it.each(RELEASES)("%s stops at its first step when asked for more than their app", (file) => {
    const more = declared(file).filter(([name]) => !HARMLESS.includes(name));
    expect(more.length).toBeGreaterThan(1);
    const jobs = jobsOf(file);
    expect(jobs.length).toBeGreaterThan(0);
    for (const { name: job, steps } of jobs) {
      const [first] = steps;
      const said = /run: \|\n\s+echo "::error::(.*)"\n\s+exit 1/.exec(first)?.[1];
      expect(said, job).toMatch(/^tester cannot be combined with/);
      for (const [input, value] of more) {
        expect(runs(first, { ...TESTERS, [input]: value }), `${job}: ${input}`).toBe(true);
        expect(said, `${job}: ${input}`).toContain(input);
      }
      expect(runs(first, TESTERS), job).toBe(false);
      expect(runs(first, { ...Object.fromEntries(more), tester: false }), job).toBe(false);
    }
  });

  it.each(RELEASES)(
    "%s builds their app, signs and publishes nothing, and keeps it for a day",
    (file) => {
      const running = steps(file, TESTERS);
      expect(builds(running)).toHaveLength(1);
      expect(builds(running)[0]).toContain("--config src-tauri/tauri.tester.conf.json");
      for (const step of running)
        expect(step).not.toMatch(
          /SIGNING_PRIVATE_KEY|APPLE_|verify-release-signature|publishReleaseAssets/,
        );
      // The addresses are set and read back before the build, and the page is checked before anything is handed out.
      const order = [
        /testerBuild\.mjs env/,
        /testerBuild\.mjs require/,
        /npx tauri build/,
        /testerBuild\.mjs page dist\/assets/,
        /name: artdaddy-test-/,
      ].map((text) => running.findIndex((step) => text.test(step)));
      expect(order[0]).toBeGreaterThan(0);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      const uploads = running.filter((step) => step.includes("actions/upload-artifact"));
      const installers = uploads.filter((step) =>
        /name: artdaddy-(windows|linux|test|macos-\$)/.test(step),
      );
      expect(installers).toHaveLength(1);
      expect(installers[0]).toMatch(/name: artdaddy-test-/);
      expect(installers[0]).toMatch(/retention-days: 1$/m);
    },
  );

  it.each(RELEASES)("%s is the release it was when it is not", (file) => {
    for (const release of [RELEASE, PUBLIC]) {
      const running = steps(file, release);
      expect(builds(running)).toHaveLength(1);
      expect(running.join("\n")).not.toMatch(/tauri\.tester\.conf|testerBuild\.mjs|artdaddy-test-/);
      expect(running.some((step) => step.includes("publishReleaseAssets.mjs"))).toBe(
        release.publish,
      );
    }
    // The one name that depends on the input is the public app's without it. The Linux one needs none: the testers get
    // only its AppImage, which is never installed under a name.
    const choices = [
      ...read(`.github/workflows/${file}`).matchAll(/inputs\.tester && '[^']*' \|\| '([^']*)'/g),
    ];
    expect(choices.map((m) => m[1])).toEqual(file === "linux-release.yml" ? [] : ["artdaddy"]);
  });

  /** The lines under a step's `key: |`, as the workflow means them. */
  const block = (step, key) => {
    const lines = step.split("\n");
    const at = lines.findIndex((line) => line.trim() === `${key}: |`);
    const indent = lines[at].search(/\S/) + 2;
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((line) => line.trim() && line.search(/\S/) < indent);
    return rest.slice(0, end < 0 ? undefined : end).map((line) => line.slice(indent));
  };

  /** A runner's own shell. On Windows it is Git's: the PATH's `bash` can be WSL's. */
  const shell = () => {
    if (process.platform !== "win32") return "bash";
    const git = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
    return path.resolve(git, "..", "..", "..", "usr", "bin", "bash.exe");
  };

  // What only a runner has, or what takes it an hour. Each leaves in the folder what the real one would, as far as the
  // steps look: tauri makes the packages it is asked for (every kind when it is not told), an AppImage unpacks itself,
  // and an app that is still open when its time is up ends with 124.
  const STAND_INS = `
export PATH="/usr/bin:$PATH"
npx() {
  kinds=appimage,deb,rpm
  while [ $# -gt 0 ]; do
    if [ "$1" = --bundles ]; then kinds="$2"; fi
    shift
  done
  for kind in $(echo "$kinds" | tr , ' '); do
    mkdir -p "src-tauri/target/release/bundle/$kind"
    case "$kind" in
      appimage) cp an.AppImage src-tauri/target/release/bundle/appimage/app.AppImage ;;
      *) echo package > "src-tauri/target/release/bundle/$kind/app.$kind" ;;
    esac
  done
}
node() {
  case "$*" in
    *externalBin*) echo "artdaddy-ffmpeg artdaddy-browser" ;;
    *voiceFilterPin*) echo "resources/voice.bin $(sha256sum < /dev/null | cut -d' ' -f1)" ;;
  esac
}
dpkg-deb() {
  case "$1" in
    -x)
      mkdir -p "$3/usr/bin" "$3/resources/licences"
      touch "$3/usr/bin/artdaddy" "$3/resources/licences/index.json"
      ;;
    --fsys-tarfile) tar -cf - -C deb-root usr/bin/artdaddy ;;
  esac
}
dpkg-query() { echo "ffmpeg: $2"; }
xvfb-run() { return 124; }
sudo() { :; }
`;
  const AN_APPIMAGE = `#!/bin/bash
mkdir -p squashfs-root/resources/licences
touch squashfs-root/resources/{artdaddy-browser.mjs,voice.bin,licences/index.json}
for program in artdaddy-ffmpeg artdaddy-browser; do
  echo '#!/bin/sh' > "squashfs-root/$program"
  chmod +x "squashfs-root/$program"
done
`;

  /** Somewhere to run the steps of a run as GitHub does: each in a shell of its own that stops at the first failure,
   *  with what an expression stands for written in first. Every secret it names is there. */
  const runner = (inputs) => {
    mkdirSync(path.join(REPO, "reports"), { recursive: true });
    const folder = mkdtempSync(path.join(REPO, "reports", "tester-build-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const put = (file, text) => writeFileSync(path.join(folder, file), text);
    put("an.AppImage", AN_APPIMAGE);
    const outputs = {};
    const fill = (text) =>
      text.replace(/\$\{\{ *(.+?) *\}\}/g, (_, expression) => {
        const [, id, name] = /^steps\.([\w-]+)\.outputs\.(\w+)$/.exec(expression) ?? [];
        if (id) return outputs[id]?.[name] ?? "";
        const input = /^inputs\.(\w+)$/.exec(expression)?.[1];
        return input ? String(inputs[input]) : "given";
      });
    /** Runs a step and returns what it printed. */
    const run = async (step) => {
      const env = [...step.matchAll(/^ {10}([A-Z_]+): (.+)$/gm)].map((m) => [m[1], fill(m[2])]);
      put("step.sh", STAND_INS + fill(block(step, "run").join("\n")).replaceAll("/tmp/", "./"));
      put("output", "");
      const options = {
        cwd: folder,
        env: { ...process.env, ...Object.fromEntries(env), GITHUB_OUTPUT: "output" },
      };
      const [failure, printed] = await new Promise((done) =>
        execFile(shell(), ["-e", "step.sh"], options, (error, stdout, stderr) =>
          done([error, stdout + stderr]),
        ),
      );
      expect(failure, `${step.split("\n")[0].trim()}\n${printed}`).toBeNull();
      const written = readFileSync(path.join(folder, "output"), "utf8").matchAll(/^(\w+)=(.*)$/gm);
      outputs[/^ {8}id: ([\w-]+)$/m.exec(step)?.[1]] = Object.fromEntries(
        [...written].map((m) => [m[1], m[2]]),
      );
      return printed;
    };
    return { folder, fill, run };
  };

  const looksAtPackages = (step) => /npx tauri build|release\/bundle/.test(step);

  // The testers' Debian package would own the same programs in /usr/bin as the public one, so it cannot be installed
  // beside it. macOS's own bash is too old for the public step (it has no mapfile).
  it.skipIf(process.platform === "darwin").each([
    ["a testers' run makes and hands out the AppImage alone", TESTERS, ["AppImage"]],
    ["a public run makes and hands out both packages", PUBLIC, ["AppImage", "deb"]],
    ["a release makes and hands out both packages", RELEASE, ["AppImage", "deb"]],
  ])(
    "on Linux %s",
    async (_, inputs, packages) => {
      const { folder, fill, run } = runner(inputs);
      const running = steps("linux-release.yml", inputs);
      for (const step of running.filter(looksAtPackages)) await run(step);
      const kinds = (files) =>
        files.map((file) => path.extname(file).slice(1)).sort((a, b) => a.localeCompare(b));

      const bundle = path.join(folder, "src-tauri/target/release/bundle");
      const made = readdirSync(bundle, { recursive: true });
      expect(kinds(made.filter((file) => path.extname(file)))).toEqual(packages);

      const [upload, ...others] = running.filter((step) =>
        /upload-artifact[^]*name: artdaddy-/.test(step),
      );
      expect(others).toEqual([]);
      const handedOut = block(upload, "path")
        .map(fill)
        // A release's AppImage has its signature beside it.
        .filter((file) => !file.endsWith(".AppImage.sig"));
      expect(kinds(handedOut)).toEqual(packages);
      for (const file of handedOut) expect(existsSync(path.join(folder, file)), file).toBe(true);
    },
    HANG_TIMEOUT_MS,
  );

  it("on Linux their AppImage passes every check the public one does", () => {
    const checks = (inputs) =>
      block(steps("linux-release.yml", inputs).filter(looksAtPackages).at(-1), "run")
        .filter((line) => line.trim())
        .join("\n");
    const withoutDebian = checks(PUBLIC)
      .replace(/^mapfile -t DEB_BINS[^]*^echo "Installed Debian app.*\n/m, "")
      .replace(/^.*\bDEB\b.*\n?/gm, "")
      .replace("squashfs-root deb-root", "squashfs-root");
    expect(checks(TESTERS)).toBe(withoutDebian.trimEnd());
  });

  // With an Apple identity in the repository the release is signed with it; the testers' app never is.
  it(
    "on a Mac says at the end how the app it built can be opened",
    async () => {
      const last = async (inputs) =>
        (await runner(inputs).run(steps("macos-release.yml", inputs).at(-1))).replace(/\s+/g, " ");
      expect(await last(RELEASE)).toContain(
        "Apple-signed. Gatekeeper should accept a double-click.",
      );
      const testers = await last(TESTERS);
      expect(testers).toMatch(/not signed by Apple/i);
      expect(testers).toContain("System Settings > Privacy & Security > Open Anyway");
      expect(testers).not.toMatch(/Apple-signed|should accept/);
    },
    HANG_TIMEOUT_MS,
  );
});
