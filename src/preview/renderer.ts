// WebGL2 compositor: draws a Scene's z-ordered layers into a canvas. Straight
// (non-premultiplied) sRGB alpha-over — matching ffmpeg's default `overlay`
// (non-linear space) so the preview and the ffmpeg export agree. No happy-dom
// WebGL, so this is validated in a real browser (excluded from unit coverage).
import type { Scene } from "./scene";
import { NEUTRAL_FX } from "./scene";
import { KEY_GLSL } from "./chromaKey";
import { ORIENT_GLSL, type Orientation, UPRIGHT } from "./orientation";
import { smaller, timesSmaller, type Size } from "./previewBudget";
import { assertNever } from "../timeline/transition";
import type { BlendKind } from "../timeline/renderPlan";

const VERT = `#version 300 es
in vec2 a_pos;            // unit quad 0..1
uniform vec2 u_canvas;    // canvas size in px
uniform vec4 u_dst;       // x,y,w,h in canvas px (top-left origin)
uniform vec4 u_src;       // x,y,w,h in 0..1 of the SHOWN picture (top-left origin)
uniform float u_rotate;   // radians, clockwise (screen space); 0 = none
out vec2 v_uv;
out vec2 v_quad;
void main() {
  vec2 px = u_dst.xy + a_pos * u_dst.zw;
  vec2 c = u_dst.xy + 0.5 * u_dst.zw;   // rotate about the quad centre (= box centre)
  float s = sin(u_rotate), co = cos(u_rotate);
  vec2 d = px - c;
  px = c + vec2(co * d.x - s * d.y, s * d.x + co * d.y);
  vec2 ndc = vec2(px.x / u_canvas.x * 2.0 - 1.0, 1.0 - px.y / u_canvas.y * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_uv = u_src.xy + a_pos * u_src.zw;
  v_quad = a_pos;
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec2 v_quad;
uniform sampler2D u_tex;
uniform float u_opacity;
uniform vec4 u_eq;         // brightness, contrast, saturation, gamma (identity 0,1,1,1)
uniform float u_exposure;  // stops; 0 = none
uniform vec3 u_wb;         // white-balance rgb gain; (1,1,1) = none
uniform vec4 u_levels;     // inBlack, inWhite, outBlack, outWhite; (0,1,0,1) = none
uniform vec2 u_hs;         // highlights, shadows; (0,0) = none
uniform int u_transMode; // 0 none/opacity, 1 wipe-l, 2 wipe-r, 3 whip (soft wipe-l)
uniform float u_transP;  // transition progress 0..1
uniform int u_solid;     // 1 = flat colour quad (dip-to-colour midpoint), ignore texture
uniform vec3 u_solidRGB;
uniform vec4 u_fx1;      // blur px, sharpen, grain 0..1, vignette 0..1
uniform vec4 u_fx2;      // glow strength, glow opacity (<0 = auto), clarity, dehaze
uniform vec4 u_fx3;      // motion smear px, denoise px, chroma similarity (<0 = off), chroma blend
uniform vec3 u_key;      // chroma key colour
uniform float u_time;    // seconds; animates grain
uniform sampler2D u_curve; // 256x1 tone ramp: rgb = per-channel, a = master
uniform int u_hasCurve;
uniform vec4 u_orient;   // how u_tex is stored relative to the shown picture (orientation.ts)
uniform float u_times;   // how many times smaller than its picture u_tex is held
out vec4 frag;
const vec3 LUMA = vec3(0.299, 0.587, 0.114);

${KEY_GLSL}

${ORIENT_GLSL}

// The source at a point of the SHOWN picture. EVERY read of u_tex goes through here: a decoded
// frame can be stored turned (a phone's portrait clip), and a read that skipped the turn would
// sample the frame on its side (UJ-015).
vec4 src(vec2 uv) { return texture(u_tex, artdaddy_tex_uv(uv, u_orient)); }
// The shown picture's size in its own pixels, however small it is held: a quarter turn shows the stored height across.
vec2 srcSize() {
  vec2 s = vec2(textureSize(u_tex, 0)) * u_times;
  return u_orient.x == 0.0 ? s.yx : s;
}

// Two 8-tap rings + centre: a cheap circular blur. The preview targets VISUAL
// equivalence with ffmpeg's gblur, not identical kernels, so a single-pass
// multi-tap avoids introducing offscreen framebuffers for the whole compositor.
vec3 ringBlur(vec2 uv, float radiusPx, vec2 aspect) {
  if (radiusPx <= 0.05) return src(uv).rgb;
  vec2 t = radiusPx / srcSize() * aspect;
  vec3 s = src(uv).rgb * 2.0;
  float wsum = 2.0;
  for (int r = 1; r <= 2; r++) {
    float fr = float(r) * 0.5;
    float w = 1.0 / (1.0 + fr * 2.0);
    for (int i = 0; i < 8; i++) {
      float ang = 6.2831853 * float(i) / 8.0;
      s += src(uv + vec2(cos(ang), sin(ang)) * t * fr).rgb * w;
      wsum += w;
    }
  }
  return s / wsum;
}

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

void main() {
  if (u_solid == 1) { frag = vec4(u_solidRGB, u_opacity); return; }
  float blurPx = u_fx1.x;
  float motionPx = u_fx3.x;
  float denoisePx = u_fx3.y;
  vec4 c = (blurPx + denoisePx) > 0.05
    ? vec4(ringBlur(v_uv, blurPx + denoisePx, vec2(1.0)), src(v_uv).a)
    : src(v_uv);
  // motion: ffmpeg tmix averages N PREVIOUS frames; a stateless draw can't, so this
  // approximates the look as a horizontal smear (preview != export, by design).
  if (motionPx > 0.05) c.rgb = ringBlur(v_uv, motionPx, vec2(1.0, 0.15));
  vec3 rgb = max(c.rgb, 0.0);
  rgb *= exp2(u_exposure);                             // exposure (stops)
  rgb *= u_wb;                                         // white balance (temp/tint)
  rgb = pow(rgb, vec3(1.0 / u_eq.w));                  // gamma
  rgb = (rgb - 0.5) * u_eq.y + 0.5;                    // contrast
  rgb = rgb + u_eq.x;                                  // brightness
  rgb = clamp((rgb - u_levels.x) / max(1e-4, u_levels.y - u_levels.x), 0.0, 1.0);
  rgb = rgb * (u_levels.w - u_levels.z) + u_levels.z;  // levels (black/white points)
  float lm = dot(rgb, LUMA);
  rgb += u_hs.y * 0.3 * (1.0 - smoothstep(0.0, 0.5, lm)); // shadows lift
  rgb += u_hs.x * 0.3 * smoothstep(0.5, 1.0, lm);         // highlights
  float luma = dot(rgb, LUMA);
  rgb = clamp(mix(vec3(luma), rgb, u_eq.z), 0.0, 1.0); // saturation
  if (u_hasCurve == 1) {                               // master then per-channel, as ffmpeg curves
    rgb = vec3(texture(u_curve, vec2(rgb.r, 0.5)).a,
               texture(u_curve, vec2(rgb.g, 0.5)).a,
               texture(u_curve, vec2(rgb.b, 0.5)).a);
    rgb = vec3(texture(u_curve, vec2(rgb.r, 0.5)).r,
               texture(u_curve, vec2(rgb.g, 0.5)).g,
               texture(u_curve, vec2(rgb.b, 0.5)).b);
  }

  // --- effects (ffmpeg applies these after the grade) ---
  float sharpen = u_fx1.y;
  if (sharpen > 0.001) {
    vec3 soft = ringBlur(v_uv, 2.0, vec2(1.0));
    rgb = clamp(rgb + (rgb - soft) * sharpen, 0.0, 1.0);
  }
  float clarity = u_fx2.z;
  if (abs(clarity) > 0.001) {
    vec3 wide = ringBlur(v_uv, 8.0, vec2(1.0));
    rgb = clamp(rgb + (rgb - wide) * clarity * 1.5, 0.0, 1.0);
  }
  float dehaze = u_fx2.w;
  if (abs(dehaze) > 0.001) {
    rgb = clamp((rgb - 0.5) * (1.0 + dehaze * 0.3) + 0.5, 0.0, 1.0);
    float dl = dot(rgb, LUMA);
    rgb = clamp(mix(vec3(dl), rgb, 1.0 + dehaze * 0.2), 0.0, 1.0);
  }
  float glow = u_fx2.x;
  if (glow > 0.001) {
    vec3 bloom = ringBlur(v_uv, 14.0 * min(1.0, glow + 0.2), vec2(1.0));
    float op = u_fx2.y >= 0.0 ? u_fx2.y : min(0.6, 0.2 + glow * 0.35);
    rgb = clamp(rgb + bloom * glow * op, 0.0, 1.0);   // screen-ish additive bloom
  }
  float grain = u_fx1.z;
  if (grain > 0.001) {
    float g = hash21(v_uv * srcSize() + fract(u_time) * 137.0) - 0.5;
    rgb = clamp(rgb + g * grain * 0.5, 0.0, 1.0);
  }
  float vig = u_fx1.w;
  if (vig > 0.001) {
    float d = length(v_quad - 0.5) * 1.41421356;
    rgb *= 1.0 - vig * smoothstep(0.35, 1.0, d);
  }

  float a = c.a * u_opacity;
  float sim = u_fx3.z;
  if (sim >= 0.0) {                                   // chroma key
    // Same metric and same ramp as ffmpeg's chromakey (see preview/chromaKey.ts). RGB distance
    // and a smoothstep here meant similarity described a different key in each backend.
    float bl = u_fx3.w;
    float d = artdaddy_key_dist(rgb, u_key);
    a *= bl > 0.0001 ? clamp((d - sim) / bl, 0.0, 1.0) : (d > sim ? 1.0 : 0.0);
  }
  if (u_transMode == 1) { if (v_quad.x > u_transP) discard; }             // wipe-l: reveal left p
  else if (u_transMode == 2) { if (v_quad.x < 1.0 - u_transP) discard; }  // wipe-r: reveal right p
  else if (u_transMode == 3) { a *= smoothstep(v_quad.x - 0.12, v_quad.x, u_transP); } // whip: soft left wipe
  frag = vec4(rgb, a);
}`;

