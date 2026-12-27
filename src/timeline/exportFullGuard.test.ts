// The full-quality guard: proof that a change to Quick export moved not one byte of an export that does not name Quick.
//
// It makes a SHA-256 of the stable JSON text of what four doors of the exporter produce for a large, fixed table of projects and
// options, and compares every hash with the fixture the constant `FIXTURE` names (see FOUR FIXTURES):
//   A  the command builder, `buildRenderCommand`: the WHOLE plan (arguments, graph, steps, files, facts), not only the arguments, for
//      ten project shapes on twelve canvases under every option, singly and in pairs and in a seeded sample of everything at once
//   B  the encoder choice as the export tool makes it, `encoderOptions`, for the requests auto, full and fast: its answer AND the
//      chip lookups made for it (a chip tested for a request that did not ask for one is a change in what the app runs)
//   C  the real `export` tool, from the call to the job handed to the app process: the submitted command and the reply, for the whole
//      product of call, door, chip, measurement, engine setting and canvas
//   D  `encoderOptions` for the request "quick", as 0.28.0 already answers it (the encoder only: the chip where one passed, else
//      the faster setting), hashed like B and kept apart so the sections can be compared separately
//
// THE FIXTURE IS NEVER REGENERATED TO MAKE THIS TEST PASS. After a change, run print mode to a DIFFERENT file and compare the two key by
// key; a key that moved is a change in what an export does, to be explained, not blessed. The combined hash is pinned in this file, so
// the data cannot be replaced without this file saying so in the same diff.
//
// FOUR FIXTURES. `exportFullGuard.sha256.json` was made once, on 0.28.0 (the client at commit 32df78e3, before any Quick change), and is the
// record of what that export did: it is kept untouched and its combined hash is pinned below (OLD_COMBINED). The rule for an export nobody
// pinned then changed on purpose (the graphics chip is used whenever it passed its test for the picture's size and is not Off), and
// `exportFullGuard.always.sha256.json` was printed from the tree after that change (ALWAYS_COMBINED), also kept untouched. The chip test
// then got a third size class (`uhd60`: 3840 x 2160 and smaller pictures of 31 to 60 frames a second, which had no class and so always
// ran on the processor), so the chip lookup is now made for such a picture, and `exportFullGuard.uhd60.sha256.json` was printed from
// the tree after that change (UHD60_COMBINED), also kept untouched. Then the export tool's reply stopped telling an assistant how long
// the export is expected to take when that time is a guess from the size of the export (a time worked out from this PC's own earlier
// exports is told as before): only the words of the reply's note differ, so only section C moves, and `exportFullGuard.noguess.sha256.json`
// was printed from the tree after that change (NOGUESS_COMBINED), also kept untouched. Then each photo became decoded once and fitted once
// (art-daddy/backlog#315): a picture is held whenever the photo switch is on, without first asking ffmpeg its size, at the export's own pre-scale,
// so only the Ken Burns plans whose picture the code before did not hold move (section A), and `exportFullGuard.shrink.sha256.json` was printed
// from the tree after that change (SHRINK_COMBINED), also kept untouched. Then the final step of a streamed export began to read its lossless
// intermediate on as many decoder threads as its producers cut it into slices (art-daddy/backlog#474): only the plans and the submitted commands
// of streamed exports whose intermediate is sliced move (sections A and C), and `exportFullGuard.read.sha256.json` was printed from the tree after
// that change (READ_COMBINED), also kept untouched. Then (8 Dec 2026, the QA of art-daddy/artdaddy#140), that read follows the encoder: a final the
// graphics chip encodes reads on the slices, a final the processor (x264) encodes reads on one thread again, so its plan and command go back byte
// for byte to the shrink fixture's; and the watermark overlay ends with the video, the mark read one frame longer than the picture
// (art-daddy/backlog#484), so every plan that carries the watermark moves. `exportFullGuard.join.sha256.json` was printed from the tree after those
// two changes (JOIN_COMBINED), also kept untouched. Then (8 Dec 2026, phase 2 of art-daddy/backlog#474), the producers cut the lossless
// intermediate into more slices, encoded on as many threads and read on as many when the graphics chip encodes: only the plans and the submitted
// commands of streamed exports whose intermediate is sliced move (sections A and C), whichever encoder the final runs.
// `exportFullGuard.slices.sha256.json` was printed from the tree after that change (SLICES_COMBINED), also kept untouched. Then two changes were
// made side by side from that tree, each fixture printed without the other. Fix 4 of art-daddy/backlog#474: an export joins the spans of its
// timeline that one layer can be by itself end to end, instead of laying every layer over a black picture: the async boundary asks which sources
// decode without see-through areas (`spanAsks`, answered here as "all of them" for a row whose lean paths are answered, `probed`), so only the
// plans of section A built with those answers whose timeline has such a span move; a joined plan with two or more layers that are only ever their
// own picture also asks those layers for their first picture at the start, in one request, as the overlays of the black picture did, and the
// joined picture says nothing about colour primaries and transfer, as the black picture did: `exportFullGuard.spans.sha256.json` (SPANS_COMBINED).
// Fix 2 (9 Dec 2026): a picture above 2560 x 1440 that the graphics chip encodes runs in ONE pass under the Automatic engine, with the streamed
// engine's thread limits (the streamed engine exists to bound x264's buffers, which a file the chip encodes does not have): only the plans and
// the submitted commands of such exports move (sections A and C): `exportFullGuard.onepass.sha256.json` (ONEPASS_COMBINED). No key is moved by
// both, so the tree with both changes is the two fixtures side by side (`currentFixture`: each key's hash from the fixture of the change that
// moved it, else the slices fixture's). That tree was printed as it is (staging b69b3184) into `exportFullGuard.base.sha256.json`
// (BASE_COMBINED), kept untouched and checked to be the two fixtures side by side. Then (9 Dec 2026, art-daddy/backlog#474), the watermark is
// made once per export: read, decoded and scaled once and that frame repeated, where it was read, decoded and scaled again for every frame (a
// frugal build still reads it for every frame), so only the plans that draw the watermark move (section A), some of them plans the two changes
// above had moved already. `exportFullGuard.mark.sha256.json` was printed from the tree after that change, derived from the base fixture (MARK_COMBINED),
// also kept untouched. Then (13 Dec 2026, art-daddy/backlog#599), a streamed export of a canvas above 4096 x 4096 is drawn within the memory a
// 16 GB PC gives an export: its producers hand their frames to the final raw instead of in lossless ffv1, and when it also delivers such a picture,
// the final's x264 runs on one thread instead of two and looks at most 10 frames ahead, so only the plans and the submitted commands of such
// exports move (sections A and C). `exportFullGuard.large.sha256.json` was printed from the tree after that change, derived from the mark fixture
// (LARGE_COMBINED), also kept untouched. Then (14 Dec 2026, finding 1 of the QA of art-daddy/artdaddy#186): with the end card, the watermark and
// sound such an export still peaked over the least resident limit, so the Automatic engine draws a picture above 4096 x 4096 that x264 delivers in
// one command where the streamed engine would draw it with one producer, x264 with the streamed final's options (the same file, without the
// producer and the raw frames between it and the final), so only the export door's calls of that kind move (section C).
// `exportFullGuard.largepass.sha256.json` was printed from the tree after that change, derived from the large fixture (LARGEPASS_COMBINED), also
// kept untouched. Then (art-daddy/backlog#596, made on 13 Dec 2026 beside the two changes above and printed again on top of them on 16 Dec), the
// streamed engine's final x264 runs four threads up to DCI 4K (4096 x 2160) at the processor's normal setting where it ran one up to 1080p and two
// above, whatever the rung, and the encoder id names the count (the faster setting and a frugal build keep the old counts): the plans and the
// submitted commands of such exports move (sections A and C), and nothing else: until this PC has measured four threads for an export, its run of
// the same export at the old count speaks for their time and sizes (four threads were never slower), so no answer of the encoder choice (B, D)
// moves, nor an export call that runs no such x264. `exportFullGuard.threads.sha256.json` was printed from the tree after that change, derived from
// the largepass fixture (THREADS_COMBINED), also kept untouched. Then (23 Dec 2026, art-daddy/backlog#965, art-daddy/artdaddy#250), a zooming clip's
// lean mask is fitted to the picture before it is merged: the picture also goes through a `split` to a `trim` of its first frame, which a `scale`
// reads to bring the mask to the picture's size; the merge takes the mask only while the picture has the size the mask was drawn for, and the
// aperture `geq`, off at that size, cuts the picture at any other. A recording that changes its frame size mid-stream, trimmed past the change, then
// exports where `alphamerge` failed the whole export on two sizes. Only the plans of section A whose zooming clip takes the mask move (the Ken Burns
// photos built with the answers about their picture), and with the mask merged as before each is the threads fixture's, byte for byte.
// `exportFullGuard.maskfit.sha256.json` was printed from the tree after that change, derived from the threads fixture (MASKFIT_COMBINED), also kept
// untouched. Last (24 Dec 2026, art-daddy/backlog#366 and #521), the time a person reads of an export (the Export dialog's, the card's, the
// assistant's, and the one an export's record and its report carry) is read from this PC's own exports, where it was read from the one
// export most like it: the upper middle of what its finished exports say (each one's time times how many times its work the export's is). It is
// sure from three exports of exactly its kind (FEW_EXPORTS); with fewer it is a rough guess and says so, read from its one or two exports of the
// same kind, else from this PC's pace on its exports of the same encoder family and engine shape, else on all of them, and kept within three
// times the guess from the export's size alone, either way; a PC with none gets that guess, as before. And the Export dialog reads the picture the
// render delivers (and an export records): the even size it composites an odd canvas at and the whole rate it draws a canvas at, where it read
// the authored ones (no canvas of this guard has a rate that is not whole, so the rate moves none of its keys). What the app does by itself (the
// encoder, its setting, the questions before a start, the queue's admission and its restarts) reads the time before, unchanged. No plan (A)
// moves: the command builder reads no estimate. The answers of the encoder choice (B, D) and the export calls (C) of a PC with exports of its own
// move by the times they carry, and nothing else: no encoder, reason, setting or submitted command moves (an admitted call's reply no longer tells
// the assistant a time its one export of that kind measured: that time is now a rough guess, which the assistant is never told); some
// answers of the encoder choice on an odd canvas move too, because this guard's measurements name the authored picture. The switch
// `PC_CORRECTED_ESTIMATE` (estimateRule.ts) keeps the time before for one release: with it off, every key is the mask-fit fixture's but those
// answers on an odd canvas, and the describes that build the answers and the export calls of the largepass and threads fixtures again do so with
// it off (`underRuleBefore`) until the switch is removed.
// `exportFullGuard.pace.sha256.json` was printed from the tree after those two changes, on top of the mask fit, derived from the mask-fit fixture
// (PACE_COMBINED), also kept untouched.
// Quick export (21 Dec 2026, art-daddy/backlog#609) was made beside the changes above from the threads on: the export tool's reply names the Export
// window's choice the export runs as (`mode`) and the size of the file it makes (`size`), so every call of section C moves, by those two words alone.
// Printed from the largepass fixture without the threads, it is `exportFullGuard.mode.sha256.json` (MODE_COMBINED): with the words taken out, each
// call (the command handed to the app process, its chip lookups and the rest of the reply) is the largepass fixture's, byte for byte. On 23 Dec 2026
// the tree with both that and the threads (staging 495cc387 with Quick export merged in) was printed into `exportFullGuard.mode-threads.sha256.json`,
// derived from the threads fixture (MODE_THREADS_COMBINED): every key of A, B and D the threads fixture's and, the words taken out, every call of C.
// Last (27 Dec 2026), Quick export with staging 0d1c183e merged in (the mask fit and the time from this PC's own exports) was printed into
// `exportFullGuard.mode-pace.sha256.json`, derived from the pace fixture: it is the one the four sections below compare with, and a describe checks
// that it is the pace fixture with the reply's two words added and nothing else.
// Eighteen describes after the guard read the files from disk and check that what differs between neighbours is what that change can reach and
// nothing else.
//
// THE FRUGAL FIXTURES. `exportFullGuard.frugal.sha256.json` holds every plan of section A built frugal (render.ts `rebuildFrugal`, ExportOptions
// `frugal`: the lean attempt the app starts again after a memory stop, and the build its check before a start picks when the memory is short),
// printed from staging 0a8cffaf, the code the retry (art-daddy/artdaddy#152) landed with, before any later change (9 Dec 2026,
// art-daddy/backlog#474). A frugal build is today's lean command, byte for byte: it is what an export falls back on when the memory runs short,
// so a change that makes it hungrier breaks the retry's promise, whatever it does to the export it is built from. That fixture is kept untouched
// and its combined hash is pinned below (FRUGAL_0A8_COMBINED). Two changes have moved frugal keys since. The bound on large pictures above
// (art-daddy/backlog#599) moved them toward a leaner command, because staging 0a8cffaf's frugal build of a streamed 8K export was the very command
// that ran out of memory on a 16 GB PC, so the retry had nothing leaner to start again on. `exportFullGuard.frugal-large.sha256.json` was printed
// after it, derived from the 0a8cffaf fixture (FRUGAL_LARGE_COMBINED), kept untouched, and a describe checks that only the frugal builds of streamed
// exports of a canvas above 4096 x 4096 moved, each within the bound, and that with the bound lifted every frugal build is the 0a8cffaf fixture's,
// byte for byte. Fitting the lean mask to the picture above (art-daddy/backlog#965) moved them because without it the command fails: the frugal
// build of a zooming recording that changes its frame size mid-stream, trimmed past the change, failed with no file like the export it is built
// from, so the retry had nothing to start again on. It is not leaner: the fit's `scale` keeps the picture's first frame as its size reference while
// the command runs, one frame more per masked zoom (read from FFmpeg's scale filter, not measured). `exportFullGuard.frugal-maskfit.sha256.json` was
// printed after it, derived from the frugal-large fixture (FRUGAL_COMBINED), and a describe checks that only the frugal builds of the plans the fit
// moved in section A moved, and that with the mask merged as before every frugal build is the frugal-large fixture's, byte for byte. EVERY
// OTHER CHANGE KEEPS THESE FIXTURES AS THEY ARE: a change that moves one of their keys is wrong, never the fixture. The frugal describe builds
// every frugal plan again and compares it key for key with the newest one.
//
// THE BUDGET WALK (art-daddy/backlog#474, fix 3). Every section above builds with no memory ceiling, as every build outside the export's planner
// does (render.ts `planned` reads the free memory and builds the export again under its ceiling, `rebuildWithin`), so none of them can see the
// decoder budget (decoderBudget.ts). The describe after the frugal one builds every plan of section A again with its clips' sources described as
// the export's load describes them (decodedFrames.ts), then under the ceilings of a PC with room and of one with little, and checks the budget's
// rule on every one, every engine, route, rung, option and section export: the sources' description alone moves nothing (section A's hash); a
// ceiling moves only the clips' decoder threads of a one-pass command the graphics chip encodes, never below today's count, and such a plan
// spends extra memory; and every frugal build under a ceiling is the frugal fixture's, key for key. It reads the fixtures and writes nothing.
//
//   check mode (the default): every hash is recomputed and compared with the fixture: every key present and equal, no key extra.
//   print mode: EXPORT_GUARD_PRINT=<absolute path of a NEW file> writes the hashes there (UTF-8, LF, keys sorted) and compares
//               nothing. PowerShell:  $env:EXPORT_GUARD_PRINT = 'C:\somewhere\after.json'
//                                     & .\node_modules\.bin\vitest.cmd run src/timeline/exportFullGuard.test.ts
//   EXPORT_GUARD_NOTES=<absolute path> also writes what each key exercised (backend, steps, captions, encoder, reason, ...), which
//               is for reading and is not compared.
//
// The state is the one a shipped 0.28.0 is in: the export flags at their compiled defaults and the build's hold on `estimate_v2` and
// `pc_check` ON, except where an axis sets a flag. Nothing here reads the clock, random numbers (the sample is a seeded generator),
// the locale or the machine, runs ffmpeg or touches the network: the chip lookup is the one thing faked (the decision code stays real).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetExportFlags,
  __setExportFlag,
  __setHeldOffByBuild,
  exportFlag,
  type ExportFlagName,
} from "../api/exportFlags";
import type { MutationOrigin } from "../project/MutationGate";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import { setupExport } from "../test/chipExportKit";
import { withoutKeptGraph } from "../test/keptGraph";
import { resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import { _resetAppCaches } from "../tools/appCache";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor } from "../tools/jobSupervisor";
import { __resetWorkGate } from "../tools/workGate";
import type { Branding } from "./branding";
import type { ChipLookup, ChipTestEvent, ChipVerdict } from "./chipTest";
import type { ChoiceFacts } from "./exportChoice";
import { DECODED_FRAME_FIELD } from "./decodedFrames";
import {
  CHIP_PREFERENCE,
  sizeClassOf,
  type ChipMaker,
  type ExportEncoder,
  type ModeRequest,
  type SizeClass,
} from "./exportEncoder";
import { exportTool } from "./exportItems";
import {
  deliveredPicture,
  exceedsFileSequencePicture,
  type ExportCalibration,
  type ExportEngine,
  type ExportMode,
  type ExportOptions,
  type ExportQuality,
  type ExportResolution,
} from "./exportOptions";
import { GIB, ceilingBytes, type Rung } from "./exportPlan";
import {
  __resetExportQueue,
  cancelExport,
  listExportRecords,
  whenExportEnds,
  whenExportsSettle,
  whenExportTelemetrySettles,
} from "./exportQueue";
import type { LeanOptions, LeanProbed } from "./leanOptions";
import { clipKind } from "./helpers";
import type { Clip, Timeline, Track } from "./model";
import { setCanvasTool } from "./ops";
import {
  buildRenderCommand,
  encoderOptions,
  intermediateSlices,
  rebuildFrugal,
  rebuildSwitchedOff,
  rebuildThreadsBefore,
  rebuildWithin,
  spendsExtraMemory,
  type RenderPlan,
} from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const FIXTURE = "src/timeline/__fixtures__/exportFullGuard.mode-pace.sha256.json";
const PACE_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.pace.sha256.json";
const MODE_THREADS_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.mode-threads.sha256.json";
const MASKFIT_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.maskfit.sha256.json";
const THREADS_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.threads.sha256.json";
const MODE_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.mode.sha256.json";
const LARGEPASS_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.largepass.sha256.json";
const LARGE_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.large.sha256.json";
const MARK_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.mark.sha256.json";
const BASE_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.base.sha256.json";
const ONEPASS_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.onepass.sha256.json";
const SPANS_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.spans.sha256.json";
const SLICES_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.slices.sha256.json";
const JOIN_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.join.sha256.json";
const READ_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.read.sha256.json";
const SHRINK_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.shrink.sha256.json";
const NOGUESS_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.noguess.sha256.json";
const UHD60_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.uhd60.sha256.json";
const ALWAYS_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.always.sha256.json";
const OLD_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.sha256.json";
const PRINT_TO = process.env.EXPORT_GUARD_PRINT;
const NOTES_TO = process.env.EXPORT_GUARD_NOTES;
/** The combined hash of the fixture printed from Quick export with the time from this PC's own exports merged in: the pace fixture with the export
 *  tool's reply naming the Export window's choice the export runs as and the size of the file it makes (art-daddy/backlog#609) (set once, when the
 *  fixture was printed on top of the pace fixture; see the header). */
const PINNED_COMBINED = "0bdc1e0918fa44d04235a1c815fb252f298ae26b22d0e2c516bc3e5e292a6c67";
/** The combined hash of the fixture printed after the time a person reads of an export began to be read from this PC's own exports and the
 *  Export dialog began to read the picture the render composites (art-daddy/backlog#366 and #521), without the reply's two words (kept as the
 *  record; see the header). */
const PACE_COMBINED = "69202c0903309bef202301ad8ad83ae7d9e3ca114cf1f668571e74c722844cf5";
/** The combined hash of the fixture printed from the tree with the final x264's four threads and the reply's two words (art-daddy/backlog#596 and
 *  #609), before the mask fit and the time from this PC's own exports (kept as the record; see the header). */
const MODE_THREADS_COMBINED = "8520d8e5d4b36640edd71162a742b59c4b4d2b67f00dde16b4bb06b7961480bd";
/** The combined hash of the fixture printed after a zooming clip's lean mask began to be fitted to the picture's size and merged only at the size it
 *  was drawn for (art-daddy/backlog#965), before the time from this PC's own exports (kept as the record; see the header). */
const MASKFIT_COMBINED = "21f43fc27585edc9c7d56c30d842ae187ccd3ff63b7905e90166fb80cc5d5531";
/** The combined hash of the fixture printed after the streamed engine's final x264 began to run four threads up to DCI 4K (art-daddy/backlog#596),
 *  before the mask was fitted to the picture and without the reply's two words (kept as the record; see the header). */
const THREADS_COMBINED = "aa13577fa0a8ed7c9753ad5d748a6e30d3833463d275726c4afa45110020aa41";
/** The combined hash of the fixture printed after the export tool's reply began to name the Export window's choice the export runs as and the size
 *  of the file it makes (art-daddy/backlog#609), without the threads (kept as the record; see the header). */
const MODE_COMBINED = "fecbc9409707ff22cd2a109fde016504a1bd8b9ba397cea2c7f6372105066685";
/** The combined hash of the fixture printed after a picture above 4096 x 4096 that x264 delivers began to be drawn in one command where the streamed
 *  engine would draw it with one producer (art-daddy/backlog#599, finding 1 of its QA), before the threads and the reply's two words (kept as the
 *  record; see the header). */
const LARGEPASS_COMBINED = "1282d0bcd7c902587a5ebee845769b7ef91c6942c60b6495703ccf6a6fc6cbe3";
/** The combined hash of the fixture printed after a streamed canvas above 4096 x 4096 began to be drawn within the memory a 16 GB PC gives an
 *  export, before such a picture was drawn in one command (art-daddy/backlog#599; kept as the record; see the header). */
const LARGE_COMBINED = "13c1055f40aefa4686cbfcff17f8e4e13962f66199f72d39515d60743d26b6cb";
/** The combined hash of the fixture printed after the watermark began to be made once per export, before the bound on large pictures (kept as the
 *  record; see the header). */
const MARK_COMBINED = "72aef2ad99a9d35561fa5c8df352b123acac5e62aef0c6e5994f44cea1fd6dba";
/** The combined hash of the fixture printed from the tree with fix 2 and fix 4 (staging b69b3184), before the watermark was made once: the one-pass
 *  and spans fixtures side by side (`currentFixture`), printed as they are (kept as the record; see the header). */
const BASE_COMBINED = "fcb3cbbdfb437208b7aac2f455c4d6d14740ff9498cafb5bbaf31c3dc4d514c3";
/** The combined hash of the fixture printed after an export began to join the spans of its timeline that one layer can be by itself end to end
 *  and to ask the layers of a joined command that are only ever their own picture for their first picture at the start, its picture saying
 *  nothing about colour primaries and transfer (art-daddy/backlog#474 fix 4; set once, when the fixture was made; see the header). */
const SPANS_COMBINED = "5db3d8cfc251aa294fb0fb443d0c1a8bbce365bf442ccf8b1042522f498cd711";
/** The combined hash of the fixture printed after a picture above 2560 x 1440 that the graphics chip encodes began to run in one pass under the
 *  Automatic engine (art-daddy/backlog#474 fix 2; set once, when the fixture was made; see the header). */
const ONEPASS_COMBINED = "e868350f899adf744ddfd40cc3224c0086dc40514fc5bb918acc246c2d844af1";
/** The combined hash of the fixture printed after the producers began to cut the streamed export's lossless intermediate into more slices, read on
 *  as many threads when the graphics chip encodes: the tree both later changes were made from (kept as the record; see the header). */
const SLICES_COMBINED = "26cffb4fbe3ddd51f40ba457770bb6fa9c79211563a43d0c34575722a6eb27df";
/** The combined hash of the fixture printed after the streamed final began to read its intermediate on the producers' slices only when the graphics
 *  chip encodes, and the watermark began to end with the video, before the producers cut more slices (kept as the record; see the header). */
const JOIN_COMBINED = "f5d0065a5bd518b4dead035cc427e02b5314fd6f625807d693900ca631edddab";
/** The combined hash of the fixture printed after the streamed final began to read its intermediate on as many threads as it has slices, before the
 *  read followed the encoder (kept as the record; see the header). */
const READ_COMBINED = "b7cf1a78d70913bfaba992cbd4d74375af8c9e71c9003fdd6c2aea2f93e40675";
/** The combined hash of the fixture printed after each photo became decoded once and fitted once, before the streamed read (kept as the record; see the header). */
const SHRINK_COMBINED = "160d3aa9e3d12d1f3efe833a731a3f36dd20f6ce49c942b80051444aad961919";
/** The combined hash of the fixture printed after an assistant stopped being told a guessed time, before the photo shrink (kept as the record; see the header). */
const NOGUESS_COMBINED = "50880e6bc0b76e27a5e78ef83f394e1cbf926d4e2eb8a36f6866cfa2e3aab36e";
/** The combined hash of the fixture printed after the chip test got its third size class, before that change (kept as the record; see the header). */
const UHD60_COMBINED = "bc08c42d43115dfe367f62b03cd2fbdd6f2777701cfbe369ed911b9ef6203715";
/** The combined hash of the fixture printed after the chip became the rule, before the third size class (kept as the record; see the header). */
const ALWAYS_COMBINED = "a4e4d59c61535a7fca8c8f5b22418195caffbba86499847ea0bbef56c90bd170";
/** The combined hash of the fixture made on 0.28.0, which is kept as the record (see the header). */
const OLD_COMBINED = "5050b04afc969defc30a2f767c351a22104aeb3717a708f4dd03d1392bacadf5";
/** Every plan of section A built frugal, printed from staging 0a8cffaf and kept as the record (THE FRUGAL FIXTURE in the header). */
const FRUGAL_0A8_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.frugal.sha256.json";
/** The combined hash of the frugal fixture printed from staging 0a8cffaf, set once, when it was printed (see the header). */
const FRUGAL_0A8_COMBINED = "bc6ed8d1609944a0bcb71c252dddda9d0a1412b2be64dc9f340353bddb512884";
/** Every plan of section A built frugal, printed after the bound on large pictures (art-daddy/backlog#599) from the frugal fixture of 0a8cffaf (kept
 *  as the record; THE FRUGAL FIXTURES in the header). */
