// A paid plan's two export switches, the watermark and the end card (art-daddy/backlog#12), the way a person meets them in the
// real bundle: an "Export branding" section on the Settings page, which the profile's Settings button opens, and nothing in the
// export dialog, in its quick view or in its classic (0.28.0) view (art-daddy/backlog#910 and the owner's decisions of 19 Dec 2026).
// A free account sees both there, ticked and locked, with "Paid plans can turn these off." and See plans, which opens Plans &
// credits. Driven by clicks (the menu bar's Export button, File > Export Video, the account menu, the profile's Settings button, the
// boxes), judged on the screen, on what the app keeps on this computer and on what it asks the server.
//
// The account is always the fake server's `qa_user`. What kind of account it is comes from two answers: /usage (paid plans open for
// it or not, `qa.server.usage`) and GET /exports/policy (free, paid, let off the watermark, an older server, another account's
// answer, a failure), answered here with `page.route`, as is /client/export-flags, which decides which view the dialog draws. Every
// policy request is noted with when it came and whether it carried a session (never the token). Nothing here reaches a vendor or a
// payment provider, and nothing is exported: the exported frames are the real-app lane's.
//
// Each test that expects no switches also shows, in the same test, that this lane sees them when they are there (a paid answer, or
// billing opening, on the Settings page), so it cannot pass by seeing nothing. The export dialog and the profile offer none for any
// account, and opening either asks nothing of the policy.
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

import type { Locator, Page, Route } from "@playwright/test";

import { measure } from "../../lib/timing";
import { PLANS_SCREEN } from "../../../src/lib/outOfCredits";
import { expect, test as qaTest, type AgentRig } from "../agent-and-models/lib/qa";

/** The account the fake server signs the app in as (its /me). */
const ACCOUNT = "qa_user";
/** Where the app keeps each account's switches on this computer (src/store/brandingSwitches.ts). */
const SAVED_KEY = "artdaddy:export-branding";
/** Where the app keeps the server's last answer about the export behaviours (src/api/exportFlags.ts). */
const FLAGS_KEY = "artdaddy.exportFlags.v1";
/** The section's hint for a paid plan, word for word: a secondary hint, which the owner's text rule lets be small and grey. */
const SECTION_LINE =
  "What your exported videos carry while your plan is active. The full branding returns when it ends.";
/** A free account's line under its locked switches, word for word, before its See plans. */
const LOCKED_LINE = "Paid plans can turn these off.";
/** How long a view is watched after the server's answer reached the app before "nothing was drawn" is believed. A paid answer is
 *  drawn within a few hundred milliseconds in this lane (the paid steps below wait for it the same way). */
const SETTLE_MS = 1_000;
/** How many times one opening of the Settings page asks for the policy. The page here is the development bundle, and with React's
 *  StrictMode on (src/main.tsx) it mounts each component twice on purpose: an opening asks twice, at once, and keeps the second
 *  answer. The shipped build mounts once, so there an opening asks once. Read from the checkout, so a change there is a change
 *  here. An opening of the profile or of the export dialog asks nothing. */
const ASKS_PER_OPENING = readFileSync("src/main.tsx", "utf8").includes("<React.StrictMode>")
  ? 2
  : 1;
/** The asks of one opening are made as it opens: within this long of each other. */
const BURST_MS = 500;

/** A metered account's /usage reply from a server that says nothing about paid plans: billing is off. */
const BALANCE = { metered: true, used: 12, limit: 500, remaining: 488, over: false };
/** The same reply from a server that says paid plans are open for this account. */
const BILLING_OPEN = { ...BALANCE, billing: "live" };
/** Every way a /usage reply leaves billing off. */
const BILLING_OFF: Record<string, Record<string, unknown>> = {
  "the reply says nothing about billing": BALANCE,
  'billing: "off"': { ...BALANCE, billing: "off" },
  "billing: null": { ...BALANCE, billing: null },
  'an account that is not metered, though the reply says "live"': {
    ...BILLING_OPEN,
    metered: false,
  },
};

type Policy = Record<string, unknown>;
/** GET /exports/policy for each kind of account. */
const FREE: Policy = {
  user_id: ACCOUNT,
  watermark: true,
  end_card: true,
  watermark_scale: 1,
  watermark_optional: false,
  end_card_optional: false,
};
const PAID: Policy = {
  user_id: ACCOUNT,
  watermark: true,
  end_card: true,
  watermark_scale: 0.5,
  watermark_optional: true,
  end_card_optional: true,
};
/** An account on a plan that was let off the watermark by hand: only the end card is its to switch. */
const EXEMPT: Policy = {
  user_id: ACCOUNT,
  watermark: false,
  end_card: true,
  watermark_scale: 0.5,
  watermark_optional: false,
  end_card_optional: true,
};
/** A server from before the switches: it names none. */
const OLDER: Policy = { user_id: ACCOUNT, watermark: true, end_card: true };
/** A paid answer for another account. */
const SOMEONE_ELSE: Policy = { ...PAID, user_id: "someone_else" };

