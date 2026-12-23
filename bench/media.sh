#!/usr/bin/env bash
# BENCH ONLY (b609): fetch public-domain NASA media (images.nasa.gov) and prepare the inputs of one job's projects into $2.
# Video slices are cut by stream copy straight from NASA's server (ffmpeg seeks over https; nothing is re-encoded except P1's vertical crop).
# A file that cannot be fetched is replaced by a synthetic stand-in of the same size, rate and length, and media.json says so.
set -uo pipefail
JOB="$1"
M="$2"
FF="${PREP_FFMPEG:-ffmpeg}"
FP="${PREP_FFPROBE:-ffprobe}"
mkdir -p "$M"
A=https://images-assets.nasa.gov
ART4K="$A/video/jsc2023m000114_Artemis_II_Announcement_in_4k/jsc2023m000114_Artemis_II_Announcement_in_4k~orig.mp4"
ARTHD="$A/video/jsc2023m000114_Artemis_II_Announcement_in_4k/jsc2023m000114_Artemis_II_Announcement_in_4k~large.mp4"
ST4K="$A/video/Step_Inside_the_Station-4K/Step_Inside_the_Station-4K~orig.mp4"
STHD="$A/video/Step_Inside_the_Station-4K/Step_Inside_the_Station-4K~large.mp4"
SUIT="$A/video/jsc2019m000990_Suiting_Up_for_a_Spacewalk_MP4/jsc2019m000990_Suiting_Up_for_a_Spacewalk_MP4~orig.mp4"
PH1="$A/image/s96-18546/s96-18546~orig.jpg"
PH2="$A/image/GSFC_20171208_Archive_e000586/GSFC_20171208_Archive_e000586~orig.jpg"
PH3="$A/image/SLS_KSC_Artemis%20II%20Rollout2%2003192026_5/SLS_KSC_Artemis%20II%20Rollout2%2003192026_5~orig.jpg"
NOTES="$M/media-notes.txt"
: >"$NOTES"
note() { echo "$*" | tee -a "$NOTES"; }

# cut <url> <start s> <length s> <out>: a stream-copied slice with its sound, three tries
cut() {
  for i in 1 2 3; do
    if "$FF" -nostdin -v error -y -rw_timeout 60000000 -ss "$2" -i "$1" -t "$3" -map 0:v:0 -map '0:a:0?' -c copy -movflags +faststart "$4"; then
      note "$(basename "$4"): $1 from $2 s for $3 s (stream copy)"
      return 0
    fi
    sleep 15
  done
  return 1
}
# whole <url> <out>
whole() {
  if curl -fsSL --retry 5 --retry-delay 10 -o "$2" "$1"; then
    note "$(basename "$2"): $1 (whole file)"
    return 0
  fi
  return 1
}
# stand_in <out> <WxH> <rate> <seconds>: a synthetic picture with a tone, when NASA's file cannot be had
stand_in() {
  "$FF" -nostdin -v error -y -f lavfi -i "testsrc2=size=$2:rate=$3" -f lavfi -i "sine=frequency=330:sample_rate=48000" -t "$4" \
    -c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p -c:a aac -b:a 128k -shortest "$1"
  note "$(basename "$1"): SYNTHETIC STAND-IN $2 at $3 fps for $4 s (the NASA file could not be fetched)"
}
need() { # need <out> <WxH> <rate> <seconds> <command...>
  local out="$1" size="$2" rate="$3" secs="$4"
  shift 4
  [ -s "$out" ] && return 0
  "$@" || stand_in "$out" "$size" "$rate" "$secs"
}

art4k_60() { need "$M/art4k_60.mp4" 3840x2160 30000/1001 61 cut "$ART4K" 2440 61 "$M/art4k_60.mp4"; }

