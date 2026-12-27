// The supervisor's side of a job whose steps run at once (art-daddy/backlog#474, export phase 3, slice P3): which steps start
// when, what Cancel and a failure do to the others, and that a job without `renderParallel` runs exactly as it always did.
// The shared memory control those steps run under, and the real processes, are tested in stream/group.rs.

use super::*;
use std::sync::atomic::{AtomicU32, Ordering};

type Events = Arc<dyn Fn(ProcEvent) + Send + Sync>;

/// Starts nothing: it writes down what the supervisor asks it to start and to kill, and a test drives each process's output and
/// exit by hand, by its process id. It counts the full reads of an export's sources, as the supervisor's reader would make them.
#[derive(Default)]
struct Recorder {
  next: AtomicU32,
  log: Arc<Mutex<Vec<String>>>,
  processes: Mutex<Vec<(u32, String, Events)>>,
  killed: Mutex<Vec<u32>>,
  running: Mutex<Vec<u32>>,
  most_at_once: AtomicU32,
  /// The steps (by the file they write) whose process ends with success before its start has returned.
  ends_inside_start: Mutex<Vec<String>>,
  /// Called with the file a step writes once its process exists, before its start returns.
  during_start: Mutex<Option<Box<dyn Fn(&str) + Send + Sync>>>,
  source_reads: AtomicU32,
}

impl Spawner for Recorder {
  fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> {
    Ok(ArtifactIdentity { sha256: format!("{:x}", Sha256::digest(program.as_bytes())), size: program.len() as u64 })
  }
  fn dependency_identity(&self, path: &Path, check: &dyn Fn() -> Result<(), String>) -> Result<ArtifactIdentity, String> {
    self.source_reads.fetch_add(1, Ordering::SeqCst);
    artifact_identity_checked(path, check)
  }
  fn spawn(&self, spec: &JobSpec, on_event: Events, _: Arc<Workspace>) -> Result<u32, String> {
    let pid = 500 + self.next.fetch_add(1, Ordering::SeqCst);
    let output = file_name(spec.args.last().map(String::as_str).unwrap_or(""));
    self.log.lock().unwrap().push(format!("spawn {} pid={pid} output={output} {}", spec.id, native_contract(spec)));
    self.processes.lock().unwrap().push((pid, output.clone(), on_event));
    {
      let mut running = self.running.lock().unwrap();
      running.push(pid);
      self.most_at_once.fetch_max(running.len() as u32, Ordering::SeqCst);
    }
    if let Some(during) = self.during_start.lock().unwrap().as_ref() { during(&output); }
    if self.ends_inside_start.lock().unwrap().contains(&output) { self.exit(pid, 0); }
    Ok(pid)
  }
  fn kill(&self, id: &str, pid: u32) {
    self.log.lock().unwrap().push(format!("kill {id} pid={pid}"));
    self.killed.lock().unwrap().push(pid);
  }
}

impl Recorder {
  fn events(&self, pid: u32) -> Events {
    self.processes.lock().unwrap().iter().find(|(id, _, _)| *id == pid).map(|(_, _, events)| events.clone()).expect("started")
  }
  /// The process `pid` ends with `code`, as its waiter would report it.
  fn exit(&self, pid: u32, code: i32) {
    self.running.lock().unwrap().retain(|running| *running != pid);
    self.events(pid)(ProcEvent::Exit(Some(code)));
  }
  fn say(&self, pid: u32, chunk: &str) { self.events(pid)(ProcEvent::Stdout(chunk.into())); }
  fn complain(&self, pid: u32, chunk: &str) { self.events(pid)(ProcEvent::Stderr(chunk.into())); }
  /// The process that writes `output`, once it has been started.
  fn pid_of(&self, output: &str) -> Option<u32> {
    self.processes.lock().unwrap().iter().find(|(_, written, _)| written == output).map(|(pid, _, _)| *pid)
  }
  fn started(&self) -> Vec<String> { self.processes.lock().unwrap().iter().map(|(_, output, _)| output.clone()).collect() }
  fn running(&self) -> Vec<String> {
    let running = self.running.lock().unwrap().clone();
    self.processes.lock().unwrap().iter().filter(|(pid, _, _)| running.contains(pid)).map(|(_, output, _)| output.clone()).collect()
  }
  fn killed(&self) -> Vec<u32> {
    let mut killed = self.killed.lock().unwrap().clone();
    killed.sort();
    killed
  }
}
fn file_name(path: &str) -> String {
  path.rsplit(['/', '\\']).next().unwrap_or("").to_string()
}

/// The native contract the supervisor hands the spawner with a step: where its output is captured, the final file it may
/// write, whether it has a deadline. Names only, so the trace is the same on every machine.
fn native_contract(spec: &JobSpec) -> String {
  let mut parts = Vec::new();
  if let Some(capture) = spec.meta.get("_native_scratch_capture") {
    parts.push(format!("capture={} used={} limit={}", file_name(capture["path"].as_str().unwrap_or("")), capture["used"], capture["limit"]));
  }
  if let Some(stage) = spec.meta.get("_native_final_stage") { parts.push(format!("final={}", file_name(stage.as_str().unwrap_or("")))); }
  if spec.meta.get("_native_execution_deadline").is_some() { parts.push("deadline".into()); }
  parts.push(format!("cwd={}", spec.cwd.as_deref().map(|cwd| if cwd.contains("render-") { "scratch" } else { "other" }).unwrap_or("none")));
  parts.push(format!("steps={}", spec.steps.len()));
  parts.join(" ")
}

/// A supervisor whose spawner is `recorder`, with its notices written to the recorder's log.
fn traced(recorder: &Arc<Recorder>, root: &Path) -> Supervisor {
  let log = recorder.log.clone();
  Supervisor::new(recorder.clone(), Arc::new(move |notice| {
    let line = match notice {
      Notice::Changed(view) => format!("changed {} {:?} step={} code={:?} killed={} committed={}", view.id, view.state, view.step,
        view.code, view.killed, view.committed),
      // The beat of a slow check depends on the clock, not on the rules: it is left out.
      Notice::Stdout { chunk, .. } if chunk.starts_with("artdaddy_verify=") => return,
      Notice::Stdout { id, chunk } => format!("stdout {id} {chunk:?}"),
    };
    log.lock().unwrap().push(line);
  })).with_export_work_root(root.join("work")).unwrap().with_export_root(root.join("journal")).unwrap()
}

