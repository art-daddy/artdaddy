// Raw evidence a qualified promise attempt records, for the consumer tests. Verdict logic lives in
// exporterQualification.mjs; a fixture here supplies measurements and never a verdict.

// What the product shows, as one native message, when it expects an export to take a long time and nothing like it has been exported on
// this PC yet (a cold export): its time is a rough guess from the size of the video. Built by src/timeline/exportQuestions.ts and
// pinned to its output by exportQuestions.test.ts, so a change of those words fails there instead of being found at push time.
export const REAL_COLD_MESSAGE = [
  "This export will take a long time",
  "This export is expected to take a long time.",
  "Estimated time: about 25 min (a rough guess from the size of the video: nothing like it has been exported on this PC yet)",
  "Lowering the resolution or exporting a smaller section makes it faster. Cancel to change the settings.",
  "Continue?",
].join("\n\n");

// The same question once earlier exports on this PC have been measured: the time is a measurement, not a guess.
export const REAL_MEASURED_MESSAGE = [
  "This export will take a long time",
  "This export is expected to take a long time.",
  "Estimated time: about 25 min (from earlier exports on this PC)",
  "Lowering the resolution or exporting a smaller section makes it faster. Cancel to change the settings.",
  "Continue?",
].join("\n\n");

// The same question after only one or two exports like it on this PC: the time comes from this PC's own history, said as a rough guess
// (art-daddy/backlog#366). Pinned to the product's output by exportQuestions.test.ts as the two above are.
export const REAL_FEW_MESSAGE = [
  "This export will take a long time",
  "This export is expected to take a long time.",
  "Estimated time: about 25 min (a rough guess from earlier exports on this PC: too few like it to be sure)",
  "Lowering the resolution or exporting a smaller section makes it faster. Cancel to change the settings.",
  "Continue?",
].join("\n\n");

// The payload allowance the native Workspace reported before a real Windows promise export (payload less held entries).
export const REAL_ALLOWANCE_BYTES = 17_998_794_382;
export const REAL_CAPTION_SAMPLES = [0, 270];

// Measured by the real native exporter on Windows (2026-10-20): faithful renders of a phone clip (rotation -90) and a
// NASA web clip, with the wrong-orientation controls that the harness compares against.
export const REAL_PHONE_PICTURES = [
  { at: 0.15, sourceError: 0.7074, blankError: 75.2896, controlError: 59.8511, control: "rotation-ignored" },
  { at: 0.75, sourceError: 0.6289, blankError: 75.6859, controlError: 60.1283, control: "rotation-ignored" },
  { at: 2, sourceError: 2.5795, blankError: 77.0152, controlError: 60.9888, control: "rotation-ignored" },
];
export const REAL_WEB_PICTURES = [
  { at: 0.15, sourceError: 0.4526, blankError: 17.8119, controlError: 16.459, control: "vertical-flip" },
  { at: 0.75, sourceError: 0.4376, blankError: 43.9001, controlError: 40.3975, control: "vertical-flip" },
  { at: 2, sourceError: 0.4491, blankError: 40.1687, controlError: 37.7007, control: "vertical-flip" },
];

