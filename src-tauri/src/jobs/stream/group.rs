// Steps of one job that run at once (art-daddy/backlog#474, export phase 3, slice P3; the supervisor's side is jobs/parallel.rs)
// share ONE memory control, the way the streamed engine's producers and final share one: one commit budget (one Windows job
// object, which also ends them with the app and keeps them off the power-saving clocks, #160), one watch of their resident memory
// against one limit, one PC floor and one activity sampler. So steps that run together are held to the memory of one export,
// never each to all of it. Their captured output is counted the same way: against one total of the scratch's bytes
// (`ScratchTally`), besides the one workspace every export's files are charged to.
//
// Each step is otherwise started exactly as `spawn_single` starts a step on its own: through the control (`Control::spawn`, the
// door every render worker takes), its output captured into the export's scratch (`ScratchOutput`), its result reported once its
// process has ended and its output is installed or removed. Two things differ. A step that fails stops the whole group, so the
// other steps end at once. And its progress reaches the page in whole lines, each piece led by `artdaddy_step=<its step>`: the
// steps write to the job's one output, and a piece cut inside a line would splice two steps' lines together.

use super::{activity, earliest, encoder_diagnostics, encoder_end, execution_deadline, first_cause, join, pc_floor_enabled,
  temporary_diagnostics, Control, EncoderWorker, Failure, JobSpec, Observer, ProcEvent, Registry, StartGuard, StopCause, Weight,
  WorkerRole};
use super::super::{ScratchOutput, ScratchTally, Supervisor, Workspace};
use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Instant;

/// The most bytes held back waiting for the end of a line: a writer that never ends one is forwarded in pieces this big.
const LINE_LIMIT: usize = 8 * 1024;

/// The memory control, and the scratch total, of one job's steps that run at once. The supervisor opens it before the first of
/// them starts and lets go once they have all ended; each step holds it while it runs; the last one out ends it (`Drop`).
pub struct Group {
  control: Arc<Control>,
  scratch: Arc<ScratchTally>,
  /// Each step's own process as the group started it, kept from before its waiter can reap it: the tests watch a process
  /// through it, never through its id, which the system may give to another process once it has ended.
  #[cfg(test)]
  spawned: std::sync::Mutex<Vec<(usize, Arc<shared_child::SharedChild>)>>,
}

impl Group {
  /// The group of `spec`'s steps, held to the limits the PC can give right now (`Control::new`, an export's own), with its
  /// watch and its sampler running. `observer` hears what the group itself says: its activity marks.
  pub fn open(spec: &JobSpec, observer: Observer) -> Result<Arc<Self>, String> {
    Self::with_control(spec, observer, Control::new(execution_deadline(spec)?, None)?)
  }

