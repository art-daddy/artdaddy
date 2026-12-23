#!/usr/bin/env python3
"""BENCH ONLY (b609): picture scores, crops, a moving side-by-side clip and a caption check for one project of the Fast vs Quality comparison.

score.py --project P2 --save <dir with P2-<ARM>-<i>.mp4 and layout-P2.json> --out <dir> --ff <ffmpeg> --fp <ffprobe>

The reference is Quality (arm Q) made smaller to each arm's picture size with lanczos. VMAF (with PSNR and SSIM from the same pass) when the
ffmpeg has libvmaf, else SSIM and PSNR from ffmpeg's own filters. Per second: the mean of that second's frames; the worst second is the lowest.
The caption check is per arm and needs no reference: over a caption card's frames the text stays put while the picture under it moves, so the
pixels that stay bright through the whole card are the text (plus anything bright that never moves); over the gap between two cards only the
latter stay. A version "has captions" when the cards hold clearly more such pixels than the gaps. It is run on Quality too: a check that finds no
captions in Quality proves nothing about the others.
"""
import argparse
import glob
import json
import math
import os
import re
import statistics
import subprocess
import sys

import numpy as np
from PIL import Image

ARMS = ["Q", "FT", "FN", "B"]
LABEL = {"Q": "Quality (made smaller)", "FT": "Fast today (0.32.1)", "FN": "new Fast", "B": "new Fast, rule B"}


def sh(cmd, **kw):
    return subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kw)


