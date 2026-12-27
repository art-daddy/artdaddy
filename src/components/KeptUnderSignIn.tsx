import { useEffect, useRef, type ReactNode } from "react";

import { isSignedOutGate, useAuth } from "../store/auth";

/** True while the sign-in screen stands in for an editor kept underneath it (AuthProvider, after an early start). */
export function useSignInCovers(): boolean {
  return useAuth((s) => s.early && isSignedOutGate(s));
}

/** The editor. In a process that opened it before its sign-in was confirmed (src/api/earlyStart.ts), it is kept mounted
 *  and only hidden while the sign-in screen stands in for it (AuthProvider), so whatever was open comes back as it was.
 *  App.tsx puts it around the editor alone: the questions about a close and an export stay outside, where they can be
 *  answered. Anywhere else it is the editor as it always was. */
export default function KeptUnderSignIn({ children }: { children: ReactNode }) {
  const early = useAuth((s) => s.early);
  const covered = useSignInCovers();
  const kept = useRef<HTMLDivElement>(null);
  // Nothing goes on being heard under the sign-in screen: a source or a render that was playing stops where it was.
  // The live preview's own clock stops in StagePanel.
  useEffect(() => {
    if (!covered) return;
    kept.current?.querySelectorAll<HTMLMediaElement>("video, audio").forEach((media) => {
      media.pause();
    });
  }, [covered]);
  if (!early) return <>{children}</>;
  return (
    <div ref={kept} className="h-full" hidden={covered} aria-hidden={covered}>
      {children}
    </div>
  );
}
