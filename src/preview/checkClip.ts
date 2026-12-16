import { PreviewFailureError } from "./previewFailure";
import { VideoSource } from "./videoSource";

/** What one check found: its clip decoded in its true colours; this web view's decoder said it does not decode that
 *  stream at all (or there is no decoder), so nothing wrong can show; or anything else (wrong colours, no frame, an
 *  error, no answer in time). */
export type CheckOutcome = "passed" | "refused" | "failed";

/** Whether the four-colour check clip at `url` decodes here, its corners in their true colours. Each check of
 *  nativeDecode.ts is its own clip, made the same way (h264Calibration.mp4, hevcCheck.mp4), and asked through here. */
export async function decodesCorrectly(url: string): Promise<CheckOutcome> {
  if (typeof VideoDecoder === "undefined" || typeof OffscreenCanvas === "undefined")
    return "refused";
  const source = new VideoSource(url);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("pixel check timed out")), 4000);
  });
  try {
    await Promise.race([source.whenReady(), deadline]);
    const frame = await Promise.race([source.frameAt(0), deadline]);
    if (!frame) return "failed";
    const canvas = new OffscreenCanvas(frame.displayWidth, frame.displayHeight);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return "failed";
    context.drawImage(frame, 0, 0);
    const corners = [
      [0.25, 0.25, 224, 16, 16],
      [0.75, 0.25, 16, 224, 16],
      [0.25, 0.75, 16, 16, 224],
      [0.75, 0.75, 240, 240, 240],
    ];
    const right = corners.every(([x, y, red, green, blue]) => {
      const pixel = context.getImageData(
        Math.floor(x * canvas.width),
        Math.floor(y * canvas.height),
        1,
        1,
      ).data;
      return Math.hypot(pixel[0] - red, pixel[1] - green, pixel[2] - blue) < 80;
    });
    return right ? "passed" : "failed";
  } catch (error) {
    return error instanceof PreviewFailureError && error.reason === "unsupported"
      ? "refused"
      : "failed";
  } finally {
    clearTimeout(timer);
    source.close();
  }
}
