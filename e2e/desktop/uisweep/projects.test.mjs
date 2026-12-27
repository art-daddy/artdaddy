// The clean-up's rules, without an app: what a run may remove, what counts as left behind, and the active-project
// warning (e2e/desktop/uisweep/projects.mjs, fed by the sweep's own record, scripts/uisweep/lib/ledger.mjs).
//
//   node --test e2e/desktop/uisweep/projects.test.mjs
//
// Review findings 1 to 3 of art-daddy/artdaddy#136: the clean-up took any new `uisweep_*` folder as its own (and the
// sweep's start deleted every one), it never looked at the project list, and a removal that failed was only a string.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { ledgerLine, parseLedger } from "../../../scripts/uisweep/lib/ledger.mjs";
import {
  activeProjectWarning,
  appearedSince,
  describeLeftover,
  leftovers,
  lostSince,
  removalPlan,
  unrecorded,
} from "./projects.mjs";

const RUN = "a1b2c3d4e5f6";
const OWNER = "tldrop916370_6ab1b4";
const OWNERS_LOOKALIKE = "uisweep_owner_123abc";
const EARLIER_RUN = "uisweep_2026_12_05t10_00_00_abcdef";
const OTHER_RUN_NOW = "uisweep_2026_12_06t12_00_00_999999";
const THIS_RUN = "uisweep_2026_12_06t12_00_01_aaaaaa";

const view = (ids, folders = ids, names = {}) => ({ ids, folders, names });

test("only the ids this run recorded are removed: a uisweep_ project that was there, or another run's, never is", () => {
  const before = view([OWNER, OWNERS_LOOKALIKE, EARLIER_RUN]);
  const record =
    ledgerLine(RUN, "creating", { name: "uisweep-2026-12-06T12-00-01-aaaaaa" }) +
    ledgerLine(RUN, "created", { name: "uisweep-2026-12-06T12-00-01-aaaaaa", id: THIS_RUN });
  const plan = removalPlan(parseLedger(record, RUN).ids, before);
  assert.deepEqual(plan.remove, [THIS_RUN]);
  for (const id of [OWNERS_LOOKALIKE, EARLIER_RUN, OTHER_RUN_NOW, OWNER])
    assert.ok(!plan.remove.includes(id), `${id} must not be removed`);
});

test("a recorded id that was already in the list or the folder before the run began is refused, not removed", () => {
  const plan = removalPlan([OWNERS_LOOKALIKE, EARLIER_RUN, THIS_RUN], {
    ids: [OWNERS_LOOKALIKE],
    folders: [EARLIER_RUN],
  });
  assert.deepEqual(plan.remove, [THIS_RUN]);
  assert.deepEqual(
    plan.refused.map((r) => r.id),
    [OWNERS_LOOKALIKE, EARLIER_RUN],
  );
});

test("an id that is not a plain project id (a path, a dot-dot, upper case) is refused", () => {
  const plan = removalPlan(["..", "a/b", "C:\\x", "Uisweep_x", "", THIS_RUN], view([]));
  assert.deepEqual(plan.remove, [THIS_RUN]);
  assert.equal(plan.refused.length, 5);
});

test("the record: another run's lines and a line cut short are not this run's; a begun name with no id is reported", () => {
  const text =
    ledgerLine("another-run", "created", { name: "x", id: OTHER_RUN_NOW }) +
    ledgerLine(RUN, "creating", { name: "uisweep-one" }) +
    ledgerLine(RUN, "created", { name: "uisweep-one", id: THIS_RUN }) +
    ledgerLine(RUN, "creating", { name: "uisweep-two" }) +
    '{"run":"a1b2c3d4e5f6","event":"created","name":"uisweep-two","id":"uisw';
  const r = parseLedger(text, RUN);
  assert.deepEqual(r.ids, [THIS_RUN]);
  assert.deepEqual(r.unresolved, ["uisweep-two"]);
  assert.equal(r.ignored, 2);
});

