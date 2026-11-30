// The rule that tells an engine that could not START from a file that failed (art-daddy/backlog#274), and how often
// the app still starts an engine that was refused. Both directions: a refusal is never taken for a file's failure, and
// an engine that ran is never taken for one that could not start.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  allowEngineStarts,
  ENGINE_REFUSALS_MAX,
  engineBlockedByWindows,
  engineCouldNotStart,
  engineRefusedNow,
  howEngineEnded,
  noteEngineLaunch,
  refusalReport,
  WINDOWS_LOAD_FAILURES,
} from "./speechEngineStart";

/** Every Windows error status, 0xC0000000 to 0xC0FFFFFF, as the signed number a process reports. */
const windowsError = fc.integer({ min: -1073741824, max: -1056964609 });
/** Windows' system integrity statuses, 0xC0E90000 to 0xC0E9FFFF. */
const integrityStatus = fc.integer({ min: 0xc0e90000 - 2 ** 32, max: 0xc0e9ffff - 2 ** 32 });
/** Something the engine printed: never blank. */
const printed = fc
  .string({ minLength: 1 })
  .filter((s) => s.trim() !== "" && !/could not start|shared/i.test(s));
const refused = (reason: string): string => `could not start whisper-cli: ${reason}`;

// The two rows from the field, as the app saw them.
const EXIT_0XC0E90002 = { code: -1058471934, stdout: "", stderr: "" };
const REFUSED_4551 = {
  code: -1,
  stdout: "",
  stderr: refused("An Application Control policy has blocked this file. (os error 4551)"),
};

describe("an engine that could not start", () => {
  it("is what the field rows show: a refused start, and Windows ending it before it printed a word", () => {
    for (const run of [EXIT_0XC0E90002, REFUSED_4551, { ...REFUSED_4551, code: null }]) {
      expect(engineCouldNotStart(run)).toBe(true);
      expect(engineBlockedByWindows(run)).toBe(true);
    }
    expect(howEngineEnded(EXIT_0XC0E90002)).toBe("exit 0xC0E90002");
    expect(howEngineEnded(REFUSED_4551)).toBe("start refused, os error 4551");
    expect(refusalReport(EXIT_0XC0E90002)).toBe("speech_engine_blocked: exit 0xC0E90002");
    expect(refusalReport(REFUSED_4551)).toBe("speech_engine_blocked: start refused, os error 4551");
  });

  it("is every Windows error status with no output at all, whatever the status", () => {
    fc.assert(
      fc.property(windowsError, fc.constantFrom("", " ", "\r\n"), (code, blank) => {
        expect(engineCouldNotStart({ code, stdout: blank, stderr: blank })).toBe(true);
      }),
    );
  });

  it("is never a run that printed anything of its own, on either stream, whatever its exit", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          windowsError,
          fc.integer({ min: -2147483648, max: 2147483647 }),
          fc.constantFrom(126, 127, ...WINDOWS_LOAD_FAILURES),
          fc.constant(null),
        ),
        printed,
        fc.boolean(),
        (code, text, onStdout) => {
          const run = onStdout
            ? { code, stdout: text, stderr: "" }
            : { code, stdout: "", stderr: text };
          expect(engineCouldNotStart(run)).toBe(false);
          expect(engineBlockedByWindows(run)).toBe(false);
        },
      ),
    );
  });

  it("is never an exit that is not a Windows error status, with no output, other than a shell's 126 and 127", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer({ min: -2147483648, max: 2147483647 }), fc.constant(null)),
        (code) => {
          fc.pre(code === null || code < -1073741824 || code > -1056964609);
          expect(engineCouldNotStart({ code, stdout: "", stderr: "" })).toBe(
            code === 126 || code === 127,
          );
        },
      ),
    );
  });

  it("is a start the app could not make, whatever the system said and in whatever language", () => {
    fc.assert(
      fc.property(fc.string(), fc.oneof(fc.constant(-1), fc.constant(null)), (reason, code) => {
        expect(engineCouldNotStart({ code, stderr: refused(reason) })).toBe(true);
      }),
    );
    expect(engineCouldNotStart({ code: 127, stderr: "" })).toBe(true);
    expect(
      engineCouldNotStart({
        code: 127,
        stderr:
          "whisper-cli: error while loading shared libraries: libvulkan.so.1: cannot open shared object file",
      }),
    ).toBe(true);
  });

  it("is every status only Windows' loader ends a process with, when nothing was printed", () => {
    for (const code of WINDOWS_LOAD_FAILURES) {
      expect(engineCouldNotStart({ code, stderr: "" }), String(code)).toBe(true);
      expect(engineBlockedByWindows({ code, stderr: "" })).toBe(false);
      // The engine printed: it got as far as its own code, so it started.
      expect(
        engineCouldNotStart({ code, stderr: "ggml_vulkan: Found 1 Vulkan devices" }),
        String(code),
      ).toBe(false);
    }
    // By their numbers: 0xC0000135, 0xC0000139 and 0xC000007B.
    for (const status of [0xc0000135, 0xc0000139, 0xc000007b])
      expect(engineCouldNotStart({ code: status - 2 ** 32, stderr: "" }), status.toString(16)).toBe(
        true,
      );
  });
});