/// An admitted export of one source, staged in its own scratch, whose steps write `parts` (NUT files in the scratch) and whose
/// last step writes the export's staging file.
fn admitted(jobs: &Supervisor, root: &Path, id: &str, parts: &[&str]) -> JobSpec {
  let source = root.join(format!("{id}-source.mp4"));
  std::fs::write(&source, format!("{id} source bytes")).unwrap();
  let delivery = jobs.prepare_delivery(id.into(), "trace-project".into(), root.join(format!("{id}.partial")).to_string_lossy().into(),
    root.join(format!("{id}.mp4")).to_string_lossy().into(), DeliverySource::Render { paths: Vec::new() }).unwrap();
  let scratch = jobs.stage_render_scratch(id, vec![], vec![]).unwrap();
  let input = || vec!["-i".to_string(), source.to_string_lossy().into_owned()];
  let mut commands = parts.iter().map(|part| [input(), vec!["-f".into(), "nut".into(), (*part).to_string()]].concat()).collect::<Vec<_>>();
  commands.push([input(), vec![delivery.stage_path.clone()]].concat());
  let args = commands.remove(0);
  JobSpec { id: id.into(), lane: EXPORT_LANE.into(), program: "ffmpeg".into(), args, steps: commands, cwd: Some(scratch),
    meta: serde_json::json!({ "kind": "export", "plan": { "sources": [{ "path": source }] } }) }
}

fn view(jobs: &Supervisor, id: &str) -> JobView { jobs.list().into_iter().find(|job| job.id == id).expect("listed") }

fn ending(jobs: &Supervisor, id: &str) -> String {
  let job = view(jobs, id);
  format!("final {id} {:?} step={} code={:?} killed={} stderr={:?}", job.state, job.step, job.code, job.killed,
    format!("{}{}", job.stderr_head, job.stderr_tail))
}

// art-daddy/backlog#474, phase 3 P3: a job without `renderParallel` runs its steps one at a time exactly as before. This is
// everything the supervisor did for four sequences (an export that completes, one cancelled in its last step, one whose
// second step fails, and a job of another lane): each start with its native contract, each kill, every notice and how each
// job ended. It was printed from the code before steps could run at once (staging c9f79d60, this test on staging's jobs.rs,
// 10 Dec 2026 14:37 IST) and is pinned here.
#[test]
fn a_sequence_without_parallel_steps_runs_exactly_as_it_did_before() {
  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  let mut trace = Vec::new();
  let mut take = |jobs: &Supervisor, id: &str| {
    trace.append(&mut recorder.log.lock().unwrap());
    trace.push(ending(jobs, id));
  };

  jobs.submit(admitted(&jobs, dir.path(), "trace-ok", &["part0.nut", "part1.nut"])).unwrap();
  let first = recorder.pid_of("part0.nut").unwrap();
  recorder.say(first, "out_time_us=500000\nprogress=continue\n");
  recorder.exit(first, 0);
  recorder.exit(recorder.pid_of("part1.nut").unwrap(), 0);
  let last = recorder.pid_of("trace-ok.partial").unwrap();
  recorder.say(last, "out_time_us=1000000\nprogress=end\n");
  recorder.exit(last, 0);
  take(&jobs, "trace-ok");

  let newest = || recorder.processes.lock().unwrap().last().map(|(pid, _, _)| *pid).unwrap();
  jobs.submit(admitted(&jobs, dir.path(), "trace-cancel", &["part0.nut"])).unwrap();
  recorder.exit(newest(), 0);
  assert!(jobs.kill("trace-cancel"));
  recorder.exit(recorder.pid_of("trace-cancel.partial").unwrap(), 255);
  take(&jobs, "trace-cancel");

  jobs.submit(admitted(&jobs, dir.path(), "trace-fail", &["part0.nut", "part1.nut"])).unwrap();
  recorder.exit(newest(), 0);
  recorder.exit(newest(), 1);
  take(&jobs, "trace-fail");

  let mut working = JobSpec { id: "trace-working".into(), lane: "working".into(), program: "ffmpeg".into(),
    args: vec!["-i".into(), "in.mp4".into(), "a.nut".into()], steps: vec![vec!["b.nut".into()], vec!["out.mp4".into()]], cwd: None,
    meta: serde_json::json!({}) };
  working.meta["dest"] = serde_json::json!("out.mp4");
  jobs.submit(working).unwrap();
  for output in ["a.nut", "b.nut", "out.mp4"] { recorder.exit(recorder.pid_of(output).unwrap(), 0); }
  take(&jobs, "trace-working");

  println!("{}", trace.join("\n"));
  assert_eq!(trace, UNCHANGED_TRACE);
}

/// Asks for steps `first` to `last` of `spec`, `width` at a time.
fn parallel(spec: &mut JobSpec, width: i64, first: i64, last: i64) {
  spec.meta["renderParallel"] = serde_json::json!({ "width": width, "independent": [first, last] });
}

fn shown(jobs: &Supervisor, id: &str) -> serde_json::Value { serde_json::to_value(view(jobs, id)).unwrap() }

// art-daddy/backlog#474 P3: the independent steps (an export's segments) run two at once once the steps before them have run,
// the next one starts as soon as one of them ends, in whichever order they end, and the join starts only after all of them.
#[test]
fn independent_steps_run_two_at_once_and_the_join_waits_for_all_of_them() {
  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  let mut spec = admitted(&jobs, dir.path(), "at-once", &["audio.nut", "seg1.nut", "seg2.nut", "seg3.nut"]);
  parallel(&mut spec, 2, 1, 3);
  jobs.submit(spec).unwrap();
  assert_eq!(recorder.running(), ["audio.nut"], "a step before the independent ones runs alone");
  recorder.exit(recorder.pid_of("audio.nut").unwrap(), 0);
  assert_eq!(recorder.running(), ["seg1.nut", "seg2.nut"], "two independent steps run at once");
  recorder.exit(recorder.pid_of("seg2.nut").unwrap(), 0);
  assert_eq!(recorder.running(), ["seg1.nut", "seg3.nut"], "the next one starts as soon as one ends, whichever it is");
  recorder.exit(recorder.pid_of("seg1.nut").unwrap(), 0);
  assert_eq!(recorder.running(), ["seg3.nut"], "the join waits for every independent step");
  recorder.exit(recorder.pid_of("seg3.nut").unwrap(), 0);
  assert_eq!(recorder.running(), ["at-once.partial"]);
  recorder.exit(recorder.pid_of("at-once.partial").unwrap(), 0);
  let job = view(&jobs, "at-once");
  assert_eq!((job.state, job.code, job.killed), (JobState::Exited, Some(0), false));
  assert_eq!(recorder.most_at_once.load(Ordering::SeqCst), 2);
  assert!(jobs.delivery_list().iter().any(|delivery| delivery.id == "at-once" && delivery.producer_complete));
  // Each was started with the contract of a step on its own: its part captured in the scratch, the join writing the staging file.
  let log = recorder.log.lock().unwrap().join("\n");
  for part in ["seg1.nut", "seg2.nut", "seg3.nut"] { assert!(log.contains(&format!("output={part} capture={part}")), "{log}"); }
  assert!(log.contains("output=at-once.partial final=at-once.partial"), "{log}");
  for step in 1..=3 { assert!(log.contains(&format!("stdout at-once \"artdaddy_step={step}\\n\"")), "{log}"); }
}

