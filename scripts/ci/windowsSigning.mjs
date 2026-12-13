// Authenticode for the Windows release build (.github/workflows/windows-release.yml).
//
// Signing is OFF unless the repository variable WINDOWS_SIGNING_PROVIDER names a provider, so a
// build without it is unsigned exactly as before. Naming a provider that is not fully set up fails
// the build instead of shipping it unsigned. The QA input authenticode_dry_run signs with a
// throwaway self-signed certificate made on the runner, and refuses to publish.
//
// azure-key-vault keeps the certificate's key in an Azure Key Vault HSM and needs no secret: the
// build job signs in to Entra ID with its own GitHub (OIDC) token, which the vault's identity
// trusts only from the windows-signing environment, and the workflow puts the job there only when
// Key Vault signs. Four repository variables name the vault, the certificate and the identity.
// esigner is SSL.com's eSigner, with three repository secrets.
//
// tauri does the signing: the workflow hands its build a configuration overlay whose
// bundle.windows.signCommand runs scripts/ci/windowsSigning.ps1 on each file. tauri calls it for the
// sidecars, the app, the bundled .exe/.dll resources and NSIS plugins that are not already validly
// signed, the uninstaller (through NSIS) and the installer, and only then writes the updater's .sig
// over the signed installer. The script appends one line per signed file to a log; `verify` counts
// those lines and judges the signatures it finds in the installer and in the installed app.
//
//   node scripts/ci/windowsSigning.mjs choose
//   node scripts/ci/windowsSigning.mjs overlay <out.json> <shell.exe> <script.ps1>
//   node scripts/ci/windowsSigning.mjs verify --facts <facts.json> [--log <signed.tsv>]
//        [--required a.exe,b.dll] [--ours a.exe,b.dll|*] [--title text]

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Each provider, by the repository variables (with the shape each must have) and secrets it needs.
 * Their names are the contract with the workflow and with whoever sets the provider up.
 */
export const PROVIDERS = {
  "azure-key-vault": {
    variables: {
      AZURE_KEY_VAULT_URL: {
        shape: /^https:\/\/[a-z][0-9a-z-]{1,22}[0-9a-z]\.vault\.azure\.net\/?$/i,
        as: "a vault's address in Azure's public cloud, https://<vault name>.vault.azure.net",
      },
      AZURE_KEY_VAULT_CERTIFICATE: {
        shape: /^[0-9a-z-]{1,127}$/i,
        as: "a certificate's name in the vault (letters, digits and dashes, no version)",
      },
      AZURE_KEY_VAULT_TENANT_ID: { shape: GUID, as: "a directory (tenant) ID, which is a GUID" },
      AZURE_KEY_VAULT_CLIENT_ID: {
        shape: GUID,
        as: "an application (client) ID, which is a GUID",
      },
    },
    secrets: [],
  },
  esigner: {
    variables: {},
    secrets: ["ESIGNER_USERNAME", "ESIGNER_PASSWORD", "ESIGNER_TOTP_SECRET"],
  },
};

/** Repository variables the set-up step reads when they are set; each has a default. */
export const OPTIONAL_VARIABLES = [
  "WINDOWS_SIGNING_TIMESTAMP_URL",
  "WINDOWS_SIGNING_CERT_SHA1",
  "ESIGNER_MODE",
  "ESIGNER_CKA_URL",
  "ESIGNER_CKA_SHA256",
];

/**
 * Which signer this build uses: "off", "dry-run" or a provider's name. Throws rather than build
 * unsigned when a provider is named but cannot sign, and rather than publish a dry run. `secrets`
 * says, for each secret the workflow hands to the choosing step, whether it is set; `variables`
 * holds each repository variable's value, where a missing one counts as not set.
 */
export function chooseSigning({ provider, dryRun, publish, secrets = {}, variables = {} }) {
  if (dryRun) {
    if (publish)
      throw new Error(
        "the Authenticode dry run signs with a throwaway certificate, so it must not publish: run it with publish off",
      );
    return "dry-run";
  }
  const given = String(provider ?? "");
  if (!given.trim()) return "off";
  // Either case, as GitHub's == compares the name when it picks the job's environment; nothing else
  // may differ, since that comparison does not trim.
  const name = given.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  if (!Object.hasOwn(PROVIDERS, name))
    throw new Error(
      `WINDOWS_SIGNING_PROVIDER is "${given}", which is not one of ${Object.keys(PROVIDERS).join(", ")} (exactly, in either case); leave it empty to build unsigned`,
    );
  const needs = PROVIDERS[name];
  const unwired = needs.secrets.filter((secret) => typeof secrets[secret] !== "boolean");
  if (unwired.length)
    throw new Error(
      `WINDOWS_SIGNING_PROVIDER is ${name}, but the workflow does not hand these secrets to the step that chooses the signer: ${unwired.join(", ")}`,
    );
  const value = (variable) =>
    typeof variables[variable] === "string" ? variables[variable].trim() : "";
  const problems = [];
  const unset = Object.keys(needs.variables).filter((variable) => !value(variable));
  if (unset.length) problems.push(`these repository variables are not set: ${unset.join(", ")}`);
  const missing = needs.secrets.filter((secret) => secrets[secret] !== true);
  if (missing.length) problems.push(`these repository secrets are not set: ${missing.join(", ")}`);
  // A value is never repeated: whatever was pasted into the wrong place stays out of the log.
  for (const [variable, { shape, as }] of Object.entries(needs.variables))
    if (value(variable) && !shape.test(value(variable))) problems.push(`${variable} is not ${as}`);
  if (problems.length)
    throw new Error(`WINDOWS_SIGNING_PROVIDER is ${name}, but ${problems.join("; ")}`);
  return name;
}

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/;