type View = "quick" | "classic";
type Way = "button" | "menu";
interface Switches {
  watermark: boolean;
  endCard: boolean;
}

const JSON_HEADERS = { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" };

/** The browser's permission question before a request that carries a session. */
function preflight(route: Route): Promise<void> {
  return route.fulfill({
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers":
        route.request().headers()["access-control-request-headers"] ?? "*",
    },
  });
}

/** One GET /exports/policy: when it came (milliseconds since the test's desk was set up), and whether it carried a session (yes or
 *  no, never the token). */
interface PolicyAsk {
  at: number;
  signedIn: boolean;
}

/** The two routes the fake server does not know, answered for one test. */
class PolicyDesk {
  /** What GET /exports/policy answers: a policy, or an HTTP status that carries none. */
  policy: Policy | number = FREE;
  /** Whether GET /client/export-flags turns the quick view off, so the dialog draws its classic view. */
  classicView = false;
  /** Each GET /exports/policy, in order. */
  readonly policyAsks: PolicyAsk[] = [];
  /** How many of them have been answered. */
  policyAnswered = 0;
  private readonly since = performance.now();

  static async install(qa: AgentRig): Promise<PolicyDesk> {
    const desk = new PolicyDesk();
    const origin = qa.server.origin;
    await qa.page.route(
      (url) => url.origin === origin && url.pathname === "/exports/policy",
      (route) => desk.answerPolicy(route),
    );
    await qa.page.route(
      (url) => url.origin === origin && url.pathname === "/client/export-flags",
      (route) => desk.answerFlags(route),
    );
    await watchBranding(qa.page);
    return desk;
  }

  /** Whether each ask carried a session, in order. */
  sessions(): boolean[] {
    return this.policyAsks.map((ask) => ask.signedIn);
  }

  private async answerPolicy(route: Route): Promise<void> {
    const request = route.request();
    if (request.method() === "OPTIONS") return preflight(route);
    this.policyAsks.push({
      at: Math.round(performance.now() - this.since),
      signedIn: (await request.headerValue("authorization")) !== null,
    });
    const answer = this.policy;
    await route.fulfill(
      typeof answer === "number"
        ? { status: answer, headers: JSON_HEADERS, body: JSON.stringify({ detail: "unavailable" }) }
        : { status: 200, headers: JSON_HEADERS, body: JSON.stringify(answer) },
    );
    this.policyAnswered += 1;
  }

  private async answerFlags(route: Route): Promise<void> {
    if (route.request().method() === "OPTIONS") return preflight(route);
    await route.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({ v: 1, flags: { quick_route: !this.classicView } }),
    });
  }
}

const test = qaTest.extend<{ desk: PolicyDesk }>({
  desk: async ({ qa }, use, info) => {
    const desk = await PolicyDesk.install(qa);
    await use(desk);
    await info.attach("exports-policy-requests.json", {
      body: JSON.stringify(desk.policyAsks, null, 2),
      contentType: "application/json",
    });
  },
});

// What the page drew ------------------------------------------------------------------------------------------------------------

/** From the app's first line on, note each Branding row and Export branding section the page draws, with its boxes' labels, so a
 *  row that came and went between two looks of a test is still seen. Every page load starts a new list. */
async function watchBranding(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __qaBrandingSeen?: string[] }).__qaBrandingSeen = seen;
    const look = (): void => {
      for (const el of document.querySelectorAll(
        '[role="group"][aria-label="Branding"], section[aria-label="Export branding"]',
      )) {
        const labels = Array.from(el.querySelectorAll("label"), (l) =>
          (l.textContent ?? "").trim(),
        );
        const drawn = `${el.getAttribute("aria-label") ?? ""}: ${labels.join(", ")}`;
        if (seen[seen.length - 1] !== drawn) seen.push(drawn);
      }
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true });
  });
}

function brandingSeen(page: Page): Promise<string[]> {
  return page.evaluate(() => [
    ...((window as unknown as { __qaBrandingSeen?: string[] }).__qaBrandingSeen ?? []),
  ]);
}

function forgetBrandingSeen(page: Page): Promise<void> {
  return page.evaluate(() => {
    const seen = (window as unknown as { __qaBrandingSeen?: string[] }).__qaBrandingSeen;
    if (seen) seen.length = 0;
  });
}

