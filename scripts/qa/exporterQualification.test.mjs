import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { createServer } from "vite";
import {
  BASE_OUTCOME_BUDGET_MS, MIN_INFORMATIVE_SAMPLES, NEAR_BLANK_LEVEL, NEAR_EXACT_ERROR, PHOTO_MATCH_ERROR, REQUIRED_PASSES,
  captionsFadedIn, describePhotoFailures, describePictureFailures, estimateFacts, estimateFailures, judgePhotoPictures, judgeSourcePictures, outcomeBudgetMs,
  photoSamples, sha256OfFile, temporarySpaceFailures,
} from "./exporterQualification.mjs";
import { coldStartFailure } from "./exporterColdStart.mjs";
import { freeLoopbackPort, listenOnFreePort, qaServerOptionsForRun } from "./exporterVite.mjs";
import { crashOwned, startRecovery } from "./exporterRecovery.mjs";
import { BLACK_TAIL_PHOTO_PICTURES, REAL_ALLOWANCE_BYTES, REAL_CAPTION_SAMPLES, REAL_COLD_MESSAGE, REAL_FEW_MESSAGE, REAL_MEASURED_MESSAGE, REAL_PHONE_PICTURES, REAL_PHOTO_PICTURES,
  REAL_WEB_PICTURES, STILL_PHOTO_PICTURES } from "./exporterQualification.fixtures.mjs";

const library = JSON.parse(await readFile(new URL("./exporterPromiseCases.json", import.meta.url), "utf8"));
const declared = library.temporarySpace;
const rules = (verdict) => verdict.failures.map((failure) => failure.rule).sort();

const REAL_PHONE = REAL_PHONE_PICTURES;
const REAL_WEB = REAL_WEB_PICTURES;
// The first sampled frame of the earlier NASA clip was pure black, which made "closer than a blank frame" (0 < 0)
// unsatisfiable for any export, however faithful.
const BLACK_LEAD_IN = { at: 0.15, sourceError: 0.02, blankError: 0, controlError: 0 };

test("faithful real phone and web renders are accepted", () => {
  for (const samples of [REAL_PHONE, REAL_WEB]) {
    const verdict = judgeSourcePictures(samples);
    assert.deepEqual(verdict.failures, []);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.informativeSamples, 3);
  }
});

test("a faithful render of a clip with a black lead-in is accepted, and a wrong picture over black is not", () => {
  assert.equal(judgeSourcePictures([BLACK_LEAD_IN, REAL_WEB[1], REAL_WEB[2]]).ok, true);
  for (const wrong of [255, 128, NEAR_EXACT_ERROR + 0.5]) {
    const verdict = judgeSourcePictures([{ ...BLACK_LEAD_IN, sourceError: wrong }, REAL_WEB[1], REAL_WEB[2]]);
    assert.equal(verdict.ok, false);
    assert.deepEqual(rules(verdict), ["dark-reference-mismatch"]);
  }
});

test("a render that lost its picture or its orientation is rejected whatever the other frames show", () => {
  const lost = judgeSourcePictures([REAL_PHONE[0], { ...REAL_PHONE[1], sourceError: REAL_PHONE[1].blankError }, REAL_PHONE[2]]);
  assert.equal(lost.ok, false);
  assert.ok(rules(lost).includes("blank-frame"));
  const blankOnly = judgeSourcePictures([REAL_PHONE[0], { at: 0.75, sourceError: 30, blankError: 20, controlError: 60 }, REAL_PHONE[2]]);
  assert.deepEqual(rules(blankOnly), ["blank-frame"]);
  const rotationIgnored = judgeSourcePictures([REAL_PHONE[0], REAL_PHONE[1], { ...REAL_PHONE[2], sourceError: REAL_PHONE[2].controlError }]);
  assert.deepEqual(rules(rotationIgnored), ["wrong-control"]);
  assert.match(describePictureFailures(rotationIgnored), /does not follow the mapped source picture \(at 2s\)/);
});

test("a clip that is dark at every sampled time cannot prove a picture, however close the black output is", () => {
  const dark = [0.15, 0.75, 2].map((at) => ({ at, sourceError: 0, blankError: 0, controlError: 0 }));
  const verdict = judgeSourcePictures(dark);
  assert.equal(verdict.ok, false);
  assert.deepEqual(rules(verdict), ["too-few-informative-frames"]);
  const oneLit = judgeSourcePictures([dark[0], dark[1], REAL_WEB[2]]);
  assert.equal(oneLit.ok, false);
  assert.equal(oneLit.informativeSamples, MIN_INFORMATIVE_SAMPLES - 1);
});

test("missing, empty and non-finite measurements never pass", () => {
  for (const bad of [undefined, null, [], "samples", {}]) assert.equal(judgeSourcePictures(bad).ok, false);
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, "0.4", null, undefined]) {
    for (const key of ["sourceError", "blankError", "controlError"]) {
      const verdict = judgeSourcePictures([{ ...REAL_WEB[0], [key]: value }, REAL_WEB[1], REAL_WEB[2]]);
      assert.equal(verdict.ok, false, `${key}=${String(value)}`);
      assert.ok(rules(verdict).includes("malformed-sample"));
    }
  }
});

test("the dark-frame boundary is the documented constant on both sides", () => {
  const sample = (blankError, sourceError) => ({ at: 0.15, sourceError, blankError, controlError: 0 });
  assert.equal(judgeSourcePictures([sample(NEAR_BLANK_LEVEL - 0.001, NEAR_EXACT_ERROR), REAL_WEB[1], REAL_WEB[2]]).ok, true);
  assert.equal(judgeSourcePictures([sample(NEAR_BLANK_LEVEL - 0.001, NEAR_EXACT_ERROR + 0.001), REAL_WEB[1], REAL_WEB[2]]).ok, false);
  // Exactly at the level the frame is informative again, so the strict rules apply (and a zero control cannot be beaten).
  assert.deepEqual(rules(judgeSourcePictures([sample(NEAR_BLANK_LEVEL, 0.5), REAL_WEB[1], REAL_WEB[2]])), ["wrong-control"]);
});

const at = fc.constantFrom(0.15, 0.75, 2);
const faithfulInformative = fc.tuple(fc.double({ min: NEAR_BLANK_LEVEL, max: 255, noNaN: true }), fc.double({ min: 1, max: 255, noNaN: true }),
  fc.double({ min: 0, max: 0.99, noNaN: true }), at).map(([blankError, controlError, fraction, time]) =>
  ({ at: time, sourceError: Math.min(blankError, controlError) * fraction, blankError, controlError }));
const faithfulDark = fc.tuple(fc.double({ min: 0, max: NEAR_BLANK_LEVEL - 0.01, noNaN: true }), fc.double({ min: 0, max: 255, noNaN: true }),
  fc.double({ min: 0, max: NEAR_EXACT_ERROR, noNaN: true }), at).map(([blankError, controlError, sourceError, time]) =>
  ({ at: time, sourceError, blankError, controlError }));
const faithfulSet = fc.tuple(fc.array(faithfulInformative, { minLength: MIN_INFORMATIVE_SAMPLES, maxLength: 4 }), fc.array(faithfulDark, { maxLength: 2 }))
  .chain(([lit, dark]) => fc.shuffledSubarray([...lit, ...dark], { minLength: lit.length + dark.length, maxLength: lit.length + dark.length }));
const anySample = fc.record({ at, sourceError: fc.double({ min: 0, max: 255, noNaN: true }),
  blankError: fc.double({ min: 0, max: 255, noNaN: true }), controlError: fc.double({ min: 0, max: 255, noNaN: true }) });

test("property: every faithful set is accepted, in any order", () => {
  fc.assert(fc.property(faithfulSet, (samples) => {
    assert.deepEqual(judgeSourcePictures(samples).failures, []);
    assert.deepEqual(judgeSourcePictures([...samples].reverse()).failures, []);
  }), { numRuns: 200 });
});

test("property: corrupting any one informative sample is rejected for the rule it breaks", () => {
  fc.assert(fc.property(faithfulSet, fc.nat(), fc.constantFrom("blank-frame", "wrong-control"), (samples, pick, rule) => {
    const lit = samples.map((sample, index) => ({ sample, index })).filter(({ sample }) => sample.blankError >= NEAR_BLANK_LEVEL);
    const target = lit[pick % lit.length];
    const corrupted = samples.map((sample, index) => index !== target.index ? sample :
      { ...sample, sourceError: rule === "blank-frame" ? sample.blankError + 0.5 : Math.max(sample.controlError, sample.sourceError) });
    const verdict = judgeSourcePictures(corrupted);
    assert.equal(verdict.ok, false);
    assert.ok(rules(verdict).includes(rule), `${rule} missing from ${rules(verdict)}`);
  }), { numRuns: 200 });
});

