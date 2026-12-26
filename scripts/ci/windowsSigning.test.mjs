import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

// A namespace import, so a missing export fails the tests that use it rather than the whole file.
import * as signing from "./windowsSigning.mjs";

const {
  chooseSigning,
  judgeSignatures,
  OPTIONAL_VARIABLES,
  PROVIDERS,
  readSigningLog,
  reportedSettings,
  signCommandOverlay,
  signedKind,
  signingProblems,
} = signing;

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8").replace(/\r\n/g, "\n");

// The names are the contract with the workflow and with whoever sets up the vault or the account.
const KEY_VAULT = [
  "AZURE_KEY_VAULT_URL",
  "AZURE_KEY_VAULT_CERTIFICATE",
  "AZURE_KEY_VAULT_TENANT_ID",
  "AZURE_KEY_VAULT_CLIENT_ID",
];
const ESIGNER = ["ESIGNER_USERNAME", "ESIGNER_PASSWORD", "ESIGNER_TOTP_SECRET"];
// Well-formed stand-ins: no such vault, certificate, directory or application exists.
const VAULT = {
  AZURE_KEY_VAULT_URL: "https://example-signing.vault.azure.net/",
  AZURE_KEY_VAULT_CERTIFICATE: "example-ov-2026",
  AZURE_KEY_VAULT_TENANT_ID: "00000000-0000-4000-8000-000000000001",
  AZURE_KEY_VAULT_CLIENT_ID: "00000000-0000-4000-8000-000000000002",
};
const NO_VARIABLES = Object.fromEntries(KEY_VAULT.map((name) => [name, ""]));
/** What the workflow reports: every vault variable (empty when not set) and whether each secret is set. */
const choose = (provider, { dryRun = false, publish = false, secrets = [], variables = {} } = {}) =>
  chooseSigning({
    provider,
    dryRun,
    publish,
    secrets: Object.fromEntries(ESIGNER.map((name) => [name, secrets.includes(name)])),
    variables: { ...NO_VARIABLES, ...variables },
  });
// The build job's environment line as GitHub reads it: == ignores case and trims nothing.
const environmentFor = (provider, dryRun) =>
  String(provider ?? "").replace(/[A-Z]/g, (letter) => letter.toLowerCase()) ===
    "azure-key-vault" && !dryRun;