  fn with_control(spec: &JobSpec, observer: Observer, control: Control) -> Result<Arc<Self>, String> {
    let scratch = ScratchTally::measure(spec.cwd.as_deref())?;
    let control = Arc::new(control.with_pc_floor(pc_floor_enabled(spec)));
    control.watch();
    if activity::wanted(spec) { activity::start(&control, observer); }
    Ok(Arc::new(Self { control, scratch, #[cfg(test)] spawned: Default::default() }))
  }

  /// Start step `step` of the job, `spec` being that step's own command with the native contract the supervisor gave it. Its
  /// output, diagnostics and exit arrive through `observer`: the exit once its process has ended and its capture is settled.
  pub fn spawn(self: &Arc<Self>, executable: &Path, spec: &JobSpec, step: usize, observer: Observer, registry: Registry,
    workspace: Arc<Workspace>) -> Result<u32, String> {
    // A group stopped for memory or for the PC's floor starts nothing more, and says why: that is the job's failure.
    self.outcome().map_err(|failure| failure.text)?;
    // The export's own file is written by its last step alone (`spawn_single`'s final-output contract), never beside others.
    if spec.meta.get("_native_final_stage").is_some() { return Err("the step that writes the export's file cannot run beside others".into()); }
    let workspace_key = spec.cwd.as_deref().map(|cwd| Supervisor::workspace_key(Path::new(cwd)));
    let (capture, args) = match ScratchOutput::capture_in(spec, workspace.clone(), Some(self.scratch.clone()))? {
      Some((capture, args)) => (Some(capture), args),
      None => (None, spec.args.clone()),
    };
    let guard: StartGuard = Arc::new(|| Ok(()));
    let started = self.control.spawn(executable, &args, spec.cwd.as_deref(), false, WorkerRole::Single, &guard).and_then(|worker| {
      let output = worker.child().take_stdout().ok_or("native worker has no output stream")?;
      let errors = worker.child().take_stderr().ok_or("native worker has no error stream")?;
      let process = worker.child.clone().ok_or("native worker has no process")?;
      Ok((worker, process, output, errors))
    });
    let (worker, process, mut output, errors) = match started {
      Ok(started) => started,
      Err(error) => return Err(match capture { Some(capture) => capture.abort(error), None => error }),
    };
    let pid = worker.child().id();
    #[cfg(test)]
    self.spawned.lock().unwrap_or_else(|error| error.into_inner()).push((step, process.clone()));
    let key = (spec.id.clone(), pid);
    registry.lock().unwrap_or_else(|error| error.into_inner()).insert(key.clone(), self.control.clone());
    let group = self.clone();
    let captured = capture.is_some();
    // A step beside others never writes the export's file (refused above). It says how it ended as every export worker does
    // (`encoder_diagnostics`), and whether it ran a graphics chip's encoder (a segment does, the sound does not): the page reads
    // the account of the step the job failed on to tell a failure of the chip (exportQueue.ts `chipFailureOf`).
    let encoder = EncoderWorker::new(false, &args);
    std::thread::spawn(move || {
      let control = group.control.clone();
      // A step whose output cannot be read or kept stops its own process; the others are stopped once its end is heard.
      let stop: Arc<dyn Fn() + Send + Sync> = Arc::new(move || { let _ = process.kill(); });
      // With the output captured, ffmpeg's progress is on its error stream (`captured_output_args`).
      let errors = forward(errors, observer.clone(), control.clone(), stop.clone(), step, captured, true);
      let (reading, said, stopping) = (control.clone(), observer.clone(), stop.clone());
      let stdout = std::thread::spawn(move || {
        let mut capture = capture;
        // Each failure is told when it happens, so the step reports the one that came first (`first_cause`).
        let read = match capture.as_mut() {
          Some(writer) => (|| -> Result<(), Failure> {
            let mut buffer = [0u8; 65536];
            loop {
              let count = output.read(&mut buffer).map_err(|error| reading.failure(Weight::Symptom, error.to_string()))?;
              if count == 0 { return Ok(()); }
              writer.write(&buffer[..count]).map_err(|error| reading.failure(Weight::Cause, error))?;
            }
          })(),
          None => join(forward(output, said, reading, stopping.clone(), step, true, false)),
        };
        if read.is_err() { stopping(); }
        (read, capture)
      });
      let (exit, ended) = worker.wait_exit();
      let end = encoder_end(exit, true, control.first_stop());
      let (read, capture) = stdout.join().unwrap_or_else(|_| (Err(Failure::from("native output reader panicked")), None));
      let diagnostics = join(errors);
      // The group's verdict is read last but weighed by when it happened: a step that failed on its own before the group was
      // stopped reports its own failure (art-daddy/backlog#591).
      let mut result = first_cause([group.outcome(), read, diagnostics, ended]);
      if let Some(capture) = capture {
        result = match result {
          Ok(()) => capture.finish(Some(0)),
          Err(error) => Err(capture.abort(error)),
        };
      }
      observer(ProcEvent::Stderr(control.memory_diagnostics()));
      if let Some(key) = workspace_key { observer(ProcEvent::Stderr(temporary_diagnostics(&workspace, &key))); }
      if let Ok((limit, peak)) = control.budget.commit_accounting() {
        observer(ProcEvent::Stderr(format!("native render budget: configured_commit={limit}, reported_peak={peak}; peak is accounting, not an exact physical ceiling\n")));
      }
      // After the step's process has gone and both of its pipes have been read: nothing it printed can come after this line.
      observer(ProcEvent::Stderr(encoder_diagnostics(encoder, end, exit.map(|exit| exit.status).as_ref())));
      registry.lock().unwrap_or_else(|error| error.into_inner()).remove(&key);
      let failed = result.is_err();
      if let Err(error) = result { observer(ProcEvent::Stderr(format!("native render failed: {error}\n"))); }
      // Let go before the supervisor hears the end, so the last step out ends the control before the next step starts.
      drop(group);
      // The supervisor hears this step fail before any other step is stopped, so the failure is blamed on this step and the
      // others' ends are read as its consequence (jobs/parallel.rs). It kills them; should nothing, the group stops them here.
      observer(ProcEvent::Exit(Some(if failed { -1 } else { 0 })));
      if failed { control.stop_for(StopCause::Part); }
    });
    Ok(pid)
  }
  /// The group's own verdict so far, without ending it: a stop for memory or for the PC's floor, a deadline passed, or a
  /// cancel fails every step, the one that came first named (`Control::settled` gives the same verdict when the group ends).
  fn outcome(&self) -> Result<(), Failure> {
    let state = self.control.state.lock().unwrap_or_else(|error| error.into_inner());
    let expiry = state.expiry.clone().or_else(|| self.control.deadline.is_some_and(|deadline| Instant::now() >= deadline)
      .then(|| Control::failure_in(&state, Weight::Cause, "render execution deadline expired; worker group stopped")));
    earliest([state.resource_failure.clone(), expiry, state.stop_cause.clone()].into_iter().flatten().map(Err))
  }
}

impl Drop for Group {
  /// The last step out, once the supervisor has let go: the watch and the sampler stop.
  fn drop(&mut self) { let _ = self.control.settled(); }
}

/// Forward what a step writes on `input` in whole lines (see the top of this file): as the job's output, led by
/// `artdaddy_step=<step>`, when `progress`; as its diagnostics when `diagnostic`. A read that fails calls `stop`, and is told
/// as it happens: a symptom, or a knock-on once the group has been stopped.
fn forward(input: impl Read + Send + 'static, observer: Observer, control: Arc<Control>, stop: Arc<dyn Fn() + Send + Sync>,
  step: usize, progress: bool, diagnostic: bool) -> JoinHandle<Result<(), Failure>> {
  std::thread::spawn(move || {
    let mut input = input;
    let mut redactor = control.redactor();
    let mut buffer = [0u8; 8192];
    let mut pending = Vec::new();
    loop {
      let (count, failure) = match input.read(&mut buffer) {
        Ok(count) => (count, None),
        Err(error) => {
          let failure = control.failure(Weight::Symptom, error.to_string());
          stop();
          (0, Some(failure))
        }
      };
      pending.extend(redactor.push(&buffer[..count], count == 0));
      let whole = if count == 0 { pending.len() } else {
        pending.iter().rposition(|byte| *byte == b'\n').map(|end| end + 1)
          .unwrap_or(if pending.len() >= LINE_LIMIT { pending.len() } else { 0 })
      };
      if whole > 0 {
        let mut text = String::from_utf8_lossy(&pending[..whole]).into_owned();
        pending.drain(..whole);
        if !text.ends_with('\n') { text.push('\n'); }
        if progress { observer(ProcEvent::Stdout(format!("artdaddy_step={step}\n{text}"))); }
        if diagnostic { observer(ProcEvent::Stderr(text)); }
      }
      if let Some(failure) = failure { return Err(failure); }
      if count == 0 { return Ok(()); }
    }
  })
}
#[cfg(test)]
mod tests {
  use super::*;
  use super::super::super::budget::RenderLimits;
  use super::super::super::{artifact_identity, DeliverySource, JobState, JobView, Notice, RenderScratchFile, Spawner, StepGroup};
  use super::super::super::ArtifactIdentity;
  use std::collections::HashMap;
  use std::sync::{mpsc, Mutex};
  use std::time::Duration;

  const CHILD: [&str; 4] = ["--exact", "jobs::stream::group::tests::group_member_child", "--ignored", "--nocapture"];
  const MIB: u64 = 1024 * 1024;

  fn ffmpeg() -> std::path::PathBuf {
    let target = if cfg!(target_os = "windows") { "x86_64-pc-windows-msvc.exe" }
      else if cfg!(target_os = "macos") { "aarch64-apple-darwin" } else { "x86_64-unknown-linux-gnu" };
    Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries").join(format!("artdaddy-ffmpeg-{target}"))
  }

  fn strings(args: &[&str]) -> Vec<String> { args.iter().map(|arg| (*arg).to_owned()).collect() }

  /// A step the tests start in a group: this test binary, doing what `plan.txt` in its working folder says. It holds until a
  /// `release` file appears there, for 20 s at most.
  #[test]
  #[ignore = "a step of a group; started by the group tests"]
  fn group_member_child() {
    use std::io::Write;
    let root = std::env::current_dir().unwrap();
    if !root.file_name().unwrap_or_default().to_string_lossy().starts_with("artdaddy-group-qa-") { return; }
    let plan = std::fs::read_to_string(root.join("plan.txt")).unwrap();
    let hold = || {
      let until = Instant::now() + Duration::from_secs(20);
      while !root.join("release").exists() && Instant::now() < until { std::thread::sleep(Duration::from_millis(20)); }
    };
    let say = |line: &str| { println!("{line}"); std::io::stdout().flush().unwrap(); };
    match plan.split_whitespace().collect::<Vec<_>>().as_slice() {
      ["commit", megabytes] => {
        let bytes = megabytes.parse::<usize>().unwrap() << 20;
        let mut memory = Vec::<u8>::new();
        if memory.try_reserve_exact(bytes).is_err() { say("refused"); return; }
        memory.resize(bytes, 37);
        std::hint::black_box(&memory);
        say("committed");
        hold();
        std::hint::black_box(&memory);
      }
      ["touch", megabytes] => {
        let memory = vec![37u8; megabytes.parse::<usize>().unwrap() << 20];
        std::hint::black_box(&memory);
        say("touched");
        hold();
        std::hint::black_box(&memory);
      }
      ["write", bytes] => {
        let mut output = std::io::stdout().lock();
        output.write_all(&vec![b'p'; bytes.parse::<usize>().unwrap()]).unwrap();
        output.flush().unwrap();
      }
      ["hold"] => { say("holding"); hold(); }
      ["fail"] => { eprintln!("this step failed on purpose"); std::process::exit(3); }
      // Fails at once, its output still open: a process it starts (plan `hold`, in its folder `artdaddy-group-qa-pipes`)
      // keeps the step's own output and diagnostics until the test releases it, so the step's end is read later.
      ["fail-held-open"] => {
        std::process::Command::new(std::env::current_exe().unwrap()).args(CHILD).current_dir(root.join("artdaddy-group-qa-pipes"))
          .spawn().unwrap();
        eprintln!("this step failed on its own");
        std::process::exit(3);
      }
      _ => panic!("unknown plan {plan}"),
    }
  }

  /// A folder a step runs in, with its plan.
  fn folder(plan: &str) -> tempfile::TempDir {
    let dir = tempfile::Builder::new().prefix("artdaddy-group-qa-").tempdir().unwrap();
    std::fs::write(dir.path().join("plan.txt"), plan).unwrap();
    dir
  }

  /// What each step said and how it ended, as the supervisor would hear it.
  #[derive(Default)]
  struct Heard { said: Mutex<HashMap<usize, String>>, exits: Mutex<Vec<(usize, Option<i32>, Instant)>> }

  impl Heard {
    fn observer(self: &Arc<Self>, step: usize, exits: mpsc::Sender<usize>) -> Observer {
      let heard = self.clone();
      Arc::new(move |event| match event {
        ProcEvent::Stdout(text) | ProcEvent::Stderr(text) => { heard.said.lock().unwrap().entry(step).or_default().push_str(&text); }
        ProcEvent::Exit(code) => {
          heard.exits.lock().unwrap().push((step, code, Instant::now()));
          let _ = exits.send(step);
        }
      })
    }
    fn said(&self, step: usize) -> String { self.said.lock().unwrap().get(&step).cloned().unwrap_or_default() }
    fn code(&self, step: usize) -> Option<i32> {
      self.exits.lock().unwrap().iter().find(|(ended, _, _)| *ended == step).and_then(|(_, code, _)| *code)
    }
    fn wait_for(&self, step: usize, words: &str) {
      let until = Instant::now() + Duration::from_secs(20);
      while !self.said(step).contains(words) {
        assert!(Instant::now() < until, "step {step} never said {words:?}: {}", self.said(step));
        std::thread::sleep(Duration::from_millis(10));
      }
    }
  }

  fn member(id: &str, cwd: &Path, last: Option<&str>) -> JobSpec {
    let mut args = strings(&CHILD);
    if let Some(last) = last { args.push(last.into()); }
    JobSpec { id: id.into(), lane: "export".into(), program: "ffmpeg".into(), args, steps: vec![],
      cwd: Some(cwd.to_string_lossy().into_owned()), meta: serde_json::json!({ "pcFloor": false, "activityMarks": false }) }
  }

  fn group(spec: &JobSpec, limits: RenderLimits) -> Arc<Group> {
    Group::with_control(spec, Arc::new(|_| {}), Control::with_limits(None, None, limits).unwrap()).unwrap()
  }

  /// A process a test started, watched through the very child its group started (`Group::spawned`, kept from before its waiter
  /// could reap it), never through its process id: the system may give a freed id to another process at once (a busy machine
  /// did, in this file's first runs), and a process that failed fast may be gone before its start has even returned.
  struct Watched(Arc<shared_child::SharedChild>);

  impl Watched {
    /// The process `group` started for step `step` (each step starts once in a group).
    fn of(group: &Group, step: usize) -> Self {
      let spawned = group.spawned.lock().unwrap();
      Self(spawned.iter().rev().find(|(started, _)| *started == step).map(|(_, child)| child.clone()).expect("the group started that step"))
    }

    /// Still running: its own child has no exit status yet.
    fn alive(&self) -> bool { matches!(self.0.try_wait(), Ok(None)) }
  }

  // The memory of steps that run at once is accounted once: two steps are held to ONE commit budget (one job object, the
  // limit of one export), not each to its own. Each step alone fits it; the two together do not, so the second step's
  // allocation is refused while the first holds its own. Both run at full speed inside that job (#160).
  #[cfg(windows)]
  #[test]
  fn steps_that_run_at_once_are_held_to_one_commit_budget() {
    let (first, second) = (folder("commit 256"), folder("commit 256"));
    let shared = group(&member("one-budget", first.path(), None), RenderLimits { resident: 8 * 1024 * MIB, commit: 400 * MIB as usize });
    let heard = Arc::new(Heard::default());
    let (exits, ended) = mpsc::channel();
    let registry: Registry = Arc::default();
    let workspace = Workspace::new(20_000_000_000);
    let holder = shared.spawn(&std::env::current_exe().unwrap(), &member("one-budget", first.path(), None), 1,
      heard.observer(1, exits.clone()), registry.clone(), workspace.clone()).unwrap();
    heard.wait_for(1, "committed");
    assert_eq!(super::super::super::execution_speed_throttling(holder), (true, false),
      "(controls its speed, throttled): a step of the group runs at the window's speed");
    shared.spawn(&std::env::current_exe().unwrap(), &member("one-budget", second.path(), None), 2,
      heard.observer(2, exits), registry.clone(), workspace).unwrap();
    assert_eq!(ended.recv_timeout(Duration::from_secs(20)).expect("the second step never ended"), 2);
    assert!(heard.said(2).contains("refused"), "the second step was given its own budget: {}", heard.said(2));
    assert!(!heard.said(2).contains("committed"));
    std::fs::write(first.path().join("release"), b"").unwrap();
    assert_eq!(ended.recv_timeout(Duration::from_secs(20)).expect("the first step never ended"), 1);
    assert_eq!(heard.code(1), Some(0), "{}", heard.said(1));
    // The first step's commit was charged to the group's one job object. Its peak is accounting, not a ceiling (the engine's
    // own diagnostic says so): Windows can count the refused attempt in it, so it is not compared with the limit.
    let (limit, peak) = shared.control.budget.commit_accounting().unwrap();
    assert_eq!(limit, 400 * MIB as usize);
    assert!(peak >= 256 * MIB as usize, "peak {peak}");
    assert!(registry.lock().unwrap().is_empty());
  }

  // The same for the watch of resident memory: two steps' working sets are added up against one limit. Each alone stays
  // under it; together they pass it, so the group stops both, and each reports the memory stop the page reads.
  #[test]
  fn steps_that_run_at_once_are_held_to_one_resident_limit() {
    let both = folder("touch 160");
    let spec = member("one-watch", both.path(), None);
    let shared = group(&spec, RenderLimits { resident: 300 * MIB, commit: 8 * 1024 * MIB as usize });
    let heard = Arc::new(Heard::default());
    let (exits, ended) = mpsc::channel();
    let registry: Registry = Arc::default();
    let workspace = Workspace::new(20_000_000_000);
    shared.spawn(&std::env::current_exe().unwrap(), &spec, 1, heard.observer(1, exits.clone()), registry.clone(), workspace.clone())
      .unwrap();
    let first = Watched::of(&shared, 1);
    heard.wait_for(1, "touched");
    // One step alone keeps under the limit: the group lets it run.
    std::thread::sleep(Duration::from_millis(400));
    assert!(heard.code(1).is_none() && first.alive(), "one step alone was stopped: {}", heard.said(1));
    let started = Instant::now();
    shared.spawn(&std::env::current_exe().unwrap(), &spec, 2, heard.observer(2, exits), registry.clone(), workspace).unwrap();
    let second = Watched::of(&shared, 2);
    let mut ended_steps = (0..2).map(|_| ended.recv_timeout(Duration::from_secs(15)).expect("a step was never stopped")).collect::<Vec<_>>();
    ended_steps.sort();
    assert_eq!(ended_steps, [1, 2]);
    assert!(started.elapsed() < Duration::from_secs(12), "the steps ran to their own end: nothing added them up");
    for step in [1, 2] {
      assert_eq!(heard.code(step), Some(-1));
      assert!(heard.said(step).contains("render resident memory budget exceeded"), "step {step}: {}", heard.said(step));
    }
    let state = shared.control.state.lock().unwrap();
    assert!(state.resident_peak > 300 * MIB, "peak {}", state.resident_peak);
    assert_eq!(state.resident_workers.len(), 2, "the peak was not measured over both steps");
    drop(state);
    assert!(!first.alive() && !second.alive());
    assert!(registry.lock().unwrap().is_empty());
  }

  // Scratch is accounted once too: the bytes every step of the group captures count against one total of the scratch. Two
  // steps that each fit the scratch's limit alone but not together: the second is refused before its excess reaches the disk,
  // its partial output is removed, and the first one's file is kept.
  #[test]
  fn steps_that_run_at_once_share_one_scratch_total() {
    let scratch = folder("write 600000");
    let shared = group(&member("one-scratch", scratch.path(), None), RenderLimits { resident: 8 * 1024 * MIB, commit: 8 * 1024 * MIB as usize });
    let heard = Arc::new(Heard::default());
    let (exits, ended) = mpsc::channel();
    let registry: Registry = Arc::default();
    let workspace = Workspace::new(20_000_000_000);
    for (step, part) in [(1, "seg1.nut"), (2, "seg2.nut")] {
      let mut spec = member("one-scratch", scratch.path(), Some(part));
      spec.meta["_native_scratch_capture"] = serde_json::json!({ "path": scratch.path().join(part), "used": 0, "limit": 1_000_000 });
      shared.spawn(&std::env::current_exe().unwrap(), &spec, step, heard.observer(step, exits.clone()), registry.clone(),
        workspace.clone()).unwrap();
      assert_eq!(ended.recv_timeout(Duration::from_secs(20)).expect("a step never ended"), step);
    }
    assert_eq!(heard.code(1), Some(0), "{}", heard.said(1));
    let kept = std::fs::metadata(scratch.path().join("seg1.nut")).unwrap().len();
    assert!(kept >= 600_000 && kept < 1_000_000, "{kept}");
    assert_eq!(heard.code(2), Some(-1), "the second step had a scratch budget of its own: {}", heard.said(2));
    assert!(heard.said(2).contains("export scratch budget exceeded before write"), "{}", heard.said(2));
    let left = std::fs::read_dir(scratch.path()).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
      .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(left, ["plan.txt", "seg1.nut"].into_iter().map(String::from).collect::<std::collections::BTreeSet<_>>(),
      "the refused step left output behind");
    assert!(shared.scratch.bytes() <= 1_000_000);
  }

  // One step that fails ends the others at once, and a step killed that way leaves no output behind: its capture is removed.
  #[test]
  fn a_failing_step_stops_the_others_and_their_output_is_removed() {
    let (holding, failing) = (folder("hold"), folder("fail"));
    let shared = group(&member("one-failure", holding.path(), None), RenderLimits { resident: 8 * 1024 * MIB, commit: 8 * 1024 * MIB as usize });
    let heard = Arc::new(Heard::default());
    let (exits, ended) = mpsc::channel();
    let registry: Registry = Arc::default();
    let workspace = Workspace::new(20_000_000_000);
    let mut held = member("one-failure", holding.path(), Some("seg1.nut"));
    held.meta["_native_scratch_capture"] = serde_json::json!({ "path": holding.path().join("seg1.nut"), "used": 0, "limit": 1_000_000 });
    shared.spawn(&std::env::current_exe().unwrap(), &held, 1, heard.observer(1, exits.clone()), registry.clone(), workspace.clone())
      .unwrap();
    let holder = Watched::of(&shared, 1);
    let temporary = || std::fs::read_dir(holding.path()).unwrap().filter(|entry| entry.as_ref().unwrap().file_name().to_string_lossy()
      .starts_with(".tmp")).count();
    assert_eq!(temporary(), 1, "the holding step's capture is open");
    std::thread::sleep(Duration::from_millis(300));
    let started = Instant::now();
    shared.spawn(&std::env::current_exe().unwrap(), &member("one-failure", failing.path(), None), 2, heard.observer(2, exits),
      registry.clone(), workspace).unwrap();
    let mut ended_steps = (0..2).map(|_| ended.recv_timeout(Duration::from_secs(15)).expect("a step was never stopped")).collect::<Vec<_>>();
    ended_steps.sort();
    assert_eq!(ended_steps, [1, 2]);
    assert!(started.elapsed() < Duration::from_secs(10), "the holding step ran to its own end");
    assert_eq!(heard.code(2), Some(-1));
    assert!(heard.said(2).contains("this step failed on purpose"), "{}", heard.said(2));
    assert_eq!(heard.code(1), Some(-1), "the other step was not stopped: {}", heard.said(1));
    assert!(!holder.alive(), "the stopped step's process still runs");
    assert_eq!(temporary(), 0, "the stopped step's capture was left behind");
    assert!(!holding.path().join("seg1.nut").exists());
    assert!(registry.lock().unwrap().is_empty());
  }

  // A step that failed on its own before the group was stopped for memory reports its own failure, not the group's stop: a step's
  // result is read once its output is, and the group's verdict read then is weighed by when it happened (art-daddy/backlog#591).
  // The failing step's output is held open past the memory stop by a process it started, so its result is read after it.
  #[test]
  fn a_step_that_failed_before_the_group_was_stopped_reports_its_own_failure() {
    let (failing, touching) = (folder("fail-held-open"), folder("touch 400"));
    let pipes = failing.path().join("artdaddy-group-qa-pipes");
    std::fs::create_dir(&pipes).unwrap();
    std::fs::write(pipes.join("plan.txt"), "hold").unwrap();
    let shared = group(&member("first-cause", failing.path(), None), RenderLimits { resident: 300 * MIB, commit: 8 * 1024 * MIB as usize });
    let heard = Arc::new(Heard::default());
    let (exits, ended) = mpsc::channel();
    let registry: Registry = Arc::default();
    let workspace = Workspace::new(20_000_000_000);
    shared.spawn(&std::env::current_exe().unwrap(), &member("first-cause", failing.path(), None), 1, heard.observer(1, exits.clone()),
      registry.clone(), workspace.clone()).unwrap();
    let first = Watched::of(&shared, 1);
    let until = Instant::now() + Duration::from_secs(20);
    while first.alive() {
      assert!(Instant::now() < until, "the failing step never ended");
      std::thread::sleep(Duration::from_millis(10));
    }
    heard.wait_for(1, "holding");
    assert_eq!(heard.code(1), None, "the failing step was reported before its output was read");
    // Then a step that alone passes the group's limit: the group is stopped for memory.
    shared.spawn(&std::env::current_exe().unwrap(), &member("first-cause", touching.path(), None), 2, heard.observer(2, exits),
      registry.clone(), workspace).unwrap();
    assert_eq!(ended.recv_timeout(Duration::from_secs(20)).expect("the group was never stopped for memory"), 2);
    assert!(heard.said(2).contains("native render failed: render resident memory budget exceeded"), "{}", heard.said(2));
    std::fs::write(pipes.join("release"), b"").unwrap();
    assert_eq!(ended.recv_timeout(Duration::from_secs(25)).expect("the failing step was never reported"), 1);
    assert_eq!(heard.code(1), Some(-1));
    let said = heard.said(1);
    let reported = said.lines().find(|line| line.starts_with("native render failed: ")).unwrap_or_default();
    assert!(reported.starts_with("native render failed: worker exited with"),
      "the group's later stop was reported instead of the step's own failure: {reported:?}");
  }

  // Cancel reaches every step of the group through any one of them (the supervisor kills each by its process), and leaves
  // nothing: no process, no capture, no part.
  #[test]
  fn cancelling_one_step_stops_every_step_and_leaves_nothing() {
    let scratch = folder("hold");
    let shared = group(&member("one-cancel", scratch.path(), None), RenderLimits { resident: 8 * 1024 * MIB, commit: 8 * 1024 * MIB as usize });
    let heard = Arc::new(Heard::default());
    let (exits, ended) = mpsc::channel();
    let registry: Registry = Arc::default();
    let workspace = Workspace::new(20_000_000_000);
    let (mut pids, mut watched) = (Vec::new(), Vec::new());
    for (step, part) in [(1, "seg1.nut"), (2, "seg2.nut")] {
      let mut spec = member("one-cancel", scratch.path(), Some(part));
      spec.meta["_native_scratch_capture"] = serde_json::json!({ "path": scratch.path().join(part), "used": 0, "limit": 1_000_000 });
      pids.push(shared.spawn(&std::env::current_exe().unwrap(), &spec, step, heard.observer(step, exits.clone()), registry.clone(),
        workspace.clone()).unwrap());
      watched.push(Watched::of(&shared, step));
    }
    std::thread::sleep(Duration::from_millis(300));
    assert!(watched.iter().all(Watched::alive));
    assert!(super::super::cancel(&registry, "one-cancel", pids[0]));
    let mut ended_steps = (0..2).map(|_| ended.recv_timeout(Duration::from_secs(10)).expect("a step outlived the cancel")).collect::<Vec<_>>();
    ended_steps.sort();
    assert_eq!(ended_steps, [1, 2]);
    assert!(!watched.iter().any(Watched::alive), "a step outlived the cancel");
    // Each step reports the cancel that ended it, not the kill the cancel gave it (art-daddy/backlog#591).
    for step in [1, 2] {
      assert!(heard.said(step).contains("native render failed: streaming render was cancelled"), "step {step}: {}", heard.said(step));
    }
    let left = std::fs::read_dir(scratch.path()).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect::<Vec<_>>();
    assert_eq!(left, ["plan.txt"], "the cancelled steps left files behind");
    assert!(registry.lock().unwrap().is_empty());
    assert!(!super::super::cancel(&registry, "one-cancel", pids[1]));
  }

  // The export's own file is written by its last step alone, under `spawn_single`'s final-output contract: a group refuses that
  // step, and starts and writes nothing for it.
  #[test]
  fn a_group_refuses_the_step_that_writes_the_exports_file() {
    let scratch = folder("hold");
    let mut spec = member("one-final", scratch.path(), Some("out.mp4"));
    let shared = group(&spec, RenderLimits { resident: 8 * 1024 * MIB, commit: 8 * 1024 * MIB as usize });
    spec.meta["_native_final_stage"] = serde_json::json!(scratch.path().join("out.mp4"));
    let registry: Registry = Arc::default();
    let refused = shared.spawn(&std::env::current_exe().unwrap(), &spec, 1, Arc::new(|_| {}), registry.clone(),
      Workspace::new(20_000_000_000));
    assert!(refused.as_ref().is_err_and(|error| error.contains("cannot run beside others")), "{refused:?}");
    assert!(registry.lock().unwrap().is_empty(), "a process was started");
    assert_eq!(std::fs::read_dir(scratch.path()).unwrap().count(), 1, "something was written beside the plan");
  }

  // Two steps print on the job's one output at once: every piece the page gets is led by its step and holds whole lines, so
  // the page can always tell whose progress it reads, however the reads were cut.
  #[test]
  fn progress_reaches_the_page_in_whole_lines_led_by_its_step() {
    struct Pieces(Vec<&'static [u8]>);
    impl Read for Pieces {
      fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.0.is_empty() { return Ok(0); }
        let piece = self.0.remove(0);
        buffer[..piece.len()].copy_from_slice(piece);
        Ok(piece.len())
      }
    }
    let said = Arc::new(Mutex::new(Vec::new()));
    let (progress, diagnostics) = (said.clone(), Arc::new(Mutex::new(String::new())));
    let errors = diagnostics.clone();
    let observer: Observer = Arc::new(move |event| match event {
      ProcEvent::Stdout(text) => progress.lock().unwrap().push(text),
      ProcEvent::Stderr(text) => errors.lock().unwrap().push_str(&text),
      ProcEvent::Exit(_) => {}
    });
    let stream = Pieces(vec![b"frame=1", b"2\nout_time_us=40", b"0000\nprogress=continue\nfr", b"ame=13\n", b"out_time_us=4"]);
    let control = Arc::new(Control::with_limits(None, None, RenderLimits { resident: 8 * 1024 * MIB, commit: 8 * 1024 * MIB as usize }).unwrap());
    join(forward(stream, observer, control, Arc::new(|| panic!("nothing failed")), 3, true, true)).unwrap();
    let pieces = said.lock().unwrap().clone();
    assert_eq!(pieces, ["artdaddy_step=3\nframe=12\n", "artdaddy_step=3\nout_time_us=400000\nprogress=continue\n",
      "artdaddy_step=3\nframe=13\n", "artdaddy_step=3\nout_time_us=4\n"]);
    assert_eq!(diagnostics.lock().unwrap().as_str(), "frame=12\nout_time_us=400000\nprogress=continue\nframe=13\nout_time_us=4\n");
  }

  // Every engine that starts a memory watch starts the sampler beside it (activity.rs holds stream.rs to the rule; this
  // engine lives in its own file).
  #[test]
  fn the_group_starts_the_sampler_beside_its_memory_watch() {
    let source = include_str!("group.rs");
    let production = &source[..source.find("\nmod tests {").expect("the tests follow the engine")];
    let lines = production.lines().collect::<Vec<_>>();
    let watches = lines.iter().enumerate().filter(|(_, line)| line.trim() == "control.watch();").map(|(index, _)| {
      let next = lines[index + 1..].iter().find(|line| !line.trim().is_empty()).copied().unwrap_or("");
      assert!(next.contains("activity::start("), "line {}: the memory watch is not followed by the sampler: {next:?}", index + 1);
    }).count();
    assert_eq!(watches, 1);
  }

  /// The app's own door, minus the shell: the bundled ffmpeg for every step (its file named, so a launch hashes it once and
  /// each step checks its stamp, as `ShellSpawner` does), a group for the steps that run at once. Each step that runs at once is
  /// watched from its start.
  #[derive(Default)]
  struct Bundled { registry: Registry, members: Mutex<Vec<(usize, Watched)>> }

  impl Spawner for Bundled {
    fn identity(&self, _: &str) -> Result<ArtifactIdentity, String> { artifact_identity(&ffmpeg()) }
    fn worker_file(&self, _: &str) -> Option<std::path::PathBuf> { Some(ffmpeg()) }
    fn spawn(&self, spec: &JobSpec, on_event: Observer, workspace: Arc<Workspace>) -> Result<u32, String> {
      super::super::spawn_single(&ffmpeg(), spec, on_event, self.registry.clone(), workspace)
    }
    fn open_group(&self, spec: &JobSpec, on_event: Observer) -> Result<Option<StepGroup>, String> {
      Group::open(spec, on_event).map(|group| Some(StepGroup(group)))
    }
    fn spawn_member(&self, spec: &JobSpec, step: usize, on_event: Observer, workspace: Arc<Workspace>, group: Option<&StepGroup>)
      -> Result<u32, String> {
      let group = group.ok_or("no shared control")?;
      let pid = group.0.spawn(&ffmpeg(), spec, step, on_event, self.registry.clone(), workspace)?;
      self.members.lock().unwrap().push((step, Watched::of(&group.0, step)));
      Ok(pid)
    }
    fn kill(&self, id: &str, pid: u32) { let _ = super::super::cancel(&self.registry, id, pid); }
  }

  /// A real export of segments and a join, through the supervisor and the bundled ffmpeg: each segment is a test pattern
  /// (`PATTERNS`, in order) of its own length in seconds, read at its own pace (`-re`), so it takes that long, through its own
  /// filter; the join copies them into the staging file. `parallel` asks for the segments two at once. Returns the supervisor, the
  /// spawner, the job's id, the staging file, the scratch, every notice and the job's end.
  struct RealRun { jobs: Supervisor, spawner: Arc<Bundled>, id: String, stage: std::path::PathBuf, destination: std::path::PathBuf,
    scratch: std::path::PathBuf, notices: Arc<Mutex<Vec<(Instant, String)>>>, ended: mpsc::Receiver<JobView>, _dir: tempfile::TempDir }

  const PATTERNS: [&str; 3] = ["testsrc2", "testsrc", "rgbtestsrc"];

  /// Two segments of `seconds` each, the second through `second_filter`.
  fn real_run(name: &str, seconds: &str, second_filter: &str, parallel: bool) -> RealRun {
    real_segments(name, &[(seconds, "null"), (seconds, second_filter)], parallel)
  }

  fn real_segments(name: &str, segments: &[(&str, &str)], parallel: bool) -> RealRun {
    let coded = segments.iter().map(|(seconds, filter)| (*seconds, *filter, "ffv1")).collect::<Vec<_>>();
    real_coded_segments(name, &coded, parallel)
  }

  /// `real_segments`, each segment encoded by the video encoder named with it.
  fn real_coded_segments(name: &str, segments: &[(&str, &str, &str)], parallel: bool) -> RealRun {
    let dir = tempfile::tempdir().unwrap();
    let spawner = Arc::new(Bundled::default());
    let notices = Arc::new(Mutex::new(Vec::new()));
    let (sender, ended) = mpsc::channel();
    let heard = notices.clone();
    let jobs = Supervisor::new(spawner.clone(), Arc::new(move |notice| match notice {
      Notice::Stdout { chunk, .. } => heard.lock().unwrap().push((Instant::now(), chunk)),
      Notice::Changed(view) if view.state == JobState::Exited => { let _ = sender.send(view); }
      Notice::Changed(_) => {}
    })).with_export_work_root(dir.path().join("work")).unwrap().with_export_root(dir.path().join("journal")).unwrap();
    let stage = dir.path().join(format!("{name}.partial"));
    let destination = dir.path().join(format!("{name}.nut"));
    jobs.prepare_delivery(name.into(), "real-project".into(), stage.to_string_lossy().into(), destination.to_string_lossy().into(),
      DeliverySource::Render { paths: Vec::new() }).unwrap();
    let parts = segments.iter().enumerate().map(|(index, (seconds, _, _))| format!("file 'seg{index}.nut'\nduration {seconds}\n"))
      .collect::<String>();
    let scratch = std::path::PathBuf::from(jobs.stage_render_scratch(name, vec![RenderScratchFile { name: "segments.ffconcat".into(),
      content: format!("ffconcat version 1.0\n{parts}") }], vec![]).unwrap());
    let segment = |index: usize, seconds: &str, filter: &str, video: &str| strings(&["-y", "-nostdin", "-v", "error", "-progress",
      "pipe:1", "-re", "-f", "lavfi", "-i", &format!("{}=s=320x180:r=30:d={seconds}", PATTERNS[index]), "-vf", filter, "-c:v", video,
      "-pix_fmt", "yuv420p", "-f", "nut", &format!("seg{index}.nut")]);
    let staged = stage.to_string_lossy().into_owned();
    let mut commands = segments.iter().enumerate().map(|(index, (seconds, filter, video))| segment(index, seconds, filter, video))
      .collect::<Vec<_>>();
    commands.push(strings(&["-y", "-nostdin", "-v", "error", "-f", "concat", "-safe", "1", "-i", "segments.ffconcat", "-map", "0:v:0",
      "-c", "copy", "-f", "nut", &staged]));
    let args = commands.remove(0);
    let mut spec = JobSpec { id: name.into(), lane: "export".into(), program: "ffmpeg".into(), args, steps: commands,
      cwd: Some(scratch.to_string_lossy().into_owned()), meta: serde_json::json!({ "kind": "export", "pcFloor": false }) };
    if parallel { spec.meta["renderParallel"] = serde_json::json!({ "width": 2, "independent": [0, segments.len() - 1] }); }
    jobs.submit(spec).unwrap();
    RealRun { jobs, spawner, id: name.into(), stage, destination, scratch, notices, ended, _dir: dir }
  }

  fn frames(path: &Path) -> Vec<u8> {
    let decoded = std::process::Command::new(ffmpeg()).args(["-v", "error", "-i"]).arg(path)
      .args(["-map", "0:v:0", "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]).output().unwrap();
    assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));
    decoded.stdout
  }

  /// When the page first heard from step `step`, and when it heard it end.
  fn heard_span(notices: &[(Instant, String)], step: usize) -> (Instant, Instant) {
    let lead = format!("artdaddy_step={step}\n");
    let pieces = notices.iter().filter(|(_, chunk)| chunk.starts_with(&lead) && chunk.len() > lead.len()).collect::<Vec<_>>();
    let first = pieces.first().unwrap_or_else(|| panic!("step {step} never reported progress")).0;
    let end = pieces.iter().find(|(_, chunk)| chunk.contains("progress=end")).unwrap_or_else(|| panic!("step {step} never ended")).0;
    (first, end)
  }

  // The real run small enough for every test pass (the captured L10 export is replayed by hand, see the pull request): the same
  // two-segment export run one step at a time and with its two segments at once. At once, each segment's progress is heard while
  // the other runs, and the delivered file is the one-at-a-time export's, frame for frame; it is then verified and published as
  // any export.
  #[test]
  fn a_real_export_runs_its_two_segments_at_once_and_delivers_the_same_frames() {
    let one_at_a_time = real_run("real-sequence", "3", "null", false);
    let sequence = one_at_a_time.ended.recv_timeout(Duration::from_secs(60)).expect("the one-at-a-time export ended");
    assert_eq!(sequence.code, Some(0), "{}{}", sequence.stderr_head, sequence.stderr_tail);
    let expected = frames(&one_at_a_time.stage);
    assert_eq!(expected.len(), 320 * 180 * 3 / 2 * 180);

    let started = Instant::now();
    let at_once = real_run("real-parallel", "3", "null", true);
    let parallel = at_once.ended.recv_timeout(Duration::from_secs(60)).expect("the export with steps at once ended");
    let took = started.elapsed();
    assert_eq!(parallel.code, Some(0), "{}{}", parallel.stderr_head, parallel.stderr_tail);
    assert!(!parallel.killed);
    let notices = at_once.notices.lock().unwrap().clone();
    let (zero, one) = (heard_span(&notices, 0), heard_span(&notices, 1));
    assert!(one.0 < zero.1 && zero.0 < one.1, "the two segments never ran at the same time");
    assert_eq!(at_once.spawner.members.lock().unwrap().iter().map(|(step, _)| *step).collect::<Vec<_>>(), [0, 1]);
    assert!(!at_once.spawner.members.lock().unwrap().iter().any(|(_, watched)| watched.alive()));
    assert!(frames(&at_once.stage) == expected, "the export with its segments at once delivered other frames");
    println!("real two-segment export: one at a time {:?} wall per segment 3 s; at once {took:?} (segment 0 {:?}..{:?}, segment 1 {:?}..{:?} after the start)",
      sequence.ended_at.zip(sequence.started_at).map(|(end, start)| end - start), zero.0 - started, zero.1 - started, one.0 - started, one.1 - started);
    at_once.jobs.verify_delivery(&at_once.id).unwrap();
    at_once.jobs.publish_delivery(&at_once.id).unwrap();
    assert!(frames(&at_once.destination) == expected);
  }

  // Cancel while both segments run: both processes end, the job reads cancelled only once they have, and once the export is
  // retired nothing of it is left (no part, no capture, no scratch, no staging file, no destination).
  #[test]
  fn cancelling_a_real_export_kills_both_segments_and_leaves_nothing() {
    let run = real_run("real-cancel", "10", "null", true);
    let until = Instant::now() + Duration::from_secs(20);
    let progressed = |step: usize| {
      let lead = format!("artdaddy_step={step}\n");
      run.notices.lock().unwrap().iter().any(|(_, chunk)| chunk.starts_with(&lead) && chunk.len() > lead.len())
    };
    while !(progressed(0) && progressed(1)) {
      assert!(Instant::now() < until, "the two segments never both ran");
      std::thread::sleep(Duration::from_millis(20));
    }
    let alive = || run.spawner.members.lock().unwrap().iter().filter(|(_, watched)| watched.alive()).count();
    assert_eq!(alive(), 2);
    let cancelled = Instant::now();
    assert!(run.jobs.kill(&run.id));
    let job = run.ended.recv_timeout(Duration::from_secs(10)).expect("the cancelled export ended");
    assert!(cancelled.elapsed() < Duration::from_secs(8));
    assert!(job.killed);
    assert_eq!(alive(), 0, "a segment outlived the cancel");
    let left = std::fs::read_dir(&run.scratch).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect::<Vec<_>>();
    assert_eq!(left, ["segments.ffconcat"], "the cancelled segments left files in the scratch");
    assert!(run.jobs.complete_delivery(&run.id).unwrap());
    assert!(!run.scratch.exists() && !run.stage.exists() && !run.destination.exists());
  }

  // A segment that fails stops the one running beside it at once, the join never runs and the export fails on that segment.
  #[test]
  fn a_real_segment_that_fails_stops_the_other_at_once() {
    let run = real_run("real-failure", "10", "nosuchfilter", true);
    let job = run.ended.recv_timeout(Duration::from_secs(20)).expect("the failed export ended");
    let ended = Instant::now();
    let started = run.notices.lock().unwrap().iter().find(|(_, chunk)| chunk.starts_with("artdaddy_step=0\n")).expect("segment 0 started").0;
    assert!(ended - started < Duration::from_secs(8), "the other segment ran to its own end");
    assert_ne!(job.code, Some(0));
    assert!(!job.killed);
    let stderr = format!("{}{}", job.stderr_head, job.stderr_tail);
    assert!(stderr.contains("render step 2 of 3 failed"), "{stderr}");
    assert!(!run.spawner.members.lock().unwrap().iter().any(|(_, watched)| watched.alive()), "a segment outlived the export");
    assert!(!run.stage.exists() || std::fs::metadata(&run.stage).unwrap().len() == 0, "the join ran");
    let left = std::fs::read_dir(&run.scratch).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect::<Vec<_>>();
    assert_eq!(left, ["segments.ffconcat"]);
  }

  /// The app process's last word on how an export worker ended in a job's output, as the page reads it (nativeDiagnostics.ts).
  fn last_encoder_word(stderr: &str) -> serde_json::Value {
    let said = stderr.lines().filter_map(|line| line.split_once("native render encoder: ").map(|(_, json)| json)).last()
      .unwrap_or_else(|| panic!("no encoder line in: {stderr}"));
    serde_json::from_str(said).unwrap_or_else(|error| panic!("{error}: {said}"))
  }

  // A segment encodes on the graphics chip, so a segment that fails on the chip's encoder is the chip's failure: its step says how it
  // ended and that it ran a chip's encoder (never which: the line can reach the failure's report), and its word is the last the page
  // reads, the other segment's being stopped for it. The join that copies the segments ran no chip's encoder. The segment's encoder
  // here is one ffmpeg does not have, named as a chip's is, so it fails at once on any PC (review 187-b, the step-11 merge).
  #[test]
  fn a_segment_that_fails_on_a_chips_encoder_says_so_and_its_word_is_the_last() {
    let run = real_coded_segments("real-chip-segment", &[("10", "null", "ffv1"), ("10", "null", "nonexistent_videotoolbox")], true);
    let job = run.ended.recv_timeout(Duration::from_secs(20)).expect("the failed export ended");
    assert_ne!(job.code, Some(0));
    let stderr = format!("{}{}", job.stderr_head, job.stderr_tail);
    assert!(stderr.contains("render step 2 of 3 failed") && stderr.contains("nonexistent_videotoolbox"), "{stderr}");
    let said = last_encoder_word(&stderr);
    assert_eq!((said["final"].clone(), said["chip"].clone(), said["ended"].clone()),
      (serde_json::json!(false), serde_json::json!(true), serde_json::json!("failed")), "{stderr}");
    for line in stderr.lines().filter(|line| line.contains("native render encoder: ")) {
      assert!(!line.contains("videotoolbox") && !line.contains("ffv1"), "the line names an encoder: {line}");
    }

    // The same export whose segments pass: every segment says it ran no chip's encoder here (ffv1), and the join's word is the last.
    let passed = real_segments("real-plain-segments", &[("1", "null"), ("1", "null")], true);
    let job = passed.ended.recv_timeout(Duration::from_secs(60)).expect("the export ended");
    let stderr = format!("{}{}", job.stderr_head, job.stderr_tail);
    assert_eq!(job.code, Some(0), "{stderr}");
    let said = last_encoder_word(&stderr);
    assert_eq!((said["final"].clone(), said["chip"].clone(), said["ended"].clone()),
      (serde_json::json!(true), serde_json::json!(false), serde_json::json!("completed")), "{stderr}");
  }

  /// What the walk held by `a_capture_installed_while_the_next_segment_is_admitted_does_not_fail_the_export` saw.
  #[derive(Clone, Copy, Default)]
  struct HeldWalk { held: bool, third_already_there: bool, installed_while_held: bool }

  // art-daddy/backlog#474 P3, review round 2, finding 1. Three segments, two at once: when the first of segments 0 and 1 ends, the
  // third is admitted while the other still runs, and its admission measures the scratch (the export workspace, the room left in
  // the scratch, its capture's start), each walk listing the scratch's entries and then measuring each one. The first walk to list
  // the running segment's capture (its `.tmp*` file) once the other's part is installed is held between the two until the running
  // segment has ended and its capture has been installed under its own name, then let go: the name it listed is gone. That is one
  // of the export's own captures settling, not a part or an input going missing, so the export goes on and is delivered whole.
  #[test]
  fn a_capture_installed_while_the_next_segment_is_admitted_does_not_fail_the_export() {
    let name = "real-settle";
    let seen = Arc::new(Mutex::new(HeldWalk::default()));
    let watch = seen.clone();
    let _hook = super::super::super::ScratchWalkHookGuard::install(Arc::new(move |listed: &Path| {
      let Some(scratch) = listed.parent() else { return };
      let ours = scratch.file_name().is_some_and(|folder| folder.to_string_lossy().starts_with(&format!("render-{name}-")));
      if !ours || !listed.file_name().is_some_and(|file| file.to_string_lossy().starts_with(".tmp")) { return; }
      let installed = |part: &str| scratch.join(part).exists();
      {
        let mut seen = watch.lock().unwrap();
        if seen.held || installed("seg0.nut") == installed("seg1.nut") { return; }
        seen.held = true;
        seen.third_already_there = installed("seg2.nut");
      }
      let until = Instant::now() + Duration::from_secs(30);
      while !(installed("seg0.nut") && installed("seg1.nut")) && Instant::now() < until { std::thread::sleep(Duration::from_millis(10)); }
      watch.lock().unwrap().installed_while_held = installed("seg0.nut") && installed("seg1.nut");
    }));
    let run = real_segments(name, &[("1", "null"), ("3", "null"), ("1", "null")], true);
    let job = run.ended.recv_timeout(Duration::from_secs(60)).expect("the export ended");
    let seen = *seen.lock().unwrap();
    assert!(seen.held, "no walk listed a running segment's capture once the other segment's part was installed");
    assert!(!seen.third_already_there, "the held walk was not the third segment's admission");
    assert!(seen.installed_while_held, "the running segment's capture was not installed while the walk was held");
    assert_eq!(job.code, Some(0), "the export failed: {}{}", job.stderr_head, job.stderr_tail);
    assert!(!job.killed);
    let members = run.spawner.members.lock().unwrap();
    assert_eq!(members.iter().map(|(step, _)| *step).collect::<Vec<_>>(), [0, 1, 2]);
    assert!(!members.iter().any(|(_, watched)| watched.alive()), "a segment outlived the export");
    drop(members);
    // Delivered whole: the file holds every picture of the three segments, in order.
    let parts = (0..3).flat_map(|index| frames(&run.scratch.join(format!("seg{index}.nut")))).collect::<Vec<_>>();
    assert_eq!(parts.len(), 320 * 180 * 3 / 2 * 30 * 5);
    run.jobs.verify_delivery(&run.id).unwrap();
    run.jobs.publish_delivery(&run.id).unwrap();
    assert!(frames(&run.destination) == parts, "the delivered file is not the three segments joined");
    assert!(run.jobs.complete_delivery(&run.id).unwrap());
    assert!(!run.scratch.exists() && !run.stage.exists());
  }
}