// The review of art-daddy/backlog#274: a healthy engine echoes paths in its own log ("loading model from '...'"), and a
// folder name can hold any words at all. Read anywhere, the loader's words made three healthy runs count as three
// refusals, and the fourth healthy start was refused. Every phrase the rules read is put in such a path here.
describe("a path the engine echoes, holding the words the rules read", () => {
  const PHRASES = [
    "cannot open shared object file",
    "error while loading shared libraries",
    "x: error while loading shared libraries: y",
    "could not start whisper-cli: nothing",
    "\ncould not start whisper-cli: nothing", // a Linux folder name may hold a newline
    "An Application Control policy has blocked this file. (os error 4551)",
    "Smart App Control",
    "blocked by group policy (os error 1260)",
  ];
  const log = (folder: string): string =>
    `whisper_init_from_file_with_params_no_state: loading model from '/home/u/.local/share/${folder}/models/ggml-small.bin'\n`;
  const healthy = (folder: string) => ({
    code: 0,
    stdout: " [00:00:00.000 --> 00:00:01.000]  Hello\n",
    stderr: `${log(folder)}whisper_print_timings:    total time =  1000.00 ms\n`,
  });

  it.each(PHRASES)(
    "never makes a launch that ended well one that could not start: %j",
    (phrase) => {
      for (const run of [healthy(phrase), { ...healthy(phrase), stdout: "" }]) {
        expect(engineCouldNotStart(run)).toBe(false);
        expect(engineBlockedByWindows(run)).toBe(false);
      }
    },
  );

  it.each(PHRASES)("nor a launch that failed after the engine printed it: %j", (phrase) => {
    for (const code of [1, 3, 126, 127, -1, null, -1073741819, -1073741515, -1058471934])
      expect(engineCouldNotStart({ code, stdout: "", stderr: log(phrase) }), String(code)).toBe(
        false,
      );
  });

  it("never, for any folder name at all", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string(), fc.constantFrom(...PHRASES)),
        fc.oneof(
          fc.constant(0),
          fc.integer({ min: -2147483648, max: 2147483647 }),
          fc.constant(null),
        ),
        (folder, code) => {
          expect(engineCouldNotStart({ code, stdout: "", stderr: log(folder) })).toBe(false);
        },
      ),
    );
  });

  it.each(PHRASES)(
    "lets the engine start a fourth time and a fifth after healthy runs that echoed it, and clears what was counted before them: %j",
    (phrase) => {
      allowEngineStarts();
      for (let i = 0; i < 5; i++) {
        expect(noteEngineLaunch(healthy(phrase))).toBeNull();
        expect(engineRefusedNow(), `after healthy run ${i + 1}`).toBeNull();
      }
      noteEngineLaunch(EXIT_0XC0E90002);
      noteEngineLaunch(EXIT_0XC0E90002);
      noteEngineLaunch(healthy(phrase)); // a start the engine made: the count begins again
      noteEngineLaunch(EXIT_0XC0E90002);
      noteEngineLaunch(EXIT_0XC0E90002);
      expect(engineRefusedNow()).toBeNull();
    },
  );

  it("still reads the loader's own line, and the app's own words, on a launch that failed", () => {
    const loader =
      "/opt/artdaddy/artdaddy-whisper-cli: error while loading shared libraries: libgomp.so.1: cannot open shared object file: No such file or directory\n";
    for (const code of [127, 1]) expect(engineCouldNotStart({ code, stderr: loader })).toBe(true);
    expect(engineCouldNotStart({ code: 0, stderr: loader })).toBe(false);
    expect(engineCouldNotStart({ code: -1, stderr: refused("gone (os error 2)") })).toBe(true);
    expect(engineCouldNotStart({ code: 0, stderr: refused("gone (os error 2)") })).toBe(false);
    expect(engineBlockedByWindows({ code: 127, stderr: loader })).toBe(false);
  });
});

