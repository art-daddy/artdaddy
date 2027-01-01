// Who waits for "Clip and project differ", and how it ends. A question nobody answered must end too, and differently from "Keep Current":
// the clip that waits for it is placed, and the project is asked another time.
import { afterEach, describe, expect, it } from "vitest";

import {
  answerCanvasQuestion,
  confirmCanvasChange,
  mountCanvasQuestionBox,
  useCanvasQuestion,
} from "./canvasQuestionHost";
import { useCanvasSetting } from "./canvasSetting";

const open = () => useCanvasQuestion.getState().open;
const boxes: Array<() => void> = [];
const box = () => {
  const remove = mountCanvasQuestionBox();
  boxes.push(remove);
  return () => boxes.splice(boxes.indexOf(remove), 1)[0]();
};

afterEach(() => {
  for (const remove of boxes.splice(0)) remove();
  useCanvasSetting.setState({ setting: { choice: "ask", since: 0 } });
});

describe("the question on screen", () => {
  it("says what it is about, and ends with the person's answer", async () => {
    box();
    for (const [about, title, change] of [
      [undefined, "Clip and project differ", true],
      [{ subject: "pictures" as const }, "Pictures and project differ", false],
    ] as const) {
      const answer = confirmCanvasChange("The words.", about);
      expect(open()).toMatchObject({ title, message: "The words." });
      answerCanvasQuestion(open()!.id, change, false);
      expect(await answer).toBe(change);
      expect(open()).toBeNull();
    }
    expect(useCanvasSetting.getState().setting.choice).toBe("ask");
  });

  it("with 'Don't ask again' the answer is this computer's setting before anything else happens", async () => {
    box();
    for (const [change, choice] of [
      [true, "change"],
      [false, "keep"],
    ] as const) {
      const answer = confirmCanvasChange("The words.").then(
        () => useCanvasSetting.getState().setting.choice,
      );
      answerCanvasQuestion(open()!.id, change, true);
      expect(await answer).toBe(choice);
    }
  });

  it("takes one answer, and only for itself", async () => {
    box();
    const project = new AbortController();
    const first = confirmCanvasChange("One.", undefined, project.signal);
    const { id } = open()!;
    answerCanvasQuestion(id, false, false);
    answerCanvasQuestion(id, true, true);
    expect(await first).toBe(false);

    const second = confirmCanvasChange("Two.");
    answerCanvasQuestion(id, false, true); // a late click on the first one's button
    project.abort(); // and the first one's project closes
    expect(open()).toMatchObject({ message: "Two." });
    expect(useCanvasSetting.getState().setting.choice).toBe("ask");
    answerCanvasQuestion(open()!.id, true, false);
    expect(await second).toBe(true);
  });
});

describe("a question nobody answers", () => {
  it("is refused when there is no box to show it in", async () => {
    await expect(confirmCanvasChange("The words.")).rejects.toThrow();
    expect(open()).toBeNull();
  });

  it("is refused while another is on screen, which goes on waiting", async () => {
    box();
    const first = confirmCanvasChange("One.");
    await expect(confirmCanvasChange("Two.")).rejects.toThrow();
    expect(open()).toMatchObject({ message: "One." });
    answerCanvasQuestion(open()!.id, true, false);
    expect(await first).toBe(true);
  });

  it("ends when its project closes, before or after it is on screen, and the next one can be asked", async () => {
    box();
    const closed = new AbortController();
    const waiting = confirmCanvasChange("One.", undefined, closed.signal);
    closed.abort();
    await expect(waiting).rejects.toThrow();
    expect(open()).toBeNull();
    await expect(confirmCanvasChange("Two.", undefined, closed.signal)).rejects.toThrow();
    expect(open()).toBeNull();

    const next = confirmCanvasChange("Three.", undefined, new AbortController().signal);
    answerCanvasQuestion(open()!.id, true, false);
    expect(await next).toBe(true);
  });

  it("ends when the box goes away under it", async () => {
    const remove = box();
    const waiting = confirmCanvasChange("The words.");
    remove();
    await expect(waiting).rejects.toThrow();
    expect(open()).toBeNull();
  });
});
