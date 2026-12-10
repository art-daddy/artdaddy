// The captured billing payloads (fixtures/server.json) live in this PUBLIC repository, so they carry only what the app
// reads: none of the server's internal ledger fields (how a balance is made of lots, whether a plan is "in standing",
// which pool an account is billed from). The full capture stays in the private server repository, whose exporter writes
// this public projection of it. The rule is checked on every sample, against what the app's own readers take from it,
// so a new internal field cannot slip in through a sample nobody looked at.
import { describe, expect, it } from "vitest";

import fixtures from "./fixtures/server.json";
import { parseBillingState } from "./parse";

type Sample = Record<string, unknown>;
const samples = fixtures.samples as unknown as Record<string, Sample>;

/** What src/api/usage.ts reads from a /usage reply (and a 402's detail reads the same balance fields). */
const USAGE_READ = [
  "metered",
  "used",
  "limit",
  "remaining",
  "over",
  "pause_scope",
  "held",
  "billing",
  "wallet",
  "free_grant",
  "device_hash",
];
/** What src/api/usage.ts reads from the paid-credit summary of a /usage reply. */
const USAGE_WALLET_READ = ["plan", "topup", "spendable", "frozen"];
const FREE_GRANT_READ = ["state", "reason", "resumes_at"];

const keys = (value: unknown): string[] =>
  typeof value === "object" && value !== null ? Object.keys(value).sort() : [];

describe("the public capture carries no ledger field the app does not read", () => {
  it("every paid-credit summary of the billing state has only the fields the screen reads", () => {
    const states = Object.entries(samples).filter(([name]) => name.startsWith("state_"));
    expect(states.length).toBeGreaterThan(5);
    for (const [name, sample] of states) {
      const read = parseBillingState(sample);
      if (sample.wallet === null) continue;
      expect(keys(sample.wallet), name).toEqual(keys(read.wallet));
    }
    expect(states.some(([, sample]) => sample.wallet !== null)).toBe(true);
  });

  it("every /usage sample has only the fields the app reads, its paid credits included", () => {
    const usage = Object.entries(samples).filter(([name]) => name.startsWith("usage_"));
    expect(usage.length).toBeGreaterThan(3);
    for (const [name, sample] of usage) {
      for (const key of keys(sample)) expect(USAGE_READ, `${name}.${key}`).toContain(key);
      for (const key of keys(sample.wallet))
        expect(USAGE_WALLET_READ, `${name}.wallet.${key}`).toContain(key);
      for (const key of keys(sample.free_grant))
        expect(FREE_GRANT_READ, `${name}.free_grant.${key}`).toContain(key);
    }
    expect(usage.some(([, sample]) => sample.wallet !== undefined)).toBe(true);
  });

  it("no sample anywhere names the ledger's own bookkeeping", () => {
    const text = JSON.stringify(fixtures);
    for (const internal of ['"lots"', '"standing"', '"pool"'])
      expect(text.includes(internal), internal).toBe(false);
  });
});
