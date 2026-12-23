import { useSyncExternalStore } from "react";

import { refusalWording, subscribeRefusalWording } from "../api/usage";

/** Renders the caller again whenever a refusal for credits read now would be worded otherwise: when the server first says
 *  whether paid plans are open, when they open or close, and when where the subscription stands arrives or changes
 *  (refusalWording). Every component that shows the words of a saved refusal (wordedNow, forThePerson, creditRefusal,
 *  jobNoteSummary) calls it, so what is on screen follows the billing state as it arrives (art-daddy/backlog#1082). */
export function useRefusalWording(): string {
  return useSyncExternalStore(subscribeRefusalWording, refusalWording);
}
