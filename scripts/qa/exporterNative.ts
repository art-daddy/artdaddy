import { getIdentifier } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { mkdir, exists, readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { dataRoot } from "../../src/tools/dataRoot";
import { EXPORT_PROTOCOL_VERSION, jobSupervisor, whenJobEnds } from "../../src/tools/jobSupervisor";
import { joinPath } from "../../src/tools/store";
import { ProjectStoreAccess } from "../../src/tools/store";
import { TauriCommandRunner, TauriFs } from "../../src/tools/tauri";
import { emptyTimeline } from "../../src/timeline/model";
import { buildLeanRenderCommand, buildRenderCommand, queueRenderJob } from "../../src/timeline/render";
import { listExportRecords, whenExportEnds, whenExportsSettle, whenExportTelemetrySettles } from "../../src/timeline/exportQueue";
import { ensureTimeline } from "../../src/timeline/engine";
import { resolveExportResources } from "../../src/platform/host";
import { type ExportCalibration } from "../../src/timeline/exportOptions";
import { __setExportConfirmationForTests } from "../../src/lib/confirm";
import { useExportJob } from "../../src/store/exportJob";
import { coldStartFailure } from "./exporterColdStart.mjs";
import { CONFORMANCE_ENGINES, conformanceEncoderThreads, conformancePlan, conformanceTimeline } from "./exporterConformance";
import { admittedRun, comparableUnder, finalEncode, historyUnder, startsUnderEveryIdentity, type HandedJob } from "./exporterHistory";

const params = new URLSearchParams(location.search);
const root = params.get("root") ?? "";
const identifier = params.get("identifier") ?? "";
const reportPath = joinPath(root, "native-report.json");
const armedPath = joinPath(root, "native-armed.json");
const status = document.getElementById("status")!;

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

// What the product's history holds, in the terms its estimator matches on: enough to see where a sample came from.
const describeSample = (sample: ExportCalibration) => ({
  width: sample.workload.width, height: sample.workload.height, fps: sample.workload.fps, durationSeconds: sample.workload.durationSeconds,
  mediaLayers: sample.workload.peakMediaLayers, visualLayers: sample.workload.peakVisualLayers, engine: sample.engine,
  encoder: sample.encoder ?? null, quality: sample.quality, elapsedSeconds: sample.elapsedSeconds, memoryBytes: sample.memoryBytes,
});

// The native payload allowance returns as the last owner of an export's files lets go, which can trail the terminal
// state. Sample it inside a bounded window and keep every sample: the last one is what the verdict is derived from.
async function allowanceAfterSettlement(destination: string, floor: number | null): Promise<{ samples: Array<{ atMs: number; temporaryBytes: number | null }> }> {
  const began = performance.now();
  const samples: Array<{ atMs: number; temporaryBytes: number | null }> = [];
  for (;;) {
    const temporaryBytes = (await resolveExportResources(destination)).budgets.temporaryBytes;
    samples.push({ atMs: Math.round(performance.now() - began), temporaryBytes });
    if (floor === null || (temporaryBytes !== null && temporaryBytes >= floor) || performance.now() - began > 30_000) return { samples };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function exercise(): Promise<void> {
  // A reload would restart this script while the app keeps working, and the second pass would judge the first one's leftovers.
  // The dev server's hot-reload socket is off (exporterVite.mjs); this names any other cause instead of letting a later check fail oddly.
  check(sessionStorage.getItem("exporter-qa-page-started") === null, "The QA page reloaded while a run was in progress; its script state is gone, so this run is void");
  sessionStorage.setItem("exporter-qa-page-started", new Date().toISOString());
  check(root.includes("artdaddy-export-native-"), "Not an isolated exporter directory");
  check(await getIdentifier() === identifier && identifier.startsWith("com.artdaddy.qa.exporter-"), "Wrong native app identity");
  check((await dataRoot()).replace(/\\/g, "/") === root.replace(/\\/g, "/"), "Native project root is not isolated");
  const preflightRequests: Array<{ message: string; warning: boolean }> = [];
  __setExportConfirmationForTests(async (message, warning) => {
    preflightRequests.push({ message, warning });
    return "continue";
  });
  const supervisor = await jobSupervisor();
  check(supervisor?.delivery, "Missing required native delivery owner");
  check(await supervisor.delivery.protocol() === EXPORT_PROTOCOL_VERSION, "Native protocol mismatch");
  if (!(await exists(armedPath))) {
    const id = "native_capture_recovery";
    const stage = joinPath(root, ".delivered.nut.partial");
    const destination = joinPath(root, "delivered.nut");
    const source = joinPath(root, "source.nut");
    const queuedCopy = { id: "native_queued_copy", destination: joinPath(root, "queued-copy.nut") };
    await supervisor.delivery.prepare(queuedCopy.id, joinPath(root, "project"), joinPath(root, ".queued-copy.nut.partial"), queuedCopy.destination,
      { kind: "copy", path: source, media_ref: "media_native_qa_source" });
    check((await supervisor.list()).find((job) => job.id === queuedCopy.id)?.state === "queued", "Native admission lost queued copy");
    const unbound = { id: "native_unbound_failure", destination: joinPath(root, "unbound.nut") };
    await writeTextFile(unbound.destination, "previous complete output");
    await supervisor.delivery.prepare(unbound.id, joinPath(root, "project"), joinPath(root, ".unbound.nut.partial"), unbound.destination,
      { kind: "render", paths: [source] });
    await supervisor.delivery.prepare(id, joinPath(root, "project"), stage, destination, { kind: "render", paths: [source] });
    const cwd = await supervisor.delivery.stageScratch(id, [], []);
    // Slow on purpose: the harness looks for this encoder, by these arguments, and then crashes the app under it. ffmpeg
    // reads the first 0.5 s at once and slows only gradually after it, so at any low rate it ended within about 7 s; with
    // almost no burst it runs about 20 s.
    const command = ["-y", "-nostdin", "-hide_banner", "-loglevel", "error", "-readrate", "0.025", "-readrate_initial_burst", "0.01", "-i", source,
      "-map", "0:v:0", "-map", "0:a:0", "-c:v", "ffv1", "-pix_fmt", "yuv420p", "-c:a", "pcm_f64le",
      "-progress", "pipe:1", "-f", "nut", "captured.nut"];
    await supervisor.submit({ id, lane: "export", program: "ffmpeg", cwd, args: command,
      steps: [["-y", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", "captured.nut",
        "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-progress", "pipe:1", "-f", "nut", stage]],
      meta: { kind: "export", qa: "native_capture_recovery", projectDir: joinPath(root, "project"), stagePath: stage, destPath: destination },
    });
    const progress = await new Promise<string>((resolve, reject) => {
      let unsubscribe = () => {};
      const timeout = setTimeout(() => { unsubscribe(); reject(new Error("No native render progress before crash")); }, 60_000);
      const accept = (text: string) => {
        if (/(?:^|\n)frame=\s*[1-9]\d*/.test(text)) { clearTimeout(timeout); unsubscribe(); resolve(text); }
      };
      unsubscribe = supervisor.subscribe(() => {}, (jobId, chunk) => { if (jobId === id) accept(chunk); });
      void supervisor.list().then((jobs) => accept(jobs.find((entry) => entry.id === id)?.stdout_tail ?? ""), reject);
    });
    const job = (await supervisor.list()).find((entry) => entry.id === id);
    check(job?.state === "running", `Crash target is not running: ${JSON.stringify(job)}`);
    await writeTextFile(armedPath, JSON.stringify({ id, cwd, source, stage, destination, queuedCopy, unbound, identifier, progress,
      launch: await supervisor.launchId(), command, resources: await resolveExportResources(destination), protocol: EXPORT_PROTOCOL_VERSION }));
    status.textContent = "Native job armed";
    return;
  }
  const armed = JSON.parse(await readTextFile(armedPath)) as { id: string; cwd: string; destination: string; source: string;
    queuedCopy: { id: string; destination: string }; unbound: { id: string; destination: string } };
  const ended = await whenJobEnds(supervisor, armed.id);
  check(ended?.state === "exited" && ended.code === 0 && !ended.killed, `Recovered worker failed: ${JSON.stringify(ended)}`);
  const verified = await supervisor.delivery.verify(armed.id);
  const published = await supervisor.delivery.publish(armed.id);
  check(verified.identity?.sha256 === published.identity?.sha256 && published.state === "published", "Publication identity mismatch");
  const receipt = (await invoke<Array<{ id: string; producer_complete: boolean; recovery_attempts: number;
    worker_identity: { sha256: string; size: number }; command_sha256: string }>>("jobs_export_intents")).find((entry) => entry.id === armed.id);
  check(receipt?.producer_complete && receipt.recovery_attempts === 1, "Missing native recovery/producer receipt");
  const queuedCopy = (await supervisor.list()).find((job) => job.id === armed.queuedCopy.id);
  check(queuedCopy?.state === "exited" && queuedCopy.code === 0 && queuedCopy.meta.copyOf === "media_native_qa_source", "Queued native copy did not recover");
  const recoveredCopy = await supervisor.delivery.publish(armed.queuedCopy.id);
  const liveCopy = { id: "native_live_joined_copy", destination: joinPath(root, "joined-copy.nut") };
  await supervisor.delivery.prepare(liveCopy.id, joinPath(root, "project"), joinPath(root, ".joined-copy.nut.partial"), liveCopy.destination,
    { kind: "copy", path: armed.source, media_ref: "media_native_qa_source" });
  await Promise.all([supervisor.delivery.copy(liveCopy.id), supervisor.delivery.copy(liveCopy.id)]);
  check((await supervisor.list()).find((job) => job.id === liveCopy.id)?.code === 0, "Joined native copy did not settle");
  await supervisor.delivery.verify(liveCopy.id);
  const joinedCopy = await supervisor.delivery.publish(liveCopy.id);
  const unbound = (await supervisor.list()).find((job) => job.id === armed.unbound.id);
  check(unbound?.state === "exited" && unbound.code !== 0 && unbound.meta.projectDir === joinPath(root, "project") &&
    !unbound.meta.plan && unbound.stderr_head.includes("before its render plan was retained"), "Native pre-binding failure was hidden or guessed");
  check(await readTextFile(armed.unbound.destination) === "previous complete output", "Unbound failure replaced prior output");
  await supervisor.delivery.fail(armed.unbound.id);
  for (const id of [armed.queuedCopy.id, liveCopy.id, armed.unbound.id]) {
    check(await supervisor.commit(id), "Native terminal outcome could not commit");
    check(await supervisor.delivery.complete(id), "Native follow-up acknowledgement missing");
    check(await supervisor.forget(id), "Acknowledged native job could not retire");
  }
  const projectDir = joinPath(root, "compiled-project");
  await mkdir(joinPath(projectDir, "internals"), { recursive: true });
  const store = new ProjectStoreAccess(projectDir, new TauriFs());
  const context = { store, runner: new TauriCommandRunner() };
  const timeline = conformanceTimeline(armed.source);
  await ensureTimeline(store);
  const snapshot = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(timeline))));
  const admission = { version: 1 as const, projectDir, projectId: "isolated-compiled-project", documentSessionId: null,
    projectRevision: null, snapshotSha256: Array.from(snapshot, (byte) => byte.toString(16).padStart(2, "0")).join("") };
  const encoderThreads = conformanceEncoderThreads(timeline, joinPath(root, ".encoder-control.partial"));
  check(/^\d+$/.test(encoderThreads), "Experimental fixture has no explicit encoder-thread policy");
  const compiled: Array<{ engine: string; delivered: string; jobId: string; partitions: number; selection: unknown; continuousAudio: boolean; encoderThreads: string }> = [];
  for (const engine of CONFORMANCE_ENGINES) {
    const delivered = joinPath(root, `compiled-${engine}.mp4`);
    const stage = joinPath(root, `.compiled-${engine}.partial`);
    // The product's plan, cloned, with the one thread count for its final encode: the queue runs exactly this (exporterConformance.ts).
    const plan = conformancePlan(timeline, stage, engine, encoderThreads);
    if (engine !== "file-sequence-v1") {
      check((plan.steps?.length ?? 0) >= 2 && !!plan.audio, "Compiled fixture did not use partitions and a continuous audio producer");
      check(plan.selection?.backend === "partition-pipes-v1", "Planner chose the wrong backend for the high-input fixture");
    }
    const job = await queueRenderJob(context, { plan, admission, destPath: delivered, stagePath: stage,
      filename: `compiled-${engine}.mp4`, quality: "medium" });
    const outcome = await whenExportEnds(job.job_id);
    check(outcome?.state === "done", `Compiled ${engine} failed: ${JSON.stringify(outcome)}`);
    await whenExportsSettle();
    const probe = await store.probeMedia(delivered, 0);
    const asset = (await store.listClips()).find((row) => row.id === `media_${probe?.id12}`);
    const linkedPath = asset ? await store.resolveMediaRef(asset.id) : null;
    const linked = linkedPath ? await store.probeMedia(linkedPath, 0) : null;
    const ledger = await store.readJson<{ jobs: Array<{ id: string; status: string }> }>(
      joinPath(projectDir, "internals", "jobs.json"), { jobs: [] });
    const recorded = ledger.jobs.find((entry) => entry.id === job.job_id);
    const completed = listExportRecords().find((entry) => entry.job_id === job.job_id);
    const delivery = (await supervisor.delivery.list()).find((entry) => entry.id === job.job_id);
    check(asset?.external && linked?.sha256 === probe?.sha256 && linked?.size === probe?.size &&
      (asset.source as { kind?: string } | undefined)?.kind === "export" &&
      recorded?.status === "done" && completed?.mediaRef === asset.id && delivery?.state === "published" && delivery.followups_done &&
      delivery.identity?.sha256 === probe?.sha256 && delivery.identity?.size === probe?.size,
      `Compiled output was not registered through its published identity: ${JSON.stringify({ asset, linkedPath, recorded, completed, delivery, outcome })}`);
    compiled.push({ engine, delivered, jobId: job.job_id, partitions: plan.steps?.length ?? 0,
      selection: plan.selection, continuousAudio: !!plan.audio, encoderThreads });
  }
  let denseProfile: Record<string, unknown> | undefined;
  let promiseResult: Record<string, unknown> | undefined;
  if (params.get("promiseId")) {
    const input = JSON.parse(await readTextFile(joinPath(root, "promise-input.json"))) as {
      case: { id: string; kind: string; width: number; height: number; fps: number; durationSeconds: number;
        visualClips: number; videoLayers: number; captions: boolean; audio: boolean; sourceAudio?: boolean; speedFactor16gb: number | null;
        photos?: { count: number; leadSeconds: number; zoom: [number, number]; turnDegrees: [number, number]; plan: "export-dialog-lean" } };
      profile: string; fixture: { paths: string[] };
    };
    const definition = input.case;
    check(definition.id === params.get("promiseId"), "Promise fixture identity mismatch");
    const timeline = emptyTimeline(definition.width, definition.height, definition.fps);
    const frames = Math.round(definition.durationSeconds * definition.fps);
    const columns = Math.ceil(Math.sqrt(definition.videoLayers));
    const rows = Math.ceil(definition.videoLayers / columns);
    const imageHeight = definition.captions ? 0.8 : 1;
    const photos = definition.photos;
    if (photos) {
      // A lead video, then photos that turn while they zoom, one after another on one track (art-daddy/backlog#276, #315).
      const leadFrames = Math.round(photos.leadSeconds * definition.fps);
      const each = Math.floor((frames - leadFrames) / photos.count);
      check(each > 1 && leadFrames + each * photos.count === frames && input.fixture.paths.length === photos.count + 1,
        "The photo fixture does not tile the timeline");
      timeline.tracks.push({ id: "promise-video-0", kind: "video", z: 0, clips: [
        { id: "promise-lead", kind: "video", media_ref: input.fixture.paths[0], source_in: 0, source_out: leadFrames,
          timeline_in: 0, timeline_out: leadFrames, fit: "cover" },
        ...Array.from({ length: photos.count }, (_, index) => ({ id: `promise-photo-${index}`, kind: "image" as const,
          media_ref: input.fixture.paths[index + 1], timeline_in: leadFrames + index * each, timeline_out: leadFrames + (index + 1) * each,
          fit: "cover" as const, transform: { scale: [{ t: 0, v: photos.zoom[0] }, { t: each - 1, v: photos.zoom[1] }] },
          rotate: [{ t: 0, v: photos.turnDegrees[0] }, { t: each - 1, v: photos.turnDegrees[1] }] }))] });
    } else
    for (let layer = 0; layer < definition.videoLayers; layer++) {
      const count = Math.floor(definition.visualClips / definition.videoLayers) +
        Number(layer < definition.visualClips % definition.videoLayers);
      timeline.tracks.push({ id: `promise-video-${layer}`, kind: "video", z: layer,
        clips: Array.from({ length: count }, (_, index) => {
          const from = Math.floor(index * frames / count);
          const to = Math.floor((index + 1) * frames / count);
          return { id: `promise-${layer}-${index}`, kind: "video", media_ref: input.fixture.paths[layer], source_in: 0,
            source_out: to - from, timeline_in: from, timeline_out: to, fit: "stretch",
            transform: { position: { x: ((layer % columns) + 0.5) / columns, y: (Math.floor(layer / columns) + 0.5) * imageHeight / rows },
              scale_x: 1 / columns, scale_y: imageHeight / rows } };
        }) });
    }
    if (definition.audio) timeline.tracks.push({ id: "promise-audio", kind: "audio", z: 0, clips: [{ id: "promise-score", kind: "audio",
      media_ref: definition.sourceAudio ? input.fixture.paths[0] : armed.source,
      source_in: 0, source_out: definition.sourceAudio ? frames : definition.fps, timeline_in: 0, timeline_out: frames, loop: !definition.sourceAudio }] });
    if (definition.captions) timeline.tracks.push({ id: "promise-caption", kind: "text", z: definition.videoLayers + 1,
      clips: Array.from({ length: Math.ceil(definition.durationSeconds / 5) }, (_, index) => ({ id: `promise-caption-${index}`, kind: "text",
        text: `EXPORT ${index + 1}`, timeline_in: index * 5 * definition.fps, timeline_out: Math.min(frames, (index * 5 + 4) * definition.fps),
        transform: { position: { x: 0.5, y: 0.9 } }, animation: { entrance: "fade", entrance_ms: 500 },
        style: { font: "Poppins", fontsize: Math.round(definition.height / 22), color: "white" } })) });
    const snapshot = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(timeline))));
    const captured = { ...admission, snapshotSha256: Array.from(snapshot, (byte) => byte.toString(16).padStart(2, "0")).join("") };
    const fastEncoderProbe = params.get("fastEncoderProbe") ?? "";
    if (fastEncoderProbe) check(fastEncoderProbe === "amf-cqp18" && definition.kind === "pilot", "Unsupported local Fast pilot");
    // A promise line is exported twice in one profile: cold, then again with the comparable measurement the first one left behind.
    const labels: Array<"cold" | "estimate"> = definition.kind === "promise" ? ["cold", "estimate"] : ["cold"];
    const runPromiseExport = async (label: "cold" | "estimate", coldPass?: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const name = labels.length === 1 || label === "estimate" ? `promise-${definition.id}` : `promise-${definition.id}-cold`;
    const destination = joinPath(root, `${name}.mp4`);
    const stage = joinPath(root, `.${name}.partial`);
    const started = performance.now();
    // Cumulative marks (ms since this pass began) that say where a pass spends its wall time outside the encoder.
    const phaseMs: Record<string, number> = {};
    const mark = (name: string) => { phaseMs[name] ??= performance.now() - started; };
    const options = { engine: "auto", quality: "medium", mode: fastEncoderProbe ? "fast" : "quality" } as const;
    // A photo line takes the lean render paths of a whole-timeline export from the Export dialog (buildLeanRenderCommand, as prepareRender
    // calls it: the current lean switches and their probe round), with this harness's own encoder settings and no branding; every other
    // line keeps the plan this harness has always measured (0.27.0's recipe: no `lean`).
    const plan = photos?.plan === "export-dialog-lean" ? await buildLeanRenderCommand(context, timeline, stage, options)
      : buildRenderCommand(timeline, stage, options);
    mark("compiled");
    // The history identity the product compiled into this plan. The harness never carries its own copy of the encoder policy. It is not the
    // identity the run is filed under wherever the queue's door builds the export again before it runs it (render.ts `planned`: the threads before
    // art-daddy/backlog#596 where the old count's peak says four do not fit, the frugal build, a gentler rung), so what ran, and the history this
    // pass is read against, come from the job the app process was handed (exporterHistory.ts; review of art-daddy/artdaddy#190, round 6).
    check(plan.encoder !== undefined, "The compiled plan carries no encoder history identity");
    const line = { width: definition.width, height: definition.height, durationSeconds: definition.durationSeconds, videoLayers: definition.videoLayers };
    // What the product had before this pass, read after the run under the identity the door admitted, as the export request asked its estimator.
    const historyBefore = [...useExportJob.getState().calibrations];
    // A cold export is one the product has nothing to measure from. It does not ask for that (it guesses from the size and asks only when the
    // guess is long), but it must really be cold: that only holds if no earlier run's history reached this page (a web view whose storage
    // outlives the app can carry it over). Say so now, before minutes of encoding, instead of letting a later check fail with a misleading message.
    // Which identity the door admits is known only once the run is handed over, so a cold pass must be cold under every one it could admit.
    const historyAtStart = historyBefore.map(describeSample);
    const warm = label === "cold" ? startsUnderEveryIdentity(historyBefore, line, { workload: plan.workload, output: plan.output, quality: options.quality })
      .map((start) => ({ ...start, failure: coldStartFailure({ historySamples: start.historySamples, estimateSeconds: start.estimateSeconds }) }))
      .find((start) => start.failure !== null) : undefined;
    const notCold = warm?.failure ?? null;
    check(!notCold, `The ${definition.id} cold pass is not cold (${notCold}, filed under ${warm?.engine} ${warm?.encoder}). An earlier run's ` +
      "history reached this run, so the run is void: " +
      JSON.stringify({ origin: location.origin, estimateSeconds: warm?.estimateSeconds ?? null, historyAtStart }));
    const resources = await resolveExportResources(destination);
    mark("resourcesReady");
    const confirmationOffset = preflightRequests.length;
    let promiseId = "";
    let scratchPath: string | undefined;
    // The job the app process was handed, as it keeps it while the job runs (its delivery's `render_job`, cleared once the follow-ups are done).
    let handed: HandedJob | undefined;
    let scratchRead: Promise<void> | undefined;
    let scratchError: unknown;
    let readiness: "ready" | "not_ready" | "unknown" = "unknown";
    const detach = supervisor.subscribe((view) => {
      if (view.id === promiseId) {
        const facts = view.meta.telemetry as { readiness?: unknown } | undefined;
        if (facts?.readiness === "ready" || facts?.readiness === "not_ready") readiness = facts.readiness;
        if (view.state === "running") mark("running");
      }
      if (view.id !== promiseId || view.state !== "running" || scratchRead) return;
      scratchRead = invoke<Array<{ id: string; render_scratch?: { path: string }; render_job?: HandedJob | null }>>("jobs_export_intents")
        .then((entries) => {
          const entry = entries.find((one) => one.id === promiseId);
          scratchPath = entry?.render_scratch?.path;
          handed = entry?.render_job ?? undefined;
        })
        .catch((error: unknown) => { scratchError = error; });
    });
    // Queued as the Export dialog queues the person's export (render.ts `exportTimelineTool`: `restartable`), so the queue's door plans it as it
    // plans theirs: the streamed final keeps x264's four threads where it keeps them for them (render.ts `planned`, art-daddy/backlog#596). Queued
    // without it, the door builds the threads before #596 everywhere: the pass measured an export the dialog does not run. Where the door builds
    // the export again even so (the old count's peak on this PC says four threads do not fit), the run is filed under the identity of the build
    // that ran, which is read from the job the app process was handed, never from the plan compiled above. This page offers no retry, so a
    // memory stop fails the pass instead of being started again, as any failure of a promise pass does.
    const queued = await queueRenderJob(context, { plan, admission: captured, destPath: destination, stagePath: stage,
      filename: `${name}.mp4`, quality: "medium" }, { restartable: true });
    mark("queued");
    promiseId = queued.job_id;
    const outcome = await whenExportEnds(queued.job_id);
    mark("ended");
    await whenExportsSettle();
    const exportElapsedMs = performance.now() - started;
    mark("settled");
    detach();
    await scratchRead;
    await whenExportTelemetrySettles();
    const allowance = await allowanceAfterSettlement(destination, resources.budgets.temporaryBytes);
    const delivery = (await supervisor.delivery.list()).find((entry) => entry.id === queued.job_id);
    const records = await store.readJson<{ jobs: Array<{ id: string; status: string }> }>(joinPath(projectDir, "internals/jobs.json"), { jobs: [] });
    const saved = listExportRecords().find((entry) => entry.job_id === queued.job_id);
    const registered = (await store.listClips()).find((entry) => entry.id === saved?.mediaRef);
    const measured = await store.probeMedia(destination, 0);
    const registeredPath = registered ? await store.resolveMediaRef(registered.id) : null;
    const linked = registeredPath ? await store.probeMedia(registeredPath, 0) : null;
    const publicationVerified = delivery?.state === "published" && delivery.followups_done &&
      delivery.identity?.sha256 === measured?.sha256 && delivery.identity?.size === measured?.size &&
      linked?.sha256 === measured?.sha256 && linked?.size === measured?.size &&
      records.jobs.find((entry) => entry.id === queued.job_id)?.status === "done";
    // What ran: the job the app process was handed, its final encode and the identity its run is filed under; read as nothing where the app
    // started the export again by itself, whose job this pass did not read. The history this pass started from, and the records its run left,
    // are read under that identity: the repeat pass finds the cold pass's run where the product filed it.
    const admitted = outcome?.job_id === queued.job_id ? admittedRun(handed) : null;
    const start = admitted ? historyUnder(historyBefore, line, admitted.identity) : { historySamples: null, estimateSeconds: null };
    const filed = admitted ? comparableUnder(useExportJob.getState().calibrations, line, admitted.identity) : [];
    const compiledFinal = finalEncode(plan.args);
    const result: Record<string, unknown> = { caseId: definition.id, pass: label, profile: input.profile, kind: definition.kind, destination, jobId: queued.job_id,
      encoder: admitted?.encoder ?? null, encoderThreads: admitted?.encoderThreads ?? null, calibrationEncoder: admitted?.identity.encoder ?? null,
      compiledEncoder: plan.encoder, compiledEncoderThreads: compiledFinal.encoderThreads,
      readiness,
      state: outcome?.state ?? "missing", error: outcome?.error ?? null, elapsedMs: exportElapsedMs, phaseMs,
      projectFrames: frames, partitions: plan.steps?.length ?? 0, columns, rows, imageHeight,
      selection: plan.selection,
      fastEncoderProbe: fastEncoderProbe || null,
      localFastEnabled: !!fastEncoderProbe,
      resources, workload: plan.workload,
      allowanceSamples: allowance.samples, historySamples: start.historySamples, estimateSeconds: start.estimateSeconds,
      pageOrigin: location.origin, historyAtStart,
      publicationVerified, finalIdentity: delivery?.identity,
      stagingCleaned: !(await exists(stage)), scratchCleaned: !!scratchPath && !(await exists(scratchPath)),
      scratchEvidenceError: scratchError ? String(scratchError) : null,
      preflight: preflightRequests.slice(confirmationOffset),
      localCalibration: filed.at(-1) ?? null,
      calibrationRecords: filed.length };
    const combined = coldPass ? { ...result, coldPass } : result;
    await writeTextFile(joinPath(root, "promise-native-result.json"), JSON.stringify(combined));
    check(outcome?.state === "done", `Promise ${label} export failed: ${JSON.stringify(result)}`);
    const unread = scratchError ? String(scratchError) : outcome?.job_id !== queued.job_id ? `the app started it again as ${outcome?.job_id}` :
      !handed ? "its job was not read while it ran" : "its job carried no command or no history identity";
    check(admitted, `Promise ${label} export: what the app process ran was not read (${unread}), so its history identity is unknown: ` +
      JSON.stringify(result));
    return combined;
    };
    const coldResult = await runPromiseExport("cold");
    promiseResult = labels.length > 1 ? await runPromiseExport("estimate", coldResult) : coldResult;
  }
  const profileSeconds = Number(params.get("profileSeconds") ?? 0);
  if (profileSeconds) {
    check([6, 15, 30, 60].includes(profileSeconds), "Invalid dense profile duration");
    const fps = 60;
    const fullFrames = 2 * 60 * 60 * fps;
    const from = 60 * 60 * fps;
    const to = from + profileSeconds * fps;
    const dense = emptyTimeline(3840, 2160, fps);
    const denseSourceRoot = params.get("denseSourceRoot") ?? root;
    for (let track = 0; track < 16; track++) {
      const count = 312 + (track < 8 ? 1 : 0);
      dense.tracks.push({ id: `dense-video-${track}`, kind: "video", z: track,
        clips: Array.from({ length: count }, (_, index) => {
          const start = Math.floor(index * fullFrames / count);
          const end = Math.floor((index + 1) * fullFrames / count);
          return { id: `dense-${track}-${index}`, kind: "video", media_ref: joinPath(denseSourceRoot, `dense-source-${track}.mp4`),
            source_in: 0, source_out: end - start, timeline_in: start, timeline_out: end, fit: "stretch",
            transform: { position: { x: ((track % 4) + 0.5) / 4, y: (Math.floor(track / 4) + 0.5) * 0.2 }, scale_x: 0.25, scale_y: 0.2 } };
        }) });
    }
    dense.tracks.push({ id: "dense-score", kind: "audio", z: 0, clips: [{ id: "dense-score-clip", kind: "audio", media_ref: armed.source,
      source_in: 0, source_out: 60, timeline_in: 0, timeline_out: fullFrames, loop: true, volume: 0.25, duck: { against: "dense-voice" } }] });
    dense.tracks.push({ id: "dense-voice", kind: "audio", z: 0, clips: [{ id: "dense-voice-clip", kind: "audio", media_ref: armed.source,
      source_in: 0, source_out: 60, timeline_in: from + fps, timeline_out: from + 4 * fps, loop: true }] });
    dense.tracks.push({ id: "dense-captions", kind: "text", z: 20,
      clips: Array.from({ length: Math.ceil(profileSeconds / 6) }, (_, index) => ({
        id: `dense-caption-${index}`, kind: "text", text: `ACTIVE EXPORT ${index + 1}`, timeline_in: from + index * 6 * fps,
        timeline_out: Math.min(to, from + (index * 6 + 5) * fps), transform: { position: { x: 0.5, y: 0.88 } },
        animation: { entrance: "fade", exit: "fade", entrance_ms: 500, exit_ms: 200 },
        style: { font: "Poppins", fontsize: 96, color: "white" },
      })) });
    const fingerprint = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(dense))));
    const captured = { ...admission, snapshotSha256: Array.from(fingerprint, (byte) => byte.toString(16).padStart(2, "0")).join("") };
    const delivered = joinPath(root, `dense-profile-${profileSeconds}.mp4`);
    const stage = joinPath(root, `.dense-profile-${profileSeconds}.partial`);
    const started = performance.now();
    const plan = buildRenderCommand(dense, stage, { engine: "partition-pipes-v1", quality: "medium", range: { from, to } });
    const planningMs = performance.now() - started;
    await writeTextFile(joinPath(root, "dense-fixture.json"), JSON.stringify({ timeline: dense, range: { from, to }, plan }));
    let observedId = "";
    let nativeDiagnostics: { state: string; step: number; stdout_tail: string; stderr_head: string; stderr_tail: string; stderr_elided: number } | undefined;
    let checkpoint: Promise<void> | undefined;
    let checkpointError: unknown;
    let checkpointAt = -Infinity;
    const detach = supervisor.subscribe((view) => {
      if (view.id !== observedId) return;
      nativeDiagnostics = { state: view.state, step: view.step, stdout_tail: view.stdout_tail,
        stderr_head: view.stderr_head, stderr_tail: view.stderr_tail, stderr_elided: view.stderr_elided };
      if (!checkpoint && performance.now() - checkpointAt >= 1000) {
        checkpointAt = performance.now();
        checkpoint = writeTextFile(joinPath(root, "dense-native-diagnostics.json"), JSON.stringify({ job_id: observedId, ...nativeDiagnostics }))
          .catch((error: unknown) => { checkpointError = error; })
          .finally(() => { checkpoint = undefined; });
      }
    });
    try {
      const queued = await queueRenderJob(context, { plan, admission: captured, destPath: delivered, stagePath: stage,
        filename: `dense-profile-${profileSeconds}.mp4`, quality: "medium" });
      observedId = queued.job_id;
      const outcome = await whenExportEnds(queued.job_id);
      await checkpoint;
      await writeTextFile(joinPath(root, "dense-native-diagnostics.json"), JSON.stringify({ job_id: queued.job_id, ...nativeDiagnostics }));
      check(!checkpointError, `Dense diagnostic checkpoint failed: ${String(checkpointError)}`);
      check(outcome?.state === "done", `Dense profile failed: ${JSON.stringify(outcome)}`);
      await whenExportsSettle();
      const elapsedMs = performance.now() - started;
      denseProfile = { delivered, jobId: queued.job_id, sourceTracks: 16, visualClipPlacements: 5000, projectFrames: fullFrames,
        sampledRange: [from, to], renderedSeconds: profileSeconds, planningMs, planningThroughAcknowledgementMs: elapsedMs,
        withinFourTimesOutput: elapsedMs <= profileSeconds * 4000, partitions: plan.steps?.length ?? 0,
        selection: plan.selection, continuousAudio: !!plan.audio, actualTwoHourRender: false };
    } finally { detach(); await checkpoint; }
  }
  await writeTextFile(reportPath, JSON.stringify({ ok: true, protocol: EXPORT_PROTOCOL_VERSION, launch: await supervisor.launchId(),
    resources: await resolveExportResources(armed.destination),
    delivered: armed.destination, captured: joinPath(armed.cwd, "captured.nut"), source: armed.source, identity: published.identity,
    producerComplete: receipt.producer_complete, recoveryAttempts: receipt.recovery_attempts,
    workerIdentity: receipt.worker_identity, commandSha256: receipt.command_sha256,
    copies: [{ kind: "queued-recovery", delivered: armed.queuedCopy.destination, identity: recoveredCopy.identity },
      { kind: "live-joined", delivered: liveCopy.destination, identity: joinedCopy.identity }],
    unbound: { id: armed.unbound.id, code: unbound.code, error: unbound.stderr_head, delivered: armed.unbound.destination, planGuessed: false },
    compiled,
    ...(promiseResult ? { promiseResult } : {}),
    ...(denseProfile ? { denseProfile } : {}),
    progress: ended.stdout_tail, scope: "native-owner-capture-and-crash-recovery" }));
  status.textContent = "Native recovery delivered";
}

void exercise().catch(async (error) => {
  status.textContent = String(error);
  await writeTextFile(reportPath, JSON.stringify({ ok: false, error: String(error), scope: "native-owner-capture-and-crash-recovery" }));
});
