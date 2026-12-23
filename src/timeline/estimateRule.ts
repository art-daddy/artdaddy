/** Which rule makes an export's time estimate (art-daddy/backlog#366). `true`: the guess from the export's size, corrected by how long this
 *  PC's own finished exports took against their guesses (exportOptions.ts `estimateExport`). `false`: the rule before it, number for number:
 *  the slowest matching export, else the guess. The undo for one release, with the rule it brings back; both go in the release after. */
export const PC_CORRECTED_ESTIMATE: boolean = true;
