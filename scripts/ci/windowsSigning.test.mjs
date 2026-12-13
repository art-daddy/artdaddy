import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  chooseSigning,
  judgeSignatures,
  OPTIONAL_VARIABLES,
  PROVIDERS,
  readSigningLog,
  reportedSecrets,
  signCommandOverlay,
  signedKind,
  signingProblems,
} from "./windowsSigning.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8").replace(/\r\n/g, "\n");

const KEY_VAULT = PROVIDERS["azure-key-vault"].secrets;
const ESIGNER = PROVIDERS.esigner.secrets;
const EVERY_SECRET = [...KEY_VAULT, ...ESIGNER];
// What the workflow reports: whether each secret it hands over is set.
const present = (names) =>
  Object.fromEntries(EVERY_SECRET.map((name) => [name, names.includes(name)]));
const choose = (provider, { dryRun = false, publish = false, secrets = [] } = {}) =>
  chooseSigning({ provider, dryRun, publish, present: present(secrets) });

describe("choosing the Authenticode signer", () => {
  it("knows the two providers by the secrets each one needs", () => {
    expect(KEY_VAULT).toEqual([
      "AZURE_KEY_VAULT_URL",
      "AZURE_KEY_VAULT_CERTIFICATE",
      "AZURE_KEY_VAULT_TENANT_ID",
      "AZURE_KEY_VAULT_CLIENT_ID",
      "AZURE_KEY_VAULT_CLIENT_SECRET",
    ]);
    expect(ESIGNER).toEqual(["ESIGNER_USERNAME", "ESIGNER_PASSWORD", "ESIGNER_TOTP_SECRET"]);
  });

  it("builds unsigned, as before, when no provider is named, whatever secrets happen to be set", () => {
    for (const provider of [undefined, "", "  "])
      for (const publish of [false, true])
        for (const secrets of [[], EVERY_SECRET])
          expect(choose(provider, { publish, secrets })).toBe("off");
  });

  it("signs with the named provider once every secret it needs is set", () => {
    expect(choose("azure-key-vault", { publish: true, secrets: KEY_VAULT })).toBe(
      "azure-key-vault",
    );
    expect(choose(" eSigner ", { publish: true, secrets: ESIGNER })).toBe("esigner");
  });

  it("refuses a named provider with a secret missing, naming every missing one, rather than shipping unsigned", () => {
    expect(() => choose("azure-key-vault", { secrets: KEY_VAULT.slice(0, 3) })).toThrow(
      /AZURE_KEY_VAULT_CLIENT_ID, AZURE_KEY_VAULT_CLIENT_SECRET/,
    );
    expect(() => choose("esigner", { secrets: [...KEY_VAULT, "ESIGNER_USERNAME"] })).toThrow(
      /ESIGNER_PASSWORD, ESIGNER_TOTP_SECRET/,
    );
  });

  it("refuses a provider whose secrets the workflow does not hand over, rather than calling them unset", () => {
    // The workflow reports only the secrets it hands to its signing steps, as HAS_<secret>.
    const env = Object.fromEntries(ESIGNER.map((name) => [`HAS_${name}`, "true"]));
    env.HAS_ESIGNER_TOTP_SECRET = "false";
    const reported = reportedSecrets(env);
    expect(reported).toEqual({
      ESIGNER_USERNAME: true,
      ESIGNER_PASSWORD: true,
      ESIGNER_TOTP_SECRET: false,
    });
    const pick = (provider) =>
      chooseSigning({ provider, dryRun: false, publish: true, present: reported });
    expect(() => pick("azure-key-vault")).toThrow(
      new RegExp(`does not hand these secrets to its signing steps: ${KEY_VAULT.join(", ")}$`),
    );
    expect(() => pick("esigner")).toThrow(/not set: ESIGNER_TOTP_SECRET$/);
    expect(
      chooseSigning({ provider: "esigner", present: { ...reported, ESIGNER_TOTP_SECRET: true } }),
    ).toBe("esigner");
  });

  it("refuses a provider it does not know rather than guessing one", () => {
    for (const provider of ["azure", "signpath", "esigner-cka", "off"])
      expect(() => choose(provider, { secrets: EVERY_SECRET }), provider).toThrow(
        /azure-key-vault, esigner/,
      );
  });

  it("dry-runs with a throwaway certificate whatever provider is set, and never publishes", () => {
    expect(choose("", { dryRun: true })).toBe("dry-run");
    expect(choose("azure-key-vault", { dryRun: true, secrets: KEY_VAULT })).toBe("dry-run");
    expect(choose("no-such-provider", { dryRun: true })).toBe("dry-run");
    expect(() => choose("", { dryRun: true, publish: true })).toThrow(/publish/);
    expect(() => choose("esigner", { dryRun: true, publish: true, secrets: ESIGNER })).toThrow(
      /publish/,
    );
  });

  it("is off only when nothing asks to sign, and never signs short of a secret or publishes a dry run", () => {
    // A secret is set, not set, or not handed over by the workflow at all.
    const secrets = fc.record(
      Object.fromEntries(
        EVERY_SECRET.map((name) => [name, fc.constantFrom(true, false, undefined)]),
      ),
    );
    const provider = fc.oneof(
      fc.constantFrom("", " ", "azure-key-vault", "esigner", "Azure-Key-Vault", "ESIGNER "),
      fc.string(),
    );
    fc.assert(
      fc.property(provider, fc.boolean(), fc.boolean(), secrets, (name, dryRun, publish, has) => {
        let mode = null;
        try {
          mode = chooseSigning({ provider: name, dryRun, publish, present: has });
        } catch {
          mode = null;
        }
        const named = name.trim() !== "";
        if (!dryRun && !named) expect(mode).toBe("off");
        if (mode === "off") expect(dryRun || named).toBe(false);
        if (dryRun) expect(mode).toBe(publish ? null : "dry-run");
        if (mode && PROVIDERS[mode])
          for (const secret of PROVIDERS[mode].secrets) expect(has[secret]).toBe(true);
      }),
    );
  });
});

