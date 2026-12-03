// Which video codecs this web view's own decoder plays faithfully. Each answer comes from decoding a small check clip
// and reading its colours back, once a session (checkClip.ts: h264Calibration.mp4, hevcCheck.mp4). A codec with a check
// plays from its original only where its check passed, and only of the kind of stream its clip proves (decodeKinds.ts);
// a codec in the preview's list with no check (mediaProxy.ts) plays everywhere. The answers also name the markers that
// record what was decided for each video (proxyPaths.ts), so a video looked at under other answers (a PC whose check
// now passes, a project opened on another PC) is looked at again.
//
// A second check, another codec or another kind of the same one, is one more entry in CHECKS and its clip.
import { provenH264, provenHevc, type StreamFacts } from "./decodeKinds";
import { highH264DecodesCorrectly } from "./h264Support";
import { hevcDecodesCorrectly, hevcRefused } from "./hevcSupport";

interface Check {
  /** Whether this web view decodes the check clip in its true colours. */
  passes: () => Promise<boolean>;
  /** Whether a stream is of the kind that clip proves. */
  proves: (stream: StreamFacts) => boolean;
  /** Whether a failed check failed because this web view's decoder refuses the codec outright: it then shows no
   *  picture of it at all. Without it, any failure counts as one that could show a wrong picture. */
  refused?: () => Promise<boolean>;
}

/** ffprobe's codec name -> its check. H.264's failure always withholds what has not been looked at (its decoder is
 *  there and may draw wrong colours, art-daddy/backlog#294); HEVC's need not, where the web view refuses HEVC. */
const CHECKS = {
  h264: { passes: highH264DecodesCorrectly, proves: provenH264 },
  hevc: { passes: hevcDecodesCorrectly, proves: provenHevc, refused: hevcRefused },
} as const satisfies Record<string, Check>;

export type CheckedCodec = keyof typeof CHECKS;
/** What every check answered on this web view, this session. */
export type DecodeAnswers = Readonly<Record<CheckedCodec, boolean>>;

/** Every check's answer. The checks run side by side, each once a session. */
export async function decodeAnswers(): Promise<DecodeAnswers> {
  const codecs = Object.keys(CHECKS) as CheckedCodec[];
  const passed = await Promise.all(codecs.map((codec) => CHECKS[codec].passes()));
  return Object.fromEntries(codecs.map((codec, i) => [codec, passed[i]])) as DecodeAnswers;
}

/** Whether `stream` plays from its original here: true when no check covers its codec, or when its codec's check
 *  passed and the stream is of the kind that check's clip proves; false otherwise. */
export function decodesHere(stream: StreamFacts, answers: DecodeAnswers): boolean {
  if (!Object.hasOwn(CHECKS, stream.codec)) return true;
  const codec = stream.codec as CheckedCodec;
  return answers[codec] && CHECKS[codec].proves(stream);
}

/** True when no check failed in a way that could show a wrong picture: each passed, or failed because this web view
 *  refuses its codec outright (HEVC on most Windows PCs). A video not looked at yet may then play from its original
 *  meanwhile; otherwise it could be of a codec this web view decodes wrongly, and is withheld until it has been looked
 *  at. So a PC that cannot decode HEVC at all plays a new H.264 at once, as it did before the HEVC check. */
export async function unexaminedMayPlay(answers: DecodeAnswers): Promise<boolean> {
  for (const codec of Object.keys(CHECKS) as CheckedCodec[]) {
    if (answers[codec]) continue;
    const check: Check = CHECKS[codec];
    if (!check.refused || !(await check.refused())) return false;
  }
  return true;
}