/**
 * The configuration tauri merges over tauri.conf.json (its build's --config option): only the sign
 * command. Absolute paths, because tauri runs it from src-tauri and NSIS from its own folder.
 */
export function signCommandOverlay({ shell, script }) {
  for (const [what, path] of [
    ["shell", shell],
    ["script", script],
  ])
    if (typeof path !== "string" || !ABSOLUTE.test(path))
      throw new Error(`the sign command's ${what} must be an absolute Windows path, not "${path}"`);
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script];
  return {
    bundle: {
      windows: { signCommand: { cmd: shell, args: [...args, "-Action", "sign", "-Path", "%1"] } },
    },
  };
}

/** What a signed file was, from where tauri or NSIS handed it over. */
export function signedKind(path) {
  const p = String(path).replace(/\//g, "\\").toLowerCase();
  if (p.endsWith(".tmp")) return "uninstaller"; // NSIS's !uninstfinalize names a temporary file
  if (/\\bundle\\nsis\\[^\\]+\.exe$/.test(p)) return "installer";
  if (/\\plugins\\[^\\]+\\[^\\]+\.dll$/.test(p)) return "nsis-plugin";
  if (p.includes("\\binaries\\")) return "sidecar";
  if (p.includes("\\resources\\")) return "resource";
  if (/\\release\\[^\\]+\.exe$/.test(p)) return "app";
  return "other";
}

/** The sign script's log: one tab-separated line per signed file (time, path, certificate, attempts). */
export function readSigningLog(text) {
  const entries = [];
  String(text)
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (!line.trim()) return;
      const [time, path, signer, tries, ...extra] = line.split("\t");
      const attempts = Number(tries);
      if (
        extra.length ||
        !path ||
        !/^[0-9A-Fa-f]{40}$/.test(signer ?? "") ||
        !Number.isInteger(attempts) ||
        attempts < 1
      )
        throw new Error(
          `line ${index + 1} of the signing log is not "time, path, certificate, attempts": ${line}`,
        );
      entries.push({ time, path, signer: signer.toUpperCase(), attempts, kind: signedKind(path) });
    });
  return entries;
}

/** One certificate signed the whole build, and it is the expected one when that is known. */
export function signingProblems(entries, { expect } = {}) {
  const problems = [];
  if (!entries.length) problems.push("nothing was signed: tauri never ran the sign command");
  const signers = [...new Set(entries.map((entry) => entry.signer))];
  if (signers.length > 1)
    problems.push(
      `the build signed with ${signers.length} certificates (${signers.join(", ")}), not one`,
    );
  const wanted = String(expect ?? "")
    .trim()
    .toUpperCase();
  const others = signers.filter((signer) => signer !== wanted);
  if (wanted && others.length)
    problems.push(`signed with ${others.join(", ")}, expected ${wanted}`);
  return { signer: signers.length === 1 ? signers[0] : "", problems };
}

/**
 * Every executable found is validly signed and timestamped; each required name was found; each
 * name in `ours` ("*" for all) carries our certificate, where anything else may be a vendor's.
 */
export function judgeSignatures(facts, { required = [], ours = [], signer }) {
  const mine = String(signer ?? "")
    .trim()
    .toUpperCase();
  if (!mine)
    throw new Error(
      "cannot tell our files from anyone else's without our certificate's thumbprint",
    );
  const problems = [];
  if (!facts.length) problems.push("no executable was found to check");
  const found = new Set(facts.map((fact) => fact.name.toLowerCase()));
  for (const name of required)
    if (!found.has(name.toLowerCase())) problems.push(`${name} is missing: the check must find it`);
  const all = ours.includes("*");
  const ourNames = new Set(ours.map((name) => name.toLowerCase()));
  for (const fact of facts) {
    if (fact.status !== "Valid") problems.push(`${fact.path}: ${fact.status}`);
    else if (!fact.timestamped)
      problems.push(
        `${fact.path}: signed but not timestamped, so it stops verifying when the certificate expires`,
      );
    else if (
      (all || ourNames.has(fact.name.toLowerCase())) &&
      String(fact.signer).toUpperCase() !== mine
    )
      problems.push(`${fact.path}: not signed by ${mine} but by ${fact.signer} (${fact.subject})`);
  }
  return problems;
}

