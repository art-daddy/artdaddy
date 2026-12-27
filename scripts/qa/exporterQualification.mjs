import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { coldStartFailure } from "./exporterColdStart.mjs";

// Pure verdicts shared by the native harness (which records raw measurements) and the report consumer (which
// re-derives every verdict from those measurements instead of trusting a recorded boolean).

// The SHA-256 of a file of any size, read as a stream. Node refuses to read a file of 2 GiB or more into one Buffer
// (ERR_FS_FILE_TOO_LARGE), and a two-hour export is 3.6 GB: a verification that holds the delivered file in memory
// cannot judge the longest promise line at all, whatever the product did.
// The harness asks for every source file at once and each read holds 4 MiB: 2,023 of them held about 8 GB, which the
// 8 GB computer case counts as the app's memory. So only this many are read at a time.
const HASHES_AT_ONCE = 4;
let hashing = 0;
const waitingToHash = [];

export async function sha256OfFile(filename) {
  if (hashing < HASHES_AT_ONCE) hashing++;
  else await new Promise((resolve) => waitingToHash.push(resolve));
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(filename, { highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    const next = waitingToHash.shift();
    if (next) next();
    else hashing--;
  }
}

// Both picture discriminators ("closer than a blank frame", "closer than the wrong-orientation control") collapse
// on a near-black reference: its blank error is about zero and a flipped black frame is still black. Such a sample
// can only show that the output is also near-black, so it is judged by closeness alone.
export const NEAR_BLANK_LEVEL = 8;
// Faithful 1080p phone and web renders measured 0.44-2.58 mean absolute level error against their reference frame;
// the wrong-orientation controls measured 16-61.
export const NEAR_EXACT_ERROR = 4;
export const MIN_INFORMATIVE_SAMPLES = 2;

export const PICTURE_MESSAGES = {
  "no-samples": "Real-source picture proof has no samples",
  "malformed-sample": "Real-source picture sample is not a finite measurement",
  "blank-frame": "Real-source picture is missing or no closer than a blank frame",
  "wrong-control": "Real-source output does not follow the mapped source picture",
  "dark-reference-mismatch": "Real-source output differs from a near-black reference frame",
  "too-few-informative-frames": "Real-source clip shows too few informative frames at the sampled times to prove the mapped picture",
};

export function judgeSourcePictures(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return { ok: false, informativeSamples: 0, failures: [{ rule: "no-samples" }] };
  const failures = [];
  let informativeSamples = 0;
  for (const sample of samples) {
    const { at, sourceError, blankError, controlError } = sample ?? {};
    if (![sourceError, blankError, controlError].every((value) => Number.isFinite(value) && value >= 0)) {
      failures.push({ at, rule: "malformed-sample" });
      continue;
    }
    if (blankError >= NEAR_BLANK_LEVEL) {
      informativeSamples++;
      if (!(sourceError < blankError)) failures.push({ at, rule: "blank-frame" });
      if (!(sourceError < controlError)) failures.push({ at, rule: "wrong-control" });
    } else if (sourceError > NEAR_EXACT_ERROR) failures.push({ at, rule: "dark-reference-mismatch" });
  }
  if (informativeSamples < MIN_INFORMATIVE_SAMPLES) failures.push({ rule: "too-few-informative-frames" });
  return { ok: failures.length === 0, informativeSamples, failures };
}

export function describePictureFailures(verdict) {
  return verdict.failures.map(({ at, rule }) => `${PICTURE_MESSAGES[rule]}${at === undefined ? "" : ` (at ${at}s)`}`).join("; ");
}

// The frames a photo line's picture check reads (art-daddy/backlog#439): the first, middle and last frame of every photo, with the zoom
// and turn the line's own keyframes give that frame. The page (exporterNative.ts) lays the line out this way: the lead video, then each
// photo for an equal share of the rest, zoom and turn keyed at the photo's first and last frame with the timeline's default (linear) ease.
export function photoSamples(definition) {
  const photos = definition?.photos;
  if (!photos || !Number.isSafeInteger(photos.count)) return [];
  const frames = Math.round(definition.durationSeconds * definition.fps);
  const leadFrames = Math.round(photos.leadSeconds * definition.fps);
  // Every photo needs at least two frames of its own (the page refuses a line that does not tile that way); no photos, none.
  const each = Math.floor((frames - leadFrames) / photos.count);
  if (!(each > 1)) return [];
  const last = each - 1;
  // A keyed value at the photo's local frame: exactly the first key at the first frame and the last key at the last frame, linear between.
  const value = ([from, to], local) => local === last ? to : from + (to - from) * (local / last);
  return Array.from({ length: photos.count }, (_, photo) => [0, Math.floor(last / 2), last].map((local) =>
    ({ photo, frame: leadFrames + photo * each + local, zoom: value(photos.zoom, local), turnDegrees: value(photos.turnDegrees, local) }))).flat();
}

// Mean absolute RGB level difference (0-255) between a decoded frame and a reference drawn from the source photo, at 240 pixels on the
// long side. The real 0.30.0 export of the photo line measured 0.70-1.70 against its references at all six frames, and the same frames drawn
// by ffmpeg's own scale and rotate filters 0.70-1.69; against the wrong pictures the real export measured 30.3 at the nearest (the photo as
// it should look at another of its sampled frames), 34.5 against the photo without zoom or turn and 107 against a blank frame.
// 7 is four times the real export's worst frame and under a quarter of its nearest wrong picture.
export const PHOTO_MATCH_ERROR = 7;

export const PHOTO_MESSAGES = {
  "no-line": "The line has no photos to prove",
  "no-samples": "Photo picture proof has no samples",
  "wrong-samples": "Photo picture proof does not hold the first, middle and last frame of every photo at the line's zoom and turn",
  "malformed-sample": "Photo picture sample is not a finite measurement",
  "dark-reference": "Photo reference is too dark to prove a picture",
  "photo-missing": "Photo is missing: the frame is no closer to it than a blank frame",
  "photo-mismatch": "Photo does not look like its source photo at the zoom and turn the line's keyframes give this frame",
  "wrong-photo": "Frame looks more like another photo",
  "not-moving": "Photo does not zoom and turn the way the line's keyframes say",
};

// Each sample's errors are the decoded frame against: its reference (sourceError), nothing (blankError: the reference against black), the
// photo with no zoom or turn (stillError), the nearest other photo at this frame's zoom and turn (otherPhotoError) and the nearest of the
// photo's other sampled frames whose zoom or turn differs (otherMomentError). Which samples must exist, and which wrong pictures apply to
// each, come from the line's definition, never from the record.
export function judgePhotoPictures(samples, definition) {
  const expected = photoSamples(definition);
  if (expected.length === 0) return { ok: false, failures: [{ rule: "no-line" }] };
  if (!Array.isArray(samples) || samples.length === 0) return { ok: false, failures: [{ rule: "no-samples" }] };
  const failures = [];
  if (samples.length !== expected.length) failures.push({ rule: "wrong-samples" });
  const isError = (value) => Number.isFinite(value) && value >= 0;
  const equal = (recorded, wanted) => typeof recorded === "number" && Math.abs(recorded - wanted) <= 1e-9;
  const { count, zoom, turnDegrees } = definition.photos;
  // A photo whose keys differ looks different at each of its sampled frames; one that does not has no other moment to be confused with.
  const otherMoment = zoom[0] !== zoom[1] || turnDegrees[0] !== turnDegrees[1];
  for (const want of expected) {
    const where = { photo: want.photo, frame: want.frame };
    const found = samples.filter((sample) => sample?.photo === want.photo && sample.frame === want.frame);
    if (found.length !== 1 || !equal(found[0].zoom, want.zoom) || !equal(found[0].turnDegrees, want.turnDegrees)) {
      failures.push({ ...where, rule: "wrong-samples" });
      continue;
    }
    const sample = found[0];
    const moves = !(want.zoom === 1 && want.turnDegrees === 0);
    const otherPhoto = count > 1;
    const required = ["sourceError", "blankError", ...(moves ? ["stillError"] : []), ...(otherPhoto ? ["otherPhotoError"] : []),
      ...(otherMoment ? ["otherMomentError"] : [])];
    if (!required.every((key) => isError(sample[key]))) {
      failures.push({ ...where, rule: "malformed-sample" });
      continue;
    }
    if (sample.blankError < NEAR_BLANK_LEVEL) failures.push({ ...where, rule: "dark-reference" });
    else if (!(sample.sourceError < sample.blankError)) failures.push({ ...where, rule: "photo-missing" });
    if (!(sample.sourceError <= PHOTO_MATCH_ERROR)) failures.push({ ...where, rule: "photo-mismatch" });
    if (otherPhoto && !(sample.sourceError < sample.otherPhotoError)) failures.push({ ...where, rule: "wrong-photo" });
    if (otherMoment && !(sample.sourceError < sample.otherMomentError) || moves && !(sample.sourceError < sample.stillError))
      failures.push({ ...where, rule: "not-moving" });
  }
  return { ok: failures.length === 0, failures };
}

export function describePhotoFailures(verdict) {
  return verdict.failures.map(({ photo, frame, rule }) =>
    `${PHOTO_MESSAGES[rule]}${photo === undefined ? "" : ` (photo ${photo}, frame ${frame})`}`).join("; ");
}

// Caption pixel counts at the two sample times: nothing painted early, visibly painted once the fade has run.
export function captionsFadedIn(samples) {
  return Array.isArray(samples) && samples.length === 2 && samples.every((count) => Number.isSafeInteger(count) && count >= 0) &&
    samples[1] > 0 && samples[1] > samples[0];
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

// A promise attempt exports its workload twice in one app profile: a cold export with no local history, then the
// export the user sees once a comparable measurement exists (the one that shows the time estimate).
export const REQUIRED_PASSES = ["cold", "estimate"];

export function declaredContractFailures(declared) {
  if (!declared || typeof declared !== "object" || Array.isArray(declared)) return ["declared temporary-space contract is missing"];
  const failures = [];
  if (typeof declared.scope !== "string" || declared.scope.length === 0) failures.push("declared contract has no scope");
  if (![declared.totalBytes, declared.payloadBytes, declared.infrastructureBytes, declared.entryLimit].every(isCount) ||
    declared.payloadBytes === 0 || declared.entryLimit === 0) failures.push("declared contract sizes are not usable counts");
  else if (declared.payloadBytes + declared.infrastructureBytes !== declared.totalBytes) failures.push("declared contract total is not payload plus infrastructure");
  return failures;
}

// Evidence is the raw per-pass record: the native contract, the payload allowance before the export, repeated
// allowance samples after settlement, and the export outcome. Every verdict below is recomputed from those values.
export function temporarySpaceFailures(declared, evidence) {
  const failures = declaredContractFailures(declared);
  if (!evidence || evidence.version !== 1 || !Array.isArray(evidence.passes)) return [...failures, "no recorded temporary-space evidence"];
  if (!isDeepStrictEqual(evidence.passes.map((pass) => pass?.label), REQUIRED_PASSES)) failures.push(`evidence must hold the ${REQUIRED_PASSES.join(" and ")} passes in order`);
  for (const pass of evidence.passes) {
    const name = String(pass?.label);
    if (!isDeepStrictEqual(pass?.observed, declared)) failures.push(`${name}: native contract differs from the declared contract`);
    const before = pass?.beforeBytes;
    if (!isCount(before) || before === 0 || before > declared?.payloadBytes) failures.push(`${name}: allowance before the export is outside the declared payload`);
    const after = Array.isArray(pass?.samples) ? pass.samples.at(-1)?.temporaryBytes : undefined;
    if (!isCount(after)) failures.push(`${name}: allowance was not measured after settlement`);
    else if (after > declared?.payloadBytes) failures.push(`${name}: allowance after settlement exceeds the declared payload`);
    else if (isCount(before) && after < before) failures.push(`${name}: allowance did not return after settlement (${before - after} bytes held)`);
    if (pass?.state !== "done" || (pass.error !== null && pass.error !== undefined)) failures.push(`${name}: export did not finish cleanly`);
    for (const key of ["publicationVerified", "stagingCleaned", "scratchCleaned"])
      if (pass?.[key] !== true) failures.push(`${name}: ${key} is not proven`);
  }
  return failures;
}

// The estimate the product states is one fact of a question, "Estimated time", in the words people read: the time ("under a minute",
// "about 4 min", "about 1 h 20 min") and then where it came from, in brackets: "(from earlier exports on this PC)" for a time enough
// exports like it measured, "(a rough guess from earlier exports on this PC: ...)" for one only one or two of them measured (both are
// this PC's own history), and "(a rough guess from the size of the video: ...)" when nothing like it has run on this PC yet
// (src/timeline/exportQuestions.ts).
const MEASURED_ESTIMATE = /Estimated time: (under a minute|about (?:(\d+) min|(\d+) h(?: (\d+) min)?)) \((?:a rough guess )?from earlier exports on this PC[):]/;
const GUESSED_ESTIMATE = /Estimated time: [^\n]*\(a rough guess from the size of the video/;

// A confirmation is the only place the product prints a time estimate. When it prints one it must be the measured
// estimate or an honest "rough guess"; a guess is never a qualifying outcome for a repeated export.
export function estimateFacts(preflight) {
  const messages = Array.isArray(preflight) ? preflight.map((entry) => (typeof entry?.message === "string" ? entry.message : "")) : [];
  const single = messages.length === 1 ? messages[0] : "";
  const match = MEASURED_ESTIMATE.exec(single);
  const underAMinute = match?.[1] === "under a minute";
  const minutes = !match ? null : underAMinute ? 0 : match[2] !== undefined ? Number(match[2]) : Number(match[3]) * 60 + Number(match[4] ?? 0);
  return { provided: match !== null && (underAMinute || minutes >= 1), minutes, guessStated: GUESSED_ESTIMATE.test(single) };
}

const isPositive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;

// The product asks nothing when every estimate is known and fits, so a repeated export cannot be required to show
// an estimate sentence. What it must do is have a measured estimate from its own history and then either say it in
// the confirmation it chose to raise or proceed silently with storage ready. A cold export has no history to measure
// from, so what it may say is a guess, labelled as one.
export function estimateFailures(evidence) {
  if (!evidence || evidence.version !== 1 || !evidence.cold || !evidence.estimate) return ["no recorded estimate evidence"];
  const failures = [];
  const { cold, estimate } = evidence;
  const notCold = coldStartFailure(cold);
  if (notCold) failures.push(`cold: ${notCold}`);
  // A cold export is not asked about for being cold: the product guesses its time from the size of the video and asks only
  // when something is in the way or the guess is long. It asks at most once, and what it says about time must not claim a
  // measurement it does not have: it says "a rough guess".
  if (!Array.isArray(cold.preflight)) failures.push("cold: there is no record of the confirmations the user was shown");
  else if (cold.preflight.length > 1) failures.push("cold: the user was shown more than one confirmation");
  else if (cold.preflight.length === 1) {
    const facts = estimateFacts(cold.preflight);
    if (facts.provided) failures.push("cold: a measured estimate was claimed without comparable local history");
    if (!facts.guessStated) failures.push("cold: the confirmation did not say its time is a rough guess");
  }
  if (!Number.isSafeInteger(estimate.historySamples) || estimate.historySamples < 1) failures.push("estimate: no comparable local history existed");
  if (!isPositive(estimate.estimateSeconds)) failures.push("estimate: the product produced no measured estimate from its history");
  if (!isPositive(estimate.actualSeconds)) failures.push("estimate: the actual export time was not measured");
  const confirmations = Array.isArray(estimate.preflight) ? estimate.preflight.length : -1;
  if (confirmations === 0) {
    if (estimate.readiness !== "ready") failures.push("estimate: no confirmation was shown but storage readiness was not established");
  } else if (confirmations === 1) {
    if (!estimateFacts(estimate.preflight).provided) failures.push("estimate: the confirmation hid the measured estimate the product had");
  } else failures.push("estimate: the user was shown more than one confirmation");
  return failures;
}

// The wait for a native run's outcome: a fixed allowance for launch, crash recovery and the compiled-engine regression, plus
// every export of the line at its slowest accepted speed, twice over. A slow or failing run must be observed and reported,
// not cut off by a timeout that hides the result. A run with no promise line (the CI recovery runs) keeps the fixed allowance.
export const BASE_OUTCOME_BUDGET_MS = 12 * 60_000;
export function outcomeBudgetMs(definition) {
  const positive = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const seconds = positive(definition?.durationSeconds);
  if (!seconds) return BASE_OUTCOME_BUDGET_MS;
  const exports = definition?.kind === "promise" ? 2 : 1;
  const speed = positive(definition?.speedFactor16gb) || 4;
  return BASE_OUTCOME_BUDGET_MS + Math.ceil(exports * seconds * speed * 2 * 1000);
}