test("property: the verdict does not depend on sample order, and a closer render never adds a failure", () => {
  fc.assert(fc.property(fc.array(anySample, { minLength: 1, maxLength: 5 }), fc.nat(), (samples, pick) => {
    assert.deepEqual(rules(judgeSourcePictures(samples)), rules(judgeSourcePictures([...samples].reverse())));
    const index = pick % samples.length;
    const before = judgeSourcePictures(samples).failures.filter((failure) => failure.rule !== "too-few-informative-frames");
    const closer = samples.map((sample, position) => position === index ? { ...sample, sourceError: 0 } : sample);
    const after = judgeSourcePictures(closer).failures.filter((failure) => failure.rule !== "too-few-informative-frames");
    assert.ok(after.length <= before.length);
  }), { numRuns: 200 });
});

// The photo line (art-daddy/backlog#439): its photos follow a lead video, so a check that reads only the lead can pass an export whose
// photos are missing. These are the harness's measurements of the line's real export and of two wrong exports of it.
const PHOTO_LINE = library.cases.find((entry) => entry.source === "generated-photos");
const photoRules = (verdict) => verdict.failures.map((failure) => `${failure.photo}/${failure.frame}/${failure.rule}`).sort();
const PHOTO_ERRORS = ["sourceError", "blankError", "stillError", "otherPhotoError", "otherMomentError"];

test("the real export of the photo line is accepted at the first, middle and last frame of both photos", () => {
  const verdict = judgePhotoPictures(REAL_PHOTO_PICTURES, PHOTO_LINE);
  assert.deepEqual(verdict.failures, []);
  assert.equal(verdict.ok, true);
  assert.equal(judgePhotoPictures([...REAL_PHOTO_PICTURES].reverse(), PHOTO_LINE).ok, true);
});

test("an export whose photos are missing, or shown without their zoom and turn, is refused at every photo frame", () => {
  const missing = judgePhotoPictures(BLACK_TAIL_PHOTO_PICTURES, PHOTO_LINE);
  const still = judgePhotoPictures(STILL_PHOTO_PICTURES, PHOTO_LINE);
  assert.equal(missing.ok, false);
  assert.equal(still.ok, false);
  for (const { photo, frame } of photoSamples(PHOTO_LINE)) {
    assert.ok(photoRules(missing).includes(`${photo}/${frame}/photo-mismatch`), `black frame ${frame} was not refused`);
    assert.ok(photoRules(still).includes(`${photo}/${frame}/photo-mismatch`) && photoRules(still).includes(`${photo}/${frame}/not-moving`),
      `unmoving frame ${frame} was not refused`);
  }
  assert.match(describePhotoFailures(missing), /Photo is missing: the frame is no closer to it than a blank frame \(photo 0, frame 60\)/);
});

test("the frames read are the first, middle and last of each photo, with the zoom and turn the line's keyframes give them", () => {
  // The line: a 2 s lead at 30 fps (frames 0-59), then two photos of 30 frames each, zoom 1.5 -> 1 and turn 0 -> 20 keyed on their
  // first and last frame (scripts/qa/exporterNative.ts); the middle frame is 14 frames in.
  const samples = photoSamples(PHOTO_LINE);
  assert.deepEqual(samples.map(({ photo, frame }) => [photo, frame]), [[0, 60], [0, 74], [0, 89], [1, 90], [1, 104], [1, 119]]);
  const keyed = [[1.5, 0], [1.5 - 0.5 * 14 / 29, 20 * 14 / 29], [1, 20]];
  samples.forEach(({ zoom, turnDegrees }, index) => {
    const [wantZoom, wantTurn] = keyed[index % 3];
    assert.ok(Math.abs(zoom - wantZoom) < 1e-12 && Math.abs(turnDegrees - wantTurn) < 1e-12, `frame ${samples[index].frame}: ${zoom}, ${turnDegrees}`);
  });
  for (const broken of [undefined, null, {}, { ...PHOTO_LINE, photos: undefined }, { ...PHOTO_LINE, photos: { ...PHOTO_LINE.photos, count: 0 } },
    { ...PHOTO_LINE, photos: { ...PHOTO_LINE.photos, count: "2" } }, { ...PHOTO_LINE, photos: { ...PHOTO_LINE.photos, count: 2.5 } },
    { ...PHOTO_LINE, durationSeconds: PHOTO_LINE.photos.leadSeconds }, { ...PHOTO_LINE, durationSeconds: PHOTO_LINE.photos.leadSeconds + 2 / PHOTO_LINE.fps }]) {
    assert.deepEqual(photoSamples(broken), []);
    const verdict = judgePhotoPictures(REAL_PHOTO_PICTURES, broken);
    assert.equal(verdict.ok, false);
    assert.deepEqual(rules(verdict), ["no-line"]);
  }
});

test("property: every photo is read inside its own frames, from its first keyed value to its last", () => {
  const line = fc.record({ fps: fc.constantFrom(24, 25, 30, 60), lead: fc.integer({ min: 1, max: 4 }), count: fc.integer({ min: 1, max: 5 }),
    each: fc.integer({ min: 2, max: 90 }), zoom: fc.tuple(fc.double({ min: 0.5, max: 3, noNaN: true }), fc.double({ min: 0.5, max: 3, noNaN: true })),
    turn: fc.tuple(fc.double({ min: -90, max: 90, noNaN: true }), fc.double({ min: -90, max: 90, noNaN: true })) });
  fc.assert(fc.property(line, ({ fps, lead, count, each, zoom, turn }) => {
    const definition = { ...PHOTO_LINE, fps, durationSeconds: lead + count * each / fps,
      photos: { ...PHOTO_LINE.photos, count, leadSeconds: lead, zoom, turnDegrees: turn } };
    const samples = photoSamples(definition);
    assert.equal(samples.length, count * 3);
    for (let photo = 0; photo < count; photo++) {
      const [first, middle, last] = samples.filter((sample) => sample.photo === photo);
      const start = lead * fps + photo * each;
      assert.deepEqual([first.frame, last.frame], [start, start + each - 1]);
      assert.ok(first.frame <= middle.frame && middle.frame <= last.frame);
      assert.ok(first.zoom === zoom[0] && first.turnDegrees === turn[0] && last.zoom === zoom[1] && last.turnDegrees === turn[1]);
      for (const [key, [from, to]] of [["zoom", zoom], ["turnDegrees", turn]])
        assert.ok(middle[key] >= Math.min(from, to) - 1e-9 && middle[key] <= Math.max(from, to) + 1e-9);
    }
  }), { numRuns: 200 });
});

test("a proof that does not hold exactly the line's frames, or was measured at another zoom or turn, is refused", () => {
  const changed = (index, change) => REAL_PHOTO_PICTURES.map((sample, position) => position === index ? { ...sample, ...change } : sample);
  const cases = {
    "a frame left out": REAL_PHOTO_PICTURES.slice(1),
    "a frame read twice": [...REAL_PHOTO_PICTURES, REAL_PHOTO_PICTURES[2]],
    "a frame the line does not ask for": [...REAL_PHOTO_PICTURES, { ...REAL_PHOTO_PICTURES[1], frame: 75 }],
    "an empty entry in place of a frame": [null, ...REAL_PHOTO_PICTURES.slice(1)],
    "another frame read": changed(1, { frame: 75 }),
    "the wrong photo named": changed(4, { photo: 0 }),
    "measured without the zoom": changed(0, { zoom: 1 }),
    "measured turning the other way": changed(2, { turnDegrees: -20 }),
    "measured against an unmoving photo": REAL_PHOTO_PICTURES.map((sample) => ({ ...sample, zoom: 1, turnDegrees: 0 })),
    "the transform left out": changed(5, { zoom: undefined, turnDegrees: undefined }),
    "the transform recorded as text": changed(0, { zoom: "1.5" }),
  };
  for (const [name, samples] of Object.entries(cases)) {
    const verdict = judgePhotoPictures(samples, PHOTO_LINE);
    assert.equal(verdict.ok, false, name);
    assert.ok(rules(verdict).includes("wrong-samples"), `${name}: ${rules(verdict)}`);
  }
  // Only the frame that was not measured as asked fails.
  assert.deepEqual(photoRules(judgePhotoPictures(changed(0, { zoom: "1.5" }), PHOTO_LINE)), ["0/60/wrong-samples"]);
  assert.deepEqual(rules(judgePhotoPictures([...REAL_PHOTO_PICTURES, { ...REAL_PHOTO_PICTURES[1], frame: 75 }], PHOTO_LINE)), ["wrong-samples"]);
});

