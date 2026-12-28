/** An export drawn smaller than its canvas (ExportOptions `drawSmall`) rounds each fixed fit of a clip to its box to even pixels (render.ts,
 *  art-daddy/backlog#609): its boxes are the canvas's rounded to even, so a clip that fills its box at the canvas fills it drawn small (a
 *  1280x720 clip on Fast's 854x480 is 854 wide, not 853 and a black column). Its small twin, a project whose canvas is that size, keeps the
 *  fit it always had. So the command drawn small is the twin's with each fixed fit so rounded; a fit that already rounds (a zoom's) is left. */
export const drawnFit = (text: string): string =>
  text.replace(
    /force_original_aspect_ratio=(decrease|increase)(?!:force_divisible_by)/g,
    "force_original_aspect_ratio=$1:force_divisible_by=2",
  );

/** A twin's observed export (its command and the graphs and scripts staged beside it) as the export drawn small draws it. */
export function drawnTwin<
  T extends { command: { args: string[]; steps: string[][] }; staged: Record<string, string> },
>(seen: T): T {
  return {
    ...seen,
    command: {
      ...seen.command,
      args: seen.command.args.map(drawnFit),
      steps: seen.command.steps.map((step) => step.map(drawnFit)),
    },
    staged: Object.fromEntries(
      Object.entries(seen.staged).map(([name, text]) => [name, drawnFit(text)]),
    ),
  };
}
