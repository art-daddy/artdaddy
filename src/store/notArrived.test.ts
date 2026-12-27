// The files a person tried to attach or import that did not come through, kept for their next message (art-daddy/backlog#1043).
// What is asserted is what the next message is given: the names, once, by the file's own name only.
import { afterEach, describe, expect, it } from "vitest";

import {
  NOT_ARRIVED_TTL_MS,
  noteArrived,
  noteNotArrived,
  resetNotArrived,
  takeNotArrived,
} from "./notArrived";

afterEach(() => resetNotArrived());

describe("the files that did not come through", () => {
  it("are given once, to the next message of their own project, oldest first, by their own names", () => {
    noteNotArrived("p1", ["C:\\Users\\user\\Private\\A001.braw"], 1_000);
    noteNotArrived("p2", ["/Users/user/Shoot/other.mov"], 1_500);
    noteNotArrived("p1", ["E:/cards/B002.braw"], 2_000);
    expect(takeNotArrived("p1", 3_000)).toEqual(["A001.braw", "B002.braw"]);
    expect(takeNotArrived("p1", 3_000)).toEqual([]);
    expect(takeNotArrived("p2", 3_000)).toEqual(["other.mov"]);
  });

  it("are kept for no project (the start screen has no message to give them to)", () => {
    noteNotArrived("", ["D:/x.mov"], 0);
    expect(takeNotArrived("", 1)).toEqual([]);
  });

  it("leave out a file brought in since, and name a file that failed twice once", () => {
    noteNotArrived("p1", ["D:/a/x.mov", "D:/a/y.mov"], 0);
    noteArrived("p1", ["E:/elsewhere/x.mov"]);
    noteNotArrived("p1", ["D:/a/y.mov"], 10);
    expect(takeNotArrived("p1", 20)).toEqual(["y.mov"]);
  });

  it("leave out a failure older than the time limit: no message was sent about it", () => {
    noteNotArrived("p1", ["old.mov"], 0);
    noteNotArrived("p1", ["new.mov"], NOT_ARRIVED_TTL_MS);
    expect(takeNotArrived("p1", NOT_ARRIVED_TTL_MS + 1)).toEqual(["new.mov"]);
  });
});
