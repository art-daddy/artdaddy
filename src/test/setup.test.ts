import { waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

// Fails when setup.ts stops raising either default: a first use on a full PC takes longer than 1 s.
it("a wait that names no timeout lasts past one second", async () => {
  const late = Date.now() + 1_200;
  const arrived = () => expect(Date.now()).toBeGreaterThanOrEqual(late);
  await Promise.all([waitFor(arrived), vi.waitFor(arrived)]);
});