// Cancel while two steps run: both processes are killed, no step starts after it, and the job reads cancelled, and its scratch
// can be released, only once both have ended. Once the export is retired nothing of it is left.
#[test]
fn cancel_kills_every_step_that_runs_and_the_job_ends_only_after_all_of_them() {
  for last_out in [0, 1] {
    let dir = tempfile::tempdir().unwrap();
    let recorder = Arc::new(Recorder::default());
    let jobs = traced(&recorder, dir.path());
    let mut spec = admitted(&jobs, dir.path(), "cancel-both", &["seg0.nut", "seg1.nut", "seg2.nut"]);
    let scratch = PathBuf::from(spec.cwd.clone().unwrap());
    parallel(&mut spec, 2, 0, 2);
    jobs.submit(spec).unwrap();
    assert_eq!(recorder.running(), ["seg0.nut", "seg1.nut"]);
    let both = [recorder.pid_of("seg0.nut").unwrap(), recorder.pid_of("seg1.nut").unwrap()];
    assert!(jobs.kill("cancel-both"));
    assert_eq!(recorder.killed(), both, "Cancel did not reach every step that runs");
    recorder.exit(both[1 - last_out], 255);
    assert_eq!(view(&jobs, "cancel-both").state, JobState::Running, "a step still runs: the job has not ended");
    assert!(jobs.complete_delivery("cancel-both").is_err(), "the scratch was released while a step still ran");
    recorder.exit(both[last_out], 255);
    let job = view(&jobs, "cancel-both");
    assert_eq!((job.state, job.killed), (JobState::Exited, true));
    assert_eq!(recorder.started(), ["seg0.nut", "seg1.nut"], "a step started after the cancel");
    assert!(jobs.complete_delivery("cancel-both").unwrap());
    assert!(!scratch.exists());
    assert!(!dir.path().join("cancel-both.partial").exists() && !dir.path().join("cancel-both.mp4").exists());
  }
}

// The first step that fails stops the one running beside it (whichever of the two fails): it is killed, no further step starts,
// the join never runs, and once the other has ended the export fails on the step that failed, with that step's own words last.
#[test]
fn the_first_step_that_fails_stops_the_other_and_the_export_fails_on_it() {
  for (failing, other, number) in [("seg1.nut", "seg2.nut", 2), ("seg2.nut", "seg1.nut", 3)] {
    let dir = tempfile::tempdir().unwrap();
    let recorder = Arc::new(Recorder::default());
    let jobs = traced(&recorder, dir.path());
    let id = format!("fails-{number}");
    let mut spec = admitted(&jobs, dir.path(), &id, &["audio.nut", "seg1.nut", "seg2.nut", "seg3.nut"]);
    parallel(&mut spec, 2, 1, 3);
    jobs.submit(spec).unwrap();
    recorder.exit(recorder.pid_of("audio.nut").unwrap(), 0);
    assert_eq!(recorder.running(), ["seg1.nut", "seg2.nut"]);
    let (failed, stopped) = (recorder.pid_of(failing).unwrap(), recorder.pid_of(other).unwrap());
    recorder.complain(failed, "Invalid data found when processing input\n");
    recorder.exit(failed, 1);
    assert_eq!(recorder.killed(), [stopped], "the step beside the failure was not stopped");
    assert_eq!(view(&jobs, &id).state, JobState::Running, "the stopped step has not ended yet");
    recorder.complain(stopped, "Exiting normally, received signal 2.\n");
    recorder.exit(stopped, 255);
    let job = view(&jobs, &id);
    assert_eq!((job.state, job.code, job.killed), (JobState::Exited, Some(1), false));
    let stderr = format!("{}{}", job.stderr_head, job.stderr_tail);
    assert!(stderr.contains("Invalid data found when processing input"), "{stderr}");
    assert!(!stderr.contains("received signal"), "the stopped step's words buried the failure: {stderr}");
    assert!(stderr.ends_with(&format!("render step {number} of 5 failed\n")), "{stderr}");
    assert_eq!(recorder.started(), ["audio.nut", "seg1.nut", "seg2.nut"], "a step started after the failure");
    assert!(!jobs.delivery_list()[0].producer_complete);
  }
}

// The orders a real process can take: a step that ends before its start has returned (the next one still starts, and the join
// still waits for the one left), and a Cancel that arrives while a step is being started (that step is killed the moment its
// process exists, with the one already running).
#[test]
fn a_step_ending_inside_its_start_and_a_cancel_inside_a_start_are_both_kept() {
  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  recorder.ends_inside_start.lock().unwrap().extend(["seg0.nut".to_string(), "seg1.nut".to_string()]);
  let mut spec = admitted(&jobs, dir.path(), "inside", &["seg0.nut", "seg1.nut", "seg2.nut"]);
  parallel(&mut spec, 2, 0, 2);
  jobs.submit(spec).unwrap();
  assert_eq!(recorder.started(), ["seg0.nut", "seg1.nut", "seg2.nut"]);
  assert_eq!(recorder.running(), ["seg2.nut"], "the join started before every independent step had ended");
  recorder.exit(recorder.pid_of("seg2.nut").unwrap(), 0);
  recorder.exit(recorder.pid_of("inside.partial").unwrap(), 0);
  assert_eq!(view(&jobs, "inside").code, Some(0));

  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  let canceller = jobs.clone();
  *recorder.during_start.lock().unwrap() = Some(Box::new(move |output| if output == "seg1.nut" { assert!(canceller.kill("racing")); }));
  let mut spec = admitted(&jobs, dir.path(), "racing", &["seg0.nut", "seg1.nut", "seg2.nut"]);
  parallel(&mut spec, 2, 0, 2);
  jobs.submit(spec).unwrap();
  assert_eq!(recorder.started(), ["seg0.nut", "seg1.nut"], "the second step was not started beside the first");
  let both = [recorder.pid_of("seg0.nut").unwrap(), recorder.pid_of("seg1.nut").unwrap()];
  assert_eq!(recorder.killed(), both, "a step being started when Cancel came was left running");
  for pid in both { recorder.exit(pid, 255); }
  let job = view(&jobs, "racing");
  assert_eq!((job.state, job.killed), (JobState::Exited, true));
  assert_eq!(recorder.started(), ["seg0.nut", "seg1.nut"]);
  *recorder.during_start.lock().unwrap() = None;
}