describe("choosing the Authenticode signer", () => {
  it("knows Key Vault by four repository variables (no secret: the job signs in with its own GitHub token) and eSigner by three secrets", () => {
    expect(Object.keys(PROVIDERS).sort()).toEqual(["azure-key-vault", "esigner"]);
    expect(Object.keys(PROVIDERS["azure-key-vault"].variables)).toEqual(KEY_VAULT);
    expect(PROVIDERS["azure-key-vault"].secrets).toEqual([]);
    expect(Object.keys(PROVIDERS.esigner.variables)).toEqual([]);
    expect(PROVIDERS.esigner.secrets).toEqual(ESIGNER);
  });

  it("builds unsigned, as before, when no provider is named, whatever else is set", () => {
    for (const provider of [undefined, "", "  "])
      for (const publish of [false, true]) {
        expect(choose(provider, { publish })).toBe("off");
        expect(choose(provider, { publish, secrets: ESIGNER, variables: VAULT })).toBe("off");
        expect(chooseSigning({ provider, dryRun: false, publish })).toBe("off");
      }
  });

  it("signs with Key Vault once its four variables are set, and with eSigner once its three secrets are", () => {
    expect(choose("azure-key-vault", { publish: true, variables: VAULT })).toBe("azure-key-vault");
    // Either case, as GitHub compares it; a value's spaces are trimmed.
    const padded = Object.fromEntries(
      Object.entries(VAULT).map(([name, value]) => [name, ` ${value} `]),
    );
    expect(choose("Azure-Key-Vault", { variables: padded })).toBe("azure-key-vault");
    expect(choose("eSigner", { publish: true, secrets: ESIGNER })).toBe("esigner");
  });

  it("refuses a provider that is not fully set up, naming everything missing, rather than shipping unsigned", () => {
    expect(() => choose("azure-key-vault", { secrets: ESIGNER })).toThrow(
      new RegExp(`repository variables are not set: ${KEY_VAULT.join(", ")}$`),
    );
    expect(() =>
      choose("azure-key-vault", {
        variables: { ...VAULT, AZURE_KEY_VAULT_TENANT_ID: "", AZURE_KEY_VAULT_CLIENT_ID: "   " },
      }),
    ).toThrow(
      /repository variables are not set: AZURE_KEY_VAULT_TENANT_ID, AZURE_KEY_VAULT_CLIENT_ID$/,
    );
    expect(() => choose("esigner", { secrets: ["ESIGNER_USERNAME"], variables: VAULT })).toThrow(
      /repository secrets are not set: ESIGNER_PASSWORD, ESIGNER_TOTP_SECRET$/,
    );
  });

  it("refuses a vault setting of the wrong shape without repeating it", () => {
    const wrong = [
      [
        "AZURE_KEY_VAULT_URL",
        "https://example-signing.vault.azure.net/certificates/example-ov-2026",
      ],
      ["AZURE_KEY_VAULT_URL", "http://example-signing.vault.azure.net"],
      ["AZURE_KEY_VAULT_URL", "https://example-signing.vault.azure.cn"],
      ["AZURE_KEY_VAULT_URL", "https://example-signing.vault.azure.net.example.org"],
      ["AZURE_KEY_VAULT_URL", "example-signing"],
      ["AZURE_KEY_VAULT_CERTIFICATE", "example ov 2026"],
      ["AZURE_KEY_VAULT_CERTIFICATE", "example-ov-2026/0123456789abcdef"],
      ["AZURE_KEY_VAULT_TENANT_ID", "autoshot.onmicrosoft.com"],
      ["AZURE_KEY_VAULT_TENANT_ID", "{00000000-0000-4000-8000-000000000001}"],
      ["AZURE_KEY_VAULT_CLIENT_ID", "00000000000040008000000000000002"],
      ["AZURE_KEY_VAULT_CLIENT_ID", "00000000-0000-4000-8000-00000000000"],
    ];
    for (const [name, value] of wrong) {
      let message = "";
      try {
        choose("azure-key-vault", { variables: { ...VAULT, [name]: value } });
      } catch (error) {
        message = error.message;
      }
      expect(message, `${name}=${value}`).toMatch(new RegExp(`but ${name} is not `));
      expect(message, `${name}=${value}`).not.toContain(value);
    }
  });

  it("reads what the workflow reports, counting a variable that never arrived as not set and refusing secrets it does not hand over", () => {
    const env = {
      HAS_ESIGNER_USERNAME: "true",
      HAS_ESIGNER_PASSWORD: "true",
      HAS_ESIGNER_TOTP_SECRET: "false",
      AZURE_KEY_VAULT_URL: VAULT.AZURE_KEY_VAULT_URL,
      AZURE_KEY_VAULT_CERTIFICATE: "",
      AZURE_KEY_VAULT_TENANT_ID: VAULT.AZURE_KEY_VAULT_TENANT_ID,
      PATH: "C:\\Windows",
    };
    const reported = reportedSettings(env);
    expect(reported).toEqual({
      secrets: { ESIGNER_USERNAME: true, ESIGNER_PASSWORD: true, ESIGNER_TOTP_SECRET: false },
      variables: {
        AZURE_KEY_VAULT_URL: VAULT.AZURE_KEY_VAULT_URL,
        AZURE_KEY_VAULT_CERTIFICATE: "",
        AZURE_KEY_VAULT_TENANT_ID: VAULT.AZURE_KEY_VAULT_TENANT_ID,
      },
    });
    const pick = (provider, over = {}) =>
      chooseSigning({ provider, dryRun: false, publish: true, ...reported, ...over });
    // Windows may leave an empty variable out of a step's environment altogether.
    expect(() => pick("azure-key-vault")).toThrow(
      /repository variables are not set: AZURE_KEY_VAULT_CERTIFICATE, AZURE_KEY_VAULT_CLIENT_ID$/,
    );
    expect(() => pick("esigner")).toThrow(/repository secrets are not set: ESIGNER_TOTP_SECRET$/);
    expect(() => pick("esigner", { secrets: { ESIGNER_USERNAME: true } })).toThrow(
      /does not hand these secrets to the step that chooses the signer: ESIGNER_PASSWORD, ESIGNER_TOTP_SECRET$/,
    );
    const set = { ...reported.secrets, ESIGNER_TOTP_SECRET: true };
    expect(pick("esigner", { secrets: set })).toBe("esigner");
  });

  it("refuses a provider it does not know, or one written with spaces around it, rather than guessing", () => {
    // With spaces, Key Vault would sign outside the windows-signing environment: GitHub's == does not trim.
    for (const provider of [
      "azure",
      "signpath",
      "esigner-cka",
      "off",
      " esigner",
      "azure-key-vault ",
      "azure-\u212Aey-vault",
    ])
      expect(() => choose(provider, { secrets: ESIGNER, variables: VAULT }), provider).toThrow(
        /not one of azure-key-vault, esigner/,
      );
  });

  it("dry-runs with a throwaway certificate whatever provider is set, and never publishes", () => {
    expect(choose("", { dryRun: true })).toBe("dry-run");
    expect(choose("azure-key-vault", { dryRun: true, variables: VAULT })).toBe("dry-run");
    expect(choose("no-such-provider", { dryRun: true })).toBe("dry-run");
    expect(() => choose("", { dryRun: true, publish: true })).toThrow(/publish/);
    expect(() => choose("esigner", { dryRun: true, publish: true, secrets: ESIGNER })).toThrow(
      /publish/,
    );
  });

  it("is off only when nothing asks to sign, never signs short of a setting, and signs with Key Vault only inside the windows-signing environment", () => {
    // A secret is set, not set or not handed over; a variable is right, padded, empty, anything or absent.
    const secrets = fc.record(
      Object.fromEntries(ESIGNER.map((name) => [name, fc.constantFrom(true, false, undefined)])),
    );
    const variables = fc.record(
      Object.fromEntries(
        KEY_VAULT.map((name) => [
          name,
          fc.oneof(fc.constantFrom(VAULT[name], ` ${VAULT[name]} `, "", undefined), fc.string()),
        ]),
      ),
    );
    const provider = fc.oneof(
      fc.constantFrom(
        "",
        " ",
        "azure-key-vault",
        "esigner",
        "Azure-Key-Vault",
        "ESIGNER ",
        " azure-key-vault",
      ),
      fc.string(),
    );
    fc.assert(
      fc.property(
        provider,
        fc.boolean(),
        fc.boolean(),
        secrets,
        variables,
        (name, dryRun, publish, has, vars) => {
          let mode = null;
          try {
            mode = chooseSigning({
              provider: name,
              dryRun,
              publish,
              secrets: has,
              variables: vars,
            });
          } catch {
            mode = null;
          }
          const named = name.trim() !== "";
          if (!dryRun && !named) expect(mode).toBe("off");
          if (mode === "off") expect(dryRun || named).toBe(false);
          if (dryRun) expect(mode).toBe(publish ? null : "dry-run");
          if (mode && PROVIDERS[mode]) {
            for (const secret of PROVIDERS[mode].secrets) expect(has[secret]).toBe(true);
            for (const [variable, { shape }] of Object.entries(PROVIDERS[mode].variables))
              expect(String(vars[variable]).trim()).toMatch(shape);
          }
          if (mode === "azure-key-vault") expect(environmentFor(name, dryRun)).toBe(true);
          if (environmentFor(name, dryRun)) expect([null, "azure-key-vault"]).toContain(mode);
        },
      ),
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
  const script = read("scripts", "ci", "windowsSigning.ps1");

  /** The build job's own settings, before its steps, with comments left out. */
  const job = (() => {
    const lines = yml.split("\n");
    const start = lines.indexOf("  build:");
    const end = lines.indexOf("    steps:", start);
    return `${lines
      .slice(start + 1, end)
      .filter((l) => !/^\s*#/.test(l))
      .join("\n")}\n`;
  })();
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

  it("offers the dry run as a QA input that is off unless asked", () => {
    expect(yml).toMatch(
      /^ {6}authenticode_dry_run:\n {8}description: "QA only: [^\n]*"\n {8}type: boolean\n {8}default: false\n/m,
    );
  });

  it("lets only the build job ask GitHub for a token, and gives it the windows-signing environment only to sign with Key Vault", () => {
    expect(job).toContain(
      "    permissions:\n      contents: write\n      actions: read\n      id-token: write\n",
    );
    expect(job).toContain(
      "    environment: ${{ vars.WINDOWS_SIGNING_PROVIDER == 'azure-key-vault' && !inputs.authenticode_dry_run && 'windows-signing' || '' }}\n",
    );
    // The workflow's own permissions are as they were, so its other job cannot ask for a token.
    expect(yml).toContain("\npermissions:\n  contents: write\n  actions: read\n\njobs:\n");
    expect(yml.match(/id-token:/g)).toHaveLength(1);
    expect(yml.match(/^\s*environment:/gm)).toHaveLength(1);
  });

  it("chooses the signer before anything is built, from the vault's variables and whether each eSigner secret is set, never a secret's value", () => {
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
    for (const variable of KEY_VAULT)
      expect(choose, variable).toContain(`          ${variable}: \${{ vars.${variable} }}`);
    for (const secret of ESIGNER)
      expect(choose, secret).toContain(`          HAS_${secret}: \${{ secrets.${secret} != '' }}`);
    expect(choose.match(/secrets\./g)).toHaveLength(ESIGNER.length);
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

  it("hands the vault's variables to the set-up step, which passes them on, and eSigner's secrets to it only when eSigner was chosen", () => {
    const setup = named(SETUP);
    for (const variable of KEY_VAULT) {
      expect(setup, variable).toContain(`          ${variable}: \${{ vars.${variable} }}`);
      const uses = yml.split("\n").filter((l) => l.includes(`vars.${variable} `));
      expect(uses, variable).toHaveLength(2);
      expect(script, variable).toContain(`'${variable}'`);
    }
    for (const secret of ESIGNER) {
      const uses = yml
        .split("\n")
        .filter((l) => l.includes(`secrets.${secret} `) && !l.includes(`HAS_${secret}:`));
      expect(uses, secret).toEqual([
        `          ${secret}: \${{ steps.authenticode.outputs.mode == 'esigner' && secrets.${secret} || '' }}`,
      ]);
      expect(setup, secret).toContain(uses[0]);
    }
    // The build signs with what the set-up step hands on, and names no signer's setting or secret itself.
    expect(named(BUILD)).not.toMatch(/AZURE_|ESIGNER_/);
  });

  it("has the sign script trade the job's GitHub token for a Key Vault token only, with no Azure secret anywhere", () => {
    // The one Azure resource the token can reach: any other would need another scope here.
    expect(script.match(/https:\/\/[^\s'"]*\/\.default/g)).toEqual([
      "https://vault.azure.net/.default",
    ]);
    expect(script).toContain("'api://AzureADTokenExchange'");
    expect(script).toContain("'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'");
    expect(script).toContain("'--azure-key-vault-accesstoken'");
    for (const text of [script, yml]) expect(text).not.toMatch(/client[_-]?secret|secrets\.AZURE/i);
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
    for (const variable of OPTIONAL_VARIABLES) {
      expect(named(SETUP), variable).toContain(`          ${variable}: \${{ vars.${variable} }}`);
      expect(script, variable).toContain(`$env:${variable}`);
    }
  });
});