test("missing, empty and non-finite photo measurements never pass", () => {
  for (const bad of [undefined, null, [], "samples", {}]) {
    const verdict = judgePhotoPictures(bad, PHOTO_LINE);
    assert.equal(verdict.ok, false);
    assert.deepEqual(rules(verdict), ["no-samples"]);
  }
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, "0.4", null, undefined]) for (const key of PHOTO_ERRORS) {
    const verdict = judgePhotoPictures(REAL_PHOTO_PICTURES.map((sample, index) => index === 3 ? { ...sample, [key]: value } : sample), PHOTO_LINE);
    assert.deepEqual(photoRules(verdict), ["1/90/malformed-sample"], `${key}=${String(value)}`);
  }
});

test("each wrong picture is refused by its own rule, and the tolerance is the documented constant on both sides", () => {
  const one = (change) => photoRules(judgePhotoPictures(REAL_PHOTO_PICTURES.map((sample, index) => index === 1 ? { ...sample, ...change(sample) } : sample), PHOTO_LINE));
  assert.deepEqual(one(() => ({ sourceError: PHOTO_MATCH_ERROR })), []);
  assert.deepEqual(one(() => ({ sourceError: PHOTO_MATCH_ERROR + 0.001 })), ["0/74/photo-mismatch"]);
  assert.deepEqual(one((sample) => ({ otherPhotoError: sample.sourceError })), ["0/74/wrong-photo"]);
  assert.deepEqual(one((sample) => ({ otherMomentError: sample.sourceError })), ["0/74/not-moving"]);
  assert.deepEqual(one((sample) => ({ stillError: sample.sourceError })), ["0/74/not-moving"]);
  assert.deepEqual(one(() => ({ sourceError: 9, blankError: 9 })), ["0/74/photo-mismatch", "0/74/photo-missing"]);
  assert.deepEqual(one(() => ({ sourceError: 0.5, blankError: NEAR_BLANK_LEVEL - 0.001 })), ["0/74/dark-reference"]);
  assert.deepEqual(one(() => ({ sourceError: 0.5, blankError: NEAR_BLANK_LEVEL })), []);
  assert.match(describePhotoFailures(judgePhotoPictures(REAL_PHOTO_PICTURES.map((sample, index) => index === 1 ? { ...sample, stillError: 0 } : sample), PHOTO_LINE)),
    /^Photo does not zoom and turn the way the line's keyframes say \(photo 0, frame 74\)$/);
  assert.equal(describePhotoFailures({ failures: [{ rule: "no-samples" }, { photo: 1, frame: 90, rule: "wrong-photo" }] }),
    "Photo picture proof has no samples; Frame looks more like another photo (photo 1, frame 90)");
});

test("which wrong pictures a frame is measured against comes from the line, and a record cannot drop one the line needs", () => {
  const without = (keys) => REAL_PHOTO_PICTURES.map((sample) => Object.fromEntries(Object.entries(sample).filter(([key]) => !keys.includes(key))));
  for (const key of ["stillError", "otherPhotoError", "otherMomentError"]) assert.equal(judgePhotoPictures(without([key]), PHOTO_LINE).ok, false, key);
  // A single photo has no other photo to be confused with; a photo that never moves has no other moment and may sit unturned.
  const single = { ...PHOTO_LINE, durationSeconds: 3, photos: { ...PHOTO_LINE.photos, count: 1 } };
  assert.deepEqual(rules(judgePhotoPictures(without(["otherPhotoError"]).slice(0, 3), single)), []);
  const unmoving = { ...PHOTO_LINE, photos: { ...PHOTO_LINE.photos, zoom: [1, 1], turnDegrees: [0, 0] } };
  const unmovingSamples = photoSamples(unmoving).map((sample) => ({ ...sample, sourceError: 1, blankError: 100, otherPhotoError: 90 }));
  assert.deepEqual(rules(judgePhotoPictures(unmovingSamples, unmoving)), []);
  // The zoom alone, or the turn alone, still makes the frames differ, so the moments are still compared.
  for (const keys of [{ turnDegrees: [0, 0] }, { zoom: [1, 1] }]) {
    const moving = { ...PHOTO_LINE, photos: { ...PHOTO_LINE.photos, ...keys } };
    const samples = photoSamples(moving).map((sample) => ({ ...sample, sourceError: 1, blankError: 100, stillError: 50, otherPhotoError: 90 }));
    assert.deepEqual([...new Set(rules(judgePhotoPictures(samples, moving)))], ["malformed-sample"], JSON.stringify(keys));
    assert.deepEqual(rules(judgePhotoPictures(samples.map((sample) => ({ ...sample, otherMomentError: 40 })), moving)), [], JSON.stringify(keys));
  }
});

const faithfulPhoto = (sample) => fc.tuple(fc.double({ min: 0, max: PHOTO_MATCH_ERROR, noNaN: true }), fc.double({ min: NEAR_BLANK_LEVEL, max: 255, noNaN: true }),
  fc.array(fc.double({ min: 0.001, max: 255, noNaN: true }), { minLength: 3, maxLength: 3 }))
  .map(([sourceError, blank, [still, other, moment]]) => ({ ...sample, sourceError, blankError: Math.max(blank, sourceError + 0.001),
    stillError: sourceError + still, otherPhotoError: sourceError + other, otherMomentError: sourceError + moment }));
const faithfulPhotos = fc.tuple(...photoSamples(PHOTO_LINE).map(faithfulPhoto));

test("property: any faithful set of photo measurements is accepted, in any order", () => {
  fc.assert(fc.property(faithfulPhotos, (samples) => {
    assert.deepEqual(judgePhotoPictures(samples, PHOTO_LINE).failures, []);
    assert.deepEqual(judgePhotoPictures([...samples].reverse(), PHOTO_LINE).failures, []);
  }), { numRuns: 200 });
});

test("property: moving any one photo frame onto a wrong picture is refused for that frame, by the rule it breaks", () => {
  const wrongs = { "photo-mismatch": (sample) => ({ sourceError: PHOTO_MATCH_ERROR + 0.01, blankError: Math.max(sample.blankError, 255) }),
    "photo-missing": (sample) => ({ sourceError: sample.blankError }), "wrong-photo": (sample) => ({ otherPhotoError: sample.sourceError }),
    "not-moving": (sample) => (sample.zoom === 1 && sample.turnDegrees === 0 ? { otherMomentError: sample.sourceError } : { stillError: sample.sourceError / 2 }) };
  fc.assert(fc.property(faithfulPhotos, fc.nat(), fc.constantFrom(...Object.keys(wrongs)), (samples, pick, rule) => {
    const index = pick % samples.length;
    const corrupted = samples.map((sample, position) => position === index ? { ...sample, ...wrongs[rule](sample) } : sample);
    const verdict = judgePhotoPictures(corrupted, PHOTO_LINE);
    assert.equal(verdict.ok, false);
    assert.ok(photoRules(verdict).includes(`${samples[index].photo}/${samples[index].frame}/${rule}`), `${rule} missing from ${photoRules(verdict)}`);
    assert.ok(verdict.failures.every((failure) => failure.frame === samples[index].frame), "only the corrupted frame may fail");
  }), { numRuns: 300 });
});

test("property: a frame closer to its reference never adds a photo failure", () => {
  const anyPhoto = (sample) => fc.record(Object.fromEntries(PHOTO_ERRORS.map((key) => [key, fc.double({ min: 0, max: 255, noNaN: true })])))
    .map((errors) => ({ ...sample, ...errors }));
  fc.assert(fc.property(fc.tuple(...photoSamples(PHOTO_LINE).map(anyPhoto)), fc.nat(), (samples, pick) => {
    const index = pick % samples.length;
    const closer = samples.map((sample, position) => position === index ? { ...sample, sourceError: 0 } : sample);
    assert.ok(judgePhotoPictures(closer, PHOTO_LINE).failures.length <= judgePhotoPictures(samples, PHOTO_LINE).failures.length);
  }), { numRuns: 200 });
});

const passEvidence = (label, before, after = before) => ({ label, observed: structuredClone(declared), beforeBytes: before,
  samples: [{ atMs: 0, temporaryBytes: before - 5 }, { atMs: 250, temporaryBytes: after }], state: "done", error: null,
  publicationVerified: true, stagingCleaned: true, scratchCleaned: true });
// The real allowance measured before a Windows promise export on 2026-10-20 (payload minus the entries already held).
const REAL_ALLOWANCE = REAL_ALLOWANCE_BYTES;
const evidence = (before = REAL_ALLOWANCE, after = before) => ({ version: 1, passes: REQUIRED_PASSES.map((label) => passEvidence(label, before, after)) });

test("restored allowance on both passes of a real-schema record qualifies", () => {
  assert.deepEqual(temporarySpaceFailures(declared, evidence()), []);
});

test("every schema-defined contract field must match the declared contract on every pass", () => {
  for (const [key, expected] of Object.entries(declared)) {
    for (const [index] of REQUIRED_PASSES.entries()) {
      const changed = evidence();
      changed.passes[index].observed = { ...declared, [key]: typeof expected === "string" ? `${expected}-x` : expected + 1 };
      const failures = temporarySpaceFailures(declared, changed);
      assert.ok(failures.some((message) => message.startsWith(`${REQUIRED_PASSES[index]}: native contract differs`)), `${key} pass ${index}`);
      const omitted = evidence();
      const { [key]: _removed, ...rest } = declared;
      omitted.passes[index].observed = rest;
      assert.ok(temporarySpaceFailures(declared, omitted).length > 0, `${key} omitted from pass ${index}`);
    }
  }
  const extra = evidence();
  extra.passes[1].observed = { ...declared, sneaky: 1 };
  assert.ok(temporarySpaceFailures(declared, extra).length > 0);
});

test("a malformed declared contract disqualifies even when the native contract equals it", () => {
  for (const broken of [undefined, null, [], { ...declared, scope: "" }, { ...declared, totalBytes: declared.totalBytes + 1 },
    { ...declared, payloadBytes: 0, totalBytes: declared.infrastructureBytes }, { ...declared, entryLimit: 0 }, { ...declared, payloadBytes: 1.5 }]) {
    const record = evidence();
    for (const pass of record.passes) pass.observed = broken;
    assert.ok(temporarySpaceFailures(broken, record).length > 0, JSON.stringify(broken));
  }
});

test("property: any allowance shortfall after settlement is a held-bytes failure on the pass that leaked", () => {
  fc.assert(fc.property(fc.integer({ min: 2, max: declared.payloadBytes }), fc.double({ min: 0, max: 1, noNaN: true }), fc.constantFrom(0, 1),
    (before, fraction, which) => {
      const shortfall = Math.max(1, Math.floor((before - 1) * fraction) + 1);
      const record = evidence(before);
      record.passes[which] = passEvidence(REQUIRED_PASSES[which], before, before - shortfall);
      const failures = temporarySpaceFailures(declared, record);
      assert.equal(failures.length, 1);
      assert.equal(failures[0], `${REQUIRED_PASSES[which]}: allowance did not return after settlement (${shortfall} bytes held)`);
    }), { numRuns: 200 });
});

test("property: an allowance that returns or grows never fails, wherever the transient dip was", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: declared.payloadBytes }), fc.integer({ min: 0, max: 1_000_000 }), (before, growth) => {
    const after = Math.min(declared.payloadBytes, before + growth);
    assert.deepEqual(temporarySpaceFailures(declared, evidence(before, after)), []);
  }), { numRuns: 200 });
});

