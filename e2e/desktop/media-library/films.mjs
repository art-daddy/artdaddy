// Films for the many-thumbnails lane. Every film is one solid colour of its own (from a grid whose members differ by at
// least 36 in a channel) with its number drawn in the middle, so a picture on a tile says whose film it is.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const FONT = "C\\:/Windows/Fonts/arialbd.ttf";
const LEVELS = [40, 76, 112, 148, 184, 220, 255];
export const DUP_A = "special\\dup_a\\library\\same.mp4";
export const DUP_B = "special\\dup_b\\library\\same.mp4";

export async function makeFilms(ffmpeg, out, { big = 200, more = 40 } = {}) {
  const colours = [];
  for (const r of LEVELS)
    for (const g of LEVELS)
      for (const b of LEVELS) if (!(r === 40 && g === 40 && b === 40)) colours.push([r, g, b]);
  // A fixed shuffle, so neighbouring numbers get far-apart colours and every run makes the same set.
  let seed = 348;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = colours.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [colours[i], colours[j]] = [colours[j], colours[i]];
  }
  let next = 0;
  const manifest = {};
  const hex = ([r, g, b]) => `0x${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  const text = (label, size) =>
    `drawtext=fontfile='${FONT}':text='${label}':fontsize=${size}:fontcolor=white:borderw=3:bordercolor=black:x=(w-tw)/2:y=(h-th)/2`;
  const run = (args) =>
    new Promise((resolve, reject) => {
      const p = spawn(ffmpeg, ["-v", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      let err = "";
      p.stderr.on("data", (c) => (err += c));
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${args.join(" ")}\n${err}`))));
    });
  const jobs = [];
  const place = (rel) => {
    const file = path.join(out, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    return file;
  };
  const film = (rel, { label, colour = colours[next++], codec = ["-c:v", "libx264", "-preset", "ultrafast"], size = "320x180", seconds = 1, fps = 10, fontsize = 64, key = path.basename(rel) }) => {
    const file = place(rel);
    manifest[key] = { rel, colour, label };
    if (existsSync(file) && statSync(file).size > 0) return;
    jobs.push(() =>
      run(["-f", "lavfi", "-i", `color=c=${hex(colour)}:size=${size}:rate=${fps}:duration=${seconds}`, "-vf", text(label, fontsize), ...codec, "-pix_fmt", "yuv420p", "-threads", "1", "-an", file]),
    );
  };
  const still = (rel, { label, colour = colours[next++] }) => {
    const file = place(rel);
    manifest[path.basename(rel)] = { rel, colour, label };
    jobs.push(() => run(["-f", "lavfi", "-i", `color=c=${hex(colour)}:size=640x360:duration=1:rate=1`, "-vf", text(label, 96), "-frames:v", "1", file]));
  };

  for (let i = 1; i <= big; i++) film(`big\\clip_${String(i).padStart(3, "0")}.mp4`, { label: String(i) });
  for (let i = big + 1; i <= big + more; i++) film(`more\\clip_${String(i).padStart(3, "0")}.mp4`, { label: String(i) });
  for (let i = 1; i <= 6; i++) film(`small\\s_${i}.mp4`, { label: `s${i}` });
  for (let i = 1; i <= 4; i++) film(`replace\\repl_${i}.mp4`, { label: `R${i}` });
  // Files the preview needs a copy of: MPEG-4 Part 2 in mp4, and H.264 in an MKV.
  film("special\\long_mpeg4.mp4", { label: "MPEG4", codec: ["-c:v", "mpeg4", "-q:v", "5"], size: "1280x720", seconds: 90, fps: 25, fontsize: 200 });
  film("special\\long_mkv.mkv", { label: "MKV", size: "1280x720", seconds: 60, fps: 25, fontsize: 200 });
  film("special\\copy_me.mp4", { label: "COPY", codec: ["-c:v", "mpeg4", "-q:v", "5"], size: "640x360", seconds: 30, fps: 25, fontsize: 120 });
  film("special\\dialog_1.mp4", { label: "D1" });
  film("special\\dropped_1.mp4", { label: "DROP" });
  film("special\\folderdrop\\in_folder.mp4", { label: "FOLDER" });
  film("special\\black_all.mp4", { label: " ", colour: [0, 0, 0] });
  still("special\\still_png.png", { label: "PNG" });
  still("special\\still_jpg.jpg", { label: "JPG" });
  still("special\\still_tiff.tif", { label: "TIF" });
  {
    const colour = colours[next++];
    manifest["still_svg.svg"] = { rel: "special\\still_svg.svg", colour, label: "SVG" };
    writeFileSync(
      place("special\\still_svg.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="rgb(${colour.join(",")})"/><text x="320" y="212" font-family="Arial" font-weight="bold" font-size="96" text-anchor="middle" fill="white" stroke="black" stroke-width="3">SVG</text></svg>`,
    );
  }
  manifest["tone.wav"] = { rel: "special\\tone.wav", colour: null, label: "audio" };
  jobs.push(() => run(["-f", "lavfi", "-i", "sine=frequency=440:duration=3", place("special\\tone.wav")]));
  // Two different films of one name, each in a folder called "library".
  film(DUP_A, { label: "DUPA", key: DUP_A });
  film(DUP_B, { label: "DUPB", key: DUP_B });
  // The picture the generation test double returns.
  still("gen\\qa_generated.png", { label: "GEN" });

  let at = 0;
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (at < jobs.length) await jobs[at++]();
    }),
  );
  writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 1));
  return manifest;
}
