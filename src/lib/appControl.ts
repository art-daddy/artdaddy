// How a start that Windows' app control refused is told from any other failure to start a program: Smart App Control, or a work or
// school PC's own policy, will not let one of ArtDaddy's helpers run. One rule, for the speech engine (tools/speechEngineStart.ts),
// for every other helper (tools/helperBlocked.ts) and for the reason an export failed (api/exportReason.ts).
//
// No imports: the reason an export failed is read where the report is replaced wholesale (api/exportReason.ts).

/** The system's error number in a failure's words ("... (os error 4551)"): read by number, because the words are in the PC's own
 *  language. */
export const OS_ERROR = /\(os error (\d+)\)/;

/** The same refusals in English, for a start whose words carry no number. */
const POLICY_WORDS =
  /application control|smart app control|integrity policy|blocked by group policy/i;

/** Windows' system integrity statuses, 0xC0E90000 to 0xC0E9FFFF (0xC0E90002 is STATUS_SYSTEM_INTEGRITY_POLICY_VIOLATION), as the
 *  signed number a process reports: its code integrity would not load the program or a file it loads. */
const SYSTEM_INTEGRITY_FIRST = 0xc0e90000 - 2 ** 32;
const SYSTEM_INTEGRITY_LAST = 0xc0e9ffff - 2 ** 32;

/** The words of a refused start name an app control policy. By its Win32 error: 4550 to 4599 are the system integrity errors (4551 is
 *  "An Application Control policy has blocked this file"), 1260 is a program blocked by group policy. */
export function refusedByPolicy(reason: string): boolean {
  const os = Number(OS_ERROR.exec(reason)?.[1]);
  return (os >= 4550 && os <= 4599) || os === 1260 || POLICY_WORDS.test(reason);
}

/** A process that Windows' code integrity ended, by the status it ended with. */
export function endedByCodeIntegrity(code: number | null): boolean {
  return code !== null && code >= SYSTEM_INTEGRITY_FIRST && code <= SYSTEM_INTEGRITY_LAST;
}

/** How the app's own account of a blocked helper opens (tools/helperBlocked.ts `blockedReply`), which stands in the place of
 *  Windows' words wherever the page started the helper. */
export const BLOCKED_OPENING = "Windows blocked ArtDaddy's own ";
