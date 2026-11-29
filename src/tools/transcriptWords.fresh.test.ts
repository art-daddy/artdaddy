// The words the assistant is told when a transcript is not ready, and the times and lengths in them, from a fresh load
// of transcriptWords.ts in each test: the table of words is built when the file loads, and the mutation run only sees
// a test read load-time code when the test itself did the loading. The words are held to the study's frozen output
// (__fixtures__/notReadyWording.json), as transcriptWords.test.ts holds them; the edges of the time words are here.
import { beforeAll, describe, expect, it, vi } from "vitest";

import golden from "./__fixtures__/notReadyWording.json";

// The first load of these modules is the slow one (they are transformed then): done once here, so that a test's own
// fresh load only runs them again, well inside a test's time on a busy machine.
beforeAll(async () => {
  await Promise.all([import("./transcriptWords")]);
}, 120_000);

async function load() {
  vi.resetModules();
  return import("./transcriptWords");
}

describe("the not-ready words, from a fresh load", () => {
  it("are the study's words for every number it was given", async () => {
    const t = await load();
    for (const [eta, text] of golden.words as unknown as [number, string][])
      expect(t.renderNotReady("words", { eta }), `eta ${eta}`).toBe(text);
    for (const [pct, eta, text] of golden.download as unknown as [number, number | null, string][])
      expect(t.renderNotReady("download", { pct, eta: eta ?? undefined }), `${pct}% ${eta}`).toBe(
        text,
      );
    for (const [span, factor, text] of golden.too_long as unknown as [number, number, string][])
      expect(
        t.renderNotReady("too_long", {
          span,
          time: span * factor,
          fit: t.EXAMPLE_LEN_S,
          from: t.EXAMPLE_FROM_S,
          to: t.EXAMPLE_FROM_S + t.EXAMPLE_LEN_S,
          fitTime: t.EXAMPLE_LEN_S * factor,
        }),
        `${span} s at ${factor}`,
      ).toBe(text);
  });

  it("say, for a PC too slow for any span, what it would take and that nothing fits", async () => {
    const t = await load();
    expect(
      t.renderNotReady("too_slow", { span: 1800, time: 7200, minSpan: 10, minTime: 900, cap: 600 }),
    ).toBe(
      "Transcribing these 30 minutes would take about 2 hours on this PC, and even 10 seconds would take about 15 minutes. " +
        "No span can be transcribed here in 10 minutes. Don't guess what is said. Tell the user, and stop asking.",
    );
  });

  it("leave the time left out when it cannot be told: none, zero, or not a finite number", async () => {
    const t = await load();
    const bare = t.renderNotReady("words", {});
    expect(bare.startsWith("The words are not ready yet. ")).toBe(true);
    for (const eta of [0, -30, Number.NaN, Number.POSITIVE_INFINITY])
      expect(t.renderNotReady("words", { eta }), String(eta)).toBe(bare);
    expect(t.renderNotReady("download", { pct: 40, eta: Number.POSITIVE_INFINITY })).toContain(
      "(40%)",
    );
  });

  it("say a percent as a whole number from 0 to 100", async () => {
    const { SAY } = await load();
    expect([42.5, 250, -3, Number.NaN, 0.4, 99.6].map(SAY.percent)).toEqual([
      "43",
      "100",
      "0",
      "0",
      "0",
      "100",
    ]);
  });

  it("say nothing that is not a number as anything but none of it", async () => {
    const t = await load();
    expect(t.approxTime(Number.NaN)).toBe("less than a minute");
    expect(t.lengthWords(-5)).toBe("0 seconds");
    expect(t.paddedClock(Number.POSITIVE_INFINITY)).toBe("00:00");
  });
});

describe("the times and lengths in a note to the model", () => {
  it("say a length singular at one, in seconds below a minute and in minutes from one", async () => {
    const t = await load();
    expect([1, 59.4, 59.6, 60, 89, 90, 3600].map(t.lengthWords)).toEqual([
      "1 second",
      "59 seconds",
      "1 minute",
      "1 minute",
      "1 minute",
      "2 minutes",
      "60 minutes",
    ]);
  });

  it("show a clock as m:ss, and as h:mm:ss from the hour", async () => {
    const t = await load();
    expect(
      [0, 59.4, 61, 599.5, 3599.4, 3599.5, 3600, 3661, 36000, -1, Number.NaN].map(t.clock),
    ).toEqual([
      "0:00",
      "0:59",
      "1:01",
      "10:00",
      "59:59",
      "1:00:00",
      "1:00:00",
      "1:01:01",
      "10:00:00",
      "0:00",
      "0:00",
    ]);
    expect([3599, 3600, 3661].map(t.paddedClock)).toEqual(["59:59", "1:00:00", "1:01:01"]);
  });

  it("say a duration in its largest units: seconds, minutes, hours and minutes, days and hours", async () => {
    const t = await load();
    const hour = 3600;
    expect(
      [
        0,
        1,
        59,
        60,
        89,
        90,
        3569,
        3599,
        hour,
        1.5 * hour,
        25 * hour,
        47 * hour + 59 * 60,
        48 * hour,
        49 * hour,
        72 * hour,
        Number.NaN,
      ].map(t.formatDuration),
    ).toEqual([
      "0 seconds",
      "1 second",
      "59 seconds",
      "1 minute",
      "1 minute",
      "2 minutes",
      "59 minutes",
      "1 hour",
      "1 hour",
      "1 hour 30 minutes",
      "25 hours",
      "47 hours 59 minutes",
      "2 days",
      "2 days 1 hour",
      "3 days",
      "0 seconds",
    ]);
  });

  it("place the example span at the study's 05:00 only when all of it lies inside the span asked for", async () => {
    const t = await load();
    const pace = { startupS: 10, rate: 1 };
    expect(t.tooLongNotReady(pace, 0, 480, 600).values).toMatchObject({
      fit: 180,
      from: 300,
      to: 480,
    });
    expect(t.tooLongNotReady(pace, 0, 479, 600).values).toMatchObject({
      fit: 180,
      from: 0,
      to: 180,
    });
    expect(t.tooLongNotReady(pace, 300, 900, 600).values).toMatchObject({ from: 300, to: 480 });
    expect(t.tooLongNotReady(pace, 301, 900, 600).values).toMatchObject({ from: 301, to: 481 });
  });
});
