// Types for canvasQuestion.mjs, for the browser tests (e2e/ui), which are TypeScript.
export interface PageDriver {
  eval(expression: string): Promise<unknown>;
}

export interface CanvasBox {
  title: string;
  text: string;
  buttons: string[];
  remember: boolean;
}

export type CanvasAnswer = "Keep Current" | "Change to Match";

export function canvasBox(d: PageDriver): Promise<CanvasBox | null>;
export function waitCanvasBox(d: PageDriver, ms?: number): Promise<CanvasBox>;
export function pressInCanvasBox(d: PageDriver, button: CanvasAnswer): Promise<boolean>;
export function answerWhile<T>(
  d: PageDriver,
  placing: Promise<T>,
  button: CanvasAnswer,
): Promise<{ result: T; asked: CanvasBox | null }>;
