#!/usr/bin/env python3
"""QA only (branch qa/exporter-609-mac), never merged: the tables of one mac255 job, from its rows and the exported
videos kept on the runner. Usage, from the repository root: report.py E1|E4 [chips, default on off]"""
import json
import os
import re
import subprocess
import sys

PROJECT = sys.argv[1]
CHIPS = sys.argv[2:] or ["on", "off"]
OUT = os.path.join("reports", "mac255")
KEEP = os.path.join(os.environ.get("RUNNER_TEMP", "."), "mac255", "keep")
FF = os.environ.get("MAC255_FF") or os.path.abspath("src-tauri/binaries/artdaddy-ffmpeg-aarch64-apple-darwin")
LABELS = ["B1", "C2", "C3", "B4"]


def read_rows():
    path = os.path.join(OUT, "rows.jsonl")
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def ssim(chip, a, b):
    paths = [os.path.join(KEEP, f"{PROJECT}-{chip}-{label}.mp4") for label in (a, b)]
    if not all(os.path.exists(p) for p in paths):
        return None
    r = subprocess.run(
        [FF, "-hide_banner", "-nostats", "-i", paths[0], "-i", paths[1], "-lavfi", "[0:v][1:v]ssim", "-f", "null", "-"],
        capture_output=True,
        text=True,
    )
    found = re.findall(r"SSIM .*All:([0-9.]+)", r.stderr)
    return found[-1] if found else None


def shape(row):
    probe = row.get("probe") or {}
    streams = probe.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), {})
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    return (
        f"{video.get('codec_name')} {video.get('profile')} {video.get('width')}x{video.get('height')} "
        f"{video.get('pix_fmt')} {video.get('r_frame_rate')} fps, {video.get('nb_read_packets')} frames, "
        f"{(probe.get('format') or {}).get('duration')} s, "
        + (f"audio {', '.join(str(a.get('codec_name')) for a in audio)}" if audio else "no audio")
    )


def encoder(row):
    args = row.get("encoder") or []
    keep = []
    for flag in ("-c:v", "-preset", "-crf", "-q:v", "-b:v", "-threads:v", "-g"):
        if flag in args:
            keep.append(f"{flag} {args[args.index(flag) + 1]}")
    return " ".join(keep) or "none"


def mean(values):
    values = [v for v in values if v is not None]
    return sum(values) / len(values) if values else None


def main():
    rows = read_rows()
    by = {(r["chip"], r["label"]): r for r in rows if r["project"] == PROJECT}
    lines = [f"## {PROJECT}", ""]
    for name in ("machine.txt", "media.txt", "arms-native-diff.txt"):
        path = os.path.join(OUT, name)
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                text = f.read().strip()
            lines += [f"`{name}`:", "```", text or "(empty)", "```"]
    summary = {}
    for chip in CHIPS:
        cell = {label: by.get((chip, label)) for label in LABELS}
        lines += ["", f"### {PROJECT}, chip {chip}", ""]
        lines += [
            "| run | arm | total s | native s | engine | drawn at | encoder | restarted | bytes | sha256 |",
            "|---|---|---|---|---|---|---|---|---|---|",
        ]
        for label in LABELS:
            row = cell[label]
            if not row:
                lines.append(f"| {label} | | not run | | | | | | | |")
                continue
            drawn = row.get("drawn") or {}
            total = row["totalS"] if row.get("ok") else f"FAILED ({row.get('state')}) after {row['totalS']}"
            lines.append(
                f"| {label} | {row['arm']} | {total} | {' + '.join(str(s) for s in row.get('nativeS') or [])} "
                f"| {(row.get('selection') or {}).get('backend')} | {drawn.get('width')}x{drawn.get('height')} "
                f"| {encoder(row)} | {row.get('restarted') or 'no'} {row.get('restartReason') or ''} "
                f"| {row.get('bytes')} | {str(row.get('sha256'))[:12]} |"
            )
        done = {k: v for k, v in cell.items() if v and v.get("ok")}
        base = mean([done[k]["totalS"] for k in ("B1", "B4") if k in done])
        cand = mean([done[k]["totalS"] for k in ("C2", "C3") if k in done])
        lines.append("")
        if base and cand:
            pairs = [
                f"{b}/{c} {done[b]['totalS'] / done[c]['totalS']:.2f}x"
                for b, c in (("B1", "C2"), ("B4", "C3"))
                if b in done and c in done
            ]
            lines.append(
                f"Speed-up: **{base / cand:.2f}x** (base mean {base:.1f} s, candidate mean {cand:.1f} s; "
                f"pairs {', '.join(pairs)})."
            )
        for arm, (a, b) in (("base", ("B1", "B4")), ("candidate", ("C2", "C3"))):
            if a in done and b in done:
                if done[a]["sha256"] == done[b]["sha256"]:
                    lines.append(f"{arm} {a}/{b}: identical bytes.")
                else:
                    same = "identical" if done[a].get("pictureMd5") == done[b].get("pictureMd5") else "different"
                    lines.append(f"{arm} {a}/{b}: bytes differ; decoded pictures {same}; SSIM {ssim(chip, a, b)}.")
        shapes = {label: shape(row) for label, row in done.items()}
        if shapes:
            if len(set(shapes.values())) == 1:
                lines.append(f"Output of every run: {next(iter(shapes.values()))}.")
            else:
                lines += [f"Output {label}: {value}." for label, value in shapes.items()]
        if "B1" in done and "C2" in done:
            lines.append(f"SSIM base B1 against candidate C2: {ssim(chip, 'B1', 'C2')}.")
        summary[chip] = {
            "runs": {k: (v or {}).get("totalS") for k, v in cell.items()},
            "ok": sorted(done),
            "speedup": round(base / cand, 2) if base and cand else None,
        }
    text = "\n".join(lines) + "\n"
    with open(os.path.join(OUT, f"report-{PROJECT}.md"), "w", encoding="utf-8") as f:
        f.write(text)
    with open(os.path.join(OUT, f"summary-{PROJECT}.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=1)
    print(text)
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if step_summary:
        with open(step_summary, "a", encoding="utf-8") as f:
            f.write(text)
    expected = len(CHIPS) * len(LABELS)
    good = sum(len(c["ok"]) for c in summary.values())
    if good != expected:
        sys.exit(f"only {good} of {expected} exports finished")


if __name__ == "__main__":
    main()