describe("how a start that could not be made is named", () => {
  it("names a Windows status in hex, any other exit by its number, and a refused start by its os error", () => {
    expect(howEngineEnded({ code: -1073741515, stderr: "" })).toBe("exit 0xC0000135");
    expect(howEngineEnded({ code: 127, stderr: "" })).toBe("exit 127");
    expect(howEngineEnded({ code: null, stderr: refused("gone") })).toBe("start refused");
    expect(howEngineEnded({ code: -1, stderr: refused("x (os error 5)") })).toBe(
      "start refused, os error 5",
    );
  });
});

describe("an engine Windows would not let run", () => {
  it("is every system integrity status with no output, and no other Windows status", () => {
    fc.assert(
      fc.property(integrityStatus, (code) => {
        expect(engineBlockedByWindows({ code, stderr: "" })).toBe(true);
      }),
    );
    fc.assert(
      fc.property(windowsError, (code) => {
        fc.pre(code < 0xc0e90000 - 2 ** 32 || code > 0xc0e9ffff - 2 ** 32);
        expect(engineBlockedByWindows({ code, stderr: "" })).toBe(false);
        expect(engineCouldNotStart({ code, stderr: "" })).toBe(true);
      }),
    );
  });

  it("is a refused start whose os error is a system integrity error or a group policy block, in any language", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 20000 }), fc.string(), (os, words) => {
        fc.pre(
          !/application control|smart app control|integrity policy|blocked by group policy|\(os error/i.test(
            words,
          ),
        );
        const run = { code: -1, stderr: refused(`${words} (os error ${os})`) };
        expect(engineBlockedByWindows(run)).toBe((os >= 4550 && os <= 4599) || os === 1260);
      }),
    );
    // A missing file or a broken one is not Windows' policy: the person is told the engine cannot start.
    expect(
      engineBlockedByWindows({
        code: -1,
        stderr: refused("The system cannot find the file specified. (os error 2)"),
      }),
    ).toBe(false);
    expect(engineBlockedByWindows({ code: -1073741515, stderr: "" })).toBe(false); // 0xC0000135, a missing DLL
    expect(refusalReport({ code: -1073741515, stderr: "" })).toBe(
      "speech_engine_not_started: exit 0xC0000135",
    );
  });

  it("is drawn at the edges of Windows' own ranges, and never for an engine that got as far as printing", () => {
    const signed = (status: number): number => status - 2 ** 32;
    for (const [status, blocked] of [
      [0xc0e90000, true],
      [0xc0e9ffff, true],
      [0xc0e8ffff, false],
      [0xc0ea0000, false],
    ] as const)
      expect(
        engineBlockedByWindows({ code: signed(status), stderr: "" }),
        status.toString(16),
      ).toBe(blocked);
    // The system's words in another language: only the number names the policy.
    const refusedWith = (os: number) => ({
      code: -1,
      stderr: refused(`Der Vorgang wurde verweigert. (os error ${os})`),
    });
    for (const [os, blocked] of [
      [4550, true],
      [4599, true],
      [1260, true],
      [4549, false],
      [4600, false],
      [1259, false],
      [1261, false],
    ] as const)
      expect(engineBlockedByWindows(refusedWith(os)), String(os)).toBe(blocked);
    // A status or words of a policy from an engine that had printed: it started, so Windows did not block it.
    expect(
      engineBlockedByWindows({
        code: signed(0xc0e90002),
        stderr: "whisper_init_from_file: loading",
      }),
    ).toBe(false);
    expect(
      engineBlockedByWindows({
        code: 1,
        stderr: "error: An Application Control policy has blocked this file. (os error 4551)",
      }),
    ).toBe(false);
  });

  it("is said in words that carry no path and no file name", () => {
    fc.assert(
      fc.property(fc.string(), (reason) => {
        const how = howEngineEnded({ code: -1, stderr: refused(`C:\\Users\\someone\\${reason}`) });
        expect(how).toMatch(/^start refused(, os error \d+)?$/);
      }),
    );
    fc.assert(
      fc.property(windowsError, (code) => {
        expect(howEngineEnded({ code, stderr: "" })).toMatch(/^exit 0xC0[0-9A-F]{6}$/);
      }),
    );
  });
});

