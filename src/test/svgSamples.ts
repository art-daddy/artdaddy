// Effects as design tools write them, for the checks of how much drawing an SVG comes to (media/svgDraw.ts,
// art-daddy/backlog#347): each must be taken and drawn exactly as before, in the unit tests and in a real browser
// (e2e/ui/media-library/svgDraw.spec.ts).
const NS = 'xmlns="http://www.w3.org/2000/svg"';

/** A card with `drops` drop shadows and `inners` inner shadows, written as Figma writes it: each shadow its own few
 *  steps over the shape's outline, laid over the ones before it. */
export function figmaCard(drops: number, inners: number): string {
  const alpha = "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0";
  let steps = `<feFlood flood-opacity="0" result="BackgroundImageFix"/>`;
  let last = "BackgroundImageFix";
  let n = 0;
  const shadow = (kind: string, composite: string) => {
    n++;
    steps +=
      `<feColorMatrix in="SourceAlpha" type="matrix" values="${alpha}" result="hardAlpha"/>` +
      `<feOffset dy="${2 * n}"/><feGaussianBlur stdDeviation="${n}"/><feComposite in2="hardAlpha" ${composite}/>` +
      `<feColorMatrix type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.25 0"/>` +
      `<feBlend mode="normal" in2="${last}" result="effect${n}_${kind}"/>`;
    last = `effect${n}_${kind}`;
  };
  for (let i = 0; i < drops; i++) shadow("dropShadow", `operator="out"`);
  steps += `<feBlend mode="normal" in="SourceGraphic" in2="${last}" result="shape"/>`;
  last = "shape";
  for (let i = 0; i < inners; i++) shadow("innerShadow", `operator="arithmetic" k2="-1" k3="1"`);
  return (
    `<svg ${NS} width="480" height="320" viewBox="0 0 480 320" fill="none"><g filter="url(#f)">` +
    `<rect x="40" y="40" width="400" height="240" rx="24" fill="#E0E5EC"/></g><defs><filter id="f" x="0" y="0" ` +
    `width="480" height="320" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">${steps}</filter>` +
    `</defs></svg>`
  );
}

/** A shadow under each of `n` thin lines: its region many times the line's height, as a shadow under a line needs. */
export function thinLineShadows(n: number): string {
  const lines = Array.from(
    { length: n },
    (_, i) =>
      `<rect x="20" y="${10 + i * 5}" width="760" height="1" fill="#333" filter="url(#s)"/>`,
  ).join("");
  return (
    `<svg ${NS} width="800" height="${20 + n * 5}"><filter id="s" x="-5%" y="-500%" width="110%" height="1100%">` +
    `<feGaussianBlur in="SourceAlpha" stdDeviation="1.5"/><feOffset dy="1.5" result="o"/>` +
    `<feMerge><feMergeNode in="o"/><feMergeNode in="SourceGraphic"/></feMerge></filter>${lines}</svg>`
  );
}

/** A glow around each of `n` small shapes, its region six times the shape's size each way, as Inkscape sizes one. */
export function glows(n: number): string {
  const dots = Array.from(
    { length: n },
    (_, i) =>
      `<circle cx="${40 + (i % 10) * 80}" cy="${40 + Math.floor(i / 10) * 80}" r="6" fill="#0cf" filter="url(#g)"/>`,
  ).join("");
  return (
    `<svg ${NS} width="840" height="${80 * Math.ceil(n / 10) + 40}"><filter id="g" x="-2.5" y="-2.5" width="6" ` +
    `height="6" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="8" result="b"/>` +
    `<feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>${dots}</svg>`
  );
}

/** Each sample, by what it is. */
export const DESIGN_EFFECTS: readonly (readonly [string, string])[] = [
  ["a card with three drop shadows and two inner ones, as Figma writes it", figmaCard(3, 2)],
  ["a card with four of each", figmaCard(4, 4)],
  ["a card with ten drop shadows", figmaCard(10, 0)],
  ["a shadow under each of 200 thin lines", thinLineShadows(200)],
  ["a glow six times the size of each of 100 small shapes", glows(100)],
];
