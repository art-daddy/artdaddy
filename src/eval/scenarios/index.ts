import type { Scenario } from "../types";
import { WITHDRAWN_TOOLS } from "../../contract/withdrawn";
import { AGENT_LOOP_SCENARIOS } from "./agent_loop";
import { CANONICAL } from "./canonical";
import { DOCUMENT_SCENARIOS } from "./documents";
import { EFFECT_SCENARIOS } from "./effects";
import { EXPORT_SCENARIOS, RECOVERY_SCENARIOS } from "./exports";
import { COMPLAINT_SCENARIOS } from "./gap_complaints";
import { CONTEXT_WINDOW_SCENARIOS } from "./context_window";
import { CREDIT_SCENARIOS } from "./credits";
import { GAP_FOLLOWUPS } from "./gap_followups";
import { GAP_CONTEXT_SCENARIOS } from "./gap_context";
import { GAP_WHOLEVIDEO } from "./gap_wholevideo";
import { GAP_MEDIA_SCENARIOS } from "./gap_media";
import { GAP_ASYNC_SCENARIOS } from "./gap_async";
import { GAP_LANGUAGES } from "./gap_languages";
import { IMAGE_MODEL_SCENARIOS } from "./image_models";
import { JOURNEYS } from "./journeys";
import { PLAN_SCENARIOS } from "./plans";
import { REGRESSIONS } from "./regressions";
import { STUDIO_SCENARIOS } from "./studio";
import { VOICE_SCENARIOS } from "./voice";

/** The main lane's corpus: canonical capability coverage (one verb, one assertion),
 *  known-bug regressions, end-to-end journeys (a whole job, graded on sequencing +
 *  deliverable rather than geometry alone), the export lane (graded purely on what
 *  the model DID, since a wasted render is invisible in the final timeline), and the
 *  studio surface (the catalog outside the timeline verbs — research, vision,
 *  generation, project, library). Add entries to the matching file to grow it.
 *
 *  The export-recovery cases are NOT here. They need a server whose tool list matches their
 *  stand-ins and a real ffmpeg, and the harness stops them before inference anywhere else, so in
 *  this list they could only ever be recorded as harness errors. They run in their own lane,
 *  src/eval/recoveryCampaign.e2e.ts, as RECOVERY_LANE. */
const scenarios: Scenario[] = [
  ...CANONICAL,
  ...EFFECT_SCENARIOS,
  ...REGRESSIONS,
  ...JOURNEYS,
  ...EXPORT_SCENARIOS,
  ...STUDIO_SCENARIOS,
  ...COMPLAINT_SCENARIOS,
  ...GAP_FOLLOWUPS,
  ...GAP_CONTEXT_SCENARIOS,
  ...GAP_WHOLEVIDEO,
  ...GAP_MEDIA_SCENARIOS,
  ...GAP_ASYNC_SCENARIOS,
  ...GAP_LANGUAGES,
  ...IMAGE_MODEL_SCENARIOS,
  ...VOICE_SCENARIOS,
  ...DOCUMENT_SCENARIOS,
  ...CONTEXT_WINDOW_SCENARIOS,
  ...CREDIT_SCENARIOS,
  ...PLAN_SCENARIOS,
  ...AGENT_LOOP_SCENARIOS,
];

const withdrawn = new Set(WITHDRAWN_TOOLS);
export const DISABLED_SCENARIOS = scenarios.filter((scenario) =>
  scenario.expectTools?.some((name) => withdrawn.has(name)),
);
const disabled = new Set(DISABLED_SCENARIOS);
export const ALL_SCENARIOS = scenarios.filter((scenario) => !disabled.has(scenario));

/** The export-recovery cases, run only by recoveryCampaign.e2e.ts. */
export const RECOVERY_LANE: readonly Scenario[] = RECOVERY_SCENARIOS;