// Measured by the native harness's photo check (2026-12-06) on the real 0.30.0 export of the photo line `photos-turn-zoom` (sha256
// 8670919e...d817, the same bytes in every run of that line since): the first, middle and last frame of both photos.
export const REAL_PHOTO_PICTURES = [
  { photo: 0, frame: 60, zoom: 1.5, turnDegrees: 0, sourceError: 0.966, blankError: 127.0822, stillError: 40.3397, otherPhotoError: 156.1154, otherMomentError: 39.5222 },
  { photo: 0, frame: 74, zoom: 1.2586206896551724, turnDegrees: 9.655172413793103, sourceError: 0.9731, blankError: 126.5327, stillError: 54.1893, otherPhotoError: 163.0584, otherMomentError: 39.2937 },
  { photo: 0, frame: 89, zoom: 1, turnDegrees: 20, sourceError: 0.7054, blankError: 107.0684, stillError: 94.8164, otherPhotoError: 140.9586, otherMomentError: 64.8779 },
  { photo: 1, frame: 90, zoom: 1.5, turnDegrees: 0, sourceError: 1.3313, blankError: 129.5319, stillError: 34.486, otherPhotoError: 156.0972, otherMomentError: 30.3867 },
  { photo: 1, frame: 104, zoom: 1.2586206896551724, turnDegrees: 9.655172413793103, sourceError: 1.6986, blankError: 130.0888, stillError: 43.4823, otherPhotoError: 163.5834, otherMomentError: 30.2791 },
  { photo: 1, frame: 119, zoom: 1, turnDegrees: 20, sourceError: 1.504, blankError: 109.5252, stillError: 79.6077, otherPhotoError: 141.5427, otherMomentError: 56.4387 },
];
// The same check on two wrong exports of that line, both of the right size, length and sound: its lead video followed by two seconds of black
// (the photos missing), and its photos shown with no zoom or turn.
export const BLACK_TAIL_PHOTO_PICTURES = [
  { photo: 0, frame: 60, zoom: 1.5, turnDegrees: 0, sourceError: 127.0823, blankError: 127.0822, stillError: 126.8853, otherPhotoError: 129.5318, otherMomentError: 107.0685 },
  { photo: 0, frame: 74, zoom: 1.2586206896551724, turnDegrees: 9.655172413793103, sourceError: 126.5327, blankError: 126.5327, stillError: 126.8853, otherPhotoError: 130.0888, otherMomentError: 107.0684 },
  { photo: 0, frame: 89, zoom: 1, turnDegrees: 20, sourceError: 107.0684, blankError: 107.0684, stillError: 126.8853, otherPhotoError: 109.5252, otherMomentError: 126.5327 },
  { photo: 1, frame: 90, zoom: 1.5, turnDegrees: 0, sourceError: 129.5319, blankError: 129.5319, stillError: 129.4072, otherPhotoError: 127.0822, otherMomentError: 109.5252 },
  { photo: 1, frame: 104, zoom: 1.2586206896551724, turnDegrees: 9.655172413793103, sourceError: 130.0888, blankError: 130.0888, stillError: 129.4072, otherPhotoError: 126.5327, otherMomentError: 109.5252 },
  { photo: 1, frame: 119, zoom: 1, turnDegrees: 20, sourceError: 109.5252, blankError: 109.5252, stillError: 129.4072, otherPhotoError: 107.0684, otherMomentError: 129.5319 },
];
export const STILL_PHOTO_PICTURES = [
  { photo: 0, frame: 60, zoom: 1.5, turnDegrees: 0, sourceError: 40.0893, blankError: 127.0822, stillError: 0.698, otherPhotoError: 150.7349, otherMomentError: 54.1231 },
  { photo: 0, frame: 74, zoom: 1.2586206896551724, turnDegrees: 9.655172413793103, sourceError: 54.1206, blankError: 126.5327, stillError: 0.6695, otherPhotoError: 158.326, otherMomentError: 40.0866 },
  { photo: 0, frame: 89, zoom: 1, turnDegrees: 20, sourceError: 94.9052, blankError: 107.0684, stillError: 0.6695, otherPhotoError: 148.7257, otherMomentError: 40.0866 },
  { photo: 1, frame: 90, zoom: 1.5, turnDegrees: 0, sourceError: 34.465, blankError: 129.5319, stillError: 1.5681, otherPhotoError: 147.1225, otherMomentError: 43.5592 },
  { photo: 1, frame: 104, zoom: 1.2586206896551724, turnDegrees: 9.655172413793103, sourceError: 43.5592, blankError: 130.0888, stillError: 1.5685, otherPhotoError: 154.2339, otherMomentError: 34.465 },
  { photo: 1, frame: 119, zoom: 1, turnDegrees: 20, sourceError: 79.5267, blankError: 109.5252, stillError: 1.5685, otherPhotoError: 147.7297, otherMomentError: 34.465 },
];

export function qualifiedEvidence(declared) {
  const pass = (label) => ({ label, observed: structuredClone(declared), beforeBytes: REAL_ALLOWANCE_BYTES,
    samples: [{ atMs: 0, temporaryBytes: REAL_ALLOWANCE_BYTES - 5 }, { atMs: 250, temporaryBytes: REAL_ALLOWANCE_BYTES }],
    state: "done", error: null, publicationVerified: true, stagingCleaned: true, scratchCleaned: true });
  return {
    temporarySpaceEvidence: { version: 1, passes: [pass("cold"), pass("estimate")] },
    estimateEvidence: { version: 1,
      cold: { historySamples: 0, estimateSeconds: null, preflight: [{ message: REAL_COLD_MESSAGE, warning: false }] },
      estimate: { historySamples: 1, estimateSeconds: 9, actualSeconds: 8.1, preflight: [], readiness: "ready" } },
    // Caption pixel counts measured on a real Windows export of a 10 s phone clip with fading captions.
    captionSamples: REAL_CAPTION_SAMPLES,
    coldVerification: { captionSamples: REAL_CAPTION_SAMPLES },
    coldPass: { elapsedMs: 1000 },
  };
}
