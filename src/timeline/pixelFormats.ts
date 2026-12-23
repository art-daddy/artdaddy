// Pixel formats by what they carry. Pure (no imports), so the render builder and the source-facts reader can both use it without pulling each other in.
const NO_ALPHA =
  /^(yuvj?4(20|22|44)p(9|10|12|14|16)?(le|be)?|nv12|nv21|p010(le|be)?|gray(8|9|10|12|16)?(le|be)?|gbrp(9|10|12|14|16)?(le|be)?|rgb24|bgr24|rgb48(le|be)|bgr48(le|be)|rgb0|bgr0|0rgb|0bgr|uyvy422|yuyv422|yvyu422)$/;
const ALPHA =
  /^(yuva4(20|22|44)p(9|10|12|16)?(le|be)?|ya8|ya16(le|be)|gbrap(10|12|16)?(le|be)?|rgba(64)?(le|be)?|bgra(64)?(le|be)?|argb|abgr|ayuv(64)?(le)?)$/;

/** Whether a pixel format carries an alpha plane: true or false for a format this table knows, null for any other (palette formats among them: a palette may or may
 *  not hold transparency, so it is unknown, not "no"). */
export function pixFmtHasAlpha(pixFmt: unknown): boolean | null {
  if (typeof pixFmt !== "string") return null;
  if (ALPHA.test(pixFmt)) return true;
  if (NO_ALPHA.test(pixFmt)) return false;
  return null;
}

// Codecs whose ffmpeg decoder does not bring an alpha plane in partway through a stream (HEVC's alpha layer is declared in its parameter sets, so
// the first frame shows it; a join that changes them is the residual). PNG, ProRes, QuickTime Animation, VP8/VP9, MJPEG, GIF and the rest can
// turn see-through after an opaque first frame.
const NEVER_ALPHA_CODEC = /^(h264|hevc|mpeg4|mpeg1video|mpeg2video)$/;

/** Whether every frame a source gives the export is opaque, as ffmpeg's answer about its first frame shows it (leanProbe.ts): that frame has no
 *  alpha plane, and either it is the file's only frame or the file's codec never brings one in later (art-daddy/backlog#772). */
export function opaqueThroughout(probed: {
  fmt: string;
  codec: string | null;
  single: boolean;
}): boolean {
  if (pixFmtHasAlpha(probed.fmt) !== false) return false;
  return probed.single || (probed.codec !== null && NEVER_ALPHA_CODEC.test(probed.codec));
}