describe("how often an engine that was refused is still started", () => {
  const STARTED = { code: 0, stdout: "", stderr: "whisper_print_timings: total time = 1000.00 ms" };

  it(`stops after ${ENGINE_REFUSALS_MAX} refusals in a row, and answers with the last one`, () => {
    allowEngineStarts();
    for (let i = 1; i < ENGINE_REFUSALS_MAX; i++) {
      noteEngineLaunch(EXIT_0XC0E90002);
      expect(engineRefusedNow(), `after ${i}`).toBeNull();
    }
    noteEngineLaunch(REFUSED_4551);
    expect(engineRefusedNow()).toMatchObject({
      code: REFUSED_4551.code,
      stderr: REFUSED_4551.stderr,
    });
  });

  it("counts only refusals in a row: a start the engine made, or a file it failed on, begins the count again", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("refused", "started", "file failed"), { maxLength: 30 }),
        (launches) => {
          allowEngineStarts();
          let inARow = 0;
          for (const l of launches) {
            noteEngineLaunch(
              l === "refused"
                ? EXIT_0XC0E90002
                : l === "started"
                  ? STARTED
                  : { code: 3, stdout: "", stderr: "error: failed to read audio" },
            );
            inARow = l === "refused" ? inARow + 1 : 0;
            expect(engineRefusedNow() !== null).toBe(inARow >= ENGINE_REFUSALS_MAX);
          }
        },
      ),
    );
  });

  it("starts it again once the person asks, and reports each kind of refusal once until then", () => {
    allowEngineStarts();
    expect(noteEngineLaunch(EXIT_0XC0E90002)).toBe("speech_engine_blocked: exit 0xC0E90002");
    expect(noteEngineLaunch(EXIT_0XC0E90002)).toBeNull();
    expect(noteEngineLaunch(REFUSED_4551)).toBe(
      "speech_engine_blocked: start refused, os error 4551",
    );
    expect(engineRefusedNow()).not.toBeNull();
    expect(noteEngineLaunch(STARTED)).toBeNull();
    allowEngineStarts();
    expect(engineRefusedNow()).toBeNull();
    expect(noteEngineLaunch(EXIT_0XC0E90002)).toBe("speech_engine_blocked: exit 0xC0E90002");
  });
});