prep_p1() {
  art4k_60
  # a phone-style vertical 1080x1920 recording of the speaker, cut from the 4K original (crop around the speaker, then made smaller)
  [ -s "$M/p1_vertical.mp4" ] || {
    "$FF" -nostdin -v error -y -ss 14 -i "$M/art4k_60.mp4" -t 46.5 -vf "crop=1215:2160:430:0,scale=1080:1920:flags=lanczos" \
      -c:v libx264 -preset medium -crf 16 -pix_fmt yuv420p -c:a aac -b:a 160k -movflags +faststart "$M/p1_vertical.mp4" &&
      note "p1_vertical.mp4: art4k_60.mp4 from 14 s for 46.5 s, cropped 1215x2160 at x 430, scaled to 1080x1920 (x264 crf 16)"
  } || stand_in "$M/p1_vertical.mp4" 1080x1920 30000/1001 47
}
prep_p2() { need "$M/p2_talk.mp4" 1920x1080 30 601 cut "$ARTHD" 2400 601 "$M/p2_talk.mp4"; }
prep_p3() {
  need "$M/p3_event.mp4" 1920x1080 30 3209 whole "$ARTHD" "$M/p3_event.mp4"
  need "$M/p3_tail.mp4" 1920x1080 30 393 cut "$STHD" 0 393 "$M/p3_tail.mp4"
}
prep_p4() {
  art4k_60
  [ -s "$M/p4_talk4k.mp4" ] || ln -f "$M/art4k_60.mp4" "$M/p4_talk4k.mp4" || cp "$M/art4k_60.mp4" "$M/p4_talk4k.mp4"
  need "$M/p4_station4k.mp4" 3840x2160 60000/1001 61 cut "$ST4K" 120 61 "$M/p4_station4k.mp4"
}
prep_p5() {
  need "$M/p5_suit.mp4" 1920x1080 60000/1001 60 whole "$SUIT" "$M/p5_suit.mp4"
  need "$M/p5_station.mp4" 1920x1080 30 231 cut "$STHD" 300 231 "$M/p5_station.mp4"
  need "$M/p5_talk.mp4" 1920x1080 30 61 cut "$ARTHD" 2455 61 "$M/p5_talk.mp4"
  # a logo with a transparent outside: a white ring and a blue disc
  [ -s "$M/logo.png" ] || "$FF" -nostdin -v error -y -f lavfi -i "color=c=black:size=400x400,format=rgba" -frames:v 1 \
    -vf "geq=r=if(lt(hypot(X-200\,Y-200)\,120)\,40\,255):g=if(lt(hypot(X-200\,Y-200)\,120)\,90\,255):b=255:a=if(lt(hypot(X-200\,Y-200)\,180)\,255\,0)" \
    "$M/logo.png" && note "logo.png: synthetic 400x400 ring logo with transparency"
}
prep_p6() {
  local k=1
  for url in "$PH1" "$PH2" "$PH3"; do
    local src="$M/photo_src_$k.jpg"
    [ -s "$src" ] || whole "$url" "$src" || "$FF" -nostdin -v error -y -f lavfi -i "testsrc2=size=4032x3024:rate=1" -frames:v 1 "$src"
    k=$((k + 1))
  done
  # twelve photos of up to about 12 megapixels: four corners of each original, 62% of its width and height
  local n=1
  for k in 1 2 3; do
    for corner in "0:0" "iw*0.38:0" "0:ih*0.38" "iw*0.38:ih*0.38"; do
      local out
      out="$M/photo_$(printf %02d $n).jpg"
      [ -s "$out" ] || "$FF" -nostdin -v error -y -i "$M/photo_src_$k.jpg" -frames:v 1 \
        -vf "crop=iw*0.62:ih*0.62:${corner},scale='min(4032,iw)':-2:flags=lanczos" -q:v 2 "$out"
      n=$((n + 1))
    done
  done
  note "photo_01..12.jpg: four corner crops (62%) of three NASA photos, at most 4032 wide: $PH1 $PH2 $PH3"
  [ -s "$M/music.m4a" ] || "$FF" -nostdin -v error -y -f lavfi \
    -i "aevalsrc='(0.16*sin(2*PI*220*t)+0.12*sin(2*PI*277.18*t)+0.1*sin(2*PI*329.63*t))*(0.75+0.25*sin(2*PI*0.5*t))':s=48000:d=125" \
    -c:a aac -b:a 192k "$M/music.m4a" && note "music.m4a: synthetic 125 s chord with a slow swell (stands in for music)"
}

case "$JOB" in
  J1) prep_p1; prep_p5 ;;
  J2) prep_p2 ;;
  J3) prep_p3 ;;
  J4) prep_p4; prep_p6 ;;
  ALL) prep_p1; prep_p2; prep_p3; prep_p4; prep_p5; prep_p6 ;;
  *) echo "unknown job $JOB"; exit 2 ;;
esac

# what each file is: size, rate, length, bytes
{
  echo "["
  first=1
  for f in "$M"/*.mp4 "$M"/*.jpg "$M"/*.png "$M"/*.m4a; do
    [ -e "$f" ] || continue
    case "$(basename "$f")" in photo_src_*) continue ;; esac
    [ $first -eq 1 ] || echo ","
    first=0
    printf '{"file":"%s","probe":' "$(basename "$f")"
    "$FP" -v error -show_entries stream=codec_type,codec_name,width,height,avg_frame_rate:format=duration,size -of json "$f" | tr -d '\n'
    printf '}'
  done
  echo "]"
} >"$M/media.json"
cat "$NOTES"