// #162's rules hold for every step that runs at once: each source was read in full once, when the export was admitted, and
// every step's start reads only its stamp; a source that changes while steps run is caught at the next step's start, which
// stops the step beside it; verification still reads every source in full.
#[test]
fn steps_that_run_at_once_keep_the_fingerprint_rules() {
  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  let mut spec = admitted(&jobs, dir.path(), "stamps", &["audio.nut", "seg1.nut", "seg2.nut", "seg3.nut"]);
  parallel(&mut spec, 2, 1, 3);
  jobs.submit(spec).unwrap();
  assert_eq!(recorder.source_reads.load(Ordering::SeqCst), 1, "admission reads the source once");
  recorder.exit(recorder.pid_of("audio.nut").unwrap(), 0);
  for part in ["seg1.nut", "seg2.nut", "seg3.nut", "stamps.partial"] { recorder.exit(recorder.pid_of(part).unwrap(), 0); }
  assert_eq!(view(&jobs, "stamps").code, Some(0));
  assert_eq!(recorder.source_reads.load(Ordering::SeqCst), 1, "a step's start read the source again");
  std::fs::write(dir.path().join("stamps.partial"), b"rendered").unwrap();
  jobs.verify_delivery("stamps").unwrap();
  assert_eq!(recorder.source_reads.load(Ordering::SeqCst), 2, "verification did not read the source in full");

  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  let source = dir.path().join("changed-source.mp4");
  *recorder.during_start.lock().unwrap() = Some(Box::new(move |output| {
    if output == "seg1.nut" { std::fs::write(&source, b"changed while the first segment runs").unwrap(); }
  }));
  let mut spec = admitted(&jobs, dir.path(), "changed", &["audio.nut", "seg1.nut", "seg2.nut", "seg3.nut"]);
  parallel(&mut spec, 2, 1, 3);
  jobs.submit(spec).unwrap();
  recorder.exit(recorder.pid_of("audio.nut").unwrap(), 0);
  assert_eq!(recorder.started(), ["audio.nut", "seg1.nut"], "a step started on a changed source");
  assert_eq!(recorder.killed(), [recorder.pid_of("seg1.nut").unwrap()], "the step beside the refused one was not stopped");
  recorder.exit(recorder.pid_of("seg1.nut").unwrap(), 255);
  let job = view(&jobs, "changed");
  assert_eq!(job.state, JobState::Exited);
  assert_ne!(job.code, Some(0));
  let stderr = format!("{}{}", job.stderr_head, job.stderr_tail);
  assert!(stderr.contains("export source changed") && stderr.ends_with("render step 3 of 5 failed\n"), "{stderr}");
}

// A request for steps at once that the supervisor cannot honour is refused before anything starts or is bound: the final step
// is never one of them, no more than two run at once, only an export's ffmpeg sequence on the file transport.
#[test]
fn a_parallel_contract_the_supervisor_cannot_run_is_refused_before_anything_starts() {
  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  let refused = |name: &str, change: &dyn Fn(&mut JobSpec)| {
    let mut spec = admitted(&jobs, dir.path(), name, &["seg0.nut", "seg1.nut"]);
    change(&mut spec);
    let error = jobs.submit(spec).expect_err(name);
    assert!(error.contains("parallel"), "{name}: {error}");
    assert!(jobs.list().iter().all(|job| job.id != name), "{name} was queued");
    assert!(jobs.delivery_list().iter().find(|delivery| delivery.id == name).unwrap().render_job.is_none(), "{name} was bound");
  };
  refused("p-join", &|spec| parallel(spec, 2, 1, 2));
  refused("p-three", &|spec| parallel(spec, 3, 0, 1));
  refused("p-none", &|spec| parallel(spec, 0, 0, 1));
  refused("p-reversed", &|spec| parallel(spec, 2, 1, 0));
  refused("p-negative", &|spec| parallel(spec, 2, -1, 1));
  refused("p-width-only", &|spec| spec.meta["renderParallel"] = serde_json::json!({ "width": 2 }));
  refused("p-text", &|spec| spec.meta["renderParallel"] = serde_json::json!("two at once"));
  refused("p-streamed", &|spec| { parallel(spec, 2, 0, 1); spec.meta["renderTransport"] = serde_json::json!("partition-pipes-v1"); });
  let mut working = JobSpec { id: "p-working".into(), lane: "working".into(), program: "ffmpeg".into(), args: vec!["a.nut".into()],
    steps: vec![vec!["b.nut".into()], vec!["out.mp4".into()]], cwd: None, meta: serde_json::json!({}) };
  parallel(&mut working, 2, 0, 1);
  assert!(jobs.submit(working).unwrap_err().contains("parallel"));
  assert!(recorder.started().is_empty(), "a refused job started");

  // One step at a time in so many words (a width of one, or a range of one step) is not refused: it runs as without the meta.
  for (name, width, first, last) in [("one-wide", 1, 0, 1), ("one-step", 2, 1, 1)] {
    let parts = [format!("{name}-0.nut"), format!("{name}-1.nut")];
    let mut spec = admitted(&jobs, dir.path(), name, &[parts[0].as_str(), parts[1].as_str()]);
    parallel(&mut spec, width, first, last);
    jobs.submit(spec).unwrap();
    for part in [parts[0].clone(), parts[1].clone(), format!("{name}.partial")] {
      assert_eq!(recorder.running(), [part.clone()], "{name}");
      recorder.exit(recorder.pid_of(&part).unwrap(), 0);
    }
    assert_eq!(view(&jobs, name).code, Some(0), "{name}");
  }
}