describe("the sign command handed to tauri", () => {
  const shell = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  const script = "D:\\a\\artdaddy\\artdaddy\\scripts\\ci\\windowsSigning.ps1";

  it("runs the sign script on the one file tauri names, and changes nothing else in the configuration", () => {
    const overlay = signCommandOverlay({ shell, script });
    expect(Object.keys(overlay)).toEqual(["bundle"]);
    expect(Object.keys(overlay.bundle)).toEqual(["windows"]);
    expect(Object.keys(overlay.bundle.windows)).toEqual(["signCommand"]);
    const { cmd, args } = overlay.bundle.windows.signCommand;
    expect(cmd).toBe(shell);
    // tauri puts the file in place of %1 only when %1 is a whole argument.
    expect(args.filter((arg) => arg.includes("%1"))).toEqual(["%1"]);
    expect(args[args.indexOf("-File") + 1]).toBe(script);
    expect(args.slice(args.indexOf("-File") + 2)).toEqual(["-Action", "sign", "-Path", "%1"]);
    expect(JSON.parse(JSON.stringify(overlay))).toEqual(overlay);
  });

  it("refuses a path that is not absolute: tauri runs the command from src-tauri, and NSIS from its own folder", () => {
    for (const bad of [
      "pwsh.exe",
      "scripts\\ci\\windowsSigning.ps1",
      "\\scripts\\x.ps1",
      "C:relative.ps1",
      "",
    ]) {
      expect(() => signCommandOverlay({ shell: bad, script }), bad).toThrow(/absolute/);
      expect(() => signCommandOverlay({ shell, script: bad }), bad).toThrow(/absolute/);
    }
  });
});