/** Put `value` under `key` in the app's storage before its first line runs, once: a restart finds what the app left there. */
async function seedBeforeStart(page: Page, key: string, value: string): Promise<void> {
  await page.addInitScript(
    ([k, v]) => {
      try {
        if (localStorage.getItem("qa_wm.seeded") === "1") return;
        localStorage.setItem(k, v);
        localStorage.setItem("qa_wm.seeded", "1");
      } catch {
        /* no storage: the test fails on what it reads */
      }
    },
    [key, value] as const,
  );
}

/** What the app keeps of the switches on this computer, parsed. */
function savedChoice(qa: AgentRig): Promise<unknown> {
  return qa.page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  }, SAVED_KEY);
}

// The places a person looks -----------------------------------------------------------------------------------------------------

const dialogOf = (qa: AgentRig): Locator =>
  qa.page.getByRole("dialog", { name: "export video", exact: true });
const sectionOf = (qa: AgentRig): Locator =>
  qa.page.getByRole("region", { name: "Export branding", exact: true });
const box = (where: Locator, name: "Watermark" | "End card"): Locator =>
  where.getByRole("checkbox", { name, exact: true });
const exportButton = (qa: AgentRig): Locator =>
  qa.page.getByRole("button", { name: "Export video", exact: true });
const settingsHeading = (qa: AgentRig): Locator =>
  qa.page.getByRole("heading", { name: "Settings", exact: true, level: 1 });
const goBack = (qa: AgentRig): Locator =>
  qa.page.getByRole("button", { name: "Go back", exact: true });

/** The scenario name of the timed wait, with the browser in it (e2e/lib/timing.ts). */
const drawnOnSettings = (): string =>
  `branding: the Settings page's Export branding switches drawn for a paid account [${test.info().project.name}]`;

/** The dialog draws `view`: the quick view has the Advanced settings door, the classic one its Quality list on the front. */
async function expectView(dialog: Locator, view: View): Promise<void> {
  const door = dialog.locator('button[aria-controls="export-advanced"]');
  const quality = dialog.getByRole("combobox", { name: "quality", exact: true });
  if (view === "quick") {
    await expect(door).toBeVisible();
    await expect(quality).toHaveCount(0);
  } else {
    await expect(quality).toBeVisible();
    await expect(door).toHaveCount(0);
  }
}

/** Open the export dialog as a person does (the menu bar's Export button, or File > Export Video), in `view`. */
async function openDialog(qa: AgentRig, view: View, way: Way = "button"): Promise<Locator> {
  await forgetBrandingSeen(qa.page);
  if (way === "menu") {
    await qa.page.getByRole("button", { name: "File", exact: true }).click();
    await qa.page.getByRole("button", { name: "Export Video (.mp4)…", exact: true }).click();
  } else {
    await exportButton(qa).click();
  }
  const dialog = dialogOf(qa);
  await expect(dialog).toBeVisible();
  await expectView(dialog, view);
  return dialog;
}

async function closeDialog(qa: AgentRig): Promise<void> {
  await dialogOf(qa).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialogOf(qa)).toHaveCount(0);
}

/** Account menu > Profile. */
async function openProfile(qa: AgentRig): Promise<void> {
  await forgetBrandingSeen(qa.page);
  await qa.page.locator('button[aria-haspopup="menu"]', { hasText: "QA" }).click();
  await qa.page.getByRole("menuitem", { name: "Profile", exact: true }).click();
  await expect(
    qa.page.getByRole("heading", { level: 2, name: "Credits", exact: true }),
  ).toBeVisible({
    timeout: 10_000,
  });
}

/** The profile's Go back, to the open project. */
async function leaveProfile(qa: AgentRig): Promise<void> {
  await goBack(qa).click();
  await expect(qa.composer).toBeEnabled({ timeout: 30_000 });
}

/** The profile's Settings button, to the page the switches are on. The profile draws it only while paid plans are open. */
async function settingsFromProfile(qa: AgentRig): Promise<void> {
  await qa.page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(settingsHeading(qa)).toBeVisible();
}

/** Account menu > Profile > Settings. */
async function openSettings(qa: AgentRig): Promise<void> {
  await openProfile(qa);
  await settingsFromProfile(qa);
}

/** The Settings page's Go back, to the profile, and the profile's, to the open project. */
async function leaveSettings(qa: AgentRig): Promise<void> {
  await goBack(qa).click();
  await expect(
    qa.page.getByRole("heading", { level: 2, name: "Credits", exact: true }),
  ).toBeVisible();
  await leaveProfile(qa);
}

