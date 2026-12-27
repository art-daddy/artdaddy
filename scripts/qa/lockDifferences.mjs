// node lockDifferences.mjs <node_modules folder> <package-lock.json> [os] [cpu]
// Prints one line for each package in the folder that is not what the lock says: another version, or missing. The lock's
// optional packages for another platform (default win32 x64, as the nightly's npm ci installs) are left out, as npm ci
// leaves them out, and so is what is nested in them. scripts/qa/timingBudgets.mjs (its run, and its packages step that
// nightlyTiming.ps1 calls after the refresh) times nothing when any line is printed, and lists these lines instead.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// npm's rule for a package's os or cpu list: none of its !values, and one of its other values when it has any.
const listFits = (list, value) => {
  const wanted = [list ?? []].flat().map(String);
  const plain = wanted.filter((w) => !w.startsWith("!"));
  return (
    wanted.includes("any") ||
    (!wanted.includes(`!${value}`) && (!plain.length || plain.includes(value)))
  );
};

function installedVersion(modules, name) {
  try {
    const version = JSON.parse(
      readFileSync(path.join(modules, ...name.split("/"), "package.json"), "utf8").replace(
        /^\uFEFF/,
        "",
      ),
    ).version;
    return typeof version === "string" ? version : "unreadable";
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? null : "unreadable";
  }
}

export function lockDifferences(modules, lockPath, osName = "win32", cpu = "x64") {
  const packages = JSON.parse(readFileSync(lockPath, "utf8").replace(/^\uFEFF/, "")).packages;
  if (!packages || typeof packages !== "object")
    throw new Error(`${lockPath} has no "packages" table`);
  const out = [];
  const skipped = [];
  for (const key of Object.keys(packages).sort()) {
    const meta = packages[key];
    if (!key.startsWith("node_modules/") || !meta || typeof meta !== "object") continue;
    if (skipped.some((s) => key.startsWith(`${s}/node_modules/`))) continue;
    const optional = meta.optional || meta.devOptional;
    if (optional && !(listFits(meta.os, osName) && listFits(meta.cpu, cpu))) {
      skipped.push(key);
      continue;
    }
    if (typeof meta.version !== "string") continue;
    const name = key.slice("node_modules/".length);
    const have = installedVersion(modules, name);
    if (have === null) out.push(`${name} is missing, the lock says ${meta.version}`);
    else if (have !== meta.version) out.push(`${name} ${have}, the lock says ${meta.version}`);
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [modules, lockPath, osName, cpu] = process.argv.slice(2);
  if (!modules || !lockPath) {
    console.error("usage: node lockDifferences.mjs <node_modules> <package-lock.json> [os] [cpu]");
    process.exit(2);
  }
  for (const line of lockDifferences(modules, lockPath, osName, cpu)) console.log(line);
}
