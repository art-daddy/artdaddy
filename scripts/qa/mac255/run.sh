#!/usr/bin/env bash
# QA only (branch qa/exporter-609-mac), never merged. Measures art-daddy/artdaddy#255 on a Mac: the Fast export of the
# base and of the candidate in same-window pairs (base, candidate, candidate, base), one export at a time, with the chip
# (VideoToolbox) and without it (x264). Usage, from the repository root: run.sh E1|E4 [chips, default "on off"]
# Uploaded: reports/mac255 (rows, logs, machine). The media and the exported videos stay on the runner.
set -uo pipefail

PROJECT=${1:?E1 or E4}
CHIPS=${2:-on off}
BASE=88e0d9d5cdd74057e80f8d6f57d3034d863f4f88
CAND=7f0c830148f364a06ed88414d896259d9ab6efbe
ROOT=$(pwd)
W=${RUNNER_TEMP:-$ROOT}/mac255
OUT=$ROOT/reports/mac255
TRIPLE=aarch64-apple-darwin
FF=$ROOT/src-tauri/binaries/artdaddy-ffmpeg-$TRIPLE
FP=$ROOT/src-tauri/binaries/artdaddy-ffprobe-$TRIPLE
mkdir -p "$W/media" "$W/keep" "$W/arms" "$W/work" "$OUT"

say() { echo "=== $(date -u +%H:%M:%S) $*"; }
die() { say "FAILED: $*"; exit 1; }

export MAC255_CPUFAMILY=$(sysctl -n hw.cpufamily)
export MAC255_MACOS=$(sw_vers -productVersion)
{
  sw_vers
  sysctl -n machdep.cpu.brand_string
  echo "cpus $(sysctl -n hw.ncpu), memory $(($(sysctl -n hw.memsize) / 1073741824)) GB"
  df -h /
} | tee "$OUT/machine.txt"

say "sidecars"
node scripts/fetch-sidecars.mjs --only ffmpeg,ffprobe || die "sidecars"

say "native test program, in the background (src-tauri is the same in both arms)"
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib jobs::tests::render_sequence_real_artifact --no-run \
  --message-format=json-render-diagnostics >"$W/cargo.json" 2>"$OUT/cargo.log" &
cargo_pid=$!

say "arms"
git diff --stat "$BASE" "$CAND" -- src-tauri package.json package-lock.json vite.config.ts vitest.smoke.config.ts \
  | tee "$OUT/arms-native-diff.txt"
pids=()
for arm in base cand; do
  sha=$BASE
  [ "$arm" = cand ] && sha=$CAND
  git worktree add --detach "$W/arms/$arm" "$sha" || die "worktree $arm"
  mkdir -p "$W/arms/$arm/src-tauri/binaries"
  cp "$FF" "$FP" "$W/arms/$arm/src-tauri/binaries/" || die "copy sidecars $arm"
  cp scripts/qa/mac255/mac255.e2e.ts "$W/arms/$arm/src/timeline/" || die "copy rig $arm"
  (cd "$W/arms/$arm" && npm ci --no-audit --no-fund --loglevel=error) &
  pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid" || die "npm ci"; done
"$FF" -hide_banner -version | head -n 1 | tee -a "$OUT/machine.txt"
if "$FF" -hide_banner -v error -f lavfi -i testsrc2=size=1920x1080:rate=30 -frames:v 30 -c:v h264_videotoolbox \
  -q:v 63 -g 250 -pix_fmt nv12 -f null -; then
  echo "h264_videotoolbox encodes on this runner" | tee -a "$OUT/machine.txt"
else
  echo "h264_videotoolbox does NOT encode on this runner" | tee -a "$OUT/machine.txt"
fi

# Synthetic sources with the same size, rate, codec, bit rate and length as the ones the Windows runs used.
gen() { # file rate noise frames profile rate_bps maxrate bufsize
  "$FF" -hide_banner -v error -f lavfi -i "testsrc2=size=3840x2160:rate=$2" \
    -vf "noise=all_seed=1:alls=$3:allf=t+u,format=yuv420p" -frames:v "$4" -c:v libx264 -preset veryfast \
    -profile:v "$5" -level:v 5.2 -b:v "$6" -maxrate "$7" -bufsize "$8" -g 60 -bf 2 -color_range tv \
    -colorspace bt709 -color_primaries bt709 -color_trc bt709 -an -movflags +faststart "$W/media/$1" \
    || die "media $1"
  "$FP" -v error -show_entries stream=codec_name,profile,width,height,pix_fmt,r_frame_rate,nb_frames,bit_rate \
    -show_entries format=duration,size -of compact "$W/media/$1" | tee "$OUT/media.txt"
}
say "media"
case $PROJECT in
  E1) gen talk_4k30.mp4 30000/1001 8 902 high 78M 100M 156M ;;
  E4) gen busy_4k60.mp4 60000/1001 20 3598 main 48M 65M 96M ;;
  *) die "unknown project $PROJECT" ;;
esac

say "wait for the native test program"
wait "$cargo_pid" || { tail -n 40 "$OUT/cargo.log"; die "cargo"; }
EXE=$(node -e '
  for (const line of require("fs").readFileSync(process.argv[1], "utf8").split("\n")) {
    if (!line.startsWith("{")) continue;
    const j = JSON.parse(line);
    if (j.reason === "compiler-artifact" && j.target.name === "artdaddy_lib" && j.profile.test && j.executable)
      console.log(j.executable);
  }' "$W/cargo.json" | tail -n 1)
[ -x "$EXE" ] || die "no native test program"
"$EXE" --list >/dev/null

for chip in $CHIPS; do
  for window in 1b:base:B1 2c:cand:C2,C3 3b:base:B4; do
    IFS=: read -r n arm labels <<<"$window"
    say "window $PROJECT chip $chip $n ($arm: $labels)"
    (cd "$W/arms/$arm" &&
      ARTDADDY_SMOKE_NO_WARMUP=1 MAC255_PROJECT=$PROJECT MAC255_CHIP=$chip MAC255_ARM=$arm MAC255_LABELS=$labels \
        MAC255_WINDOW="$PROJECT-$chip-$n" MAC255_OUT="$OUT/rows.jsonl" MAC255_MEDIA="$W/media" MAC255_KEEP="$W/keep" \
        MAC255_WORK="$W/work" MAC255_NATIVE_EXE="$EXE" \
        npx vitest run --config vitest.smoke.config.ts src/timeline/mac255.e2e.ts) 2>&1 |
      tee "$OUT/window-$PROJECT-$chip-$n.log" || say "window $n failed"
  done
done
say "done"
