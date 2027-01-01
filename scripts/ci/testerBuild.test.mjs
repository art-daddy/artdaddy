import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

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
  const TESTERS = { tester: true, publish: false, enable_auto_update: false };
  const builds = (all) => all.filter((step) => /npx tauri build/.test(step));

  it.each(RELEASES)("%s stops at its first step when it would also publish or update", (file) => {
    const jobs = jobsOf(file);
    expect(jobs.length).toBeGreaterThan(0);
    for (const { name, steps } of jobs) {
      const first = steps[0];
      expect(first, name).toMatch(
        /run: \|\n\s+echo "::error::tester cannot be combined[^\n]*\n\s+exit 1/,
      );
      expect(runs(first, { ...TESTERS, publish: true }), name).toBe(true);
      expect(runs(first, { ...TESTERS, enable_auto_update: true }), name).toBe(true);
      expect(runs(first, TESTERS), name).toBe(false);
      expect(runs(first, { tester: false, publish: true, enable_auto_update: true }), name).toBe(
        false,
      );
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
          /SIGNING_PRIVATE_KEY|verify-release-signature|publishReleaseAssets/,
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
    for (const release of [
      { tester: false, publish: true, enable_auto_update: true },
      { tester: false, publish: false, enable_auto_update: false },
    ]) {
      const running = steps(file, release);
      expect(builds(running)).toHaveLength(1);
      expect(running.join("\n")).not.toMatch(/tauri\.tester\.conf|testerBuild\.mjs|artdaddy-test-/);
      expect(running.some((step) => step.includes("publishReleaseAssets.mjs"))).toBe(
        release.publish,
      );
    }
    // The one name that depends on the input is the public app's without it.
    const choices = [
      ...read(`.github/workflows/${file}`).matchAll(/inputs\.tester && '[^']*' \|\| '([^']*)'/g),
    ];
    expect(choices.map((m) => m[1])).toEqual(["artdaddy"]);
  });
});