const REDUCE_VERT = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0); }`;

// Each pixel is the average of the u_by x u_by it stands for. What is seen through counts by how much of it is seen, or a sticker
// would get an edge in the colour its file has where nothing is drawn.
const REDUCE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform int u_by;
out vec4 frag;
void main() {
  ivec2 last = textureSize(u_tex, 0) - 1;
  ivec2 from = ivec2(gl_FragCoord.xy) * u_by;
  vec4 sum = vec4(0.0);
  for (int y = 0; y < u_by; y++) {
    for (int x = 0; x < u_by; x++) {
      vec4 c = texelFetch(u_tex, min(from + ivec2(x, y), last), 0);
      sum += vec4(c.rgb * c.a, c.a);
    }
  }
  frag = vec4(sum.rgb / max(sum.a, 1e-6), sum.a / float(u_by * u_by));
}`;

export class PreviewRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly quad: WebGLBuffer;
  private readonly textures = new Map<string, WebGLTexture>();
  /** How each texture's pixels are stored, turned and how many times smaller than their picture,
   *  set by the SAME upload that put them there: it must travel with the pixels, never be looked
   *  up from the source. */
  private readonly stored = new Map<string, { orientation: Orientation; times: number }>();
  private readonly loc: Record<string, WebGLUniformLocation | null>;
  private readonly aPos: number;

  constructor(canvas: HTMLCanvasElement | OffscreenCanvas) {
    const gl = (canvas as HTMLCanvasElement).getContext("webgl2", {
      alpha: false,
      premultipliedAlpha: false,
    });
    if (!gl) throw new Error("WebGL2 is not available in this environment");
    this.gl = gl;
    this.program = this.link(VERT, FRAG);
    this.aPos = gl.getAttribLocation(this.program, "a_pos");
    this.quad = gl.createBuffer() as WebGLBuffer;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]),
      gl.STATIC_DRAW,
    );
    this.loc = {
      canvas: gl.getUniformLocation(this.program, "u_canvas"),
      dst: gl.getUniformLocation(this.program, "u_dst"),
      src: gl.getUniformLocation(this.program, "u_src"),
      rotate: gl.getUniformLocation(this.program, "u_rotate"),
      opacity: gl.getUniformLocation(this.program, "u_opacity"),
      eq: gl.getUniformLocation(this.program, "u_eq"),
      exposure: gl.getUniformLocation(this.program, "u_exposure"),
      wb: gl.getUniformLocation(this.program, "u_wb"),
      levels: gl.getUniformLocation(this.program, "u_levels"),
      hs: gl.getUniformLocation(this.program, "u_hs"),
      tex: gl.getUniformLocation(this.program, "u_tex"),
      transMode: gl.getUniformLocation(this.program, "u_transMode"),
      transP: gl.getUniformLocation(this.program, "u_transP"),
      solid: gl.getUniformLocation(this.program, "u_solid"),
      solidRGB: gl.getUniformLocation(this.program, "u_solidRGB"),
      fx1: gl.getUniformLocation(this.program, "u_fx1"),
      fx2: gl.getUniformLocation(this.program, "u_fx2"),
      fx3: gl.getUniformLocation(this.program, "u_fx3"),
      key: gl.getUniformLocation(this.program, "u_key"),
      time: gl.getUniformLocation(this.program, "u_time"),
      curve: gl.getUniformLocation(this.program, "u_curve"),
      hasCurve: gl.getUniformLocation(this.program, "u_hasCurve"),
      orient: gl.getUniformLocation(this.program, "u_orient"),
      times: gl.getUniformLocation(this.program, "u_times"),
    };
  }

  private link(vs: string, fs: string): WebGLProgram {
    const gl = this.gl;
    const compile = (type: number, src: string): WebGLShader => {
      const sh = gl.createShader(type) as WebGLShader;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(`shader compile failed: ${gl.getShaderInfoLog(sh)}`);
      }
      return sh;
    };
    const p = gl.createProgram() as WebGLProgram;
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(`program link failed: ${gl.getProgramInfoLog(p)}`);
    }
    return p;
  }

  hasTexture(source: string): boolean {
    return this.textures.has(source);
  }

  /** Drop cached textures by key. Needed when a rasterization INPUT changes
   *  globally — the caption faces finish loading after the first frames were
   *  already rasterized in the fallback font. */
  dropTextures(match: (source: string) => boolean): void {
    const gl = this.gl;
    for (const [key, tex] of [...this.textures]) {
      if (!match(key)) continue;
      gl.deleteTexture(tex);
      this.textures.delete(key);
      this.stored.delete(key);
    }
  }

  /** Hold the texture `source` `by` times smaller, at `size`. False when this graphics chip cannot; it stays as it is then. */
  shrinkTexture(source: string, size: Size, by: number): boolean {
    const from = this.textures.get(source);
    const kept = this.stored.get(source);
    const made = from && this.reduced(from, size, by);
    if (!made || !kept) return false;
    this.gl.deleteTexture(from);
    this.textures.set(source, made);
    this.stored.set(source, { ...kept, times: kept.times * by });
    return true;
  }

  /** Made when the first texture is held smaller: most projects never need it. */
  private reducer: WebGLProgram | null = null;

  /** `from`, `by` times smaller, as a new texture of `size`. `read` can take pixels from it before it is let go of. */
  private reduced(
    from: WebGLTexture,
    { w, h }: Size,
    by: number,
    read?: () => void,
  ): WebGLTexture | null {
    const gl = this.gl;
    this.reducer ??= this.link(REDUCE_VERT, REDUCE_FRAG);
    const to = gl.createTexture() as WebGLTexture;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, to);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.sampleSmoothly();
    const frame = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, to, 0);
    const possible = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    if (possible) {
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, w, h);
      gl.useProgram(this.reducer);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
      const at = gl.getAttribLocation(this.reducer, "a_pos");
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
      gl.bindTexture(gl.TEXTURE_2D, from);
      gl.uniform1i(gl.getUniformLocation(this.reducer, "u_tex"), 0);
      gl.uniform1i(gl.getUniformLocation(this.reducer, "u_by"), by);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      read?.();
    } else gl.deleteTexture(to);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(frame);
    return possible ? to : null;
  }

  private sampleSmoothly(): void {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** One reusable 256x1 ramp for tone curves (re-uploaded per graded layer). */
  private curve: WebGLTexture | null = null;
  private curveTex(): WebGLTexture {
    const gl = this.gl;
    if (!this.curve) {
      this.curve = gl.createTexture() as WebGLTexture;
      gl.bindTexture(gl.TEXTURE_2D, this.curve);
      this.sampleSmoothly();
    }
    return this.curve;
  }

  /** Upload (or replace) a source's texture. Straight alpha, top-left origin. `orientation` is how
   *  THESE pixels are stored relative to the picture they show: a decoded video frame passes its
   *  file's (VideoSource.orientation); anything already upright (images, posters, text) leaves it.
   *  `times` is how many times smaller than their picture they are. */
  setTexture(
    source: string,
    image: TexImageSource,
    orientation: Orientation = UPRIGHT,
    times = 1,
  ): void {
    const gl = this.gl;
    let tex = this.textures.get(source);
    if (!tex) {
      tex = gl.createTexture() as WebGLTexture;
      this.textures.set(source, tex);
    }
    this.stored.set(source, { orientation, times });
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    this.sampleSmoothly();
  }

  /** Composite the scene: black canvas + each layer alpha-over by z. The canvas has the scene's size, or is `times` smaller. */
  render(scene: Scene, times = 1): void {
    const gl = this.gl;
    const canvas = gl.canvas as HTMLCanvasElement | OffscreenCanvas;
    const { w: width, h: height } = smaller({ w: scene.width, h: scene.height }, times);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(this.aPos);
    gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 0, 0);
    gl.uniform2f(this.loc.canvas, scene.width, scene.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.loc.tex, 0);
    for (const layer of scene.layers) {
      const solid = layer.solid;
      const tex = solid ? null : this.textures.get(layer.source);
      if (!solid && !tex) continue; // textured layer whose asset isn't loaded yet
      if (layer.rotate !== 0) {
        // Clip the rotated quad to its axis-aligned box (ffmpeg ow=iw:oh=ih).
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(
          Math.round(layer.clipBox.x / times),
          Math.round((scene.height - layer.clipBox.y - layer.clipBox.h) / times),
          Math.round(layer.clipBox.w / times),
          Math.round(layer.clipBox.h / times),
        );
      } else {
        gl.disable(gl.SCISSOR_TEST);
      }
      if (tex) gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform4f(this.loc.dst, layer.dst.x, layer.dst.y, layer.dst.w, layer.dst.h);
      gl.uniform4f(this.loc.src, layer.src.x, layer.src.y, layer.src.w, layer.src.h);
      const held = solid ? undefined : this.stored.get(layer.source);
      const { m } = held?.orientation ?? UPRIGHT;
      gl.uniform4f(this.loc.orient, m[0], m[1], m[2], m[3]);
      gl.uniform1f(this.loc.times, held?.times ?? 1);
      gl.uniform1f(this.loc.rotate, layer.rotate);
      const tr = layer.transition;
      let transMode = 0;
      if (tr) {
        if (tr.kind === "wipe-l") transMode = 1;
        else if (tr.kind === "wipe-r") transMode = 2;
        else if (tr.kind === "whip") transMode = 3;
      }
      gl.uniform1f(this.loc.opacity, layer.opacity); // scene applied crossfade/dip ramps
      gl.uniform1i(this.loc.transMode, transMode);
      gl.uniform1f(this.loc.transP, tr ? tr.p : 1);
      gl.uniform1i(this.loc.solid, solid ? 1 : 0);
      if (solid) gl.uniform3f(this.loc.solidRGB, solid[0], solid[1], solid[2]);
      gl.uniform4f(this.loc.eq, layer.eq[0], layer.eq[1], layer.eq[2], layer.eq[3]);
      gl.uniform1f(this.loc.exposure, layer.exposure);
      gl.uniform3f(this.loc.wb, layer.wb[0], layer.wb[1], layer.wb[2]);
      gl.uniform4f(
        this.loc.levels,
        layer.levels[0],
        layer.levels[1],
        layer.levels[2],
        layer.levels[3],
      );
      gl.uniform2f(this.loc.hs, layer.hs[0], layer.hs[1]);
      const fx = layer.fx ?? NEUTRAL_FX;
      gl.uniform4f(this.loc.fx1, fx.a[0], fx.a[1], fx.a[2], fx.a[3]);
      gl.uniform4f(this.loc.fx2, fx.b[0], fx.b[1], fx.b[2], fx.b[3]);
      gl.uniform4f(this.loc.fx3, fx.c[0], fx.c[1], fx.c[2], fx.c[3]);
      gl.uniform3f(this.loc.key, fx.key[0], fx.key[1], fx.key[2]);
      gl.uniform1f(this.loc.time, scene.time ?? 0);
      if (layer.curve) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.curveTex());
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, layer.curve);
        gl.uniform1i(this.loc.curve, 1);
        gl.activeTexture(gl.TEXTURE0);
      }
      gl.uniform1i(this.loc.hasCurve, layer.curve ? 1 : 0);
      this.setBlend(layer.blend);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  /** Per-layer blend mode (best-effort: add/multiply/screen via fixed-function). Closed BlendKind
   *  dispatch — assertNever catches a new contract blend value at compile time. Fixed-function blend
   *  can't express overlay, so normal+overlay share the straight-alpha default (unchanged behaviour). */
  private setBlend(mode: BlendKind): void {
    const gl = this.gl;
    switch (mode) {
      case "add":
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE);
        break;
      case "multiply":
        gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        break;
      case "screen":
        gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        break;
      case "normal":
      case "overlay":
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        break;
      default:
        assertNever(mode);
    }
  }

  dispose(): void {
    const gl = this.gl;
    for (const t of this.textures.values()) gl.deleteTexture(t);
    this.textures.clear();
    this.stored.clear();
    gl.deleteBuffer(this.quad);
    gl.deleteProgram(this.program);
    if (this.reducer) gl.deleteProgram(this.reducer);
  }

  /** Read back the framebuffer (RGBA, bottom-up rows — GL origin is bottom-left). */
  readPixels(): { data: Uint8Array; width: number; height: number } {
    const gl = this.gl;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    const data = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
    return { data, width, height };
  }

  /** Encode the CURRENT framebuffer to a JPEG (project thumbnail), its longest edge at most `maxEdge`.
   *  The graphics chip makes it smaller before it is read back: all of an 8K canvas would be 134 MB in
   *  each of its copies. Rows come back bottom-up and are flipped to top-down. Browser-only
   *  (OffscreenCanvas 2D). Call right after render() — the context is not preserveDrawingBuffer. */
  async captureJpeg(maxEdge = 480, quality = 0.72): Promise<ArrayBuffer> {
    const gl = this.gl;
    const full = { w: gl.drawingBufferWidth, h: gl.drawingBufferHeight };
    if (!full.w || !full.h) throw new Error("empty framebuffer");
    const scale = Math.min(1, maxEdge / Math.max(full.w, full.h));
    const wanted = {
      w: Math.max(1, Math.round(full.w * scale)),
      h: Math.max(1, Math.round(full.h * scale)),
    };
    const by = timesSmaller(full, wanted);
    const size = smaller(full, by);
    const rowBytes = size.w * 4;
    const data = new Uint8Array(rowBytes * size.h);
    const copy = gl.createTexture() as WebGLTexture;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, copy);
    gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB, 0, 0, full.w, full.h, 0);
    this.sampleSmoothly();
    const made = this.reduced(copy, size, by, () =>
      gl.readPixels(0, 0, size.w, size.h, gl.RGBA, gl.UNSIGNED_BYTE, data),
    );
    gl.deleteTexture(copy);
    if (!made) throw new Error("the canvas could not be read");
    gl.deleteTexture(made);
    const flipped = new Uint8ClampedArray(data.length);
    for (let y = 0; y < size.h; y++) {
      const from = (size.h - 1 - y) * rowBytes;
      flipped.set(data.subarray(from, from + rowBytes), y * rowBytes);
    }
    const read = new OffscreenCanvas(size.w, size.h);
    const rctx = read.getContext("2d");
    if (!rctx) throw new Error("2d context unavailable");
    rctx.putImageData(new ImageData(flipped, size.w, size.h), 0, 0);
    let out = read;
    if (size.w !== wanted.w || size.h !== wanted.h) {
      out = new OffscreenCanvas(wanted.w, wanted.h);
      const octx = out.getContext("2d");
      if (!octx) throw new Error("2d context unavailable");
      octx.drawImage(read, 0, 0, wanted.w, wanted.h);
    }
    const blob = await out.convertToBlob({ type: "image/jpeg", quality });
    return blob.arrayBuffer();
  }
}