/** The boxes `where` offers, in order, whether each is ticked, and whether the person can change it: a paid plan's can be changed,
 *  a free account's are `locked`. */
async function expectSwitches(
  where: Locator,
  on: Partial<Switches>,
  locked = false,
): Promise<void> {
  const offered = (["Watermark", "End card"] as const).filter(
    (name) => on[name === "Watermark" ? "watermark" : "endCard"] !== undefined,
  );
  await expect(where).toBeVisible();
  await expect(where.locator("label")).toHaveText([...offered]);
  for (const name of offered) {
    const ticked = on[name === "Watermark" ? "watermark" : "endCard"];
    if (ticked) await expect(box(where, name)).toBeChecked();
    else await expect(box(where, name)).not.toBeChecked();
    if (locked) await expect(box(where, name)).toBeDisabled();
    else await expect(box(where, name)).toBeEnabled();
  }
}

/** The owner's text rule (19 Dec 2026): anything a person reads is normal white text; small grey type only for secondary hints. Each
 *  of `texts` is drawn near-white (every colour channel at least 230 of 255; the grey of the hints is 163) and at least 14 pixels
 *  high (the hints are 12). */
async function expectReadable(texts: Locator[]): Promise<void> {
  for (const text of texts) {
    const drawn = await text.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        words: (el.textContent ?? "").trim(),
        color: style.color,
        px: parseFloat(style.fontSize),
      };
    });
    const rgb = (drawn.color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
    expect(rgb, `"${drawn.words}" is drawn in ${drawn.color}`).toHaveLength(3);
    expect(Math.min(...rgb), `"${drawn.words}" is drawn in ${drawn.color}`).toBeGreaterThanOrEqual(
      230,
    );
    expect(drawn.px, `"${drawn.words}" is ${drawn.px}px high`).toBeGreaterThanOrEqual(14);
  }
}

/** What a person reads on the Settings page, its section's hint for a paid plan aside: the page's heading and Go back, the section's
 *  heading, each box's name, a free account's line and its See plans. */
async function settingsWords(qa: AgentRig): Promise<Locator[]> {
  const section = sectionOf(qa);
  return [
    settingsHeading(qa),
    goBack(qa),
    section.getByRole("heading", { name: "Exports", exact: true }),
    ...(await section.locator("label").all()),
    ...(await section.locator("p").filter({ hasNotText: SECTION_LINE }).all()),
    ...(await section.getByRole("button").all()),
  ];
}

/** A free account's view on the Settings page: both boxes ticked and locked, then the line that paid plans can turn them off and See
 *  plans, and not the paid plan's hint; all of it in normal white text. */
async function expectLockedView(qa: AgentRig): Promise<void> {
  const section = sectionOf(qa);
  await expectSwitches(section, { watermark: true, endCard: true }, true);
  await expect(section.locator("p")).toHaveText([`${LOCKED_LINE} See plans`]);
  await expect(section.getByRole("button")).toHaveText(["See plans"]);
  await expectReadable(await settingsWords(qa));
}

/** The policy has been asked for `openings` openings of the Settings page in all, every answer has reached the app, and the page shows
 *  a free account's view. */
async function expectLocked(qa: AgentRig, desk: PolicyDesk, openings: number): Promise<void> {
  await expect
    .poll(() => desk.policyAnswered, { message: "the app asked for the export policy" })
    .toBe(openings * ASKS_PER_OPENING);
  await expectLockedView(qa);
}

/** The policy has been asked for `openings` openings of the Settings page in all and every answer has reached the app, and nothing of
 *  the switches is drawn: not now, and not at any moment since the view was opened. */
async function expectNoSwitches(qa: AgentRig, desk: PolicyDesk, openings: number): Promise<void> {
  const asks = openings * ASKS_PER_OPENING;
  await expect
    .poll(() => desk.policyAnswered, { message: "the app asked for the export policy" })
    .toBe(asks);
  await qa.page.waitForTimeout(SETTLE_MS);
  expect(desk.policyAsks).toHaveLength(asks);
  await expectNothingDrawn(qa);
}

async function expectNothingDrawn(qa: AgentRig): Promise<void> {
  await expect(qa.page.getByRole("group", { name: "Branding", exact: true })).toHaveCount(0);
  await expect(sectionOf(qa)).toHaveCount(0);
  await expect(qa.page.getByRole("checkbox", { name: /^(Watermark|End card)$/ })).toHaveCount(0);
  expect(await brandingSeen(qa.page)).toEqual([]);
}

/** Open the export dialog in `view` as a person does, and see that it offers no switch, whatever kind of account this is
 *  (art-daddy/backlog#910): nothing of them is drawn in it, not now and not at any moment since it opened, and opening it asked
 *  nothing of the policy. Watched as long as a paid answer takes to be drawn on the Settings page. */