test("a dip that is still open at the last sample leaks, while a dip that closed does not (opposite ordering)", () => {
  const closed = evidence();
  closed.passes[0].samples = [{ atMs: 0, temporaryBytes: REAL_ALLOWANCE - 1000 }, { atMs: 250, temporaryBytes: REAL_ALLOWANCE }];
  assert.deepEqual(temporarySpaceFailures(declared, closed), []);
  const open = evidence();
  open.passes[0].samples = [{ atMs: 0, temporaryBytes: REAL_ALLOWANCE }, { atMs: 250, temporaryBytes: REAL_ALLOWANCE - 1000 }];
  assert.deepEqual(temporarySpaceFailures(declared, open), ["cold: allowance did not return after settlement (1000 bytes held)"]);
});

test("an allowance that was never measured after settlement, or is out of range, cannot qualify", () => {
  for (const samples of [undefined, null, [], [{ atMs: 0, temporaryBytes: null }], [{ atMs: 0, temporaryBytes: REAL_ALLOWANCE }, { atMs: 1, temporaryBytes: null }],
    [{ atMs: 0 }], [{ atMs: 0, temporaryBytes: Number.NaN }], [{ atMs: 0, temporaryBytes: declared.payloadBytes + 1 }], [{ atMs: 0, temporaryBytes: "1" }]]) {
    const record = evidence();
    record.passes[1].samples = samples;
    assert.ok(temporarySpaceFailures(declared, record).length > 0, JSON.stringify(samples));
  }
  for (const before of [0, -1, declared.payloadBytes + 1, 1.5, Number.NaN, null, undefined, "17"]) {
    const record = evidence();
    record.passes[0].beforeBytes = before;
    assert.ok(temporarySpaceFailures(declared, record).some((message) => message.startsWith("cold: allowance before")), String(before));
  }
});

test("only a clean, published, cleaned export on each pass qualifies", () => {
  for (const key of ["publicationVerified", "stagingCleaned", "scratchCleaned"]) {
    for (const value of [false, undefined, null, "true", 1]) {
      const record = evidence();
      record.passes[1][key] = value;
      assert.deepEqual(temporarySpaceFailures(declared, record), [`estimate: ${key} is not proven`], `${key}=${String(value)}`);
    }
  }
  for (const [state, error] of [["failed", null], ["done", "disk full"], ["cancelled", null], [undefined, null], ["done", ""]]) {
    const record = evidence();
    Object.assign(record.passes[0], { state, error });
    assert.ok(temporarySpaceFailures(declared, record).some((message) => message === "cold: export did not finish cleanly"), `${state}/${error}`);
  }
});

test("missing, reordered, duplicated or legacy evidence cannot qualify", () => {
  const good = evidence();
  for (const bad of [undefined, null, {}, { version: 2, passes: good.passes }, { version: 1, passes: [] }, { version: 1, passes: [good.passes[0]] },
    { version: 1, passes: [good.passes[1]] }, { version: 1, passes: [good.passes[1], good.passes[0]] }, { version: 1, passes: [good.passes[0], good.passes[0]] },
    { version: 1, passes: [...good.passes, good.passes[1]] }, { version: 1, passes: "none" }, { version: 1, passes: [null, null] }]) {
    assert.ok(temporarySpaceFailures(declared, bad).length > 0, JSON.stringify(bad)?.slice(0, 60));
  }
});

test("verdicts never mutate their inputs", () => {
  const deepFreeze = (value) => { if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); } return value; };
  assert.deepEqual(temporarySpaceFailures(deepFreeze(structuredClone(declared)), deepFreeze(evidence())), []);
  assert.equal(judgeSourcePictures(deepFreeze(structuredClone(REAL_PHONE))).ok, true);
  assert.equal(estimateFacts(deepFreeze([{ message: "Estimated time: unknown" }])).provided, false);
});

// The product's own words are the authority. The two recorded confirmations are pinned to what the product prints by
// src/timeline/exportQuestions.test.ts, which also walks every time it can print; the variants below are cut from them, never retyped.
const RECORDED_TIME = "about 25 min";
const timeWords = (minutes) => (minutes < 60 ? `about ${minutes} min` : `about ${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`);
const measured = (time, before = "", after = "") => `${before}${REAL_MEASURED_MESSAGE.replace(RECORDED_TIME, time)}${after}`;

test("the estimate parser follows the text the product prints", () => {
  assert.ok(REAL_MEASURED_MESSAGE.includes(`Estimated time: ${RECORDED_TIME} (from earlier exports on this PC)`), "the recorded measured confirmation no longer states its time this way");
  assert.ok(REAL_COLD_MESSAGE.includes(`Estimated time: ${RECORDED_TIME} (a rough guess from the size of the video`), "the recorded cold confirmation no longer states its time this way");
  assert.deepEqual(estimateFacts([{ message: REAL_MEASURED_MESSAGE }]), { provided: true, minutes: 25, guessStated: false });
  assert.deepEqual(estimateFacts([{ message: REAL_COLD_MESSAGE }]), { provided: false, minutes: null, guessStated: true });
  // A time from only one or two exports like it is this PC's own history said as a rough guess: stated, and not the cold guess.
  assert.ok(REAL_FEW_MESSAGE.includes(`Estimated time: ${RECORDED_TIME} (a rough guess from earlier exports on this PC:`), "the recorded few-exports confirmation no longer states its time this way");
  assert.deepEqual(estimateFacts([{ message: REAL_FEW_MESSAGE }]), { provided: true, minutes: 25, guessStated: false });
  assert.deepEqual(estimateFacts([{ message: measured("under a minute") }]), { provided: true, minutes: 0, guessStated: false });
  assert.deepEqual(estimateFacts([{ message: measured("about 1 h 20 min") }]), { provided: true, minutes: 80, guessStated: false });
  assert.deepEqual(estimateFacts([{ message: measured("about 2 h") }]), { provided: true, minutes: 120, guessStated: false });
});