const FRUGAL_LARGE_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.frugal-large.sha256.json";
/** The combined hash of the frugal fixture printed after the bound on large pictures, set once, when it was printed (see the header). */
const FRUGAL_LARGE_COMBINED = "c8385f36bcf3d82079a95ae8f25077ea817559f77810ac4bd73dba60697f5564";
/** Every plan of section A built frugal, printed after the lean mask was fitted to the picture (art-daddy/backlog#965) from the bound's frugal fixture:
 *  the one the frugal describe and the budget walk compare with (THE FRUGAL FIXTURES in the header). */
const FRUGAL_FIXTURE = "src/timeline/__fixtures__/exportFullGuard.frugal-maskfit.sha256.json";
/** The combined hash of the frugal fixture printed after the lean mask was fitted to the picture, set once, when it was printed (see the header). */
const FRUGAL_COMBINED = "ca965b3c9b3b7de043c29e55c58684e5b765886300d0bcc516b3ff86efc99513";
/** Print mode for the frugal fixture alone: used on staging 0a8cffaf to make the first, once after the bound on large pictures and once after the
 *  lean mask was fitted to the picture. */
const FRUGAL_PRINT_TO = process.env.EXPORT_GUARD_FRUGAL_PRINT;
const SEED = 20261118;

// ---------------------------------------------------------------------------------------------------------------------
// The mocks: the chip lookup is the test's to answer, and nothing leaves the process
// ---------------------------------------------------------------------------------------------------------------------

const chipFake = vi.hoisted(() => ({
  lookup: async (_sizeClass: string, _options: { allowRun: boolean }): Promise<unknown> => ({
    chip: null,
    events: [],
  }),
  take: (): unknown[] => [],
}));
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: async (sizeClass: string, options: { allowRun: boolean; signal?: AbortSignal }) =>
      (await chipFake.lookup(sizeClass, options)) as ChipLookup,
    takeChipTestEvents: () => chipFake.take() as ChipTestEvent[],
    markChipSuspect: () => undefined,
  };
});
// The reports of a settled export are fire-and-forget to the server: never sent from here.
vi.mock("../api/exportEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/exportEvents")>()),
  reportExport: async () => undefined,
}));
// No branding asset is fetched: the exports here are the unbranded ones an app without its bundle makes.
vi.mock("./brandRecovery", () => ({ recoverBrandAsset: async () => null }));
// The time a person reads of an export is read from this PC's own exports (art-daddy/backlog#366; estimateRule.ts, on in this build as it
// ships). The fixtures before the pace fixture were printed under the rule before it: a describe that builds their exports again turns it off
// (`underRuleBefore`).
const estimateRule = vi.hoisted(() => ({ PC_CORRECTED_ESTIMATE: true }));
vi.mock("./estimateRule", () => estimateRule);

/** Called in a describe of a change made before art-daddy/backlog#366: its tests build their exports again under the rule for an export's time
 *  that change's fixtures were printed under (estimateRule.ts off), and the rule this build ships is put back after them. */
function underRuleBefore(): void {
  beforeAll(() => {
    estimateRule.PC_CORRECTED_ESTIMATE = false;
  });
  afterAll(() => {
    estimateRule.PC_CORRECTED_ESTIMATE = true;
  });
}

beforeEach(() => {
  __resetExportFlags();
  __setHeldOffByBuild(true);
  useAuth.setState({ profile: null });
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
});
afterEach(() => {
  __resetExportFlags();
  __setHeldOffByBuild(null);
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
});

// ---------------------------------------------------------------------------------------------------------------------
// The stable text, the hash, and the file
// ---------------------------------------------------------------------------------------------------------------------

/** JSON with every object's keys sorted, arrays in order, `undefined` properties dropped, and a number JSON cannot write (NaN, the
 *  infinities) written as the STRING "NaN", "Infinity" or "-Infinity", never as null. What JSON would silently lose (a Map, a Set, a
 *  function, a class instance, a symbol) is an error here: a hash that cannot see a field is a guard with a hole in it. */
function stable(value: unknown): string {
  if (value === null || value === undefined) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : JSON.stringify(String(value));
    case "object":
      break;
    default:
      throw new TypeError(`stable(): a ${typeof value} has no stable text`);
  }
  if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(",")}]`;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    throw new TypeError(
      `stable(): ${String((value as object).constructor?.name)} has no stable text`,
    );
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`);
  return `{${parts.join(",")}}`;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const hashOf = (value: unknown): string => sha256(stable(value));

/** The lines `key=hash`, sorted as strings, joined with a line feed. */
function combinedOf(hashes: Record<string, string>): string {
  return sha256(
    Object.entries(hashes)
      .map(([key, hash]) => `${key}=${hash}`)
      .sort()
      .join("\n"),
  );
}

const SECTIONS = ["A", "B", "C", "D"] as const;
type SectionName = (typeof SECTIONS)[number];

interface Computed {
  hashes: Record<string, string>;
  /** What each key exercised, for the notes file only. */
  tags: Record<string, string[]>;
  /** The text of the first entries of the section, for the notes file only: what a hash is made of. */
  samples: Record<string, string>;
  /** What a key's entry says besides its hash, for the notes file (section C: the reply's note, and the hash of everything else) and, for section
   *  C's reply words of art-daddy/backlog#609, the describe of what they moved. */
  extras: Record<string, Record<string, unknown>>;
}
interface Digest {
  hash: string;
  text: string;
  tags: string[];
  extra?: Record<string, unknown>;
}
const computed: Partial<Record<SectionName, Computed>> = {};
const emptyComputed = (): Computed => ({ hashes: {}, tags: {}, samples: {}, extras: {} });
const digest = (value: unknown, tags: string[], extra?: Record<string, unknown>): Digest => {
  const text = stable(value);
  return { hash: sha256(text), text, tags, ...(extra ? { extra } : {}) };
};
function collect(result: Computed, key: string, one: Digest): void {
  result.hashes[key] = one.hash;
  result.tags[key] = one.tags;
  if (one.extra) result.extras[key] = one.extra;
  if (Object.keys(result.samples).length < 3) result.samples[key] = one.text.slice(0, 40_000);
}

interface Fixture {
  format: number;
  /** Only the fixtures printed after a rule changed have these two: what it is and the fixture it comes from. */
  about?: string;
  derivedFrom?: { file: string; combined: string };
  /** Only the fixture printed after an assistant stopped being told a guessed time has this: the keys whose reply carried a guess in the fixture before it. */
  reachedKeys?: string[];
  sections: Record<string, { count: number }>;
  combined: string;
  hashes: Record<string, string>;
}

function readFixture(file: string): Fixture {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error(
      `${file} is missing: the fixture is made once, in print mode, on the untouched tree`,
    );
  }
  return JSON.parse(text.replace(/\r\n/g, "\n")) as Fixture;
}

/** What the four sections compared with before the watermark was made once (FOUR FIXTURES in the header): the two changes made side by side from
 *  the slices fixture, each key's hash from the fixture of the change that moved it (fix 2's one pass, fix 4's joined spans), else the slices
 *  fixture's. Made from the three files as they are; the base fixture is that tree printed, and is checked to be it. A key that both changes moved
 *  would need a fixture of its own, and stops the guard here. */
let current: Fixture | undefined;
function currentFixture(): Fixture {
  if (current) return current;
  const slices = readFixture(SLICES_FIXTURE);
  const sides = [ONEPASS_FIXTURE, SPANS_FIXTURE].map((file) => ({
    file,
    fixture: readFixture(file),
  }));
  const hashes: Record<string, string> = {};
  for (const [key, hash] of Object.entries(slices.hashes)) {
    const moved = sides.filter((side) => side.fixture.hashes[key] !== hash);
    if (moved.length > 1)
      throw new Error(
        `${key} moved in both ${moved.map((side) => side.file).join(" and ")}: the two changes together need a fixture of their own`,
      );
    hashes[key] = moved.length ? moved[0].fixture.hashes[key] : hash;
  }
  current = { format: 1, sections: slices.sections, combined: combinedOf(hashes), hashes };
  return current;
}

function expectSectionMatches(name: SectionName, now: Record<string, string>): void {
  const fixture = readFixture(FIXTURE).hashes;
  const then: Record<string, string> = {};
  for (const [key, hash] of Object.entries(fixture))
    if (key.startsWith(`${name}|`)) then[key] = hash;
  const keys = [...new Set([...Object.keys(then), ...Object.keys(now)])].sort();
  const differ = keys.filter((key) => then[key] !== now[key]);
  const missing = differ.filter((key) => now[key] === undefined).length;
  const extra = differ.filter((key) => then[key] === undefined).length;
  const shown = differ
    .slice(0, 10)
    .map(
      (key) =>
        `  ${key}\n    fixture ${then[key] ?? "(not in the fixture)"}\n    now     ${now[key] ?? "(not produced now)"}`,
    );
  expect(
    differ.length,
    `section ${name}: ${differ.length} of ${keys.length} keys differ from the fixture (${missing} no longer produced, ${extra} not in the fixture). The first ${shown.length}:\n${shown.join("\n")}`,
  ).toBe(0);
}

function writeNotes(): void {
  if (!NOTES_TO) return;
  const notes = Object.fromEntries(
    SECTIONS.flatMap((name) => (computed[name] ? [[name, notesOf(computed[name])]] : [])),
  );
  mkdirSync(dirname(NOTES_TO), { recursive: true });
  writeFileSync(NOTES_TO, `${JSON.stringify(notes, null, 1)}\n`, { encoding: "utf8" });
}

function finish(name: SectionName, result: Computed): void {
  computed[name] = result;
  // The notes are written as each section ends, so a section that fails does not take the others' notes with it.
  writeNotes();
  if (!PRINT_TO) expectSectionMatches(name, result.hashes);
}