async function expectDialogWithout(
  qa: AgentRig,
  desk: PolicyDesk,
  view: View,
  way: Way = "button",
): Promise<Locator> {
  const asked = desk.policyAsks.length;
  const dialog = await openDialog(qa, view, way);
  await qa.page.waitForTimeout(SETTLE_MS);
  await expectNothingDrawn(qa);
  expect(
    desk.policyAsks,
    "an opening of the export dialog asks nothing of the policy",
  ).toHaveLength(asked);
  return dialog;
}

/** The app has taken the server's answer for the view this test wants. It asks a few seconds after it starts and keeps the answer
 *  in its storage, which it writes only after taking it, so the next opening of the dialog draws that view. */
async function viewTaken(qa: AgentRig, desk: PolicyDesk): Promise<void> {
  await expect
    .poll(
      () =>
        qa.page.evaluate((key) => {
          try {
            const raw = localStorage.getItem(key);
            return raw
              ? ((JSON.parse(raw) as { quick_route?: unknown }).quick_route ?? null)
              : null;
          } catch {
            return null;
          }
        }, FLAGS_KEY),
      { timeout: 20_000, message: "the app took the server's answer about the dialog's view" },
    )
    .toBe(!desk.classicView);
}

/** Quit and start the app again (a new page load: what it keeps on this computer stays), reopen the project, and wait until the
 *  dialog will draw `view`. */
async function restart(qa: AgentRig, desk: PolicyDesk, name: string, view: View): Promise<void> {
  desk.classicView = view === "classic";
  await qa.reopen(name);
  await viewTaken(qa, desk);
}

/** The server has answered one more /usage request of the app since `before` of them were answered. */
async function usageRead(qa: AgentRig, before: number): Promise<void> {
  await expect
    .poll(() => qa.server.requests("/usage").filter((s) => s.status === 200).length, {
      message: "the server answered the app's balance request",
    })
    .toBeGreaterThan(before);
}

const usageAnswered = (qa: AgentRig): number =>
  qa.server.requests("/usage").filter((s) => s.status === 200).length;

// The scenarios -----------------------------------------------------------------------------------------------------------------

