// What the stage shows, frame by frame, read inside the app's page: the stage canvas is captured as a stream
// (canvas.captureStream(), a frame each time the preview commits a picture), each frame is scaled on the GPU to
// 192x108 and its barcode read (media.mjs: every test clip carries its frame number), with the picture's mean level.
// So a run knows which source frame the preview drew and when, on the page's own clock, without screenshots.
// Pointer presses and releases are logged on the same clock, so a seek's wait runs from the press.
import { writeFileSync } from "node:fs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PROBE = String.raw`(() => {
  const find = () => { const tabs = document.querySelector('[aria-label="preview tabs"]');
    return (tabs && tabs.parentElement.querySelector('canvas')) || null; };
  const canvas = find();
  if (!canvas) return { ok: false, why: 'no stage canvas' };
  const cur = window.__qaStage;
  if (cur && cur.canvas === canvas && cur.alive) return { ok: true, mode: cur.mode, again: true };
  if (cur) cur.stop();
  const W = 192, H = 108;
  const off = new OffscreenCanvas(W, H);
  const ctx = off.getContext('2d');
  const st = { canvas, log: [], pointer: [], alive: true, mode: null, err: null, frames: 0 };
  const decode = (cells) => {
    const white = (cells[0] + cells[15]) / 2, black = cells[14];
    if (white - black < 40) return null;
    const cut = (white + black) / 2, on = cells.map((v) => (v > cut ? 1 : 0));
    if (!on[0] || !on[15] || on[14]) return null;
    let n = 0, ones = 0;
    for (let x = 1; x <= 12; x++) { n = n * 2 + on[x]; ones += on[x]; }
    return ones % 2 === on[13] ? n : null;
  };
  const push = (src) => {
    const t = performance.now();
    try {
      ctx.drawImage(src, 0, 0, W, H);
      const px = ctx.getImageData(0, 0, W, H).data;
      const y = Math.round(H / 24), cells = [];
      for (let c = 0; c < 16; c++) {
        let s = 0, k = 0;
        for (let x = Math.round(c * W / 16 + 3); x < Math.round((c + 1) * W / 16 - 3); x++)
          for (let yy = y - 1; yy <= y + 1; yy++) { const i = (yy * W + x) * 4; s += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]; k++; }
        cells.push(s / k);
      }
      let sum = 0, n = 0, rs = 0, gs = 0, bs = 0, m = 0;
      for (let yy = Math.round(H / 10); yy < H; yy += 2) for (let x = 0; x < W; x += 2) { const i = (yy * W + x) * 4; sum += px[i] + px[i + 1] + px[i + 2]; n += 3; rs += px[i]; gs += px[i + 1]; bs += px[i + 2]; m++; }
      st.frames++;
      st.log.push({ t: Math.round(t * 10) / 10, n: decode(cells), mean: Math.round(sum / n), rgb: [Math.round(rs / m), Math.round(gs / m), Math.round(bs / m)] });
      if (st.log.length > 40000) st.log.splice(0, 10000);
    } catch (e) { st.err = String(e); }
  };
  let stream;
  try { stream = canvas.captureStream(); } catch (e) { return { ok: false, why: 'captureStream: ' + e }; }
  const track = stream.getVideoTracks()[0];
  if (typeof MediaStreamTrackProcessor === 'function') {
    st.mode = 'processor';
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    (async () => { while (st.alive) { const { value, done } = await reader.read(); if (done) break; push(value); value.close(); } })()
      .catch((e) => { st.err = String(e); });
    st.stop = () => { st.alive = false; reader.cancel().catch(() => {}); track.stop(); };
  } else {
    st.mode = 'video';
    const v = document.createElement('video');
    v.muted = true; v.srcObject = stream; v.play().catch(() => {});
    const cb = () => { if (!st.alive) return; push(v); v.requestVideoFrameCallback(cb); };
    v.requestVideoFrameCallback(cb);
    st.stop = () => { st.alive = false; track.stop(); v.srcObject = null; };
  }
  const onPointer = (e) => { st.pointer.push({ t: Math.round(performance.now() * 10) / 10, type: e.type }); };
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('pointerup', onPointer, true);
  const stopAll = st.stop;
  st.stop = () => { stopAll(); document.removeEventListener('pointerdown', onPointer, true); document.removeEventListener('pointerup', onPointer, true); };
  st.waitN = (lo, hi, since, ms) => new Promise((resolve) => {
    const end = performance.now() + ms;
    const look = () => {
      const hit = st.log.find((f) => f.t >= since && f.n !== null && f.n >= lo && f.n <= hi);
      if (hit) return resolve(hit);
      if (performance.now() > end) return resolve(null);
      setTimeout(look, 15);
    };
    look();
  });
  window.__qaStage = st;
  return { ok: true, mode: st.mode };
})()`;

/** Put the probe on the stage canvas that is on screen now (again after a project opens: the stage remounts). */
export async function installProbe(d, ms = 30_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await d.eval(PROBE).catch((e) => ({ ok: false, why: e.message }));
    if (last?.ok) return last;
    await sleep(250);
  }
  throw new Error(`could not watch the stage: ${JSON.stringify(last)}`);
}

export const pageNow = (d) => d.eval("performance.now()");

/** The probe's frames from page time `since` (to `until`). */
export const framesSince = (d, since, until = Infinity) =>
  d.eval(
    `(window.__qaStage?.log ?? []).filter((f) => f.t >= ${since} && f.t <= ${Number.isFinite(until) ? until : 1e15})`,
  );

export const pointerSince = (d, since) =>
  d.eval(`(window.__qaStage?.pointer ?? []).filter((p) => p.t >= ${since})`);

/** The first frame from `since` whose number is in [lo, hi], waited for up to `ms`; null when none came. Asked in
 *  slices of at most 15 s: the CDP transport (scripts/cdp.mjs) ends its connection when one call takes over 30 s. */
export async function waitN(d, lo, hi, since, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const left = end - Date.now();
    if (left <= 0) return null;
    const hit = await d.eval(
      `window.__qaStage.waitN(${lo}, ${hi}, ${since}, ${Math.min(left, 15_000)})`,
    );
    if (hit) return hit;
  }
}

export async function probeState(d) {
  return d.eval(
    `(() => { const s = window.__qaStage; return s ? { mode: s.mode, frames: s.frames, err: s.err, alive: s.alive } : null; })()`,
  );
}

// ---- the transport

const SLIDER = 'input[aria-label="preview time"]';

export const sliderBox = (d) =>
  d.eval(`(() => { const e = document.querySelector('${SLIDER}'); if (!e) return null; const r = e.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, min: Number(e.min), max: Number(e.max), step: Number(e.step) || 0, value: Number(e.value) }; })()`);

/** The playhead, in seconds, as the transport's input holds it. */
export const playhead = (d) => d.eval(`Number(document.querySelector('${SLIDER}')?.value ?? NaN)`);

/** The timeline's length in seconds, from the transport's readout ("1.50s / 3.00s"). */
export const timelineLength = (d) =>
  d.eval(`(() => { const s = [...document.querySelectorAll('span')].map((e) => e.textContent.trim())
    .find((t) => /^\\d+\\.\\d\\ds \\/ \\d+\\.\\d\\ds$/.test(t)); return s ? Number(s.split('/ ')[1].replace('s', '')) : null; })()`);

/** The x on the transport for `seconds`, by the range input's own geometry (the thumb's travel is inset by half its
 *  width, about 8 px, on each side). */
async function xFor(d, seconds) {
  const b = await sliderBox(d);
  if (!b) throw new Error("no transport");
  const inset = 8;
  const f = (seconds - b.min) / (b.max - b.min || 1);
  return { x: b.x + inset + Math.max(0, Math.min(1, f)) * (b.w - 2 * inset), y: b.y + b.h / 2 };
}

/** Click the transport where `seconds` is, as a person does (`dx` pixels to the side of it, to land a click on the
 *  0.05 s step a first click missed); returns the playhead it landed on. */
export async function clickTransport(d, seconds, dx = 0) {
  const { x, y } = await xFor(d, seconds);
  await d.clickAtPoint(x + dx, y);
  return playhead(d);
}

/** Press on the transport at `from` seconds, drag to `to` over `ms` in `steps`, release; returns the playhead. */
export async function dragTransport(d, from, to, ms = 2000, steps = 40) {
  const a = await xFor(d, from);
  const b = await xFor(d, to);
  const send = (type, x, extra = {}) =>
    d.cdp.send("Input.dispatchMouseEvent", {
      type,
      x,
      y: a.y,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
      ...extra,
    });
  await send("mousePressed", a.x);
  for (let i = 1; i <= steps; i++) {
    await send("mouseMoved", a.x + ((b.x - a.x) * i) / steps);
    await sleep(ms / steps);
  }
  await send("mouseReleased", b.x);
  await sleep(50);
  return playhead(d);
}

export async function pressPlay(d) {
  await d.clickText("play", { sel: "button" });
}
export async function pressPause(d) {
  await d.clickText("pause", { sel: "button" });
}

/** The stage canvas's box on the page. */
export const canvasBox = (d) =>
  d.eval(`(() => { const s = window.__qaStage; const c = s && s.canvas; if (!c) return null; const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, cw: c.width, ch: c.height, dpr: window.devicePixelRatio }; })()`);

/** A PNG of what the stage shows now (the page as composited, cropped to the canvas). */
export async function captureStage(d, file) {
  const box = await canvasBox(d);
  if (!box || box.width < 4) throw new Error("no stage canvas to capture");
  const { data } = await d.cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 },
  });
  writeFileSync(file, Buffer.from(data, "base64"));
  return box;
}

/** Summarise frames: how many, distinct numbers, the run of numbers shown, gaps and steps back. */
export function summarise(frames) {
  const ns = frames.filter((f) => f.n !== null).map((f) => f.n);
  const distinct = [...new Set(ns)].sort((a, b) => a - b);
  let gaps = 0;
  let maxGap = 0;
  for (let i = 1; i < distinct.length; i++) {
    const g = distinct[i] - distinct[i - 1] - 1;
    if (g > 0) {
      gaps += 1;
      maxGap = Math.max(maxGap, g);
    }
  }
  let back = 0;
  for (let i = 1; i < ns.length; i++) if (ns[i] < ns[i - 1]) back += 1;
  return {
    canvasFrames: frames.length,
    unreadable: frames.length - ns.length,
    distinct: distinct.length,
    first: distinct[0] ?? null,
    last: distinct[distinct.length - 1] ?? null,
    missing: distinct.length
      ? distinct[distinct.length - 1] - distinct[0] + 1 - distinct.length
      : null,
    gaps,
    maxGap,
    stepsBack: back,
    black: frames.filter((f) => f.mean < 12).length,
  };
}