describe("what each signing was for", () => {
  it("tells the kinds of file a release build signs apart by where tauri and NSIS hand them over", () => {
    const repo = "D:\\a\\artdaddy\\artdaddy\\src-tauri";
    expect(signedKind(`${repo}\\binaries\\artdaddy-ffmpeg-x86_64-pc-windows-msvc.exe`)).toBe(
      "sidecar",
    );
    expect(signedKind(`${repo}\\target\\release\\artdaddy.exe`)).toBe("app");
    expect(signedKind(`${repo}\\resources\\whisper\\whisper.dll`)).toBe("resource");
    expect(
      signedKind(`${repo}\\target\\release\\resources\\ms-playwright\\winldd-1007\\PrintDeps.exe`),
    ).toBe("resource");
    expect(
      signedKind(`${repo}\\target\\release\\nsis\\x64\\Plugins\\x86-unicode\\nsis_tauri_utils.dll`),
    ).toBe("nsis-plugin");
    // NSIS hands over its temporary uninstaller, by a short (8.3) path when the temp folder has one.
    expect(signedKind("C:\\TEMPOR~1\\NSIS~1\\nst5A3B.tmp")).toBe("uninstaller");
    expect(
      signedKind(`${repo}\\target\\release\\bundle\\nsis\\ArtDaddy_0.31.0_x64-setup.exe`),
    ).toBe("installer");
    expect(signedKind("C:/elsewhere/odd.bin")).toBe("other");
  });
});

describe("the log of what was signed", () => {
  const OURS = "A".repeat(40);
  const line = (path, signer = OURS, attempts = 1) =>
    `2026-12-13T15:00:00.0000000Z\t${path}\t${signer}\t${attempts}`;

  it("reads the lines the sign script appends, a Windows line end or byte-order mark included", () => {
    const text = `\uFEFF${line("C:\\a\\x.exe")}\r\n${line("C:\\a\\y.dll", OURS, 2)}\r\n\r\n`;
    expect(readSigningLog(text)).toEqual([
      {
        time: "2026-12-13T15:00:00.0000000Z",
        path: "C:\\a\\x.exe",
        signer: OURS,
        attempts: 1,
        kind: "other",
      },
      {
        time: "2026-12-13T15:00:00.0000000Z",
        path: "C:\\a\\y.dll",
        signer: OURS,
        attempts: 2,
        kind: "other",
      },
    ]);
  });

  it("refuses a line it cannot read rather than counting around it", () => {
    expect(() => readSigningLog("C:\\a\\x.exe\tno-signer")).toThrow(/line 1/);
    expect(() => readSigningLog(line("C:\\a\\x.exe", OURS, 0))).toThrow(/line 1/);
  });

  it("accepts one certificate across the build, the expected one when it is known", () => {
    const entries = readSigningLog([line("C:\\a\\x.exe"), line("C:\\a\\y.dll")].join("\n"));
    expect(signingProblems(entries, {})).toEqual({ signer: OURS, problems: [] });
    expect(signingProblems(entries, { expect: OURS.toLowerCase() }).problems).toEqual([]);
  });

  it("refuses a build that signed nothing, two certificates in one build, or the wrong one", () => {
    expect(signingProblems([], {}).problems.join("\n")).toMatch(/nothing was signed/);
    const two = readSigningLog(
      [line("C:\\a\\x.exe"), line("C:\\a\\y.dll", "B".repeat(40))].join("\n"),
    );
    expect(signingProblems(two, {}).problems.join("\n")).toMatch(/2 certificates/);
    const one = readSigningLog(line("C:\\a\\x.exe"));
    expect(signingProblems(one, { expect: "C".repeat(40) }).problems.join("\n")).toMatch(
      /expected C{40}/i,
    );
  });
});

