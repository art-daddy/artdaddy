// Where two pieces of a clip's sound meet, in this browser's own Web Audio (art-daddy/backlog#268): the preview's sound
// engine (src/preview/audioEngine.ts) starts each piece on a whole context frame with frameTime(), stops a piece started
// near its moment on the frame the next one starts on, and starts a piece whose first frames came too near part-way in,
// with an offset. Whether the browser keeps those to the frame is the browser's: a frame early or late where a stop meets
// a start is a click on every such seam. Rendered offline, so nothing here depends on the machine's speed.
//
// Each piece holds a ramp that continues the one before it (one step a frame), so the output must be that ramp, step by
// step, wherever pieces meet: a frame of silence, a frame played twice or two pieces at once breaks a step.
//
//   npm run e2e:ui -- e2e/ui/preview/pieceSeam.spec.ts
import { expect, test } from "../agent-and-models/lib/qa";

test("pieces of a clip's sound meet sample for sample where one stops and the next starts, in this browser (art-daddy/backlog#268)", async ({
  qa,
}) => {
  await qa.open();
  const cases = await qa.page.evaluate(async () => {
    if (typeof OfflineAudioContext === "undefined") return null;
    const load = new Function("p", "return import(p)") as (
      p: string,
    ) => Promise<{ frameTime(frame: number, sampleRate: number): number }>;
    const { frameTime } = await load("/src/preview/audioEngine.ts");
    const STEP = 1 / 65536; // exact in float32 for every value used here
    const out: Array<Record<string, unknown>> = [];
    for (const rate of [44100, 48000]) {
      // First frames off the 128-frame render grid, and pieces as the engine builds them: a quarter second, half a
      // second, and a piece cut short where its chunk ended.
      for (const [f0, lenA] of [
        [4097, Math.round(0.25 * rate)],
        [11025 + 37, Math.round(0.5 * rate)],
        [Math.round(1.25 * rate) + 61, 1234],
      ]) {
        const lenB = 3000;
        const skip = 77;
        const gap = 500;
        const lenC = 2000;
        const fC = f0 + lenA + lenB + gap; // the frame C's own frame 0 belongs on
        const total = fC + lenC + 1000;
        const ctx = new OfflineAudioContext(1, total, rate);
        const ramp = (n: number, from: number): AudioBuffer => {
          const b = ctx.createBuffer(1, n, rate);
          const d = b.getChannelData(0);
          for (let i = 0; i < n; i++) d[i] = (from + i + 1) * STEP;
          return b;
        };
        const src = (b: AudioBuffer): AudioBufferSourceNode => {
          const s = ctx.createBufferSource();
          s.buffer = b;
          s.connect(ctx.destination);
          return s;
        };
        // A: started on its frame and stopped where B starts (a piece started near its moment).
        const a = src(ramp(lenA, 0));
        a.start(frameTime(f0, rate));
        a.stop(frameTime(f0 + lenA, rate));
        // B: started where A stops, ending with its buffer (a slice started well ahead).
        src(ramp(lenB, lenA)).start(frameTime(f0 + lenA, rate));
        // C: its first `skip` frames left out: started on frame fC + skip, `skip` frames in.
        src(ramp(lenC, lenA + lenB + gap)).start(frameTime(fC + skip, rate), skip / rate);
        const y = (await ctx.startRendering()).getChannelData(0);
        const v = (i: number): number => Math.round(y[i] / STEP);
        // The A+B stretch: where it begins, and every frame after it one step up from the one before.
        const onset = y.findIndex((x) => x !== 0);
        const breaks: Array<{ frame: number; got: number; want: number }> = [];
        for (let i = onset + 1; i < onset + lenA + lenB && breaks.length < 4; i++)
          if (v(i) !== v(i - 1) + 1) breaks.push({ frame: i, got: v(i), want: v(i - 1) + 1 });
        const endsAt = (() => {
          let i = onset;
          while (i < total && y[i] !== 0) i++;
          return i;
        })();
        // C: silent until fC + skip, then its own frame `skip` on, step by step.
        const cOnset = y.findIndex((x, i) => i >= endsAt && x !== 0);
        const cBreaks: Array<{ frame: number; got: number; want: number }> = [];
        for (let i = cOnset + 1; i < cOnset + lenC - skip && cBreaks.length < 4; i++)
          if (v(i) !== v(i - 1) + 1) cBreaks.push({ frame: i, got: v(i), want: v(i - 1) + 1 });
        out.push({
          rate,
          f0,
          lenA,
          onset,
          firstValue: v(onset),
          sounding: endsAt - onset,
          breaks,
          cOnset,
          cWant: fC + skip,
          cFirstValue: v(cOnset),
          cWantValue: lenA + lenB + gap + skip + 1,
          cBreaks,
        });
      }
    }
    return out;
  });
  test.skip(
    cases === null,
    "this browser build has no Web Audio (Playwright's WebKit on Windows); WebKit runs this on Linux and macOS",
  );
  test.info().annotations.push({ type: "seams", description: JSON.stringify(cases) });
  for (const c of cases ?? []) {
    const where = JSON.stringify(c);
    // A starts on its frame with its first sample, and A then B sound as one unbroken ramp.
    expect(c.onset, `A did not start on its frame: ${where}`).toBe(c.f0);
    expect(c.firstValue, `A did not start with its first frame: ${where}`).toBe(1);
    expect(c.breaks, `where A stops and B starts, the sound broke: ${where}`).toEqual([]);
    expect(c.sounding, `A and B did not sound exactly their frames: ${where}`).toBe(
      (c.lenA as number) + 3000,
    );
    // C, started part-way in, starts on its frame with its own frame `skip`, unbroken after.
    expect(c.cOnset, `C, started part-way in, did not start on its frame: ${where}`).toBe(c.cWant);
    expect(c.cFirstValue, `C did not start from the frame it was given: ${where}`).toBe(
      c.cWantValue,
    );
    expect(c.cBreaks, `C broke: ${where}`).toEqual([]);
  }
});