test("an estimate counts only when the one confirmation the user saw states a positive time measured on this PC", () => {
  for (const preflight of [undefined, null, [], "text", [{}], [{ message: 5 }], [{ message: measured("about 0 min") }], [{ message: measured("about 0 h") }],
    [{ message: measured("about -3 min") }], [{ message: measured("about many min") }], [{ message: measured("about 7 minutes") }],
    [{ message: measured("about 7 min") }, { message: measured("about 7 min") }], [{ message: measured("about 7 min").replace("Estimated", "Estimate") }],
    [{ message: measured("about 7 min").replace("from earlier exports on this PC", "from somewhere") }], [{ message: REAL_COLD_MESSAGE }]])
    assert.equal(estimateFacts(preflight).provided, false, JSON.stringify(preflight));
  fc.assert(fc.property(fc.integer({ min: 1, max: 100_000 }), fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), (minutes, before, after) => {
    assert.deepEqual(estimateFacts([{ message: measured(timeWords(minutes), before, after) }]).minutes, minutes);
  }), { numRuns: 100 });
});

const cold = () => ({ historySamples: 0, estimateSeconds: null, preflight: [{ message: REAL_COLD_MESSAGE, warning: false }] });
const coldSilent = () => ({ ...cold(), preflight: [] });
const silent = () => ({ historySamples: 1, estimateSeconds: 9, actualSeconds: 8.1, preflight: [], readiness: "ready" });
const prompted = () => ({ historySamples: 1, estimateSeconds: 9, actualSeconds: 8.1, preflight: [{ message: REAL_MEASURED_MESSAGE, warning: false }], readiness: "ready" });
const estimates = (estimate = silent(), first = cold()) => ({ version: 1, cold: first, estimate });

test("an honest cold export followed by a repeated export with a measured estimate qualifies, silent or prompted", () => {
  for (const first of [cold(), coldSilent()])
    for (const second of [silent(), prompted()]) assert.deepEqual(estimateFailures(estimates(second, first)), []);
  // After one earlier export the product calls its time a rough guess from this PC's exports: it said the estimate it had.
  const fromOne = { ...prompted(), preflight: [{ message: REAL_FEW_MESSAGE, warning: false }] };
  assert.deepEqual(estimateFailures(estimates(fromOne)), []);
  // A cold export that claims this PC's history, even as a rough guess, still claims what it has not got.
  const claimedFew = { ...cold(), preflight: [{ message: REAL_FEW_MESSAGE, warning: false }] };
  assert.ok(estimateFailures(estimates(silent(), claimedFew)).includes("cold: a measured estimate was claimed without comparable local history"));
});

test("a repeated export that raised a confirmation must have said the estimate it had", () => {
  for (const message of [REAL_COLD_MESSAGE, "This export needs more memory than your PC can give it right now.\n\nContinue anyway?"]) {
    const hidden = prompted();
    hidden.preflight = [{ message, warning: true }];
    assert.deepEqual(estimateFailures(estimates(hidden)), ["estimate: the confirmation hid the measured estimate the product had"], message.slice(0, 40));
  }
});

test("silence is only acceptable with established readiness, and one request shows at most one confirmation", () => {
  for (const readiness of ["unknown", "not_ready", undefined, null, "READY"]) {
    assert.deepEqual(estimateFailures(estimates({ ...silent(), readiness })), ["estimate: no confirmation was shown but storage readiness was not established"], String(readiness));
  }
  const twice = { ...prompted(), preflight: [prompted().preflight[0], prompted().preflight[0]] };
  assert.deepEqual(estimateFailures(estimates(twice)), ["estimate: the user was shown more than one confirmation"]);
  assert.ok(estimateFailures(estimates({ ...silent(), preflight: undefined })).length > 0);
});

test("a cold export must really be cold; when it asks, it asks once and calls its time a rough guess", () => {
  assert.ok(estimateFailures(estimates(silent(), { ...cold(), historySamples: 1 })).some((message) => message.startsWith("cold: the export was not cold")));
  assert.ok(estimateFailures(estimates(silent(), { ...cold(), estimateSeconds: 5 })).some((message) => message.startsWith("cold: the export was not cold")));
  // The product does not ask about a missing measurement, so a cold export that stayed silent is as honest as one that asked.
  assert.deepEqual(estimateFailures(estimates(silent(), coldSilent())), []);
  const twice = { ...cold(), preflight: [cold().preflight[0], cold().preflight[0]] };
  assert.deepEqual(estimateFailures(estimates(silent(), twice)), ["cold: the user was shown more than one confirmation"]);
  assert.deepEqual(estimateFailures(estimates(silent(), { ...cold(), preflight: undefined })), ["cold: there is no record of the confirmations the user was shown"]);
  const claimed = { ...cold(), preflight: [{ message: REAL_MEASURED_MESSAGE, warning: false }] };
  const failures = estimateFailures(estimates(silent(), claimed));
  assert.ok(failures.includes("cold: a measured estimate was claimed without comparable local history"));
  assert.ok(failures.includes("cold: the confirmation did not say its time is a rough guess"));
  const mute = { ...cold(), preflight: [{ message: "Check this export before starting.", warning: true }] };
  assert.deepEqual(estimateFailures(estimates(silent(), mute)), ["cold: the confirmation did not say its time is a rough guess"]);
});

test("a repeated export with no history, no produced estimate or no measured time cannot qualify", () => {
  for (const historySamples of [0, -1, 1.5, "1", null, undefined]) assert.ok(estimateFailures(estimates({ ...silent(), historySamples })).length > 0, String(historySamples));
  for (const estimateSeconds of [null, undefined, 0, -2, Number.NaN, Number.POSITIVE_INFINITY, "9"])
    assert.ok(estimateFailures(estimates({ ...silent(), estimateSeconds })).includes("estimate: the product produced no measured estimate from its history"), String(estimateSeconds));
  for (const actualSeconds of [null, undefined, 0, -1, Number.NaN, "8"])
    assert.ok(estimateFailures(estimates({ ...silent(), actualSeconds })).includes("estimate: the actual export time was not measured"), String(actualSeconds));
});

test("missing or legacy estimate evidence cannot qualify", () => {
  for (const bad of [undefined, null, {}, { version: 2, cold: cold(), estimate: silent() }, { version: 1, estimate: silent() }, { version: 1, cold: cold() }, "estimated"])
    assert.deepEqual(estimateFailures(bad), ["no recorded estimate evidence"], JSON.stringify(bad));
  // A boolean written by the harness is not evidence.
  assert.deepEqual(estimateFailures({ estimateProvided: true }), ["no recorded estimate evidence"]);
});

test("property: valid evidence qualifies for any measured numbers, and each single corruption disqualifies it", () => {
  const corruptions = [
    (evidence) => { evidence.cold.historySamples = 1; },
    (evidence) => { evidence.cold.estimateSeconds = 4; },
    (evidence) => { evidence.cold.preflight = [{ message: REAL_MEASURED_MESSAGE, warning: false }]; },
    (evidence) => { evidence.estimate.historySamples = 0; },
    (evidence) => { evidence.estimate.estimateSeconds = null; },
    (evidence) => { evidence.estimate.actualSeconds = 0; },
    (evidence) => { evidence.estimate.readiness = "unknown"; },
    (evidence) => { evidence.estimate.preflight = [{ message: REAL_COLD_MESSAGE, warning: true }]; },
    (evidence) => { evidence.estimate.preflight = [prompted().preflight[0], prompted().preflight[0]]; },
  ];
  fc.assert(fc.property(fc.integer({ min: 1, max: 50 }), fc.double({ min: 0.001, max: 1e6, noNaN: true }), fc.double({ min: 0.001, max: 1e6, noNaN: true }),
    fc.boolean(), fc.integer({ min: 1, max: 100_000 }), (samples, estimateSeconds, actualSeconds, silentRun, minutes) => {
      const estimate = { historySamples: samples, estimateSeconds, actualSeconds,
        preflight: silentRun ? [] : [{ message: measured(timeWords(minutes)), warning: false }], readiness: "ready" };
      assert.deepEqual(estimateFailures(estimates(estimate)), []);
      for (const [index, corrupt] of corruptions.entries()) {
        const copy = structuredClone(estimates(estimate));
        corrupt(copy);
        if (index === 6 && !silentRun) continue; // readiness is only consulted when the product stayed silent
        assert.ok(estimateFailures(copy).length > 0, `corruption ${index}`);
      }
    }), { numRuns: 100 });
});

test("captions count as painted only when nothing shows early and something shows after the fade", () => {
  assert.equal(captionsFadedIn(REAL_CAPTION_SAMPLES), true);
  for (const bad of [[0, 0], [270, 270], [270, 0], [5, 3], [0, -1], [0, 1.5], [0, Number.NaN], [0, "270"], [0], [0, 270, 270], [], null, undefined, "0,270", { 0: 0, 1: 270, length: 2 }])
    assert.equal(captionsFadedIn(bad), false, JSON.stringify(bad));
  fc.assert(fc.property(fc.nat(10_000), fc.integer({ min: 1, max: 10_000 }), (early, extra) => {
    assert.equal(captionsFadedIn([early, early + extra]), true);
    assert.equal(captionsFadedIn([early + extra, early]), false);
    assert.equal(captionsFadedIn([early, early]), false);
  }), { numRuns: 100 });
});