// The page says how many of a segmented export's steps may run at once (render.ts sends `renderParallel.width`, the count its
// decoders' memory is split by), and this supervisor refuses more than PARALLEL_STEPS_MAX at submit. The two numbers live in two
// languages: were the page to ask for more, every segmented export would be refused before it started. This reads the page's own
// sources, so they cannot drift apart unnoticed: every `renderParallel` the page builds asks for a width this supervisor runs,
// written as a number, as an exported constant of the page, or as `segmentsAtOnce(maker, most)` (segmentMakers.ts), whose
// width is checked for every chip maker and for the processor, which is no maker.
#[test]
fn the_page_never_asks_for_more_steps_at_once_than_the_supervisor_runs() {
  let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src");
  let (mut sources, mut folders) = (Vec::new(), vec![root.clone()]);
  while let Some(folder) = folders.pop() {
    for entry in std::fs::read_dir(&folder).unwrap() {
      let path = entry.unwrap().path();
      let name = path.file_name().unwrap().to_string_lossy().into_owned();
      if path.is_dir() { folders.push(path); }
      else if (name.ends_with(".ts") || name.ends_with(".tsx")) && !name.ends_with(".d.ts")
        && ![".test.ts", ".test.tsx", ".e2e.ts", ".e2e.tsx"].iter().any(|test| name.ends_with(test)) {
        sources.push((name, std::fs::read_to_string(&path).unwrap()));
      }
    }
  }
  assert!(sources.iter().any(|(name, text)| name == "render.ts" && text.contains("export function buildRenderCommand(")),
    "the page's sources were not read from {}", root.display());
  let constant = |wanted: &str| sources.iter().find_map(|(_, text)| {
    let declaration = format!("export const {wanted}");
    text.match_indices(&declaration).find_map(|(at, _)| {
      let rest = &text[at + declaration.len()..];
      if wanted.is_empty() || rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') { return None; }
      let value = rest[rest.find('=')? + 1..].trim_start();
      value[..value.find(|c: char| !c.is_ascii_digit()).unwrap_or(value.len())].parse::<u64>().ok()
    })
  });
  let number = |written: &str| written.parse::<u64>().ok().or_else(|| constant(written));
  // A page's source without its line comments, so that a word in a comment is never read as code.
  let uncommented = |text: &str| text.lines().map(|line| line.split("//").next().unwrap_or("")).collect::<Vec<_>>().join("\n");
  let code = |wanted: &str| sources.iter().find(|(name, _)| name == wanted).map(|(_, text)| uncommented(text))
    .unwrap_or_else(|| panic!("the page's {wanted} was not read"));
  // What `segmentsAtOnce(maker, most)` asks for with each chip maker's row, and with no maker. Its body is pinned, so that it
  // cannot come to ask for another width unnoticed.
  let per_maker = |most: u64| {
    let (makers, encoders) = (code("segmentMakers.ts"), code("exportEncoder.ts"));
    let body = makers.split_once("export function segmentsAtOnce(")
      .and_then(|(_, rest)| rest.split_once('{')).and_then(|(_, rest)| rest.split_once('}'))
      .map(|(body, _)| body.split_whitespace().collect::<String>()).unwrap_or_default();
    assert_eq!(body, "returnmaker?Math.min(SEGMENT_MAKER_ROWS[maker].atOnce,most):most;",
      "segmentMakers.ts: segmentsAtOnce works out its width another way now; teach this test what it asks for");
    let names = encoders.split_once("export const CHIP_MAKERS = [").and_then(|(_, rest)| rest.split_once(']'))
      .map(|(list, _)| list.split(',').map(|name| name.trim().trim_matches('"')).filter(|name| !name.is_empty()).collect::<Vec<_>>())
      .unwrap_or_default();
    assert!(!names.is_empty(), "exportEncoder.ts: CHIP_MAKERS was not read");
    let rows = makers.split_once("export const SEGMENT_MAKER_ROWS").and_then(|(_, rest)| rest.split_once("\n};"))
      .map(|(rows, _)| rows).unwrap_or_default();
    let mut widths = names.iter().map(|maker| {
      let own = rows.split_once(&format!("\n  {maker}: {{")).and_then(|(_, row)| row.split_once("atOnce:"))
        .and_then(|(_, rest)| number(rest.split(|c: char| c == ',' || c == '}').next().unwrap_or("").trim()))
        .unwrap_or_else(|| panic!("segmentMakers.ts: {maker}'s atOnce is not a number or an exported constant"));
      (maker.to_string(), own.min(most))
    }).collect::<Vec<_>>();
    widths.push(("the processor".to_string(), most));
    widths
  };
  let mut asked = Vec::new();
  for (file, text) in &sources {
    for (at, _) in text.match_indices("renderParallel: {") {
      let object = &text[at..];
      let object = uncommented(&object[..object.find('}').unwrap_or(object.len())]);
      let written = object.find("width:").map(|start| object[start + "width:".len()..].trim_start()).unwrap_or_default();
      // The width as written, to the end of its property: a comma or a line end outside every bracket.
      let mut open = 0;
      let end = written.find(|c: char| {
        open += match c { '(' => 1, ')' => -1, _ => 0 };
        open == 0 && (c == ',' || c == '\n')
      }).unwrap_or(written.len());
      let width = written[..end].trim();
      if let Some(call) = width.strip_prefix("segmentsAtOnce(").and_then(|call| call.strip_suffix(')')) {
        let most = call.trim_end().trim_end_matches(',').rsplit_once(',').and_then(|(_, most)| number(most.trim()))
          .unwrap_or_else(|| panic!("{file}: the most that {width:?} asks for is not a number or an exported constant"));
        asked.extend(per_maker(most).into_iter().map(|(maker, value)| (format!("{file} ({maker})"), value)));
      } else {
        asked.push((file.clone(), number(width).unwrap_or_else(|| panic!(
          "{file}: the width its renderParallel asks for ({width:?}) is not a number, an exported constant or segmentsAtOnce(maker, most)"))));
      }
    }
  }
  assert!(!asked.is_empty(), "no renderParallel was read from the page's sources, so nothing was checked");
  println!("steps at once the page asks for: {asked:?}");
  for (file, width) in &asked {
    assert!((1..=super::parallel::PARALLEL_STEPS_MAX).contains(width),
      "{file} asks for {width} steps at once; this supervisor runs 1 to {} and refuses the export otherwise",
      super::parallel::PARALLEL_STEPS_MAX);
  }
}

// What a page that reloads reads (jobs_list) while steps run at once: `step` is the first step not yet done, so the page counts
// every step before it as done, as it does today. The view has no top-level field it did not have before, at any point (the
// steps done above `step` travel in its meta: `a_page_that_reloads_beside_a_slow_step_counts_every_step_already_done`).
#[test]
fn the_view_names_the_first_step_not_yet_done() {
  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  let mut spec = admitted(&jobs, dir.path(), "shown", &["audio.nut", "seg1.nut", "seg2.nut", "seg3.nut"]);
  parallel(&mut spec, 2, 1, 3);
  jobs.submit(spec).unwrap();
  let keys = |view: serde_json::Value| view.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
  let today = keys(shown(&jobs, "shown"));
  let seen = |step: u64| {
    let view = shown(&jobs, "shown");
    assert_eq!(view["step"].as_u64(), Some(step));
    assert_eq!(keys(view), today, "the view changed shape");
  };
  recorder.exit(recorder.pid_of("audio.nut").unwrap(), 0);
  assert_eq!(recorder.running(), ["seg1.nut", "seg2.nut"]);
  seen(1);
  recorder.exit(recorder.pid_of("seg2.nut").unwrap(), 0);
  seen(1);
  recorder.exit(recorder.pid_of("seg1.nut").unwrap(), 0);
  seen(3);
  recorder.exit(recorder.pid_of("seg3.nut").unwrap(), 0);
  seen(4);
  recorder.exit(recorder.pid_of("shown.partial").unwrap(), 0);
  seen(4);
}

