// The page and the shell agree on what the shell tells the page (art-daddy/backlog#465): this runs the script the shell
// runs, as src-tauri/src/build_profile.rs writes it, and reads its answer the way the page does.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  SHELL_BUILD_GLOBAL,
  shellSaysProduction,
  shellSaysTestBuild,
  shellSaysTesterBuild,
} from "./buildProfile";

const rust = readFileSync(resolve(__dirname, "../../src-tauri/src/build_profile.rs"), "utf8");
const SCRIPT = /const PAGE_SCRIPT: &str =\s*r#"(.*)"#;/.exec(rust)?.[1] ?? "";
const TESTER_ANSWER = /const TESTER_ANSWER: &str = "(.*)";/.exec(rust)?.[1] ?? "";

/** The shell's script with a build's answer in it (true in the production build, false or the testers' own in the
 *  others), run in a window of its own. */
function shellRuns(answer: boolean | string): Record<string, unknown> {
  const page: Record<string, unknown> = {};
  new Function("window", SCRIPT.replace("{production}", String(answer)))(page);
  return page;
}

describe("what the shell tells the page", () => {
  it("is the script build_profile.rs hands the page", () => {
    expect(SCRIPT).toContain("{production}");
    expect(SCRIPT).toContain(`"${SHELL_BUILD_GLOBAL}"`);
  });

  it("says production in a production build, and the page cannot change it", () => {
    const page = shellRuns(true);
    const told = page[SHELL_BUILD_GLOBAL] as { production: boolean };
    expect(told).toEqual({ production: true });
    // Modules run in strict mode, where writing to a frozen or read-only property throws.
    expect(() => {
      (told as { production: boolean }).production = false;
    }).toThrow();
    expect(() => {
      page[SHELL_BUILD_GLOBAL] = { production: false };
    }).toThrow();
    expect(page[SHELL_BUILD_GLOBAL]).toBe(told);

    vi.stubGlobal(SHELL_BUILD_GLOBAL, told);
    expect(shellSaysProduction()).toBe(true);
    expect(shellSaysTestBuild()).toBe(false);
    expect(shellSaysTesterBuild()).toBe(false);
  });

  it("says test build in every other build", () => {
    const told = shellRuns(false)[SHELL_BUILD_GLOBAL];
    expect(told).toEqual({ production: false });
    vi.stubGlobal(SHELL_BUILD_GLOBAL, told);
    expect(shellSaysTestBuild()).toBe(true);
    expect(shellSaysProduction()).toBe(false);
    expect(shellSaysTesterBuild()).toBe(false);
  });

  it("says test build, and which one, in the testers' app", () => {
    const told = shellRuns(TESTER_ANSWER)[SHELL_BUILD_GLOBAL];
    expect(told).toEqual({ production: false, tester: true });
    vi.stubGlobal(SHELL_BUILD_GLOBAL, told);
    expect(shellSaysTesterBuild()).toBe(true);
    expect(shellSaysTestBuild()).toBe(true);
    expect(shellSaysProduction()).toBe(false);
  });

  it.each([
    ["no shell", undefined],
    ["null", null],
    ["no answer", {}],
    ["a string", { production: "true" }],
    ["a number", { production: 1 }],
    ["a bare true", true],
    ["the testers' word alone", { tester: true }],
  ])("is neither production nor a test build from %s", (_, value) => {
    vi.stubGlobal(SHELL_BUILD_GLOBAL, value);
    expect(shellSaysProduction()).toBe(false);
    expect(shellSaysTestBuild()).toBe(false);
    expect(shellSaysTesterBuild()).toBe(false);
  });
});
