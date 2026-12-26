// The export-estimate rows as a lane of the QA machine (art-daddy/backlog#55): rerun.ps1 builds the page and the shell and
// runs the rows there, and the rows' reports go into the run's evidence folder (QA_RUN_DIR), which comes back to the caller.
//
//   qa_win1_lane.ps1 -Item <item> -Ref <commit> -Mode lane -Lane e2e/desktop/export/estimate/qaMachine.mjs -Filter normal,stall
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..", "..");
const rows = process.argv[2] || "normal,stall,shortstall,nearstall,heavy";
const label = `qamachine-${Date.now()}`;

const run = spawnSync(
  "powershell",
  [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    path.join(here, "rerun.ps1"),
    "-Rows",
    rows,
    "-Label",
    label,
  ],
  { cwd: root, stdio: "inherit" },
);

const reports = path.join(root, "reports", "qa", "export", "estimate");
const evidence = process.env.QA_RUN_DIR;
if (evidence && existsSync(reports))
  for (const name of readdirSync(reports))
    if (name.startsWith(label))
      cpSync(path.join(reports, name), path.join(evidence, name), { recursive: true });
process.exit(run.status ?? 1);