describe("judging the signatures a check found", () => {
  const OURS = "A".repeat(40);
  const VENDOR = "B".repeat(40);
  const fact = (name, over = {}) => ({
    path: `C:\\t\\ArtDaddyCandidate\\${name}`,
    name,
    status: "Valid",
    signer: OURS,
    subject: "CN=ArtDaddy",
    timestamped: true,
    ...over,
  });
  const installed = [
    fact("artdaddy.exe"),
    fact("uninstall.exe"),
    fact("artdaddy-ffmpeg.exe"),
    fact("vcruntime140.dll", { signer: VENDOR, subject: "CN=Microsoft Corporation" }),
  ];
  const rules = {
    required: ["artdaddy.exe", "uninstall.exe"],
    ours: ["artdaddy.exe", "uninstall.exe"],
    signer: OURS,
  };

  it("passes a tree where every executable is valid and timestamped, and ours where it must be", () => {
    expect(judgeSignatures(installed, rules)).toEqual([]);
    expect(judgeSignatures(installed, { ...rules, signer: OURS.toLowerCase() })).toEqual([]);
  });

  it("names every file that is unsigned, invalid or not timestamped", () => {
    const facts = [
      ...installed,
      fact("artdaddy-yt-dlp.exe", {
        status: "NotSigned",
        signer: "",
        subject: "",
        timestamped: false,
      }),
      fact("ggml.dll", { status: "HashMismatch" }),
      fact("whisper.dll", { timestamped: false }),
    ];
    const problems = judgeSignatures(facts, rules).join("\n");
    expect(problems).toMatch(/artdaddy-yt-dlp\.exe.*NotSigned/);
    expect(problems).toMatch(/ggml\.dll.*HashMismatch/);
    expect(problems).toMatch(/whisper\.dll.*not timestamped/);
    expect(judgeSignatures(facts, rules)).toHaveLength(3);
  });

  it("refuses a file that must be ours but carries someone else's valid signature", () => {
    const facts = installed.map((f) => (f.name === "uninstall.exe" ? { ...f, signer: VENDOR } : f));
    expect(judgeSignatures(facts, rules).join("\n")).toMatch(/uninstall\.exe.*not signed by/);
    expect(judgeSignatures(installed, { ...rules, ours: ["*"] }).join("\n")).toMatch(
      /vcruntime140\.dll.*not signed by/,
    );
  });

  it("refuses a check that found nothing, or missed a file it must find", () => {
    expect(judgeSignatures([], rules).join("\n")).toMatch(/no executable/);
    const facts = installed.filter((f) => f.name !== "uninstall.exe");
    expect(judgeSignatures(facts, rules).join("\n")).toMatch(/uninstall\.exe.*missing/);
  });

  it("cannot judge whose a file is without knowing our certificate", () => {
    expect(() => judgeSignatures(installed, { ...rules, signer: "" })).toThrow(/certificate/);
  });
});

