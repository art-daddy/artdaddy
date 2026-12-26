import { useEffect, useRef, useState } from "react";

import { identityEpoch } from "../api/identity";
import type { ProjectListEntry } from "../api/types";
import { BRAND } from "../brand";
import { onOsDragOver, onOsDrop, webOwnsFileDrops } from "../lib/osDrop";
import { acceptDroppedFiles, acceptDroppedPaths, MEDIA_EXTS, pickMediaPaths } from "../lib/upload";
import { ASPECT_CHOICES, AUTO_ASPECT } from "../store/aspect";
import { useProjectSwitch } from "../store/closeCoordinator";
import { keepHomeDraft, keptHomeDraft } from "../store/composer";
import { discardFirstPrompt, setFirstPrompt, type Footage } from "../store/firstPrompt";
import { useMcpPanel } from "../store/mcpPanel";
import { useProjects } from "../store/projects";
import { NewProjectDialog, ProjectThumb } from "./ProjectDialogs";
import { Button } from "./ui";

/** Recent projects shown before the list is expanded — Premiere's recent-files behaviour. */
const RECENT = 5;

/** "3 days ago" — enough to sort the pile by hand without a date-formatting dependency. */
function when(iso: string | undefined): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(then).toLocaleDateString();
}

/** A project name from the first sentence — renameable, and better than "Untitled". */
function nameFrom(prompt: string): string {
  const first = prompt
    .trim()
    .split(/[.!?\n]/)[0]
    .trim();
  return (first.length > 48 ? `${first.slice(0, 45)}…` : first) || "Untitled";
}

/** The same file chosen twice is one file. */
const sameFootage = (a: Footage, b: Footage): boolean =>
  "path" in a && "path" in b
    ? a.path === b.path
    : "file" in a &&
      "file" in b &&
      a.file.name === b.file.name &&
      a.file.size === b.file.size &&
      a.file.lastModified === b.file.lastModified;

const baseNameOf = (p: string): string => p.replace(/\\/g, "/").split("/").pop() || p;

/** What the window shows with no project open.
 *
 *  It used to be the full editor with every pane empty — a LIBRARY with nothing to list, a
 *  SOURCE monitor with nothing to play, a FILES tree of no project. Panes that can only say
 *  "there is nothing here" are not a workspace, so nothing routed to `/` mounts them: this
 *  replaces them entirely and offers the only two things that are actually possible here,
 *  opening one of your projects or starting a new one. */