// art-daddy/backlog#474 P3, review round 2, finding 2. A page that reloads while steps run at once learns every step already done,
// not only those below `step`. One slow segment holds the first step not yet done while three later ones end, each starting the
// next: at every point the view a reloading page reads (jobs_list) lets it count exactly the steps that ended well (every step below
// `step`, and those its meta names as done above it), never one that still runs or failed. Counting only those below `step`, its
// bar would come back with none of the later segments in it (here 0 of 5 segments instead of 3) and stay short until the slow one
// ended or the join started.
#[test]
fn a_page_that_reloads_beside_a_slow_step_counts_every_step_already_done() {
  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  // What a page that reloads now counts as over: every step below `step`, and every step the view's meta names as done (the key
  // P2's reader is given, art-daddy/artdaddy#171).
  let counted = |id: &str| {
    let view = shown(&jobs, id);
    let mut over = (0..view["step"].as_u64().unwrap()).collect::<std::collections::BTreeSet<_>>();
    if let Some(done) = view["meta"]["_native_steps_done"].as_array() { over.extend(done.iter().map(|step| step.as_u64().unwrap())); }
    over.into_iter().collect::<Vec<_>>()
  };

  let parts = ["audio.nut", "seg1.nut", "seg2.nut", "seg3.nut", "seg4.nut", "seg5.nut"];
  let mut spec = admitted(&jobs, dir.path(), "reload", &parts);
  parallel(&mut spec, 2, 0, 5);
  jobs.submit(spec).unwrap();
  let mut ended_well = Vec::new();
  for (part, next) in [("audio.nut", "seg2.nut"), ("seg2.nut", "seg3.nut"), ("seg3.nut", "seg4.nut"), ("seg4.nut", "seg5.nut")] {
    recorder.exit(recorder.pid_of(part).unwrap(), 0);
    ended_well.push(parts.iter().position(|one| *one == part).unwrap() as u64);
    assert_eq!(recorder.running(), ["seg1.nut", next], "the slow segment and the next one run");
    assert_eq!(view(&jobs, "reload").step, 1, "the slow segment is the first step not yet done");
    assert_eq!(counted("reload"), ended_well, "a page that reloads now counts other steps than those that ended well");
  }
  recorder.exit(recorder.pid_of("seg5.nut").unwrap(), 0);
  ended_well.push(5);
  assert_eq!(counted("reload"), ended_well);
  recorder.exit(recorder.pid_of("seg1.nut").unwrap(), 0);
  assert_eq!(recorder.running(), ["reload.partial"], "the join runs once the slow segment has ended");
  assert_eq!(counted("reload"), [0, 1, 2, 3, 4, 5]);
  recorder.exit(recorder.pid_of("reload.partial").unwrap(), 0);
  assert_eq!(view(&jobs, "reload").code, Some(0));

  // A step that fails is never counted, nor the slow one being stopped because of it.
  let mut spec = admitted(&jobs, dir.path(), "reload-fails", &["audio.nut", "seg1.nut", "seg2.nut", "seg3.nut"]);
  parallel(&mut spec, 2, 0, 3);
  jobs.submit(spec).unwrap();
  let pid = |part: &str| recorder.processes.lock().unwrap().iter().rev().find(|(_, output, _)| output == part).map(|(pid, _, _)| *pid).unwrap();
  recorder.exit(pid("audio.nut"), 0);
  recorder.exit(pid("seg2.nut"), 0);
  recorder.exit(pid("seg3.nut"), 1);
  assert_eq!(view(&jobs, "reload-fails").state, JobState::Running, "the slow segment is still being stopped");
  assert_eq!(counted("reload-fails"), [0, 2]);
  recorder.exit(pid("seg1.nut"), 255);
  assert_ne!(view(&jobs, "reload-fails").code, Some(0));
}

// Review 187-r3 (B1): two segments run at once on the graphics chip. The first crashes; the second ends well, and the supervisor's
// account of its end lands between the first one's account and the first one's failure. Whichever of the two exits the supervisor
// hears first, the export fails on the first segment and its output ends with that segment's own account and cause
// (`end_with_own_words`), so the page reads a crash of the chip's encoder and starts the export again on the processor. The page's
// journey reads this same output (src/timeline/__fixtures__/failedStepOwnWords.json, src/timeline/exportAutoRestart.test.ts).
#[test]
fn a_failed_step_ends_the_output_with_its_own_words_whatever_a_step_beside_it_said_after_them() {
  let fixture: serde_json::Value =
    serde_json::from_str(include_str!("../../../src/timeline/__fixtures__/failedStepOwnWords.json")).unwrap();
  let said: Vec<(usize, String)> = fixture["said"].as_array().unwrap().iter()
    .map(|said| (said["step"].as_u64().unwrap() as usize, said["chunk"].as_str().unwrap().to_string())).collect();
  // What the page is handed is what the supervisor's own code prints, not words written for the test.
  assert_eq!(said, [
    (1, stream::account_for_tests(false, true, true)),
    (2, stream::account_for_tests(false, true, false)),
    (1, format!("{}worker exited with exit code: 0xc0000005\n", stream::RENDER_FAILED)),
  ]);
  for crashed_first in [true, false] {
    let dir = tempfile::tempdir().unwrap();
    let recorder = Arc::new(Recorder::default());
    let jobs = traced(&recorder, dir.path());
    let mut spec = admitted(&jobs, dir.path(), "own-words", &["audio.nut", "seg1.nut", "seg2.nut"]);
    parallel(&mut spec, 2, 1, 2);
    jobs.submit(spec).unwrap();
    recorder.exit(recorder.pid_of("audio.nut").unwrap(), 0);
    let segments = [recorder.pid_of("seg1.nut").unwrap(), recorder.pid_of("seg2.nut").unwrap()];
    for (step, chunk) in &said { recorder.complain(segments[step - 1], chunk); }
    let exits = if crashed_first { [(segments[0], -1), (segments[1], 0)] } else { [(segments[1], 0), (segments[0], -1)] };
    for (pid, code) in exits { recorder.exit(pid, code); }
    let job = view(&jobs, "own-words");
    assert_eq!((job.state, job.code, job.killed), (JobState::Exited, Some(-1), false), "crashed first: {crashed_first}");
    let stderr = format!("{}{}", job.stderr_head, job.stderr_tail);
    assert_eq!(stderr, fixture["stderr"].as_str().unwrap(), "crashed first: {crashed_first}");
    // The evidence of the step it failed on, the one text the page reads a failure of the chip from, is the crashed segment's
    // alone: its own account and cause, then the end the supervisor told of it.
    assert_eq!(job.failed_step_stderr.as_deref(), fixture["failedStep"].as_str(), "crashed first: {crashed_first}");
    // Read as the page reads it: the last account and the cause are the crashed segment's.
    assert_eq!(account_in(&stderr), account_in(&said[0].1), "{stderr}");
    assert!(cause_in(&stderr).is_some_and(|cause| cause.starts_with(said[2].1.as_str())), "{stderr}");
    assert_eq!(recorder.started(), ["audio.nut", "seg1.nut", "seg2.nut"], "the join started after a segment failed");
  }
}