describe("the Windows release workflow signs only when asked", () => {
  const yml = read(".github", "workflows", "windows-release.yml");

  /** The build job's steps, each as its own lines with comments left out. */
  const steps = (() => {
    const lines = yml.split("\n");
    const start = lines.indexOf("  build:");
    const end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
    const out = [];
    for (const l of lines.slice(start + 1, end < 0 ? lines.length : end)) {
      if (/^\s*#/.test(l)) continue;
      if (/^ {6}- /.test(l)) out.push([l]);
      else if (out.length && /^ {8}/.test(l)) out.at(-1).push(l);
    }
    return out.map((s) => s.join("\n"));
  })();
  const named = (name) => {
    const found = steps.filter((s) => s.includes(`name: ${name}`));
    expect(found, name).toHaveLength(1);
    return found[0];
  };
  const CHOOSE = "Choose the Authenticode signer";
  const SETUP = "Set up the Authenticode signer";
  const BUILD = "Build the NSIS installer";
  // Key Vault signs inside the build (tauri calls the sign script); eSigner's tool logs in once, at set-up.
  const NEEDS = { "azure-key-vault": [SETUP, BUILD], esigner: [SETUP] };
  /** The providers whose secrets the workflow hands over (any secret of theirs it names at all). */
  const wired = Object.keys(PROVIDERS).filter((provider) =>
    PROVIDERS[provider].secrets.some((secret) => yml.includes(`secrets.${secret} `)),
  );

  it("offers the dry run as a QA input that is off unless asked", () => {
    expect(yml).toMatch(
      /^ {6}authenticode_dry_run:\n {8}description: "QA only: [^\n]*"\n {8}type: boolean\n {8}default: false\n/m,
    );
  });

  it("chooses the signer before anything is built, from whether each secret is set and never its value", () => {
    const choose = named(CHOOSE);
    expect(choose).toMatch(/^ {8}id: authenticode$/m);
    expect(choose).not.toMatch(/^ {8}if:/m);
    expect(choose).toMatch(
      /^ {10}WINDOWS_SIGNING_PROVIDER: \$\{\{ vars\.WINDOWS_SIGNING_PROVIDER \}\}$/m,
    );
    expect(choose).toMatch(
      /^ {10}AUTHENTICODE_DRY_RUN: \$\{\{ inputs\.authenticode_dry_run \}\}$/m,
    );
    expect(choose).toMatch(/^ {10}PUBLISH: \$\{\{ inputs\.publish \}\}$/m);
    expect(wired.length).toBeGreaterThan(0);
    const reported = wired.flatMap((provider) => PROVIDERS[provider].secrets);
    for (const secret of reported)
      expect(choose, secret).toContain(`          HAS_${secret}: \${{ secrets.${secret} != '' }}`);
    expect(choose.match(/secrets\./g)).toHaveLength(reported.length);
    expect(choose).toMatch(/node scripts\/ci\/windowsSigning\.mjs choose/);
    const at = (name) => steps.findIndex((s) => s.includes(`name: ${name}`));
    expect(at(CHOOSE)).toBeLessThan(steps.findIndex((s) => s.includes("run: npm ci")));
    expect(at(CHOOSE)).toBeLessThan(at(SETUP));
    expect(at(SETUP)).toBeLessThan(at(BUILD));
  });

  it("gives tauri the sign command only when a signer was set up, through the one build line", () => {
    const build = named(BUILD);
    // Spelled in pieces: brand.drift.test.ts counts every line in scripts/ that runs a bundle build.
    const line = `          & npx tauri ${"build"} --bundles nsis @authenticode`;
    expect(yml.split("\n").filter((l) => /tauri build/.test(l) && !/^\s*#/.test(l))).toEqual([
      line,
    ]);
    expect(build).toContain("          $authenticode = @()\n");
    expect(build).toContain(
      "          if ($env:ARTDADDY_TAURI_SIGN_CONFIG) { $authenticode = @('--config', $env:ARTDADDY_TAURI_SIGN_CONFIG) }\n",
    );
  });

  it("hands a provider's secrets, all or none, only to the steps that sign, and only when that provider was chosen", () => {
    expect(Object.keys(NEEDS).sort()).toEqual(Object.keys(PROVIDERS).sort());
    for (const [provider, { secrets }] of Object.entries(PROVIDERS))
      for (const secret of secrets) {
        const uses = yml
          .split("\n")
          .filter((l) => l.includes(`secrets.${secret} `) && !l.includes(`HAS_${secret}:`));
        expect(uses, secret).toHaveLength(wired.includes(provider) ? NEEDS[provider].length : 0);
        for (const use of uses)
          expect(use, secret).toBe(
            `          ${secret}: \${{ steps.authenticode.outputs.mode == '${provider}' && secrets.${secret} || '' }}`,
          );
        for (const step of wired.includes(provider) ? NEEDS[provider] : [])
          expect(named(step), `${secret} in ${step}`).toContain(`          ${secret}: `);
      }
  });

  it("runs every signing and checking step only when a signer was chosen", () => {
    const signing = steps.filter((s) =>
      /windowsSigning\.(ps1|mjs (verify|overlay))|ARTDADDY_(TAURI_)?SIGN_|authenticode\\/.test(s),
    );
    expect(signing.length).toBeGreaterThanOrEqual(4);
    for (const step of signing)
      if (!step.includes(`name: ${BUILD}`))
        expect(step).toMatch(/^ {8}if: .*steps\.authenticode\.outputs\.mode != 'off'/m);
  });

  it("checks the signatures of the installer, its plugins and the installed app before anything is published", () => {
    const at = (pattern) => steps.findIndex((s) => pattern.test(s));
    const publish = at(/name: Publish /);
    const bundle = at(/windowsSigning\.mjs verify[^\n]*--ours '\*'/);
    const installed = at(
      /windowsSigning\.mjs verify[^\n]*--required '?artdaddy\.exe,uninstall\.exe/,
    );
    expect(bundle).toBeGreaterThan(steps.findIndex((s) => s.includes(`name: ${BUILD}`)));
    expect(installed).toBeGreaterThan(at(/name: Install and paint/));
    expect(Math.max(bundle, installed)).toBeLessThan(publish);
  });

  it("reads each optional repository variable it documents, by the same name in the workflow and the script", () => {
    expect(OPTIONAL_VARIABLES.length).toBeGreaterThan(0);
    const script = read("scripts", "ci", "windowsSigning.ps1");
    for (const variable of OPTIONAL_VARIABLES) {
      expect(named(SETUP), variable).toContain(`          ${variable}: \${{ vars.${variable} }}`);
      expect(script, variable).toContain(`$env:${variable}`);
    }
  });
});
