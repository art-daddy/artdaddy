// The lane's Chrome on Windows must not randomize its local TCP ports (art-daddy/backlog#734).
//
// Chrome's TcpPortRandomizationWin gives every new connection a random local port, and on GitHub's
// Windows runner about one such connect in 18,000 fails with net::ERR_NO_BUFFER_SPACE (Chromium
// issue 572515601): about one Windows run of this lane in seven lost a test to it.
// playwright.config.ts turns the feature off. The first test checks that it is off in the browser
// the lane really launched, by its effect: the page opens fresh connections to a local server that
// notes the port each one came from, and Windows hands unrandomized ports out one after another (a
// random pick from the 16,384 lands within 64 of the one before less than 1% of the time). The
// second checks the switch itself: Chrome keeps only the last --disable-features, so ours must
// still name everything Playwright's own list does.
import http from "node:http";
import net, { type AddressInfo } from "node:net";

import { expect, test } from "@playwright/test";

const CONNECTIONS = 40;

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

test.describe("the lane's Chrome on Windows", () => {
  test.skip(
    ({ browserName }) => browserName !== "chromium" || process.platform !== "win32",
    "TcpPortRandomizationWin is a feature of Chrome on Windows",
  );

  test("opens loopback connections from consecutive local ports (TcpPortRandomizationWin is off)", async ({
    page,
  }) => {
    const ports: number[] = [];
    // Resets every connection it accepts, so each fetch needs a new one and none waits in TIME_WAIT.
    const resetting = net.createServer((socket) => {
      ports.push(socket.remotePort ?? 0);
      socket.resetAndDestroy();
    });
    const pages = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>ports</title>");
    });
    const resetPort = await listen(resetting);
    const pagePort = await listen(pages);
    try {
      await page.goto(`http://127.0.0.1:${pagePort}/`);
      await page.evaluate(
        async ({ port, count }) => {
          for (let i = 0; i < count; i++) {
            await fetch(`http://127.0.0.1:${port}/${i}`, {
              mode: "no-cors",
              cache: "no-store",
            }).catch(() => {});
          }
        },
        { port: resetPort, count: CONNECTIONS },
      );
      await expect.poll(() => ports.length).toBeGreaterThanOrEqual(CONNECTIONS);
      const near = ports.slice(1).filter((port, i) => Math.abs(port - ports[i]) <= 64).length;
      expect(
        near / (ports.length - 1),
        `share of connections whose local port is within 64 of the one before; the ports: ${ports.join(", ")}`,
      ).toBeGreaterThan(0.5);
    } finally {
      pages.closeAllConnections();
      await Promise.all([close(resetting), close(pages)]);
    }
  });

  test("passes Playwright's own --disable-features on with TcpPortRandomizationWin (Chrome keeps only the last)", async ({
    page,
  }, testInfo) => {
    test.skip(
      !testInfo.project.use.launchOptions?.channel,
      "Playwright's headless shell (a run without CI) has no chrome://version; on CI the lane runs Chrome",
    );
    await page.goto("chrome://version");
    const lists = (await page.locator("#command_line").innerText())
      .split(/\s+/)
      .filter((arg) => arg.startsWith("--disable-features="))
      .map((arg) => arg.slice("--disable-features=".length).split(","));
    const applied = lists.at(-1) ?? [];
    expect(applied, "the --disable-features Chrome applies (the last one)").toContain(
      "TcpPortRandomizationWin",
    );
    const dropped = [...new Set(lists.slice(0, -1).flat())].filter(
      (feature) => !applied.includes(feature),
    );
    expect(
      dropped,
      "Playwright disables these and our --disable-features does not, so Chrome turns them back on: add them to PLAYWRIGHT_DISABLED_FEATURES in playwright.config.ts",
    ).toEqual([]);
  });
});
