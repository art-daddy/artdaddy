// The model and the effort in the message box: what the person picks is what the agent is asked
// to use.
import { plainText } from "./fixtures/replies/plainText";
import { expect, test, type AgentRig } from "./lib/qa";

const asked = (qa: AgentRig, i: number) =>
  qa.server.modelRounds()[i]?.body as { model?: string; effort?: string } | undefined;

test.describe("choosing a model and effort", () => {
  test.setTimeout(90_000);

  test("each model and effort picked is the one the round asks for", async ({ qa }) => {
    qa.server.script(
      plainText("Answered on sol at high."),
      plainText("Answered on luna with no reasoning."),
    );
    await qa.openProject();
    // A new app starts on the default model at medium (owner decision, 14 Nov), on the standard
    // window.
    await expect(qa.modelButton).toHaveAccessibleName("Model: GPT-6 Luna");
    await expect(qa.effortButton).toHaveAccessibleName("Effort and context size: Medium · 272K");
    // The menu offers the two models, the one in use ticked.
    const menu = await qa.openModelMenu();
    await expect(menu.getByRole("menuitemradio")).toHaveCount(2);
    await expect(
      menu.getByRole("menuitemradio", { name: "GPT-6 Luna", exact: true }),
    ).toBeChecked();
    await expect(
      menu.getByRole("menuitemradio", { name: "GPT-6.1 Sol", exact: true }),
    ).not.toBeChecked();

    await qa.pickModel("GPT-6.1 Sol");
    // sol has no "none": it is not offered, so it cannot be sent.
    await qa.openEffortPanel();
    await expect(qa.effortChoice("None")).toHaveCount(0);
    await expect(qa.effortChoice("Low")).toBeVisible();
    await qa.pickEffort("High");
    await qa.send("Plan the edit");
    await expect(qa.reply("Answered on sol at high.")).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa, 0)).toMatchObject({ model: "gpt-6.1-sol", effort: "high" });

    await qa.pickModel("GPT-6 Luna");
    await qa.openEffortPanel();
    await expect(qa.effortChoice("None")).toHaveCount(1);
    await qa.pickEffort("None");
    await qa.send("Now a quick one");
    await expect(qa.reply("Answered on luna with no reasoning.")).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa, 1)).toMatchObject({ model: "gpt-6-luna", effort: "none" });
  });

  test("moving to a model that cannot take the chosen effort moves the effort to one it can", async ({
    qa,
  }) => {
    qa.server.script(plainText("Answered on sol."));
    await qa.openProject();
    await qa.pickEffort("None");
    await qa.pickModel("GPT-6.1 Sol");
    await expect(qa.effortButton).toHaveAccessibleName("Effort and context size: Low · 272K");
    await qa.openEffortPanel();
    await expect(qa.effortChoice("Low")).toBeChecked();
    await qa.closeEffortPanel();
    await qa.send("Hello");
    await expect(qa.reply("Answered on sol.")).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa, 0)).toMatchObject({ model: "gpt-6.1-sol", effort: "low" });
  });

  test("the model menu and the effort panel close on a press outside or Escape, and choose nothing", async ({
    qa,
  }) => {
    qa.server.script(plainText("Answered on the defaults."));
    await qa.openProject();
    const menu = await qa.openModelMenu();
    // A press on another control closes the menu (and that control opens).
    await qa.effortButton.click();
    await expect(menu).toHaveCount(0);
    await expect(qa.effortPanel).toBeVisible();
    await qa.page.keyboard.press("Escape");
    await expect(qa.effortPanel).toHaveCount(0);
    await expect(qa.modelButton).toHaveAccessibleName("Model: GPT-6 Luna");
    await expect(qa.effortButton).toHaveAccessibleName("Effort and context size: Medium · 272K");
    await qa.send("Hello");
    await expect(qa.reply("Answered on the defaults.")).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa, 0)).toMatchObject({ model: "gpt-6-luna", effort: "medium" });
  });
});