function notesOf(result: Computed) {
  const tagCounts: Record<string, number> = {};
  for (const tags of Object.values(result.tags))
    for (const tag of tags) tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
  const sorted = Object.fromEntries(Object.entries(tagCounts).sort(([a], [b]) => (a < b ? -1 : 1)));
  return {
    entries: Object.keys(result.hashes).length,
    distinct: new Set(Object.values(result.hashes)).size,
    tags: sorted,
    samples: result.samples,
    keys: result.tags,
    hashes: result.hashes,
    ...(Object.keys(result.extras).length ? { extras: result.extras } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The tables: canvases, project shapes, option sets (all fresh objects each time, built by functions)
// ---------------------------------------------------------------------------------------------------------------------

interface Canvas {
  w: number;
  h: number;
  fps: number;
}
const CANVASES: readonly Canvas[] = [
  { w: 1920, h: 1080, fps: 30 },
  { w: 1080, h: 1920, fps: 30 },
  { w: 3840, h: 2160, fps: 30 },
  { w: 3840, h: 2160, fps: 60 },
  { w: 1366, h: 768, fps: 30 },
  { w: 1280, h: 720, fps: 60 },
  { w: 854, h: 480, fps: 24 },
  { w: 2560, h: 1440, fps: 50 },
  { w: 640, h: 360, fps: 25 },
  { w: 1001, h: 563, fps: 30 },
  { w: 1081, h: 1921, fps: 30 },
  { w: 7680, h: 4320, fps: 30 },
];
const canvasId = (c: Canvas): string => `${c.w}x${c.h}@${c.fps}`;
/** A canvas whose width or height is odd: the render composites it at the next even size (exportOptions.ts `compositeSize`), the picture the
 *  Export dialog reads since art-daddy/backlog#521. */
const oddCanvas = (c: Canvas): boolean => c.w % 2 === 1 || c.h % 2 === 1;
const canvasOf = (c: Canvas) => ({ width: c.w, height: c.h, fps: c.fps });
const [HD30, VERTICAL30, UHD30, UHD60] = CANVASES;

type Shape =
  | "av"
  | "dense"
  | "overlay"
  | "text"
  | "kenburns"
  | "stills"
  | "many"
  | "big2"
  | "longargs"
  | "minutes";
const SHAPES: readonly Shape[] = [
  "av",
  "dense",
  "overlay",
  "text",
  "kenburns",
  "stills",
  "many",
  "big2",
  "longargs",
  "minutes",
];
/** The 8K canvas is built only with the shapes that stay cheap. */
const CHEAP_FOR_8K: readonly Shape[] = ["av", "dense", "overlay", "kenburns", "big2"];

const vtrack = (id: string, z: number, clips: Clip[]): Track => ({ id, kind: "video", z, clips });
const vclip = (
  id: string,
  ref: string,
  from: number,
  to: number,
  extra: Partial<Clip> = {},
): Clip => ({
  id,
  kind: "video",
  media_ref: ref,
  source_in: 0,
  source_out: to - from,
  timeline_in: from,
  timeline_out: to,
  ...extra,
});

/** The golden's dense timeline (golden.export.test.ts): rotation, opacity, crop, fades and both forms of volume, in frames. */
function denseTimeline(c: Canvas): Timeline {
  return {
    units: "frames",
    canvas: canvasOf(c),
    tracks: [
      {
        id: "v1",
        kind: "video",
        z: 0,
        clips: [
          {
            id: "c1",
            kind: "video",
            media_ref: "/a.mp4",
            timeline_in: 0,
            timeline_out: 60,
            source_in: 0,
            source_out: 60,
            opacity: 0.8,
            rotate: 12,
            fade: { in: 6, out: 9 },
            transform: { position: { x: 0.4, y: 0.6 }, scale_x: 0.5, scale_y: 0.5 },
          },
          {
            id: "c2",
            kind: "video",
            media_ref: "/b.png",
            timeline_in: 60,
            timeline_out: 120,
            crop: { left: 0.1, right: 0.05, top: 0, bottom: 0 },
            opacity: [
              { t: 0, v: 0 },
              { t: 30, v: 1 },
            ],
            rotate: [
              { t: 0, v: 0 },
              { t: 30, v: 45 },
            ],
          },
        ],
      },
      {
        id: "a1",
        kind: "audio",
        z: 0,
        clips: [
          {
            id: "a-const",
            kind: "audio",
            media_ref: "/m.mp3",
            timeline_in: 0,
            timeline_out: 60,
            source_in: 0,
            source_out: 60,
            volume: 0.5,
            fade: { in: 3, out: 4 },
          },
          {
            id: "a-kf",
            kind: "audio",
            media_ref: "/n.mp3",
            timeline_in: 60,
            timeline_out: 150,
            source_in: 0,
            source_out: 90,
            volume: [
              { t: 0, v: 1 },
              { t: 45, v: 0.2 },
              { t: 90, v: 0.9 },
            ],
          },
        ],
      },
    ],
  } as unknown as Timeline;
}

/** A project of one of the ten shapes on a canvas, in seconds. A new object every call: the builder is not promised to leave its input alone. */
function timelineOf(shape: Shape, c: Canvas): Timeline {
  const canvas = canvasOf(c);
  switch (shape) {
    case "av":
      return {
        canvas,
        tracks: [
          vtrack("v1", 0, [vclip("c1", "/a.mp4", 0, 4)]),
          {
            id: "a1",
            kind: "audio",
            z: 0,
            clips: [
              {
                id: "a1c",
                kind: "audio",
                media_ref: "/m.mp3",
                source_in: 0,
                source_out: 4,
                timeline_in: 0,
                timeline_out: 4,
              },
            ],
          },
        ],
      } as Timeline;
    case "dense":
      return denseTimeline(c);
    case "overlay":
      return {
        canvas,
        tracks: [
          vtrack("v0", 0, [
            vclip("o1", "/a.mp4", 0, 2),
            vclip("o2", "/b.mp4", 2, 4, {
              source_out: 4,
              speed: 2,
              transition_in: { kind: "crossfade", duration: 0.5 },
            }),
          ]),
          vtrack("v1", 1, [
            vclip("o3", "/c.mp4", 0.5, 2.5, {
              opacity: 0.9,
              transform: { position: { x: 0.7, y: 0.7 }, scale: 0.3 },
            }),
          ]),
        ],
      } as Timeline;
    case "text":
      return {
        canvas,
        tracks: [
          vtrack("v0", 0, [vclip("t1", "/a.mp4", 0, 3)]),
          {
            id: "cap",
            kind: "text",
            z: 1,
            clips: [
              {
                id: "x1",
                kind: "text",
                text: "Lower third",
                timeline_in: 0,
                timeline_out: 1.5,
                style: { size: 64, color: "#ffffff", font: "Anton" },
                transform: { position: { x: 0.5, y: 0.85 } },
              },
              {
                id: "x2",
                kind: "text",
                text: "Second line",
                timeline_in: 1.5,
                timeline_out: 3,
                style: { size: 48, color: "#ffd400", font: "Poppins", bold: true },
                transform: { position: { x: 0.5, y: 0.15 } },
              },
            ],
          },
        ],
      } as Timeline;
    case "kenburns":
      return {
        canvas,
        tracks: [
          vtrack("v0", 0, [
            vclip("k1", "/p.jpg", 0, 3, {
              kind: "image",
              fit: "cover",
              transform: {
                position: {
                  x: [
                    { t: 0, v: 0.5 },
                    { t: 3, v: 0.55 },
                  ],
                  y: 0.5,
                },
                scale: [
                  { t: 0, v: 1 },
                  { t: 3, v: 1.3 },
                ],
              },
            }),
          ]),
        ],
      } as Timeline;
    case "stills":
      // A held picture, a picture that fades, and an animated one (a GIF is replayed, not held).
      return {
        canvas,
        tracks: [
          vtrack("v0", 0, [
            vclip("s1", "/p1.jpg", 0, 2, { kind: "image" }),
            vclip("s2", "/p2.png", 2, 4, {
              kind: "image",
              fit: "contain",
              opacity: 0.9,
              fade: { in: 9, out: 9 },
            }),
            vclip("s3", "/g.gif", 4, 6, { kind: "image" }),
          ]),
        ],
      } as Timeline;
    case "many":
      return {
        canvas,
        tracks: [
          vtrack(
            "v0",
            0,
            Array.from({ length: 33 }, (_v, i) =>
              vclip(`m${i}`, `/s${i}.mp4`, i * 0.5, (i + 1) * 0.5),
            ),
          ),
        ],
      } as Timeline;
    case "big2":
      return {
        canvas,
        tracks: [
          vtrack("bg", 0, [vclip("b1", "/bg.mp4", 0, 3)]),
          vtrack("fg", 1, [
            vclip("b2", "/fg.mp4", 0, 3, {
              transform: { position: { x: 0.5, y: 0.5 }, scale: 0.5 },
            }),
          ]),
        ],
      } as Timeline;
    case "longargs":
      // Twenty-eight sources (under the 32 that send an export to the streamed engine) whose paths are so long that the command, with
      // its graph already moved to a file, is over the command budget: the third way the planner leaves the single pass.
      return {
        canvas,
        tracks: [
          vtrack(
            "v0",
            0,
            Array.from({ length: 28 }, (_v, i) =>
              vclip(
                `l${i}`,
                `/media/${"deep-folder-name/".repeat(62)}clip-${i}.mp4`,
                i * 0.5,
                (i + 1) * 0.5,
              ),
            ),
          ),
        ],
      } as Timeline;
    case "minutes":
      // Over two minutes with sound: the streamed engine cuts it into parts of at most a minute and carries the sound as one mix.
      return {
        canvas,
        tracks: [
          vtrack("v1", 0, [vclip("c1", "/a.mp4", 0, 130)]),
          {
            id: "a1",
            kind: "audio",
            z: 0,
            clips: [
              {
                id: "a1c",
                kind: "audio",
                media_ref: "/m.mp3",
                source_in: 0,
                source_out: 130,
                timeline_in: 0,
                timeline_out: 130,
              },
            ],
          },
        ],
      } as Timeline;
  }
}

/** A small real project for the encoder choice: `layers` full-length clips of `secs` seconds on the canvas. */
function projectOf(c: Canvas, secs: number, layers: number): Timeline {
  return {
    canvas: canvasOf(c),
    tracks: Array.from({ length: layers }, (_v, z) =>
      vtrack(`v${z}`, z, [vclip(`p${z}`, `/p${z}.mp4`, 0, secs)]),
    ),
  } as Timeline;
}

/** A seeded generator (mulberry32): the same numbers on every machine. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, list: readonly T[]): T =>
  list[Math.floor(rand() * list.length)];
const fpsLabel = (fps: number | undefined): string => (fps === undefined ? "-" : String(fps));
const bit = (on: boolean): string => (on ? "1" : "0");

// ---- Section A: the command builder ----------------------------------------------------------------------------------

type LeanId = "-" | "plain" | "on" | "probed" | "mixed";
type BrandId = "-" | "wm" | "card" | "wmcard";
type ChoiceId = "-" | "amd" | "x264";

interface AOpt {
  res?: ExportResolution;
  q?: ExportQuality;
  fps?: number;
  eng?: ExportEngine;
  mode?: ExportMode;
  chip?: ChipMaker;
  faster?: true;
  rung?: Rung;
  lean: LeanId;
  brand: BrandId;
  choice: ChoiceId;
  preset?: string;
  max?: number;
  range?: readonly [number, number];
  qa?: 180;
}
interface ARow {
  key: string;
  canvas: Canvas;
  shape: Shape;
  opt: AOpt;
}

const RES_ALL: readonly (ExportResolution | undefined)[] = [
  undefined,
  "source",
  "2160p",
  "1440p",
  "1080p",
  "720p",
  "480p",
];
const Q_ALL: readonly (ExportQuality | undefined)[] = [undefined, "high", "medium", "low"];
const FPS_ALL: readonly (number | undefined)[] = [
  undefined,
  24,
  25,
  30,
  50,
  60,
  120,
  0,
  -5,
  29.97,
  NaN,
];
const ENG_ALL: readonly (ExportEngine | undefined)[] = [
  undefined,
  "file-sequence-v1",
  "partition-pipes-v1",
  "auto",
];
const MODE_ALL: readonly (ExportMode | undefined)[] = [undefined, "quality", "fast"];
const CHIP_ALL: readonly (ChipMaker | undefined)[] = [undefined, "amd", "nvidia", "intel"];
const FASTER_ALL: readonly (true | undefined)[] = [undefined, true];
const RUNG_ALL: readonly (Rung | undefined)[] = [undefined, 0, 1, 2];
const LEAN_ALL: readonly LeanId[] = ["-", "plain", "on", "probed", "mixed"];
const BRAND_ALL: readonly BrandId[] = ["-", "wm", "card", "wmcard"];

const ALL_LEAN = { zoom: true, fades: true, dip: true, stills: true, grade: true, decoders: true };
function leanOf(id: LeanId): LeanOptions | undefined {
  switch (id) {
    case "-":
      return undefined;
    case "plain":
      return { plain: true };
    case "on":
      return { ...ALL_LEAN };
    case "mixed":
      return { zoom: false, fades: true, dip: false, stills: true, grade: false, decoders: true };
    case "probed":
      return { ...ALL_LEAN, requests: [], spanAsks: [] };
  }
}
const BRANDS: Record<Exclude<BrandId, "-">, () => Branding> = {
  wm: () => ({ watermark: "/brand/watermark-16x9.png", endcard: null, endcardDuration: 0 }),
  card: () => ({ watermark: null, endcard: "/brand/endcard-16x9.mp4", endcardDuration: 2.5 }),
  wmcard: () => ({
    watermark: "/brand/watermark-16x9.png",
    endcard: "/brand/endcard-16x9.mp4",
    endcardDuration: 2.5,
  }),
};
// Cast, not annotated: the inputs of this guard are frozen, so a field a later change adds to one of these types must not force a change here.
const CHOICES: Record<Exclude<ChoiceId, "-">, () => ChoiceFacts> = {
  amd: () =>
    ({
      encoder: "amd",
      chip: "amd",
      reason: "person",
      shown: "fast",
      fullSeconds: 600,
      fastSeconds: 200,
      tests: [{ maker: "amd", sizeClass: "hd", result: "passed", ms: 1800, ssimMilli: 870 }],
      adapter: { maker: "amd", device: "15bf", driver: "32.0.1" },
    }) as ChoiceFacts,
  x264: () => ({ encoder: "x264", reason: "none", tests: [] }) as ChoiceFacts,
};

function aKey(canvas: Canvas, shape: Shape, o: AOpt): string {
  const axes = [
    `res=${o.res ?? "-"}`,
    `q=${o.q ?? "-"}`,
    `fps=${fpsLabel(o.fps)}`,
    `eng=${o.eng ?? "-"}`,
    `mode=${o.mode ?? "-"}`,
    `chip=${o.chip ?? "-"}`,
    `faster=${o.faster ? "1" : "-"}`,
    `rung=${o.rung ?? "-"}`,
    `lean=${o.lean}`,
    `brand=${o.brand}`,
  ];
  if (o.choice !== "-") axes.push(`choice=${o.choice}`);
  if (o.preset) axes.push(`preset=${o.preset}`);
  if (o.max !== undefined) axes.push(`max=${o.max}`);
  if (o.range) axes.push(`range=${o.range[0]}-${o.range[1]}`);
  if (o.qa) axes.push(`qa=${o.qa}`);
  return `A|${canvasId(canvas)}|${shape}|${axes.join(",")}`;
}

/** The options of a row, except `lean` (which is a fresh object per build, see `buildA`). */
function optionsOf(o: AOpt): ExportOptions {
  return {
    ...(o.eng !== undefined ? { engine: o.eng } : {}),
    ...(o.mode !== undefined ? { mode: o.mode } : {}),
    ...(o.chip !== undefined ? { chip: o.chip } : {}),
    ...(o.faster ? { faster: true } : {}),
    ...(o.choice !== "-" ? { choice: CHOICES[o.choice]() } : {}),
    ...(o.rung !== undefined ? { rung: o.rung } : {}),
    ...(o.res !== undefined ? { resolution: o.res } : {}),
    ...(o.q !== undefined ? { quality: o.q } : {}),
    ...(o.fps !== undefined ? { fps: o.fps } : {}),
    ...(o.brand !== "-" ? { branding: BRANDS[o.brand]() } : {}),
    ...(o.preset ? { preset: o.preset } : {}),
    ...(o.max !== undefined ? { maxDurationSec: o.max } : {}),
    ...(o.range ? { range: { from: o.range[0], to: o.range[1] } } : {}),
    ...(o.qa ? { __qaPieceSpanSeconds: o.qa } : {}),
  };
}

/** What ffmpeg would have answered about a zooming picture: invented, fixed numbers that make the lean paths that need an answer run. */
function pretendProbe(c: Canvas): LeanProbed {
  const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);
  const cover = Math.max((c.w * 1.3) / 4000, (c.h * 1.3) / 3000);
  return {
    fmt: "yuv420p",
    source: [4000, 3000],
    scaled: [even(4000 * cover), even(3000 * cover)],
    codec: "mjpeg",
    single: true,
  };
}

/** A row's plan as the export's async boundary builds it: a first build, then, for a `probed` row that asked something, a second build with
 *  the answers. Since fix 4 (art-daddy/backlog#474, joinSpans.ts) the boundary also answers which sources decode without see-through areas
 *  (`spanAsks`, here every one of them does); `spans: false` answers only the lean paths' own questions, as the boundary did before it.
 *  `dress` changes the row's project before it is built (the budget walk describes its sources); absent, the project is the row's. `extra`
 *  adds options to the row's own (a plan with the watermark read for every frame, as every plan drew it before the mark was made once). */
function buildA(
  row: ARow,
  how: {
    spans?: boolean;
    dress?: (timeline: Timeline) => Timeline;
    extra?: ExportOptions;
  } = {},
): RenderPlan {
  const spans = how.spans ?? true;
  const dress = how.dress ?? ((timeline: Timeline) => timeline);
  const make = (lean: LeanOptions | undefined): RenderPlan =>
    buildRenderCommand(dress(timelineOf(row.shape, row.canvas)), "/out.mp4", {
      ...optionsOf(row.opt),
      ...(how.extra ?? {}),
      ...(lean ? { lean } : {}),
    });
  const asked = leanOf(row.opt.lean);
  const first = make(asked);
  // What the async boundary of an export does: answer what the first build asked of ffmpeg, then build again.
  const requests = asked?.requests ?? [];
  const asks = spans ? (asked?.spanAsks ?? []) : [];
  if (row.opt.lean !== "probed" || requests.length + asks.length === 0) return first;
  const probed = new Map<string, LeanProbed>(
    requests.map((r) => [r.key, pretendProbe(row.canvas)]),
  );
  const opaque = new Map<string, boolean>(asks.map((path) => [path, true]));
  return make({
    ...ALL_LEAN,
    ...(probed.size ? { probed } : {}),
    ...(opaque.size ? { opaque } : {}),
  });
}

/** Whether the Automatic engine keeps this row's plan in one pass because the graphics chip encodes a picture above 2560 x 1440 (art-daddy/backlog#474,
 *  fix 2): read from the plan as built now and the row's own canvas, never from the builder's rule. */
function keptInOnePassByChip(row: ARow, plan: RenderPlan): boolean {
  return (
    row.opt.eng === "auto" &&
    plan.selection?.backend === "file-sequence-v1" &&
    plan.transport === undefined &&
    (plan.encoder ?? "").startsWith("chip-") &&
    exceedsFileSequencePicture({ width: row.canvas.w, height: row.canvas.h })
  );
}

/** A plan of section A as the builder made it before the chip's one pass: a plan the Automatic engine now keeps in one pass on the chip above 1440p
 *  was a streamed one then, and the streamed engine chosen by hand builds that command again (the same producers and final; only the record of the
 *  policy differs). The describes of the changes before it classify plans by this, so what they say stays true of the fixtures they compare. */
function buildBeforeOnePassOnChip(
  row: ARow,
  how: { spans?: boolean; extra?: ExportOptions } = {},
): RenderPlan {
  const plan = buildA(row, how);
  return keptInOnePassByChip(row, plan)
    ? buildA({ ...row, opt: { ...row.opt, eng: "partition-pipes-v1" } }, how)
    : plan;
}

/** The picture above which a streamed export is drawn within the memory a 16 GB PC gives it (art-daddy/backlog#599): exportOptions.ts
 *  `LARGE_PICTURE_PIXELS`, written out here so that the guard does not read the rule it checks. */
const LARGE_PICTURE = 4096 * 4096;

/** A plan as the builder made it before the bound on large pictures (art-daddy/backlog#599). Under it, the producers of a streamed export hand a
 *  picture above 4096 x 4096 (the canvas they draw, whatever size the final delivers) to the final raw where they wrote lossless ffv1, and the final
 *  of one that delivers such a picture runs x264 on one thread where it ran on two, looking at most 10 frames ahead where it looked as far as its
 *  preset does, recorded under the encoder of one thread. Undone from what the plan says, never from the builder's rule (no producer wrote raw
 *  frames before it), so that the describes of the changes before it compare what they compared; any other plan is returned as it is. */
function beforeTheBound(plan: RenderPlan): RenderPlan {
  if (plan.transport !== "partition-pipes-v1") return plan;
  const steps = plan.steps?.map((step) => {
    const codec = step.args.indexOf("-c:v");
    return codec >= 0 && step.args[codec + 1] === "rawvideo"
      ? { ...step, args: step.args.map((arg, at) => (at === codec + 1 ? "ffv1" : arg)) }
      : step;
  });
  if (plan.output.width * plan.output.height <= LARGE_PICTURE)
    return { ...plan, ...(steps ? { steps } : {}) };
  const args = [...plan.args];
  const codec = args.lastIndexOf("-c:v");
  if (args[codec + 1] === "libx264") {
    const threads = args.indexOf("-threads:v", codec);
    if (threads >= 0 && args[threads + 1] === "1") args[threads + 1] = "2";
    const lookahead = args.indexOf("-rc-lookahead", codec);
    if (lookahead >= 0) args.splice(lookahead, 2);
  }
  const twoThreads: Partial<Record<ExportEncoder, ExportEncoder>> = {
    "x264-crf": "x264-crf-threads2",
    "x264-fast": "x264-fast-threads2",
  };
  const encoder = plan.encoder && (twoThreads[plan.encoder] ?? plan.encoder);
  return { ...plan, args, ...(steps ? { steps } : {}), ...(encoder ? { encoder } : {}) };
}

/** A plan as the builder made it before art-daddy/backlog#596: the final x264 of a streamed export on one thread up to 1920 x 1080, on two above
 *  and on one again above 4096 x 4096 (the bound on large pictures; the counts a frugal build and the faster setting keep), under the encoder id that
 *  names them. Any other plan is as it is. The describes of the changes before it reverse their own change on top of this, so what they say stays
 *  true of the fixtures they compare. */
function withThreadsBefore(plan: RenderPlan): RenderPlan {
  const codec = plan.args.lastIndexOf("-c:v");
  if (plan.transport !== "partition-pipes-v1" || plan.args[codec + 1] !== "libx264") return plan;
  const at = plan.args.indexOf("-threads:v", codec);
  if (at < 0 || !plan.encoder) throw new Error("a streamed final x264 without its threads or id");
  const pixels = plan.output.width * plan.output.height;
  const before = pixels > 1920 * 1080 && pixels <= LARGE_PICTURE ? 2 : 1;
  const args = [...plan.args];
  args[at + 1] = String(before);
  const kind = plan.encoder.replace(/-threads\d$/, "");
  return { ...plan, args, encoder: `${kind}${before === 2 ? "-threads2" : ""}` as ExportEncoder };
}

/** What the builder adds to a zooming clip's lean mask since art-daddy/backlog#965 (art-daddy/artdaddy#250), each with what it was before: the picture
 *  also goes through a `split` to a `trim` of its first frame, which a `scale` reads to fit the mask to the picture's size; the merge takes the mask only
 *  while the picture has the size the mask was drawn for (`enable`); and the aperture `geq`, off while it has, cuts the aperture at any other size. Before
 *  it the mask went straight into `alphamerge`, whatever size the picture reached it at, and a clip on the mask had no aperture `geq`. */
const FITTED_MERGE: readonly (readonly [RegExp, string])[] = [
  [/,split=2\[leanpic(\d+)\]\[leanref\1\]/g, "[leanpic$1]"],
  [/;\[leanref(\d+)\]trim=end_frame=1\[leansize\1\]/g, ""],
  [/;\[leanmask(\d+)\]\[leansize\1\]scale=w=rw:h=rh\[leanfit\1\]/g, ""],
  [
    /\[leanpic(\d+)\]\[leanfit\1\]alphamerge=enable='eq\(w,\d+\)\*eq\(h,\d+\)'/g,
    "[leanpic$1][leanmask$1]alphamerge",
  ],
  [
    /,geq=lum='lum\(X,Y\)':cb='cb\(X,Y\)':cr='cr\(X,Y\)':a='alpha\(X,Y\)\*gte\(X,[^']*':enable='not\(eq\(w,\d+\)\*eq\(h,\d+\)\)'/g,
    "",
  ],
];

/** A plan as the builder made it before art-daddy/backlog#965: every lean mask merged as it was then (FITTED_MERGE), in every string of the plan
 *  (`mapStrings`: its arguments, its steps' arguments, its files' text, ...). Undone from the text of the plan's graphs, never from the builder's
 *  rule, so that the describes of the changes before it compare what they compared; a plan with no mask is returned as it is. A glowing zoom over
 *  grain or a custom effect, whose mask merges through a darken blend (art-daddy/backlog#867), kept the `geq` before: no text of the merge undoes
 *  that, so such a plan stops the guard here. */
function beforeTheFit<T>(plan: T): T {
  return mapStrings(plan, (text) => {
    if (text.includes("[leankeep"))
      throw new Error("a glowing zoom's darken merge (art-daddy/backlog#867) had no mask to undo");
    return FITTED_MERGE.reduce((out, [pattern, to]) => out.replace(pattern, to), text);
  }) as T;
}

/** The lean mask merges of a plan's graphs, each with the size it takes the mask at (null: a merge not gated by a size, as before art-daddy/backlog#965),
 *  and how many of those graphs fit a mask to the picture and cut the aperture off that size. */
function maskMergesOf(plan: RenderPlan): {
  gates: ({ width: number; height: number } | null)[];
  fitted: number;
  cut: { width: number; height: number }[];
} {
  const texts: string[] = [];
  mapStrings(plan, (text) => {
    texts.push(text);
    return text;
  });
  const gates: ({ width: number; height: number } | null)[] = [];
  const cut: { width: number; height: number }[] = [];
  let fitted = 0;
  for (const text of texts) {
    for (const merge of text.matchAll(
      /\[leanpic\d+\]\[lean(?:fit|mask)\d+\]alphamerge(?:=enable='eq\(w,(\d+)\)\*eq\(h,(\d+)\)')?/g,
    ))
      gates.push(merge[1] ? { width: Number(merge[1]), height: Number(merge[2]) } : null);
    fitted += (text.match(/\[leanmask\d+\]\[leansize\d+\]scale=w=rw:h=rh\[leanfit\d+\]/g) ?? [])
      .length;
    for (const off of text.matchAll(/:enable='not\(eq\(w,(\d+)\)\*eq\(h,(\d+)\)\)'/g))
      cut.push({ width: Number(off[1]), height: Number(off[2]) });
  }
  return { gates, fitted, cut };
}

function tagsOfPlan(plan: RenderPlan): string[] {
  const tags = [`backend:${plan.selection?.backend}`, `reason:${plan.selection?.reason}`];
  tags.push(`encoder:${plan.encoder}`);
  if (plan.steps?.length) tags.push("steps");
  if (plan.assFiles.length) tags.push("ass-files");
  if (plan.fonts.length) tags.push("fonts");
  if (plan.stillImages.length) tags.push("still-images");
  if (plan.lean?.ran.length) tags.push(`lean-ran:${plan.lean.ran.join("+")}`);
  if (plan.lean?.kept.length) tags.push(`lean-kept:${plan.lean.kept.join("+")}`);
  if (plan.audioMustSpanVideo) tags.push("end-card");
  if (plan.warnings.length) tags.push("warnings");
  if (plan.rung) tags.push(`rung:${plan.rung}`);
  if (plan.choice) tags.push("choice");
  return tags;
}

function runA(row: ARow): Digest {
  try {
    const plan = buildA(row);
    return digest(plan, tagsOfPlan(plan));
  } catch (error) {
    // A refusal is behaviour too: its message is what is pinned.
    return digest({ threw: error instanceof Error ? error.message : String(error) }, ["threw"]);
  }
}

const baseA = (): AOpt => ({ lean: "-", brand: "-", choice: "-" });
const withBase = (part: Partial<AOpt>): AOpt => ({ ...baseA(), ...part });

/** One change at a time from the baseline (nothing set). */
const A_VARIANTS: readonly AOpt[] = [
  ...RES_ALL.filter((v) => v !== undefined).map((res) => withBase({ res })),
  ...Q_ALL.filter((v) => v !== undefined).map((q) => withBase({ q })),
  ...FPS_ALL.filter((v) => v !== undefined).map((fps) => withBase({ fps })),
  ...ENG_ALL.filter((v) => v !== undefined).map((eng) => withBase({ eng })),
  ...MODE_ALL.filter((v) => v !== undefined).map((mode) => withBase({ mode })),
  ...CHIP_ALL.filter((v) => v !== undefined).map((chip) => withBase({ chip })),
  withBase({ faster: true }),
  ...RUNG_ALL.filter((v) => v !== undefined).map((rung) => withBase({ rung })),
  ...LEAN_ALL.filter((v) => v !== "-").map((lean) => withBase({ lean })),
  ...BRAND_ALL.filter((v) => v !== "-").map((brand) => withBase({ brand })),
  withBase({ choice: "amd" }),
  withBase({ choice: "x264" }),
  withBase({ preset: "ultrafast" }),
  withBase({ preset: "slow" }),
  withBase({ max: 1.5 }),
  withBase({ max: 0.5 }),
  withBase({ range: [15, 45] }),
  withBase({ range: [0, 30] }),
  withBase({ qa: 180 }),
];

function aRows(): ARow[] {
  const rows = new Map<string, ARow>();
  const add = (canvas: Canvas, shape: Shape, opt: AOpt): void => {
    const key = aKey(canvas, shape, opt);
    if (!rows.has(key)) rows.set(key, { key, canvas, shape, opt });
  };
  const combos: { canvas: Canvas; shape: Shape }[] = [];
  for (const canvas of CANVASES)
    for (const shape of SHAPES)
      if (canvas.w < 7680 || CHEAP_FOR_8K.includes(shape)) combos.push({ canvas, shape });

  // A1: every canvas and shape with the baseline and a window of the one-change variants (the windows rotate, so every variant is on many).
  combos.forEach(({ canvas, shape }, index) => {
    add(canvas, shape, baseA());
    const start = (index * 17) % A_VARIANTS.length;
    for (let step = 0; step < 14; step++)
      add(canvas, shape, A_VARIANTS[(start + step) % A_VARIANTS.length]);
  });

  // A2: resolution x quality x frame rate in full, on three projects (so every pair of the three axes is there).
  for (const [canvas, shape] of [
    [HD30, "dense"],
    [UHD60, "big2"],
    [VERTICAL30, "av"],
  ] as const)
    for (const res of RES_ALL)
      for (const q of Q_ALL)
        for (const fps of FPS_ALL) add(canvas, shape, withBase({ res, q, fps }));

  // A3: engine x mode x chip x faster in full, on three projects (every legal and illegal-looking pairing).
  for (const [canvas, shape] of [
    [HD30, "dense"],
    [UHD30, "big2"],
    [VERTICAL30, "text"],
  ] as const)
    for (const eng of ENG_ALL)
      for (const mode of MODE_ALL)
        for (const chip of CHIP_ALL)
          for (const faster of FASTER_ALL)
            add(canvas, shape, withBase({ eng, mode, chip, faster }));

  // A5: the QA piece-span knob, which only a streamed export of a project over a minute can show (the 130 second project cuts into
  // parts of a minute by default and of three minutes with the knob), crossed with the engine that streams.
  for (const canvas of CANVASES)
    if (canvas.w < 7680)
      for (const shape of ["minutes", "many"] as const)
        for (const eng of ["partition-pipes-v1", "auto"] as const)
          for (const qa of [undefined, 180] as const) add(canvas, shape, withBase({ eng, qa }));

  // A4: a seeded sample of everything crossed with everything.
  const rand = prng(SEED);
  for (let n = 0; n < 500; n++) {
    const { canvas, shape } = pick(rand, combos);
    add(canvas, shape, {
      res: pick(rand, RES_ALL),
      q: pick(rand, Q_ALL),
      fps: pick(rand, FPS_ALL),
      eng: pick(rand, ENG_ALL),
      mode: pick(rand, MODE_ALL),
      chip: pick(rand, CHIP_ALL),
      faster: pick(rand, FASTER_ALL),
      rung: pick(rand, RUNG_ALL),
      lean: pick(rand, LEAN_ALL),
      brand: pick(rand, BRAND_ALL),
      choice: rand() < 0.15 ? pick(rand, ["amd", "x264"] as const) : "-",
      preset: rand() < 0.1 ? pick(rand, ["ultrafast", "slow"]) : undefined,
      max: rand() < 0.1 ? pick(rand, [0.5, 1.5]) : undefined,
      range:
        rand() < 0.1
          ? pick(rand, [
              [15, 45],
              [0, 30],
            ] as const)
          : undefined,
      qa: rand() < 0.05 ? 180 : undefined,
    });
  }
  return [...rows.values()];
}

// ---- Sections B and D: the encoder choice ----------------------------------------------------------------------------

type Who = "menu" | "chat" | "mcp";
type ChipsId =
  "none" | "amd" | "nvidia" | "intel" | "all" | "amd-found" | "amd-real" | "amd-failed";
type HistoryId = "none" | "fastpc" | "slowpc" | "veryslow" | "slowchip" | "chipworse";
interface Flags {
  cd: boolean;
  fx: boolean;
  amd: boolean;
  nv: boolean;
  intel: boolean;
}
interface BOpt {
  canvas: Canvas;
  secs: number;
  layers: number;
  request: ModeRequest;
  kind: "deliverable" | "working";
  res?: ExportResolution;
  q?: ExportQuality;
  fps?: number;
  range?: readonly [number, number];
  max?: number;
  flags: Flags;
  chips: ChipsId;
  history: HistoryId;
  who: Who;
  row: boolean | null;
}
interface BRow {
  key: string;
  opt: BOpt;
}

const FLAG_NAMES: Record<keyof Flags, ExportFlagName> = {
  cd: "chip_default",
  fx: "faster_x264",
  amd: "chip_amd",
  nv: "chip_nvidia",
  intel: "chip_intel",
};
const ALL_ON: Flags = { cd: true, fx: true, amd: true, nv: true, intel: true };
const ALL_OFF: Flags = { cd: false, fx: false, amd: false, nv: false, intel: false };
const FLAG_SETS: readonly Flags[] = Array.from({ length: 32 }, (_v, n) => ({
  cd: (n & 1) === 0,
  fx: (n & 2) === 0,
  amd: (n & 4) === 0,
  nv: (n & 8) === 0,
  intel: (n & 16) === 0,
}));
const CHIPS_ALL: readonly ChipsId[] = [
  "none",
  "amd",
  "nvidia",
  "intel",
  "all",
  "amd-found",
  "amd-real",
  "amd-failed",
];
const HISTORY_ALL: readonly HistoryId[] = [
  "none",
  "fastpc",
  "slowpc",
  "veryslow",
  "slowchip",
  "chipworse",
];
const WHO_ALL: readonly Who[] = ["menu", "chat", "mcp"];
const ROW_ALL: readonly (boolean | null)[] = [null, true, false];
const SECS_ALL: readonly number[] = [20, 90, 900, 7200];
const REQUEST_ALL: readonly ModeRequest[] = ["auto", "full", "fast"];
/** The grid of the person's choices: every resolution, and fewer qualities and rates than section A (the rest are in the one-change rows). */
const B_RES = RES_ALL;
const B_QUALITY: readonly (ExportQuality | undefined)[] = [undefined, "high", "low"];
const B_FPS: readonly (number | undefined)[] = [undefined, 24, 60, 120, 0];

function bKey(prefix: "B" | "D", o: BOpt): string {
  const f = o.flags;
  const settings = [`res=${o.res ?? "-"}`, `q=${o.q ?? "-"}`, `fps=${fpsLabel(o.fps)}`];
  if (o.range) settings.push(`range=${o.range[0]}-${o.range[1]}`);
  if (o.max !== undefined) settings.push(`max=${o.max}`);
  return [
    prefix,
    canvasId(o.canvas),
    `${o.secs}s`,
    `L${o.layers}`,
    `req=${o.request},kind=${o.kind}`,
    settings.join(","),
    `cd=${bit(f.cd)},fx=${bit(f.fx)},amd=${bit(f.amd)},nv=${bit(f.nv)},in=${bit(f.intel)}`,
    `chips=${o.chips}`,
    `hist=${o.history}`,
    `who=${o.who},row=${o.row === null ? "-" : bit(o.row)}`,
  ].join("|");
}

const BASE_B: BOpt = {
  canvas: HD30,
  secs: 90,
  layers: 1,
  request: "auto",
  kind: "deliverable",
  flags: ALL_ON,
  chips: "amd",
  history: "none",
  who: "menu",
  row: null,
};
/** A project this PC has measured to take three times its length on the processor, and its length on a chip. */
const RICH_B: BOpt = { ...BASE_B, secs: 900, history: "slowchip" };
/** The same measurement with no chip: the faster setting's case. */
const NOCHIP_B: BOpt = { ...BASE_B, secs: 900, history: "slowpc", chips: "none" };

function bVariants(base: BOpt): BOpt[] {
  const out: BOpt[] = [];
  for (const canvas of CANVASES) out.push({ ...base, canvas });
  for (const secs of SECS_ALL) out.push({ ...base, secs });
  out.push({ ...base, layers: 6 });
  for (const request of REQUEST_ALL) out.push({ ...base, request });
  out.push({ ...base, kind: "working" });
  for (const res of RES_ALL) out.push({ ...base, res });
  for (const q of Q_ALL) out.push({ ...base, q });
  for (const fps of FPS_ALL) out.push({ ...base, fps });
  out.push({ ...base, range: [0, 1800] }, { ...base, max: 30 });
  for (const key of Object.keys(FLAG_NAMES) as (keyof Flags)[])
    out.push({ ...base, flags: { ...ALL_ON, [key]: false } });
  out.push({ ...base, flags: ALL_OFF });
  for (const chips of CHIPS_ALL) out.push({ ...base, chips });
  for (const history of HISTORY_ALL) out.push({ ...base, history });
  for (const who of WHO_ALL) out.push({ ...base, who });
  for (const row of ROW_ALL) out.push({ ...base, row });
  return out;
}

/** Every canvas at each length with one layer, and a stack of six layers on every canvas: the promise lines and the over-a-minute rule. */
function workloads(): { canvas: Canvas; secs: number; layers: number }[] {
  const out: { canvas: Canvas; secs: number; layers: number }[] = [];
  for (const canvas of CANVASES) for (const secs of SECS_ALL) out.push({ canvas, secs, layers: 1 });
  for (const canvas of CANVASES) out.push({ canvas, secs: 900, layers: 6 });
  return out;
}

/** The rows of section B (requests auto, full and fast) or of section D (the request "quick"). */
function bRows(section: "B" | "D"): BRow[] {
  const rows = new Map<string, BRow>();
  const quick = section === "D";
  const add = (opt: BOpt): void => {
    const o = quick ? { ...opt, request: "quick" as const } : opt;
    const key = bKey(section, o);
    if (!rows.has(key)) rows.set(key, { key, opt: o });
  };
  const requests: readonly ModeRequest[] = quick ? ["quick"] : REQUEST_ALL;
  const settingsGrid = (base: BOpt, asked: readonly ModeRequest[] = requests): void => {
    for (const res of B_RES)
      for (const q of B_QUALITY)
        for (const fps of B_FPS)
          for (const request of asked) add({ ...base, request, res, q, fps });
  };
  /** The settings grid on a 1080p and a 4K project in full, and on three more (a 4K project at 60 frames, a 1440p one, an 8K one)
   *  for one request: a setting that shrinks the picture can bring it inside a chip's limits, and one that does not shrink it changes nothing. */
  const settings = (): void => {
    settingsGrid(RICH_B);
    settingsGrid({ ...RICH_B, canvas: UHD30 });
    for (const canvas of [UHD60, CANVASES[7], CANVASES[11]])
      settingsGrid({ ...RICH_B, canvas }, [quick ? "quick" : "auto"]);
  };

  if (!quick) {
    // B1: one change at a time from three bases.
    for (const base of [BASE_B, RICH_B, NOCHIP_B]) for (const opt of bVariants(base)) add(opt);
    // B2: every state of the five switches with every chip situation and every request, where the choice is richest.
    for (const flags of FLAG_SETS)
      for (const chips of CHIPS_ALL)
        for (const request of REQUEST_ALL) add({ ...RICH_B, flags, chips, request });
    for (const flags of FLAG_SETS)
      for (const request of REQUEST_ALL) add({ ...NOCHIP_B, flags, request });
    // B3: every project at every length with every kind of measurement and every request.
    for (const { canvas, secs, layers } of workloads())
      for (const history of HISTORY_ALL)
        for (const request of REQUEST_ALL)
          add({ ...BASE_B, canvas, secs, layers, history, request });
    // B4: the person's settings.
    settings();
    // B5: who asked, what the dialog showed, which request, what kind of render.
    for (const who of WHO_ALL)
      for (const row of ROW_ALL)
        for (const request of REQUEST_ALL)
          for (const kind of ["deliverable", "working"] as const)
            add({ ...RICH_B, who, row, request, kind });
  } else {
    // D1: one change at a time from three bases (the request is quick in every one).
    for (const base of [BASE_B, RICH_B, NOCHIP_B]) for (const opt of bVariants(base)) add(opt);
    // D2 and D3: every state of the switches with every chip situation.
    for (const flags of FLAG_SETS) for (const chips of CHIPS_ALL) add({ ...RICH_B, flags, chips });
    for (const flags of FLAG_SETS)
      for (const chips of ["none", "amd"] as const) add({ ...BASE_B, flags, chips });
    // D4: every project and length, with no chip, an AMD chip and all three.
    for (const { canvas, secs, layers } of workloads())
      for (const chips of ["none", "amd", "all"] as const)
        add({ ...BASE_B, canvas, secs, layers, chips });
    // D5: who asked and what the dialog showed.
    for (const who of WHO_ALL)
      for (const row of ROW_ALL)
        for (const kind of ["deliverable", "working"] as const)
          for (const chips of ["none", "amd"] as const) add({ ...RICH_B, who, row, kind, chips });
    // D6: the person's settings.
    settings();
    // D7: every kind of measurement, with and without a chip.
    for (const history of HISTORY_ALL)
      for (const chips of ["none", "amd"] as const) add({ ...NOCHIP_B, history, chips });
  }

  // The seeded sample of everything crossed with everything.
  const rand = prng(quick ? SEED + 1 : SEED + 2);
  const sample = workloads();
  for (let n = 0; n < (quick ? 100 : 300); n++) {
    const { canvas, secs, layers } = pick(rand, sample);
    add({
      canvas,
      secs,
      layers,
      request: pick(rand, requests),
      kind: rand() < 0.85 ? "deliverable" : "working",
      res: pick(rand, RES_ALL),
      q: pick(rand, Q_ALL),
      fps: pick(rand, FPS_ALL),
      flags: pick(rand, FLAG_SETS),
      chips: pick(rand, CHIPS_ALL),
      history: pick(rand, HISTORY_ALL),
      who: pick(rand, WHO_ALL),
      row: pick(rand, ROW_ALL),
    });
  }
  return [...rows.values()];
}

// What this PC has measured, built from plain numbers (not from the code under test): each sample is a 60 second export of the
// project's size, so a longer project scales it.
function sampleOf(
  c: Canvas,
  layers: number,
  engine: ExportEngine,
  encoder: ExportEncoder,
  ratio: number,
): ExportCalibration {
  return {
    workload: {
      width: c.w,
      height: c.h,
      fps: c.fps,
      durationSeconds: 60,
      visualClips: layers,
      captionClips: 0,
      audioClips: 0,
      peakVisualLayers: layers,
      peakMediaLayers: layers,
    },
    output: { width: c.w, height: c.h, fps: c.fps },
    quality: "medium",
    engine,
    encoder,
    // The speed revision of 0.28.0: a measurement of another revision speaks for nothing.
    revision: 2,
    elapsedSeconds: 60 * ratio,
    finalBytes: 50_000_000,
    memoryBytes: 1_000_000_000,
    temporaryBytes: 0,
  } as ExportCalibration;
}
const RATIOS: Record<HistoryId, { cpu?: number; chip?: number }> = {
  none: {},
  fastpc: { cpu: 0.3 },
  slowpc: { cpu: 3 },
  veryslow: { cpu: 8 },
  slowchip: { cpu: 3, chip: 1 },
  chipworse: { cpu: 1, chip: 1 },
};
function calibrationsOf(history: HistoryId, c: Canvas, layers: number): ExportCalibration[] {
  const { cpu, chip } = RATIOS[history];
  const out: ExportCalibration[] = [];
  for (const engine of ["file-sequence-v1", "partition-pipes-v1"] as const) {
    if (cpu !== undefined)
      for (const encoder of ["x264-crf", "x264-crf-threads2"] as const)
        out.push(sampleOf(c, layers, engine, encoder, cpu));
    if (chip !== undefined)
      for (const encoder of ["chip-amd", "chip-nvidia", "chip-intel"] as const)
        out.push(sampleOf(c, layers, engine, encoder, chip));
  }
  return out;
}

// The chip lookup the decision makes, answered by the test: which makers this PC has, and what the lookup would tell the export.
const MAKER_FLAG: Record<ChipMaker, ExportFlagName> = {
  amd: "chip_amd",
  nvidia: "chip_nvidia",
  intel: "chip_intel",
  apple: "chip_apple",
};
const PRESENT: Record<ChipsId, readonly ChipMaker[]> = {
  none: [],
  amd: ["amd"],
  nvidia: ["nvidia"],
  intel: ["intel"],
  all: ["amd", "nvidia", "intel"],
  "amd-found": ["amd"],
  "amd-real": ["amd"],
  "amd-failed": [],
};
let chipsNow: ChipsId = "none";
let lookupLog: [string, boolean][] = [];

const verdictOf = (maker: ChipMaker, sizeClass: SizeClass) =>
  ({
    maker,
    adapter: { maker, device: `device-${maker}`, driver: "1.0" },
    sizeClass,
    ok: true,
    result: "passed",
    ssimMilli: 870,
    ms: 1800,
  }) as ChipVerdict;
const eventOf = (
  maker: ChipMaker,
  sizeClass: SizeClass,
  result: ChipTestEvent["result"] = "passed",
  ms = 1800,
) => ({ maker, sizeClass, result, ms, ssimMilli: result === "passed" ? 870 : 0 }) as ChipTestEvent;

chipFake.lookup = async (sizeClass, options): Promise<ChipLookup> => {
  const size = sizeClass as SizeClass;
  lookupLog.push([size, options.allowRun]);
  if (chipsNow === "amd-failed")
    return { chip: null, events: [eventOf("amd", size, "encode_failed", 900)] };
  // The real lookup skips a maker whose switch is off, and takes the first of the rest in order of preference.
  const maker = CHIP_PREFERENCE.find(
    (candidate) => PRESENT[chipsNow].includes(candidate) && exportFlag(MAKER_FLAG[candidate]),
  );
  if (!maker) return { chip: null, events: [] };
  return {
    chip: verdictOf(maker, size),
    events: chipsNow === "amd-found" ? [eventOf(maker, size)] : [],
  };
};
chipFake.take = () => (chipsNow === "amd-real" ? [eventOf("amd", "hd", "passed", 2100)] : []);

const CONTEXTS: Record<Who, () => ClientToolContext> = {
  menu: () => ({ surface: "app" }) as unknown as ClientToolContext,
  chat: () =>
    ({
      surface: "app",
      origin: { chatSessionId: "c", branchId: 0, executionId: 1 },
    }) as unknown as ClientToolContext,
  mcp: () => ({ surface: "mcp" }) as unknown as ClientToolContext,
};

function applyFlags(flags: Flags): void {
  for (const key of Object.keys(FLAG_NAMES) as (keyof Flags)[])
    __setExportFlag(FLAG_NAMES[key], flags[key]);
}

/** `calibrate` changes this PC's measurements before the choice reads them (the describe of the threads records the old counts' runs under the new
 *  id as well); absent, they are the row's. */
async function runB(
  row: BRow,
  calibrate: (samples: ExportCalibration[]) => ExportCalibration[] = (samples) => samples,
): Promise<Digest> {
  const o = row.opt;
  applyFlags(o.flags);
  chipsNow = o.chips;
  lookupLog = [];
  useExportJob.setState({
    calibrations: calibrate(calibrationsOf(o.history, o.canvas, o.layers)),
    modeRowOnScreen: o.row,
  });
  const options: ExportOptions = {
    ...(o.res !== undefined ? { resolution: o.res } : {}),
    ...(o.q !== undefined ? { quality: o.q } : {}),
    ...(o.fps !== undefined ? { fps: o.fps } : {}),
    ...(o.range ? { range: { from: o.range[0], to: o.range[1] } } : {}),
    ...(o.max !== undefined ? { maxDurationSec: o.max } : {}),
  };
  let out: unknown;
  try {
    out = await encoderOptions(
      CONTEXTS[o.who](),
      { seconds: projectOf(o.canvas, o.secs, o.layers), request: o.request },
      options,
      o.kind,
    );
  } catch (error) {
    out = { threw: error instanceof Error ? error.message : String(error) };
  }
  const answer = out as Any;
  const tags = [`who:${o.who}`, `lookups:${lookupLog.length}`];
  if (answer?.threw !== undefined) tags.push("threw");
  if (answer?.choice) {
    tags.push(`encoder:${answer.choice.encoder}`, `reason:${answer.choice.reason}`);
    if (answer.choice.shown) tags.push(`shown:${answer.choice.shown}`);
    if (answer.choice.tests?.length) tags.push("tests");
  } else tags.push("no-choice");
  if (answer?.mode) tags.push(`mode:${answer.mode}`);
  if (answer?.chip) tags.push(`chip:${answer.chip}`);
  if (answer?.faster) tags.push("faster");
  // The answer and the chip lookups made for it: a chip tested for a request that did not ask for one is a change too.
  return digest({ out, lookups: lookupLog }, tags);
}

async function computeB(section: "B" | "D", rows: BRow[]): Promise<Computed> {
  const result = emptyComputed();
  for (const row of rows) collect(result, row.key, await runB(row));
  expect(Object.keys(result.hashes)).toHaveLength(rows.length);
  expect(section === "D" || rows.every((row) => row.opt.request !== "quick")).toBe(true);
  return result;
}

// ---- Section C: the real export tool ---------------------------------------------------------------------------------

type Caller = "menu" | "menu-quality" | "menu-fast" | "chat" | "mcp";
const CALLERS: readonly Caller[] = ["menu", "menu-quality", "menu-fast", "chat", "mcp"];
const C_ARGS = {
  none: {},
  r720: { resolution: "720p" },
  "r1080-f30-qlow": { resolution: "1080p", fps: 30, quality: "low" },
  f24: { fps: 24 },
  qhigh: { quality: "high" },
  r2160: { resolution: "2160p" },
  rsource: { resolution: "source" },
};
type CArgs = keyof typeof C_ARGS;
const C_ARGS_ALL = Object.keys(C_ARGS) as CArgs[];
const C_CANVASES: readonly Canvas[] = [HD30, VERTICAL30, UHD60, CANVASES[4], CANVASES[11]];
const C_ENGINES: readonly ExportEngine[] = ["file-sequence-v1", "partition-pipes-v1", "auto"];
interface COpt {
  canvas: Canvas;
  args: CArgs;
  caller: Caller;
  chip: "none" | "amd";
  engine: ExportEngine;
  history: "none" | "slow";
}
interface CRow {
  key: string;
  opt: COpt;
}
const cKey = (o: COpt): string =>
  `C|${canvasId(o.canvas)}|args=${o.args}|who=${o.caller}|chip=${o.chip}|eng=${o.engine}|hist=${o.history}`;

/** The whole product of the tool's axes: every call's arguments, from every door, with and without a chip and a long measurement, under
 *  every engine setting, on five canvases (the 8K one is where asking for 2160p changes the picture). */
function cRows(): CRow[] {
  const rows: CRow[] = [];
  for (const canvas of C_CANVASES)
    for (const args of C_ARGS_ALL)
      for (const caller of CALLERS)
        for (const chip of ["none", "amd"] as const)
          for (const engine of C_ENGINES)
            for (const history of ["none", "slow"] as const) {
              const opt: COpt = { canvas, args, caller, chip, engine, history };
              rows.push({ key: cKey(opt), opt });
            }
  return rows;
}

const ORIGIN: MutationOrigin = { chatSessionId: "c", branchId: 0, executionId: 1 };
function callerContext(
  base: ClientToolContext,
  signal: AbortSignal,
  caller: Caller,
): ClientToolContext {
  if (caller === "chat") return agentToolContext({ ...base, surface: "app" }, signal, ORIGIN);
  if (caller === "mcp") return agentToolContext({ ...base, surface: "mcp" }, signal);
  const exportMode: ExportMode | undefined =
    caller === "menu-quality" ? "quality" : caller === "menu-fast" ? "fast" : undefined;
  return {
    ...agentToolContext({ ...base, surface: "app" }, signal),
    ...(exportMode ? { exportMode } : {}),
  };
}

/** Every string in a value, changed by `change`; numbers, booleans and the shape stay as they are. */
function mapStrings(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, change));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        mapStrings(item, change),
      ]),
    );
  return value;
}

