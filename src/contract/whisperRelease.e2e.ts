import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { expectPinnedRelease } from "../test/pinnedRelease";

// The release fetch-sidecars.mjs pins must EXIST and carry the asset it downloads.
//
// src/contract/whisperVulkan.test.ts proves the pin matches the tag the workflow WOULD publish:
// two strings in this repo. Neither is reality. On 2026-09-27 the pinned tag
// whisper-vulkan-v1.9.2-sdk1.4.357.0 turned out never to have existed as a release — the drift
// guard was green throughout — so every clean fetch silently fell back to upstream's CPU-only
// zip, which transcribes correctly and many times slower, with nothing to notice. Only asking
// GitHub catches that. Network-gated with the rest of the smoke lane's network checks. A dropped
// connection is asked again and is not a verdict; any answer from GitHub is (src/test/pinnedRelease.ts).

const NET = process.env.ARTDADDY_SMOKE_NET === "1";
const fetcher = readFileSync(join(process.cwd(), "scripts/fetch-sidecars.mjs"), "utf8");
// CI's runners share their addresses, and GitHub allows an address 60 unsigned API calls an hour: CI signs with its own
// read-only token (the Linux export job runs this file).
const HEADERS: Record<string, string> = {
  accept: "application/vnd.github+json",
  ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
};

function constant(name: string): string {
  const m = new RegExp(`${name}\\s*=\\s*"([^"]+)"`).exec(fetcher);
  expect(m, `${name} not found in scripts/fetch-sidecars.mjs`).not.toBeNull();
  return m![1];
}

describe.skipIf(!NET)("pinned whisper release exists upstream", () => {
  it("the pinned Vulkan tag is a real release carrying the asset fetch-sidecars downloads", async () => {
    const tag = constant("WHISPER_VULKAN_TAG");
    await expectPinnedRelease(
      {
        repo: "art-daddy/artdaddy",
        tag,
        asset: constant("WHISPER_VULKAN_ASSET"),
        missing: `release '${tag}' does not exist — the fetch would fall back to CPU-only`,
      },
      { headers: HEADERS },
    );
  });

  it("the CPU fallback's upstream release exists too", async () => {
    const tag = constant("WHISPER_UPSTREAM_TAG");
    await expectPinnedRelease(
      {
        repo: "ggml-org/whisper.cpp",
        tag,
        missing: `upstream whisper.cpp release '${tag}' not found`,
      },
      { headers: HEADERS },
    );
  });
});