export default function ProjectPicker() {
  const projects = useProjects((s) => s.projects);
  const refresh = useProjects((s) => s.refresh);
  const create = useProjects((s) => s.create);
  const switchTo = useProjectSwitch();
  const openMcp = useMcpPanel((s) => s.openPanel);
  const [dialog, setDialog] = useState(false);
  const [showAll, setShowAll] = useState(false);
  // What the prompt held when Home was last on screen (store/composer.ts): Home made again (the profile, the Credits
  // screen, a project, and Back) starts there.
  const [kept] = useState(keptHomeDraft);
  const [text, setText] = useState(kept?.text ?? "");
  const [aspect, setAspect] = useState(kept?.aspect ?? AUTO_ASPECT);
  const [footage, setFootage] = useState<Footage[]>(kept?.footage ?? []);
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // A prompt being started stays a draft until its project has it (`start`): Home can be made again before that.
  useEffect(() => {
    keepHomeDraft({ text, footage, aspect });
  }, [text, footage, aspect]);

  useEffect(() => {
    void refresh();
    return () => {
      requestSeq.current += 1;
    };
  }, [refresh]);

  const addFootage = (more: Footage[]) =>
    setFootage((have) => [
      ...have,
      ...more.filter((m, i) => ![...have, ...more.slice(0, i)].some((h) => sameFootage(h, m))),
    ]);

  // Footage dropped on the prompt box. On desktop the drop arrives from Tauri as PATHS, which are linked in
  // place exactly like File > Import; the files themselves are only seen on the web build.
  useEffect(() => {
    const off = onOsDrop("picker", (d) => {
      setDragOver(false);
      addFootage(acceptDroppedPaths(d.paths, "").map((path) => ({ name: baseNameOf(path), path })));
    });
    const offOver = onOsDragOver((d) => setDragOver(d?.target === "picker"));
    return () => {
      off();
      offOver();
    };
  }, []);

  /** Desktop opens the OS dialog; the hidden input is the WEB fallback only (a file input never opens on
   *  macOS while the window keeps native drag-drop). */
  const onAddFootage = async () => {
    try {
      const picked = await pickMediaPaths("Add footage");
      if (picked === null) fileInputRef.current?.click();
      else addFootage(picked.map((path) => ({ name: baseNameOf(path), path })));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not open the file picker.");
    }
  };

  const start = async () => {
    const prompt = text.trim();
    if (!prompt || busy) return;
    const request = ++requestSeq.current;
    const identity = identityEpoch();
    setBusy(true);
    setError(null);
    let createdId: string | null = null;
    try {
      const p = await create(nameFrom(prompt), aspect);
      if (request !== requestSeq.current) return;
      createdId = p.id;
      // The footage comes in once the project is open, and the prompt goes out after it (ChatView).
      setFirstPrompt(p.id, prompt, footage, identity);
      await switchTo(p.id);
      keepHomeDraft({ text: "", footage: [], aspect });
    } catch (e) {
      if (createdId) discardFirstPrompt(createdId);
      if (request !== requestSeq.current) return;
      setError(e instanceof Error ? e.message : "Could not create the project.");
      setBusy(false);
    }
  };

  const sorted: ProjectListEntry[] = [...projects].sort(
    (a, b) => Date.parse(b.lastOpenedAt ?? "") - Date.parse(a.lastOpenedAt ?? "") || 0,
  );
  const shown = showAll ? sorted : sorted.slice(0, RECENT);
  const hidden = sorted.length - shown.length;

  return (
    // The PAGE never scrolls: the prompt box and the MCP line must stay on screen however many
    // projects exist. Only the list below scrolls.
    <div className="flex h-full flex-col overflow-hidden bg-bg">
      <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-6 px-8 py-10">
        <header className="flex items-center gap-3">
          <img src="/icon.png" alt="" width={52} height={52} className="shrink-0 rounded-[13px]" />
          <div>
            <h1 className="text-2xl font-semibold text-ink">{BRAND.displayName}</h1>
            <p className="mt-0.5 text-sm text-ink-dim">{BRAND.tagline}</p>
          </div>
        </header>

        <section
          // The prompt box takes dropped footage: on desktop the router finds this by the attribute below.
          data-artdaddy-drop="picker"
          onDragOver={(e) => {
            if (webOwnsFileDrops()) e.preventDefault();
          }}
          onDrop={(e) => {
            if (!webOwnsFileDrops()) return;
            e.preventDefault();
            addFootage(
              acceptDroppedFiles(Array.from(e.dataTransfer.files), "").map((file) => ({
                name: file.name,
                file,
              })),
            );
          }}
          className={`rounded-lg border bg-surface p-4 ${dragOver ? "border-accent" : "border-edge"}`}
        >
          <label htmlFor="picker-prompt" className="text-xs font-medium text-ink-dim">
            Describe what you want to make
          </label>
          <textarea
            id="picker-prompt"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void start();
              }
            }}
            rows={3}
            disabled={busy}
            placeholder="A 30-second vertical cut of my podcast with captions…"
            className="mt-2 w-full resize-none rounded-md border border-edge bg-neutral-900 px-3 py-2 text-sm outline-none focus:border-accent disabled:opacity-60"
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button disabled={busy} onClick={() => void onAddFootage()}>
              Add footage…
            </Button>
            <span className="text-xs text-neutral-500">
              {footage.length ? "" : "Optional. Or drop files here."}
            </span>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              accept={MEDIA_EXTS.map((x) => `.${x}`).join(",")}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = ""; // allow re-picking the same file
                addFootage(files.map((file) => ({ name: file.name, file })));
              }}
            />
          </div>
          {footage.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Footage">
              {footage.map((f, i) => (
                <li
                  key={`${f.name}-${i}`}
                  className="flex items-center gap-1 rounded bg-neutral-800 px-2 py-0.5 text-[11px] text-neutral-300"
                >
                  <span className="max-w-[16rem] truncate">{f.name}</span>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Remove ${f.name}`}
                    onClick={() => setFootage((have) => have.filter((_, at) => at !== i))}
                    className="text-neutral-500 hover:text-neutral-200 disabled:opacity-40"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-2 flex items-center gap-2">
            <label htmlFor="picker-aspect" className="text-xs text-ink-dim">
              Aspect
            </label>
            <select
              id="picker-aspect"
              value={aspect}
              onChange={(e) => setAspect(e.target.value)}
              disabled={busy}
              className="rounded-md border border-edge bg-neutral-900 px-2 py-1.5 text-sm"
            >
              {ASPECT_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
            <div className="ml-auto flex gap-2">
              <Button onClick={() => setDialog(true)}>New project…</Button>
              <Button
                variant="primary"
                disabled={busy || !text.trim()}
                onClick={() => void start()}
              >
                {busy ? "Creating…" : "Start"}
              </Button>
            </div>
          </div>
          {error && <p className="mt-2 text-xs text-red-400">{error}</p>}
        </section>

        <section className="flex min-h-0 flex-1 flex-col">
          <h2 className="mb-2 shrink-0 text-[11px] font-semibold uppercase tracking-wider text-ink-dim">
            Your projects
          </h2>
          {sorted.length === 0 ? (
            <p className="rounded-lg border border-dashed border-edge px-4 py-8 text-center text-xs text-neutral-500">
              No projects yet.
            </p>
          ) : (
            <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-edge bg-surface">
              <ul className="min-h-0 flex-1 divide-y divide-edge overflow-y-auto">
                {shown.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => void switchTo(p.id)}
                      className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-raised"
                    >
                      <ProjectThumb path={p.path} className="ml-0 h-10 w-10" />
                      <span className="min-w-0 flex-1 truncate text-sm text-ink">{p.name}</span>
                      <span className="shrink-0 text-xs text-neutral-500">
                        {when(p.lastOpenedAt)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {hidden > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAll(true)}
                  className="shrink-0 border-t border-edge px-3 py-2 text-xs text-ink-dim hover:bg-raised hover:text-ink"
                >
                  Show all {sorted.length} projects
                </button>
              )}
            </div>
          )}
        </section>

        {/* The one screen every new user reads, so it is where "can I use my own agent?"
            gets answered instead of being left in the Help menu. Outside the scroll area, so a
            long project list cannot bury it. */}
        <p className="shrink-0 border-t border-edge pt-4 text-xs text-neutral-500">
          Prefer your own agent?{" "}
          <button onClick={openMcp} className="text-brand underline-offset-2 hover:underline">
            Connect Claude, Cursor or Codex over MCP
          </button>
          .
        </p>
      </div>

      {dialog && (
        <NewProjectDialog onClose={() => setDialog(false)} onDone={(id) => void switchTo(id)} />
      )}
    </div>
  );
}
