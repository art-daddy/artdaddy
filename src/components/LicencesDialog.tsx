import { useEffect, useState } from "react";

import { BRAND } from "../brand";
import { licenceList, licenceText, type LicenceEntry } from "../lib/licences";
import { Button, Overlay } from "./ui";

export function LicencesDialog({ onClose }: { onClose: () => void }) {
  const [entries, setEntries] = useState<LicenceEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<{ entry: LicenceEntry; text: string } | null>(null);

  useEffect(() => {
    licenceList().then(setEntries, () => setFailed(true));
  }, []);

  const show = (entry: LicenceEntry) =>
    licenceText(entry).then(
      (text) => setOpen({ entry, text }),
      () => setFailed(true),
    );

  return (
    <Overlay title="Open-source licenses" onClose={onClose} wide>
      {failed ? (
        <p className="text-sm text-ink">
          The license list could not be read. You can find the licenses at
          github.com/art-daddy/artdaddy.
        </p>
      ) : (
        <>
          {open && (
            <>
              <p className="text-sm text-ink">
                {open.entry.name} {open.entry.version} · {open.entry.licence}
              </p>
              {open.entry.note && <p className="mt-1 text-sm text-ink">{open.entry.note}</p>}
              {open.entry.source && (
                <p className="mt-1 select-text whitespace-pre-line break-all text-sm text-ink">
                  Source code: {open.entry.source}
                </p>
              )}
              <textarea
                readOnly
                value={open.text}
                aria-label={`License of ${open.entry.name}`}
                className="mt-3 h-[50vh] w-full resize-none rounded-md border border-edge bg-neutral-950 p-2 font-mono text-xs text-ink outline-none"
              />
            </>
          )}
          {/* Hidden rather than unmounted while an entry shows, so Back returns to the same place in the list. */}
          <div hidden={!!open}>
            <p className="text-sm text-ink">
              {BRAND.displayName} is free software under the GNU General Public License, version 3
              or later. It comes with the programs, fonts and libraries below, each under its own
              license.
            </p>
            <p className="mt-2 select-text text-sm text-ink">
              Each program's entry says where to get its source code. If you cannot get the source
              of a GPL or LGPL program there, ask us at github.com/art-daddy/artdaddy/issues and we
              will give it to you.
            </p>
            {entries ? (
              <ul className="mt-3 max-h-[50vh] overflow-y-auto">
                {entries.map((entry) => (
                  <li key={`${entry.name}@${entry.version}`}>
                    <button
                      type="button"
                      onClick={() => void show(entry)}
                      className="flex w-full items-baseline justify-between gap-3 rounded px-2 py-1 text-left text-sm text-ink hover:bg-neutral-800"
                    >
                      <span className="truncate">
                        {entry.name} {entry.version}
                      </span>
                      <span className="shrink-0 text-xs text-neutral-400">{entry.licence}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-sm text-ink">Loading…</p>
            )}
          </div>
        </>
      )}
      <div className="mt-4 flex justify-end gap-2">
        {open && !failed && <Button onClick={() => setOpen(null)}>Back</Button>}
        <Button variant="primary" onClick={onClose}>
          Close
        </Button>
      </div>
    </Overlay>
  );
}