test("the outcome wait outlasts every library line running exactly at its speed line, and runs without a line keep the old wait", () => {
  // Every previously green CI and local run waited 12 minutes for launch, crash recovery and the compiled-engine regression.
  assert.ok(BASE_OUTCOME_BUDGET_MS >= 12 * 60_000, "the fixed allowance must never shrink below what green runs already needed");
  assert.equal(outcomeBudgetMs(null), 12 * 60_000, "a run without a promise line must keep exactly the old wait");
  for (const none of [null, undefined, {}, "youtube-hd", 7, { durationSeconds: 0 }, { durationSeconds: -5 }, { durationSeconds: Number.NaN },
    { durationSeconds: "600" }, { durationSeconds: Number.POSITIVE_INFINITY }]) assert.equal(outcomeBudgetMs(none), BASE_OUTCOME_BUDGET_MS, JSON.stringify(none));
  for (const definition of library.cases) {
    const budget = outcomeBudgetMs(definition);
    const exportsNeeded = definition.kind === "promise" ? 2 : 1;
    assert.ok(Number.isSafeInteger(budget) && budget <= 2 ** 31 - 1, `${definition.id}: not a usable timer delay`);
    // Base allowance plus each export running exactly at the accepted speed (4x when the line has no speed requirement).
    assert.ok(budget >= BASE_OUTCOME_BUDGET_MS + exportsNeeded * definition.durationSeconds * (definition.speedFactor16gb ?? 4) * 1000, definition.id);
  }
  const youtube = library.cases.find((entry) => entry.id === "youtube-hd");
  assert.ok(outcomeBudgetMs(youtube) >= (12 + 2 * 600 * 2 / 60) * 60_000, "two 10-minute exports at the 2x speed line must fit");
  // The old fixed 12 minutes could not even hold one such export, which is why a long line looked like a hang.
  assert.ok(outcomeBudgetMs(youtube) > 4 * BASE_OUTCOME_BUDGET_MS);
});

test("property: the outcome wait never shrinks as a line gets longer or slower, and a promise line waits for two exports", () => {
  const speed = fc.double({ min: 0.5, max: 8, noNaN: true });
  fc.assert(fc.property(fc.integer({ min: 1, max: 20_000 }), fc.integer({ min: 0, max: 20_000 }), speed, speed, (seconds, more, slow, extra) => {
    const at = (durationSeconds, speedFactor16gb, kind = "promise") => outcomeBudgetMs({ durationSeconds, speedFactor16gb, kind });
    assert.ok(at(seconds + more, slow) >= at(seconds, slow));
    assert.ok(at(seconds, slow + extra) >= at(seconds, slow));
    assert.ok(at(seconds, slow) > at(seconds, slow, "measurement"), "a promise line exports twice");
    assert.ok(at(seconds, slow, "measurement") >= BASE_OUTCOME_BUDGET_MS);
  }), { numRuns: 200 });
});

