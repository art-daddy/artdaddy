#!/usr/bin/env node
// The open-source licences the installers carry (scripts/licenceComponents.mjs says which).
//
//   node scripts/licences.mjs                  write src-tauri/resources/licences/ for what is staged; `tauri build`
//                                              runs it (beforeBuildCommand) and stops when anything has no text
//   node scripts/licences.mjs --fetch [id]     download the committed texts into licences/texts/
//   node scripts/licences.mjs --verify <dir>   check the resource folder of an installed or unpacked app
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { bundleConfig, collect, fetchList, verifyBundle } from "./licenceStaging.mjs";
import { httpFailure, withDownloadRetries } from "./sidecarStaging.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 600_000, ...options });

const hostTriple = () => /^host:\s*(\S+)/m.exec(run("rustc", ["-vV"]))[1];

const fetchBytes = (url) =>
  withDownloadRetries(async () => {
    const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw httpFailure(response.status, url);
    return Buffer.from(await response.arrayBuffer());
  });

async function main([mode, argument]) {
  if (mode === "--fetch") {
    const dir = join(root, "licences", "texts");
    mkdirSync(dir, { recursive: true });
    for (const { id, file, url } of fetchList().filter((f) => !argument || f.id === argument)) {
      writeFileSync(join(dir, file), await fetchBytes(url));
      console.log(`[licences] ${id}: ${file} <- ${url}`);
    }
    return;
  }
  const triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple();
  if (mode === "--verify") {
    if (!argument) throw new Error("--verify needs the app's resource folder");
    const problems = verifyBundle(argument, bundleConfig(root, triple).externalBin);
    if (problems.length) throw new Error(`licences:\n - ${problems.join("\n - ")}`);
    console.log(`[licences] every bundled item under ${argument} has its licence text`);
    return;
  }
  if (mode) throw new Error(`unknown argument ${mode}`);
  const index = await collect({
    root,
    triple,
    run,
    node: { version: process.version, execPath: process.execPath },
    cargoMetadata: () =>
      JSON.parse(
        run(
          "cargo",
          [
            "metadata",
            "--format-version",
            "1",
            "--locked",
            "--filter-platform",
            triple,
            "--manifest-path",
            join(root, "src-tauri", "Cargo.toml"),
          ],
          { maxBuffer: 256 * 1024 * 1024 },
        ),
      ),
    fetchBytes,
  });
  console.log(`[licences] ${index.components.length} entries written for ${triple}`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
