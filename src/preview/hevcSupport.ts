import { type CheckOutcome, decodesCorrectly } from "./checkClip";

let outcome: Promise<CheckOutcome> | undefined;
const checked = (): Promise<CheckOutcome> =>
  (outcome ??= decodesCorrectly(new URL("./hevcCheck.mp4", import.meta.url).href));

/** Whether this web view's own decoder plays 8-bit HEVC (Main, in an `hvc1` sample entry) in its true colours: it
 *  decodes the four-colour check clip and reads its corners back. Asked once a session. A web view on Windows decodes
 *  HEVC only through a licensed HEVC Video Extension, a Mac's through VideoToolbox; the lab PC's WebView2 158 cannot. */
export async function hevcDecodesCorrectly(): Promise<boolean> {
  return (await checked()) === "passed";
}

/** Whether this web view's decoder refuses HEVC outright, as the lab PC's does: it then shows no HEVC picture at all,
 *  wrong or right, so a video not looked at yet need not wait for that (nativeDecode.ts). */
export async function hevcRefused(): Promise<boolean> {
  return (await checked()) === "refused";
}
