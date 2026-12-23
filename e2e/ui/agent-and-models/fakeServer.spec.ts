// The fake server answers the routes the app calls the way the server does, and names one it does not model
// (art-daddy/backlog#991). Every branding file is checked the way the app checks a download of one
// (src/timeline/brandRecovery.ts): against the manifest the app bundles, which is the server's.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { expect, test } from "@playwright/test";

import { FakeArtDaddy } from "./lib/fakeServer";

const manifest = JSON.parse(
  readFileSync(
    new URL("../../../src-tauri/resources/brand/manifest.json", import.meta.url),
    "utf8",
  ),
) as { version: string; assets: Record<string, { bytes: number; sha256: string }> };

let server: FakeArtDaddy;
test.beforeEach(async () => {
  server = await FakeArtDaddy.start();
});
test.afterEach(async () => {
  await server.stop();
});

test("the fake server sends every branding file the app's manifest names, intact, and the signed-in account's export policy", async () => {
  expect(Object.keys(manifest.assets).length).toBeGreaterThan(0);
  for (const [name, want] of Object.entries(manifest.assets)) {
    const res = await fetch(`${server.origin}/exports/branding/${manifest.version}/${name}`);
    expect(res.status, name).toBe(200);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length, name).toBe(want.bytes);
    expect(createHash("sha256").update(bytes).digest("hex"), name).toBe(want.sha256);
  }
  for (const missing of [
    `v0/${Object.keys(manifest.assets)[0]}`,
    `${manifest.version}/manifest.json`,
  ])
    expect((await fetch(`${server.origin}/exports/branding/${missing}`)).status, missing).toBe(404);
  const me = (await (await fetch(`${server.origin}/me`)).json()) as { user_id: string };
  const policy = await fetch(`${server.origin}/exports/policy`);
  expect(await policy.json()).toEqual({ user_id: me.user_id, watermark: true, end_card: true });
  expect(server.unmodelledError()).toBeNull();
});

test("the fake server keeps a route it does not model and names it in the error the fixtures fail the test with", async () => {
  expect((await fetch(`${server.origin}/exports/nothing`, { method: "POST" })).status).toBe(404);
  expect(server.unmodelledError()?.message).toMatch(
    /^the app called 1 route\(s\) the fake server does not model: POST \/exports\/nothing\. /,
  );
});