// A step whose worker never started told no account of its own end (its start refused, here for a source that changed while the
// step before it ran; a start can also fail, as when Windows refuses to tie a worker to the export's job). When another step's
// account stands in the output, a segment that ran the graphics chip's encoder and ended well, the supervisor says this step ran
// nothing, so the page does not read that segment's account, or its warning, as the failed step's (review 187-r3, B2): the export
// fails on its own words, last.
#[test]
fn a_step_that_never_started_says_so_after_another_steps_account() {
  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  let source = dir.path().join("never-source.mp4");
  *recorder.during_start.lock().unwrap() = Some(Box::new(move |output| {
    if output == "seg0.nut" { std::fs::write(&source, b"changed while the segment runs").unwrap(); }
  }));
  jobs.submit(admitted(&jobs, dir.path(), "never", &["seg0.nut"])).unwrap();
  let segment = recorder.pid_of("seg0.nut").unwrap();
  let warning = "[h264_amf @ 0000028ecfad03c0] Unable to get H.264 B-frame capability.\n";
  recorder.complain(segment, warning);
  recorder.complain(segment, &stream::account_for_tests(false, true, false));
  recorder.exit(segment, 0);
  assert_eq!(recorder.started(), ["seg0.nut"], "a step started on a changed source");
  let job = view(&jobs, "never");
  assert_eq!((job.state, job.code), (JobState::Exited, Some(-1)));
  let stderr = format!("{}{}", job.stderr_head, job.stderr_tail);
  let last: serde_json::Value = serde_json::from_str(account_in(&stderr).expect("an account")).unwrap();
  assert_eq!(last, serde_json::json!({ "final": true, "chip": false, "ended": "unknown", "status": "not started" }), "{stderr}");
  assert!(stderr.contains("export source changed") && stderr.ends_with("render step 2 of 2 failed\n"), "{stderr}");
  assert!(cause_in(&stderr).is_none(), "a cause that is not the step's own: {stderr}");
  // The evidence of the step it failed on is what the supervisor told of that step alone: it ran nothing, and why. The segment's
  // warning and its account stay in the whole output, for the report, and nowhere else.
  let failed_step = job.failed_step_stderr.clone().expect("the failed step's evidence");
  assert!(failed_step.starts_with(&stream::not_started_account(true)) && failed_step.contains("export source changed")
    && failed_step.ends_with("render step 2 of 2 failed\n"), "{failed_step}");
  assert_eq!(stderr, format!("{warning}{}{failed_step}", stream::account_for_tests(false, true, false)));
}

/// The witness of review 187-r3, round 5 (src/timeline/__fixtures__/failedStepEvidence.json), and what its workers say, by step.
fn warned_beside() -> (serde_json::Value, Vec<(usize, String)>) {
  let fixture: serde_json::Value =
    serde_json::from_str(include_str!("../../../src/timeline/__fixtures__/failedStepEvidence.json")).unwrap();
  let said: Vec<(usize, String)> = fixture["said"].as_array().unwrap().iter()
    .map(|said| (said["step"].as_u64().unwrap() as usize, said["chunk"].as_str().unwrap().to_string())).collect();
  // What the page is handed is FFmpeg's own warning and filter failure, then what the supervisor's own code prints.
  assert_eq!(said, [
    (1, "[h264_amf @ 0000028ecfad03c0] Unable to get H.264 B-frame capability.\n\
         [h264_amf @ 0000028ecfad03c0] There will be no B-frame in bitstream.\n".to_string()),
    (2, "[vist#0:0/h264 @ 000001f2a3b4c5d0] [dec:h264 @ 000001f2a3b4c6e0] Failed to inject frame into filter network: Invalid argument\n\
         Conversion failed!\n".to_string()),
    (2, stream::failed_account_for_tests(false, true)),
    (2, format!("{}worker exited with exit code: 1\n", stream::RENDER_FAILED)),
    (1, stream::account_for_tests(false, true, false)),
  ]);
  (fixture, said)
}

// Review 187-r3, round 5 (its blocker): two segments run at once on the graphics chip. The first warns at its start that AMD's
// encoder cannot read the chip's B-frame capability, encodes on and ends well; the second fails in its filters, and its worker
// says it ran the chip's encoder and failed. Whichever of the two exits the supervisor hears first, the job's whole output keeps
// the first one's warning, for the report, and the evidence of the step it failed on is the second one's alone: the page, which
// reads a failure of the chip from that evidence only, finds none (src/timeline/exportAutoRestart.test.ts reads this witness).
#[test]
fn the_failed_steps_evidence_is_its_own_whatever_a_step_beside_it_warned() {
  let (fixture, said) = warned_beside();
  for failed_first in [true, false] {
    let dir = tempfile::tempdir().unwrap();
    let recorder = Arc::new(Recorder::default());
    let jobs = traced(&recorder, dir.path());
    let mut spec = admitted(&jobs, dir.path(), "warned", &["audio.nut", "seg1.nut", "seg2.nut"]);
    parallel(&mut spec, 2, 1, 2);
    jobs.submit(spec).unwrap();
    recorder.exit(recorder.pid_of("audio.nut").unwrap(), 0);
    let segments = [recorder.pid_of("seg1.nut").unwrap(), recorder.pid_of("seg2.nut").unwrap()];
    for (step, chunk) in &said { recorder.complain(segments[step - 1], chunk); }
    let exits = if failed_first { [(segments[1], -1), (segments[0], 0)] } else { [(segments[0], 0), (segments[1], -1)] };
    for (pid, code) in exits { recorder.exit(pid, code); }
    let job = view(&jobs, "warned");
    assert_eq!((job.state, job.code, job.killed), (JobState::Exited, Some(-1), false), "failed first: {failed_first}");
    let stderr = format!("{}{}", job.stderr_head, job.stderr_tail);
    assert_eq!(stderr, fixture["stderr"].as_str().unwrap(), "failed first: {failed_first}");
    assert!(stderr.starts_with(&said[0].1), "the whole output keeps the first segment's warning, for the report: {stderr}");
    let failed_step = job.failed_step_stderr.clone().expect("the failed step's evidence");
    assert_eq!(failed_step, fixture["failedStep"].as_str().unwrap(), "failed first: {failed_first}");
    assert!(!failed_step.contains("h264_amf"), "another step's warning in the failed step's evidence: {failed_step}");
    assert_eq!(account_in(&failed_step), account_in(&said[2].1), "{failed_step}");
    assert_eq!(recorder.started(), ["audio.nut", "seg1.nut", "seg2.nut"], "the join started after a segment failed");
  }
}

