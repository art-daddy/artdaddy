// Which video codecs this web view's own decoder plays faithfully. Each answer comes from decoding a small check clip
// and reading its colours back, once a session (h264Support.ts). A codec with a check plays from its original only
// where its check passed; a codec in the preview's list with no check (mediaProxy.ts) plays everywhere. The answers
// also name the markers that record what was decided for each video (proxyPaths.ts), so a video looked at under
// other answers (a PC whose check now passes, a project opened on another PC) is looked at again.
//
// A second check, another codec or another kind of the same one, is one more entry in CHECKS and its clip.
import { highH264DecodesCorrectly } from "./h264Support";

/** ffprobe's codec name -> whether this web view decodes that codec correctly. */
const CHECKS = { h264: highH264DecodesCorrectly } as const;

export type CheckedCodec = keyof typeof CHECKS;
/** What every check answered on this web view, this session. */
export type DecodeAnswers = Readonly<Record<CheckedCodec, boolean>>;

/** Every check's answer. The checks run side by side, each once a session. */
export async function decodeAnswers(): Promise<DecodeAnswers> {
  const codecs = Object.keys(CHECKS) as CheckedCodec[];
  const passed = await Promise.all(codecs.map((codec) => CHECKS[codec]()));
  return Object.fromEntries(codecs.map((codec, i) => [codec, passed[i]])) as DecodeAnswers;
}

/** False for a codec whose check failed here; true for one whose check passed, or that no check covers. */
export function decodesHere(codec: string, answers: DecodeAnswers): boolean {
  return !Object.hasOwn(answers, codec) || answers[codec as CheckedCodec];
}

/** True when no check failed. A video not looked at yet may then play from its original meanwhile; otherwise it
 *  could be of a codec this web view decodes wrongly, and is withheld until it has been looked at. */
export function noCheckFailed(answers: DecodeAnswers): boolean {
  return Object.values(answers).every(Boolean);
}