def probe(fp, f):
    r = sh([fp, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,avg_frame_rate,r_frame_rate,nb_frames,duration:format=duration,size", "-of", "json", f])
    j = json.loads(r.stdout)
    s = j["streams"][0]
    num, den = (s.get("avg_frame_rate") or s.get("r_frame_rate") or "30/1").split("/")
    fps = float(num) / float(den) if float(den) else 30.0
    dur = float(s.get("duration") or j.get("format", {}).get("duration") or 0)
    return {"w": int(s["width"]), "h": int(s["height"]), "fps": fps, "duration": dur, "nb_frames": int(s.get("nb_frames") or 0), "bytes": int(j.get("format", {}).get("size") or 0)}


def has_vmaf(ff):
    r = subprocess.run([ff, "-hide_banner", "-filters"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    return b"libvmaf" in r.stdout


def frames_gray(ff, f, t, dur, count, w, h):
    """`count` frames spread over [t, t + dur) of f, at w x h, grey, as a (count, h, w) uint8 array."""
    rate = max(count / max(dur, 1e-3), 0.01)
    r = subprocess.run(
        [ff, "-v", "error", "-nostdin", "-ss", f"{t:.4f}", "-i", f, "-t", f"{dur:.4f}", "-vf", f"fps={rate:.6f},scale={w}:{h}:flags=lanczos,format=gray", "-f", "rawvideo", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    buf = np.frombuffer(r.stdout, dtype=np.uint8)
    n = buf.size // (w * h)
    return buf[: n * w * h].reshape(n, h, w)


def frame_rgb(ff, f, t, w, h):
    r = subprocess.run(
        [ff, "-v", "error", "-nostdin", "-ss", f"{t:.4f}", "-i", f, "-frames:v", "1", "-vf", f"scale={w}:{h}:flags=lanczos,format=rgb24", "-f", "rawvideo", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    buf = np.frombuffer(r.stdout, dtype=np.uint8)
    if buf.size < w * h * 3:
        return None
    return buf[: w * h * 3].reshape(h, w, 3)


def compare(ff, ref, dist, d, q, log, subsample, vmaf):
    """Per-frame scores of dist against ref made d's size. Returns a list of {n, vmaf?, psnr, ssim}."""
    # a filter option cannot hold a Windows drive path (the colon) or backslashes (escapes): name the log relative to here, with slashes
    log = os.path.relpath(log).replace("\\", "/")
    rate = "" if abs(d["fps"] - q["fps"]) < 0.01 else f",fps={d['fps']:.6f}"
    rchain = f"[1:v]scale={d['w']}:{d['h']}:flags=lanczos{rate},setpts=PTS-STARTPTS,format=yuv420p[r]"
    dchain = "[0:v]setpts=PTS-STARTPTS,format=yuv420p[d]"
    if vmaf:
        lavfi = f"{dchain};{rchain};[d][r]libvmaf=log_fmt=json:log_path={log}:n_threads=4:n_subsample={subsample}:feature=name=psnr|name=float_ssim"
        sh([ff, "-v", "error", "-nostdin", "-i", dist, "-i", ref, "-lavfi", lavfi, "-f", "null", "-"])
        j = json.load(open(log))
        out = []
        for fr in j.get("frames", []):
            m = fr.get("metrics", {})
            out.append({"n": int(fr.get("frameNum", len(out))), "vmaf": m.get("vmaf"), "psnr": m.get("psnr_y"), "ssim": m.get("float_ssim")})
        return out
    sel = "" if subsample <= 1 else f",select=not(mod(n\\,{subsample}))"
    lavfi = (
        f"[0:v]setpts=PTS-STARTPTS,format=yuv420p{sel},split[d1][d2];[1:v]scale={d['w']}:{d['h']}:flags=lanczos{rate},setpts=PTS-STARTPTS,format=yuv420p{sel},split[r1][r2];"
        f"[d1][r1]ssim=stats_file={log}.ssim;[d2][r2]psnr=stats_file={log}.psnr"
    )
    sh([ff, "-v", "error", "-nostdin", "-i", dist, "-i", ref, "-lavfi", lavfi, "-f", "null", "-"])
    ssim = {}
    for line in open(log + ".ssim"):
        m = re.search(r"n:(\d+).*?All:([\d.]+)", line)
        if m:
            ssim[int(m.group(1))] = float(m.group(2))
    psnr = {}
    for line in open(log + ".psnr"):
        m = re.search(r"n:(\d+).*?psnr_y:([\d.]+|inf)", line)
        if m:
            psnr[int(m.group(1))] = 100.0 if m.group(2) == "inf" else float(m.group(2))
    step = max(subsample, 1)
    return [{"n": (k - 1) * step, "vmaf": None, "psnr": psnr.get(k), "ssim": ssim[k]} for k in sorted(ssim)]


def summarize(frames, fps, key):
    vals = [(f["n"], f[key]) for f in frames if f.get(key) is not None]
    if not vals:
        return None
    per = {}
    for n, v in vals:
        per.setdefault(int(n // fps), []).append(v)
    seconds = sorted((s, sum(v) / len(v)) for s, v in per.items())
    worst = min(seconds, key=lambda sv: sv[1])
    ordered = sorted(v for _, v in seconds)
    return {
        "mean": sum(v for _, v in vals) / len(vals),
        "worst_second": {"t": worst[0], "value": worst[1]},
        "p5_second": ordered[max(0, int(len(ordered) * 0.05) - 1)],
        "median_second": statistics.median(ordered),
        "seconds": len(seconds),
        "frames_scored": len(vals),
        "per_second": [[s, round(v, 3)] for s, v in seconds],
    }


def best_window(score, cw, ch, step=8):
    """Top-left of the cw x ch window with the largest sum of `score` (an h x w float array)."""
    h, w = score.shape
    if cw >= w or ch >= h:
        return 0, 0
    ii = np.pad(score.cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    best, at = -1.0, (0, 0)
    for y in range(0, h - ch + 1, step):
        row = ii[y + ch, cw:] - ii[y, cw:] - ii[y + ch, : w - cw + 1] + ii[y, : w - cw + 1]
        xs = row[::step]
        k = int(xs.argmax())
        if xs[k] > best:
            best, at = float(xs[k]), (k * step, y)
    return at


def save_png(a, path):
    Image.fromarray(a).save(path, optimize=True)


def frame_gray(ff, f, n, fps, w, h):
    """Frame n of f (accurate seek), at w x h, grey, as an (h, w) uint8 array, or None."""
    t = max((n - 0.25) / fps, 0.0)
    r = subprocess.run(
        [ff, "-v", "error", "-nostdin", "-ss", f"{t:.4f}", "-i", f, "-frames:v", "1", "-vf", f"scale={w}:{h}:flags=lanczos,format=gray", "-f", "rawvideo", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    buf = np.frombuffer(r.stdout, dtype=np.uint8)
    return None if buf.size < w * h else buf[: w * h].reshape(h, w)


def caption_frames(card):
    """For a caption card [a, b]: five frames spread over the card, after it has come in and before it goes, and one frame in the gap
    after it (before a cut that may follow the gap)."""
    a, b = card
    lo, hi = min(a + 15, b - 8), b - 8
    return [round(lo + i * (hi - lo) / 4) for i in range(5)], b + 6


def still_and_changed(frames, after, still=16, changed=40):
    """Pixels that hold still over `frames` and then differ from `after`."""
    st = np.stack(frames).astype(np.int16)
    return ((st.max(axis=0) - st.min(axis=0)) <= still) & (np.abs(np.median(st, axis=0) - after.astype(np.int16)) > changed)


def caption_mask(ff, f, card, fps, w, h):
    """A caption's letters hold still while the picture under them moves, and go when the card ends: the pixels that hold still over the
    last four of the card's frames and change in the gap after it. The same test one step earlier, all inside the card (still over the first
    four, changed at the fifth), counts what the picture alone does. Returns (mask, at_end, inside) or None."""
    ins, off = caption_frames(card)
    g = [frame_gray(ff, f, n, fps, w, h) for n in ins + [off]]
    if any(x is None for x in g):
        return None
    end = still_and_changed(g[1:5], g[5])
    inside = still_and_changed(g[0:4], g[4])
    return end, int(end.sum()), int(inside.sum())


def caption_check(ff, f, size, fps, cards):
    """Do the caption cards show? Over up to eight cards spread over the project, the median count of pixels that hold still and then go when
    the card ends must be well above what the same test finds inside the card, where only the picture changes."""
    w, h = size
    picks = cards if len(cards) <= 8 else [cards[int(i * (len(cards) - 1) / 7)] for i in range(8)]
    at_end, inside, masks = [], [], []
    for card in picks:
        m = caption_mask(ff, f, card, fps, w, h)
        if m is None:
            continue
        masks.append(m[0])
        at_end.append(m[1])
        inside.append(m[2])
    if not at_end:
        return {"present": None, "reason": "no frames decoded", "masks": []}
    unit = (w * h) / (1280 * 720)
    med_end, med_in = statistics.median(at_end), statistics.median(inside)
    present = med_end >= max(1500 * unit, 3 * med_in + 500 * unit)
    return {"present": bool(present), "changed_at_card_end_median": med_end, "changed_inside_card_median": med_in, "at_end": at_end, "inside": inside, "cards_checked": len(at_end), "masks": masks}


def iou(a, b):
    u = np.logical_or(a, b).sum()
    return float(np.logical_and(a, b).sum() / u) if u else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--save", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--ff", default="ffmpeg")
    ap.add_argument("--fp", default="ffprobe")
    ap.add_argument("--caption-only", action="store_true")
    a = ap.parse_args()
    P = a.project
    pics = os.path.join(a.out, "pics")
    clips = os.path.join(a.out, "clips")
    work = os.path.join(a.out, "work")
    for d in (pics, clips, work):
        os.makedirs(d, exist_ok=True)
    layout = json.load(open(os.path.join(a.save, f"layout-{P}.json")))
    files = {}
    for arm in ARMS:
        found = sorted(glob.glob(os.path.join(a.save, f"{P}-{arm}-*.mp4")), key=lambda p: int(re.search(r"-(\d+)\.mp4$", p).group(1)))
        if found:
            files[arm] = found[0]
    if "Q" not in files:
        print(f"[score {P}] no Quality file, nothing to score", flush=True)
        return 1
    info = {arm: probe(a.fp, f) for arm, f in files.items()}
    vmaf = has_vmaf(a.ff)
    result = {"project": P, "layout": {k: v for k, v in layout.items() if k not in ("captions",)}, "metric": "vmaf+psnr+ssim" if vmaf else "ssim+psnr", "files": {k: os.path.basename(v) for k, v in files.items()}, "info": info, "arms": {}}
    fps = layout["canvas"]["fps"]
    frames_total = layout["frames"]
    subsample = 1 if frames_total <= 6000 else 3 if frames_total <= 30000 else 10
    result["subsample"] = subsample
    small = [arm for arm in ("FN", "FT", "B") if arm in files]
    if not a.caption_only:
        for arm in small:
            d = info[arm]
            log = os.path.join(work, f"{P}-{arm}-vs-Q.json")
            print(f"[score {P}] {arm} {d['w']}x{d['h']} against Quality made smaller ({result['metric']}, every {subsample} frame(s))", flush=True)
            try:
                frames = compare(a.ff, files["Q"], files[arm], d, info["Q"], log, subsample, vmaf)
            except subprocess.CalledProcessError as e:
                result["arms"][arm] = {"error": e.stderr.decode(errors="replace")[-2000:]}
                continue
            result["arms"][arm] = {k: summarize(frames, d["fps"], k) for k in ("vmaf", "psnr", "ssim")}
    # the moments to show: the new Fast's worst second (or the first small arm's), an ordinary second, a caption and a zoom
    main_arm = next((arm for arm in small if result["arms"].get(arm, {}).get("vmaf" if vmaf else "ssim")), None)
    key = "vmaf" if vmaf else "ssim"
    moments = []
    if main_arm:
        s = result["arms"][main_arm][key]
        moments.append(("worst", s["worst_second"]["t"] + 0.5))
        med = s["median_second"]
        ordinary = min(s["per_second"], key=lambda sv: abs(sv[1] - med))[0]
        moments.append(("ordinary", ordinary + 0.5))
    cards = [tuple(c) for c in layout.get("captions", [])]
    if cards:
        cap_card = cards[min(2, len(cards) - 1)]
        moments.append(("caption", caption_frames(cap_card)[0][4] / fps))
    if layout.get("zooms"):
        z = layout["zooms"][0]
        moments.append(("zoom", (z[0] + z[1]) / 2 / fps))
    target = info[small[0]] if small else info["Q"]
    tw, th = target["w"], target["h"]
    portrait = th > tw
    cw, ch = (min(tw, 360), min(th, 640)) if portrait else (min(tw, 640), min(th, 360))
    result["crops"] = []
    for name, t in moments:
        grabs = {arm: frame_rgb(a.ff, files[arm], t, tw, th) for arm in ["Q"] + small}
        if any(g is None for g in grabs.values()):
            continue
        if name == "caption":
            # the window that holds most of what changes when Quality's card ends: the card itself
            m = caption_mask(a.ff, files["Q"], cap_card, fps, tw, th)
            score = m[0].astype(np.float64) if m is not None else (grabs["Q"].astype(np.int16).min(axis=2) > 200).astype(np.float64)
        elif name in ("zoom", "ordinary"):
            g = grabs["Q"].astype(np.float64).mean(axis=2)
            score = np.abs(np.diff(g, axis=1, prepend=g[:, :1])) + np.abs(np.diff(g, axis=0, prepend=g[:1, :]))
        else:
            other = grabs[main_arm] if main_arm else grabs[small[0]]
            score = np.abs(grabs["Q"].astype(np.int16) - other.astype(np.int16)).sum(axis=2).astype(np.float64)
        x, y = best_window(score, cw, ch)
        if name == "caption" and score.any():
            # centre the window on the card (the columns and rows that hold at least 40% of the busiest one's changed pixels), rather than on
            # the first window that holds most of it
            col, row = score.sum(axis=0), score.sum(axis=1)
            xi, yi = np.nonzero(col >= 0.4 * col.max())[0], np.nonzero(row >= 0.4 * row.max())[0]
            x = int(min(max((xi.min() + xi.max()) / 2 - cw / 2, 0), tw - cw))
            y = int(min(max((yi.min() + yi.max()) / 2 - ch / 2, 0), th - ch))
        entry = {"moment": name, "t": round(t, 3), "x": x, "y": y, "w": cw, "h": ch, "files": {}}
        for arm, g in grabs.items():
            p = os.path.join(pics, f"{P}-{name}-{arm}.png")
            save_png(np.ascontiguousarray(g[y : y + ch, x : x + cw]), p)
            entry["files"][arm] = os.path.basename(p)
        full = os.path.join(pics, f"{P}-{name}-full-{main_arm or 'Q'}.jpg")
        Image.fromarray(grabs[main_arm or "Q"]).save(full, quality=88)
        entry["full"] = os.path.basename(full)
        result["crops"].append(entry)
    # the moving clip: Quality made smaller | Fast today | new Fast | rule B, each a 100% crop of the same window
    if small:
        f0, f1 = layout["clip"]
        t0, dur = f0 / fps, (f1 - f0 + 1) / fps
        g = frame_rgb(a.ff, files["Q"], t0 + dur / 2, tw, th)
        if g is not None:
            gg = g.astype(np.float64).mean(axis=2)
            score = np.abs(np.diff(gg, axis=1, prepend=gg[:, :1])) + np.abs(np.diff(gg, axis=0, prepend=gg[:1, :]))
            x, y = best_window(score, cw, ch)
            order = ["Q"] + [arm for arm in ("FT", "FN", "B") if arm in files]
            inputs, chains = [], []
            for k, arm in enumerate(order):
                inputs += ["-ss", f"{t0:.4f}", "-t", f"{dur:.4f}", "-i", files[arm]]
                chains.append(f"[{k}:v]scale={tw}:{th}:flags=lanczos,crop={cw}:{ch}:{x}:{y},setpts=PTS-STARTPTS[v{k}]")
            stack = "".join(f"[v{k}]" for k in range(len(order))) + (f"hstack=inputs={len(order)}" if not portrait or len(order) < 4 else f"hstack=inputs={len(order)}")
            out = os.path.join(clips, f"{P}-moving.mp4")
            try:
                sh([a.ff, "-v", "error", "-nostdin", "-y", *inputs, "-filter_complex", ";".join(chains) + ";" + stack + ",format=yuv420p[o]", "-map", "[o]", "-c:v", "libx264", "-preset", "medium", "-crf", "14", "-movflags", "+faststart", out])
                result["clip"] = {"file": os.path.basename(out), "order": order, "t": round(t0, 3), "dur": round(dur, 3), "x": x, "y": y, "w": cw, "h": ch}
            except subprocess.CalledProcessError as e:
                result["clip"] = {"error": e.stderr.decode(errors="replace")[-1500:]}
    # captions: every arm, Quality included, at its own size; and how well each small arm's text matches Quality's made smaller
    if cards:
        cap = {}
        for arm in ["Q"] + small:
            size = (info[arm]["w"], info[arm]["h"])
            c = caption_check(a.ff, files[arm], size, fps, cards)
            masks = c.pop("masks", [])
            cap[arm] = c
            if arm in small:
                qs = caption_check(a.ff, files["Q"], size, fps, cards).pop("masks", [])
                ious = [iou(m1, m2) for m1, m2 in zip(qs, masks)]
                ious = [v for v in ious if v is not None]
                cap[arm]["text_iou_vs_quality"] = statistics.median(ious) if ious else None
        result["captions"] = cap
    json.dump(result, open(os.path.join(a.out, f"score-{P}.json"), "w"), indent=1)
    print(f"[score {P}] written {os.path.join(a.out, f'score-{P}.json')}", flush=True)
    for arm, s in result["arms"].items():
        k = s.get(key) if isinstance(s, dict) else None
        if k:
            print(f"[score {P}] {arm}: {key} mean {k['mean']:.3f}, worst second {k['worst_second']['value']:.3f} at {k['worst_second']['t']} s", flush=True)
    for arm, c in result.get("captions", {}).items():
        print(f"[score {P}] captions {arm}: present={c.get('present')} changed at a card's end {c.get('changed_at_card_end_median')}, inside {c.get('changed_inside_card_median')}, iou vs Quality {c.get('text_iou_vs_quality')}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