// Vite's client reloads its page when the hot-module socket drops, which restarts the harness page while the app keeps exporting.
// The page is only safe when no such socket can be opened at all.
async function hotSocketAccepted(options) {
  const root = await mkdtemp(path.join(os.tmpdir(), "exporter-vite-"));
  await writeFile(path.join(root, "index.html"), "<!doctype html><title>qa</title>");
  const server = await createServer({ root, configFile: false, logLevel: "silent", server: options });
  try {
    await server.listen();
    const { port } = server.httpServer.address();
    return await new Promise((resolve, reject) => {
      const request = http.request({ host: "127.0.0.1", port, path: "/", headers: { Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Version": "13", "Sec-WebSocket-Protocol": "vite-hmr", "Sec-WebSocket-Key": randomBytes(16).toString("base64") } });
      request.on("upgrade", (response, socket) => { socket.destroy(); resolve(response.statusCode === 101); });
      request.on("response", (response) => { response.resume(); resolve(false); });
      request.on("error", () => resolve(false));
      request.setTimeout(5000, () => { request.destroy(); reject(new Error("the hot-socket probe timed out")); });
      request.end();
    });
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("the harness's dev server offers no hot-module socket, so Vite's reload-on-disconnect cannot fire", async () => {
  // The control proves the probe can tell the difference: a stock dev server does accept the socket.
  assert.equal(await hotSocketAccepted({ host: "127.0.0.1", port: await freeLoopbackPort(), strictPort: true }), true, "the probe must see a stock dev server's hot socket");
  assert.equal(await hotSocketAccepted(await qaServerOptionsForRun()), false, "the harness's dev server must not accept a hot-module socket");
});

test("the native harness serves its page with those options and carries no private copy of them", async () => {
  const source = await readFile(new URL("./exporterNative.mjs", import.meta.url), "utf8");
  assert.match(source, /server: await qaServerOptionsForRun\(\),/);
  assert.doesNotMatch(source, /server: \{ host: "127\.0\.0\.1"/);
  assert.doesNotMatch(source, /vite\.listen\(/, "the harness must listen through listenOnFreePort");
});

// Vite 5.4 reads a configured port of 0 as "not set" and serves on 5173, so every run once shared one page origin, and with it any
// export history a web view kept between runs (macOS shares one WebKit store between unbundled debug builds). The options must name
// a port, and the server must really listen on it.
test("each run's dev server listens on the port it was given, so no two runs share a page origin", async () => {
  const options = await qaServerOptionsForRun();
  assert.ok(Number.isInteger(options.port) && options.port > 0 && options.port < 65536, `the options must name a real port, got ${options.port}`);
  assert.equal(options.strictPort, true);
  const root = await mkdtemp(path.join(os.tmpdir(), "exporter-vite-"));
  await writeFile(path.join(root, "index.html"), "<!doctype html><title>qa</title>");
  const servers = [];
  try {
    // Two runs at once: the second must not collide with the first, which a free-port pick allows and Vite's default does not.
    for (const next of [options, await qaServerOptionsForRun()]) {
      const server = await createServer({ root, configFile: false, logLevel: "silent", server: next });
      servers.push(server);
      await server.listen();
      assert.equal(server.httpServer.address().port, next.port, "the server must listen on the port the options name, not on Vite's default");
    }
    assert.notEqual(servers[0].httpServer.address().port, servers[1].httpServer.address().port, "two runs must not share an origin");
  } finally {
    for (const server of servers) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the free-port pick never returns a port that is already held", async () => {
  const held = [];
  try {
    for (let index = 0; index < 6; index++) {
      const port = await freeLoopbackPort();
      assert.ok(!held.some((server) => server.address().port === port), `port ${port} was already held`);
      const server = net.createServer();
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
      held.push(server);
    }
  } finally {
    for (const server of held) await new Promise((resolve) => server.close(resolve));
  }
});

// Windows keeps port ranges for itself, so a port that was free when it was picked can be refused when the server listens.
test("a page server that is refused a port starts again on another one, and names the ports when none will do", async () => {
  const refusing = (refusal) => {
    const asked = [];
    return { asked, listen: async (port) => { asked.push(port); const error = refusal(port, asked.length); if (error) throw error; } };
  };
  const denied = (port) => Object.assign(new Error(`listen EACCES: permission denied 127.0.0.1:${port}`), { code: "EACCES" });
  // What Vite 5.4 throws for a taken port when strictPort is on: no code.
  const taken = (port) => new Error(`Port ${port} is already in use`);

  // A port already refused is not tried again, even when the pick returns it.
  const picks = [40_000, 40_001, 40_001, 40_002];
  const twice = refusing((port, attempt) => attempt === 1 ? denied(port) : attempt === 2 ? taken(port) : null);
  assert.equal(await listenOnFreePort(twice, 40_000, async () => picks.shift()), 40_002);
  assert.deepEqual(twice.asked, [40_000, 40_001, 40_002]);

  let next = 50_000;
  const always = refusing(denied);
  await assert.rejects(listenOnFreePort(always, 50_000, async () => ++next), /refused: 50000, 50001, 50002, 50003, 50004, 50005 \(listen EACCES/);
  assert.equal(always.asked.length, 6);

  // A pick that only ever returns the refused port ends as well.
  let same = 0;
  const once = refusing(denied);
  await assert.rejects(listenOnFreePort(once, 40_000, async () => { assert.ok(++same < 50, "it went on picking"); return 40_000; }), /refused: 40000 \(listen EACCES/);
  assert.deepEqual(once.asked, [40_000]);

  const broken = refusing(() => Object.assign(new Error("listen EINVAL"), { code: "EINVAL" }));
  await assert.rejects(listenOnFreePort(broken, 40_000), /listen EINVAL/);
  assert.deepEqual(broken.asked, [40_000]);
});

test("a real Vite server whose port is taken serves on another one", async () => {
  // How to end each thing, noted as soon as it exists.
  const ends = [];
  try {
    const holder = net.createServer();
    await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
    ends.push(() => new Promise((resolve) => holder.close(resolve)));
    const held = holder.address().port;
    const root = await mkdtemp(path.join(os.tmpdir(), "exporter-vite-"));
    ends.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(path.join(root, "index.html"), "<!doctype html><title>qa</title>");
    const server = await createServer({ root, configFile: false, logLevel: "silent", server: { ...(await qaServerOptionsForRun()), port: held } });
    ends.push(() => server.close());
    const port = await listenOnFreePort(server, held);
    assert.notEqual(port, held);
    assert.equal(server.httpServer.address().port, port);
  } finally {
    for (const end of ends.reverse()) await end();
  }
});

// A cold export is one the product has nothing to estimate from. Two consumers judge it (the page, before it spends minutes encoding, and the
// report consumer afterwards); they must never disagree, so both take the rule from one module.
test("the page's cold-start rule and the report consumer's agree on every history the product could have had", () => {
  // What the rule means, stated without reference to its implementation: a leftover sample from an earlier run (a pilot of the same
  // shape, say) means the product can estimate, so it will not ask, and the export is not cold.
  assert.equal(coldStartFailure({ historySamples: 0, estimateSeconds: null }), null);
  for (const [historySamples, estimateSeconds] of [[1, 360], [3, 11], [0, 5], [1, null], [24, 0]])
    assert.notEqual(coldStartFailure({ historySamples, estimateSeconds }), null, `${historySamples} samples, estimate ${estimateSeconds}`);
  for (const missing of [undefined, null, "cold", 0]) assert.notEqual(coldStartFailure(missing), null, String(missing));
  // And the two consumers must never disagree, whichever history the product could have had.
  const history = fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 24 }), fc.constant(-1), fc.constant(null), fc.constant(undefined), fc.constant("0"));
  const estimate = fc.oneof(fc.constant(null), fc.double({ min: 0, max: 10_000, noNaN: true }), fc.constant(undefined), fc.constant("5"));
  fc.assert(fc.property(history, estimate, (historySamples, estimateSeconds) => {
    const start = { ...cold(), historySamples, estimateSeconds };
    const consumerSaysNotCold = estimateFailures(estimates(silent(), start)).some((message) => message.startsWith("cold: the export was not cold"));
    assert.equal(coldStartFailure(start) !== null, consumerSaysNotCold);
  }), { numRuns: 300 });
});

test("the harness page refuses a cold pass that is not cold before it queues the export, by the shared rule", async () => {
  const page = await readFile(new URL("./exporterNative.ts", import.meta.url), "utf8");
  const rule = page.indexOf("coldStartFailure({");
  const refusal = page.indexOf("check(!notCold");
  const queued = page.indexOf("const queued = await queueRenderJob(context, { plan, admission: captured");
  assert.ok(rule > 0 && rule < refusal && refusal < queued, "the cold-start rule must be applied, and the run stopped, before the cold export is queued");
  assert.doesNotMatch(page, /historySamples\s*!==?\s*0/, "the page must use the shared rule, not its own copy of it");
  assert.match(page, /pageOrigin: location\.origin/, "a result must say which origin its page was served from");
  // Cold under every identity the queue's door could file the run under (exporterHistory.ts), not only the compiled plan's.
  const everyIdentity = page.indexOf("startsUnderEveryIdentity(historyBefore");
  assert.ok(everyIdentity > 0 && everyIdentity < rule, "a cold pass must be cold under every identity the door could admit");
});

// The queue's door can build the export again before it runs it (render.ts `planned`: as the switches off build it where the four threads are
// not kept, the frugal build, a gentler rung), and the run is filed under the identity of the build that ran. A pass that read its encoder,
// threads, history and records from the plan it compiled looked for its repeat's history under the wrong identity (review of
// art-daddy/artdaddy#190, round 6), so it reads them from the job the app process was handed (exporterHistory.ts `admittedRun`).
test("the harness page reads what ran, and its history, from the job the app process was handed, not from the plan it compiled", async () => {
  const page = await readFile(new URL("./exporterNative.ts", import.meta.url), "utf8");
  assert.match(page, /from "\.\/exporterHistory"/, "the page reads what ran through the shared module");
  const queued = page.indexOf("const queued = await queueRenderJob(context, { plan, admission: captured, destPath: destination");
  const read = page.indexOf("render_job");
  const admitted = page.indexOf("admittedRun(handed)");
  const result = page.indexOf("const result: Record<string, unknown> = { caseId: definition.id");
  assert.ok(read > 0 && read < queued, "the job the app process was handed is read while it runs");
  assert.ok(queued < admitted && admitted < result, "what ran is read after the run and before its result is written");
  const fields = page.slice(result, page.indexOf("};", result));
  for (const field of ["encoder: admitted", "encoderThreads: admitted", "calibrationEncoder: admitted", "historySamples: start.", "estimateSeconds: start.",
    "localCalibration: filed", "calibrationRecords: filed"])
    assert.ok(fields.includes(field), `the result's ${field.split(":")[0]} is read from what ran`);
  assert.doesNotMatch(page, /calibrationEncoder = plan\.encoder/, "the compiled plan's encoder is not what the run is filed under");
  assert.doesNotMatch(page, /estimateExportFromHistory\(/, "the page asks the estimator only through the shared module, under the identity that ran");
  assert.ok(page.indexOf("check(admitted", admitted) > 0, "a pass whose job could not be read fails, never reports the compiled plan in its place");
});

// The queue's door plans an export by what its producer can do (render.ts `planned`): only one the app can start again by itself keeps the
// streamed final's four x264 threads (art-daddy/backlog#596); any other is built as the switches off build it, and its run is filed under that
// build's history identity. A promise pass measures the Export dialog's export, which can, so it is queued as that one is. Queued without saying
// so, it measured an export the dialog does not run, and its repeat found no history of its own (P6 on 889a90f6). Which identity the run is
// filed under is read from the job the app process was handed (the test above).
test("the harness page queues a promise pass as the Export dialog queues its export, so it measures the export the dialog runs", async () => {
  const page = await readFile(new URL("./exporterNative.ts", import.meta.url), "utf8");
  const queued = page.indexOf("const queued = await queueRenderJob(context, { plan, admission: captured, destPath: destination");
  assert.ok(queued > 0, "the promise pass's queue call was not found");
  const call = page.slice(queued, page.indexOf(";", queued));
  assert.match(call, /,\s*\{\s*restartable:\s*true\s*\}\s*\)$/, "a promise pass must be queued restartable, as the Export dialog queues its export");
});

test("the native proof's source set names every harness module a run depends on", async () => {
  const source = await readFile(new URL("./exporterNative.mjs", import.meta.url), "utf8");
  for (const name of ["exporterVite.mjs", "exporterRecovery.mjs", "exporterColdStart.mjs", "exporterQualification.mjs", "exporterConformance.ts", "exporterHistory.ts"])
    assert.ok(source.includes(`"scripts/qa/${name}"`), `${name} is missing from the proof's source set`);
});

test("a crash is over only when the instance and every process it is about have ended, and a kill that leaves one is no crash", async () => {
  const [child, app] = [0, 1].map(() => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }));
  const bounds = { endMs: 300, pollMs: 10 };
  try {
    await assert.rejects(crashOwned(child, [app.pid], () => {}, bounds), new RegExp(`No crash: the instance and process ${app.pid} still ran`));
    const late = await crashOwned(child, [app.pid], () => { child.kill("SIGKILL"); setTimeout(() => app.kill("SIGKILL"), 400); }, { endMs: 10_000, pollMs: 10 });
    assert.ok(late.endedAfterMs >= 390, `the crash was over ${late.endedAfterMs} ms after the kill, before its app had ended`);
    assert.throws(() => process.kill(app.pid, 0), { code: "ESRCH" });
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try { await assert.rejects(crashOwned(other, [process.pid], () => other.kill("SIGKILL"), bounds), new RegExp(`No crash: process ${process.pid} still ran`)); }
    finally { other.kill("SIGKILL"); }
  } finally { for (const process of [child, app]) process.kill("SIGKILL"); }
});

// The recovery instance that exited 0 a moment after starting, in two of sixteen back-to-back pilots on 2026-10-23, was the single-instance
// guard handing over to a killed instance that was still being torn down. These fakes exit (or not) the way the real child did.
const recoveryDelays = { windowMs: 60, delayMs: 1 };
function fakeApp(exitsAfterMs, code = 0) {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  if (exitsAfterMs !== null) setTimeout(() => { child.exitCode = code; child.emit("exit", code, null); }, exitsAfterMs);
  return child;
}
const handover = (attempt) => ["recovery-instance-handed-over-to-the-dying-one", attempt, 0];

test("a recovery instance that hands over to the dying one is started again, and each handover is recorded", async () => {
  const plan = [fakeApp(2), fakeApp(2), fakeApp(null)];
  const labels = [], steps = [];
  const child = await startRecovery((label) => { labels.push(label); return plan[labels.length - 1]; }, steps, recoveryDelays);
  assert.equal(child, plan[2]);
  assert.deepEqual(labels, ["2", "2-retry1", "2-retry2"]);
  assert.deepEqual(steps.map((step) => [step.phase, step.attempt, step.exitCode]), [handover(1), handover(2)]);
});

test("only a quick exit 0 is retried: another exit code, or an instance that stays up, is returned at once", async () => {
  for (const [instance, what] of [[fakeApp(2, 1), "exit 1"], [fakeApp(2, 101), "exit 101"], [fakeApp(null), "still running"]]) {
    const labels = [], steps = [];
    const child = await startRecovery((label) => { labels.push(label); return instance; }, steps, recoveryDelays);
    assert.equal(child, instance, what);
    assert.deepEqual(labels, ["2"], what);
    assert.deepEqual(steps, [], what);
  }
});

test("a recovery instance that really exits 0 cannot pass: the last quick exit 0 is returned as it is", async () => {
  const plan = [fakeApp(2), fakeApp(2), fakeApp(2)];
  const labels = [], steps = [];
  const child = await startRecovery((label) => { labels.push(label); return plan[labels.length - 1]; }, steps, recoveryDelays);
  assert.equal(child, plan[2]);
  assert.equal(child.exitCode, 0);
  assert.equal(labels.length, 3);
  assert.equal(steps.length, 2);
});

test("an instance that is already gone when it is checked counts as a quick exit", async () => {
  const gone = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null });
  const plan = [gone, fakeApp(null)];
  const labels = [], steps = [];
  const child = await startRecovery((label) => { labels.push(label); return plan[labels.length - 1]; }, steps, recoveryDelays);
  assert.equal(child, plan[1]);
  assert.deepEqual(steps.map((step) => [step.phase, step.attempt, step.exitCode]), [handover(1)]);
});

test("however many instances hand over, no more than three are started and each handover is recorded", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 6 }), async (handovers) => {
    const labels = [], steps = [];
    await startRecovery((label) => { labels.push(label); return fakeApp(labels.length <= handovers ? 1 : null); }, steps, { windowMs: 40, delayMs: 0 });
    const started = Math.min(handovers, 2) + 1;
    assert.equal(labels.length, started);
    assert.equal(steps.length, started - 1);
  }), { numRuns: 14 });
});