async function until(done: () => boolean): Promise<void> {
  for (let tick = 0; tick < 1000 && !done(); tick++)
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  if (!done()) throw new Error("the export was never handed to the app process");
}

/** `calibrate` as runB's. */
async function runC(
  row: CRow,
  calibrate: (samples: ExportCalibration[]) => ExportCalibration[] = (samples) => samples,
): Promise<Digest> {
  const o = row.opt;
  const t = await setupExport();
  try {
    const set = await setCanvasTool(
      { width: o.canvas.w, height: o.canvas.h, fps: o.canvas.fps },
      { store: t.store, runner: t.nextPage().runner },
    );
    if (set.ok === false) throw new Error(`the canvas was not set: ${JSON.stringify(set)}`);
    chipsNow = o.chip === "amd" ? "amd-found" : "none";
    lookupLog = [];
    useExportJob.setState({
      calibrations: calibrate(
        calibrationsOf(o.history === "slow" ? "slowchip" : "none", o.canvas, 1),
      ),
    });
    useExportJob.getState().setEngine(o.engine);
    const base: ClientToolContext = { store: t.store, runner: t.nextPage().runner };
    const ctx = callerContext(base, new AbortController().signal, o.caller);
    const reply = (await exportTool({ ...C_ARGS[o.args] }, ctx)) as Any;
    if (reply.ok !== false) await until(() => t.jobs.submitted.length > 0);
    const spec = t.jobs.submitted[0];
    const jobId = String(spec?.id ?? reply.job_id ?? "");
    const scrub = (value: unknown): unknown =>
      mapStrings(value, (text) => {
        const named = jobId ? text.split(jobId).join("JOB") : text;
        // The staging file's name carries a random part.
        return named.replace(/\.[a-z0-9]{1,6}\.partial/g, ".X.partial");
      });
    const plan = (spec?.meta.plan ?? {}) as Any;
    const telemetry = (spec?.meta.telemetry ?? {}) as Any;
    // art-daddy/backlog#1100: every input the graph draws the clip from keeps it when the file's picture size changes partway, and no other input
    // gets that option (the clip's sound is read through an input of its own). Checked here, for every call of the table, and then taken out of
    // the hashed record (keptGraph.ts), so that the fixtures hold the rest byte for byte.
    for (const [index, command] of (spec ? [spec.args, ...(spec.steps ?? [])] : []).entries()) {
      const at = command.indexOf("-filter_complex");
      // A graph staged in a file is not on the command line: there the command keeps the graph for one of its reads of the clip.
      const graph = at < 0 ? null : command[at + 1];
      const reads: boolean[] = [];
      let input = -1;
      command.forEach((arg, i) => {
        if (arg !== "-i") return;
        input += 1;
        const options = command.slice(i > 0 ? command.lastIndexOf("-i", i - 1) + 1 : 0, i);
        const kept = options.includes("-reinit_filter:v");
        const clip = command[i + 1].endsWith("a.mp4");
        if (clip && graph === null) reads.push(kept);
        else
          expect(kept, `${row.key}: command ${index}, input ${input} ${command[i + 1]}`).toBe(
            clip && graph!.includes(`[${input}:v`),
          );
      });
      if (reads.length && command.includes("-c:v"))
        expect(reads, `${row.key}: command ${index} keeps its graph`).toContain(true);
    }
    const record = {
      reply: scrub({ ...reply }),
      submitted: spec
        ? scrub({
            program: spec.program,
            lane: spec.lane,
            args: withoutKeptGraph(spec.args),
            steps: withoutKeptGraph(spec.steps),
            plan: {
              contractVersion: plan.contractVersion,
              selection: plan.selection,
              transport: plan.transport,
              duration: plan.duration,
              output: plan.output,
              frame: plan.frame,
              stepDurations: plan.stepDurations,
              audioMustSpanVideo: plan.audioMustSpanVideo,
              audioExpected: plan.audioExpected,
              warnings: plan.warnings,
              sources: (plan.sources ?? []).map((source: Any) => source.path),
            },
            telemetry: {
              duration_s: telemetry.duration_s,
              width: telemetry.width,
              height: telemetry.height,
              fps: telemetry.fps,
              quality: telemetry.quality,
              visual_layers: telemetry.visual_layers,
              project_width: telemetry.project_width,
              project_height: telemetry.project_height,
              calibration: telemetry.calibration,
              choice: telemetry.choice,
              rung: telemetry.plan?.rung,
              max_rung: telemetry.plan?.max_rung,
              ladder: telemetry.plan?.ladder,
              basis: telemetry.plan?.basis,
              lean: telemetry.plan?.lean,
            },
            startedBy: spec.meta.startedBy,
          })
        : null,
      lookups: lookupLog,
    };
    const tags = [reply.ok === false ? "refused" : "ok", spec ? "submitted" : "not-submitted"];
    if (telemetry.choice)
      tags.push(`encoder:${telemetry.choice.encoder}`, `reason:${telemetry.choice.reason}`);
    if (plan.selection) tags.push(`backend:${plan.selection.backend}`);
    if (spec?.steps?.length) tags.push("steps");
    // For the notes file only: the reply's own note, and the hash of the whole record but for that note, so a diff can say that the note's words are all that moved.
    const { note, ...replyBesidesNote } = reply;
    const besides = hashOf({ ...record, reply: scrub({ ...replyBesidesNote }) });
    // For the describe of the reply's two words (art-daddy/backlog#609), and the notes: the hash of the record as the export tool made it before its reply
    // named the Export window's choice it runs as and the size of the file it makes, those two words, and the size of the file its command makes.
    const { mode, size, ...replyBeforeModeAndSize } = reply;
    const beforeModeAndSize = hashOf({ ...record, reply: scrub({ ...replyBeforeModeAndSize }) });
    const made = spec ? `${plan.output?.width}x${plan.output?.height}` : null;
    // The rule of the reply, checked for EVERY call of the table and not only against the fixture: an assistant is never told a guess, and is told a time exactly where the
    // admitted export's own expectation is one this PC measured. A refused call has no record and no note.
    expect(note ?? "", `${row.key}: the reply tells a guess`).not.toMatch(
      /rough guess|nothing like this/i,
    );
    const measured =
      listExportRecords().find((one) => one.job_id === jobId)?.expected?.guessed === false;
    expect(
      typeof note === "string" && /Expected:/.test(note),
      `${row.key}: the reply says a time that is not one this PC measured, or leaves out one that is`,
    ).toBe(measured);
    return digest(record, tags, {
      note: typeof note === "string" ? note : null,
      besides,
      beforeModeAndSize,
      mode: mode ?? null,
      size: size ?? null,
      made,
    });
  } finally {
    // End every job the case started, and leave nothing behind for the next one.
    for (const spec of t.jobs.submitted) cancelExport(spec.id);
    await Promise.all(t.jobs.submitted.map((spec) => whenExportEnds(spec.id)));
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    await resetTestDocuments();
    __resetExportQueue();
    __resetProjectJobs();
    __resetJobSupervisor();
    _resetAppCaches();
    __resetWorkGate();
    useExportJob.setState({ calibrations: [] });
    useExportJob.getState().setEngine("auto");
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The tests (the sections take their own, long timeout: a section is thousands of builds, not one)
// ---------------------------------------------------------------------------------------------------------------------

describe("the stable text a hash is made of", () => {
  it("does not care about the order of keys, and cares about everything else", () => {
    expect(stable({ b: 1, a: { d: [1, 2], c: undefined, e: "x" } })).toBe(
      '{"a":{"d":[1,2],"e":"x"},"b":1}',
    );
    expect(hashOf({ x: 1, y: [1, 2, 3], z: { q: "a", p: "b" } })).toBe(
      hashOf({ z: { p: "b", q: "a" }, y: [1, 2, 3], x: 1 }),
    );
    expect(hashOf({ y: [1, 2, 3] })).not.toBe(hashOf({ y: [1, 2, 4] }));
    expect(hashOf([1, 2])).not.toBe(hashOf([2, 1]));
    expect(hashOf({ a: 1 })).toBe(createHash("sha256").update('{"a":1}', "utf8").digest("hex"));
    expect(hashOf({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("drops what is undefined, and says NaN and the infinities as words, never as null", () => {
    expect(stable({ a: 1, b: undefined })).toBe(stable({ a: 1 }));
    expect(stable([NaN, Infinity, -Infinity])).toBe('["NaN","Infinity","-Infinity"]');
    expect(stable({ n: NaN })).not.toBe(stable({ n: null }));
    expect(stable({ n: 29.97, m: -5, z: 0 })).toBe('{"m":-5,"n":29.97,"z":0}');
  });

  it("refuses what JSON would lose without a word", () => {
    expect(() => stable({ m: new Map([[1, 2]]) })).toThrow(TypeError);
    expect(() => stable({ s: new Set([1]) })).toThrow(TypeError);
    expect(() => stable({ f: () => 1 })).toThrow(TypeError);
    expect(() => stable({ d: new Date(0) })).toThrow(TypeError);
  });

  it("makes the combined hash of the sorted lines, whatever order they were made in", () => {
    expect(combinedOf({ b: "2", a: "1" })).toBe(combinedOf({ a: "1", b: "2" }));
    expect(combinedOf({ a: "1", b: "2" })).toBe(sha256("a=1\nb=2"));
    expect(combinedOf({ a: "1", b: "2" })).not.toBe(combinedOf({ a: "1", b: "3" }));
  });
});

describe("the tables are as wide as the guard says", () => {
  it("section A has at least 2,000 entries, every canvas and shape, every axis value and every pair that matters", () => {
    const rows = aRows();
    expect(rows.length).toBeGreaterThanOrEqual(2000);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    expect(new Set(rows.map((row) => canvasId(row.canvas)))).toEqual(
      new Set(CANVASES.map(canvasId)),
    );
    expect(new Set(rows.map((row) => row.shape))).toEqual(new Set(SHAPES));
    for (const row of rows) if (row.canvas.w === 7680) expect(CHEAP_FOR_8K).toContain(row.shape);
    const seen = (read: (o: AOpt) => unknown): Set<string> =>
      new Set(rows.map((row) => stable([read(row.opt)])));
    expect(seen((o) => o.res).size).toBe(RES_ALL.length);
    expect(seen((o) => o.q).size).toBe(Q_ALL.length);
    expect(seen((o) => o.fps).size).toBe(FPS_ALL.length);
    expect(seen((o) => o.eng).size).toBe(ENG_ALL.length);
    expect(seen((o) => o.mode).size).toBe(MODE_ALL.length);
    expect(seen((o) => o.chip).size).toBe(CHIP_ALL.length);
    expect(seen((o) => o.faster).size).toBe(FASTER_ALL.length);
    expect(seen((o) => o.rung).size).toBe(RUNG_ALL.length);
    expect(seen((o) => o.lean).size).toBe(LEAN_ALL.length);
    expect(seen((o) => o.brand).size).toBe(BRAND_ALL.length);
    expect(seen((o) => [o.res, o.q]).size).toBe(RES_ALL.length * Q_ALL.length);
    expect(seen((o) => [o.res, o.fps]).size).toBe(RES_ALL.length * FPS_ALL.length);
    expect(seen((o) => [o.eng, o.mode]).size).toBe(ENG_ALL.length * MODE_ALL.length);
    expect(seen((o) => [o.mode, o.chip, o.faster]).size).toBe(
      MODE_ALL.length * CHIP_ALL.length * FASTER_ALL.length,
    );
    for (const variant of A_VARIANTS) {
      const key = (o: AOpt) => stable({ ...o });
      expect(rows.filter((row) => key(row.opt) === key(variant)).length).toBeGreaterThanOrEqual(10);
    }
  });

  it("section B has at least 1,500 entries and never asks for quick; section D has at least 100 and only does", () => {
    const b = bRows("B");
    const d = bRows("D");
    expect(b.length).toBeGreaterThanOrEqual(1500);
    expect(d.length).toBeGreaterThanOrEqual(100);
    expect(new Set([...b, ...d].map((row) => row.key)).size).toBe(b.length + d.length);
    expect(new Set(b.map((row) => row.opt.request))).toEqual(new Set(["auto", "full", "fast"]));
    expect(new Set(d.map((row) => row.opt.request))).toEqual(new Set(["quick"]));
    for (const rows of [b, d]) {
      expect(new Set(rows.map((row) => canvasId(row.opt.canvas)))).toEqual(
        new Set(CANVASES.map(canvasId)),
      );
      expect(new Set(rows.map((row) => row.opt.secs))).toEqual(new Set(SECS_ALL));
      expect(new Set(rows.map((row) => row.opt.chips))).toEqual(new Set(CHIPS_ALL));
      expect(new Set(rows.map((row) => row.opt.history))).toEqual(new Set(HISTORY_ALL));
      expect(new Set(rows.map((row) => row.opt.who))).toEqual(new Set(WHO_ALL));
      expect(new Set(rows.map((row) => row.opt.row))).toEqual(new Set(ROW_ALL));
      expect(new Set(rows.map((row) => row.opt.kind))).toEqual(new Set(["deliverable", "working"]));
      expect(
        new Set(
          rows.map(
            (row) =>
              bit(row.opt.flags.cd) +
              bit(row.opt.flags.fx) +
              bit(row.opt.flags.amd) +
              bit(row.opt.flags.nv) +
              bit(row.opt.flags.intel),
          ),
        ).size,
      ).toBe(32);
    }
  });

  it("section C is the whole product of its axes: every canvas, call, door, chip, engine setting and measurement (at least 80 entries)", () => {
    const rows = cRows();
    expect(rows.length).toBeGreaterThanOrEqual(80);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    expect(rows.length).toBe(
      C_CANVASES.length * C_ARGS_ALL.length * CALLERS.length * 2 * C_ENGINES.length * 2,
    );
    expect(new Set(rows.map((row) => row.opt.caller))).toEqual(new Set(CALLERS));
    expect(new Set(rows.map((row) => row.opt.args))).toEqual(new Set(C_ARGS_ALL));
    expect(new Set(rows.map((row) => row.opt.engine))).toEqual(new Set(C_ENGINES));
    expect(new Set(rows.map((row) => row.opt.chip))).toEqual(new Set(["none", "amd"]));
    expect(new Set(rows.map((row) => canvasId(row.opt.canvas)))).toEqual(
      new Set(C_CANVASES.map(canvasId)),
    );
  });
});

describe("the full-quality guard", () => {
  it("A: the command builder gives the same plan for every project and option set", () => {
    const result = emptyComputed();
    for (const row of aRows()) collect(result, row.key, runA(row));
    finish("A", result);
  }, 1_500_000);

  it("B: the encoder choice gives the same answer for every project, request, setting, switch, chip and measurement", async () => {
    finish("B", await computeB("B", bRows("B")));
  }, 1_500_000);

  it("C: the export tool hands the app process the same command and gives the same reply", async () => {
    const result = emptyComputed();
    for (const row of cRows()) collect(result, row.key, await runC(row));
    finish("C", result);
  }, 1_500_000);

  it("D: the request quick gives the encoder it gives today (the chip where one passed, else the faster setting)", async () => {
    finish("D", await computeB("D", bRows("D")));
  }, 1_500_000);

  it("is the whole fixture: no key more, none less, and the combined hashes are the pinned ones", () => {
    const parts = SECTIONS.map((name) => computed[name]);
    const all: Record<string, string> = {};
    for (const part of parts) Object.assign(all, part?.hashes ?? {});
    const complete = parts.every((part) => part !== undefined);

    if (PRINT_TO) {
      expect(complete, "print mode needs all four sections: do not filter the tests").toBe(true);
      const sorted: Record<string, string> = {};
      for (const key of Object.keys(all).sort()) sorted[key] = all[key];
      const counts = Object.fromEntries(
        SECTIONS.map((name) => [name, { count: Object.keys(computed[name]!.hashes).length }]),
      );
      const text = `${JSON.stringify({ format: 1, sections: counts, combined: combinedOf(all), hashes: sorted }, null, 1)}\n`;
      mkdirSync(dirname(PRINT_TO), { recursive: true });
      writeFileSync(PRINT_TO, text, { encoding: "utf8" });
      writeNotes();
      return;
    }

    const fixture = readFixture(FIXTURE);
    expect(fixture.format).toBe(1);
    for (const [key, hash] of Object.entries(fixture.hashes)) {
      expect(key, "a key of the fixture belongs to no section").toMatch(/^[ABCD]\|/);
      expect(hash, `the hash of ${key}`).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const name of SECTIONS) {
      const count = Object.keys(fixture.hashes).filter((key) => key.startsWith(`${name}|`)).length;
      expect(fixture.sections[name]?.count, `the fixture's own count of section ${name}`).toBe(
        count,
      );
    }
    expect(Object.keys(fixture.sections).sort()).toEqual([...SECTIONS]);
    expect(fixture.combined, "the fixture's combined hash is the hash of its own lines").toBe(
      combinedOf(fixture.hashes),
    );
    expect(fixture.combined, "the fixture is not the one pinned in this file").toBe(
      PINNED_COMBINED,
    );
    expect(fixture.derivedFrom, "the fixture is made from the pace fixture").toEqual({
      file: "exportFullGuard.pace.sha256.json",
      combined: PACE_COMBINED,
    });
    // The base fixture is the tree with the two changes made side by side from the slices fixture, printed: the two fixtures' hashes, as
    // `currentFixture` puts them together, key for key.
    const base = readFixture(BASE_FIXTURE);
    expect(base.combined, "the base fixture's combined hash is the hash of its own lines").toBe(
      combinedOf(base.hashes),
    );
    expect(base.combined, "the base fixture is not the one pinned in this file").toBe(
      BASE_COMBINED,
    );
    expect(base.hashes, "the base fixture is the two changes side by side").toEqual(
      currentFixture().hashes,
    );
    for (const [file, pinned] of [
      [ONEPASS_FIXTURE, ONEPASS_COMBINED],
      [SPANS_FIXTURE, SPANS_COMBINED],
    ] as const) {
      const side = readFixture(file);
      expect(side.format, file).toBe(1);
      expect(side.combined, `${file}: its combined hash is the hash of its own lines`).toBe(
        combinedOf(side.hashes),
      );
      expect(side.combined, `${file} is not the one pinned in this file`).toBe(pinned);
      expect(side.derivedFrom, `${file} is made from the slices fixture`).toEqual({
        file: "exportFullGuard.slices.sha256.json",
        combined: SLICES_COMBINED,
      });
      expect(Object.keys(side.hashes).sort(), `${file}: the slices fixture's keys`).toEqual(
        Object.keys(fixture.hashes).sort(),
      );
    }
    if (complete) expect(combinedOf(all)).toBe(PINNED_COMBINED);
  });

  it("does not depend on the hold on the estimate and the speed check: 300 entries of A and B are the same with it lifted", async () => {
    const aSample = aRows().filter((_row, index) => index % 20 === 0);
    const bSample = bRows("B").filter((_row, index) => index % 18 === 0);
    expect(aSample.length + bSample.length).toBeGreaterThanOrEqual(300);
    const read = async (held: boolean): Promise<Record<string, string>> => {
      __setHeldOffByBuild(held);
      const out: Record<string, string> = {};
      for (const row of aSample) out[row.key] = runA(row).hash;
      for (const row of bSample) out[row.key] = (await runB(row)).hash;
      return out;
    };
    const held = await read(true);
    const lifted = await read(false);
    const moved = Object.keys(held).filter((key) => held[key] !== lifted[key]);
    expect(
      moved,
      `lifting the hold on estimate_v2 and pc_check moved ${moved.length} of ${Object.keys(held).length} entries; the first: ${moved.slice(0, 10).join(" ; ")}`,
    ).toEqual([]);
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// What the change of rule moved: the 0.28.0 fixture against the one printed after it (both read from disk, nothing recomputed)
// ---------------------------------------------------------------------------------------------------------------------

const movedIn = (moved: string[], name: SectionName): string[] =>
  moved.filter((key) => key.startsWith(`${name}|`));
/** A field of a key's text: `req=auto`, `chips=amd`, `who=menu`, ... */
const field = (key: string, name: string): string | undefined =>
  key.match(new RegExp(`[|,]${name}=([^|,]*)`))?.[1];
/** A key's PC has a chip of a maker whose switch is on (`chips=` names what is installed, `amd=`, `nv=` and `in=` the switches). */
const chipUsable = (key: string): boolean => {
  const on: Record<ChipMaker, boolean> = {
    amd: field(key, "amd") === "1",
    nvidia: field(key, "nv") === "1",
    intel: field(key, "in") === "1",
    // The fixtures were printed before a Mac's chip existed: no key's PC has one.
    apple: false,
  };
  return PRESENT[field(key, "chips") as ChipsId].some((maker) => on[maker]);
};

/** How many keys of each section differ between the two fixtures. Every one is explained by the rule: a request that is not Full quality, on a PC with a usable
 *  chip (and, in section C, a Fast pick through the dialog whose Mode row now starts on Fast). A later change of the rule shows up as a change of these numbers. */
const MOVED_BY_THE_RULE: Record<SectionName, number> = { A: 0, B: 772, C: 621, D: 28 };

describe("what the change of rule moved: the 0.28.0 fixture against the one printed after it", () => {
  const both = (): { old: Fixture; now: Fixture; moved: string[] } => {
    const old = readFixture(OLD_FIXTURE);
    const now = readFixture(ALWAYS_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== old.hashes[key])
      .sort();
    return { old, now, moved };
  };

  it("keeps the 0.28.0 fixture as the record, and the new one names it as its origin", () => {
    const { old, now } = both();
    expect(combinedOf(old.hashes), "the old fixture's own lines").toBe(OLD_COMBINED);
    expect(old.combined).toBe(OLD_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.sha256.json",
      combined: OLD_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(/changed on purpose/);
  });

  it("has the same keys in both, and the command builder (section A) did not move in any of them", () => {
    const { old, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(old.hashes).sort());
    expect(movedIn(moved, "A")).toEqual([]);
  });

  it("moved as many keys in each section as the rule reaches", () => {
    const { moved } = both();
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_RULE,
    );
  });

  it("moved only keys the rule can reach: no PC without a usable chip, no working render, never the person's Full quality", () => {
    const { moved } = both();
    for (const key of [...movedIn(moved, "B"), ...movedIn(moved, "D")]) {
      expect(chipUsable(key), `${key} moved though no chip of its PC could be used`).toBe(true);
      expect(field(key, "req"), `${key}: Full quality is the processor, byte for byte`).not.toBe(
        "full",
      );
      expect(field(key, "kind"), `${key}: a working render never uses a chip`).toBe("deliverable");
    }
    for (const key of movedIn(moved, "C")) {
      expect(field(key, "chip"), `${key} moved though its PC has no chip`).toBe("amd");
      expect(field(key, "who"), `${key}: the person's Full quality is the processor`).not.toBe(
        "menu-quality",
      );
    }
  });

  it("moved a caller with no dialog only where the encoder itself can change, and Quick only through the dialog's Mode row", () => {
    const { moved } = both();
    for (const key of movedIn(moved, "B").filter((one) => field(one, "who") !== "menu")) {
      const encoderCanChange =
        (field(key, "req") === "auto" && field(key, "cd") === "1") || field(key, "req") === "fast";
      expect(
        encoderCanChange,
        `${key}: an unpinned request with the switch off keeps the processor`,
      ).toBe(true);
    }
    for (const key of movedIn(moved, "D"))
      expect(field(key, "who"), `${key}: the request quick keeps its encoder`).toBe("menu");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the third size class moved: the fixture before it against the one printed after it (both read from disk, nothing recomputed)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the fixture before the third size class and the one printed after it. Every one is a key whose
 *  delivered picture is in the new class: the chip lookup is made for it now (on any PC), and where a chip is usable its encoder and the Mode row
 *  change with it. A later change of the class shows up as a change of these numbers. */
const MOVED_BY_THE_CLASS: Record<SectionName, number> = { A: 0, B: 232, C: 192, D: 131 };

interface Picture {
  width: number;
  height: number;
  fps: number;
}
/** The picture a key delivers, from the key's own text (its canvas and the settings it names), through the app's one definition of the delivered picture. */
function pictureOf(key: string): Picture {
  const canvas = key.split("|")[1].match(/^(\d+)x(\d+)@(\d+)$/);
  if (!canvas) throw new Error(`${key} names no canvas`);
  const workload = { width: Number(canvas[1]), height: Number(canvas[2]), fps: Number(canvas[3]) };
  if (key.startsWith("C|"))
    return deliveredPicture(
      workload,
      C_ARGS[field(key, "args") as CArgs] as { resolution?: ExportResolution; fps?: number },
    );
  const res = field(key, "res");
  const fps = field(key, "fps");
  return deliveredPicture(workload, {
    resolution: res === "-" ? undefined : (res as ExportResolution),
    fps: fps === "-" ? undefined : Number(fps),
  });
}
/** A picture the third class holds and neither of the first two does, written out from the table of classes (1080p up to 60 frames a second is the first, 4K up to 30 the
 *  second, 4K up to 60 the third), not read from the code under test. */
const gainsAClass = (p: Picture): boolean => {
  const longSide = Math.max(p.width, p.height);
  const pixels = p.width * p.height;
  const inHd = longSide <= 1920 && pixels <= 1920 * 1080 && p.fps <= 60;
  const inUhd = longSide <= 3840 && pixels <= 3840 * 2160 && p.fps <= 30;
  const inUhd60 = longSide <= 3840 && pixels <= 3840 * 2160 && p.fps <= 60;
  return inUhd60 && !inHd && !inUhd;
};

describe("what the third size class moved: the fixture before it against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(ALWAYS_FIXTURE);
    const now = readFixture(UHD60_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the fixture before the class as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the earlier fixture's own lines").toBe(ALWAYS_COMBINED);
    expect(before.combined).toBe(ALWAYS_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.always.sha256.json",
      combined: ALWAYS_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(/third test class/);
  });

  it("has the same keys in both, and the command builder (section A) did not move in any of them", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    expect(movedIn(moved, "A")).toEqual([]);
  });

  it("moved as many keys in each section as the class reaches", () => {
    const { moved } = both();
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_CLASS,
    );
  });

  it("moved only keys whose delivered picture gained a class: nothing of a picture that already had one or has none, never the person's Full quality, no working render", () => {
    const { moved } = both();
    for (const key of moved)
      expect(gainsAClass(pictureOf(key)), `${key} moved though its picture gained no class`).toBe(
        true,
      );
    for (const key of [...movedIn(moved, "B"), ...movedIn(moved, "D")]) {
      expect(field(key, "req"), `${key}: Full quality is the processor`).not.toBe("full");
      expect(field(key, "kind"), `${key}: a working render never uses a chip`).toBe("deliverable");
    }
    for (const key of movedIn(moved, "C"))
      expect(field(key, "who"), `${key}: the person's Full quality is the processor`).not.toBe(
        "menu-quality",
      );
  });

  it("moved every key a lookup is made for: a deliverable export of a picture that gained a class, other than Full quality", () => {
    const { now, moved } = both();
    const movedSet = new Set(moved);
    const lookedUp = Object.keys(now.hashes).filter((key) => {
      if (key.startsWith("A|") || !gainsAClass(pictureOf(key))) return false;
      if (key.startsWith("C|")) return field(key, "who") !== "menu-quality";
      return field(key, "req") !== "full" && field(key, "kind") === "deliverable";
    });
    expect(lookedUp.length).toBeGreaterThan(0);
    expect(lookedUp.filter((key) => !movedSet.has(key))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the rule for a guessed time moved: the fixture before it against the one printed after it (both read from disk, nothing recomputed)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the fixture before an assistant stopped being told a guessed time and the one printed after it. Only the export tool's
 *  reply says a time, so only section C moves: the keys whose reply carried a guess, which the new fixture lists (`reachedKeys`). A later change of the rule shows up as
 *  a change of these numbers. */
const MOVED_BY_THE_NO_GUESS_RULE: Record<SectionName, number> = { A: 0, B: 0, C: 1824, D: 0 };

describe("what the rule for a guessed time moved: the fixture before it against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(UHD60_FIXTURE);
    const now = readFixture(NOGUESS_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };
  const calls = (now: Fixture): string[] =>
    Object.keys(now.hashes).filter((key) => key.startsWith("C|"));

  it("keeps the fixture before the rule as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the earlier fixture's own lines").toBe(UHD60_COMBINED);
    expect(before.combined).toBe(UHD60_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.uhd60.sha256.json",
      combined: UHD60_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /stopped being told a time the app marks as a guess/,
    );
  });

  it("has the same keys in both, and only the export tool's reply (section C) moved", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["A", "B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
  });

  it("moved as many keys in each section as the rule reaches", () => {
    const { moved } = both();
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_NO_GUESS_RULE,
    );
  });

  it("moved exactly the keys whose reply carried a guessed expectation, which the new fixture lists, and no other", () => {
    const { now, moved } = both();
    expect(now.reachedKeys, "the new fixture lists the keys the rule reached").toBeDefined();
    expect(moved).toEqual([...now.reachedKeys!].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every call with nothing measured on its PC, and none that a measurement of this PC speaks for", () => {
    const { now, moved } = both();
    const movedSet = new Set(moved);
    // With nothing measured, the time of an admitted export is a guess from its size: its reply carried one, whoever asked and whatever the picture.
    const unmeasured = calls(now).filter((key) => field(key, "hist") === "none");
    expect(unmeasured.length).toBeGreaterThan(0);
    expect(unmeasured.filter((key) => !movedSet.has(key))).toEqual([]);
    // A measurement of this PC does not speak for every export (another picture, rate or encoder is not what it measured), but where it does the time is told as it was:
    // some calls with a measurement did not move, and every key that did not move is one of those.
    const measured = calls(now).filter((key) => field(key, "hist") === "slow");
    expect(measured.some((key) => !movedSet.has(key))).toBe(true);
    expect(calls(now).filter((key) => !movedSet.has(key))).toEqual(
      measured.filter((key) => !movedSet.has(key)),
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the photo shrink moved (art-daddy/backlog#315): the fixture before it against the one printed after it (both read from disk)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures. A picture is held whenever the photo switch is on, at the export's own pre-scale, so a plan moves
 *  only where the code before did NOT hold its picture: of the ten shapes only the Ken Burns one has a picture that could be refused (a cover zoom), and sections B, C
 *  and D build none. A later change of the rule shows up as a change of these numbers. */
const MOVED_BY_THE_SHRINK: Record<SectionName, number> = { A: 32, B: 0, C: 0, D: 0 };
/** The lean option ids of section A whose switches hold pictures (`leanOf`: on, probed and mixed carry `stills: true`; `-` builds none and plain asks for 0.27.0). */
const HOLDS_PICTURES = ["on", "probed", "mixed"];
/** Whether the code before held the Ken Burns picture of a key: a cover zoom only with ffmpeg's answer about its pre-scale (`probed`; on and mixed ask nothing the
 *  build answers), and only while the held frame fitted the 15 Nov budget of 256 MiB at 8 bytes a pixel (the answer `pretendProbe` gives for the key's canvas). */
function heldBefore(key: string): boolean {
  if (field(key, "lean") !== "probed") return false;
  const canvas = CANVASES.find((c) => canvasId(c) === key.split("|")[1]);
  expect(canvas, key).toBeDefined();
  const [w, h] = pretendProbe(canvas!).scaled;
  return w * h * 8 <= 256 * 2 ** 20;
}

describe("what the photo shrink moved: the fixture before it against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(NOGUESS_FIXTURE);
    const now = readFixture(SHRINK_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };
  const shapeOf = (key: string): string => key.split("|")[2];

  it("keeps the fixture before the shrink as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the earlier fixture's own lines").toBe(NOGUESS_COMBINED);
    expect(before.combined).toBe(NOGUESS_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.noguess.sha256.json",
      combined: NOGUESS_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /each photo became decoded once and fitted once/,
    );
  });

  it("has the same keys in both, and only the command builder (section A) moved", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["B", "C", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_SHRINK,
    );
  });

  it("moved every Ken Burns plan built with the photo switch on whose picture the code before did not hold, and nothing else; the new fixture lists them", () => {
    const { now, moved } = both();
    const switchedOn = Object.keys(now.hashes)
      .filter((key) => key.startsWith("A|") && shapeOf(key) === "kenburns")
      .filter((key) => HOLDS_PICTURES.includes(field(key, "lean") ?? ""));
    const reach = switchedOn.filter((key) => !heldBefore(key)).sort();
    expect(reach.length).toBeGreaterThan(0);
    // the code before held some of them already, at the same pre-scale: those did not move
    expect(reach.length).toBeLessThan(switchedOn.length);
    expect(moved).toEqual(reach);
    expect([...(now.reachedKeys ?? [])].sort()).toEqual(reach);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the streamed read moved (art-daddy/backlog#474): the fixture before it against the one printed after it (both read from disk)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures. Only the final command of a streamed export changed (its read of the producers'
 *  intermediate, on as many threads as they cut it into slices), so only the plans (section A) and the submitted commands (section C) of streamed
 *  exports whose intermediate is sliced move; the encoder choice (B, D) cannot. A later change of the rule shows up as a change of these numbers. */
const MOVED_BY_THE_READ: Record<SectionName, number> = { A: 367, B: 0, C: 700, D: 0 };

describe("what the streamed read moved: the fixture before it against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(SHRINK_FIXTURE);
    const now = readFixture(READ_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };
  /** The canvas of a key: `1920x1080@30` read as numbers. */
  const sizeOf = (key: string): { w: number; h: number } => {
    const [w, h] = key.split("|")[1].split("@")[0].split("x").map(Number);
    return { w, h };
  };

  it("keeps the fixture before the read as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the earlier fixture's own lines").toBe(SHRINK_COMBINED);
    expect(before.combined).toBe(SHRINK_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.shrink.sha256.json",
      combined: SHRINK_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /read its lossless intermediate on as many decoder threads as its producers cut it into slices/,
    );
  });

  it("has the same keys in both, and only the plans (A) and the submitted commands (C) moved, each listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_READ,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every plan of section A that streams with a sliced intermediate, and no other: none on one pass, none unsliced (8K)", () => {
    const { moved } = both();
    const reach: string[] = [];
    let streamedUnsliced = 0;
    for (const row of aRows()) {
      let plan: RenderPlan;
      try {
        // As the builder made it then: before the chip's one pass (buildBeforeOnePassOnChip) and without the answers about spans.
        plan = buildBeforeOnePassOnChip(row, { spans: false });
      } catch {
        continue; // a refusal is the same refusal before and after
      }
      if (plan.transport !== "partition-pipes-v1") continue;
      const sliced = (plan.steps ?? []).every((step) => step.args.includes("-slices"));
      if (sliced) reach.push(row.key);
      else streamedUnsliced++;
    }
    expect(
      streamedUnsliced,
      "the walk reaches streamed plans the read leaves alone",
    ).toBeGreaterThan(0);
    expect(movedIn(moved, "A")).toEqual(reach.sort());
  });

  it("moved every export call of section C that streams a sliced intermediate, and no other", () => {
    const { now, moved } = both();
    const reach = Object.keys(now.hashes)
      .filter((key) => key.startsWith("C|"))
      .filter((key) => {
        const { w, h } = sizeOf(key);
        // The door streams when the engine setting asks for it, or under Automatic when the picture is larger than one pass may draw; the
        // producers slice every canvas inside the window intermediateSlices names (not 8K).
        const streamed =
          field(key, "eng") === "partition-pipes-v1" ||
          (field(key, "eng") === "auto" && exceedsFileSequencePicture({ width: w, height: h }));
        return streamed && intermediateSlices(w, h) > 0;
      })
      .sort();
    expect(reach.length).toBeGreaterThan(0);
    expect(movedIn(moved, "C")).toEqual(reach);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the read following the encoder and the watermark ending with the video moved (art-daddy/backlog#474, #484): the read fixture against the
// one printed after them (both read from disk)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures: every plan that carries the watermark (section A; the export calls of section C
 *  carry none here), and the plans (A) and submitted commands (C) of streamed exports the processor (x264) encodes whose intermediate is sliced,
 *  which go back to their command before the streamed read. The encoder choice (B, D) cannot move. A later change of the rule shows up as a change
 *  of these numbers. */
const MOVED_BY_THE_ENCODER_AND_THE_MARK: Record<SectionName, number> = {
  A: 551,
  B: 0,
  C: 420,
  D: 0,
};

describe("what the read following the encoder and the watermark ending with the video moved: the fixture before them against the one printed after them", () => {
  const all = (): { shrink: Fixture; before: Fixture; now: Fixture; moved: string[] } => {
    const shrink = readFixture(SHRINK_FIXTURE);
    const before = readFixture(READ_FIXTURE);
    const now = readFixture(JOIN_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { shrink, before, now, moved };
  };

  it("keeps the fixture before them as the record, and the new one names it as its origin", () => {
    const { before, now } = all();
    expect(combinedOf(before.hashes), "the earlier fixture's own lines").toBe(READ_COMBINED);
    expect(before.combined).toBe(READ_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.read.sha256.json",
      combined: READ_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /only when the graphics chip encodes/,
    );
    expect(now.about).toMatch(/the watermark overlay ends with the video/);
  });

  it("has the same keys in both, and only the plans (A) and the submitted commands (C) moved, each listed in the new fixture", () => {
    const { before, now, moved } = all();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_ENCODER_AND_THE_MARK,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every plan of section A that carries the watermark, and every streamed plan x264 encodes with a sliced intermediate back to its plan before the streamed read; a streamed plan the chip encodes kept its read on the slices", () => {
    const { shrink, before, now, moved } = all();
    const reach: string[] = [];
    let back = 0;
    let chip = 0;
    for (const row of aRows()) {
      let plan: RenderPlan;
      try {
        // As the builder made it then: before the chip's one pass (buildBeforeOnePassOnChip) and without the answers about spans.
        plan = buildBeforeOnePassOnChip(row, { spans: false });
      } catch {
        continue; // a refusal is the same refusal before and after
      }
      const commands = [plan.args, ...(plan.steps ?? []).map((step) => step.args)];
      const marked = commands.some((args) => args.some((arg) => arg.includes("watermark")));
      const streamedSliced =
        plan.transport === "partition-pipes-v1" &&
        (plan.steps ?? []).every((step) => step.args.includes("-slices"));
      const x264 = plan.args[plan.args.lastIndexOf("-c:v") + 1] === "libx264";
      if (marked) reach.push(row.key);
      else if (streamedSliced && x264) {
        reach.push(row.key);
        expect(now.hashes[row.key], `${row.key}: the plan before the streamed read`).toBe(
          shrink.hashes[row.key],
        );
        back++;
      } else if (streamedSliced) {
        expect(now.hashes[row.key], `${row.key}: the read on the slices`).toBe(
          before.hashes[row.key],
        );
        expect(now.hashes[row.key], row.key).not.toBe(shrink.hashes[row.key]);
        chip++;
      }
    }
    expect(back, "the walk reaches streamed plans x264 encodes").toBeGreaterThan(0);
    expect(chip, "the walk reaches streamed plans the chip encodes").toBeGreaterThan(0);
    expect(movedIn(moved, "A")).toEqual(reach.sort());
  });

  it("moved every export call of section C that streams a sliced intermediate the processor encodes, back to its command before the streamed read, and no other", () => {
    const { shrink, now, moved } = all();
    const reach = Object.keys(now.hashes)
      .filter((key) => key.startsWith("C|"))
      .filter((key) => {
        const [w, h] = key.split("|")[1].split("@")[0].split("x").map(Number);
        const streamed =
          field(key, "eng") === "partition-pipes-v1" ||
          (field(key, "eng") === "auto" && exceedsFileSequencePicture({ width: w, height: h }));
        // The door encodes on the chip when one passed its test and the call did not ask for Quality.
        const onChip = field(key, "chip") === "amd" && field(key, "who") !== "menu-quality";
        return streamed && intermediateSlices(w, h) > 0 && !onChip;
      })
      .sort();
    expect(reach.length).toBeGreaterThan(0);
    expect(movedIn(moved, "C")).toEqual(reach);
    for (const key of reach)
      expect(now.hashes[key], `${key}: the command before the streamed read`).toBe(
        shrink.hashes[key],
      );
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What cutting the intermediate into more slices moved (art-daddy/backlog#474, phase 2): the join fixture against the one printed after it (both
// read from disk)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures. Only the producers' cut of the lossless intermediate changed (its `-slices`, and
 *  its encode's threads with it) and the read of a final the graphics chip encodes, which follows the slices, so only the plans (section A) and the
 *  submitted commands (section C) of streamed exports whose intermediate is sliced move, whichever encoder the final runs; the encoder choice (B, D)
 *  cannot. A later change of the rule shows up as a change of these numbers. */
const MOVED_BY_THE_SLICES: Record<SectionName, number> = { A: 367, B: 0, C: 700, D: 0 };
/** The same keys of sections A and C by the encoder the final runs: the producers' cut moves whichever it is (on the processor its read stays on one
 *  thread, so only the producers' commands move). */
const MOVED_BY_THE_SLICES_BY_ENCODER = { A: { x264: 307, chip: 60 }, C: { x264: 420, chip: 280 } };

describe("what cutting the intermediate into more slices moved: the fixture before it against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(JOIN_FIXTURE);
    const now = readFixture(SLICES_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };
  const finalEncoder = (plan: RenderPlan): string =>
    plan.args[plan.args.lastIndexOf("-c:v") + 1] === "libx264" ? "x264" : "chip";

  it("keeps the fixture before it as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the earlier fixture's own lines").toBe(JOIN_COMBINED);
    expect(before.combined).toBe(JOIN_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.join.sha256.json",
      combined: JOIN_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /cut the lossless intermediate into more slices/,
    );
  });

  it("has the same keys in both, and only the plans (A) and the submitted commands (C) moved, each listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_SLICES,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every plan of section A that streams with a sliced intermediate, whichever encoder the final runs, and no other: none on one pass, none unsliced (8K)", () => {
    const { moved } = both();
    const reach: string[] = [];
    const byEncoder: Record<string, number> = { x264: 0, chip: 0 };
    let streamedUnsliced = 0;
    for (const row of aRows()) {
      let plan: RenderPlan;
      try {
        // As the builder made it then: before the chip's one pass (buildBeforeOnePassOnChip) and without the answers about spans.
        plan = buildBeforeOnePassOnChip(row, { spans: false });
      } catch {
        continue; // a refusal is the same refusal before and after
      }
      if (plan.transport !== "partition-pipes-v1") continue;
      const steps = plan.steps ?? [];
      if (!steps.every((step) => step.args.includes("-slices"))) {
        streamedUnsliced++;
        continue;
      }
      reach.push(row.key);
      byEncoder[finalEncoder(plan)]++;
      // Every producer cuts at least eight slices, and encodes them on as many threads.
      for (const step of steps) {
        const codec = step.args.indexOf("-c:v");
        const slices = step.args[step.args.indexOf("-slices") + 1];
        expect(Number(slices), row.key).toBeGreaterThanOrEqual(8);
        expect(step.args[step.args.indexOf("-threads:v", codec) + 1], row.key).toBe(slices);
      }
    }
    expect(
      streamedUnsliced,
      "the walk reaches streamed plans the slices leave alone",
    ).toBeGreaterThan(0);
    expect(byEncoder, "the streamed plans that moved, by the final's encoder").toEqual(
      MOVED_BY_THE_SLICES_BY_ENCODER.A,
    );
    expect(movedIn(moved, "A")).toEqual(reach.sort());
  });

  it("moved every export call of section C that streams a sliced intermediate, whichever encoder the final runs, and no other", () => {
    const { now, moved } = both();
    const reach = Object.keys(now.hashes)
      .filter((key) => key.startsWith("C|"))
      .filter((key) => {
        const [w, h] = key.split("|")[1].split("@")[0].split("x").map(Number);
        const streamed =
          field(key, "eng") === "partition-pipes-v1" ||
          (field(key, "eng") === "auto" && exceedsFileSequencePicture({ width: w, height: h }));
        return streamed && intermediateSlices(w, h) > 0;
      })
      .sort();
    // The door encodes on the chip when one passed its test and the call did not ask for Quality: both kinds move.
    const onChip = (key: string) =>
      field(key, "chip") === "amd" && field(key, "who") !== "menu-quality";
    expect(
      { x264: reach.filter((key) => !onChip(key)).length, chip: reach.filter(onChip).length },
      "the streamed calls that moved, by the final's encoder",
    ).toEqual(MOVED_BY_THE_SLICES_BY_ENCODER.C);
    expect(movedIn(moved, "C")).toEqual(reach);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What joining the spans moved (art-daddy/backlog#474, fix 4): the slices fixture, staging's, against the one printed after it
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures. Only the command builder joins spans, and only for a plan built with the answers about
 *  its sources (a `probed` row: the boundary's second build): the encoder choice (B, D) cannot move, and the export tool (C) runs no real reader of a
 *  source here, so it never learns that one decodes opaque and draws every frame as before. A later change of the rule shows up as a change of these
 *  numbers. */
const MOVED_BY_THE_SPANS: Record<SectionName, number> = { A: 77, B: 0, C: 0, D: 0 };

/** Whether a plan joins spans: its graph, or the graph a part of it reads from a file, makes the picture from spans (`[joined]`). */
const joinsSpans = (plan: RenderPlan): boolean =>
  [plan.filterComplex, ...plan.assFiles.map((file) => file.content)].some((graph) =>
    graph.includes("[joined]"),
  );

describe("what joining the spans moved: the fixture before it against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(SLICES_FIXTURE);
    const now = readFixture(SPANS_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the fixture before it as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the earlier fixture's own lines").toBe(SLICES_COMBINED);
    expect(before.combined).toBe(SLICES_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.slices.sha256.json",
      combined: SLICES_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(/joins the spans/);
  });

  it("has the same keys in both, and only the plans (A) moved, each listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["B", "C", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_SPANS,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved exactly the plans of section A that join spans, all built with the answers about their sources; without those answers every plan of A is the plan of the tree before it", () => {
    const { before, now, moved } = both();
    const beside = readFixture(ONEPASS_FIXTURE);
    const reach: string[] = [];
    const shapes = new Set<string>();
    for (const row of aRows()) {
      let joined: RenderPlan;
      let drawn: RenderPlan;
      try {
        // Built with the watermark read for every frame (ExportOptions `markEachFrame`), as every plan drew it when these fixtures were printed:
        // making the mark once moved the plans that draw it later (the describe of the mark). And as the builder made a picture above 4096 x 4096
        // then (`beforeTheBound`): the bound on large pictures moved those later still (the describe of the bound). And with the final x264 on the
        // threads it ran on then (`withThreadsBefore`): its four threads up to DCI 4K moved the streamed plans later still (the describe of the threads).
        // And with the lean mask merged as it was then (`beforeTheFit`): fitting it to the picture moved the masked zooms later still (the describe of
        // the fit).
        const asPrinted = { extra: { markEachFrame: true } };
        joined = beforeTheBound(withThreadsBefore(beforeTheFit(buildA(row, asPrinted))));
        drawn = beforeTheBound(
          withThreadsBefore(beforeTheFit(buildA(row, { ...asPrinted, spans: false }))),
        );
      } catch (error) {
        // A refusal is behaviour too: the same refusal before and after.
        const refused = digest({ threw: error instanceof Error ? error.message : String(error) }, [
          "threw",
        ]).hash;
        expect(before.hashes[row.key], `${row.key}: the same refusal`).toBe(refused);
        continue;
      }
      // Reversing only this change gives back the tree before it, for every key: the fixture before it with the one pass, made beside this
      // change from it, on top (the one-pass fixture; the slices fixture's plan wherever the one pass moved nothing).
      expect(
        digest(drawn, tagsOfPlan(drawn)).hash,
        `${row.key}: the plan without the answers`,
      ).toBe(beside.hashes[row.key]);
      expect(joinsSpans(drawn), `${row.key}: nothing is joined without the answers`).toBe(false);
      if (!joinsSpans(joined)) continue;
      expect(row.opt.lean, `${row.key}: only a build with the answers joins`).toBe("probed");
      expect(now.hashes[row.key], `${row.key}: the joined plan`).toBe(
        digest(joined, tagsOfPlan(joined)).hash,
      );
      reach.push(row.key);
      shapes.add(row.shape);
    }
    // The shapes a span of one layer can be in: one clip, cuts, a clip before others come in, a held picture, a long clip in parts; never
    // a shape where every frame has two layers or a caption (big2, text) or no layer may stand alone (dense, kenburns).
    expect([...shapes].sort()).toEqual(["av", "longargs", "many", "minutes", "overlay", "stills"]);
    expect(movedIn(moved, "A")).toEqual(reach.sort());
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the graphics chip's one pass moved (art-daddy/backlog#474, fix 2): the slices fixture against the one printed after it (both read from disk)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures: the plans (section A) and the submitted commands (section C) of exports the Automatic
 *  engine now keeps in one pass because the graphics chip encodes a picture above 2560 x 1440 (with at most four layers, one picture at a time, at most
 *  eight clips, at most 32 sources and a command that fits). The encoder choice (B, D) does not move. A later change of the rule shows up as a change of
 *  these numbers. */
const MOVED_BY_THE_CHIP_ONE_PASS: Record<SectionName, number> = { A: 2, B: 0, C: 80, D: 0 };

/** The arguments of section C's calls, as the picture they deliver: the size and rate the chip's size classes are asked about. */
const C_SETTINGS: Record<CArgs, { resolution?: ExportResolution; fps?: number }> = {
  none: {},
  r720: { resolution: "720p" },
  "r1080-f30-qlow": { resolution: "1080p", fps: 30 },
  f24: { fps: 24 },
  qhigh: {},
  r2160: { resolution: "2160p" },
  rsource: { resolution: "source" },
};

describe("what the graphics chip's one pass moved: the fixture before it against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(SLICES_FIXTURE);
    const now = readFixture(ONEPASS_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the fixture before it as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the earlier fixture's own lines").toBe(SLICES_COMBINED);
    expect(before.combined).toBe(SLICES_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.slices.sha256.json",
      combined: SLICES_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /graphics chip encodes runs in one pass/,
    );
  });

  it("has the same keys in both, and only the plans (A) and the submitted commands (C) moved, each listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_CHIP_ONE_PASS,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every plan of section A the Automatic engine now keeps in one pass on the chip above 1440p, each with the streamed engine's thread limits, and no other", () => {
    const { moved } = both();
    const reach: string[] = [];
    let streamedOnChip = 0;
    for (const row of aRows()) {
      let plan: RenderPlan;
      try {
        plan = buildA(row);
      } catch {
        continue; // a refusal is the same refusal before and after
      }
      if (keptInOnePassByChip(row, plan)) {
        reach.push(row.key);
        // Every input on one decoder thread and the graph on one thread, as the streamed engine's producer drew it.
        expect(plan.args[plan.args.indexOf("-filter_complex_threads") + 1], row.key).toBe("1");
        const inputs = plan.args.flatMap((arg, index) => (arg === "-i" ? [index] : []));
        inputs.forEach((at, n) => {
          const own = plan.args.slice(n === 0 ? 0 : inputs[n - 1] + 2, at);
          expect(own[own.indexOf("-threads:v") + 1], `${row.key}: input ${n}`).toBe("1");
        });
      } else if (
        row.opt.eng === "auto" &&
        plan.transport === "partition-pipes-v1" &&
        (plan.encoder ?? "").startsWith("chip-") &&
        exceedsFileSequencePicture({ width: row.canvas.w, height: row.canvas.h })
      )
        streamedOnChip++;
    }
    // The rule has limits the walk reaches: layers, sources, a long command, a picture no size class stands for keep the streamed engine on the chip.
    expect(
      streamedOnChip,
      "the walk reaches Automatic plans the chip still streams",
    ).toBeGreaterThan(0);
    expect(movedIn(moved, "A")).toEqual(reach.sort());
  });

  it("moved every export call of section C the Automatic engine now keeps in one pass on the chip above 1440p, and no other", () => {
    const { now, moved } = both();
    const reach = Object.keys(now.hashes)
      .filter((key) => key.startsWith("C|"))
      .filter((key) => {
        const [size, rate] = key.split("|")[1].split("@");
        const [w, h] = size.split("x").map(Number);
        // The door's project is one clip: few layers, one source. The chip encodes when one passed its test for the delivered picture's size class
        // and the call did not ask for Quality.
        const delivered = deliveredPicture(
          { width: w, height: h, fps: Number(rate) },
          C_SETTINGS[field(key, "args") as CArgs],
        );
        const onChip =
          field(key, "chip") === "amd" &&
          field(key, "who") !== "menu-quality" &&
          sizeClassOf(delivered.width, delivered.height, delivered.fps) !== null;
        return (
          field(key, "eng") === "auto" &&
          exceedsFileSequencePicture({ width: w, height: h }) &&
          onChip
        );
      })
      .sort();
    expect(reach.length).toBeGreaterThan(0);
    expect(movedIn(moved, "C")).toEqual(reach);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What making the watermark once moved (art-daddy/backlog#474, 9 Dec 2026): the base fixture (fix 2's and fix 4's fixtures side by side, printed
// from staging b69b3184) against the one printed after it (both read from disk)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures: every plan of section A that draws the watermark, and nothing else. The export
 *  calls of section C carry no branding here and the encoder choice (B, D) cannot move. A later change of the rule shows up as a change of these
 *  numbers. */
const MOVED_BY_THE_MARK: Record<SectionName, number> = { A: 309, B: 0, C: 0, D: 0 };

/** The plans the mark moved, by how they run (streamed or one pass, one pass because the graphics chip encodes above 1440p, joined spans) and how
 *  many of them fix 2 or fix 4 had moved already from the slices fixture. */
const MARKED_BY_KIND = {
  streamed: 86,
  onePass: 223,
  onePassOnChip: 1,
  joined: 25,
  movedBefore: 26,
};

describe("what making the watermark once moved: the base fixture against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(BASE_FIXTURE);
    const now = readFixture(MARK_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the base fixture as the record, the new one names it as its origin, and the base is fix 2's and fix 4's fixtures side by side", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the base fixture's own lines").toBe(BASE_COMBINED);
    expect(before.combined).toBe(BASE_COMBINED);
    expect(before.hashes, "the base fixture is the two fixtures side by side").toEqual(
      currentFixture().hashes,
    );
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.base.sha256.json",
      combined: BASE_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /the watermark began to be made once per export/,
    );
  });

  it("has the same keys in both, and only the plans (A) moved, each listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_MARK,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every plan of section A that draws the watermark, and no other; with the mark read for every frame again, every plan of A is the base fixture's, byte for byte, those fix 2 and fix 4 had moved included", () => {
    const { before, moved } = both();
    const slices = readFixture(SLICES_FIXTURE);
    const marks = new Set(Object.values(BRANDS).map((brand) => brand().watermark));
    const reach: string[] = [];
    const kinds = { streamed: 0, onePass: 0, onePassOnChip: 0, joined: 0, movedBefore: 0 };
    for (const row of aRows()) {
      // Reversing only this change gives back the base fixture, for every key: the plan with the mark read for every frame (and a picture above
      // 4096 x 4096 drawn as it was then, `beforeTheBound`, with the final x264 on the threads it ran on then, `withThreadsBefore`, and the lean
      // mask merged as it was then, `beforeTheFit`), or the same refusal.
      let reversed: string;
      try {
        reversed = hashOf(
          beforeTheBound(
            withThreadsBefore(beforeTheFit(buildA(row, { extra: { markEachFrame: true } }))),
          ),
        );
      } catch (error) {
        reversed = digest({ threw: error instanceof Error ? error.message : String(error) }, [
          "threw",
        ]).hash;
      }
      expect(reversed, `${row.key}: the plan with the mark read for every frame`).toBe(
        before.hashes[row.key],
      );
      let plan: RenderPlan;
      try {
        plan = buildA(row);
      } catch {
        continue; // a refusal is the same refusal before and after
      }
      const marked = [plan.args, ...(plan.steps ?? []).map((step) => step.args)].some((args) =>
        args.some((arg) => marks.has(arg)),
      );
      if (!marked) continue;
      reach.push(row.key);
      if (plan.transport === "partition-pipes-v1") kinds.streamed++;
      else kinds.onePass++;
      if (keptInOnePassByChip(row, plan)) kinds.onePassOnChip++;
      if (joinsSpans(plan)) kinds.joined++;
      if (slices.hashes[row.key] !== before.hashes[row.key]) kinds.movedBefore++;
    }
    expect(kinds, "the plans that moved, by kind").toEqual(MARKED_BY_KIND);
    expect(movedIn(moved, "A")).toEqual(reach.sort());
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the bound on large pictures moved (art-daddy/backlog#599, 13 Dec 2026): the mark fixture against the one printed after it (both read from
// disk)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures: the plans (section A) and the submitted commands (section C) of streamed exports
 *  of a canvas above 4096 x 4096, and nothing else. A later change of the rule shows up as a change of these numbers. */
const MOVED_BY_THE_BOUND: Record<SectionName, number> = { A: 11, B: 0, C: 256, D: 0 };

/** What the bound on large pictures makes of a streamed plan whose canvas is above 4096 x 4096: producers that hand their frames over raw, and,
 *  when it delivers such a picture too, a final whose x264 runs on one thread looking at most 10 frames ahead (said where the preset's own
 *  lookahead is longer, as the normal setting's 40; left to the preset where it is 10, the faster setting's veryfast). */
function expectWithinTheBound(plan: RenderPlan, key: string): void {
  expect(plan.steps?.length, `${key}: its producers`).toBeGreaterThan(0);
  for (const step of plan.steps ?? [])
    expect(step.args[step.args.indexOf("-c:v") + 1], `${key}: a producer's codec`).toBe("rawvideo");
  if (plan.output.width * plan.output.height <= LARGE_PICTURE) return;
  const codec = plan.args.lastIndexOf("-c:v");
  expect(plan.args[codec + 1], `${key}: the final's encoder`).toBe("libx264");
  expect(plan.args[plan.args.indexOf("-threads:v", codec) + 1], `${key}: x264's threads`).toBe("1");
  const preset = plan.args.includes("-preset", codec)
    ? plan.args[plan.args.indexOf("-preset", codec) + 1]
    : "medium";
  const lookahead = plan.args.indexOf("-rc-lookahead", codec);
  expect(
    `${preset}: ${lookahead >= 0 ? plan.args[lookahead + 1] : "its own"}`,
    `${key}: x264's lookahead`,
  ).toBe(preset === "veryfast" ? "veryfast: its own" : `${preset}: 10`);
}

describe("what the bound on large pictures moved: the mark fixture against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(MARK_FIXTURE);
    const now = readFixture(LARGE_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the mark fixture as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the mark fixture's own lines").toBe(MARK_COMBINED);
    expect(before.combined).toBe(MARK_COMBINED);
    expect(before.derivedFrom?.file).toBe("exportFullGuard.base.sha256.json");
    expect(combinedOf(now.hashes), "the large fixture's own lines").toBe(LARGE_COMBINED);
    expect(now.combined).toBe(LARGE_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.mark.sha256.json",
      combined: MARK_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(/above 4096 x 4096/);
  });

  it("has the same keys in both, and only the plans (A) and the submitted commands (C) moved, each listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_BOUND,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every plan of section A that streams a canvas above 4096 x 4096 (raw frames from its producers, and x264 on one thread looking at most 10 frames ahead when it delivers such a picture), and no other; with the bound lifted every plan of A is the mark fixture's, byte for byte", () => {
    const { before, moved } = both();
    const reach: string[] = [];
    const large = { deliveredSmaller: 0, notStreamed: 0 };
    for (const row of aRows()) {
      let plan: RenderPlan;
      try {
        plan = buildA(row);
      } catch (error) {
        // A refusal is behaviour too: the same refusal before and after.
        const refused = digest({ threw: error instanceof Error ? error.message : String(error) }, [
          "threw",
        ]).hash;
        expect(before.hashes[row.key], `${row.key}: the same refusal`).toBe(refused);
        continue;
      }
      // Reversing only this change gives back the mark fixture, for every key, with the final x264 on the threads it ran on then
      // (`withThreadsBefore`: the describe of the threads moved streamed plans later) and the lean mask merged as it was then (`beforeTheFit`: the
      // describe of the fit moved the masked zooms later).
      expect(
        hashOf(beforeTheBound(withThreadsBefore(beforeTheFit(plan)))),
        `${row.key}: the plan with the bound lifted`,
      ).toBe(before.hashes[row.key]);
      // The producers draw the canvas; the final delivers the picture the export asked for.
      if (row.canvas.w * row.canvas.h <= LARGE_PICTURE) continue;
      if (plan.transport !== "partition-pipes-v1") {
        large.notStreamed++;
        continue;
      }
      reach.push(row.key);
      if (plan.output.width * plan.output.height <= LARGE_PICTURE) large.deliveredSmaller++;
      expectWithinTheBound(plan, row.key);
    }
    // The walk reaches the rule's edges: a large canvas delivered smaller (its producers move, its final does not), and a large canvas the
    // bound leaves alone (not streamed: one pass, or the file-sequence engine).
    expect(large.deliveredSmaller, "streamed large canvases delivered smaller").toBeGreaterThan(0);
    expect(large.notStreamed, "large canvases not streamed").toBeGreaterThan(0);
    expect(movedIn(moved, "A")).toEqual(reach.sort());
  });

  it("moved every export call of section C that streams a canvas above 4096 x 4096, and no other", () => {
    const { now, moved } = both();
    const reach = Object.keys(now.hashes)
      .filter((key) => key.startsWith("C|"))
      .filter((key) => {
        const [size, rate] = key.split("|")[1].split("@");
        const [w, h] = size.split("x").map(Number);
        if (w * h <= LARGE_PICTURE) return false;
        // The door's project is one clip. Automatic keeps it in one pass when the graphics chip encodes (a chip that passed its test for the
        // delivered picture's size class, a call that did not ask for Quality), else streams a picture larger than one pass may draw.
        const delivered = deliveredPicture(
          { width: w, height: h, fps: Number(rate) },
          C_SETTINGS[field(key, "args") as CArgs],
        );
        const onChip =
          field(key, "chip") === "amd" &&
          field(key, "who") !== "menu-quality" &&
          sizeClassOf(delivered.width, delivered.height, delivered.fps) !== null;
        return (
          field(key, "eng") === "partition-pipes-v1" ||
          (field(key, "eng") === "auto" &&
            exceedsFileSequencePicture({ width: w, height: h }) &&
            !onChip)
        );
      })
      .sort();
    expect(reach.length).toBeGreaterThan(0);
    expect(movedIn(moved, "C")).toEqual(reach);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What drawing a large x264 picture in one command moved (art-daddy/backlog#599, finding 1 of its QA, 14 Dec 2026): the large fixture against the
// one printed after it (both read from disk), and the calls that moved built again
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures: the export door's calls (section C) under the Automatic engine on the 8K canvas
 *  that deliver it at its own size, which x264 encodes (no size class of the graphics chip stands for 8K). Section A's 8K rows keep the streamed
 *  engine for their layers or an engine chosen by hand, or never streamed, so none moves, and the encoder choice (B, D) cannot. A later change of
 *  the rule shows up as a change of these numbers. */
const MOVED_BY_THE_LARGE_PASS: Record<SectionName, number> = { A: 0, B: 0, C: 80, D: 0 };

describe("what drawing a large x264 picture in one command moved: the large fixture against the one printed after it", () => {
  underRuleBefore();
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(LARGE_FIXTURE);
    const now = readFixture(LARGEPASS_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };
  /** The calls of section C the rule reaches: the Automatic engine, a canvas above 4096 x 4096 delivered at a size above it too (the door's
   *  project is one clip of a few seconds, at a whole rate: one part of the streamed engine, one picture at a time). */
  const reached = (keys: readonly string[]): string[] =>
    keys
      .filter((key) => key.startsWith("C|") && field(key, "eng") === "auto")
      .filter((key) => {
        const [size, rate] = key.split("|")[1].split("@");
        const [w, h] = size.split("x").map(Number);
        const delivered = deliveredPicture(
          { width: w, height: h, fps: Number(rate) },
          C_SETTINGS[field(key, "args") as CArgs],
        );
        return w * h > LARGE_PICTURE && delivered.width * delivered.height > LARGE_PICTURE;
      })
      .sort();

  it("keeps the large fixture as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the large fixture's own lines").toBe(LARGE_COMBINED);
    expect(before.combined).toBe(LARGE_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.large.sha256.json",
      combined: LARGE_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /above 4096 x 4096 .* in one command/,
    );
  });

  it("has the same keys in both, and only the submitted commands (C) moved, each listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["A", "B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_LARGE_PASS,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every export call of section C that the Automatic engine now draws in one command because x264 delivers a picture above 4096 x 4096, and no other; each one command now, the same calls on the other engines unmoved", async () => {
    const { before, now, moved } = both();
    const reach = reached(Object.keys(now.hashes));
    expect(reach.length).toBeGreaterThan(0);
    expect(movedIn(moved, "C")).toEqual(reach);
    // Built again: each reached call hands the app process one command with no producer steps, on the 8K canvas the streamed engine drew
    // before; the same call with the streamed engine chosen by hand is the large fixture's, byte for byte. The new fixture's replies did not yet
    // name the window's choice and the file's size (art-daddy/backlog#609): the call is compared with those two words taken out.
    const rows = cRows();
    for (const key of reach) {
      const row = rows.find((one) => one.key === key)!;
      const one = await runC(row);
      expect(
        one.extra?.beforeModeAndSize,
        `${key}: the new fixture's, the reply's mode and size taken out`,
      ).toBe(now.hashes[key]);
      expect(one.tags, `${key}: one command`).toContain("backend:file-sequence-v1");
      expect(one.tags, `${key}: no producers`).not.toContain("steps");
      const streamedKey = key.replace("|eng=auto|", "|eng=partition-pipes-v1|");
      expect(now.hashes[streamedKey], `${streamedKey}: unmoved`).toBe(before.hashes[streamedKey]);
    }
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// What the final x264's threads moved (art-daddy/backlog#596, 13 Dec 2026): the largepass fixture against the one printed after it (both read
// from disk)
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures: the plans (A) and the submitted commands (C) of streamed exports the processor
 *  encodes at its normal setting whose delivered picture is at most DCI 4K, and nothing else: until this PC has measured four threads for an
 *  export, its run of the same export at the old count speaks for their time and sizes (four threads were never slower), so no answer of the
 *  encoder choice (B, D) moves. A later change of the rule shows up as a change of these numbers. */
const MOVED_BY_THE_THREADS: Record<SectionName, number> = { A: 209, B: 0, C: 447, D: 0 };

/** The plans of section A that moved, by the count their final x264 ran before (one up to 1920 x 1080, two above), and how many of them were asked
 *  for a gentler rung (whose cap never lowered those counts); and the streamed plans x264 encodes that did not move: at the faster setting, which
 *  keeps the counts it had (`fasterKept`: four threads measured no faster at veryfast), and at the normal setting above DCI 4K, which keep two
 *  threads, or one above 4096 x 4096, the bound on large pictures (`keptAbove`). */
const THREADS_BY_KIND = {
  fromOne: 126,
  fromTwo: 83,
  gentlerRung: 33,
  keptAbove: 4,
  fasterKept: 105,
};

/** The export calls of section C: those whose command runs a streamed final x264 on four threads (`command`: the processor's normal setting),
 *  the only ones that moved; those that stream such a picture at the faster setting, whose command keeps its counts (`faster`); and those that
 *  run no four-thread x264 but whose choice carries the Full quality time of the same picture, which the processor's streamed export would make
 *  and this PC measured only at the old count (`measured`): that run speaks for four threads, so none of them moved. Eighteen calls are in both
 *  of the last two: 3840 x 2160 at 60 frames a second with no chip, whose measured time is past the promise line, so they take the faster
 *  setting as they did before. */
const THREADS_C_BY_REACH = { command: 447, faster: 45, measured: 72 };

/** The largest picture the streamed final x264 runs four threads for: DCI 4K. */
const DCI_4K_PIXELS = 4096 * 2160;

/** This PC's measurements, with every run of the streamed engine's final x264 at the count it had before art-daddy/backlog#596 recorded again under
 *  the id of the count it runs since (four threads up to DCI 4K): what the history would say had the new count taken what the old one took. */
function alsoUnderThreads4(samples: ExportCalibration[]): ExportCalibration[] {
  const copies = samples.flatMap((sample) => {
    const pixels = sample.output.width * sample.output.height;
    if (sample.engine !== "partition-pipes-v1" || pixels > DCI_4K_PIXELS) return [];
    const before: ExportEncoder = pixels > 1920 * 1080 ? "x264-crf-threads2" : "x264-crf";
    return sample.encoder === before ? [{ ...sample, encoder: "x264-crf-threads4" as const }] : [];
  });
  return [...samples, ...copies];
}

describe("what the final x264's threads moved: the largepass fixture against the one printed after it", () => {
  underRuleBefore();
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(LARGEPASS_FIXTURE);
    const now = readFixture(THREADS_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the largepass fixture as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the largepass fixture's own lines").toBe(LARGEPASS_COMBINED);
    expect(before.combined).toBe(LARGEPASS_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.largepass.sha256.json",
      combined: LARGEPASS_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /final x264 began to run four threads up to DCI 4K/,
    );
  });

  it("has the same keys in both, each moved key listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_THREADS,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every streamed plan of section A whose final x264 runs the normal setting and delivers at most DCI 4K, now on four threads under the id that names them, and no other (the faster setting keeps its counts); with the final x264 on the threads it ran on before, every plan of A is the largepass fixture's, byte for byte", () => {
    const { before, moved } = both();
    const reach: string[] = [];
    const kinds = { fromOne: 0, fromTwo: 0, gentlerRung: 0, keptAbove: 0, fasterKept: 0 };
    for (const row of aRows()) {
      let plan: RenderPlan;
      try {
        plan = buildA(row);
      } catch (error) {
        // A refusal is behaviour too: the same refusal before and after.
        const refused = digest({ threw: error instanceof Error ? error.message : String(error) }, [
          "threw",
        ]).hash;
        expect(before.hashes[row.key], `${row.key}: the same refusal`).toBe(refused);
        continue;
      }
      // Reversing only this change gives back the largepass fixture, for every key, with the lean mask merged as it was then (`beforeTheFit`: the
      // describe of the fit moved the masked zooms later).
      expect(
        hashOf(withThreadsBefore(beforeTheFit(plan))),
        `${row.key}: the plan with the final x264 on the threads it ran on before`,
      ).toBe(before.hashes[row.key]);
      // And so does the builder's own build on those threads (ExportOptions `threadsBefore`, render.ts `rebuildThreadsBefore`), what the old
      // count's runs of the export are filed under.
      expect(
        hashOf(beforeTheFit(rebuildThreadsBefore(plan))),
        `${row.key}: the plan built on the threads before`,
      ).toBe(before.hashes[row.key]);
      // And the build that runs wherever the four threads are not kept (render.ts `rebuildSwitchedOff`), an export the app could not start again
      // by itself included: with no choice of the encoder made on other history, the command before art-daddy/backlog#596, byte for byte (review
      // of #190, B1 and round 6).
      expect(
        hashOf(beforeTheFit(rebuildSwitchedOff(plan))),
        `${row.key}: the plan as the switches off build it`,
      ).toBe(before.hashes[row.key]);
      const codec = plan.args.lastIndexOf("-c:v");
      if (plan.transport !== "partition-pipes-v1" || plan.args[codec + 1] !== "libx264") continue;
      const threads = plan.args[plan.args.indexOf("-threads:v", codec) + 1];
      const pixels = plan.output.width * plan.output.height;
      const preset = plan.args.indexOf("-preset", codec);
      if (preset >= 0 && plan.args[preset + 1] === "veryfast") {
        // The faster setting (x264's veryfast) keeps the counts it ran on before, one again above 4096 x 4096 (the bound on large pictures).
        const kept = pixels > 1920 * 1080 && pixels <= LARGE_PICTURE ? "2" : "1";
        expect(threads, `${row.key}: the faster setting`).toBe(kept);
        expect(plan.encoder, row.key).toBe(kept === "2" ? "x264-fast-threads2" : "x264-fast");
        kinds.fasterKept++;
        continue;
      }
      if (pixels > DCI_4K_PIXELS) {
        // Above DCI 4K the normal setting keeps the count it had: two threads, and one above 4096 x 4096 (the bound on large pictures).
        const kept = pixels > LARGE_PICTURE ? "1" : "2";
        expect(threads, `${row.key}: above DCI 4K`).toBe(kept);
        expect(plan.encoder, row.key).toBe(kept === "2" ? "x264-crf-threads2" : "x264-crf");
        kinds.keptAbove++;
        continue;
      }
      expect(threads, `${row.key}: up to DCI 4K`).toBe("4");
      expect(plan.encoder, row.key).toBe("x264-crf-threads4");
      reach.push(row.key);
      if (pixels > 1920 * 1080) kinds.fromTwo++;
      else kinds.fromOne++;
      if ((row.opt.rung ?? 0) > 0) kinds.gentlerRung++;
    }
    expect(kinds, "the plans that moved, by kind").toEqual(THREADS_BY_KIND);
    expect(movedIn(moved, "A")).toEqual(reach.sort());
  });

  it("moved no answer of the encoder choice (B, D): until this PC has measured four threads, its run of the same export at the old count speaks for them; with the old counts' runs recorded under the new id as well, every answer is still the largepass fixture's, byte for byte", async () => {
    const { before, moved } = both();
    expect([...movedIn(moved, "B"), ...movedIn(moved, "D")], "the answers that moved").toEqual([]);
    for (const name of ["B", "D"] as const)
      for (const row of bRows(name)) {
        // An odd canvas's dialog reads the even picture the render composites since art-daddy/backlog#521, which moved some of its answers: the
        // describe of the time from this PC's own exports reads those.
        if (oddCanvas(row.opt.canvas)) continue;
        expect(
          (await runB(row, alsoUnderThreads4)).hash,
          `${row.key}: with the old counts' runs under the new id as well`,
        ).toBe(before.hashes[row.key]);
      }
  }, 1_500_000);

  it("moved every export call of section C that streams a picture of at most DCI 4K the processor encodes at its normal setting, and no other: a call whose choice carries a Full quality time this PC measured for that picture at the old count only is the largepass fixture's, with the old count's runs recorded under the new id as well and without", async () => {
    const { before, now, moved } = both();
    const rows = new Map(cRows().map((row) => [row.key, row]));
    const command: string[] = [];
    const faster: string[] = [];
    const measured: string[] = [];
    for (const key of Object.keys(now.hashes).filter((one) => one.startsWith("C|"))) {
      const [size, rate] = key.split("|")[1].split("@");
      const [w, h] = size.split("x").map(Number);
      const args = field(key, "args") as CArgs;
      const delivered = deliveredPicture(
        { width: w, height: h, fps: Number(rate) },
        C_SETTINGS[args],
      );
      const fourThreads = delivered.width * delivered.height <= DCI_4K_PIXELS;
      // The door's project is one clip: under Automatic its picture alone sends it to the streamed engine. The chip encodes when one passed its
      // test for the delivered picture's size class and the call did not ask for Quality.
      const automaticStreams = exceedsFileSequencePicture({ width: w, height: h });
      const streamed =
        field(key, "eng") === "partition-pipes-v1" ||
        (field(key, "eng") === "auto" && automaticStreams);
      const onChip =
        field(key, "chip") === "amd" &&
        field(key, "who") !== "menu-quality" &&
        sizeClassOf(delivered.width, delivered.height, delivered.fps) !== null;
      if (streamed && !onChip && fourThreads) {
        // Which setting the processor runs is the call's choice (Quick, or a time past the promise line, takes the faster one), so the call is
        // run to read it from the command it submits: the faster setting keeps the counts it had.
        if (!(await runC(rows.get(key)!)).text.includes(`"-preset","veryfast"`)) {
          command.push(key);
          continue;
        }
        faster.push(key);
      }
      // Every call's choice carries the Full quality time the dialog gives its picture, on the engine Automatic would choose, whatever engine
      // and encoder the call runs (exportChoice.ts `decideExportEncoder`, exportOptions.ts `estimateForDialog`). This PC's measurement is a
      // 60-second export of the canvas at the default quality (`sampleOf`): it speaks for a call that keeps the canvas's picture and quality.
      const keepsPicture =
        delivered.width === w &&
        delivered.height === h &&
        delivered.fps === Number(rate) &&
        !("quality" in C_ARGS[args]);
      if (field(key, "hist") === "slow" && automaticStreams && fourThreads && keepsPicture)
        measured.push(key);
    }
    expect({
      command: command.length,
      faster: faster.length,
      measured: measured.length,
    }).toEqual(THREADS_C_BY_REACH);
    expect(movedIn(moved, "C")).toEqual([...command].sort());
    for (const key of measured) {
      expect(now.hashes[key], `${key}: today`).toBe(before.hashes[key]);
      // Built again: the replies of the largepass fixture did not yet name the window's choice and the file's size (art-daddy/backlog#609), so
      // the call is compared with those two words taken out.
      expect(
        (await runC(rows.get(key)!, alsoUnderThreads4)).extra?.beforeModeAndSize,
        `${key}: with the old count's runs under the new id as well, the reply's mode and size taken out`,
      ).toBe(before.hashes[key]);
    }
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// What naming the window's choice and the file's size in the reply moved (art-daddy/backlog#609, Quick export), made beside the threads and without
// them: the largepass fixture against the one printed after it (both read from disk). The calls are built again in the describe of the tree with both
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures: every call of section C, each one admitted, whose reply now names the Export
 *  window's choice it runs as and the size of the file it makes. The plans (A) and the encoder choice (B, D) have no reply. A later change of the
 *  rule shows up as a change of these numbers. */
const MOVED_BY_THE_MODE_IN_THE_REPLY: Record<SectionName, number> = { A: 0, B: 0, C: 2100, D: 0 };

/** Section C built now: every call of the table. */
async function buildSectionC(): Promise<Computed> {
  const result = emptyComputed();
  for (const row of cRows()) collect(result, row.key, await runC(row));
  return result;
}

/** Section C as this run made it: the guard's own run when it ran first (the whole file, in order), else made here (a run of one describe). */
const sectionC = async (): Promise<Computed> => computed.C ?? buildSectionC();

/** The keys whose hashes differ between two fixtures. */
const movedFrom = (from: Fixture, to: Fixture): string[] =>
  Object.keys(to.hashes)
    .filter((key) => to.hashes[key] !== from.hashes[key])
    .sort();

describe("what naming the window's choice and the file's size in the reply moved: the largepass fixture against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(LARGEPASS_FIXTURE);
    const now = readFixture(MODE_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the largepass fixture as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the largepass fixture's own lines").toBe(LARGEPASS_COMBINED);
    expect(before.combined).toBe(LARGEPASS_COMBINED);
    expect(before.derivedFrom?.file).toBe("exportFullGuard.large.sha256.json");
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.largepass.sha256.json",
      combined: LARGEPASS_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /reply began to name the Export window's choice/,
    );
  });

  it("has the same keys in both, and only the export tool's calls (C) moved, each listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["A", "B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_MODE_IN_THE_REPLY,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The tree with both changes (staging 495cc387 with Quick export merged in, 23 Dec 2026): the threads fixture against the one printed from it, the
// mode fixture beside them (all read from disk), and every call of section C built again with the time from this PC's own exports switched off,
// the reply's two words taken out, against the threads fixture
// ---------------------------------------------------------------------------------------------------------------------

describe("what the reply's two words moved on top of the threads: the threads fixture against the one printed from the tree with both", () => {
  underRuleBefore();
  const all = () => ({
    largepass: readFixture(LARGEPASS_FIXTURE),
    threads: readFixture(THREADS_FIXTURE),
    mode: readFixture(MODE_FIXTURE),
    now: readFixture(MODE_THREADS_FIXTURE),
  });

  it("keeps the threads and mode fixtures as the record, and the new one names the threads fixture as its origin", () => {
    const { threads, mode, now } = all();
    expect(combinedOf(threads.hashes), "the threads fixture's own lines").toBe(THREADS_COMBINED);
    expect(threads.combined).toBe(THREADS_COMBINED);
    expect(combinedOf(mode.hashes), "the mode fixture's own lines").toBe(MODE_COMBINED);
    expect(mode.combined).toBe(MODE_COMBINED);
    expect(combinedOf(now.hashes), "the mode-threads fixture's own lines").toBe(
      MODE_THREADS_COMBINED,
    );
    expect(now.combined).toBe(MODE_THREADS_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.threads.sha256.json",
      combined: THREADS_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /printed from the tree with both/,
    );
  });

  it("has the same keys as both, and only the export tool's calls (C) moved from the threads fixture, each listed in the new fixture", () => {
    const { threads, mode, now } = all();
    const moved = movedFrom(threads, now);
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(threads.hashes).sort());
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(mode.hashes).sort());
    for (const name of ["A", "B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_MODE_IN_THE_REPLY,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("is the two fixtures side by side wherever one change alone reached a key (the mode fixture's where only the reply's words moved it, else the threads fixture's), and the keys both reached are the calls of section C the threads moved", () => {
    const { largepass, threads, mode, now } = all();
    const reachedByBoth: string[] = [];
    for (const key of Object.keys(now.hashes)) {
      const byThreads = threads.hashes[key] !== largepass.hashes[key];
      const byMode = mode.hashes[key] !== largepass.hashes[key];
      if (byThreads && byMode) reachedByBoth.push(key);
      else if (byMode) expect(now.hashes[key], `${key}: the mode fixture's`).toBe(mode.hashes[key]);
      else expect(now.hashes[key], `${key}: the threads fixture's`).toBe(threads.hashes[key]);
    }
    expect(reachedByBoth.sort()).toEqual(movedIn(movedFrom(largepass, threads), "C"));
    expect(reachedByBoth.length).toBe(MOVED_BY_THE_THREADS.C);
  });

  it("moved every call of section C by the reply's two words alone: with them taken out, each call (the command handed to the app process, its chip lookups and the rest of the reply) is the threads fixture's, byte for byte; each says quality (no call of the table picks the window's Fast) and the size of the file its command makes", async () => {
    const { threads, now } = all();
    const calls = Object.keys(now.hashes)
      .filter((key) => key.startsWith("C|"))
      .sort();
    const c = await buildSectionC();
    expect(Object.keys(c.hashes).sort()).toEqual(calls);
    for (const key of calls) {
      const extra = c.extras[key];
      expect(c.hashes[key], `${key}: the new fixture's`).toBe(now.hashes[key]);
      expect(
        extra?.beforeModeAndSize,
        `${key}: the call with the reply's mode and size taken out`,
      ).toBe(threads.hashes[key]);
      expect(extra?.mode, `${key}: the window's choice`).toBe("quality");
      expect(extra?.made, `${key}: the size of the file its command makes`).toMatch(/^\d+x\d+$/);
      expect(extra?.size, `${key}: the size the reply names`).toBe(extra?.made);
    }
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// What fitting the lean mask to the picture moved (art-daddy/backlog#965, art-daddy/artdaddy#250, 23 Dec 2026): the threads fixture against the one
// printed after it (both read from disk), and every plan of section A built again, the fit taken out, against the threads fixture
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures: the plans of section A whose zooming clip takes the lean mask (the Ken Burns photos
 *  built with the answers about their picture, `probed`). No export call of section C takes the mask, and the encoder choice (B, D) reads no graph. A
 *  later change of the rule shows up as a change of these numbers. */
const MOVED_BY_THE_FIT: Record<SectionName, number> = { A: 11, B: 0, C: 0, D: 0 };

describe("what fitting the lean mask to the picture moved: the threads fixture against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(THREADS_FIXTURE);
    const now = readFixture(MASKFIT_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the threads fixture as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the threads fixture's own lines").toBe(THREADS_COMBINED);
    expect(before.combined).toBe(THREADS_COMBINED);
    expect(before.derivedFrom?.file).toBe("exportFullGuard.largepass.sha256.json");
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.threads.sha256.json",
      combined: THREADS_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /lean mask began to be fitted to the picture's size/,
    );
  });

  it("has the same keys in both, and only the plans (A) moved, each listed in the new fixture", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    for (const name of ["B", "C", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_FIT,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved every plan of section A whose zooming clip takes the lean mask, each fitting the mask to the picture and taking it only at the size the probe read, the aperture geq cutting every other size, and no other; with the mask merged as before, every plan of A is the threads fixture's, byte for byte", () => {
    const { before, moved } = both();
    const reach: string[] = [];
    for (const row of aRows()) {
      let plan: RenderPlan;
      try {
        plan = buildA(row);
      } catch (error) {
        // A refusal is behaviour too: the same refusal before and after.
        const refused = digest({ threw: error instanceof Error ? error.message : String(error) }, [
          "threw",
        ]).hash;
        expect(before.hashes[row.key], `${row.key}: the same refusal`).toBe(refused);
        continue;
      }
      // Reversing only this change gives back the threads fixture, for every key.
      expect(
        hashOf(beforeTheFit(plan)),
        `${row.key}: the plan with the lean mask merged as before`,
      ).toBe(before.hashes[row.key]);
      const { gates, fitted, cut } = maskMergesOf(plan);
      if (gates.length === 0) {
        expect(fitted + cut.length, `${row.key}: a fit without a merge`).toBe(0);
        continue;
      }
      reach.push(row.key);
      // The mask is drawn for the size the probe read (the async boundary's answer), and every merge takes it only at that size; every one is
      // fitted to the picture first, and has the aperture geq behind it, off at that size.
      const [width, height] = pretendProbe(row.canvas).scaled;
      for (const gate of gates)
        expect(gate, `${row.key}: a merge taken at the probe's size only`).toEqual({
          width,
          height,
        });
      expect(fitted, `${row.key}: every mask fitted to the picture`).toBe(gates.length);
      expect(cut, `${row.key}: the aperture cut off the probe's size`).toEqual(
        gates.map(() => ({ width, height })),
      );
      expect(row.opt.lean, `${row.key}: only a build with the answers takes the mask`).toBe(
        "probed",
      );
      expect(row.shape, `${row.key}: only a zooming cover box takes the mask`).toBe("kenburns");
    }
    expect(reach.length).toBe(MOVED_BY_THE_FIT.A);
    expect(movedIn(moved, "A")).toEqual(reach.sort());
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// What the time from this PC's own exports moved (art-daddy/backlog#366 and #521, 24 Dec 2026): the mask-fit fixture against the one printed after
// it (both read from disk), and every answer that moved built again with that time switched off
// ---------------------------------------------------------------------------------------------------------------------

/** How many keys of each section differ between the two fixtures. No plan (A) moves: the command builder reads no estimate. The answers of the
 *  encoder choice (B, D) and the export calls (C) of a PC with exports of its own move by the times they carry, the ones a person reads (a call
 *  of section C whose PC has a measurement and that is admitted: its record and its choice carry the time, and its reply no longer tells the
 *  assistant the time of its one export of that kind, now a rough guess; a refused one asks with the decision estimate's time, as before); and
 *  some answers of the encoder choice on an odd canvas, whose dialog reads the even picture the render composites (art-daddy/backlog#521), of a
 *  PC with exports or without. Printed again for round 3 of the review of art-daddy/artdaddy#303 (a time is sure only from FEW_EXPORTS exports of
 *  exactly its kind, and a rough one is kept within FEW_EXPORTS_REACH times the guess without history). A later change of the rule shows up as
 *  a change of these numbers. */
const MOVED_BY_THE_PACE: Record<SectionName, number> = { A: 0, B: 2998, C: 1050, D: 956 };

/** Of those, the keys that move with the time from this PC's own exports switched off (estimateRule.ts): answers of the encoder choice on an odd
 *  canvas only. The dialog reads the even picture the render composites there, where it read the authored one: an export records the picture it
 *  delivered (render.ts, its plan's output, which is the composited one) and this guard's measurements name the authored picture (`sampleOf`), so
 *  those answers stop reading them; and the guess of a PC with none is made for the even picture. */
const MOVED_BY_THE_PICTURE: Record<SectionName, number> = { A: 0, B: 188, C: 0, D: 30 };

/** What a key's tags say of its encoder (which one, why, and the processor's faster setting), and everything they say besides. */
function settingOf(tags: string[]): { setting: string; besides: string[] } {
  const ofSetting = (tag: string) =>
    tag.startsWith("encoder:") || tag.startsWith("reason:") || tag === "faster";
  return {
    setting: tags.filter(ofSetting).sort().join(" "),
    besides: tags.filter((tag) => !ofSetting(tag)),
  };
}

/** A value without the times it carries (`fullSeconds`, `fastSeconds`): what an answer whose time alone moved keeps. */
function besidesTheTime(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => besidesTheTime(item));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "fullSeconds" && key !== "fastSeconds")
        .map(([key, item]) => [key, besidesTheTime(item)]),
    );
  return value;
}

/** `work` with the time from this PC's own exports switched off (estimateRule.ts), the rule this build ships put back after it. */
async function withTheTimeOff<T>(work: () => Promise<T>): Promise<T> {
  estimateRule.PC_CORRECTED_ESTIMATE = false;
  try {
    return await work();
  } finally {
    estimateRule.PC_CORRECTED_ESTIMATE = true;
  }
}

describe("what the time from this PC's own exports moved: the mask-fit fixture against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(MASKFIT_FIXTURE);
    const now = readFixture(PACE_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the mask-fit fixture as the record, and the new one names it as its origin", () => {
    const { before, now } = both();
    expect(combinedOf(before.hashes), "the mask-fit fixture's own lines").toBe(MASKFIT_COMBINED);
    expect(before.combined).toBe(MASKFIT_COMBINED);
    expect(before.derivedFrom?.file).toBe("exportFullGuard.threads.sha256.json");
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.maskfit.sha256.json",
      combined: MASKFIT_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(/from this PC's own exports/);
  });

  it("has the same keys in both, each moved key listed in the new fixture, and moved nothing of a PC with no exports but on an odd canvas", () => {
    const { before, now, moved } = both();
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_PACE,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
    // Only an export call whose PC has a measurement moved: its record and its choice carry the time a person reads. One of those that did not
    // move is a refused call, whose question says the decision estimate's time as before (the test of the export calls runs each of them).
    for (const key of movedIn(moved, "C"))
      expect(field(key, "hist"), `${key}: a PC with no exports of its own`).toBe("slow");
    // A PC with no exports of its own gets the guess as before: only the even picture of an odd canvas moved its answers.
    const canvases = new Map(CANVASES.map((canvas) => [canvasId(canvas), canvas]));
    for (const key of moved.filter((one) => field(one, "hist") === "none"))
      expect(
        /^[BD]\|/.test(key) && oddCanvas(canvases.get(key.split("|")[1])!),
        `${key}: a PC with no exports of its own`,
      ).toBe(true);
  });

  it("with the time from this PC's own exports switched off, every answer of the encoder choice (B, D) is the mask-fit fixture's, byte for byte, but some on an odd canvas, whose dialog reads the even picture the render composites", async () => {
    const { before, now } = both();
    const byThePicture: Record<SectionName, string[]> = { A: [], B: [], C: [], D: [] };
    await withTheTimeOff(async () => {
      for (const name of ["B", "D"] as const)
        for (const row of bRows(name)) {
          if ((await runB(row)).hash === before.hashes[row.key]) continue;
          expect(oddCanvas(row.opt.canvas), `${row.key}: moved with the time off`).toBe(true);
          byThePicture[name].push(row.key);
        }
    });
    expect(Object.fromEntries(SECTIONS.map((name) => [name, byThePicture[name].length]))).toEqual(
      MOVED_BY_THE_PICTURE,
    );
    const reached = new Set(now.reachedKeys);
    for (const key of [...byThePicture.B, ...byThePicture.D])
      expect(reached.has(key), `${key}: listed in the new fixture`).toBe(true);
  }, 1_500_000);

  it("moved the export calls (C) by the times they carry and nothing else: no encoder, reason, setting, chip lookup or submitted command; with the time switched off, every call that moved is the mask-fit fixture's, byte for byte; and a call of a PC with a measurement that did not move is refused", async () => {
    const { before, now, moved } = both();
    const rows = new Map(cRows().map((row) => [row.key, row]));
    // Built again, a call is compared with the reply's mode and size taken out: these fixtures were printed before the reply named them
    // (art-daddy/backlog#609). The calls of a PC with a measurement that kept their hash: each is refused (its question reads the decision
    // estimate, the rule before), so no admitted call of such a PC records the time before by mistake.
    const kept = Object.keys(now.hashes).filter(
      (key) =>
        key.startsWith("C|") &&
        field(key, "hist") === "slow" &&
        now.hashes[key] === before.hashes[key],
    );
    for (const key of kept) {
      const on = await runC(rows.get(key)!);
      expect(on.extra?.beforeModeAndSize, `${key}: today`).toBe(now.hashes[key]);
      expect(on.tags, `${key}: kept its hash, so it is refused`).toContain("refused");
    }
    for (const key of movedIn(moved, "C")) {
      const off = await withTheTimeOff(() => runC(rows.get(key)!));
      const on = await runC(rows.get(key)!);
      expect(off.extra?.beforeModeAndSize, `${key}: with the time off`).toBe(before.hashes[key]);
      expect(on.extra?.beforeModeAndSize, `${key}: today`).toBe(now.hashes[key]);
      // The encoder, its reason and the processor's setting, and everything else its tags say (refused, submitted, the backend).
      expect(settingOf(on.tags), `${key}: what its tags say`).toEqual(settingOf(off.tags));
      const [then, today] = [JSON.parse(off.text), JSON.parse(on.text)] as Any[];
      expect(today.lookups, `${key}: the chip lookups`).toEqual(then.lookups);
      // The command the call submits, but for its record of the choice, and that record but for the times it carries.
      const command = (record: Any) => ({ ...record.submitted, telemetry: undefined });
      expect(command(today), `${key}: the submitted command`).toEqual(command(then));
      expect(
        besidesTheTime(today.submitted?.telemetry),
        `${key}: the record of the choice besides the times`,
      ).toEqual(besidesTheTime(then.submitted?.telemetry));
    }
  }, 1_500_000);

  it("moved the answers of the encoder choice (B, D) by the times they carry and nothing else: no encoder, reason, setting or chip lookup", async () => {
    const { now, moved } = both();
    const rows = new Map([...bRows("B"), ...bRows("D")].map((row) => [row.key, row]));
    for (const name of ["B", "D"] as const)
      for (const key of movedIn(moved, name)) {
        const off = await withTheTimeOff(() => runB(rows.get(key)!));
        const on = await runB(rows.get(key)!);
        expect(on.hash, `${key}: today`).toBe(now.hashes[key]);
        expect(settingOf(on.tags), `${key}: what its tags say`).toEqual(settingOf(off.tags));
        // The answer and the chip lookups made for it, but for the times.
        expect(besidesTheTime(JSON.parse(on.text)), `${key}: besides the time`).toEqual(
          besidesTheTime(JSON.parse(off.text)),
        );
      }
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// Quick export with the time from this PC's own exports (staging 0d1c183e merged in, 27 Dec 2026): the pace fixture against the one printed from
// the merged tree, the mode-threads fixture beside them (all read from disk), and every call of section C, the reply's two words taken out, against
// the pace fixture
// ---------------------------------------------------------------------------------------------------------------------

describe("what the reply's two words moved on top of the time from this PC's own exports: the pace fixture against the one printed from the merged tree", () => {
  const all = () => ({
    threads: readFixture(THREADS_FIXTURE),
    modeThreads: readFixture(MODE_THREADS_FIXTURE),
    pace: readFixture(PACE_FIXTURE),
    now: readFixture(FIXTURE),
  });

  it("keeps the pace fixture as the record, and the new one names it as its origin", () => {
    const { pace, now } = all();
    expect(combinedOf(pace.hashes), "the pace fixture's own lines").toBe(PACE_COMBINED);
    expect(pace.combined).toBe(PACE_COMBINED);
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.pace.sha256.json",
      combined: PACE_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toMatch(
      /Quick export .* the time from this PC's own exports/,
    );
  });

  it("has the same keys as the pace fixture, and only the export tool's calls (C) moved from it, each listed in the new fixture", () => {
    const { pace, now } = all();
    const moved = movedFrom(pace, now);
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(pace.hashes).sort());
    for (const name of ["A", "B", "D"] as const) expect(movedIn(moved, name)).toEqual([]);
    expect(Object.fromEntries(SECTIONS.map((name) => [name, movedIn(moved, name).length]))).toEqual(
      MOVED_BY_THE_MODE_IN_THE_REPLY,
    );
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("is the mode-threads fixture's call of section C wherever the time from this PC's own exports did not move it, and only there", () => {
    const { threads, modeThreads, pace, now } = all();
    const byTheTime: string[] = [];
    for (const key of Object.keys(now.hashes).filter((one) => one.startsWith("C|"))) {
      if (pace.hashes[key] !== threads.hashes[key]) {
        byTheTime.push(key);
        expect(now.hashes[key], `${key}: not the mode-threads fixture's`).not.toBe(
          modeThreads.hashes[key],
        );
      } else expect(now.hashes[key], `${key}: the mode-threads'`).toBe(modeThreads.hashes[key]);
    }
    expect(byTheTime.length).toBe(MOVED_BY_THE_PACE.C);
  });

  it("moved every call of section C by the reply's two words alone: with them taken out, each call is the pace fixture's, byte for byte; each says quality and the size of the file its command makes", async () => {
    const { pace, now } = all();
    const calls = Object.keys(now.hashes)
      .filter((key) => key.startsWith("C|"))
      .sort();
    const c = await sectionC();
    expect(Object.keys(c.hashes).sort()).toEqual(calls);
    for (const key of calls) {
      const extra = c.extras[key];
      expect(c.hashes[key], `${key}: the new fixture's`).toBe(now.hashes[key]);
      expect(
        extra?.beforeModeAndSize,
        `${key}: the call with the reply's mode and size taken out`,
      ).toBe(pace.hashes[key]);
      expect(extra?.mode, `${key}: the window's choice`).toBe("quality");
      expect(extra?.made, `${key}: the size of the file its command makes`).toMatch(/^\d+x\d+$/);
      expect(extra?.size, `${key}: the size the reply names`).toBe(extra?.made);
    }
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// A frugal build is today's lean command: every plan of section A built frugal, against THE FRUGAL FIXTURES (see the header): the one printed
// after the lean mask was fitted to the picture, from the bound's, from staging 0a8cffaf's. Recomputed here, so a later change to the builder that
// moves a frugal command fails here.
// ---------------------------------------------------------------------------------------------------------------------

/** What the frugal fixture printed after the bound on large pictures says of itself (kept as the record). */
const FRUGAL_LARGE_ABOUT =
  "Every plan of section A built frugal (render.ts rebuildFrugal, ExportOptions frugal: the lean attempt the app starts again after a memory " +
  "stop, and the build its check before a start picks when the memory is short), hashed whole like section A. Printed on 13 Dec 2026 " +
  "(art-daddy/backlog#599) from the frugal fixture of staging 0a8cffaf (art-daddy/artdaddy#152, the retry; 9 Dec 2026, art-daddy/backlog#474): " +
  "the same plans, but for a streamed export of a canvas above 4096 x 4096, drawn within the memory a 16 GB PC gives an export in its frugal " +
  "build as in the export it is built from (its producers hand the frames over raw, and when it delivers such a picture x264 runs on one thread " +
  "looking at most 10 frames ahead), so leaner than before. A frugal build is today's lean command, byte for byte: no later change may make one hungrier.";

/** What the frugal fixture printed after the lean mask was fitted to the picture says of itself (print mode writes it). */
const FRUGAL_ABOUT =
  "Every plan of section A built frugal (render.ts rebuildFrugal, ExportOptions frugal: the lean attempt the app starts again after a memory " +
  "stop, and the build its check before a start picks when the memory is short), hashed whole like section A. Printed on 23 Dec 2026 " +
  "(art-daddy/backlog#965, art-daddy/artdaddy#250) from the frugal fixture printed after the bound on large pictures (13 Dec 2026, " +
  "art-daddy/backlog#599): the same plans, but for a zooming clip's lean mask, fitted to the picture's size before it is merged and taken only at " +
  "the size it was drawn for, the aperture geq cutting the picture at any other size, so that the frugal build of a recording that changes its " +
  "frame size mid-stream does not fail. Not leaner: the fit keeps the picture's first frame as its size reference while the command runs, one " +
  "frame more per masked zoom, a fix without which the command fails. A frugal build is today's lean command, byte for byte: no later change may " +
  "make one hungrier.";

/** A row of section A built frugal: the plan `buildA` makes, rebuilt the way the app rebuilds it (`rebuildFrugal`), hashed whole. */
function runFrugal(row: ARow): Digest {
  try {
    const lean = rebuildFrugal(buildA(row));
    return digest(lean ?? { frugal: "none" }, []);
  } catch (error) {
    // A refusal is behaviour too: its message is what is pinned.
    return digest({ threw: error instanceof Error ? error.message : String(error) }, ["threw"]);
  }
}

describe("a frugal build is today's lean command: every plan of section A built frugal is the frugal fixture's", () => {
  it("is the frugal fixture key for key, no key more, none less, and its combined hash is the pinned one", () => {
    const now: Record<string, string> = {};
    for (const row of aRows()) now[`F|${row.key.slice("A|".length)}`] = runFrugal(row).hash;
    if (FRUGAL_PRINT_TO) {
      const hashes: Record<string, string> = {};
      for (const key of Object.keys(now).sort()) hashes[key] = now[key];
      const sections = { F: { count: Object.keys(hashes).length } };
      const text = `${JSON.stringify({ format: 1, about: FRUGAL_ABOUT, sections, combined: combinedOf(hashes), hashes }, null, 1)}\n`;
      mkdirSync(dirname(FRUGAL_PRINT_TO), { recursive: true });
      writeFileSync(FRUGAL_PRINT_TO, text, { encoding: "utf8" });
      return;
    }
    const fixture = readFixture(FRUGAL_FIXTURE);
    expect(fixture.format).toBe(1);
    expect(fixture.sections.F?.count, "the frugal fixture's own count").toBe(
      Object.keys(fixture.hashes).length,
    );
    expect(
      fixture.combined,
      "the frugal fixture's combined hash is the hash of its own lines",
    ).toBe(combinedOf(fixture.hashes));
    expect(fixture.combined, "the frugal fixture is not the one pinned in this file").toBe(
      FRUGAL_COMBINED,
    );
    const keys = [...new Set([...Object.keys(fixture.hashes), ...Object.keys(now)])].sort();
    const differ = keys.filter((key) => fixture.hashes[key] !== now[key]);
    expect(
      differ.length,
      `${differ.length} of ${keys.length} frugal plans differ from the frugal fixture's (${differ.filter((key) => now[key] === undefined).length} no longer built, ${differ.filter((key) => fixture.hashes[key] === undefined).length} not in the fixture). The first: ${differ.slice(0, 10).join(" ; ")}`,
    ).toBe(0);
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// What the bound on large pictures moved in a frugal build (art-daddy/backlog#599, 13 Dec 2026): staging 0a8cffaf's frugal fixture against the one
// printed after it (both read from disk). The one change that has moved a frugal key, toward a leaner command (see THE FRUGAL FIXTURES).
// ---------------------------------------------------------------------------------------------------------------------

/** How many frugal builds the bound on large pictures moved: those of streamed exports of a canvas above 4096 x 4096. */
const FRUGAL_MOVED_BY_THE_BOUND = 11;

describe("what the bound on large pictures moved in a frugal build: staging 0a8cffaf's frugal fixture against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(FRUGAL_0A8_FIXTURE);
    const now = readFixture(FRUGAL_LARGE_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps staging 0a8cffaf's frugal fixture as the record, the new one names it as its origin, with the same keys, and lists every key that moved", () => {
    const { before, now, moved } = both();
    expect(combinedOf(before.hashes), "the 0a8cffaf fixture's own lines").toBe(FRUGAL_0A8_COMBINED);
    expect(before.combined).toBe(FRUGAL_0A8_COMBINED);
    expect(combinedOf(now.hashes), "the bound's frugal fixture's own lines").toBe(
      FRUGAL_LARGE_COMBINED,
    );
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.frugal.sha256.json",
      combined: FRUGAL_0A8_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toBe(FRUGAL_LARGE_ABOUT);
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    expect(moved.length).toBe(FRUGAL_MOVED_BY_THE_BOUND);
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved only the frugal builds of streamed exports of a canvas above 4096 x 4096, each leaner (raw frames; x264 on one thread looking at most 10 frames ahead when it delivers such a picture); with the bound lifted every frugal build is staging 0a8cffaf's, byte for byte", () => {
    const { before, moved } = both();
    const reach: string[] = [];
    for (const row of aRows()) {
      const key = `F|${row.key.slice("A|".length)}`;
      let lean: RenderPlan | null;
      try {
        lean = rebuildFrugal(buildA(row));
      } catch (error) {
        // A refusal is behaviour too: the same refusal before and after.
        const refused = digest({ threw: error instanceof Error ? error.message : String(error) }, [
          "threw",
        ]).hash;
        expect(before.hashes[key], `${key}: the same refusal`).toBe(refused);
        continue;
      }
      // With the bound lifted, and the lean mask merged as it was then (`beforeTheFit`: the describe of the fit in a frugal build moved the masked
      // zooms later).
      expect(
        digest(lean === null ? { frugal: "none" } : beforeTheBound(beforeTheFit(lean)), []).hash,
        `${key}: the frugal build with the bound lifted`,
      ).toBe(before.hashes[key]);
      if (
        lean === null ||
        lean.transport !== "partition-pipes-v1" ||
        row.canvas.w * row.canvas.h <= LARGE_PICTURE
      )
        continue;
      reach.push(key);
      expectWithinTheBound(lean, key);
    }
    expect(reach.length).toBeGreaterThan(0);
    expect(moved).toEqual(reach.sort());
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// What fitting the lean mask to the picture moved in a frugal build (art-daddy/backlog#965, art-daddy/artdaddy#250, 23 Dec 2026): the bound's frugal
// fixture against the one printed after it (both read from disk). The one change that has moved a frugal key toward a hungrier command, because
// without it the command fails (see THE FRUGAL FIXTURES).
// ---------------------------------------------------------------------------------------------------------------------

/** How many frugal builds fitting the lean mask moved: those of the plans it moved in section A (MOVED_BY_THE_FIT). */
const FRUGAL_MOVED_BY_THE_FIT = 11;

describe("what fitting the lean mask to the picture moved in a frugal build: the bound's frugal fixture against the one printed after it", () => {
  const both = (): { before: Fixture; now: Fixture; moved: string[] } => {
    const before = readFixture(FRUGAL_LARGE_FIXTURE);
    const now = readFixture(FRUGAL_FIXTURE);
    const moved = Object.keys(now.hashes)
      .filter((key) => now.hashes[key] !== before.hashes[key])
      .sort();
    return { before, now, moved };
  };

  it("keeps the bound's frugal fixture as the record, the new one names it as its origin, with the same keys, and lists every key that moved", () => {
    const { before, now, moved } = both();
    expect(combinedOf(before.hashes), "the bound's frugal fixture's own lines").toBe(
      FRUGAL_LARGE_COMBINED,
    );
    expect(before.combined).toBe(FRUGAL_LARGE_COMBINED);
    expect(before.derivedFrom?.file).toBe("exportFullGuard.frugal.sha256.json");
    expect(now.derivedFrom).toEqual({
      file: "exportFullGuard.frugal-large.sha256.json",
      combined: FRUGAL_LARGE_COMBINED,
    });
    expect(now.about, "the new fixture says why it exists").toBe(FRUGAL_ABOUT);
    expect(Object.keys(now.hashes).sort()).toEqual(Object.keys(before.hashes).sort());
    expect(moved.length).toBe(FRUGAL_MOVED_BY_THE_FIT);
    expect(moved).toEqual([...(now.reachedKeys ?? [])].sort());
    expect(new Set(now.reachedKeys).size, "a key is listed once").toBe(now.reachedKeys!.length);
  });

  it("moved only the frugal builds of the plans the fit moved in section A, each fitting the mask to the picture and taking it only at the size the probe read, the aperture geq cutting every other size; with the mask merged as before every frugal build is the bound's frugal fixture's, byte for byte", () => {
    const { before, moved } = both();
    const threads = readFixture(THREADS_FIXTURE);
    const fit = readFixture(MASKFIT_FIXTURE);
    const movedInA = Object.keys(fit.hashes)
      .filter((key) => key.startsWith("A|") && fit.hashes[key] !== threads.hashes[key])
      .map((key) => `F|${key.slice("A|".length)}`)
      .sort();
    const reach: string[] = [];
    for (const row of aRows()) {
      const key = `F|${row.key.slice("A|".length)}`;
      let lean: RenderPlan | null;
      try {
        lean = rebuildFrugal(buildA(row));
      } catch (error) {
        // A refusal is behaviour too: the same refusal before and after.
        const refused = digest({ threw: error instanceof Error ? error.message : String(error) }, [
          "threw",
        ]).hash;
        expect(before.hashes[key], `${key}: the same refusal`).toBe(refused);
        continue;
      }
      expect(
        digest(lean === null ? { frugal: "none" } : beforeTheFit(lean), []).hash,
        `${key}: the frugal build with the lean mask merged as before`,
      ).toBe(before.hashes[key]);
      if (lean === null) continue;
      const { gates, fitted, cut } = maskMergesOf(lean);
      if (gates.length === 0) {
        expect(fitted + cut.length, `${key}: a fit without a merge`).toBe(0);
        continue;
      }
      reach.push(key);
      const [width, height] = pretendProbe(row.canvas).scaled;
      for (const gate of gates)
        expect(gate, `${key}: a merge taken at the probe's size only`).toEqual({ width, height });
      expect(fitted, `${key}: every mask fitted to the picture`).toBe(gates.length);
      expect(cut, `${key}: the aperture cut off the probe's size`).toEqual(
        gates.map(() => ({ width, height })),
      );
    }
    expect(reach.length).toBe(FRUGAL_MOVED_BY_THE_FIT);
    expect(moved).toEqual(reach.sort());
    expect(moved, "the frugal builds of the plans the fit moved in section A").toEqual(movedInA);
  }, 1_500_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// THE BUDGET WALK (art-daddy/backlog#474, fix 3; see the header): every plan of section A with its sources described, built again under a ceiling
// the way the export's planner builds it (render.ts `rebuildWithin`), against today's plan, section A's fixture and the frugal fixture. It reads
// the two fixtures and writes nothing.
// ---------------------------------------------------------------------------------------------------------------------

/** The free memory of a PC with room (its ceiling is the 8 GiB cap) and of one with little (a ceiling of 2.25 GiB). */
const BUDGET_FREE_GIB = [32, 3] as const;

/** The project with each video clip's source described as the export's load describes it (decodedFrames.ts `noteDecodedFrames`): a picture
 *  of the canvas's size at 8 bits 4:2:0. */
function withSourceFrames(timeline: Timeline): Timeline {
  const { width, height } = timeline.canvas;
  for (const track of timeline.tracks ?? [])
    for (const clip of track.clips ?? [])
      if (clipKind(clip) === "video")
        (clip as Any)[DECODED_FRAME_FIELD] = { width, height, pixFmt: "yuv420p" };
  return timeline;
}

/** Every `-i` of a command, with its own options: what comes before it since the input before it. */
function inputsOf(args: readonly string[]): { path: string; options: string[] }[] {
  const out: { path: string; options: string[] }[] = [];
  let start = 0;
  args.forEach((arg, index) => {
    if (arg !== "-i") return;
    out.push({ path: args[index + 1], options: args.slice(start, index) });
    start = index + 2;
  });
  return out;
}

/** An input's decoder threads (null: none named, ffmpeg's own count) and its other options. */
function decoderThreadsOf(options: readonly string[]): { threads: number | null; rest: string[] } {
  const at = options.lastIndexOf("-threads:v");
  return {
    threads: at >= 0 ? Number(options[at + 1]) : null,
    rest: at >= 0 ? [...options.slice(0, at), ...options.slice(at + 2)] : [...options],
  };
}

/** A plan's frugal build, hashed as the frugal fixture hashes it (`runFrugal`), but for what art-daddy/backlog#1100 adds (keptGraph.ts). */
function frugalHashOf(plan: RenderPlan): string {
  try {
    return digest(withoutKeptGraph(rebuildFrugal(plan)) ?? { frugal: "none" }, []).hash;
  } catch (error) {
    return digest({ threw: error instanceof Error ? error.message : String(error) }, ["threw"])
      .hash;
  }
}

describe("the budget walk: what a memory ceiling moves in every plan of section A, and that a frugal build never takes it (art-daddy/backlog#474, fix 3)", () => {
  it("moves only the clips' decoder threads of a one-pass command the graphics chip encodes, never below today's count, and such a plan spends extra memory; every frugal build under a ceiling is the frugal fixture's", () => {
    const main = readFixture(FIXTURE);
    const frugal = readFixture(FRUGAL_FIXTURE);
    const moved: Record<string, number> = {};
    let rows = 0;
    let refused = 0;
    let movedPlans = 0;
    for (const row of aRows()) {
      rows++;
      const key = row.key;
      const frugalKey = `F|${key.slice("A|".length)}`;
      let today: RenderPlan;
      try {
        today = buildA(row, { dress: withSourceFrames });
      } catch (error) {
        // A refusal is the same refusal whatever its sources are: section A's message, and the frugal fixture's.
        const threw = digest({ threw: error instanceof Error ? error.message : String(error) }, [
          "threw",
        ]).hash;
        expect(threw, `${key}: refused otherwise`).toBe(main.hashes[key]);
        expect(threw, `${frugalKey}: refused otherwise`).toBe(frugal.hashes[frugalKey]);
        refused++;
        continue;
      }
      // Without a ceiling the sources' description only keeps their graph (art-daddy/backlog#1100): but for that, the plan is section A's, byte for
      // byte.
      expect(
        hashOf(withoutKeptGraph(today)),
        `${key}: the description of its sources alone moved the plan`,
      ).toBe(main.hashes[key]);
      const onePassOnChip =
        (today.encoder ?? "").startsWith("chip-") && !today.transport && !today.steps?.length;
      for (const free of BUDGET_FREE_GIB) {
        const what = `${key} at ${free} GiB free`;
        const within = rebuildWithin(today, ceilingBytes(free * GIB));
        if (!within) throw new Error(`${what}: no plan under the ceiling`);
        // Its frugal build is today's lean command: the frugal fixture's, whatever the ceiling.
        expect(frugalHashOf(within), `${what}: its frugal build`).toBe(frugal.hashes[frugalKey]);
        if (within === today) continue;
        // Moved: only a one-pass command the graphics chip encodes,
        expect(onePassOnChip, `${what}: not a one-pass command the graphics chip encodes`).toBe(
          true,
        );
        // only its arguments,
        expect(hashOf({ ...within, args: [] }), `${what}: more than its arguments`).toBe(
          hashOf({ ...today, args: [] }),
        );
        const tail = (args: readonly string[]) => args.slice(args.lastIndexOf("-i") + 2);
        expect(tail(within.args), `${what}: its graph, maps, encoder or output`).toEqual(
          tail(today.args),
        );
        // of them only the decoder threads of its clips' videos, each raised above today's count,
        const before = inputsOf(today.args);
        const after = inputsOf(within.args);
        expect(
          after.map((input) => input.path),
          `${what}: its inputs`,
        ).toEqual(before.map((input) => input.path));
        const clips = new Set(today.sources.map((source) => source.path));
        let raised = 0;
        after.forEach((input, at) => {
          const now = decoderThreadsOf(input.options);
          const then = decoderThreadsOf(before[at].options);
          expect(now.rest, `${what}: the other options of ${input.path}`).toEqual(then.rest);
          if (now.threads === then.threads) return;
          expect(
            clips.has(input.path) && !today.stillImages.includes(input.path),
            `${what}: ${input.path} is not a clip's video`,
          ).toBe(true);
          expect(
            now.threads ?? Infinity,
            `${what}: ${input.path} below today's count`,
          ).toBeGreaterThan(then.threads ?? Infinity);
          raised++;
        });
        expect(raised, what).toBeGreaterThan(0);
        // and it spends extra memory: a stop at the memory cap starts it again frugal, on the command checked above.
        expect(spendsExtraMemory(within), `${what}: spends extra memory`).toBe(true);
        movedPlans++;
        const kind = `${free} GiB free|${canvasId(row.canvas)}|${row.shape}|${today.encoder}|rung ${today.rung ?? 0}`;
        moved[kind] = (moved[kind] ?? 0) + 1;
      }
    }
    console.log(
      `[budget walk] ${rows} plans of section A (${refused} refused), ${movedPlans} moved under the ${BUDGET_FREE_GIB.length} ceilings, by kind: ${JSON.stringify(moved, null, 1)}`,
    );
    expect(rows, "every key of the frugal fixture is walked").toBe(
      Object.keys(frugal.hashes).length,
    );
    // The rule is not vacuous: the walk reaches plans the budget moves.
    expect(movedPlans).toBeGreaterThan(0);
  }, 1_500_000);
});