// The same two segments one at a time: the one that warned has ended well before the one that fails starts. The evidence of the
// step the export failed on is still that step's own alone, and the whole output still keeps the warning, for the report.
#[test]
fn a_failed_steps_evidence_is_its_own_whatever_a_step_before_it_warned() {
  let (_, said) = warned_beside();
  let dir = tempfile::tempdir().unwrap();
  let recorder = Arc::new(Recorder::default());
  let jobs = traced(&recorder, dir.path());
  jobs.submit(admitted(&jobs, dir.path(), "warned-before", &["seg1.nut", "seg2.nut"])).unwrap();
  let first = recorder.pid_of("seg1.nut").unwrap();
  for (_, chunk) in said.iter().filter(|(step, _)| *step == 1) { recorder.complain(first, chunk); }
  recorder.exit(first, 0);
  let second = recorder.pid_of("seg2.nut").unwrap();
  for (_, chunk) in said.iter().filter(|(step, _)| *step == 2) { recorder.complain(second, chunk); }
  recorder.exit(second, -1);
  let job = view(&jobs, "warned-before");
  assert_eq!((job.state, job.code, job.killed), (JobState::Exited, Some(-1), false));
  let own = said.iter().filter(|(step, _)| *step == 2).map(|(_, chunk)| chunk.as_str()).collect::<String>();
  let failed_step = job.failed_step_stderr.clone().expect("the failed step's evidence");
  assert_eq!(failed_step, format!("{own}\nrender step 2 of 3 failed\n"));
  let stderr = format!("{}{}", job.stderr_head, job.stderr_tail);
  assert_eq!(stderr, format!("{}{}{failed_step}", said[0].1, said[4].1), "the whole output keeps the warning, for the report");
  assert_eq!(recorder.started(), ["seg1.nut", "seg2.nut"], "the join started after a segment failed");
}

/// What `a_sequence_without_parallel_steps_runs_exactly_as_it_did_before` printed on staging c9f79d60, line by line.
const UNCHANGED_TRACE: &[&str] = &[
  r#"changed trace-ok Queued step=0 code=None killed=false committed=false"#,
  r#"changed trace-ok Running step=0 code=None killed=false committed=false"#,
  r#"stdout trace-ok "artdaddy_step=0\n""#,
  r#"spawn trace-ok pid=500 output=part0.nut capture=part0.nut used=0 limit=20000000000 cwd=scratch steps=0"#,
  r#"stdout trace-ok "out_time_us=500000\nprogress=continue\n""#,
  r#"stdout trace-ok "artdaddy_step=1\n""#,
  r#"spawn trace-ok pid=501 output=part1.nut capture=part1.nut used=0 limit=20000000000 cwd=scratch steps=0"#,
  r#"stdout trace-ok "artdaddy_step=2\n""#,
  r#"spawn trace-ok pid=502 output=trace-ok.partial final=trace-ok.partial cwd=scratch steps=0"#,
  r#"stdout trace-ok "out_time_us=1000000\nprogress=end\n""#,
  r#"changed trace-ok Exited step=2 code=Some(0) killed=false committed=false"#,
  r#"final trace-ok Exited step=2 code=Some(0) killed=false stderr="""#,
  r#"changed trace-cancel Queued step=0 code=None killed=false committed=false"#,
  r#"changed trace-cancel Running step=0 code=None killed=false committed=false"#,
  r#"stdout trace-cancel "artdaddy_step=0\n""#,
  r#"spawn trace-cancel pid=503 output=part0.nut capture=part0.nut used=0 limit=20000000000 cwd=scratch steps=0"#,
  r#"stdout trace-cancel "artdaddy_step=1\n""#,
  r#"spawn trace-cancel pid=504 output=trace-cancel.partial final=trace-cancel.partial cwd=scratch steps=0"#,
  r#"kill trace-cancel pid=504"#,
  r#"changed trace-cancel Exited step=1 code=Some(255) killed=true committed=false"#,
  r#"final trace-cancel Exited step=1 code=Some(255) killed=true stderr="""#,
  r#"changed trace-fail Queued step=0 code=None killed=false committed=false"#,
  r#"changed trace-fail Running step=0 code=None killed=false committed=false"#,
  r#"stdout trace-fail "artdaddy_step=0\n""#,
  r#"spawn trace-fail pid=505 output=part0.nut capture=part0.nut used=0 limit=20000000000 cwd=scratch steps=0"#,
  r#"stdout trace-fail "artdaddy_step=1\n""#,
  r#"spawn trace-fail pid=506 output=part1.nut capture=part1.nut used=0 limit=20000000000 cwd=scratch steps=0"#,
  r#"changed trace-fail Exited step=1 code=Some(1) killed=false committed=false"#,
  r#"final trace-fail Exited step=1 code=Some(1) killed=false stderr="\nrender step 2 of 3 failed\n""#,
  r#"changed trace-working Queued step=0 code=None killed=false committed=false"#,
  r#"changed trace-working Running step=0 code=None killed=false committed=false"#,
  r#"stdout trace-working "artdaddy_step=0\n""#,
  r#"spawn trace-working pid=507 output=a.nut deadline cwd=none steps=0"#,
  r#"stdout trace-working "artdaddy_step=1\n""#,
  r#"spawn trace-working pid=508 output=b.nut deadline cwd=none steps=0"#,
  r#"stdout trace-working "artdaddy_step=2\n""#,
  r#"spawn trace-working pid=509 output=out.mp4 deadline cwd=none steps=0"#,
  r#"changed trace-working Exited step=2 code=Some(0) killed=false committed=false"#,
  r#"final trace-working Exited step=2 code=Some(0) killed=false stderr="""#,
];
