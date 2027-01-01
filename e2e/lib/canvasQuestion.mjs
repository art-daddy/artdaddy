// The question the app asks when a clip, or a batch of pictures, does not fit the project ("Clip and project differ",
// "Pictures and project differ"), read and answered in the page. It is one of the app's own boxes
// (src/components/CanvasQuestionDialog.tsx), so what answers the system's boxes never sees it: the attention lane's box.ps1,
// the browser shell's stand-in for the dialog plugin.
//
// `d` is a page driver whose `eval(expression)` waits for a promise: the desktop lanes', the timeline sweep's, or a browser
// page as `{ eval: (expression) => page.evaluate(expression) }`.
//
// A project asks once (art-daddy/backlog#1231), so a script meets the box at most once in each project it makes, until
// "Ask me" is chosen in the Inspector.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const BOX = `[...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].find((box) =>
  /^(Clip|Pictures) and project differ$/.test(box.querySelector("h1")?.textContent ?? ""))`;

/** The box as it stands: its title, its text, its buttons from left to right and whether "Don't ask again" is ticked. Null
 *  when it is not on screen. */
export function canvasBox(d) {
  return d.eval(`(() => {
    const box = ${BOX};
    return box ? {
      title: box.querySelector("h1").textContent,
      text: box.querySelector("p").textContent,
      buttons: [...box.querySelectorAll("button")].map((b) => b.textContent),
      remember: box.querySelector("input").checked,
    } : null;
  })()`);
}

export async function waitCanvasBox(d, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const box = await canvasBox(d);
    if (box) return box;
    if (Date.now() > end) throw new Error(`no box about the project's shape came in ${ms} ms`);
    await sleep(100);
  }
}

/** Press "Keep Current" or "Change to Match"; says whether the box was there. element.click() moves no pointer and no focus,
 *  so it also works on a window that is behind another. */
export function pressInCanvasBox(d, button) {
  return d.eval(`(() => {
    const hit = [...(${BOX}?.querySelectorAll("button") ?? [])]
      .find((b) => b.textContent === ${JSON.stringify(button)});
    hit?.click();
    return !!hit;
  })()`);
}

/** Wait for `placing` (clips on their way to the timeline), pressing `button` if the box comes. Gives back what `placing`
 *  gave and the box that was answered, null when nothing was asked. */
export async function answerWhile(d, placing, button) {
  let over = false;
  const end = () => {
    over = true;
  };
  const settled = placing.then(end, end);
  let asked = null;
  while (!over) {
    const box = await canvasBox(d);
    if (box && (await pressInCanvasBox(d, button))) asked = box;
    else await Promise.race([settled, sleep(100)]);
  }
  return { result: await placing, asked };
}
