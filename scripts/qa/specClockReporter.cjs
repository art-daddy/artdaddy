// A Playwright reporter for the nightly timing's browser lane (scripts/qa/timingBudgets.mjs): it appends one JSON line
// per event to the file in ARTDADDY_SPEC_CLOCK, so the runner can see which spec is running and stop one that is over
// its time limit. It prints nothing; the list reporter beside it does the printing.
//   {"event":"start"}                    Playwright has started its page server and warm-up and is about to run tests
//   {"event":"begin","file","id","retry"} a test began (file: the spec's absolute path)
//   {"event":"end","file","id","retry","status","expected"}
//   {"event":"done","status"}
// Every line also has "at", milliseconds since 1970.
"use strict";

const { appendFileSync } = require("node:fs");

class SpecClockReporter {
  constructor() {
    this.file = process.env.ARTDADDY_SPEC_CLOCK || "";
    this.warned = false;
  }

  printsToStdio() {
    return false;
  }

  write(event) {
    if (!this.file) return;
    try {
      appendFileSync(this.file, `${JSON.stringify({ ...event, at: Date.now() })}\n`);
    } catch (error) {
      if (!this.warned) {
        this.warned = true;
        process.stderr.write(`specClockReporter: cannot write ${this.file}: ${error.message}\n`);
      }
    }
  }

  onBegin() {
    this.write({ event: "start" });
  }

  onTestBegin(test, result) {
    this.write({ event: "begin", file: test.location.file, id: test.id, retry: result.retry });
  }

  onTestEnd(test, result) {
    this.write({
      event: "end",
      file: test.location.file,
      id: test.id,
      retry: result.retry,
      status: result.status,
      expected: test.expectedStatus,
    });
  }

  onEnd(result) {
    this.write({ event: "done", status: result.status });
  }
}

module.exports = SpecClockReporter;
