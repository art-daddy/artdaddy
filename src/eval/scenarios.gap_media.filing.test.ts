// The failure lay_join_filing_fails stages is the app's own reply, word for word: what run_ffmpeg answers when ffmpeg
// made the file but another program held a file in the project's folder while it was filed in the library
// (art-daddy/backlog#271). The real tool runs here, through the registry every agent's call passes, on a project held
// in memory whose library catalog Windows will not let it write; only ffmpeg and ffprobe are stood in for. When the
// app's words change, this fails until the case's stand-in says the same.
import { describe, expect, it } from "vitest";

import { ProjectDisk } from "../test/projectDisk";
import type { CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { registerMediaTools } from "../tools/media";
import { ClientToolRegistry } from "../tools/registry";
import { INTERNAL_DIR, ProjectStoreAccess, joinPath } from "../tools/store";
import { filingFailedInUse } from "./scenarios/gap_media";
import { CONCERT } from "./scenarios/gap_media_footage";

const DIR = "D:/Projects/concert";

/** A project whose library catalog another program holds open, as Windows reports it. */
class CatalogInUse extends ProjectDisk {
  async writeTextFile(path: string, contents: string): Promise<void> {
    if (ProjectDisk.key(path).startsWith(joinPath(DIR, INTERNAL_DIR, "library")))
      throw new Error(
        `failed to write ${path}: The process cannot access the file because it is being used by another process. (os error 32)`,
      );
    return super.writeTextFile(path, contents);
  }
}

/** ffprobe describes the joined concert; ffmpeg writes its output, its last argument. */
function runnerOn(disk: ProjectDisk): CommandRunner {
  const probe = JSON.stringify({
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: String(CONCERT.seconds) },
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        width: 1920,
        height: 1080,
        r_frame_rate: "30/1",
        avg_frame_rate: "30/1",
        pix_fmt: "yuv420p",
      },
      { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
    ],
  });
  return {
    async run(program, args) {
      if (program === "ffprobe") return { code: 0, stdout: probe, stderr: "" };
      disk.put(String(args[args.length - 1]), "the joined concert");
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

const JOIN = {
  inputs: CONCERT.parts.map((p) => p.ref),
  output_name: "concert full.mp4",
  args: [
    "-i",
    "{in0}",
    "-i",
    "{in1}",
    "-i",
    "{in2}",
    "-filter_complex",
    "concat=n=3:v=1:a=1",
    "{out}",
  ],
};

describe("lay_join_filing_fails stages the reply the app gives", () => {
  it("run_ffmpeg's answer when the made file cannot be filed is the case's fault, word for word", async () => {
    const disk = new CatalogInUse();
    disk.put(
      joinPath(DIR, INTERNAL_DIR, "library.json"),
      JSON.stringify({
        version: 1,
        clips: CONCERT.parts.map((p) => ({
          id: p.ref,
          filename: p.file,
          path: `library/${p.ref}.mp4`,
          kind: "video",
        })),
        folders: [],
      }),
    );
    for (const p of CONCERT.parts) disk.put(joinPath(DIR, "library", `${p.ref}.mp4`), p.file);
    const ctx = { store: new ProjectStoreAccess(DIR, disk), runner: runnerOn(disk) };
    const registry = new ClientToolRegistry();
    registerMediaTools(registry, () => ctx as ClientToolContext);

    const reply = await registry.run("run_ffmpeg", JOIN);

    expect(reply).toEqual(filingFailedInUse(JOIN));
    // "was made" is true: what ffmpeg wrote is still on the disk, and nothing reached the library.
    const made = [...disk.snapshot(DIR)].filter(
      ([, b]) => new TextDecoder().decode(b) === "the joined concert",
    );
    expect(made).toHaveLength(1);
    expect(made[0][0]).not.toContain("/library/");
  });
});
