/** Which rule makes the time estimate a person reads (art-daddy/backlog#366). `true`: the guess from the export's size, corrected by how
 *  long this PC's own finished exports took against their guesses (exportOptions.ts `shownEstimate`). `false`: the rule before it, number
 *  for number: the slowest matching export, else the guess. What the app decides with by itself reads the rule before either way (the
 *  decision estimate, exportOptions.ts `estimateExport`). The undo for one release, with the rule it brings back; both go in the release
 *  after. */
export const PC_CORRECTED_ESTIMATE: boolean = true;