const cell = (value) => String(value ?? "").replace(/\|/g, "\\|");

/** The evidence, as markdown: what the build signed and what the check found. */
export function signingSummary({ title, entries, signer, facts, problems }) {
  const out = [`### Authenticode: ${title}`, ""];
  if (entries) {
    const kinds = {};
    for (const entry of entries) kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;
    const byKind = Object.entries(kinds)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `${kind} ${count}`)
      .join(", ");
    const attempts = entries.reduce((sum, entry) => sum + entry.attempts, 0);
    const files = new Set(entries.map((entry) => entry.path.toLowerCase())).size;
    out.push(
      `Signing operations this build: **${entries.length}** (${byKind || "none"}), ${files} distinct files, ` +
        `${attempts} attempts in all, certificate ${signer || "unknown"}.`,
      "",
      "| # | kind | signed file | attempts |",
      "|---|---|---|---|",
      ...entries.map(
        (entry, i) => `| ${i + 1} | ${entry.kind} | ${cell(entry.path)} | ${entry.attempts} |`,
      ),
      "",
    );
  }
  out.push(
    "| checked file | status | timestamped | signer | subject |",
    "|---|---|---|---|---|",
    ...facts.map(
      (fact) =>
        `| ${cell(fact.path)} | ${fact.status} | ${fact.timestamped ? "yes" : "no"} | ${fact.signer || "-"} | ${cell(fact.subject) || "-"} |`,
    ),
    "",
    problems.length ? `**${problems.length} problem(s):**` : "No problems.",
    ...problems.map((problem) => `- ${problem}`),
    "",
  );
  return out.join("\n");
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
const list = (value) =>
  String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

function options(args) {
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith("--") || i + 1 >= args.length)
      throw new Error(`cannot read the option ${args[i]}`);
    out[args[i].slice(2)] = args[i + 1];
  }
  return out;
}

/**
 * What the workflow reports to the step that chooses the signer: each provider's repository
 * variables by value, and as HAS_<secret> ("true" or "false") whether each of its secrets is set,
 * never a secret's value. A name the step's environment lacks is left out.
 */
export function reportedSettings(env) {
  const secrets = {};
  const variables = {};
  for (const needs of Object.values(PROVIDERS)) {
    for (const secret of needs.secrets)
      if (env[`HAS_${secret}`] !== undefined) secrets[secret] = env[`HAS_${secret}`] === "true";
    for (const variable of Object.keys(needs.variables))
      if (env[variable] !== undefined) variables[variable] = env[variable];
  }
  return { secrets, variables };
}

function main(argv, env) {
  const [command, ...args] = argv;
  if (command === "choose") {
    const mode = chooseSigning({
      provider: env.WINDOWS_SIGNING_PROVIDER,
      dryRun: env.AUTHENTICODE_DRY_RUN === "true",
      publish: env.PUBLISH === "true",
      ...reportedSettings(env),
    });
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `mode=${mode}\n`);
    console.log(
      mode === "off"
        ? "Authenticode: off. WINDOWS_SIGNING_PROVIDER is not set, so this build is unsigned."
        : `Authenticode: ${mode}`,
    );
    return 0;
  }
  if (command === "overlay") {
    const [out, shell, script] = args;
    if (!out) throw new Error("overlay needs <out.json> <shell.exe> <script.ps1>");
    writeFileSync(out, `${JSON.stringify(signCommandOverlay({ shell, script }), null, 2)}\n`);
    console.log(`sign command overlay: ${out}`);
    return 0;
  }
  if (command === "verify") {
    const opt = options(args);
    if (!opt.facts) throw new Error("verify needs --facts <facts.json>");
    const facts = readJson(opt.facts);
    if (!Array.isArray(facts)) throw new Error(`${opt.facts} is not a list of signatures`);
    const problems = [];
    let entries = null;
    let signer = String(env.ARTDADDY_SIGN_THUMBPRINT ?? "").trim();
    if (opt.log) {
      entries = readSigningLog(readFileSync(opt.log, "utf8"));
      const logged = signingProblems(entries, { expect: signer });
      problems.push(...logged.problems);
      signer ||= logged.signer;
    }
    problems.push(
      ...judgeSignatures(facts, { required: list(opt.required), ours: list(opt.ours), signer }),
    );
    const summary = signingSummary({
      title: opt.title ?? "signatures",
      entries,
      signer,
      facts,
      problems,
    });
    console.log(summary);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    for (const problem of problems) console.log(`::error::${problem}`);
    return problems.length ? 1 : 0;
  }
  throw new Error(`unknown command "${command ?? ""}": use choose, overlay or verify`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2), process.env);
  } catch (error) {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
