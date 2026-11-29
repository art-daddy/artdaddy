// The QA shell is a desktop with no internet (lib/qaShell.ts): the fake server is the only one a test reaches, so no
// test downloads anything, depends on a third-party site or reaches a real service, and the shell names every address
// the app tried (`qa.shell.blocked`). Until 29 Nov its route was the glob "https://**", which Playwright 1.61 reads as
// "an address ending in /": every request with a path went out, and any test that brought in a video downloaded the
// speech model from huggingface.co while it ran (art-daddy/backlog#142).
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "./lib/qa";

/** One https address of each shape a page can ask for. The first is the card's own repro; the rest are reserved
 *  names (.invalid) that no resolver answers, so even a shell that lets them through sends nothing anywhere. */
const ADDRESSES = [
  "https://huggingface.co/robots.txt",
  "https://shell-root.invalid/",
  "https://shell-path.invalid/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
  "https://shell-query.invalid/usage?account=qa#top",
  "https://shell-port.invalid:8443/inference/stream",
];

/** The speech model's files on the shell's disk, whole or part, that hold any bytes: what a download that got through
 *  leaves behind. */
async function modelFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await modelFiles(full)));
    else if (entry.name.startsWith("ggml-")) {
      const { size } = await stat(full);
      if (size > 0) found.push(`${entry.name}: ${size} bytes`);
    }
  }
  return found;
}

test.describe("a desktop with no internet", () => {
  test.setTimeout(90_000);

  test("every https address the page asks for is refused, whatever its shape, and named", async ({
    qa,
  }) => {
    await qa.open();
    const outcomes = await qa.page.evaluate(
      (urls) =>
        Promise.all(
          urls.map((url) =>
            fetch(url, { mode: "no-cors", cache: "no-store" }).then(
              () => "answered",
              () => "refused",
            ),
          ),
        ),
      ADDRESSES,
    );
    // Soft, so that a shell that lets requests out also shows which addresses it failed to name.
    expect
      .soft(Object.fromEntries(ADDRESSES.map((url, i) => [url, outcomes[i]])))
      .toEqual(Object.fromEntries(ADDRESSES.map((url) => [url, "refused"])));
    expect([...qa.shell.blocked]).toEqual(
      expect.arrayContaining(ADDRESSES.map((url) => new URL(url).origin)),
    );
  });

  test("the speech model's download, which the app starts at launch, is refused and writes nothing", async ({
    qa,
  }) => {
    // The shell says the person once cancelled that download, so no other test fetches 465 MB at launch
    // (src/tools/modelDecline.ts). Here the app starts as on a new PC: the note is removed after the shell's script
    // has run, whichever of the two runs first, and well before the app asks (3 s after it starts).
    await qa.page.addInitScript(() => {
      setTimeout(() => {
        try {
          localStorage.removeItem("artdaddy.speech_model_declined.v1");
        } catch {
          /* a document with no storage */
        }
      }, 0);
    });
    await qa.open();
    // Soft, so that a shell that lets the download out also shows how much of the model it wrote.
    await expect.soft
      .poll(() => [...qa.shell.blocked], { timeout: 30_000 })
      .toContain("https://huggingface.co");
    expect(await modelFiles(qa.shell.root)).toEqual([]);
  });
});
