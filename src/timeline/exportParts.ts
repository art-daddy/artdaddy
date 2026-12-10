// How the streamed engine (render.ts `segmentedRenderPlan`) divides an export, as numbers the planner, the Export dialog's estimate and the
// rule of long exports in segments (exportSegments.ts) all read: one definition each, here, so a module the planner's options read
// (exportOptions.ts) and the segments' rule can both import them without importing each other.

// The streamed engine draws an export in parts of at most this many seconds of its frames, one producer each (render.ts `segmentedRenderPlan`
// halves a longer span until each part fits), and each producer draws only its own part's sources into its own lossless intermediate. One
// command drawing the sources of several parts is not always the same picture: with two clips of different colour ranges on either side of a
// part's end, 31 of 62 frames differed from the streamed export's (review of art-daddy/artdaddy#154, 9 Dec 2026). So the chip keeps a picture
// above FILE_SEQUENCE_MAX_PIXELS in one pass only for an export the streamed engine draws in one part (`streamedInOnePart`).
export const STREAMED_PART_SECONDS = 60;

// The most sources (its video, picture and sound inputs) one command of the one-pass engine reads: the Automatic policy streams an export with
// more (render.ts `planRenderCommand`, the selection's reason `input-pressure`).
export const STREAMED_SOURCE_INPUTS = 32;
