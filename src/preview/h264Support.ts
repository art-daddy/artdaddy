import { decodesCorrectly } from "./checkClip";

let calibration: Promise<boolean> | undefined;

/** Whether this web view's own decoder plays High-profile H.264 in its true colours. Asked once a session. */
export function highH264DecodesCorrectly(): Promise<boolean> {
  calibration ??= decodesCorrectly(new URL("./h264Calibration.mp4", import.meta.url).href).then(
    (outcome) => outcome === "passed",
  );
  return calibration;
}