test("a project begun but never recorded is found by its exact name only, never by a shared prefix", () => {
  const now = view([OWNERS_LOOKALIKE, "uisweep_two_123456", "uisweep_two_copy_654321"], [], {
    [OWNERS_LOOKALIKE]: "uisweep owner",
    uisweep_two_123456: "uisweep-two",
    uisweep_two_copy_654321: "uisweep-two copy",
  });
  assert.deepEqual(unrecorded(["uisweep-two"], now), [
    { name: "uisweep-two", ids: ["uisweep_two_123456"] },
  ]);
});

test("a removal is done only when the id is gone from both the folder and the list", () => {
  const ids = ["gone_000001", "entry_left_000002", "folder_left_000003", "both_left_000004"];
  const now = view(
    [OWNER, "entry_left_000002", "both_left_000004"],
    [OWNER, "folder_left_000003", "both_left_000004"],
  );
  assert.deepEqual(leftovers(ids, now), [
    { id: "entry_left_000002", folder: false, entry: true },
    { id: "folder_left_000003", folder: true, entry: false },
    { id: "both_left_000004", folder: true, entry: true },
  ]);
  assert.equal(
    describeLeftover({ id: "entry_left_000002", folder: false, entry: true }),
    "entry_left_000002 (its entry in the project list)",
  );
});

test("a project that was there before and is gone after is a loss, unless the clean-up meant to remove it", () => {
  const before = view([OWNER, OWNERS_LOOKALIKE, THIS_RUN], [OWNER, OWNERS_LOOKALIKE, THIS_RUN]);
  const now = view([OWNER], [OWNER, OWNERS_LOOKALIKE]);
  assert.deepEqual(lostSince(before, now, [THIS_RUN]), {
    entries: [OWNERS_LOOKALIKE],
    folders: [],
  });
});

test("a project there after the run that was not before and is not in the record is reported, whatever its name", () => {
  const before = view([OWNER], [OWNER]);
  const now = view([OWNER, THIS_RUN, OTHER_RUN_NOW], [OWNER, THIS_RUN, "made_elsewhere_000001"]);
  assert.deepEqual(appearedSince(before, now, [THIS_RUN]), {
    entries: [OTHER_RUN_NOW],
    folders: ["made_elsewhere_000001"],
  });
  assert.deepEqual(appearedSince(before, view([OWNER], [OWNER]), [THIS_RUN]), {
    entries: [],
    folders: [],
  });
});

test("the active project: a warning naming art-daddy/backlog#465 when it changed, nothing when it did not", () => {
  assert.equal(activeProjectWarning(OWNER, OWNER), null);
  assert.equal(activeProjectWarning(null, undefined), null);
  for (const [a, b] of [
    [OWNER, THIS_RUN],
    [OWNER, null],
    [null, OWNER],
  ]) {
    const w = activeProjectWarning(a, b);
    assert.match(w, /art-daddy\/backlog#465/);
    assert.ok(w.includes(a ?? "none") && w.includes(b ?? "none"), w);
  }
});

test("whatever was there before and whatever the record says, only recorded ids that are new are removed", () => {
  const id = fc.stringMatching(/^[a-z0-9_]{1,20}$/);
  fc.assert(
    fc.property(
      fc.uniqueArray(id, { maxLength: 30 }),
      fc.uniqueArray(id, { maxLength: 30 }),
      fc.array(fc.oneof(id, fc.string()), { maxLength: 20 }),
      (listed, folders, recorded) => {
        const { remove, refused } = removalPlan(recorded, { ids: listed, folders });
        for (const r of remove) {
          assert.ok(recorded.includes(r), `${r} was never recorded`);
          assert.ok(!listed.includes(r) && !folders.includes(r), `${r} was there before`);
        }
        assert.equal(remove.length + refused.length, new Set(recorded).size);
      },
    ),
  );
});