test.describe("export branding switches (art-daddy/backlog#12, art-daddy/backlog#910)", () => {
  test("a free account, billing open: both switches ticked and locked on the Settings page, with See plans; none on the profile or in either view of the export dialog", async ({
    qa,
    desk,
  }) => {
    test.setTimeout(180_000);
    const name = "sweep_qa_wm_free";
    qa.server.usage = BILLING_OPEN;
    desk.policy = FREE;
    desk.classicView = true;
    await qa.openProject(name);
    await viewTaken(qa, desk);

    await expectDialogWithout(qa, desk, "classic");
    await closeDialog(qa);

    await openProfile(qa);
    await qa.page.waitForTimeout(SETTLE_MS);
    await expectNothingDrawn(qa);
    expect(desk.policyAsks, "an opening of the profile asks nothing").toEqual([]);
    await settingsFromProfile(qa);
    await expectLocked(qa, desk, 1);

    await test.step("a click on a box or on its name changes nothing and saves nothing", async () => {
      for (const label of ["Watermark", "End card"] as const) {
        // Forced past Playwright's wait for an enabled box: a person's click lands either way, and the browser decides.
        await box(sectionOf(qa), label).click({ force: true });
        await sectionOf(qa).locator("label", { hasText: label }).click({ force: true });
      }
      await expectLockedView(qa);
      expect(await savedChoice(qa)).toBeNull();
    });

    await test.step("See plans opens Plans & credits, and its Go back comes back to the Settings page", async () => {
      await sectionOf(qa).getByRole("button", { name: "See plans", exact: true }).click();
      await expect(
        qa.page.getByRole("heading", { level: 1, name: PLANS_SCREEN, exact: true }),
      ).toBeVisible();
      await expect(settingsHeading(qa)).toHaveCount(0);
      await goBack(qa).click();
      await expect(settingsHeading(qa)).toBeVisible();
      await expectLocked(qa, desk, 2);
      await leaveSettings(qa);
    });

    await restart(qa, desk, name, "quick");
    await expectDialogWithout(qa, desk, "quick", "menu");
    await closeDialog(qa);
    await openSettings(qa);
    await expectLocked(qa, desk, 3);
    await leaveSettings(qa);
    expect(desk.sessions()).toEqual(Array.from({ length: 3 * ASKS_PER_OPENING }, () => true));
    expect(await savedChoice(qa)).toBeNull();

    // Control: the same account on a paid plan, in the same app, can change them there.
    desk.policy = PAID;
    await openSettings(qa);
    await expectSwitches(sectionOf(qa), { watermark: true, endCard: true });
    await leaveSettings(qa);
  });

  test("a paid plan: both switches ticked on the Settings page and none on the profile or in either view of the export dialog; one turned off stays off after a restart", async ({
    qa,
    desk,
  }) => {
    test.setTimeout(240_000);
    const name = "sweep_qa_wm_paid";
    // Another account that signed in on this computer before turned both off: that is its choice, not this account's.
    const other = { someone_else: { watermark: false, endCard: false } };
    await seedBeforeStart(qa.page, SAVED_KEY, JSON.stringify(other));
    qa.server.usage = BILLING_OPEN;
    desk.policy = PAID;
    desk.classicView = true;
    await qa.openProject(name);
    await viewTaken(qa, desk);

    await test.step("the classic view offers none, nor the profile; the Settings page offers both, both ticked", async () => {
      await expectDialogWithout(qa, desk, "classic");
      await closeDialog(qa);
      await openProfile(qa);
      await qa.page.waitForTimeout(SETTLE_MS);
      await expectNothingDrawn(qa);
      expect(desk.policyAsks, "an opening of the profile asks nothing").toEqual([]);
      await settingsFromProfile(qa);
      const section = sectionOf(qa);
      await expect(section.getByRole("heading", { name: "Exports", exact: true })).toBeVisible();
      await expect(section.getByText(SECTION_LINE, { exact: true })).toBeVisible();
      await expectSwitches(section, { watermark: true, endCard: true });
      await expect(section.getByText(LOCKED_LINE)).toHaveCount(0);
      await expect(section.getByRole("button")).toHaveCount(0);
      await expectReadable(await settingsWords(qa));
      await leaveSettings(qa);
      expect(await savedChoice(qa)).toEqual(other);
    });

    await test.step("the quick view offers none; the watermark turned off on the Settings page is saved", async () => {
      await restart(qa, desk, name, "quick");
      await expectDialogWithout(qa, desk, "quick");
      await closeDialog(qa);
      await openProfile(qa);
      await measure(drawnOnSettings(), async () => {
        await qa.page.getByRole("button", { name: "Settings", exact: true }).click();
        await expect(box(sectionOf(qa), "End card")).toBeVisible();
      });
      await expectSwitches(sectionOf(qa), { watermark: true, endCard: true });
      await box(sectionOf(qa), "Watermark").click();
      await expectSwitches(sectionOf(qa), { watermark: false, endCard: true });
      expect(await savedChoice(qa)).toEqual({
        ...other,
        [ACCOUNT]: { watermark: false, endCard: true },
      });
      await leaveSettings(qa);
    });

    await test.step("after a restart: still off on the Settings page and still nothing in the dialog; the end card turned off there is saved", async () => {
      await restart(qa, desk, name, "quick");
      await expectDialogWithout(qa, desk, "quick", "menu");
      await closeDialog(qa);
      await openSettings(qa);
      await expectSwitches(sectionOf(qa), { watermark: false, endCard: true });
      await box(sectionOf(qa), "End card").click();
      await expectSwitches(sectionOf(qa), { watermark: false, endCard: false });
      expect(await savedChoice(qa)).toEqual({
        ...other,
        [ACCOUNT]: { watermark: false, endCard: false },
      });
      await leaveSettings(qa);
      await expectDialogWithout(qa, desk, "quick");
      await closeDialog(qa);
    });

    await test.step("the classic view after another restart offers none; the watermark turned back on on the Settings page with the keyboard is saved", async () => {
      await restart(qa, desk, name, "classic");
      await expectDialogWithout(qa, desk, "classic", "menu");
      await closeDialog(qa);
      await openSettings(qa);
      await expectSwitches(sectionOf(qa), { watermark: false, endCard: false });
      await box(sectionOf(qa), "Watermark").focus();
      await qa.page.keyboard.press("Space");
      await expectSwitches(sectionOf(qa), { watermark: true, endCard: false });
      expect(await savedChoice(qa)).toEqual({
        ...other,
        [ACCOUNT]: { watermark: true, endCard: false },
      });
      await leaveSettings(qa);
    });

    expect(desk.policyAsks.every((ask) => ask.signedIn)).toBe(true);
  });

  test("billing off, every way: nothing asked and nothing drawn in either view or on the profile, which offers no Settings button, though a paid answer and a saved choice wait; the switches come back on the Settings page once billing opens", async ({
    qa,
    desk,
  }) => {
    test.setTimeout(420_000);
    const name = "sweep_qa_wm_billing_off";
    const saved = { [ACCOUNT]: { watermark: false, endCard: false } };
    await seedBeforeStart(qa.page, SAVED_KEY, JSON.stringify(saved));
    desk.policy = PAID;
    let started = false;
    for (const [how, usage] of Object.entries(BILLING_OFF)) {
      await test.step(how, async () => {
        qa.server.usage = usage;
        let read = usageAnswered(qa);
        if (started) await restart(qa, desk, name, "quick");
        else {
          desk.classicView = false;
          await qa.openProject(name);
          await viewTaken(qa, desk);
          started = true;
        }
        await usageRead(qa, read);
        if (usage.metered)
          await expect(
            qa.page.getByTestId("status-bar").getByText("488 cr left", { exact: true }),
          ).toBeVisible({ timeout: 15_000 });

        await expectDialogWithout(qa, desk, "quick");
        await closeDialog(qa);

        read = usageAnswered(qa);
        await openProfile(qa);
        await usageRead(qa, read);
        await expect(
          qa.page.getByText(
            usage.metered ? "Remaining" : "This account is not metered.",
            usage.metered ? { exact: true } : undefined,
          ),
        ).toBeVisible();
        await qa.page.waitForTimeout(SETTLE_MS);
        await expectNothingDrawn(qa);
        await expect(qa.page.getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
        await leaveProfile(qa);

        read = usageAnswered(qa);
        await restart(qa, desk, name, "classic");
        await usageRead(qa, read);
        await expectDialogWithout(qa, desk, "classic", "menu");
        await closeDialog(qa);

        expect(desk.policyAsks).toEqual([]);
        expect(await savedChoice(qa)).toEqual(saved);
      });
    }

    await test.step("control: the server opens billing, and the profile opened again offers its Settings button, where the switches are as saved; the dialog still offers none", async () => {
      qa.server.usage = BILLING_OPEN;
      await openSettings(qa);
      await expectSwitches(sectionOf(qa), { watermark: false, endCard: false });
      await leaveSettings(qa);
      expect(desk.sessions()).toEqual(Array.from({ length: ASKS_PER_OPENING }, () => true));
      await expectDialogWithout(qa, desk, "classic");
      await closeDialog(qa);
      expect(desk.sessions()).toEqual(Array.from({ length: ASKS_PER_OPENING }, () => true));
    });
  });

  test("a plan that ends locks the switches on, on the Settings page, and keeps the choice; a plan that starts again brings it back as it was; the dialog offers none throughout", async ({
    qa,
    desk,
  }) => {
    test.setTimeout(150_000);
    qa.server.usage = BILLING_OPEN;
    desk.policy = PAID;
    await qa.openProject("sweep_qa_wm_plan_ended");
    const kept = { [ACCOUNT]: { watermark: false, endCard: true } };

    await openSettings(qa);
    await expectSwitches(sectionOf(qa), { watermark: true, endCard: true });
    await box(sectionOf(qa), "Watermark").click();
    await expectSwitches(sectionOf(qa), { watermark: false, endCard: true });
    await leaveSettings(qa);
    expect(await savedChoice(qa)).toEqual(kept);
    await expectDialogWithout(qa, desk, "quick");
    await closeDialog(qa);

    await test.step("the plan ends: the server answers as for a free account, and both show on and locked, as its exports carry them", async () => {
      desk.policy = FREE;
      await openSettings(qa);
      await expectLocked(qa, desk, 2);
      await leaveSettings(qa);
      await expectDialogWithout(qa, desk, "quick", "menu");
      await closeDialog(qa);
      expect(await savedChoice(qa)).toEqual(kept);
    });

    await test.step("a plan starts again: the watermark is still off", async () => {
      desk.policy = PAID;
      await openSettings(qa);
      await expectSwitches(sectionOf(qa), { watermark: false, endCard: true });
      await leaveSettings(qa);
      await expectDialogWithout(qa, desk, "quick");
      await closeDialog(qa);
    });
  });

  test("edge answers: an account let off the watermark gets only the end card on the Settings page; an older server, another account's answer and a failing policy route draw nothing and break nothing", async ({
    qa,
    desk,
  }) => {
    test.setTimeout(240_000);
    const name = "sweep_qa_wm_edges";
    qa.server.usage = BILLING_OPEN;
    desk.policy = EXEMPT;
    await qa.openProject(name);

    await test.step("let off the watermark: the end card alone on the Settings page, nothing in the dialog", async () => {
      await openSettings(qa);
      await expectSwitches(sectionOf(qa), { endCard: true });
      await leaveSettings(qa);
      await expectDialogWithout(qa, desk, "quick");
      await closeDialog(qa);
    });

    let openings = 1;
    const nothing: Array<[string, Policy | number]> = [
      ["an older server's answer, which names no switch", OLDER],
      ["a paid answer for another account", SOMEONE_ELSE],
      ["the policy route failing (503)", 503],
    ];
    for (const [what, answer] of nothing) {
      await test.step(what, async () => {
        desk.policy = answer;
        await openSettings(qa);
        await expectNoSwitches(qa, desk, ++openings);
        await expect(settingsHeading(qa)).toBeVisible();
        await leaveSettings(qa);
        const dialog = await expectDialogWithout(qa, desk, "quick");
        await expect(dialog.getByRole("button", { name: "Export", exact: true })).toBeEnabled();
        await closeDialog(qa);
      });
    }

    await test.step("control: a paid answer in the same app draws both on the Settings page", async () => {
      desk.policy = PAID;
      await openSettings(qa);
      await expectSwitches(sectionOf(qa), { watermark: true, endCard: true });
      await leaveSettings(qa);
    });

    await test.step("let off the watermark, after a restart: nothing in the classic view, the end card alone on the Settings page", async () => {
      desk.policy = EXEMPT;
      await restart(qa, desk, name, "classic");
      await expectDialogWithout(qa, desk, "classic");
      await closeDialog(qa);
      await openSettings(qa);
      await expectSwitches(sectionOf(qa), { endCard: true });
      await leaveSettings(qa);
    });
    expect(desk.policyAsks.every((ask) => ask.signedIn)).toBe(true);
  });

  test("while billing is open each opening of the Settings page asks for the policy as it opens, with the session, and no more while it stays open; an opening of the profile or of the export dialog asks nothing; with billing off, nothing at all", async ({
    qa,
    desk,
  }) => {
    test.setTimeout(240_000);
    const name = "sweep_qa_wm_asks";
    qa.server.usage = BILLING_OPEN;
    desk.policy = PAID;
    await qa.openProject(name);
    await expect(
      qa.page.getByTestId("status-bar").getByText("488 cr left", { exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await qa.page.waitForTimeout(SETTLE_MS);
    expect(desk.policyAsks, "nothing is asked before the Settings page is opened").toEqual([]);

    /** One opening of the Settings page from the profile: the profile held open a moment, asking nothing; the page drawn, held open a
     *  moment, left. Its asks are one mount's, each with the session, made as it opened. */
    const once = async (): Promise<void> => {
      const before = desk.policyAsks.length;
      await openProfile(qa);
      await qa.page.waitForTimeout(SETTLE_MS);
      expect(desk.policyAsks, "an opening of the profile asks nothing").toHaveLength(before);
      await settingsFromProfile(qa);
      await expect(sectionOf(qa)).toBeVisible();
      await qa.page.waitForTimeout(SETTLE_MS);
      await leaveSettings(qa);
      const asks = desk.policyAsks.slice(before);
      expect(
        asks.map((ask) => ask.signedIn),
        "the asks of this opening",
      ).toEqual(Array.from({ length: ASKS_PER_OPENING }, () => true));
      expect(asks[asks.length - 1].at - asks[0].at, "made as it opened").toBeLessThan(BURST_MS);
    };

    for (const way of ["button", "menu", "button"] as const) {
      await expectDialogWithout(qa, desk, "quick", way);
      await closeDialog(qa);
    }
    expect(desk.policyAsks, "the export dialog asks nothing").toEqual([]);
    for (let i = 0; i < 2; i++) await once();
    const beforeRestart = desk.policyAsks.length;
    await restart(qa, desk, name, "classic");
    expect(desk.policyAsks, "a restart asks nothing by itself").toHaveLength(beforeRestart);
    for (const way of ["menu", "button"] as const) {
      await expectDialogWithout(qa, desk, "classic", way);
      await closeDialog(qa);
    }
    await once();
    const opened = 3 * ASKS_PER_OPENING;
    expect(desk.policyAsks).toHaveLength(opened);

    await test.step("billing off: the same openings ask nothing, and the profile offers no Settings button", async () => {
      qa.server.usage = BALANCE;
      const read = usageAnswered(qa);
      await restart(qa, desk, name, "quick");
      await usageRead(qa, read);
      await expectDialogWithout(qa, desk, "quick");
      await closeDialog(qa);
      await openProfile(qa);
      await qa.page.waitForTimeout(SETTLE_MS);
      await expectNothingDrawn(qa);
      await expect(qa.page.getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
      await leaveProfile(qa);
      expect(desk.policyAsks).toHaveLength(opened);
    });
  });
});
