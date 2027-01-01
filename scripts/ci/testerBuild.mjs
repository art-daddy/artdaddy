// The testers' app, "ArtDaddy Test": the release under names of its own (src-tauri/tauri.tester.conf.json), built for a
// server of its own. A release workflow started with `tester` makes it. This holds what such a run needs: the addresses,
// and the check that they are the ones the built page uses.
//
//   node scripts/ci/testerBuild.mjs env             hands the addresses to the job's later steps (GITHUB_ENV)
//   node scripts/ci/testerBuild.mjs require         fails unless this step runs with them
//   node scripts/ci/testerBuild.mjs page <folder>   fails unless the page built into that folder uses them
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** What the page is built with. The desktop side opens that one sign-in page and no other (TESTER_SIGN_IN_PAGE in
 *  src-tauri/src/build_profile.rs). */
export const TESTER_ENV = {
  VITE_API_BASE_URL:
    "https://artdaddy-preprod.whitetree-1c8dd55e.centralindia.azurecontainerapps.io",
  VITE_DEV_SIGN_IN_URL: "https://artdaddytesters.z29.web.core.windows.net/",
  VITE_ARTDADDY_ENV: "tester",
};

/** The public app's server, as src/api/config.ts writes it. */
export const PUBLIC_SERVER = "https://api.artdaddy.app";

/** The variables a step does not run with. */
export function notInForce(env) {
  return Object.entries(TESTER_ENV)
    .filter(([name, value]) => env[name] !== value)
    .map(([name, value]) => `${name} is "${env[name] ?? ""}", not "${value}"`);
}

/** What keeps a built page (the text of its scripts) from being the testers' app.
 *
 *  Every page names the public server: src/api/config.ts holds that address once, to compare others with. The address in
 *  USE is a second thing: the build writes VITE_API_BASE_URL in as text where config.ts reads it. So the public app's
 *  page has the address twice, and a testers' page has it once, beside its own server's. Found twice, it is in use. */
export function pageProblems(scripts) {
  const times = (address) => scripts.reduce((sum, text) => sum + text.split(address).length - 1, 0);
  const problems = [];
  for (const name of ["VITE_API_BASE_URL", "VITE_DEV_SIGN_IN_URL"]) {
    if (times(TESTER_ENV[name]) === 0)
      problems.push(`the built page does not carry ${name} (${TESTER_ENV[name]})`);
  }
  const named = times(PUBLIC_SERVER);
  if (named !== 1)
    problems.push(
      `the built page has ${PUBLIC_SERVER} ${named} times, not once: once is the name src/api/config.ts compares ` +
        "addresses with, and one more is an address in use",
    );
  return problems;
}

/** The text of every script in a folder. Not the source maps: they hold config.ts as it was written. */
function scriptsIn(folder) {
  return readdirSync(folder, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".js"))
    .map((name) => readFileSync(path.join(folder, name), "utf8"));
}

function main([command, folder]) {
  if (command === "env") {
    const lines = Object.entries(TESTER_ENV).map(([name, value]) => `${name}=${value}\n`);
    appendFileSync(process.env.GITHUB_ENV, lines.join(""));
    console.log(lines.join("").trimEnd());
    return 0;
  }
  let problems;
  if (command === "require") problems = notInForce(process.env);
  else if (command === "page" && folder) problems = pageProblems(scriptsIn(folder));
  else {
    console.error("usage: testerBuild.mjs env | require | page <folder>");
    return 2;
  }
  for (const problem of problems) console.error(`::error::${problem}`);
  if (problems.length === 0) console.log(`testers' build, ${command}: ok`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exit(main(process.argv.slice(2)));