test("the native harness starts its recovery instance through that retry, never directly", async () => {
  const source = await readFile(new URL("./exporterNative.mjs", import.meta.url), "utf8");
  assert.match(source, /const second = await startRecovery\(\(label\) => start\(config, label\), proof\.steps\);/);
  assert.doesNotMatch(source, /const second = start\(config/);
});

// A two-hour export is 3.6 GB. The first two-hour promise runs (2026-10-23) finished both exports and then died in the harness: it read the
// delivered file whole to hash it, and Node refuses a read of 2 GiB or more (ERR_FS_FILE_TOO_LARGE). The four 4K lines had passed first
// because their files are under 2 GiB, so no earlier control could have seen it. These controls use a real file past that limit.
const NODE_READ_LIMIT = 2 ** 31;
async function withTemporaryFile(action) {
  const root = await mkdtemp(path.join(os.tmpdir(), "artdaddy-hash-"));
  try { return await action(path.join(root, "delivered.mp4")); } finally { await rm(root, { recursive: true, force: true }); }
}

test("a delivered file is hashed to the digest of its bytes, whatever its length against the read chunk", async () => {
  const chunk = 4 * 1024 * 1024;
  await withTemporaryFile(async (file) => {
    for (const length of [0, 1, chunk - 1, chunk, chunk + 1, 2 * chunk + 12345]) {
      const bytes = randomBytes(length);
      await writeFile(file, bytes);
      assert.equal(await sha256OfFile(file), createHash("sha256").update(bytes).digest("hex"), `${length} bytes`);
    }
  });
});

test("a file past Node's 2 GiB read limit is still hashed, and a plain read of that very file fails", async () => {
  await withTemporaryFile(async (file) => {
    const size = NODE_READ_LIMIT + 1024 * 1024 + 3;
    const handle = await open(file, "w");
    try { await handle.truncate(size); } finally { await handle.close(); }
    await assert.rejects(readFile(file), { code: "ERR_FS_FILE_TOO_LARGE" }, "the control must reach the failure it guards against");
    // The file is all zero bytes, so its digest is known without reading it back: the oracle never touches the file.
    const zeros = Buffer.alloc(1024 * 1024);
    const oracle = createHash("sha256");
    for (let written = 0; written < size - 3; written += zeros.length) oracle.update(zeros);
    oracle.update(Buffer.alloc(3));
    assert.equal(await sha256OfFile(file), oracle.digest("hex"));
  });
});

// The timeout fails a limit that never gives a place back, which would otherwise wait for ever.
test("however many files are asked for at once, only a few are open and held in memory at a time", { timeout: 20_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "artdaddy-hash-many-"));
  const createReadStream = fs.createReadStream;
  let open = 0, peak = 0;
  try {
    const files = await Promise.all(Array.from({ length: 40 }, async (_, index) => {
      const file = path.join(root, `${index}.rs`);
      const bytes = randomBytes(100 + index);
      await writeFile(file, bytes);
      return { file, sha256: createHash("sha256").update(bytes).digest("hex") };
    }));
    fs.createReadStream = (...args) => {
      const stream = createReadStream(...args);
      peak = Math.max(peak, ++open);
      let done = false;
      const close = () => { if (!done) { done = true; open--; } };
      return stream.once("end", close).once("error", close);
    };
    syncBuiltinESMExports();
    assert.deepEqual(await Promise.all(files.map(({ file }) => sha256OfFile(file))), files.map(({ sha256 }) => sha256));
    assert.ok(peak <= 4, `${peak} files open at once, 4 MiB of buffer each`);
    // A file that cannot be read gives its place back, or a few of them would leave every later one waiting for ever.
    const missing = Array.from({ length: 9 }, (_, index) => path.join(root, `missing-${index}`));
    const outcomes = await Promise.allSettled([...missing, files[0].file].map((file) => sha256OfFile(file)));
    assert.deepEqual(outcomes.map((outcome) => outcome.status), [...missing.map(() => "rejected"), "fulfilled"]);
    assert.equal(outcomes.at(-1).value, files[0].sha256);
  } finally {
    fs.createReadStream = createReadStream;
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

// Every `name(` call in a source text with its top-level arguments as written, so a conformance check reads the real call sites
// instead of a hand-kept list. Quotes are skipped, so a comma inside a string or a template never splits an argument.
function callsOf(source, name) {
  const calls = [];
  for (let at = source.indexOf(`${name}(`); at >= 0; at = source.indexOf(`${name}(`, at + 1)) {
    const paren = at + name.length;
    const args = [];
    let depth = 0, quote = null, from = paren + 1;
    for (let index = paren; index < source.length; index++) {
      const char = source[index];
      if (quote) { if (char === "\\") index++; else if (char === quote) quote = null; continue; }
      if (char === '"' || char === "'" || char === "`") quote = char;
      else if (char === "(" || char === "[" || char === "{") depth++;
      else if (char === ")" || char === "]" || char === "}") { if (--depth === 0) { args.push(source.slice(from, index).trim()); break; } }
      else if (char === "," && depth === 1) { args.push(source.slice(from, index).trim()); from = index + 1; }
    }
    calls.push(args);
  }
  return calls;
}

test("the native harness reads no media file whole: binary reads are only the small recovery fixtures", async () => {
  const source = await readFile(new URL("./exporterNative.mjs", import.meta.url), "utf8");
  // The recovery run's own files (a generated source.nut and its copies and deliveries) are small by construction. Everything else that
  // can be large - a delivered promise output, a fixture source, an operator-supplied clip, the app - is hashed as a stream.
  const smallFixtures = new Set(["report.delivered", "source", "copy.delivered"]);
  const reads = callsOf(source, "readFile").concat(callsOf(source, "readFileSync"));
  assert.ok(reads.length >= 8, "the walk must find the harness's real readFile call sites");
  for (const args of reads) {
    const text = args.length >= 2 && /^["']utf8["']$/.test(args[1]);
    assert.ok(text || smallFixtures.has(args[0]), `readFile(${args.join(", ")}) reads a binary file whole; hash it with sha256OfFile or stream it`);
  }
  assert.match(source, /await sha256OfFile\(native\.destination\)/);
  assert.doesNotMatch(source, /readFile\(native\.destination/);
});
