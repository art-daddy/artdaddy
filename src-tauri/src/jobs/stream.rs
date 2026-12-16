use super::{JobSpec, ProcEvent};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use shared_child::SharedChild;

mod pipe;
mod output;
mod activity;

pub(super) type StartGuard = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;
pub(super) type Registry = Arc<Mutex<HashMap<(String, u32), Arc<Control>>>>;
type Observer = Arc<dyn Fn(ProcEvent) + Send + Sync>;

struct ManifestScratch {
  owned: Option<(tempfile::TempDir, super::workspace::Charge)>,
}

impl ManifestScratch {
  fn open(cwd: &Path, workspace: &Arc<super::Workspace>, key: &str, entries: u64) -> Result<Self, String> {
    let usage = super::measured_scratch_usage(cwd, Path::new(""))?;
    workspace.account_allocated(key, usage)?;
    let charge = workspace.reserve_in(key, 0, entries, usage.volume)?;
    let directory = tempfile::Builder::new().prefix("native-stream-").tempdir_in(cwd).map_err(|error| error.to_string())?;
    let scratch = Self { owned: Some((directory, charge)) };
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      if let Err(error) = std::fs::set_permissions(scratch.path(), std::fs::Permissions::from_mode(0o700)) {
        return Err(scratch.cleanup_error(error.to_string()));
      }
    }
    Ok(scratch)
  }

  fn path(&self) -> &Path { self.owned.as_ref().expect("live streaming scratch owner").0.path() }

  fn admit_manifest(&mut self, bytes: u64) -> Result<(), String> {
    self.owned.as_mut().expect("live streaming scratch owner").1.grow(bytes)
  }

  fn close(mut self) -> Result<(), String> {
    let (directory, charge) = self.owned.take().expect("live streaming scratch owner");
    match directory.close() {
      Ok(()) => { drop(charge); Ok(()) }
      Err(error) => {
        charge.retain();
        Err(format!("native streaming scratch cleanup failed; workspace reservation retained: {error}"))
      }
    }
  }

  fn cleanup_error(self, primary: String) -> String {
    match self.close() {
      Ok(()) => primary,
      Err(cleanup) => format!("{primary}\n{cleanup}"),
    }
  }

  fn retain(&mut self) {
    if let Some((directory, charge)) = self.owned.take() {
      directory.keep();
      charge.retain();
    }
  }
}

impl Drop for ManifestScratch {
  fn drop(&mut self) {
    if self.owned.is_some() {
      self.retain();
      log::warn!("native streaming scratch abandoned before confirmed settlement; files and workspace reservation retained");
    }
  }
}

fn with_cleanup(primary: Result<(), String>, cleanup: Result<(), String>) -> Result<(), String> {
  match (primary, cleanup) {
    (Err(primary), Err(cleanup)) => Err(format!("{primary}\n{cleanup}")),
    (Err(primary), Ok(())) => Err(primary),
    (Ok(()), cleanup) => cleanup,
  }
}

/// What a failure says about why a streamed render stopped (art-daddy/backlog#591). A worker's own end, a limit or the
/// deadline is a cause; what the app's own copying and reading saw of a failure elsewhere (a closed pipe, a read error) is a
/// symptom; what the app's stop did to the other workers is a knock-on. The failure reported is the earliest of the strongest
/// kind, never the first in the order the results happen to be read.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum Weight { Cause, Symptom, KnockOn }

#[derive(Clone, Debug)]
struct Failure {
  weight: Weight,
  /// When the app saw it: for a worker, when its end was observed.
  at: Instant,
  text: String,
}

impl Failure {
  fn new(weight: Weight, text: impl Into<String>) -> Self { Self { weight, at: Instant::now(), text: text.into() } }

  fn prefixed(mut self, prefix: &str) -> Self {
    self.text.insert_str(0, prefix);
    self
  }

  /// The worker's own last words, so the failure says what the worker said when it ended.
  fn with_tail(mut self, tail: &SharedTail) -> Self {
    let summary = tail.lock().unwrap_or_else(|error| error.into_inner()).summary();
    if !summary.is_empty() {
      self.text.push_str("; stderr: ");
      self.text.push_str(&summary);
    }
    self
  }
}

/// A thread that panicked: the app's own failure, so a cause.
impl From<&str> for Failure {
  fn from(text: &str) -> Self { Self::new(Weight::Cause, text) }
}

/// The failure of several to report: the strongest kind first, then the earliest; of two the same, the first listed.
fn earliest(results: impl IntoIterator<Item = Result<(), Failure>>) -> Result<(), Failure> {
  match results.into_iter().filter_map(Result::err).min_by_key(|failure| (failure.weight, failure.at)) {
    Some(failure) => Err(failure),
    None => Ok(()),
  }
}

fn first_cause(results: impl IntoIterator<Item = Result<(), Failure>>) -> Result<(), String> {
  earliest(results).map_err(|failure| failure.text)
}

// ffmpeg follows the line that says what went wrong with a line from each of its tasks as it ends, seven in all when a muxer
// fails (a_workers_last_words_keep_the_line_that_says_what_went_wrong), and the page reads the reason from these lines.
const TAIL_LINES: usize = 10;
const TAIL_LINE_CHARS: usize = 180;
const TAIL_CHARS: usize = 900;
const TAIL_PARTIAL_BYTES: usize = 1024;

/// The last lines a worker wrote to its error stream, its `-progress` lines left out: what is told with its failure.
#[derive(Default)]
struct Tail {
  lines: VecDeque<String>,
  partial: String,
}

type SharedTail = Arc<Mutex<Tail>>;

impl Tail {
  fn push(&mut self, text: &str, end: bool) {
    let mut rest = text;
    while let Some(index) = rest.find(|character: char| character == '\n' || character == '\r') {
      self.append(&rest[..index]);
      let line = std::mem::take(&mut self.partial);
      self.keep(&line);
      rest = &rest[index + 1..];
    }
    self.append(rest);
    if end {
      let line = std::mem::take(&mut self.partial);
      self.keep(&line);
    }
  }

  /// A line is told by its start, so of a very long one only the start is held.
  fn append(&mut self, text: &str) {
    let mut room = TAIL_PARTIAL_BYTES.saturating_sub(self.partial.len()).min(text.len());
    while !text.is_char_boundary(room) { room -= 1; }
    self.partial.push_str(&text[..room]);
  }

  fn keep(&mut self, line: &str) {
    let line = line.trim();
    if line.is_empty() || is_progress(line) { return; }
    let mut kept = line.chars().take(TAIL_LINE_CHARS).collect::<String>();
    if kept.len() < line.len() { kept.push_str("..."); }
    if self.lines.len() == TAIL_LINES { self.lines.pop_front(); }
    self.lines.push_back(kept);
  }

  fn summary(&self) -> String {
    let joined = self.lines.iter().map(String::as_str).collect::<Vec<_>>().join(" | ");
    let count = joined.chars().count();
    if count <= TAIL_CHARS { return joined; }
    format!("...{}", joined.chars().skip(count - (TAIL_CHARS - 3)).collect::<String>())
  }
}

/// A line of ffmpeg's `-progress` report (`key=value`: a one-word key, a value with no space but the padding ffmpeg puts
/// before some numbers, as in `bitrate=  12.3kbits/s`), not something the worker said.
fn is_progress(line: &str) -> bool {
  line.split_once('=').is_some_and(|(key, value)| !key.is_empty() &&
    key.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_') && !value.trim().chars().any(char::is_whitespace))
}

/// The exit code the app ends a Windows worker with ("STOP"), so its end is told apart from the worker's own.
#[cfg(windows)]
const STOPPED_BY_APP: u32 = 0x5354_4F50;

/// Whether a worker the app set out to end ended the way the app ends it; a worker that ended by itself first keeps its own
/// end (on Unix a SIGKILL from elsewhere in that moment reads as the app's).
fn ended_by_app(status: &std::process::ExitStatus) -> bool {
  #[cfg(windows)]
  { status.code() == Some(STOPPED_BY_APP as i32) }
  #[cfg(unix)]
  { use std::os::unix::process::ExitStatusExt; status.signal() == Some(libc::SIGKILL) }
  #[cfg(not(any(windows, unix)))]
  { let _ = status; false }
}

#[cfg(windows)]
fn end_marked(child: &SharedChild) -> std::io::Result<()> {
  use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
  use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
  // The worker's own handle is still open here, so its id names it and no other process.
  let process = unsafe { OpenProcess(PROCESS_TERMINATE, 0, child.id()) };
  if process.is_null() { return child.kill(); }
  let process = unsafe { OwnedHandle::from_raw_handle(process) };
  if unsafe { TerminateProcess(process.as_raw_handle(), STOPPED_BY_APP) } == 0 {
    let error = std::io::Error::last_os_error();
    // A worker that has already ended refuses, and its own end stands.
    return if matches!(child.try_wait(), Ok(Some(_))) { Ok(()) } else { Err(error) };
  }
  Ok(())
}

#[cfg(not(windows))]
fn end_marked(child: &SharedChild) -> std::io::Result<()> { child.kill() }

struct FinalOutput {
  path: std::path::PathBuf,
  key: String,
  limit: u64,
  workspace: Arc<super::Workspace>,
  charge: Option<super::workspace::Charge>,
  output_limit: Option<output::OutputLimit>,
}

impl FinalOutput {
  fn open(spec: &JobSpec, args: &mut Vec<String>, workspace: Arc<super::Workspace>) -> Result<Option<Self>, String> {
    let Some(path) = spec.meta.get("_native_final_stage") else { return Ok(None) };
    let path = path.as_str().ok_or("native pending output has no stage path")?;
    let output = args.last().ok_or("native pending output command has no target")?;
    if Path::new(output).canonicalize().map_err(|error| error.to_string())? !=
      Path::new(path).canonicalize().map_err(|error| error.to_string())? {
      return Err("native pending output does not target its admitted stage".into());
    }
    let key = super::Supervisor::workspace_key(Path::new(path));
    workspace.account_allocated(&key, super::allocation::Inventory::for_file(Path::new(path))?)?;
    let (limit, charge) = workspace.reserve_output(&key)?;
    let mut reserved = Self { path: path.into(), key, limit, workspace, charge: Some(charge), output_limit: None };
    reserved.output_limit = Some(output::OutputLimit::open(Path::new(path), limit, args)?);
    let output_index = args.len() - 1;
    args.splice(output_index..output_index, ["-fs".into(), limit.to_string()]);
    Ok(Some(reserved))
  }

  fn finish(&mut self, producer_complete: bool) -> Result<(), String> {
    let boundary = match self.output_limit.take() {
      Some(mut limit) => limit.finish(producer_complete),
      None if self.charge.is_some() => Err("native output write limit is missing at settlement".into()),
      None => Ok(()),
    };
    let Some(charge) = self.charge.take() else { return Ok(()) };
    let measured = std::fs::symlink_metadata(&self.path).map_err(|error| error.to_string());
    let metadata = match measured {
      Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => metadata,
      Ok(_) => { charge.retain(); return Err("native pending output is not a regular file".into()); }
      Err(error) => { charge.retain(); return Err(error); }
    };
    let actual = metadata.len();
    let capped = actual >= self.limit;
    let discard = capped || !producer_complete || boundary.is_err();
    if discard {
      if let Err(error) = std::fs::remove_file(&self.path) {
        charge.retain();
        return Err(format!("native incomplete output could not be cleaned: {error}"));
      }
    }
    charge.retain();
    self.workspace.release(&self.key, self.limit.saturating_sub(if discard { 0 } else { actual }), u64::from(discard));
    self.workspace.settle_output_writer(&self.key);
    if discard { Err(format!("native output write boundary refused completion: {}",
      serde_json::json!({ "limit": self.limit, "observed": actual, "producer_complete": producer_complete,
        "sink_error": boundary.err(), "cleaned": true }))) }
    else { Ok(()) }
  }
}

impl Drop for FinalOutput {
  fn drop(&mut self) {
    if self.charge.is_some() {
      if let Err(error) = self.finish(false) { log::warn!("native final output abandoned before confirmed settlement: {error}"); }
    }
  }
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
enum WorkerRole { Single, PartitionProducer, ContinuousAudio, FinalEncoder }

#[derive(Clone)]
struct RegisteredWorker {
  child: Arc<SharedChild>,
  role: WorkerRole,
}

#[derive(serde::Serialize)]
struct ResidentWorker {
  pid: u32,
  role: WorkerRole,
  bytes: u64,
}

#[derive(Default)]
struct State {
  cancelled: bool,
  input_closed: bool,
  last_producer_started: bool,
  consumer_completed: bool,
  settled: bool,
  /// Why the deadline stopped the work, once it has.
  expiry: Option<Failure>,
  resource_failure: Option<Failure>,
  /// Why the app was asked to stop the work (a cancel), when the asking stopped it.
  stop_cause: Option<Failure>,
  /// The workers the app itself set out to end: an end like the app's is then the app's doing, not the worker's.
  stopped: HashSet<u32>,
  resident_peak: u64,
  resident_workers: Vec<ResidentWorker>,
  children: HashMap<u32, RegisteredWorker>,
  final_output: Option<FinalOutput>,
  /// The workers held still while the PC is short of memory. Absent: not held.
  held: Option<Held>,
  /// How many times the work has been held so far: a worker's start knows from it that a hold came and went while its
  /// sources were checked (`Control::spawn`).
  holds: u64,
  /// A held worker has ended (something else ended it: a held worker runs nothing): the export cannot go on without it. Set by
  /// the worker's own reaper under the same lock that takes it off the books, so the hold is never let go for want of seeing it.
  held_failed: bool,
}

/// An export held still at the PC's memory floor (art-daddy/backlog#600): each of its workers, frozen with its memory, its
/// pipes and its encoder session kept. No worker starts while the export is held (`Control::spawn` waits for it to go on).
/// Dropping a hold lets its worker go on from where it stopped.
struct Held {
  workers: HashMap<u32, super::budget::Frozen>,
  /// Whether a worker that could not be held again has been told of in the log yet, once a pause.
  warned: bool,
}

/// What the page reads on the job's output (src/timeline/exportTrace.ts): the export is held still because the PC is
/// short of memory, printed when it is held and again every `activity::MARK_EVERY` while it stays held, so the page
/// never takes the wait for a stall...
const PAUSED_MARK: &str = "artdaddy_paused=memory\n";
/// ...and the export goes on.
const RESUMED_MARK: &str = "artdaddy_resumed\n";

pub(super) struct Control {
  state: Mutex<State>,
  wake: pipe::Wake,
  budget: super::budget::Budget,
  /// When the job is stopped for running long, if ever: never for an export (see `execution_deadline`).
  deadline: Option<Instant>,
  settled: Condvar,
  /// Told when the work stops being held, and when it is stopped or settled: a worker's start that waits for a hold to end.
  released: Condvar,
  /// The memory the export's workers may keep resident between them (`budget::render_limits`); a test may lower it while the
  /// watch runs.
  resident_limit: AtomicU64,
  /// The memory the PC keeps for itself, looked at beside the export's own limits. Absent: not watched.
  floor: Option<Mutex<PcFloor>>,
  /// Run once the watch has let a held export go on: a test makes that moment last.
  #[cfg(test)]
  let_go: Mutex<Option<Box<dyn Fn() + Send>>>,
}

/// One export's watch over the PC's own memory.
struct PcFloor {
  watch: super::budget::FloorWatch,
  sample: Box<dyn Fn() -> Option<u64> + Send>,
  every: Duration,
  next: Instant,
}

impl PcFloor {
  /// One look when one is due, and what the watch makes of it.
  fn look(&mut self) -> Option<super::budget::Look> {
    let now = Instant::now();
    if now < self.next { return None; }
    self.next = now + self.every;
    let available = (self.sample)();
    Some(self.watch.look(available, now))
  }

  #[cfg(test)]
  fn floor(&self) -> u64 { self.watch.floor() }

  #[cfg(test)]
  fn holds(&self) -> bool { self.watch.holds() }
}

fn admitted_deadline(deadline_ms: Option<u64>) -> Result<Option<Instant>, String> {
  let Some(deadline_ms) = deadline_ms else { return Ok(None) };
  let remaining = deadline_ms.checked_sub(super::now_ms()).filter(|remaining| *remaining > 0)
    .ok_or("render execution deadline has already expired")?;
  Instant::now().checked_add(Duration::from_millis(remaining)).map(Some).ok_or_else(|| "render execution deadline overflow".into())
}

/// Whether the page asked for the PC floor (`pcFloor`, a remote switch the page reads): silence means on, as the
/// page's own default is, and only a real `false` turns it off.
fn pc_floor_enabled(spec: &JobSpec) -> bool {
  spec.meta.get("pcFloor").and_then(|value| value.as_bool()).unwrap_or(true)
}

/// Whether the work is held still at the PC's floor rather than stopped (art-daddy/backlog#600): an export is, as the page
/// tells the person it is held and a stopped export starts over from nothing, on a system that holds one (`budget::holds_on`:
/// Windows and Linux; a Mac export stops at its floor as before). Any other ffmpeg job is short, has an execution deadline the
/// hold would spend, and nothing on the page that says it is held: it stops as before.
fn holds_at_floor(spec: &JobSpec) -> bool { holds_at_floor_on(spec, std::env::consts::OS) }

/// `holds_at_floor` on the system `os` names (`std::env::consts::OS`).
fn holds_at_floor_on(spec: &JobSpec, os: &str) -> bool { spec.lane == super::EXPORT_LANE && super::budget::holds_on(os) }

impl Control {
  /// The limits come from the memory the PC can give right now (`budget::render_limits`): never below the fixed
  /// ones, higher on a PC with room.
  fn new(deadline_ms: Option<u64>, final_output: Option<FinalOutput>) -> Result<Self, String> {
    Self::with_limits(deadline_ms, final_output, super::budget::render_limits(super::resources::export_memory()))
  }

  fn with_limits(deadline_ms: Option<u64>, final_output: Option<FinalOutput>, limits: super::budget::RenderLimits) -> Result<Self, String> {
    let deadline = admitted_deadline(deadline_ms)?;
    Ok(Self { state: Mutex::new(State { final_output, ..State::default() }), wake: pipe::Wake::new().map_err(|error| error.to_string())?,
      budget: super::budget::Budget::new(limits.commit)?, deadline, settled: Condvar::new(), released: Condvar::new(),
      resident_limit: AtomicU64::new(limits.resident), floor: None, #[cfg(test)] let_go: Mutex::new(None) })
  }

  /// Watch the PC's memory with `watch`, looked at every `every` through `sample`.
  pub(super) fn with_floor_watch(mut self, watch: super::budget::FloorWatch, every: Duration, sample: impl Fn() -> Option<u64> + Send + 'static) -> Self {
    self.floor = Some(Mutex::new(PcFloor { watch, sample: Box::new(sample), every, next: Instant::now() + every }));
    self
  }

  /// Stop the work once the PC has stayed under a floor of `floor` bytes of available memory, looked at every `every`
  /// through `sample`.
  #[cfg(test)]
  fn with_floor_every(self, floor: u64, every: Duration, sample: impl Fn() -> Option<u64> + Send + 'static) -> Self {
    self.with_floor_watch(super::budget::FloorWatch::new(floor), every, sample)
  }

  /// Hold the work to the PC's own floor, read from the PC as it is now (`budget::pc_floor`): held still there when it
  /// `holds` (`holds_at_floor`), stopped otherwise. Not when the page switched it off, and not for a PC that does not say
  /// how much memory it has: nothing is invented.
  fn with_pc_floor(self, enabled: bool, holds: bool) -> Self {
    if !enabled { return self; }
    let (Some(total), Some(free)) = super::resources::memory_figures() else { return self };
    let floor = super::budget::pc_floor(total, free);
    let watch = if holds { super::budget::FloorWatch::holding(floor, super::budget::Hold::EXPORT) }
      else { super::budget::FloorWatch::new(floor) };
    self.with_floor_watch(watch, Duration::from_secs(1), || super::resources::memory_figures().1)
  }

  /// Every worker of the work, held still. Called with the state locked, so that no worker starts between the hold and
  /// the state saying the work is held. An error lets go of the workers held so far.
  fn hold(state: &State) -> Result<HashMap<u32, super::budget::Frozen>, String> {
    state.children.iter().map(|(pid, worker)| super::budget::Frozen::hold(&worker.child).map(|frozen| (*pid, frozen))).collect()
  }

  /// Start a worker of the work. Never while the work is held (art-daddy/backlog#600): the start waits for the work to go on,
  /// so no part of a held export runs, a worker's first step included. And `guard` (the export's source checks, which can block
  /// on a disk that stopped answering) runs on a thread of its own with no lock held (`checked`), so Cancel, Quit, the hold's
  /// watch and a worker's end never wait for it, and a stopped export ends without it; the work is checked again once it has
  /// passed, under the same lock the worker is started and registered with, and a hold that came and went while the sources
  /// were checked is waited out and the sources checked again.
  fn spawn(self: &Arc<Self>, executable: &Path, args: &[String], cwd: Option<&str>,
    input: bool, role: WorkerRole, guard: &StartGuard) -> Result<TrackedChild, String> {
    loop {
      let holds = self.unheld()?;
      self.checked(guard)?;
      let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
      self.startable(&state)?;
      if state.holds != holds { continue; }
      let mut command = Command::new(executable);
      command.args(args).stdin(if input { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped()).stderr(Stdio::piped());
      if let Some(cwd) = cwd { command.current_dir(cwd); }
      if let Some(output) = state.final_output.as_ref() {
        output.output_limit.as_ref().ok_or("native output write limit is missing")?.configure(&mut command);
      }
      #[cfg(windows)]
      {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
      }
      let child = Arc::new(self.budget.spawn(command)?);
      state.children.insert(child.id(), RegisteredWorker { child: child.clone(), role });
      return Ok(TrackedChild { child: Some(child), control: self.clone() });
    }
  }

  /// Waits until the work is not held, and says how many times it has been held so far. An error once no worker may start.
  fn unheld(&self) -> Result<u64, String> {
    let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    loop {
      self.startable(&state)?;
      if state.held.is_none() { return Ok(state.holds); }
      state = self.released.wait_timeout(state, Duration::from_millis(100)).unwrap_or_else(|error| error.into_inner()).0;
    }
  }

  /// `guard`'s answer, waited for only while a worker may still start: the check runs on a thread of its own, and once the work
  /// is stopped, settled, past its deadline or refused by its memory guard the start gives up at once, whatever the check is
  /// doing, so the work (and the export lane it holds) ends without it (art-daddy/artdaddy#197's review, round 2). An answer
  /// that comes after that is dropped: nothing starts from it.
  fn checked(self: &Arc<Self>, guard: &StartGuard) -> Result<(), String> {
    let (answer, answered) = std::sync::mpsc::sync_channel(1);
    let check = guard.clone();
    let control = Arc::downgrade(self);
    std::thread::Builder::new().name("export-source-check".into()).spawn(move || {
      let _ = answer.send(check());
      // Told under the lock, so that a start that has just found no answer cannot miss it.
      if let Some(control) = control.upgrade() {
        let _state = control.state.lock().unwrap_or_else(|error| error.into_inner());
        control.released.notify_all();
      }
    }).map_err(|error| format!("source check could not start: {error}"))?;
    let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    loop {
      match answered.try_recv() {
        Ok(checked) => return checked,
        Err(std::sync::mpsc::TryRecvError::Disconnected) => return Err("source check ended without an answer".into()),
        Err(std::sync::mpsc::TryRecvError::Empty) => {}
      }
      self.startable(&state)?;
      state = self.released.wait_timeout(state, Duration::from_millis(100)).unwrap_or_else(|error| error.into_inner()).0;
    }
  }

  /// Whether a worker may still start: not once the work is stopped or settled, its deadline has passed or its memory guard has
  /// refused it (a refusal is recorded before the stop that follows it: nothing may start in between).
  fn startable(&self, state: &State) -> Result<(), String> {
    if state.cancelled { return Err("streaming render was cancelled before worker start".into()); }
    if state.settled { return Err("streaming render had settled before worker start".into()); }
    if self.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
      return Err("render execution deadline expired before worker start".into());
    }
    if state.resource_failure.is_some() { return Err("render memory guard stopped the work before worker start".into()); }
    Ok(())
  }

  /// Stop every worker. The ones still running are ended by the app, and marked so that their end is not taken for their
  /// own; only then is the output refused and every copy woken, so that no worker sees a closed pipe before it is ended.
  fn stop(&self) { self.stop_with(None); }

  /// Stop for `cause`, which is the failure to report if this is what stops the work.
  fn stop_for(&self, cause: &str) { self.stop_with(Some(cause)); }

  fn stop_with(&self, cause: Option<&str>) {
    let (children, held) = {
      let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
      if state.cancelled { return; }
      if let Some(cause) = cause { state.stop_cause = Some(Failure::new(Weight::Cause, cause)); }
      state.cancelled = true;
      (state.children.values().map(|worker| worker.child.clone()).collect::<Vec<_>>(), state.held.take())
    };
    // A worker's start that waits for the hold to end gives up now (`Control::spawn`).
    self.released.notify_all();
    for child in children { self.end(&child); }
    // Held workers are ended before they are let go, so none runs on in between.
    drop(held);
    {
      let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
      if let Some(limit) = state.final_output.as_ref().and_then(|output| output.output_limit.as_ref()) { limit.cancel(); }
    }
    self.wake.signal();
  }

  /// End one worker the app is stopping, unless it has already ended by itself.
  fn end(&self, child: &SharedChild) {
    if matches!(child.try_wait(), Ok(Some(_))) { return; }
    self.state.lock().unwrap_or_else(|error| error.into_inner()).stopped.insert(child.id());
    if let Err(error) = end_marked(child) { log::warn!("could not stop owned streaming worker: {error}"); }
  }

  /// Stop after a copy into the final encoder failed. The encoder is first given up to 2 s to end by itself: one that fails
  /// closes its inputs while it cleans up, before it exits, and ending it then would hide its own failure behind the copy's.
  fn stop_after_copy(&self) {
    let encoder = {
      let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
      if state.cancelled { return; }
      state.children.values().find(|worker| matches!(worker.role, WorkerRole::FinalEncoder)).map(|worker| worker.child.clone())
    };
    if let Some(encoder) = encoder {
      let until = Instant::now() + Duration::from_secs(2);
      while Instant::now() < until && matches!(encoder.try_wait(), Ok(None)) &&
        !self.state.lock().unwrap_or_else(|error| error.into_inner()).cancelled {
        std::thread::sleep(Duration::from_millis(10));
      }
    }
    self.stop();
  }

  /// A failure seen now: of `weight`, unless the app had already stopped the work, when it is what the stop did.
  fn failure(&self, weight: Weight, text: impl Into<String>) -> Failure {
    Self::failure_in(&self.state.lock().unwrap_or_else(|error| error.into_inner()), weight, text)
  }

  fn failure_in(state: &State, weight: Weight, text: impl Into<String>) -> Failure {
    Failure::new(if state.cancelled { Weight::KnockOn } else { weight }, text)
  }

  fn redactor(&self) -> output::Redactor {
    self.state.lock().unwrap_or_else(|error| error.into_inner()).final_output.as_ref()
      .and_then(|output| output.output_limit.as_ref()).map(output::OutputLimit::redactor).unwrap_or_default()
  }

  /// The memory guard, the PC floor and the execution deadline, on a thread of their own until the work settles. At the PC's
  /// floor an export is held still (`holds_at_floor`), and `observer` is told so on the job's output, again every
  /// `activity::MARK_EVERY` while it stays held, and told when it goes on. It is told on a thread of its own, so that the watch
  /// waits for nothing but its own looks: an observer slow to take a mark (the supervisor, the page) never holds up a hold's
  /// end, its limit or a stop (art-daddy/artdaddy#197's review, round 2).
  fn watch(self: &Arc<Self>, observer: Observer) {
    let control = self.clone();
    let (marks, told) = std::sync::mpsc::channel::<&'static str>();
    std::thread::spawn(move || for mark in told { observer(ProcEvent::Stdout(mark.into())); });
    std::thread::spawn(move || {
      // When the page was last told the work is held.
      let mut marked: Option<Instant> = None;
      let mut state = control.state.lock().unwrap_or_else(|error| error.into_inner());
      while !state.settled {
        let remaining = control.deadline.map(|deadline| deadline.saturating_duration_since(Instant::now()));
        if remaining.is_some_and(|remaining| remaining.is_zero()) {
          let expiry = Self::failure_in(&state, Weight::Cause, "render execution deadline expired; worker group stopped");
          state.expiry = Some(expiry);
          drop(state);
          control.stop();
          return;
        }
        let workers = state.children.values().cloned().collect::<Vec<_>>();
        let children = workers.iter().map(|worker| worker.child.clone()).collect::<Vec<_>>();
        drop(state);
        let resident = super::budget::resident_samples(&children);
        // The PC's own memory, looked at on its own schedule and, like the samples above, with no lock held.
        let look = control.floor.as_ref().and_then(|floor| floor.lock().unwrap_or_else(|error| error.into_inner()).look());
        state = control.state.lock().unwrap_or_else(|error| error.into_inner());
        if state.settled { return; }
        match resident {
          Ok((bytes, samples)) => {
            if bytes >= state.resident_peak {
              state.resident_peak = bytes;
              state.resident_workers = workers.iter().filter_map(|worker|
                samples.iter().find(|(pid, _)| *pid == worker.child.id()).map(|(pid, bytes)|
                  ResidentWorker { pid: *pid, role: worker.role, bytes: *bytes })).collect();
              state.resident_workers.sort_by_key(|worker| worker.pid);
            }
            let limit = control.resident_limit.load(Ordering::Acquire);
            if bytes > limit {
              let failure = Self::failure_in(&state, Weight::Cause,
                format!("render resident memory budget exceeded: sampled={bytes}, limit={limit}"));
              state.resource_failure = Some(failure);
            }
          }
          Err(error) => {
            let failure = Self::failure_in(&state, Weight::Cause, format!("render resident memory accounting failed: {error}"));
            state.resource_failure = Some(failure);
          }
        }
        // The export's own limits speak first; the PC's floor holds or stops an export that kept to them.
        let mut say = None;
        // A held worker that failed while it was held: something else ended it (the PC, the person).
        let mut ended = false;
        match look {
          Some(super::budget::Look::Stop(words)) => {
            if state.resource_failure.is_none() { state.resource_failure = Some(Self::failure_in(&state, Weight::Cause, words)); }
          }
          Some(super::budget::Look::Pause(words)) if state.resource_failure.is_none() && !state.cancelled => {
            match Self::hold(&state) {
              Ok(workers) => {
                state.held = Some(Held { workers, warned: false });
                state.holds += 1;
                say = Some(PAUSED_MARK);
              }
              Err(error) => {
                log::warn!("render workers could not be held at the PC's memory floor, so the export stops: {error}");
                state.resource_failure = Some(Self::failure_in(&state, Weight::Cause, words));
              }
            }
          }
          // Held again on every look: a thread a worker started since is held too.
          Some(super::budget::Look::Wait) => {
            if let Some(held) = state.held.as_mut() {
              let missed = held.workers.values_mut().filter_map(|frozen| frozen.again().err()).last();
              if let Some(error) = missed.filter(|_| !held.warned) {
                held.warned = true;
                log::warn!("a held render worker could not be held again: {error}");
              }
            }
            ended = Self::a_held_worker_failed(&state);
          }
          // Not if a held worker has ended meanwhile: the export cannot go on without it. Nor while a failure stands (the export's
          // own memory guard, on this very look): a failed export is stopped with its workers still held, so none of them runs
          // again and no worker waiting to start does. Let go with the state locked, so that no stop comes between the hold's end
          // and its workers going on: a stop takes the hold first, or ends the workers after.
          Some(super::budget::Look::Resume) => {
            ended = Self::a_held_worker_failed(&state);
            if !ended && state.resource_failure.is_none() && state.held.take().is_some() {
              say = Some(RESUMED_MARK);
              control.released.notify_all();
              #[cfg(test)]
              if let Some(let_go) = control.let_go.lock().unwrap_or_else(|error| error.into_inner()).as_ref() { let_go(); }
            }
          }
          Some(super::budget::Look::Pause(_) | super::budget::Look::Run) | None => {}
        }
        // A held export whose worker failed cannot go on: it is stopped now rather than held to the limit, and with no words
        // of its own, so what it reports is the worker's own end.
        if state.resource_failure.is_some() || ended {
          drop(state);
          control.stop();
          return;
        }
        if say.is_none() && state.held.is_some() && marked.is_none_or(|at| at.elapsed() >= activity::MARK_EVERY) {
          say = Some(PAUSED_MARK);
        }
        if let Some(mark) = say {
          let _ = marks.send(mark);
          marked = (mark == PAUSED_MARK).then(Instant::now);
        }
        let poll = Duration::from_millis(100);
        state = control.settled.wait_timeout(state, remaining.map_or(poll, |remaining| remaining.min(poll)))
          .unwrap_or_else(|error| error.into_inner()).0;
      }
    });
  }

  /// Whether something else has ended a held worker (the person, from the PC's task manager; the PC itself, out of memory),
  /// whether it is still on the books or its reaper has already taken it off (`State::held_failed`). Nothing else may see it:
  /// the app's copy into a held encoder waits on the encoder, not on the worker it copies from.
  fn a_held_worker_failed(state: &State) -> bool {
    state.held_failed || state.held.as_ref().is_some_and(|held| held.workers.keys().any(|pid| state.children.get(pid)
      .is_some_and(|worker| matches!(worker.child.try_wait(), Ok(Some(status)) if !status.success()))))
  }

  fn memory_diagnostics(&self) -> String {
    let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    format!("native render resident: {}\n", serde_json::json!({ "sampled_peak": state.resident_peak,
      "limit": self.resident_limit.load(Ordering::Acquire), "workers_at_peak": state.resident_workers }))
  }

  /// The bytes written so far to the export's own output file, for the activity sampler: what ffmpeg has really made,
  /// even while its progress lines stand still because the file is written slower than it is made. On Windows it is the
  /// app's own writer's count; elsewhere the file's size, read with no lock held. 0 for a job with no output of its own.
  fn output_written(&self) -> u64 {
    let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    let Some(output) = state.final_output.as_ref() else { return 0 };
    if let Some(written) = output.output_limit.as_ref().and_then(output::OutputLimit::written) { return written; }
    let path = output.path.clone();
    drop(state);
    std::fs::metadata(path).map(|metadata| metadata.len()).unwrap_or(0)
  }

  fn finish_output(&self, producer: Result<(), String>) -> Result<(), String> {
    // Taken from under the lock before it is settled: settling reads the export's file on its destination's disk (and may remove
    // it), and nothing that takes this lock (a stop, Quit) may wait for that disk.
    let output = {
      let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
      if !state.children.is_empty() { return with_cleanup(producer, Err("native output still has unsettled writers".into())); }
      state.final_output.take()
    };
    let cleanup = match output { Some(mut output) => output.finish(producer.is_ok()), None => Ok(()) };
    with_cleanup(producer, cleanup)
  }

  fn finish_scratch(&self, mut scratch: ManifestScratch) -> Result<(), String> {
    let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    if !state.settled || !state.children.is_empty() {
      scratch.retain();
      return Err("native streaming scratch still has unsettled workers; files and workspace reservation retained".into());
    }
    drop(state);
    scratch.close()
  }

  /// Settle the work: the watch ends. The failure the watch, the deadline or a stop recorded, if any.
  fn settled(&self) -> Result<(), Failure> {
    let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    state.settled = true;
    let held = state.held.take();
    self.released.notify_all();
    if state.expiry.is_none() && self.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
      let expiry = Self::failure_in(&state, Weight::Cause, "render execution deadline expired; worker group stopped");
      state.expiry = Some(expiry);
    }
    self.settled.notify_all();
    let result = earliest([state.resource_failure.clone(), state.expiry.clone(), state.stop_cause.clone()].into_iter().flatten().map(Err));
    drop(state);
    drop(held);
    result
  }

  #[cfg(test)]
  fn settle(&self) -> Result<(), String> { self.settled().map_err(|failure| failure.text) }
}

/// When the supervisor says the job must be stopped for running long (`_native_execution_deadline`, ms since the epoch), or
/// none. An export has none: nothing stops an export for the time it has run (the owner, 2 Dec 2026, "No hard stop: ask at 4
/// hours"; the page asks the person instead). Every other ffmpeg job the supervisor starts is given one (jobs.rs `start_step`).
fn execution_deadline(spec: &JobSpec) -> Result<Option<u64>, String> {
  match spec.meta.get("_native_execution_deadline") {
    None => Ok(None),
    Some(value) => value.as_u64().map(Some).ok_or_else(|| "native job has a malformed execution deadline".into()),
  }
}

fn temporary_diagnostics(workspace: &super::Workspace, key: &str) -> String {
  format!("native render temporary: {}\n", serde_json::json!({ "accounted_peak_payload_bytes": workspace.peak_bytes(key) }))
}

#[derive(Clone, serde::Deserialize)]
pub(super) struct AudioProducer {
  pub args: Vec<String>,
  pub duration: f64,
}

pub(super) fn audio_producer(spec: &JobSpec) -> Result<Option<AudioProducer>, String> {
  let Some(value) = spec.meta.get("renderAudio") else { return Ok(None) };
  if !super::is_streamed(spec) || spec.program != "ffmpeg" || spec.lane != super::EXPORT_LANE || spec.steps.is_empty() {
    return Err("continuous audio requires an admitted streaming render".into());
  }
  let audio: AudioProducer = serde_json::from_value(value.clone()).map_err(|error| format!("invalid continuous audio contract: {error}"))?;
  if !audio.duration.is_finite() || audio.duration <= 0.0 || audio.args.last().map(String::as_str) != Some("audio.nut") ||
    !audio.args.iter().any(|arg| arg == "-vn") ||
    !audio.args.windows(2).any(|pair| pair == ["-c:a", "pcm_f64le"]) ||
    !audio.args.windows(2).any(|pair| pair == ["-f", "nut"]) {
    return Err("continuous audio must emit a finite lossless audio-only NUT stream".into());
  }
  Ok(Some(audio))
}

struct TrackedChild {
  child: Option<Arc<SharedChild>>,
  control: Arc<Control>,
}

impl TrackedChild {
  fn child(&self) -> &SharedChild { self.child.as_ref().expect("tracked worker exists") }

  /// The worker's end: its own failure is a cause, an end the app gave it while stopping the work is a knock-on. A held worker's
  /// failure is recorded under the same lock that takes it off the books (`State::held_failed`).
  fn wait(mut self) -> Result<(), Failure> {
    let status = self.child().wait().map_err(|error| Failure::new(Weight::Cause, error.to_string()))?;
    let pid = self.child().id();
    let (marked, let_go) = {
      let mut state = self.control.state.lock().unwrap_or_else(|error| error.into_inner());
      state.children.remove(&pid);
      let let_go = state.held.as_mut().and_then(|held| held.workers.remove(&pid));
      if let_go.is_some() && !status.success() { state.held_failed = true; }
      (state.stopped.contains(&pid), let_go)
    };
    drop(let_go);
    self.child.take();
    if status.success() { Ok(()) }
    else if marked && ended_by_app(&status) { Err(Failure::new(Weight::KnockOn, format!("worker stopped by the app ({status})"))) }
    else { Err(Failure::new(Weight::Cause, format!("worker exited with {status}"))) }
  }
}

impl Drop for TrackedChild {
  fn drop(&mut self) {
    if let Some(child) = self.child.take() {
      let _ = child.kill();
      if child.wait().is_ok() {
        let let_go = {
          let mut state = self.control.state.lock().unwrap_or_else(|error| error.into_inner());
          state.children.remove(&child.id());
          let let_go = state.held.as_mut().and_then(|held| held.workers.remove(&child.id()));
          // A held worker given up on: the export cannot go on without it either.
          if let_go.is_some() { state.held_failed = true; }
          let_go
        };
        drop(let_go);
      }
    }
  }
}

fn consumer_args(args: &[String], manifest: &Path, audio: Option<&str>) -> Result<Vec<String>, String> {
  let input = args.windows(6).position(|part| part == ["-f", "concat", "-safe", "1", "-i", "segments.ffconcat"])
    .ok_or("streaming final command has no supported composed input")?;
  let mut args = args.to_vec();
  args.splice(input..input + 6, ["-f".into(), "concat".into(), "-safe".into(), "0".into(), "-i".into(), manifest.to_string_lossy().into_owned()]);
  if let Some(audio) = audio {
    let input = args.windows(2).position(|pair| pair == ["-i", "audio.nut"])
      .ok_or("continuous audio final command has no admitted audio input")?;
    args[input + 1] = audio.to_owned();
  }
  Ok(args)
}

fn pump_audio(executable: &Path, cwd: Option<&str>, audio: AudioProducer, pipe: pipe::Pipe,
  control: Arc<Control>, observer: Observer, guard: StartGuard) -> JoinHandle<Result<(), Failure>> {
  let executable = executable.to_path_buf();
  let cwd = cwd.map(str::to_owned);
  std::thread::spawn(move || {
    let result = (|| -> Result<(), Failure> {
      let args = super::captured_output_args(&audio.args).map_err(|error| control.failure(Weight::Cause, error))?;
      let producer = control.spawn(&executable, &args, cwd.as_deref(), false, WorkerRole::ContinuousAudio, &guard)
        .map_err(|error| control.failure(Weight::Cause, error))?;
      let mut bytes = producer.child().take_stdout().ok_or_else(|| control.failure(Weight::Cause, "continuous audio producer has no output"))?;
      let errors = producer.child().take_stderr().ok_or_else(|| control.failure(Weight::Cause, "continuous audio producer has no diagnostics"))?;
      let tail = SharedTail::default();
      let diagnostics = reader_with_tail(errors, observer, control.clone(), None, true, Some(tail.clone()));
      let copied = match pipe.copy(&mut bytes, &control.wake) {
        Err(error) if matches!(error.kind(), std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::Interrupted) &&
          control.state.lock().unwrap_or_else(|error| error.into_inner()).consumer_completed =>
            std::io::copy(&mut bytes, &mut std::io::sink()).map(|_| ()).map_err(|error| control.failure(Weight::Symptom, error.to_string())),
        result => result.map_err(|error| control.failure(Weight::Symptom, error.to_string())),
      };
      if copied.is_err() { control.stop_after_copy(); }
      let ended = producer.wait();
      let errors = join(diagnostics);
      earliest([copied, ended.map_err(|failure| failure.with_tail(&tail)), errors])
    })();
    if result.is_err() { control.stop(); }
    result.map_err(|failure| failure.prefixed("continuous audio producer failed: "))
  })
}

fn join<E: From<&'static str>>(reader: JoinHandle<Result<(), E>>) -> Result<(), E> {
  reader.join().map_err(|_| E::from("streaming worker thread panicked"))?
}

fn reader(input: impl Read + Send + 'static, observer: Observer, control: Arc<Control>,
  progress: Option<(Option<usize>, Arc<AtomicBool>)>, diagnostic: bool) -> JoinHandle<Result<(), Failure>> {
  reader_with_tail(input, observer, control, progress, diagnostic, None)
}

/// A reader that also keeps the worker's last words in `tail`, for its failure to tell.
fn reader_with_tail(input: impl Read + Send + 'static, observer: Observer, control: Arc<Control>,
  progress: Option<(Option<usize>, Arc<AtomicBool>)>, diagnostic: bool, tail: Option<SharedTail>) -> JoinHandle<Result<(), Failure>> {
  std::thread::spawn(move || {
    let mut input = input;
    let mut buffer = [0u8; 8192];
    let mut redactor = control.redactor();
    loop {
      let (count, failure) = match input.read(&mut buffer) {
        Ok(count) => (count, None),
        Err(error) => {
          let failure = control.failure(Weight::Symptom, error.to_string());
          control.stop();
          (0, Some(failure))
        }
      };
      let filtered = redactor.push(&buffer[..count], count == 0);
      let text = String::from_utf8_lossy(&filtered).into_owned();
      if let Some(tail) = &tail { tail.lock().unwrap_or_else(|error| error.into_inner()).push(&text, count == 0); }
      if !text.is_empty() {
        if let Some((step, enabled)) = &progress {
          if enabled.load(Ordering::Acquire) {
            observer(ProcEvent::Stdout(if let Some(step) = step { format!("artdaddy_step={step}\n{text}") } else { text.clone() }));
          }
        }
        if diagnostic { observer(ProcEvent::Stderr(text)); }
      }
      if let Some(failure) = failure { return Err(failure); }
      if count == 0 { return Ok(()); }
    }
  })
}

pub(super) fn cancel(registry: &Registry, id: &str, pid: u32) -> bool {
  let control = registry.lock().unwrap_or_else(|error| error.into_inner()).get(&(id.to_owned(), pid)).cloned();
  if let Some(control) = control { control.stop_for("streaming render was cancelled"); true } else { false }
}

pub(super) fn spawn_single(executable: &Path, spec: &JobSpec, observer: Observer, registry: Registry, workspace: Arc<super::Workspace>) -> Result<u32, String> {
  let deadline = execution_deadline(spec)?;
  let workspace_key = spec.cwd.as_deref().map(|cwd| super::Supervisor::workspace_key(Path::new(cwd)));
  let (mut capture, mut args) = match super::ScratchOutput::capture(spec, workspace.clone())? {
    Some((capture, args)) => (Some(capture), args),
    None => (None, spec.args.clone()),
  };
  let captured = capture.is_some();
  let started = (|| -> Result<_, String> {
    let final_output = FinalOutput::open(spec, &mut args, workspace.clone())?;
    let control = Arc::new(Control::new(deadline, final_output)?.with_pc_floor(pc_floor_enabled(spec), holds_at_floor(spec)));
    let guard: StartGuard = Arc::new(|| Ok(()));
    let worker = control.spawn(executable, &args, spec.cwd.as_deref(), false, WorkerRole::Single, &guard)?;
    let output = worker.child().take_stdout().ok_or("native worker has no output stream")?;
    let errors = worker.child().take_stderr().ok_or("native worker has no error stream")?;
    Ok((control, worker, output, errors))
  })();
  let (control, worker, mut output, errors) = match started {
    Ok(started) => started,
    Err(error) => return Err(match capture { Some(capture) => capture.abort(error), None => error }),
  };
  let pid = worker.child().id();
  let key = (spec.id.clone(), pid);
  registry.lock().unwrap_or_else(|error| error.into_inner()).insert(key.clone(), control.clone());
  control.watch(observer.clone());
  if activity::wanted(spec) { activity::start(&control, observer.clone()); }
  std::thread::spawn(move || {
    let tail = SharedTail::default();
    let stderr = reader_with_tail(errors, observer.clone(), control.clone(),
      captured.then(|| (None, Arc::new(AtomicBool::new(true)))), true, Some(tail.clone()));
    let output_observer = observer.clone();
    let output_control = control.clone();
    let stdout = std::thread::spawn(move || {
      let mut redactor = output_control.redactor();
      let read = (|| -> Result<(), Failure> {
        let mut buffer = [0u8; 65536];
        loop {
          let count = output.read(&mut buffer).map_err(|error| output_control.failure(Weight::Symptom, error.to_string()))?;
          if let Some(writer) = capture.as_mut() {
            if count != 0 { writer.write(&buffer[..count]).map_err(|error| output_control.failure(Weight::Cause, error))?; }
          }
          else {
            let filtered = redactor.push(&buffer[..count], count == 0);
            if !filtered.is_empty() { output_observer(ProcEvent::Stdout(String::from_utf8_lossy(&filtered).into_owned())); }
          }
          if count == 0 { break; }
        }
        Ok(())
      })();
      if read.is_err() {
        output_control.stop();
        if capture.is_none() {
          let filtered = redactor.push(&[], true);
          if !filtered.is_empty() { output_observer(ProcEvent::Stdout(String::from_utf8_lossy(&filtered).into_owned())); }
        }
      }
      (read, capture)
    });
    let ended = worker.wait();
    let (read, capture) = stdout.join().unwrap_or_else(|_| (Err(Failure::from("native output reader panicked")), None));
    let diagnostics = join(stderr);
    let ended = ended.map_err(|failure| failure.with_tail(&tail));
    let mut result = first_cause([control.settled(), read, diagnostics, ended]);
    if let Some(capture) = capture {
      result = match result {
        Ok(()) => capture.finish(Some(0)),
        Err(error) => Err(capture.abort(error)),
      };
    }
    result = control.finish_output(result);
    observer(ProcEvent::Stderr(control.memory_diagnostics()));
    if let Some(key) = workspace_key { observer(ProcEvent::Stderr(temporary_diagnostics(&workspace, &key))); }
    if let Ok((limit, peak)) = control.budget.commit_accounting() {
      observer(ProcEvent::Stderr(format!("native render budget: configured_commit={limit}, reported_peak={peak}; peak is accounting, not an exact physical ceiling\n")));
    }
    registry.lock().unwrap_or_else(|error| error.into_inner()).remove(&key);
    match result {
      Ok(()) => observer(ProcEvent::Exit(Some(0))),
      Err(error) => {
        observer(ProcEvent::Stderr(format!("native render failed: {error}\n")));
        observer(ProcEvent::Exit(Some(-1)));
      }
    }
  });
  Ok(pid)
}

pub(super) fn spawn(executable: &Path, spec: &JobSpec, observer: Observer,
  guard: StartGuard, registry: Registry, workspace: Arc<super::Workspace>) -> Result<u32, String> {
  let (enabled, holds) = (pc_floor_enabled(spec), holds_at_floor(spec));
  spawn_with(executable, spec, observer, guard, registry, workspace, move |control| control.with_pc_floor(enabled, holds))
}

/// `spawn`, with the PC's memory watched as `floor` sets it up: the app's own watch (`Control::with_pc_floor`), or one whose
/// readings a test or the exporter's QA harness scripts.
pub(super) fn spawn_with(executable: &Path, spec: &JobSpec, observer: Observer, guard: StartGuard, registry: Registry,
  workspace: Arc<super::Workspace>, floor: impl FnOnce(Control) -> Control) -> Result<u32, String> {
  let (final_args, remaining) = spec.steps.split_last().ok_or("streaming render needs producers and a final command")?;
  let audio = audio_producer(spec)?;
  let deadline = execution_deadline(spec)?;
  let mut producers = Vec::new();
  let mut durations = Vec::new();
  for args in std::iter::once(&spec.args).chain(remaining.iter()) {
    if !args.windows(2).any(|pair| pair == ["-f", "nut"]) {
      return Err("streaming producer must emit lossless NUT".into());
    }
    let duration = args.windows(2).rfind(|pair| pair[0] == "-t")
      .and_then(|pair| pair[1].parse::<f64>().ok()).filter(|duration| duration.is_finite() && *duration > 0.0)
      .ok_or("streaming producer has no finite positive duration")?;
    if producers.len() >= 4096 { return Err("streaming partition count exceeds its native handle budget".into()); }
    durations.push(duration);
    producers.push(super::captured_output_args(args)?);
  }
  let cwd_path = Path::new(spec.cwd.as_deref().ok_or("streaming render needs owned scratch")?);
  let key = super::Supervisor::workspace_key(cwd_path);
  let mut scratch_guard = ManifestScratch::open(cwd_path, &workspace, &key, producers.len() as u64 + 2 + u64::from(audio.is_some()))?;
  let started = (|| -> Result<_, String> {
    let manifest = scratch_guard.path().join("segments.ffconcat");
    let mut pipes = Vec::new();
    let mut manifest_content = "ffconcat version 1.0\n".to_owned();
    for (index, duration) in durations.iter().enumerate() {
      let pipe = pipe::Pipe::new(scratch_guard.path(), index).map_err(|error| error.to_string())?;
      manifest_content.push_str(&format!("file '{}'\nduration {duration:.9}\n", pipe.path().replace('\'', "'\\''")));
      pipes.push(pipe);
    }
    let audio_pipe = audio.as_ref().map(|_| pipe::Pipe::new(scratch_guard.path(), producers.len())).transpose().map_err(|error| error.to_string())?;
    let mut final_args = consumer_args(final_args, &manifest, audio_pipe.as_ref().map(|pipe| pipe.path()))?;
    scratch_guard.admit_manifest(manifest_content.len() as u64)?;
    std::fs::write(&manifest, manifest_content).map_err(|error| error.to_string())?;
    let final_budget = FinalOutput::open(spec, &mut final_args, workspace.clone())?;
    let control = Arc::new(floor(Control::new(deadline, final_budget)?));
    let consumer = control.spawn(executable, &final_args, spec.cwd.as_deref(), false, WorkerRole::FinalEncoder, &guard)?;
    let output = consumer.child().take_stdout().ok_or("streaming consumer has no progress stream")?;
    let errors = consumer.child().take_stderr().ok_or("streaming consumer has no error stream")?;
    Ok((control, consumer, output, errors, pipes, audio_pipe))
  })();
  let (control, consumer, output, errors, pipes, audio_pipe) = match started {
    Ok(started) => started,
    Err(error) => return Err(scratch_guard.cleanup_error(error)),
  };
  let pid = consumer.child().id();
  let child_key = (spec.id.clone(), pid);
  registry.lock().unwrap_or_else(|error| error.into_inner()).insert(child_key.clone(), control.clone());
  control.watch(observer.clone());
  if activity::wanted(spec) { activity::start(&control, observer.clone()); }
  let executable = executable.to_path_buf();
  let cwd = spec.cwd.clone();
  std::thread::spawn(move || {
    let audio_worker = audio.zip(audio_pipe).map(|(audio, pipe)|
      pump_audio(&executable, cwd.as_deref(), audio, pipe, control.clone(), observer.clone(), guard.clone()));
    let final_phase = Arc::new(AtomicBool::new(false));
    let final_output = reader(output, observer.clone(), control.clone(), Some((Some(producers.len()), final_phase.clone())), false);
    let final_tail = SharedTail::default();
    let final_errors = reader_with_tail(errors, observer.clone(), control.clone(), None, true, Some(final_tail.clone()));
    let waiting_control = control.clone();
    let waiter = std::thread::spawn(move || {
      let result = consumer.wait();
      let expected_end = {
        let mut state = waiting_control.state.lock().unwrap_or_else(|error| error.into_inner());
        state.consumer_completed = result.is_ok();
        state.input_closed || state.last_producer_started
      };
      let result = result.and_then(|()| if expected_end { Ok(()) }
        else { Err(waiting_control.failure(Weight::Cause, "worker exited before its producer input completed")) });
      if result.is_err() { waiting_control.stop(); }
      else { waiting_control.wake.signal(); }
      result
    });
    let produced = (|| -> Result<(), Failure> {
      for (step, (args, pipe)) in producers.iter().zip(pipes).enumerate() {
        let last = step + 1 == producers.len();
        if last { control.state.lock().unwrap_or_else(|error| error.into_inner()).last_producer_started = true; }
        observer(ProcEvent::Stdout(format!("artdaddy_step={step}\n")));
        let producer = control.spawn(&executable, args, cwd.as_deref(), false, WorkerRole::PartitionProducer, &guard)
          .map_err(|error| control.failure(Weight::Cause, format!("producer {} could not start: {error}", step + 1)))?;
        let mut bytes = producer.child().take_stdout().ok_or_else(|| control.failure(Weight::Cause, "streaming producer has no media output"))?;
        let errors = producer.child().take_stderr().ok_or_else(|| control.failure(Weight::Cause, "streaming producer has no error output"))?;
        let tail = SharedTail::default();
        let progress = reader_with_tail(errors, observer.clone(), control.clone(), Some((Some(step), Arc::new(AtomicBool::new(true)))), true,
          Some(tail.clone()));
        let drained = |bytes: &mut std::process::ChildStdout| std::io::copy(bytes, &mut std::io::sink()).map(|_| ())
          .map_err(|error| control.failure(Weight::Symptom, error.to_string()));
        let copied = match pipe.copy(&mut bytes, &control.wake) {
          Err(error) if last && error.kind() == std::io::ErrorKind::BrokenPipe => drained(&mut bytes),
          Err(error) if last && error.kind() == std::io::ErrorKind::Interrupted &&
              control.state.lock().unwrap_or_else(|error| error.into_inner()).consumer_completed => drained(&mut bytes),
          result => result.map_err(|error| control.failure(Weight::Symptom, error.to_string())),
        };
        if copied.is_err() { control.stop_after_copy(); }
        let ended = producer.wait();
        let read = join(progress);
        earliest([copied, ended.map_err(|failure| failure.with_tail(&tail)), read])
          .map_err(|failure| failure.prefixed(&format!("producer {} failed: ", step + 1)))?;
      }
      control.state.lock().unwrap_or_else(|error| error.into_inner()).input_closed = true;
      final_phase.store(true, Ordering::Release);
      observer(ProcEvent::Stdout(format!("artdaddy_step={}\n", producers.len())));
      Ok(())
    })();
    if produced.is_err() { control.stop(); }
    let audio_result = audio_worker.map(join).unwrap_or(Ok(()));
    let consumed = join(waiter);
    let output_read = join(final_output);
    let errors_read = join(final_errors);
    let consumed = consumed.map_err(|failure| failure.with_tail(&final_tail).prefixed("final encoder failed: "));
    let mut result = first_cause([control.settled(), audio_result, produced, consumed, output_read, errors_read]);
    result = control.finish_output(result);
    observer(ProcEvent::Stderr(control.memory_diagnostics()));
    observer(ProcEvent::Stderr(temporary_diagnostics(&workspace, &key)));
    if let Ok((limit, peak)) = control.budget.commit_accounting() {
      observer(ProcEvent::Stderr(format!("native render budget: configured_commit={limit}, reported_peak={peak}; peak is accounting, not an exact physical ceiling\n")));
    }
    result = with_cleanup(result, control.finish_scratch(scratch_guard));
    registry.lock().unwrap_or_else(|error| error.into_inner()).remove(&child_key);
    match result {
      Ok(()) => observer(ProcEvent::Exit(Some(0))),
      Err(error) => {
        observer(ProcEvent::Stderr(format!("native streaming render failed: {error}\n")));
        observer(ProcEvent::Exit(Some(-1)));
      }
    }
  });
  Ok(pid)
}

#[cfg(test)]
mod tests {
  use super::*;
  use super::super::{ArtifactIdentity, DeliverySource, JobState, Notice, Spawner, Supervisor};
  use std::sync::mpsc;
  use std::time::Duration;

  fn strings(args: &[&str]) -> Vec<String> { args.iter().map(|arg| (*arg).to_owned()).collect() }

  #[test]
  fn manifest_reservation_cannot_absorb_retained_native_extent_excess() {
    let directory = tempfile::tempdir().unwrap();
    let volume = super::super::allocation::AllocationUnit::for_directory(directory.path()).unwrap();
    let path = directory.path().join("retained.bin");
    let retained = super::super::allocation::preallocated_fixture(&path, volume);
    let inventory = super::super::measured_scratch_usage(directory.path(), Path::new("")).unwrap();
    let cap = inventory.allocated;
    let workspace = super::super::Workspace::allocation_fixture(64 * volume.bytes(), cap);
    let key = Supervisor::workspace_key(directory.path());
    assert!(ManifestScratch::open(directory.path(), &workspace, &key, 1).err().unwrap().contains("allocation budget"));
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    assert_eq!(std::fs::read(&path).unwrap(), [0x5a]);
    drop(retained);
    directory.close().unwrap();
    workspace.release_root(&key);
    assert_eq!(workspace.available_bytes(), cap);
    let fresh = tempfile::tempdir().unwrap();
    let fresh_key = Supervisor::workspace_key(fresh.path());
    let scratch = ManifestScratch::open(fresh.path(), &workspace, &fresh_key, 1).unwrap();
    let created = scratch.path().to_path_buf();
    assert!(created.is_dir());
    scratch.close().unwrap();
    assert!(!created.exists());
    fresh.close().unwrap();
    workspace.release_root(&fresh_key);
    assert_eq!(workspace.available_bytes(), cap);
  }

  fn ffmpeg() -> std::path::PathBuf {
    let target = if cfg!(target_os = "windows") { "x86_64-pc-windows-msvc.exe" }
      else if cfg!(target_os = "macos") { "aarch64-apple-darwin" } else { "x86_64-unknown-linux-gnu" };
    Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries").join(format!("artdaddy-ffmpeg-{target}"))
  }

  #[cfg(windows)]
  #[test]
  fn failed_diagnostic_read_retains_the_pending_response_and_settles_the_failed_stage() {
    struct FailsAfterText(bool);
    impl Read for FailsAfterText {
      fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.0 { return Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "diagnostic source failed")); }
        self.0 = true;
        let text = b"provider diagnostic tail\n";
        buffer[..text.len()].copy_from_slice(text);
        Ok(text.len())
      }
    }
    let directory = tempfile::tempdir().unwrap();
    let stage = directory.path().join("pending.mp4");
    std::fs::File::create(&stage).unwrap();
    let cap = 1024 * 1024;
    let workspace = super::super::Workspace::new(cap);
    let key = super::super::Supervisor::workspace_key(&stage);
    let _claim = workspace.claim_output(&key, &|| Ok(())).unwrap();
    let mut admitted = spec(directory.path());
    admitted.meta["_native_final_stage"] = serde_json::json!(stage.to_string_lossy());
    let mut args = vec![stage.to_string_lossy().into_owned()];
    let final_output = FinalOutput::open(&admitted, &mut args, workspace.clone()).unwrap().unwrap();
    let control = Arc::new(Control::new(Some(super::super::now_ms() + 10_000), Some(final_output)).unwrap());
    let messages = Arc::new(Mutex::new(String::new()));
    let observed = messages.clone();
    let observer: Observer = Arc::new(move |event| {
      if let ProcEvent::Stderr(text) = event { observed.lock().unwrap().push_str(&text); }
    });
    let result = join(reader(FailsAfterText(false), observer, control.clone(), None, true)).map_err(|failure| failure.text);
    assert!(result.as_ref().unwrap_err().contains("diagnostic source failed"));
    assert_eq!(messages.lock().unwrap().as_str(), "provider diagnostic tail\n");
    assert!(control.finish_output(result).is_err());
    assert!(!stage.exists());
    assert_eq!(workspace.available_bytes(), cap);
  }

  #[test]
  fn output_write_limit_blocks_encoder_overshoot_and_preserves_a_fitting_movie() {
    let root = tempfile::tempdir().unwrap();
    let encode = |path: &Path, limit: u64, guarded: bool| {
      std::fs::File::create(path).unwrap();
      let mut args = strings(&["-y", "-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=3",
        "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-an", "-fs", &limit.to_string(), "-movflags", "+faststart"]);
      args.push(path.to_string_lossy().into_owned());
      let mut bound = guarded.then(|| output::OutputLimit::open(path, limit, &mut args).unwrap());
      let mut command = Command::new(ffmpeg());
      command.args(args);
      if let Some(bound) = bound.as_ref() { bound.configure(&mut command); }
      let result = command.output().unwrap();
      let completed = bound.as_mut().map(|bound| bound.finish(result.status.success()));
      let bytes = std::fs::metadata(path).unwrap().len();
      (result, bytes, completed)
    };
    let (control, control_bytes, _) = encode(&root.path().join("control.mp4"), 65536, false);
    assert!(control.status.success(), "{}", String::from_utf8_lossy(&control.stderr));
    assert!(control_bytes > 65536, "control cannot exhibit the original packet/trailer overshoot: {control_bytes}");
    let (capped, capped_bytes, boundary) = encode(&root.path().join("capped.mp4"), 65536, true);
    assert!(capped_bytes <= 65536, "native output crossed its admitted write boundary: {capped_bytes}");
    assert!(!capped.status.success(), "bounded incomplete output must not claim producer success");
    assert!(boundary.unwrap().is_err());
    let fitting = root.path().join("fitting.mp4");
    let (completed, bytes, boundary) = encode(&fitting, 2 * 1024 * 1024, true);
    assert!(completed.status.success(), "{}", String::from_utf8_lossy(&completed.stderr));
    assert!(boundary.unwrap().is_ok());
    assert!(bytes > 65536 && bytes <= 2 * 1024 * 1024);
    let decoded = Command::new(ffmpeg()).args(["-v", "error", "-i"]).arg(&fitting)
      .args(["-map", "0:v:0", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"]).output().unwrap();
    assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));
    let frame_bytes = 320 * 180 * 3 / 2;
    assert_eq!(decoded.stdout.len(), frame_bytes * 90);
    assert_ne!(&decoded.stdout[..frame_bytes], &decoded.stdout[frame_bytes * 89..]);
    println!("native output bytes: unguarded={control_bytes}, guarded={capped_bytes}, fitting={bytes}; fitting_frames=90");
  }

  fn spec(root: &Path) -> JobSpec {
    let producer = |pattern: &str, tones: &str, name: &str| strings(&["-y", "-v", "error", "-nostdin",
      "-f", "lavfi", "-i", pattern, "-f", "lavfi", "-i", tones,
      "-c:v", "ffv1", "-pix_fmt", "yuv420p", "-c:a", "pcm_f64le", "-t", "1", "-f", "nut", name]);
    JobSpec { id: "pipe".into(), lane: "export".into(), program: "ffmpeg".into(),
      args: producer("testsrc2=s=320x180:r=30:d=1", "aevalsrc=0.1*sin(2*PI*440*t)|0.08*sin(2*PI*880*t):s=48000:d=1", "part0.nut"),
      steps: vec![producer("testsrc=s=320x180:r=30:d=1", "aevalsrc=0.1*sin(2*PI*660*t)|0.08*sin(2*PI*1320*t):s=48000:d=1", "part1.nut"),
        strings(&["-y", "-v", "error", "-nostdin", "-f", "concat", "-safe", "1", "-i", "segments.ffconcat",
          "-vf", "null", "-af", "asetpts=N/SR/TB", "-c:v", "ffv1", "-pix_fmt", "yuv420p", "-c:a", "pcm_f64le", "-t", "2", "-f", "nut", "delivered.nut"])],
      cwd: Some(root.to_string_lossy().into_owned()),
      meta: serde_json::json!({ "_native_execution_deadline": super::super::now_ms() + 60_000 }) }
  }

  fn observed(start: impl FnOnce(Observer, Registry) -> Result<u32, String>) -> (i32, String) {
    let (sender, receiver) = mpsc::channel();
    let errors = Arc::new(Mutex::new(String::new()));
    let saved_errors = errors.clone();
    let observer: Observer = Arc::new(move |event| match event {
      ProcEvent::Exit(code) => { sender.send(code.unwrap_or(-1)).unwrap(); },
      ProcEvent::Stderr(text) | ProcEvent::Stdout(text) => { saved_errors.lock().unwrap().push_str(&text); },
    });
    start(observer, Arc::default()).unwrap();
    let code = receiver.recv_timeout(Duration::from_secs(30)).expect("streaming render did not settle");
    let errors = errors.lock().unwrap().clone();
    (code, errors)
  }

  fn run(spec: &JobSpec, guard: StartGuard) -> (i32, String) {
    observed(|observer, registry| spawn(&ffmpeg(), spec, observer, guard, registry, super::super::Workspace::new(20_000_000_000)))
  }

  fn continuous_spec(root: &Path) -> JobSpec {
    let mut spec = spec(root);
    let video = |pattern: &str, filename: &str| strings(&["-y", "-v", "error", "-nostdin", "-f", "lavfi", "-i", pattern,
      "-c:v", "ffv1", "-pix_fmt", "yuv420p", "-an", "-t", "1", "-f", "nut", filename]);
    spec.args = video("testsrc2=s=320x180:r=30:d=1", "part0.nut");
    spec.steps[0] = video("testsrc=s=320x180:r=30:d=1", "part1.nut");
    *spec.steps.last_mut().unwrap() = strings(&["-y", "-v", "error", "-nostdin", "-f", "concat", "-safe", "1", "-i", "segments.ffconcat",
      "-f", "nut", "-i", "audio.nut", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "ffv1", "-pix_fmt", "yuv420p",
      "-c:a", "pcm_f64le", "-t", "2", "-f", "nut", "delivered.nut"]);
    spec.meta["renderTransport"] = serde_json::json!("partition-pipes-v1");
    spec.meta["renderAudio"] = serde_json::json!({ "duration": 2,
      "args": strings(&["-y", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
        "aevalsrc=0.1*sin(2*PI*440*t)|0.08*sin(2*PI*880*t):s=48000:d=2", "-map", "0:a:0", "-vn", "-c:a", "pcm_f64le",
        "-ar", "48000", "-t", "2", "-f", "nut", "audio.nut"]) });
    spec
  }

  use super::super::export_delivery_tests::CleanupBlocker;

  fn stream_directory(cwd: &Path) -> std::path::PathBuf {
    let found = std::fs::read_dir(cwd).unwrap().map(|entry| entry.unwrap().path())
      .filter(|path| path.file_name().unwrap().to_string_lossy().starts_with("native-stream-")).collect::<Vec<_>>();
    assert_eq!(found.len(), 1);
    found[0].clone()
  }

  #[test]
  fn stream_entry_refusal_and_late_invalid_producers_cannot_create_staging() {
    for audio in [false, true] {
      for refusal in ["entries", "late-producer"] {
        let directory = tempfile::tempdir().unwrap();
        let workspace = super::super::Workspace::new(1024 * 1024);
        let mut spec = if audio { continuous_spec(directory.path()) } else { spec(directory.path()) };
        if refusal == "entries" {
          workspace.reserve("entry-pressure", 0, 16382).unwrap().retain();
        } else {
          let format = spec.steps[0].iter().rposition(|arg| arg == "nut").unwrap();
          spec.steps[0][format] = "mp4".into();
        }
        let stamp = super::super::export_delivery_tests::journal_write_clock(directory.path());
        let result = spawn(&directory.path().join("must-not-start"), &spec, Arc::new(|_| panic!("refused staging emitted a worker event")),
          Arc::new(|| panic!("refused staging reached worker admission")), Arc::default(), workspace.clone());
        let error = result.unwrap_err();
        assert!(error.contains(if refusal == "entries" { "entry budget" } else { "lossless NUT" }), "{error}");
        assert_eq!(directory.path().metadata().unwrap().modified().unwrap(), stamp, "{refusal}: staging was created before admission");
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
        assert_eq!(workspace.available_bytes(), 1024 * 1024);
        if refusal == "entries" {
          let last = workspace.reserve("still-available", 0, 1).unwrap();
          assert!(workspace.reserve("overflow", 0, 1).is_err());
          drop(last);
        }
      }
    }
  }

  #[test]
  fn stream_setup_failures_clean_actual_artifacts_before_releasing_capacity() {
    for audio in [false, true] {
      for refusal in ["bytes", "consumer", "spawn"] {
        let directory = tempfile::tempdir().unwrap();
        let retained = directory.path().join("retained.bin");
        std::fs::write(&retained, [37u8; 32]).unwrap();
        let limit = if refusal == "bytes" { 32 } else { 1024 * 1024 };
        let workspace = super::super::Workspace::new(limit);
        let mut spec = if audio { continuous_spec(directory.path()) } else { spec(directory.path()) };
        if refusal == "consumer" {
          let args = spec.steps.last_mut().unwrap();
          let manifest = args.iter().position(|arg| arg == "segments.ffconcat").unwrap();
          args[manifest] = "unadmitted.ffconcat".into();
        }
        let result = spawn(&directory.path().join("missing-worker"), &spec, Arc::new(|_| panic!("failed setup emitted a worker event")),
          Arc::new(|| Ok(())), Arc::default(), workspace.clone());
        let error = result.unwrap_err();
        assert!(!error.is_empty());
        if refusal == "bytes" { assert!(error.contains("workspace budget exceeded"), "{error}"); }
        if refusal == "consumer" { assert!(error.contains("composed input"), "{error}"); }
        assert_eq!(std::fs::read(&retained).unwrap(), vec![37u8; 32]);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1, "{refusal}: failed setup left staging behind");
        assert_eq!(workspace.available_bytes(), limit - 32);
        let remaining_entries = workspace.reserve("entry-reuse", 0, 16382).unwrap();
        assert!(workspace.reserve("one-too-many", 0, 1).is_err());
        drop(remaining_entries);
      }
    }
  }

  #[test]
  fn failed_stream_setup_cleanup_keeps_both_errors_bytes_and_restart_charge() {
    for audio in [false, true] {
      let directory = tempfile::tempdir().unwrap();
      let work = directory.path().join("work");
      let journal = directory.path().join("journal");
      let mut jobs = Supervisor::new(Arc::new(super::super::export_delivery_tests::NoSpawn), Arc::new(|_| {}))
        .with_export_work_root(work.clone()).unwrap().with_export_root(journal.clone()).unwrap();
      jobs.workspace = super::super::Workspace::new(1024 * 1024);
      let delivery = jobs.prepare_delivery("retained-stream".into(), "original-project".into(),
        directory.path().join("render.partial").to_string_lossy().into(), directory.path().join("previous.mp4").to_string_lossy().into(),
        DeliverySource::Render { paths: vec![] }).unwrap();
      std::fs::write(&delivery.dest_path, b"previous complete destination").unwrap();
      let cwd = jobs.stage_render_scratch(&delivery.id, vec![], vec![]).unwrap();
      let cwd = Path::new(&cwd);
      let spec = if audio { continuous_spec(cwd) } else { spec(cwd) };
      let blocked = Arc::new(Mutex::new(None));
      let obstruction = blocked.clone();
      let manifest_before = Arc::new(Mutex::new(Vec::new()));
      let saved = manifest_before.clone();
      let inspected = cwd.to_path_buf();
      let result = spawn(&directory.path().join("must-not-start"), &spec, Arc::new(|_| panic!("refused worker emitted an event")),
        Arc::new(move || {
          let manifest = stream_directory(&inspected).join("segments.ffconcat");
          *saved.lock().unwrap() = std::fs::read(&manifest).unwrap();
          *obstruction.lock().unwrap() = Some(CleanupBlocker::open(&manifest));
          Err("primary worker-admission refusal".into())
        }), Arc::default(), jobs.workspace.clone());
      drop(blocked.lock().unwrap().take());
      let error = result.unwrap_err();
      assert!(error.contains("primary worker-admission refusal"), "{error}");
      assert!(error.contains("scratch cleanup failed; workspace reservation retained"), "{error}");
      let before = manifest_before.lock().unwrap().clone();
      assert!(!before.is_empty());
      assert_eq!(std::fs::read(stream_directory(cwd).join("segments.ffconcat")).unwrap(), before);
      assert_eq!(jobs.workspace.available_bytes(), 1024 * 1024 - before.len() as u64);
      drop(jobs);
      let limit = before.len() as u64 - 1;
      let mut recovered = Supervisor::new(Arc::new(super::super::export_delivery_tests::NoSpawn), Arc::new(|_| {}));
      recovered.workspace = super::super::Workspace::new(limit);
      let recovered = recovered.with_export_work_root(work).unwrap().with_export_root(journal).unwrap();
      assert_eq!(recovered.workspace.available_bytes(), 0);
      assert!(recovered.workspace.reserve("cannot-reuse-retained-bytes", 1, 1).is_err());
      recovered.cancel_delivery(&delivery.id).unwrap();
      recovered.complete_delivery(&delivery.id).unwrap();
      assert!(!cwd.exists());
      assert_eq!(recovered.workspace.available_bytes(), limit);
      assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), b"previous complete destination");
    }
  }

  #[test]
  fn abandoned_or_unsettled_stream_staging_never_releases_a_live_reservation() {
    for unsettled in [false, true] {
      let directory = tempfile::tempdir().unwrap();
      let workspace = super::super::Workspace::new(64);
      let key = super::super::Supervisor::workspace_key(directory.path());
      let mut scratch = ManifestScratch::open(directory.path(), &workspace, &key, 2).unwrap();
      scratch.admit_manifest(16).unwrap();
      let path = scratch.path().to_path_buf();
      let manifest = path.join("segments.ffconcat");
      std::fs::write(&manifest, [37u8; 16]).unwrap();
      if unsettled {
        let control = Control::new(Some(super::super::now_ms() + 60_000), None).unwrap();
        assert!(control.finish_scratch(scratch).unwrap_err().contains("unsettled workers"));
      } else { drop(scratch); }
      assert_eq!(std::fs::read(&manifest).unwrap(), vec![37u8; 16]);
      assert_eq!(workspace.available_bytes(), 48);
      assert!(workspace.reserve("cannot-reuse", 49, 1).is_err());
      std::fs::remove_dir_all(&path).unwrap();
      workspace.release(&key, 16, 2);
      assert_eq!(workspace.available_bytes(), 64);
    }
  }

  #[test]
  fn successful_stream_workers_cannot_report_success_after_failed_scratch_cleanup() {
    for audio in [false, true] {
      let directory = tempfile::tempdir().unwrap();
      let spec = if audio { continuous_spec(directory.path()) } else { spec(directory.path()) };
      let workspace = super::super::Workspace::new(1024 * 1024);
      let inspected = directory.path().to_path_buf();
      let blocked = Arc::new(Mutex::new(None));
      let obstruction = blocked.clone();
      let guard: StartGuard = Arc::new(move || {
        let mut blocked = obstruction.lock().unwrap();
        if blocked.is_none() {
          *blocked = Some(CleanupBlocker::open(&stream_directory(&inspected).join("segments.ffconcat")));
        }
        Ok(())
      });
      let watched: Registry = Arc::default();
      let registry = watched.clone();
      let owner = workspace.clone();
      let (code, diagnostics) = observed(|observer, _| spawn(&ffmpeg(), &spec, observer, guard, registry, owner));
      drop(blocked.lock().unwrap().take());
      assert_ne!(code, 0, "successful workers hid a failed cleanup");
      assert!(diagnostics.contains("scratch cleanup failed; workspace reservation retained"), "{diagnostics}");
      assert!(watched.lock().unwrap().is_empty(), "cleanup failure left owned workers running");
      let manifest = stream_directory(directory.path()).join("segments.ffconcat");
      let bytes = std::fs::read(&manifest).unwrap();
      assert!(!bytes.is_empty());
      assert_eq!(workspace.available_bytes(), 1024 * 1024 - bytes.len() as u64);
      let delivered = directory.path().join("delivered.nut");
      let decoded = Command::new(ffmpeg()).args(["-v", "error", "-i"]).arg(&delivered)
        .args(["-map", "0:v:0", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"]).output().unwrap();
      assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));
      let frame_bytes = 320 * 180 * 3 / 2;
      assert_eq!(decoded.stdout.len(), frame_bytes * 60);
      assert_ne!(&decoded.stdout[..frame_bytes], &decoded.stdout[frame_bytes * 59..]);
      std::fs::remove_dir_all(manifest.parent().unwrap()).unwrap();
      let key = super::super::Supervisor::workspace_key(directory.path());
      workspace.release(&key, bytes.len() as u64, 4 + u64::from(audio));
      assert_eq!(workspace.available_bytes(), 1024 * 1024);
      println!("native streaming cleanup refusal: audio={audio}, workers_reaped=true, decoded_frames=60, retained_manifest_bytes={}", bytes.len());
    }
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn continuous_audio_runs_once_and_preserves_every_sample_without_a_scratch_media_file() {
    let dir = tempfile::tempdir().unwrap();
    let spec = continuous_spec(dir.path());
    let starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = starts.clone();
    let (code, diagnostics) = run(&spec, Arc::new(move || { counted.fetch_add(1, Ordering::Relaxed); Ok(()) }));
    assert_eq!(code, 0, "{diagnostics}");
    assert_eq!(starts.load(Ordering::Relaxed), 4, "one final worker, one audio worker and two video workers must suffice");
    for name in ["audio.nut", "part0.nut", "part1.nut"] { assert!(!dir.path().join(name).exists()); }
    let audio = audio_producer(&spec).unwrap().unwrap();
    let reference = Command::new(ffmpeg()).args(&audio.args).current_dir(dir.path()).output().unwrap();
    assert!(reference.status.success());
    let decode = |filename: &str| {
      let output = Command::new(ffmpeg()).args(["-nostdin", "-v", "error", "-i", filename, "-map", "0:a:0", "-f", "f64le", "pipe:1"])
        .current_dir(dir.path()).output().unwrap();
      assert!(output.status.success());
      assert_eq!(output.stdout.len(), 1_536_000);
      output.stdout
    };
    assert!(decode("delivered.nut") == decode("audio.nut"), "continuous stereo sample bytes changed");
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn continuous_audio_failure_stops_the_entire_worker_group() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = continuous_spec(dir.path());
    let mut audio = audio_producer(&spec).unwrap().unwrap();
    let input = audio.args.iter().position(|arg| arg == "-i").unwrap();
    audio.args[input + 1] = "nonexistent_continuous_audio_source".into();
    spec.meta["renderAudio"]["args"] = serde_json::json!(audio.args);
    let registry: Registry = Arc::default();
    let watched = registry.clone();
    let (code, diagnostics) = observed(|observer, _| spawn(&ffmpeg(), &spec, observer, Arc::new(|| Ok(())), watched,
      super::super::Workspace::new(20_000_000_000)));
    assert_ne!(code, 0);
    assert!(diagnostics.contains("continuous audio producer failed"), "{diagnostics}");
    assert!(diagnostics.contains("nonexistent_continuous_audio_source"), "{diagnostics}");
    assert!(registry.lock().unwrap().is_empty());
    assert!(!dir.path().join("audio.nut").exists());
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn continuous_audio_cancellation_reaps_audio_video_and_final_encoding() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = continuous_spec(dir.path());
    spec.args.splice(0..0, strings(&["-re", "-progress", "pipe:1"]));
    let pattern = spec.args.iter().position(|arg| arg == "testsrc2=s=320x180:r=30:d=1").unwrap();
    spec.args[pattern] = "testsrc2=s=320x180:r=30:d=60".into();
    let duration = spec.args.iter().rposition(|arg| arg == "-t").unwrap();
    spec.args[duration + 1] = "60".into();
    let (armed, progress) = mpsc::channel();
    let (ended, completion) = mpsc::channel();
    let observer: Observer = Arc::new(move |event| match event {
      ProcEvent::Stdout(text) if text.contains("frame=") => { let _ = armed.send(()); },
      ProcEvent::Exit(code) => { let _ = ended.send(code); },
      _ => {},
    });
    let registry: Registry = Arc::default();
    let pid = spawn(&ffmpeg(), &spec, observer, Arc::new(|| Ok(())), registry.clone(), super::super::Workspace::new(20_000_000_000)).unwrap();
    let control = registry.lock().unwrap().get(&(spec.id.clone(), pid)).unwrap().clone();
    progress.recv_timeout(Duration::from_secs(10)).expect("continuous render did not reach actual producer progress");
    assert!(cancel(&registry, &spec.id, pid));
    assert_ne!(completion.recv_timeout(Duration::from_secs(10)).expect("continuous audio cancellation left workers running"), Some(0));
    assert!(control.state.lock().unwrap().children.is_empty());
    assert!(registry.lock().unwrap().is_empty());
    assert!(!dir.path().join("audio.nut").exists());
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn single_worker_capture_preserves_video_stereo_and_progress() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = spec(dir.path());
    spec.steps.clear();
    spec.args.splice(0..0, strings(&["-progress", "pipe:1"]));
    let baseline = Command::new(ffmpeg()).args(&spec.args).current_dir(dir.path()).output().unwrap();
    assert!(baseline.status.success());
    let target = dir.path().join("captured.nut");
    spec.meta["_native_scratch_capture"] = serde_json::json!({ "path": target, "used": 0, "limit": 2_000_000 });
    let (code, diagnostics) = observed(|observer, registry| spawn_single(&ffmpeg(), &spec, observer, registry, super::super::Workspace::new(20_000_000_000)));
    assert_eq!(code, 0, "{diagnostics}");
    assert!(diagnostics.contains("frame="));
    assert!(!diagnostics.contains("artdaddy_step="), "single-worker capture must not change the sequence's active step");
    for (stream, format, expected) in [("0:v:0", "rawvideo", 2_592_000), ("0:a:0", "f64le", 768_000)] {
      let decode = |path: &Path| {
        let output = Command::new(ffmpeg()).args(["-nostdin", "-v", "error", "-i"]).arg(path)
          .args(["-map", stream, "-f", format, "pipe:1"]).output().unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout.len(), expected);
        output.stdout
      };
      assert!(decode(&target) == decode(&dir.path().join("part0.nut")), "captured {stream} bytes differ");
    }
  }

  #[test]
  fn capture_setup_refusal_cleans_its_actual_file_before_reusing_capacity() {
    let directory = tempfile::tempdir().unwrap();
    let target = directory.path().join("captured.nut");
    std::fs::write(&target, b"previous verified target").unwrap();
    let workspace = super::super::Workspace::new(2_000_000);
    let mut spec = spec(directory.path());
    spec.steps.clear();
    spec.meta["_native_scratch_capture"] = serde_json::json!({ "path": target, "used": 0, "limit": 2_000_000 });
    let error = spawn_single(&directory.path().join("absent-native-worker"), &spec, Arc::new(|_| {}),
      Arc::default(), workspace.clone()).unwrap_err();
    assert!(!error.is_empty());
    assert_eq!(std::fs::read(&target).unwrap(), b"previous verified target");
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    assert_eq!(workspace.available_bytes() + std::fs::metadata(&target).unwrap().len(), 2_000_000);
  }

  #[test]
  fn complete_captured_media_cannot_hide_failed_install_and_cleanup() {
    let directory = tempfile::tempdir().unwrap();
    let mut spec = spec(directory.path());
    spec.steps.clear();
    spec.args.splice(0..0, strings(&["-progress", "pipe:1"]));
    let baseline = Command::new(ffmpeg()).args(&spec.args).current_dir(directory.path()).output().unwrap();
    assert!(baseline.status.success(), "{}", String::from_utf8_lossy(&baseline.stderr));
    let target = directory.path().join("captured.nut");
    std::fs::write(&target, b"previous verified target").unwrap();
    spec.meta["_native_scratch_capture"] = serde_json::json!({ "path": target, "used": 0, "limit": 2_000_000 });
    let workspace = super::super::Workspace::new(4_000_000);
    let blocker = Arc::new(Mutex::new(None));
    let retained = Arc::new(Mutex::new(None));
    let install_blocker = blocker.clone();
    let save_path = retained.clone();
    let cwd = directory.path().to_path_buf();
    let registry: Registry = Arc::default();
    let watched = registry.clone();
    let owner = workspace.clone();
    let (code, diagnostics) = observed(|observer, _| {
      let blocked: Observer = Arc::new(move |event| {
        if matches!(&event, ProcEvent::Stdout(text) | ProcEvent::Stderr(text) if text.contains("progress=end")) {
          let mut blocker = install_blocker.lock().unwrap();
          if blocker.is_none() {
            let files = std::fs::read_dir(&cwd).unwrap().map(|entry| entry.unwrap().path())
              .filter(|path| path.file_name().unwrap().to_string_lossy().starts_with(".tmp")).collect::<Vec<_>>();
            assert_eq!(files.len(), 1);
            *blocker = Some(CleanupBlocker::open(&files[0]));
            *save_path.lock().unwrap() = Some(files[0].clone());
          }
        }
        observer(event);
      });
      spawn_single(&ffmpeg(), &spec, blocked, watched, owner)
    });
    assert_ne!(code, 0, "complete encoded bytes cannot make failed installation look successful");
    assert!(diagnostics.contains("temporary output cleanup failed; workspace reservation retained"), "{diagnostics}");
    assert!(registry.lock().unwrap().is_empty());
    assert_eq!(std::fs::read(&target).unwrap(), b"previous verified target");
    let temporary = retained.lock().unwrap().clone().expect("the real producer never reached completion");
    let payload = std::fs::metadata(&temporary).unwrap().len();
    assert!(payload > 0);
    assert!(workspace.reserve("cannot-reuse-orphan", 4_000_000 - payload + 1, 1).is_err());
    for (stream, format, expected) in [("0:v:0", "rawvideo", 2_592_000), ("0:a:0", "f64le", 768_000)] {
      let decode = |path: &Path| {
        let output = Command::new(ffmpeg()).args(["-nostdin", "-v", "error", "-i"]).arg(path)
          .args(["-map", stream, "-f", format, "pipe:1"]).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(output.stdout.len(), expected);
        output.stdout
      };
      let actual = decode(&temporary);
      assert_eq!(actual, decode(&directory.path().join("part0.nut")), "retained {stream} is incomplete or different");
      if stream == "0:v:0" {
        assert_ne!(&actual[..320 * 180 * 3 / 2], &actual[actual.len() - 320 * 180 * 3 / 2..]);
      }
    }
    drop(blocker.lock().unwrap().take());
    let key = super::super::Supervisor::workspace_key(directory.path());
    directory.close().unwrap();
    workspace.release_root(&key);
    assert_eq!(workspace.available_bytes(), 4_000_000);
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn single_worker_quota_failure_preserves_previous_target_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = spec(dir.path());
    spec.steps.clear();
    let target = dir.path().join("captured.nut");
    std::fs::write(&target, b"previous verified target").unwrap();
    spec.meta["_native_scratch_capture"] = serde_json::json!({ "path": target, "used": 0, "limit": 50_000 });
    let (code, diagnostics) = observed(|observer, registry| spawn_single(&ffmpeg(), &spec, observer, registry, super::super::Workspace::new(20_000_000_000)));
    assert_ne!(code, 0);
    assert!(diagnostics.contains("scratch budget exceeded"), "{diagnostics}");
    assert_eq!(std::fs::read(&target).unwrap(), b"previous verified target");
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "failed capture left unowned temporary output");
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn shared_workspace_refusal_preserves_previous_bytes_and_other_owned_allocations() {
    let dir = tempfile::tempdir().unwrap();
    let peer = tempfile::tempdir().unwrap();
    let workspace = super::super::Workspace::new(50_000);
    std::fs::write(peer.path().join("retained.bin"), vec![37u8; 32_000]).unwrap();
    workspace.account_existing("peer-render", 32_000, 1).unwrap();
    let mut spec = spec(dir.path());
    spec.steps.clear();
    let target = dir.path().join("captured.nut");
    std::fs::write(&target, b"previous verified target").unwrap();
    spec.meta["_native_scratch_capture"] = serde_json::json!({ "path": target, "used": 0, "limit": 2_000_000 });
    let owner = workspace.clone();
    let (code, diagnostics) = observed(|observer, registry| spawn_single(&ffmpeg(), &spec, observer, registry, owner));
    assert_ne!(code, 0);
    assert!(diagnostics.contains("workspace budget exceeded"), "{diagnostics}");
    assert_eq!(std::fs::read(&target).unwrap(), b"previous verified target");
    assert_eq!(std::fs::read(peer.path().join("retained.bin")).unwrap(), vec![37u8; 32_000]);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    let remaining = 50_000 - 32_000 - b"previous verified target".len() as u64;
    assert!(workspace.reserve("after-failed-capture", remaining, 1).is_ok(), "failed temporary bytes were not released");
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn execution_deadline_stops_single_and_streamed_workers_before_success() {
    for streamed in [false, true] {
      let dir = tempfile::tempdir().unwrap();
      let mut spec = spec(dir.path());
      spec.args.splice(0..0, strings(&["-re"]));
      let pattern = spec.args.iter().position(|arg| arg == "testsrc2=s=320x180:r=30:d=1").unwrap();
      spec.args[pattern] = "testsrc2=s=320x180:r=30:d=60".into();
      let duration = spec.args.iter().rposition(|arg| arg == "-t").unwrap();
      spec.args[duration + 1] = "60".into();
      spec.meta["_native_execution_deadline"] = serde_json::json!(super::super::now_ms() + 2000);
      let previous = dir.path().join("previous-delivery.nut");
      std::fs::write(&previous, b"previous complete output").unwrap();
      if streamed {
        let final_args = spec.steps.last_mut().unwrap();
        let duration = final_args.iter().rposition(|arg| arg == "-t").unwrap();
        final_args[duration + 1] = "61".into();
      } else {
        spec.steps.clear();
        spec.meta["_native_scratch_capture"] = serde_json::json!({ "path": previous, "used": 0, "limit": 20_000_000 });
      }
      let registry: Registry = Arc::default();
      let watched = registry.clone();
      let (code, diagnostics) = observed(|observer, _| {
        if streamed { spawn(&ffmpeg(), &spec, observer, Arc::new(|| Ok(())), watched, super::super::Workspace::new(20_000_000_000)) }
        else { spawn_single(&ffmpeg(), &spec, observer, watched, super::super::Workspace::new(20_000_000_000)) }
      });
      assert_ne!(code, 0, "expired worker reported successful production");
      assert!(diagnostics.contains("execution deadline expired"), "{diagnostics}");
      assert!(registry.lock().unwrap().is_empty());
      assert_eq!(std::fs::read(previous).unwrap(), b"previous complete output");
    }
  }

  // The PC's own floor, watched beside the export's limits. The sampler stands in for the PC's memory, so a test
  // can squeeze it without freezing the machine it runs on; the worker is a real process held by a real watcher.
  // The worker is let finish once the watch has looked one time more than a stop takes (`PC_FLOOR_LOOKS`), or as soon
  // as the watch has stopped the export, whichever comes first: the looks are counted, not timed. A busy PC takes fewer
  // looks in a given time (fewer than four in 0.7 s failed on a busy macOS runner) and decides the same on each one.
  // Also gives back how many looks were taken.
  fn hold_a_worker_while_the_pc_reports(sample: impl Fn() -> Option<u64> + Send + 'static) -> (bool, Result<(), String>, bool, u32) {
    use std::io::{BufRead, Write};
    use std::sync::atomic::{AtomicU32, Ordering};
    let dir = tempfile::Builder::new().prefix("artdaddy-memory-qa-").tempdir().unwrap();
    let looks = Arc::new(AtomicU32::new(0));
    let counted = looks.clone();
    // Counted before the watch reads the answer: a look past `PC_FLOOR_LOOKS` is only ever taken once the watch has
    // decided about the ones before it.
    let control = Control::new(Some(super::super::now_ms() + 120_000), None).unwrap()
      .with_floor_every(1024 * 1024 * 1024, Duration::from_millis(10), move || { counted.fetch_add(1, Ordering::SeqCst); sample() });
    let control = Arc::new(control);
    let args = strings(&["--exact", "jobs::stream::tests::resident_allocator_child", "--ignored", "--nocapture"]);
    let guard: StartGuard = Arc::new(|| Ok(()));
    let worker = control.spawn(&std::env::current_exe().unwrap(), &args, dir.path().to_str(), true, WorkerRole::Single, &guard).unwrap();
    let mut input = worker.child().take_stdin().unwrap();
    let output = worker.child().take_stdout().unwrap();
    let _errors = worker.child().take_stderr().unwrap();
    control.watch(Arc::new(|_| {}));
    let mut output = std::io::BufReader::new(output);
    let mut line = String::new();
    loop {
      line.clear();
      if output.read_line(&mut line).unwrap_or(0) == 0 || line.contains("resident-child-ready") { break; }
    }
    let stopped = || control.state.lock().unwrap_or_else(|error| error.into_inner()).cancelled;
    let end = Instant::now() + Duration::from_secs(30);
    while looks.load(Ordering::SeqCst) <= super::super::budget::PC_FLOOR_LOOKS && !stopped() && Instant::now() < end {
      std::thread::sleep(Duration::from_millis(5));
    }
    // A stop marks the export cancelled before it kills the workers (`Control::stop`), so a worker let finish the moment
    // the mark is seen could still beat the kill (it did once on a Windows runner). Once the watch has stopped the
    // export, the worker is given until `end` to be gone first.
    if stopped() {
      while matches!(worker.child().try_wait(), Ok(None)) && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(5));
      }
    }
    // Then the worker is let finish if it is still there to.
    let _ = input.write_all(&[1]);
    let finished = worker.wait().is_ok();
    let settled = control.settle();
    (finished, settled, dir.path().join("completed.bin").exists(), looks.load(Ordering::SeqCst))
  }

  #[test]
  fn a_pc_squeezed_under_its_floor_stops_the_export_and_leaves_no_final_side_effect() {
    let (finished, settled, completed, _) = hold_a_worker_while_the_pc_reports(|| Some(100 * 1024 * 1024));
    assert!(!finished, "the worker was left running on a PC with 100 MiB left");
    let error = settled.unwrap_err();
    assert!(error.contains("memory floor crossed"), "{error}");
    assert!(error.contains("100 MiB"), "the words say what the PC had: {error}");
    assert!(!completed, "a stopped export must not complete its work");
  }

  #[test]
  fn a_pc_that_keeps_its_floor_lets_the_export_finish() {
    let (finished, settled, completed, looks) = hold_a_worker_while_the_pc_reports(|| Some(8 * 1024 * 1024 * 1024));
    assert!(finished && settled.is_ok() && completed, "{settled:?}");
    assert!(looks > super::super::budget::PC_FLOOR_LOOKS, "the watch looked only {looks} times in 30 s");
  }

  #[test]
  fn a_squeeze_shorter_than_the_looks_it_takes_is_not_a_stop() {
    let looks = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let counted = looks.clone();
    let (finished, settled, completed, _) = hold_a_worker_while_the_pc_reports(move || {
      // Under the floor on the first two looks only: a browser tab that opened and closed.
      Some(if counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < super::super::budget::PC_FLOOR_LOOKS - 1 { 100 * 1024 * 1024 } else { 8 * 1024 * 1024 * 1024 })
    });
    assert!(finished && settled.is_ok() && completed, "{settled:?}");
    assert!(looks.load(std::sync::atomic::Ordering::SeqCst) > super::super::budget::PC_FLOOR_LOOKS, "the watch kept looking after the blip");
  }

  #[test]
  fn a_pc_that_does_not_say_how_much_memory_it_has_is_never_stopped_for_it() {
    let (finished, settled, completed, looks) = hold_a_worker_while_the_pc_reports(|| None);
    assert!(finished && settled.is_ok() && completed, "{settled:?}");
    assert!(looks > super::super::budget::PC_FLOOR_LOOKS, "the watch looked only {looks} times in 30 s");
  }

  #[test]
  fn the_pages_switch_turns_the_floor_off_and_its_silence_leaves_it_on() {
    let root = tempfile::tempdir().unwrap();
    let with = |meta: Option<serde_json::Value>| {
      let mut spec = spec(root.path());
      if let Some(value) = meta { spec.meta["pcFloor"] = value; }
      pc_floor_enabled(&spec)
    };
    assert!(with(None));
    assert!(with(Some(serde_json::json!(true))));
    assert!(!with(Some(serde_json::json!(false))));
    assert!(with(Some(serde_json::json!("no"))), "only a real false switches it off");
    assert!(with(Some(serde_json::json!(0))), "only a real false switches it off");
  }

  #[test]
  fn an_export_started_the_way_the_app_starts_one_is_held_to_the_floor_the_pc_gives_it() {
    let control = Control::new(Some(super::super::now_ms() + 10_000), None).unwrap().with_pc_floor(true, true);
    let (total, free) = super::super::resources::memory_figures();
    match (total, free) {
      (Some(total), Some(_)) => {
        let floor = control.floor.as_ref().expect("a PC that reports its memory gets a floor").lock().unwrap();
        assert!(floor.floor() <= total / 2, "a floor is a share of the PC, never most of it");
        assert!(floor.floor() <= (total / 100 * 6).max(3 * 1024 * 1024 * 1024 / 4), "and never more than the PC asked to keep");
        assert!(floor.holds(), "an export is held still at its floor");
      }
      _ => assert!(control.floor.is_none(), "nothing is invented for a PC that does not say"),
    }
    assert!(Control::new(Some(super::super::now_ms() + 10_000), None).unwrap().with_pc_floor(false, true).floor.is_none());
  }

  fn registered_control(spec: &JobSpec, single: bool) -> Arc<Control> {
    let registry: Registry = Arc::default();
    let observer: Observer = Arc::new(|_| {});
    let workspace = super::super::Workspace::new(20_000_000_000);
    let guard: StartGuard = Arc::new(|| Ok(()));
    let pid = if single { spawn_single(&ffmpeg(), spec, observer, registry.clone(), workspace) }
      else { spawn(&ffmpeg(), spec, observer, guard, registry.clone(), workspace) }.unwrap();
    let control = registry.lock().unwrap().get(&(spec.id.clone(), pid)).cloned().expect("a started export is registered");
    control.stop();
    control
  }

  // The lane decides what the floor does: an export is held still there, any other job the supervisor starts (a
  // thumbnail, a waveform) is stopped there as before. Both engines, as the app starts them. On a system that holds no export
  // (`budget::holds_on`: a Mac) the export is watched and stopped at its floor, as every export was before.
  #[test]
  fn both_engines_hold_an_export_to_the_floor_unless_the_page_switched_it_off() {
    let (total, free) = super::super::resources::memory_figures();
    if total.is_none() || free.is_none() { return; }
    for single in [true, false] {
      for (lane, meta, watched, holds) in [("export", None, true, true), ("export", Some(serde_json::json!(true)), true, true),
        ("export", Some(serde_json::json!(false)), false, false), ("media", None, true, false)] {
        let root = tempfile::tempdir().unwrap();
        let mut admitted = spec(root.path());
        if single { admitted.steps.clear(); }
        admitted.lane = lane.into();
        if let Some(value) = meta.clone() { admitted.meta["pcFloor"] = value; }
        let control = registered_control(&admitted, single);
        assert_eq!(control.floor.is_some(), watched, "single={single}, lane={lane}, meta={meta:?}");
        let held = control.floor.as_ref().is_some_and(|floor| floor.lock().unwrap().holds());
        assert_eq!(held, holds && cfg!(any(windows, target_os = "linux")), "single={single}, lane={lane}, meta={meta:?}");
      }
    }
  }

  // The system decides too: an export is held still at the floor on Windows and Linux, and on a Mac it is stopped there
  // exactly as before exports were held, as on any system the hold was never proven on (`budget::holds_on`). Each system is
  // given, not read from the PC the test runs on, so every runner checks them all.
  #[test]
  fn an_export_is_held_at_the_floor_on_windows_and_linux_and_stopped_there_on_a_mac_as_before() {
    let root = tempfile::tempdir().unwrap();
    let on_lane = |lane: &str| { let mut admitted = spec(root.path()); admitted.lane = lane.into(); admitted };
    let (export, media) = (on_lane(super::super::EXPORT_LANE), on_lane("media"));
    for (os, holds) in [("windows", true), ("linux", true), ("macos", false), ("ios", false), ("freebsd", false), ("android", false)] {
      assert_eq!(holds_at_floor_on(&export, os), holds, "an export on {os}");
      assert!(!holds_at_floor_on(&media, os), "a job that is not an export, on {os}");
    }
    // The app asks about the system it runs on; and the hold's own tests, which freeze real processes, run on exactly the
    // systems that hold an export (`where_exports_are_held!` here, `freeze_tests` beside the freeze).
    assert_eq!(holds_at_floor(&export), holds_at_floor_on(&export, std::env::consts::OS));
    assert_eq!(super::super::budget::holds_on(std::env::consts::OS), cfg!(any(windows, target_os = "linux")),
      "the hold's tests must run where exports are held, and only there");
  }

  // Held at the PC's floor (art-daddy/backlog#600): an export's workers are frozen there rather than stopped, so an export
  // that would have started over from nothing goes on from where it was. The PC's memory is scripted; the workers are real
  // processes (`resident_allocator_child`, which keeps 64 MiB until it is told to finish), held by a real watch.
  //
  // Everything up to the end of `where_exports_are_held!` exists only on the systems that hold an export
  // (`budget::holds_on`): these tests freeze real processes, which nothing may do on a Mac.
  macro_rules! where_exports_are_held { ($($item:item)*) => { $(#[cfg(any(windows, target_os = "linux"))] $item)* }; }

  where_exports_are_held! {
  use std::sync::atomic::{AtomicU32, AtomicU64};

  const MIB: u64 = 1024 * 1024;
  const FLOOR: u64 = 1024 * MIB;
  /// Under the floor.
  const SHORT: u64 = 100 * MIB;
  /// Well over the floor and its margin.
  const PLENTY: u64 = 8 * 1024 * MIB;
  /// How long a test waits for what must come soon.
  const PATIENCE: Duration = Duration::from_secs(10);

  /// The export's hold, made quick: room is waited out for 300 ms rather than 10 s.
  fn quick_hold(limit: Duration) -> super::super::budget::Hold {
    super::super::budget::Hold { margin: 256 * MIB, settle: Duration::from_millis(300), limit }
  }

  /// A control that holds its work still at `FLOOR`, looking at the PC's memory through `sample`.
  fn held_at_floor(hold: super::super::budget::Hold, sample: impl Fn() -> Option<u64> + Send + 'static) -> Arc<Control> {
    Arc::new(Control::new(Some(super::super::now_ms() + 120_000), None).unwrap()
      .with_floor_watch(super::super::budget::FloorWatch::holding(FLOOR, hold), Duration::from_millis(10), sample))
  }

  /// The PC's memory, as the test sets it.
  fn reading(memory: &Arc<AtomicU64>) -> impl Fn() -> Option<u64> + Send + 'static {
    let memory = memory.clone();
    move || Some(memory.load(Ordering::SeqCst))
  }

  /// What the page is told on the job's output.
  fn recorder() -> (Observer, mpsc::Receiver<String>) {
    let (sender, receiver) = mpsc::channel();
    (Arc::new(move |event: ProcEvent| if let ProcEvent::Stdout(text) = event { let _ = sender.send(text); }), receiver)
  }

  fn held_pids(control: &Control) -> Vec<u32> {
    let state = control.state.lock().unwrap();
    let mut pids = state.held.as_ref().map(|held| held.workers.keys().copied().collect::<Vec<_>>()).unwrap_or_default();
    pids.sort_unstable();
    pids
  }

  /// Marks until `mark`, which must come within `PATIENCE`; every other mark must be `other`.
  fn until_mark(marks: &mpsc::Receiver<String>, mark: &str, other: &str) {
    let until = Instant::now() + PATIENCE;
    loop {
      let seen = marks.recv_timeout(until.saturating_duration_since(Instant::now()))
        .unwrap_or_else(|_| panic!("no {mark:?} within {PATIENCE:?}"));
      if seen == mark { return; }
      assert_eq!(seen, other);
    }
  }

  /// One worker of a held export.
  struct Allocator {
    // Dropped first, so that the worker is gone before its pipes close and its folder is removed.
    worker: TrackedChild,
    input: Option<std::process::ChildStdin>,
    // Kept open until the worker has gone: the test harness in it prints its result as it ends.
    _output: std::process::ChildStdout,
    _errors: std::process::ChildStderr,
    dir: tempfile::TempDir,
  }

  impl Allocator {
    /// Started by `control` as the app starts a worker; `ready` waits until it holds its memory.
    fn start(control: &Arc<Control>, ready: bool) -> Self { Self::start_in(control, qa_dir(), no_check(), ready) }

    /// `start`, in `dir`, the start checked by `guard` (the export's source checks).
    fn start_in(control: &Arc<Control>, dir: tempfile::TempDir, guard: StartGuard, ready: bool) -> Self {
      Self::try_start_in(control, dir, guard, ready).unwrap()
    }

    fn try_start_in(control: &Arc<Control>, dir: tempfile::TempDir, guard: StartGuard, ready: bool) -> Result<Self, String> {
      use std::io::BufRead;
      let args = strings(&["--exact", "jobs::stream::tests::resident_allocator_child", "--ignored", "--nocapture"]);
      let worker = control.spawn(&std::env::current_exe().unwrap(), &args, dir.path().to_str(), true, WorkerRole::PartitionProducer, &guard)?;
      let input = worker.child().take_stdin();
      let mut output = worker.child().take_stdout().unwrap();
      let errors = worker.child().take_stderr().unwrap();
      if ready {
        let mut lines = std::io::BufReader::new(&mut output);
        let mut line = String::new();
        loop {
          line.clear();
          assert_ne!(lines.read_line(&mut line).unwrap(), 0, "the worker ended before it was ready");
          if line.contains("resident-child-ready") { break; }
        }
      }
      Ok(Self { worker, input, _output: output, _errors: errors, dir })
    }

    fn pid(&self) -> u32 { self.worker.child().id() }

    /// Told to finish: it writes `completed.bin` and ends, once it can run.
    fn tell(&mut self) {
      use std::io::Write;
      self.input.as_mut().expect("the worker's input").write_all(&[1]).unwrap();
    }

    fn running(&self) -> bool { matches!(self.worker.child().try_wait(), Ok(None)) }

    fn completed(&self) -> Option<Vec<u8>> { std::fs::read(self.dir.path().join("completed.bin")).ok() }

    /// Whether it ended within `PATIENCE`. One that did not is stopped, so that the test fails rather than hangs.
    fn ends(&self, control: &Control) -> bool {
      let until = Instant::now() + PATIENCE;
      while self.running() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
      if !self.running() { return true; }
      control.stop_for("the test stopped waiting");
      false
    }

    /// Its end, as the app reads it.
    fn wait(self) -> Result<(), Failure> {
      let Self { worker, .. } = self;
      worker.wait()
    }
  }

  /// A folder of its own for one test worker (`resident_allocator_child` runs only in one).
  fn qa_dir() -> tempfile::TempDir { tempfile::Builder::new().prefix("artdaddy-memory-qa-").tempdir().unwrap() }

  /// A source check that passes at once.
  fn no_check() -> StartGuard { Arc::new(|| Ok(())) }

  /// How many processes `control` has started, as the system counts them: on Windows every process its job has had, the console
  /// host Windows starts with each worker included; elsewhere none are counted (`started_in` reads the folders instead).
  fn counted(control: &Control) -> u32 {
    #[cfg(windows)]
    { control.budget.processes().unwrap() }
    #[cfg(not(windows))]
    { let _ = control; 0 }
  }

  /// Whether `control` has started a worker in `dir`, as the system tells: on Windows, more processes than `before` (`counted`
  /// before the worker was asked for) in the export's own job; on Linux, a process whose folder is `dir`.
  fn started_in(control: &Control, dir: &Path, before: u32) -> bool {
    #[cfg(windows)]
    { let _ = dir; counted(control) > before }
    #[cfg(target_os = "linux")]
    {
      let _ = (control, before);
      // The folder is gone once a start that failed has dropped it; a process still in it would show as "<folder> (deleted)".
      let dir = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
      let deleted = std::path::PathBuf::from(format!("{} (deleted)", dir.display()));
      std::fs::read_dir("/proc").unwrap().flatten().filter_map(|entry| entry.file_name().to_str()?.parse::<u32>().ok())
        .any(|pid| std::fs::read_link(format!("/proc/{pid}/cwd")).is_ok_and(|cwd| cwd == dir || cwd == deleted))
    }
  }

  /// A source check that does not come back, as one reading a disk that has stopped answering does, until the test opens it. It
  /// says when a check has begun, and counts the checks; after 30 s it gives up, so that a failing test cannot hang.
  struct Gate { open: Arc<(Mutex<bool>, Condvar)>, begun: mpsc::Receiver<()>, calls: Arc<AtomicU32> }

  impl Gate {
    fn new() -> (Self, StartGuard) {
      let open = Arc::new((Mutex::new(false), Condvar::new()));
      let calls = Arc::new(AtomicU32::new(0));
      let (began, begun) = mpsc::channel();
      let (gate, counted) = (open.clone(), calls.clone());
      let guard: StartGuard = Arc::new(move || {
        counted.fetch_add(1, Ordering::SeqCst);
        let _ = began.send(());
        let (lock, opened) = &*gate;
        let open = opened.wait_timeout_while(lock.lock().unwrap(), Duration::from_secs(30), |open| !*open).unwrap().0;
        if *open { Ok(()) } else { Err("the source check was never let through".into()) }
      });
      (Self { open, begun, calls }, guard)
    }

    /// Until a check has begun.
    fn begun(&self) { self.begun.recv_timeout(PATIENCE).expect("no source check began"); }

    /// Lets every check through, now and from now on.
    fn open(&self) {
      *self.open.0.lock().unwrap() = true;
      self.open.1.notify_all();
    }

    fn calls(&self) -> u32 { self.calls.load(Ordering::SeqCst) }
  }

  /// Runs `work` on a thread of its own: its result within `PATIENCE`, or `None` when it is still running then.
  fn within_patience<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (done, result) = mpsc::channel();
    std::thread::spawn(move || { let _ = done.send(work()); });
    result.recv_timeout(PATIENCE).ok()
  }

  // At the floor an export is held still, not stopped: its worker keeps its memory and does nothing while the PC is short,
  // the page is told so at once and again while it lasts, and the export goes on from where it was once the PC has had room
  // for long enough. Room over the floor but inside its margin is not enough.
  #[test]
  fn an_export_held_at_the_floor_goes_on_once_the_pc_has_room_again() {
    let memory = Arc::new(AtomicU64::new(PLENTY));
    let control = held_at_floor(quick_hold(Duration::from_secs(60)), reading(&memory));
    let mut worker = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    // Before the PC is short, so before the first mark: a test that hears of a mark late cannot take a later one for an early one.
    let short = Instant::now();
    memory.store(SHORT, Ordering::SeqCst);
    assert_eq!(marks.recv_timeout(PATIENCE).as_deref(), Ok(PAUSED_MARK), "the export was not held");
    assert_eq!(held_pids(&control), [worker.pid()]);
    worker.tell();
    std::thread::sleep(Duration::from_secs(1));
    assert!(worker.running() && worker.completed().is_none(), "a held worker went on");
    memory.store(FLOOR + 100 * MIB, Ordering::SeqCst);
    assert_eq!(marks.recv_timeout(activity::MARK_EVERY + PATIENCE).as_deref(), Ok(PAUSED_MARK), "the page was not told again");
    assert!(short.elapsed() >= activity::MARK_EVERY / 2, "the page was told again at once: {:?} after the PC was short", short.elapsed());
    assert!(worker.running() && worker.completed().is_none(), "room inside the floor's margin let the export go");
    memory.store(PLENTY, Ordering::SeqCst);
    until_mark(&marks, RESUMED_MARK, PAUSED_MARK);
    assert!(worker.ends(&control), "the worker did not go on once let go");
    assert_eq!(worker.completed(), Some(vec![37; 32]));
    assert!(worker.wait().is_ok());
    assert_eq!(control.settle(), Ok(()));
    assert!(control.state.lock().unwrap().held.is_none());
  }

  // A dip that outlasts its limit stops the export as the floor stopped it before exports were held, with the same words and
  // what the PC had at the last look. The held worker is ended without ever going on. The limit is counted from the hold, which
  // comes after the dip's first look: so from that look the stop comes no sooner than the limit, however late this test hears of
  // the hold (on a busy PC it heard of it 0.87 s late and took the stop for an early one).
  #[test]
  fn an_export_held_past_its_limit_is_stopped_as_before() {
    let limit = Duration::from_secs(1);
    let dip = Arc::new(Mutex::new(None::<Instant>));
    let first_look = dip.clone();
    let control = held_at_floor(quick_hold(limit), move || {
      first_look.lock().unwrap().get_or_insert_with(Instant::now);
      Some(SHORT)
    });
    let mut worker = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    assert_eq!(marks.recv_timeout(PATIENCE).as_deref(), Ok(PAUSED_MARK), "the export was not held");
    worker.tell();
    assert!(worker.ends(&control), "the export was held past its limit");
    let dipped = dip.lock().unwrap().expect("the watch looked at the PC");
    assert!(dipped.elapsed() >= limit, "the export was stopped before its limit: {:?} after the dip began", dipped.elapsed());
    assert_eq!(worker.completed(), None, "a stopped export's worker went on");
    let ended = worker.wait().unwrap_err();
    assert_eq!(ended.weight, Weight::KnockOn, "{}", ended.text);
    let error = control.settle().unwrap_err();
    assert!(error.contains("memory floor crossed") && error.contains("100 MiB"), "{error}");
    assert!(marks.try_iter().all(|mark| mark == PAUSED_MARK), "a stopped export was said to go on");
  }

  // The opposite order: the PC is short on fewer looks in a row than a hold takes, then has room. Nothing is held, and the
  // page is told nothing.
  #[test]
  fn a_squeeze_shorter_than_the_looks_a_hold_takes_holds_nothing() {
    let looks = Arc::new(AtomicU32::new(0));
    let counted = looks.clone();
    let control = held_at_floor(super::super::budget::Hold::EXPORT, move || {
      Some(if counted.fetch_add(1, Ordering::SeqCst) < super::super::budget::PC_FLOOR_LOOKS - 1 { SHORT } else { PLENTY })
    });
    let mut worker = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    // Counted before the watch reads the answer: once a look past `PC_FLOOR_LOOKS` is taken, the ones before it are decided.
    let until = Instant::now() + PATIENCE;
    while looks.load(Ordering::SeqCst) <= super::super::budget::PC_FLOOR_LOOKS && Instant::now() < until {
      std::thread::sleep(Duration::from_millis(5));
    }
    assert!(looks.load(Ordering::SeqCst) > super::super::budget::PC_FLOOR_LOOKS, "the watch stopped looking");
    assert!(control.state.lock().unwrap().held.is_none(), "a blip held the export");
    worker.tell();
    assert!(worker.ends(&control), "the worker did not finish");
    assert_eq!(worker.completed(), Some(vec![37; 32]));
    assert!(worker.wait().is_ok());
    assert_eq!(control.settle(), Ok(()));
    assert_eq!(marks.try_iter().collect::<Vec<_>>(), Vec::<String>::new(), "the page was told of a hold that never was");
  }

  // The person cancels while the export is held: its frozen worker is ended without going on, the report says cancelled, and
  // nothing is left held. The page hears of the hold on a thread of the watch's own, and a cancel made from there goes through.
  #[test]
  fn a_cancel_while_held_ends_the_held_workers_and_says_cancelled() {
    use std::io::Write;
    let control = held_at_floor(quick_hold(Duration::from_secs(60)), || Some(SHORT));
    let mut worker = Allocator::start(&control, true);
    let pid = worker.pid();
    let registry: Registry = Arc::default();
    registry.lock().unwrap().insert(("held-export".into(), pid), control.clone());
    let input = Mutex::new(worker.input.take());
    let once = AtomicBool::new(false);
    let (sender, cancelled) = mpsc::channel();
    let observer: Observer = Arc::new(move |event: ProcEvent| {
      if !matches!(&event, ProcEvent::Stdout(text) if text == PAUSED_MARK) || once.swap(true, Ordering::SeqCst) { return; }
      // Told to finish first, so that a worker let go rather than ended would show it.
      let _ = input.lock().unwrap().as_mut().unwrap().write_all(&[1]);
      let registry = registry.clone();
      let (done, result) = mpsc::channel();
      std::thread::spawn(move || { let _ = done.send(cancel(&registry, "held-export", pid)); });
      let _ = sender.send(result.recv_timeout(PATIENCE));
    });
    control.watch(observer);
    assert_eq!(cancelled.recv_timeout(PATIENCE * 2), Ok(Ok(true)), "the cancel did not go through");
    assert!(worker.ends(&control), "a cancelled held worker was left running");
    assert_eq!(worker.completed(), None, "a cancelled held worker went on");
    let ended = worker.wait().unwrap_err();
    assert_eq!(ended.weight, Weight::KnockOn, "{}", ended.text);
    let error = control.settle().unwrap_err();
    assert!(error.contains("cancelled") && !error.contains("memory floor"), "{error}");
    let state = control.state.lock().unwrap();
    assert!(state.held.is_none() && state.children.is_empty());
  }

  // A worker the export starts while it is held (the next partition's producer, the audio) does not start until the export goes
  // on: no process of it exists while the export is held, so not even its first step can run (art-daddy/artdaddy#197's review:
  // one started and then held could decode and allocate first). It starts, and finishes, once the PC has room.
  #[test]
  fn a_worker_started_while_the_export_is_held_starts_only_once_it_goes_on() {
    let memory = Arc::new(AtomicU64::new(SHORT));
    let control = held_at_floor(quick_hold(Duration::from_secs(60)), reading(&memory));
    let mut first = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    assert_eq!(marks.recv_timeout(PATIENCE).as_deref(), Ok(PAUSED_MARK), "the export was not held");
    let dir = qa_dir();
    let late = dir.path().to_owned();
    let others = counted(&control);
    let starting = { let control = control.clone(); std::thread::spawn(move || Allocator::start_in(&control, dir, no_check(), false)) };
    let until = Instant::now() + Duration::from_secs(2);
    while Instant::now() < until {
      assert!(!started_in(&control, &late, others), "a worker of the export started while the export was held");
      assert!(!late.join("started.bin").exists(), "a worker of the export took its first step while the export was held");
      std::thread::sleep(Duration::from_millis(20));
    }
    memory.store(PLENTY, Ordering::SeqCst);
    until_mark(&marks, RESUMED_MARK, PAUSED_MARK);
    let mut second = starting.join().unwrap();
    first.tell();
    second.tell();
    assert!(first.ends(&control) && second.ends(&control), "the workers did not go on");
    assert_eq!(first.completed(), Some(vec![37; 32]));
    assert_eq!(second.completed(), Some(vec![37; 32]));
    assert!(late.join("started.bin").exists());
    assert!(first.wait().is_ok() && second.wait().is_ok());
    assert_eq!(control.settle(), Ok(()));
  }

  // The opposite order, and the orders between: the next worker is started just as the export is held. Whichever comes first,
  // from the moment the page is told the export is held, every worker of it is held and none starts until it goes on.
  #[test]
  fn a_worker_started_just_as_the_export_is_held_is_held_with_it_or_starts_once_it_goes_on() {
    for round in 0..4u64 {
      let memory = Arc::new(AtomicU64::new(PLENTY));
      let control = held_at_floor(quick_hold(Duration::from_secs(60)), reading(&memory));
      let mut first = Allocator::start(&control, true);
      let (observer, marks) = recorder();
      control.watch(observer);
      let dir = qa_dir();
      let late = dir.path().to_owned();
      let others = counted(&control);
      memory.store(SHORT, Ordering::SeqCst);
      // A hold comes `PC_FLOOR_LOOKS` looks after the PC is short, 10 ms apart: the start comes before it, about with it, or after it.
      std::thread::sleep(Duration::from_millis(round * 12));
      let starting = { let control = control.clone(); std::thread::spawn(move || Allocator::start_in(&control, dir, no_check(), false)) };
      assert_eq!(marks.recv_timeout(PATIENCE).as_deref(), Ok(PAUSED_MARK), "round {round}: the export was not held");
      first.tell();
      let (starting, before) = if started_in(&control, &late, others) {
        // Started before the hold: held with the rest.
        let mut second = starting.join().unwrap();
        assert!(held_pids(&control).contains(&second.pid()), "round {round}: a worker started before the hold was not held");
        second.tell();
        std::thread::sleep(Duration::from_secs(1));
        assert!(second.completed().is_none(), "round {round}: a held worker went on");
        (None, Some(second))
      } else {
        let until = Instant::now() + Duration::from_secs(1);
        while Instant::now() < until {
          assert!(!started_in(&control, &late, others), "round {round}: a worker of the export started while it was held");
          std::thread::sleep(Duration::from_millis(20));
        }
        (Some(starting), None)
      };
      assert!(first.completed().is_none(), "round {round}: a held worker went on");
      memory.store(PLENTY, Ordering::SeqCst);
      until_mark(&marks, RESUMED_MARK, PAUSED_MARK);
      let second = before.unwrap_or_else(|| {
        let mut second = starting.expect("the start").join().unwrap();
        second.tell();
        second
      });
      assert!(first.ends(&control) && second.ends(&control), "round {round}: the workers did not go on");
      assert_eq!(first.completed(), Some(vec![37; 32]));
      assert_eq!(second.completed(), Some(vec![37; 32]));
      assert!(first.wait().is_ok() && second.wait().is_ok());
      assert_eq!(control.settle(), Ok(()));
    }
  }

  // A worker's start checks the export's sources first, and that check can block (a disk that stopped answering). While it does,
  // the export is held and goes on as ever; and since the sources were checked before the hold, they are checked again after it
  // before the worker starts.
  #[test]
  fn a_worker_whose_source_check_blocks_holds_up_neither_the_hold_nor_its_end_and_is_checked_again_after_it() {
    let memory = Arc::new(AtomicU64::new(PLENTY));
    let control = held_at_floor(quick_hold(Duration::from_secs(60)), reading(&memory));
    let mut first = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    let (gate, check) = Gate::new();
    let dir = qa_dir();
    let starting = { let control = control.clone(); std::thread::spawn(move || Allocator::start_in(&control, dir, check, false)) };
    gate.begun();
    memory.store(SHORT, Ordering::SeqCst);
    assert_eq!(marks.recv_timeout(PATIENCE).as_deref(), Ok(PAUSED_MARK), "the export was not held while a worker's source check blocked");
    memory.store(PLENTY, Ordering::SeqCst);
    until_mark(&marks, RESUMED_MARK, PAUSED_MARK);
    gate.open();
    let mut second = starting.join().unwrap();
    assert_eq!(gate.calls(), 2, "the sources checked before the hold were taken as still good after it");
    first.tell();
    second.tell();
    assert!(first.ends(&control) && second.ends(&control), "the workers did not finish");
    assert_eq!(second.completed(), Some(vec![37; 32]));
    assert!(first.wait().is_ok() && second.wait().is_ok());
    assert_eq!(control.settle(), Ok(()));
  }

  // Cancel while the export is held and a worker's source check blocks: it goes through at once, ends the held worker without
  // letting it go on, and the worker whose check blocked never starts.
  #[test]
  fn a_cancel_goes_through_while_the_export_is_held_and_a_source_check_blocks() {
    let memory = Arc::new(AtomicU64::new(PLENTY));
    let control = held_at_floor(quick_hold(Duration::from_secs(60)), reading(&memory));
    let mut first = Allocator::start(&control, true);
    let registry: Registry = Arc::default();
    registry.lock().unwrap().insert(("held-export".into(), first.pid()), control.clone());
    let (observer, marks) = recorder();
    control.watch(observer);
    let (gate, check) = Gate::new();
    let dir = qa_dir();
    let late = dir.path().to_owned();
    let others = counted(&control);
    let starting = { let control = control.clone(); std::thread::spawn(move || Allocator::try_start_in(&control, dir, check, false).map(|_| ())) };
    gate.begun();
    memory.store(SHORT, Ordering::SeqCst);
    let held = marks.recv_timeout(PATIENCE);
    first.tell();
    let pid = first.pid();
    let cancelled = { let registry = registry.clone(); within_patience(move || cancel(&registry, "held-export", pid)) };
    assert_eq!(cancelled, Some(true), "the cancel waited for a worker's source check");
    assert_eq!(held.as_deref(), Ok(PAUSED_MARK), "the export was not held while a worker's source check blocked");
    assert!(first.ends(&control), "a cancelled held worker was left running");
    assert_eq!(first.completed(), None, "a cancelled held worker went on");
    gate.open();
    assert!(starting.join().unwrap().is_err(), "a worker started after the cancel");
    assert_eq!(gate.calls(), 1);
    assert!(!started_in(&control, &late, others) && !late.join("started.bin").exists(), "a worker started after the cancel");
    assert_eq!(first.wait().unwrap_err().weight, Weight::KnockOn);
    let error = control.settle().unwrap_err();
    assert!(error.contains("cancelled") && !error.contains("memory floor"), "{error}");
    let state = control.state.lock().unwrap();
    assert!(state.held.is_none() && state.children.is_empty());
  }

  // The hold's limit stops the export as before while a worker's source check blocks.
  #[test]
  fn an_export_held_past_its_limit_is_stopped_while_a_source_check_blocks() {
    let memory = Arc::new(AtomicU64::new(PLENTY));
    let control = held_at_floor(quick_hold(Duration::from_secs(1)), reading(&memory));
    let mut first = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    let (gate, check) = Gate::new();
    let dir = qa_dir();
    let starting = { let control = control.clone(); std::thread::spawn(move || Allocator::try_start_in(&control, dir, check, false).map(|_| ())) };
    gate.begun();
    memory.store(SHORT, Ordering::SeqCst);
    let held = marks.recv_timeout(PATIENCE);
    first.tell();
    assert!(first.ends(&control), "the hold's limit did not stop the export while a worker's source check blocked");
    assert_eq!(held.as_deref(), Ok(PAUSED_MARK), "the export was not held while a worker's source check blocked");
    assert_eq!(first.completed(), None, "a stopped export's worker went on");
    gate.open();
    assert!(starting.join().unwrap().is_err(), "a worker of a stopped export started");
    assert_eq!(first.wait().unwrap_err().weight, Weight::KnockOn);
    let error = control.settle().unwrap_err();
    assert!(error.contains("memory floor crossed"), "{error}");
  }

  // A worker that ends while another's source check blocks is seen at once: its end is not kept waiting for the check.
  #[test]
  fn a_worker_that_ends_while_a_source_check_blocks_is_seen_at_once() {
    let control = held_at_floor(quick_hold(Duration::from_secs(60)), || Some(PLENTY));
    let mut first = Allocator::start(&control, true);
    control.watch(Arc::new(|_| {}));
    let (gate, check) = Gate::new();
    let dir = qa_dir();
    let starting = { let control = control.clone(); std::thread::spawn(move || Allocator::start_in(&control, dir, check, false)) };
    gate.begun();
    first.tell();
    assert!(first.ends(&control), "the worker did not finish");
    assert_eq!(first.completed(), Some(vec![37; 32]));
    let ended = within_patience(move || first.wait().is_ok());
    let seen = control.state.lock().map(|state| state.children.len()).ok();
    gate.open();
    assert_eq!(ended, Some(true), "a worker's end waited for another worker's source check");
    assert_eq!(seen, Some(0), "an ended worker was still counted while another's source check blocked");
    let mut second = starting.join().unwrap();
    second.tell();
    assert!(second.ends(&control));
    assert!(second.wait().is_ok());
    assert_eq!(control.settle(), Ok(()));
  }

  // A held worker that something else ends (the person, from the PC's task manager; the PC itself, out of memory): the export
  // cannot go on without it, so it is stopped at once rather than held to its limit, and what it reports is the worker's own
  // end, not the floor.
  #[test]
  fn a_held_worker_that_something_else_ends_stops_the_export_at_once() {
    let control = held_at_floor(quick_hold(Duration::from_secs(60)), || Some(SHORT));
    let worker = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    assert_eq!(marks.recv_timeout(PATIENCE).as_deref(), Ok(PAUSED_MARK), "the export was not held");
    worker.worker.child().kill().unwrap();
    let stopped = || control.state.lock().unwrap().cancelled;
    let until = Instant::now() + PATIENCE;
    while !stopped() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
    assert!(stopped(), "an export whose held worker was ended stayed held");
    assert!(held_pids(&control).is_empty());
    assert!(worker.ends(&control));
    let ended = worker.wait().unwrap_err();
    assert_eq!(ended.weight, Weight::Cause, "{}", ended.text);
    assert!(ended.text.contains("worker exited with"), "{}", ended.text);
    assert_eq!(control.settle(), Ok(()), "the export's end is its worker's, not the floor's");
  }

  // The same, when the worker is ended just before the PC has room again: the look that would let the export go finds it gone,
  // so the export is stopped with the worker's own end and is never said to go on (a later item of art-daddy/artdaddy#197's
  // review). The PC's memory is given one look at a time, so no other look comes between the end and the room.
  #[test]
  fn a_held_worker_ended_just_before_the_pc_has_room_stops_the_export_rather_than_letting_it_go() {
    let (readings, looks) = mpsc::channel::<u64>();
    let hold = super::super::budget::Hold { margin: 256 * MIB, settle: Duration::ZERO, limit: Duration::from_secs(60) };
    let control = Arc::new(Control::new(Some(super::super::now_ms() + 120_000), None).unwrap()
      .with_floor_watch(super::super::budget::FloorWatch::holding(FLOOR, hold), Duration::from_millis(10), move || looks.recv().ok()));
    let worker = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    for _ in 0..super::super::budget::PC_FLOOR_LOOKS { readings.send(SHORT).unwrap(); }
    assert_eq!(marks.recv_timeout(PATIENCE).as_deref(), Ok(PAUSED_MARK), "the export was not held");
    worker.worker.child().kill().unwrap();
    let until = Instant::now() + PATIENCE;
    while worker.running() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
    readings.send(PLENTY).unwrap();
    let stopped = || control.state.lock().unwrap().cancelled;
    let until = Instant::now() + PATIENCE;
    while !stopped() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
    assert!(marks.try_iter().all(|mark| mark == PAUSED_MARK), "an export whose held worker had been ended was said to go on");
    assert!(stopped(), "an export whose held worker had been ended went on without it");
    drop(readings);
    let ended = worker.wait().unwrap_err();
    assert_eq!(ended.weight, Weight::Cause, "{}", ended.text);
    assert_eq!(control.settle(), Ok(()), "the export's end is its worker's, not the floor's");
  }

  /// A control held at `FLOOR` whose PC readings the test gives one look at a time (`readings`), room waited out for no time at
  /// all: what the watch decides on one look is decided on that look alone.
  fn held_look_by_look() -> (Arc<Control>, mpsc::Sender<u64>) {
    let (readings, looks) = mpsc::channel::<u64>();
    let hold = super::super::budget::Hold { margin: 256 * MIB, settle: Duration::ZERO, limit: Duration::from_secs(60) };
    let control = Arc::new(Control::new(Some(super::super::now_ms() + 120_000), None).unwrap()
      .with_floor_watch(super::super::budget::FloorWatch::holding(FLOOR, hold), Duration::from_millis(10), move || looks.recv().ok()));
    (control, readings)
  }

  /// Until `control` has been stopped, within `PATIENCE`; whether it was.
  fn stopped_within_patience(control: &Control) -> bool {
    let stopped = || control.state.lock().unwrap().cancelled;
    let until = Instant::now() + PATIENCE;
    while !stopped() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
    stopped()
  }

  // The export's own memory guard refuses it on the very look at which the PC has room again (art-daddy/artdaddy#197's review,
  // round 2: the hold was let go, and a worker waiting to start was told it could, before the stop). The refusal wins: the held
  // worker, with work ready, is ended still held and never runs again; the worker waiting to start never starts; the page is
  // never told the export goes on; and the end reported is the memory guard's. The guard's limit is read on the look it decides
  // on, so lowering it while the watch waits for that look puts both on one look; and letting a hold go is made to last a
  // second (`let_go`), so that a worker let go has the time to show it ran.
  #[test]
  fn a_memory_guard_refusal_on_the_look_the_pc_has_room_stops_the_export_with_its_workers_still_held() {
    let (control, readings) = held_look_by_look();
    *control.let_go.lock().unwrap() = Some(Box::new(|| std::thread::sleep(Duration::from_secs(1))));
    let mut held = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    for _ in 0..super::super::budget::PC_FLOOR_LOOKS { readings.send(SHORT).unwrap(); }
    assert_eq!(marks.recv_timeout(PATIENCE).as_deref(), Ok(PAUSED_MARK), "the export was not held");
    held.tell();
    let dir = qa_dir();
    let late = dir.path().to_owned();
    let others = counted(&control);
    let waiting = { let control = control.clone(); std::thread::spawn(move || Allocator::try_start_in(&control, dir, no_check(), false).map(|_| ())) };
    std::thread::sleep(Duration::from_millis(200));
    assert!(!waiting.is_finished(), "a worker started while the export was held");
    control.resident_limit.store(0, Ordering::SeqCst);
    readings.send(PLENTY).unwrap();
    assert!(stopped_within_patience(&control), "an export its memory guard refused was not stopped");
    assert!(held.ends(&control), "a held worker of an export its memory guard refused was left running");
    assert_eq!(held.completed(), None, "a held worker of an export its memory guard refused went on");
    assert!(waiting.join().unwrap().is_err(), "a worker started after the memory guard refused the export");
    assert!(!started_in(&control, &late, others) && !late.join("started.bin").exists(), "a worker started after the memory guard refused the export");
    assert!(marks.try_iter().all(|mark| mark == PAUSED_MARK), "an export its memory guard refused was said to go on");
    assert_eq!(held.wait().unwrap_err().weight, Weight::KnockOn);
    drop(readings);
    let error = control.settle().unwrap_err();
    assert!(error.contains("render resident memory budget exceeded"), "{error}");
  }

  // A held worker that something else ends, already taken off the export's books by its own reaper (the app's wait on it,
  // `TrackedChild::wait`), just before the PC has room again (the review's later item: the look that let the export go found no
  // trace of it). The export is stopped with that worker's own end: its other held worker, with work ready, is ended without
  // running again, and the page is never told the export goes on.
  #[test]
  fn a_held_worker_reaped_just_before_the_pc_has_room_stops_the_export_without_letting_the_others_go() {
    let (control, readings) = held_look_by_look();
    let ended = Allocator::start(&control, true);
    let mut other = Allocator::start(&control, true);
    let (observer, marks) = recorder();
    control.watch(observer);
    for _ in 0..super::super::budget::PC_FLOOR_LOOKS { readings.send(SHORT).unwrap(); }
    assert_eq!(marks.recv_timeout(PATIENCE).as_deref(), Ok(PAUSED_MARK), "the export was not held");
    assert_eq!(held_pids(&control).len(), 2, "both workers were not held");
    other.tell();
    ended.worker.child().kill().unwrap();
    let reaped = ended.wait().unwrap_err();
    readings.send(PLENTY).unwrap();
    let stopped = stopped_within_patience(&control);
    assert!(marks.try_iter().all(|mark| mark == PAUSED_MARK), "an export whose held worker had been ended and reaped was said to go on");
    assert!(stopped, "an export whose held worker had been ended and reaped went on without it");
    assert!(other.ends(&control), "a held worker of a stopped export was left running");
    assert_eq!(other.completed(), None, "a held worker went on after another held worker of its export had been ended");
    assert_eq!(reaped.weight, Weight::Cause, "{}", reaped.text);
    assert_eq!(other.wait().unwrap_err().weight, Weight::KnockOn);
    drop(readings);
    assert_eq!(control.settle(), Ok(()), "the export's end is its worker's, not the floor's");
  }

  /// A file on a disk that stops answering, once armed: every read of `path` through it waits until the test opens it (30 s at
  /// most, so that a failing test cannot hang), says it has begun, and is counted. Reads of other files, and every read before
  /// it is armed, go through.
  struct Stall { path: std::path::PathBuf, armed: AtomicBool, open: (Mutex<bool>, Condvar), began: Mutex<mpsc::Sender<()>>, reads: AtomicU32 }

  impl Stall {
    fn new(path: &Path) -> (Arc<Self>, mpsc::Receiver<()>) {
      let (began, begun) = mpsc::channel();
      (Arc::new(Self { path: path.to_owned(), armed: AtomicBool::new(false), open: (Mutex::new(false), Condvar::new()),
        began: Mutex::new(began), reads: AtomicU32::new(0) }), begun)
    }

    fn read(&self, path: &Path) {
      if path != self.path || !self.armed.load(Ordering::SeqCst) { return; }
      self.reads.fetch_add(1, Ordering::SeqCst);
      let _ = self.began.lock().unwrap().send(());
      let (lock, opened) = &self.open;
      drop(opened.wait_timeout_while(lock.lock().unwrap(), Duration::from_secs(30), |open| !*open).unwrap());
    }

    fn arm(&self) { self.armed.store(true, Ordering::SeqCst); }

    fn open(&self) {
      *self.open.0.lock().unwrap() = true;
      self.open.1.notify_all();
    }

    fn reads(&self) -> u32 { self.reads.load(Ordering::SeqCst) }
  }

  /// The app's streaming spawner with the PC's memory scripted: an export is held at `FLOOR` as the app holds one, on readings
  /// the test sets. With `reads`, its full reads of a source (`Spawner::dependency_identity`, the read that fingerprints one) go
  /// through that stall.
  struct HeldStreamSpawner { registry: Registry, memory: Arc<AtomicU64>, reads: Option<Arc<Stall>> }

  impl Spawner for HeldStreamSpawner {
    fn identity(&self, _: &str) -> Result<ArtifactIdentity, String> { super::super::artifact_identity(&ffmpeg()) }
    fn dependency_identity(&self, path: &Path, check: &dyn Fn() -> Result<(), String>) -> Result<ArtifactIdentity, String> {
      if let Some(stall) = &self.reads { stall.read(path); }
      super::super::artifact_identity_checked(path, check)
    }
    fn spawn(&self, _: &JobSpec, _: Observer, _: Arc<super::super::Workspace>) -> Result<u32, String> {
      Err("streaming export must not replay through the retained-file transport".into())
    }
    fn spawn_stream(&self, spec: &JobSpec, observer: Observer, guard: StartGuard, workspace: Arc<super::super::Workspace>) -> Result<u32, String> {
      let sample = reading(&self.memory);
      spawn_with(&ffmpeg(), spec, observer, guard, self.registry.clone(), workspace, move |control| control.with_floor_watch(
        super::super::budget::FloorWatch::holding(FLOOR, quick_hold(Duration::from_secs(60))), Duration::from_millis(10), sample))
    }
    fn kill(&self, id: &str, pid: u32) { let _ = cancel(&self.registry, id, pid); }
  }

  /// The supervisor's notices until one whose output `wanted` picks; the export must not end first.
  fn until_output(notices: &mpsc::Receiver<Result<String, super::super::JobView>>, wanted: impl Fn(&str) -> bool, what: &str) {
    loop {
      match notices.recv_timeout(PATIENCE).unwrap_or_else(|_| panic!("no {what} within {PATIENCE:?}")) {
        Ok(chunk) if wanted(&chunk) => return,
        Ok(_) => {},
        Err(job) => panic!("the export ended before {what}: {}{}", job.stderr_head, job.stderr_tail),
      }
    }
  }

  /// A supervisor as the app makes one, its exports streamed through `HeldStreamSpawner` (`reads`: their full reads of a source
  /// go through that stall) and, with `leases`, its check that no export needs a file (`require_unleased_path`) reading each
  /// file an active export leases through that stall, waiting `lease_wait` for one that does not answer. The supervisor, what it
  /// tells, the registry of its exports' controls, and the PC's memory as the test sets it.
  #[allow(clippy::type_complexity)]
  fn held_supervisor(dir: &Path, reads: Option<Arc<Stall>>, leases: Option<Arc<Stall>>, lease_wait: Duration)
    -> (Supervisor, mpsc::Receiver<Result<String, super::super::JobView>>, Registry, Arc<AtomicU64>) {
    let memory = Arc::new(AtomicU64::new(PLENTY));
    let registry: Registry = Arc::default();
    let worker = Arc::new(HeldStreamSpawner { registry: registry.clone(), memory: memory.clone(), reads });
    let (sender, notices) = mpsc::channel();
    let mut owner = Supervisor::new(worker, Arc::new(move |notice| match notice {
      Notice::Stdout { chunk, .. } => { let _ = sender.send(Ok(chunk)); },
      Notice::Changed(job) if job.state == JobState::Exited => { let _ = sender.send(Err(job)); },
      Notice::Changed(_) => {},
    })).with_lease_wait(lease_wait);
    if let Some(stall) = leases { owner = owner.with_lease_hook(Arc::new(move |path: &Path| stall.read(path))); }
    let owner = owner.with_export_work_root(dir.join("work")).unwrap().with_export_root(dir.join("journal")).unwrap();
    (owner, notices, registry, memory)
  }

  /// A real streamed export `name` submitted to `owner` as the app submits one, reading `source` as its own, with a file already
  /// at its destination: its first producer runs `first` seconds in real time, the second one second. Its destination.
  fn submit_export(owner: &Supervisor, dir: &Path, name: &str, first: u32, source: &Path) -> std::path::PathBuf {
    let mut spec = spec(dir);
    spec.id = name.into();
    spec.args.splice(0..0, strings(&["-re", "-progress", "pipe:1"]));
    let input = spec.args.iter().position(|arg| arg == "testsrc2=s=320x180:r=30:d=1").unwrap();
    spec.args[input] = format!("testsrc2=s=320x180:r=30:d={first}");
    let duration = spec.args.iter().rposition(|arg| arg == "-t").unwrap();
    spec.args[duration + 1] = first.to_string();
    let final_args = spec.steps.last_mut().unwrap();
    let duration = final_args.iter().rposition(|arg| arg == "-t").unwrap();
    final_args[duration + 1] = (first + 1).to_string();
    spec.meta = serde_json::json!({ "kind": "export", "renderTransport": "partition-pipes-v1" });
    let stage = dir.join(format!("{name}.partial"));
    let destination = dir.join(format!("{name}.nut"));
    *spec.steps.last_mut().unwrap().last_mut().unwrap() = stage.to_string_lossy().into_owned();
    std::fs::write(&destination, b"prior output").unwrap();
    owner.prepare_delivery(spec.id.clone(), "isolated-project".into(), stage.to_string_lossy().into(), destination.to_string_lossy().into(),
      DeliverySource::Render { paths: vec![source.to_string_lossy().into_owned()] }).unwrap();
    let scratch = std::path::PathBuf::from(owner.stage_render_scratch(&spec.id, vec![super::super::RenderScratchFile {
      name: "segments.ffconcat".into(),
      content: format!("ffconcat version 1.0\nfile 'part0.nut'\nduration {first}\nfile 'part1.nut'\nduration 1\n"),
    }], vec![]).unwrap());
    spec.cwd = Some(scratch.to_string_lossy().into());
    owner.submit(spec).unwrap();
    destination
  }

  /// One real streamed export (`submit_export`), on a supervisor of its own: the supervisor, what it tells, the registry of the
  /// export's control, the PC's memory as the test sets it, and the destination.
  #[allow(clippy::type_complexity)]
  fn a_held_export(dir: &Path, first: u32)
    -> (Supervisor, mpsc::Receiver<Result<String, super::super::JobView>>, Registry, Arc<AtomicU64>, std::path::PathBuf) {
    let source = dir.join("source.bin");
    std::fs::write(&source, b"the export's own source").unwrap();
    let (owner, notices, registry, memory) = held_supervisor(dir, None, None, Duration::from_secs(10));
    let destination = submit_export(&owner, dir, "pipe", first, &source);
    (owner, notices, registry, memory, destination)
  }

  /// The export's end, as the supervisor tells it, within `PATIENCE`.
  fn the_end(notices: &mpsc::Receiver<Result<String, super::super::JobView>>, what: &str) -> super::super::JobView {
    loop {
      match notices.recv_timeout(PATIENCE).unwrap_or_else(|_| panic!("{what}")) {
        Err(job) => return job,
        Ok(_) => {},
      }
    }
  }

  /// The next export end the supervisor tells, before `until` however much else it tells meanwhile.
  fn ended_by(notices: &mpsc::Receiver<Result<String, super::super::JobView>>, until: Instant, what: &str) -> super::super::JobView {
    loop {
      match notices.recv_timeout(until.saturating_duration_since(Instant::now())) {
        Ok(Err(job)) => return job,
        Ok(Ok(_)) => {},
        Err(_) => panic!("{what}"),
      }
    }
  }

  // Quit while an export is held: the app stops every job as it exits (`Supervisor::kill_all`), and a held export stops as a
  // running one does (the owner's rule of 5 Oct: the app asks first, then stops it). Its frozen workers are ended, nothing is
  // left held or registered, the delivery is cancelled and the file already at the destination is untouched.
  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn quitting_while_an_export_is_held_stops_it_as_quitting_stops_a_running_one() {
    let dir = tempfile::tempdir().unwrap();
    let (owner, notices, registry, memory, destination) = a_held_export(dir.path(), 60);
    until_output(&notices, |chunk| chunk.contains("frame="), "progress");
    memory.store(SHORT, Ordering::SeqCst);
    until_output(&notices, |chunk| chunk == PAUSED_MARK, "hold");
    let control = registry.lock().unwrap().values().next().cloned().expect("a held export is registered");
    assert!(!held_pids(&control).is_empty(), "the export was said to be held and was not");
    owner.kill_all();
    let job = the_end(&notices, "a held export did not stop when the app quit");
    assert!(job.killed);
    assert_ne!(job.code, Some(0), "{}{}", job.stderr_head, job.stderr_tail);
    assert!(registry.lock().unwrap().is_empty());
    let state = control.state.lock().unwrap();
    assert!(state.children.is_empty() && state.held.is_none(), "a worker of the stopped export was left");
    drop(state);
    assert_eq!(std::fs::read(&destination).unwrap(), b"prior output");
    assert_eq!(owner.delivery_list()[0].state, "cancelled");
  }

  /// The state of `owner`'s delivery `id`.
  fn delivery_state(owner: &Supervisor, id: &str) -> String {
    owner.delivery_list().into_iter().find(|delivery| delivery.id == id).expect("the delivery is kept").state
  }

  /// Until `began` says a read of the stalled file has begun, within `PATIENCE`; no export may end first. What the supervisor
  /// told meanwhile is read here, and said if no read began.
  fn until_stalled(began: &mpsc::Receiver<()>, notices: &mpsc::Receiver<Result<String, super::super::JobView>>, what: &str) {
    let until = Instant::now() + PATIENCE;
    let mut told = String::new();
    while Instant::now() < until {
      if began.recv_timeout(Duration::from_millis(20)).is_ok() { return; }
      while let Ok(notice) = notices.try_recv() {
        match notice {
          Ok(chunk) => if told.len() < 8000 { told.push_str(&chunk); },
          Err(job) => panic!("{what}: export {} ended before a check reached the stalled file: {}{}", job.id, job.stderr_head, job.stderr_tail),
        }
      }
    }
    panic!("{what}: no check reached the stalled file within {PATIENCE:?}; told meanwhile: {told}");
  }

  // Quit, or Cancel, while the export's next producer's start is checked and the check blocks inside the app's own check that
  // no other export needs the file the export will write (`require_unleased_path`, which reads every file an active export
  // leases, here the export's own source, on a disk that has stopped answering). The export's workers are ended and the export
  // ends at once, held or not, with the check still blocked (art-daddy/artdaddy#197's review, round 2: that check read the disk
  // holding the locks Quit, Cancel and the hold's marks wait on; and its end is required here before the check is let go). Once
  // the check comes back it starts nothing and writes nothing, the delivery stays cancelled and the file at the destination is
  // untouched.
  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn quitting_or_cancelling_while_a_source_check_blocks_inside_the_lease_check_ends_the_export_before_the_check_comes_back() {
    for (quit, held) in [(true, false), (true, true), (false, true)] {
      let what = if quit { "quitting" } else { "cancelling" };
      let what = format!("{what} {}", if held { "while held" } else { "while running" });
      let dir = tempfile::tempdir().unwrap();
      let source = dir.path().join("source.bin");
      std::fs::write(&source, b"a source on a disk that is about to stop answering").unwrap();
      let (stall, began) = Stall::new(&source);
      // The check stays blocked through the stop: it waits a minute for the file before it gives up on it.
      let (owner, notices, registry, memory) = held_supervisor(dir.path(), None, Some(stall.clone()), Duration::from_secs(60));
      let destination = submit_export(&owner, dir.path(), "stalled", 2, &source);
      until_output(&notices, |chunk| chunk.contains("frame="), &format!("{what}: progress"));
      stall.arm();
      until_stalled(&began, &notices, &what);
      let control = registry.lock().unwrap().values().next().cloned().expect("a running export is registered");
      if held {
        memory.store(SHORT, Ordering::SeqCst);
        until_output(&notices, |chunk| chunk == PAUSED_MARK, &format!("{what}: hold while a source check blocked"));
        assert!(!held_pids(&control).is_empty(), "{what}: the export was said to be held and was not");
      }
      let stopping = { let owner = owner.clone(); within_patience(move || if quit { owner.kill_all(); true } else { owner.kill("stalled") }) };
      assert_eq!(stopping, Some(true), "{what}: the app's stop waited for a source check");
      let job = ended_by(&notices, Instant::now() + PATIENCE, &format!("{what}: the export did not end while its source check blocked"));
      assert!(job.killed, "{what}");
      assert_ne!(job.code, Some(0), "{what}: {}{}", job.stderr_head, job.stderr_tail);
      let state = control.state.lock().unwrap();
      assert!(state.children.is_empty() && state.held.is_none(), "{what}: a worker of the stopped export was left");
      drop(state);
      assert!(registry.lock().unwrap().is_empty(), "{what}: the stopped export was left registered");
      let journal = dir.path().join("journal").join("stalled.json");
      let recorded = std::fs::read(&journal).unwrap();
      stall.open();
      std::thread::sleep(Duration::from_secs(1));
      assert_eq!(stall.reads(), 1, "{what}: the source was checked again after the export ended");
      assert!(registry.lock().unwrap().is_empty(), "{what}: a worker started after the export ended");
      assert_eq!(std::fs::read(&journal).unwrap(), recorded, "{what}: a check that came back after the export ended wrote its intent");
      assert_eq!(std::fs::read(&destination).unwrap(), b"prior output", "{what}");
      assert_eq!(delivery_state(&owner, "stalled"), "cancelled", "{what}");
    }
  }

  // An export whose source check blocks (its disk stopped answering) is cancelled: it ends at once, with the check still
  // blocked, and the export queued behind it (admitted at once, then waiting for the running export's output) starts and runs to
  // its end (art-daddy/artdaddy#197's review, round 2: the blocked check kept the cancelled export from ending, and with it the
  // export lane and the output the next export waits for). The check that blocks is the full read of the source whose record
  // moved, made with no lock held. When it comes back it starts no worker, writes nothing and publishes nothing.
  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn a_cancelled_export_whose_source_check_blocks_leaves_the_queue_to_the_next_export_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let stalled = dir.path().join("stalled-source.bin");
    let healthy = dir.path().join("healthy-source.bin");
    std::fs::write(&stalled, b"a source on a disk that is about to stop answering").unwrap();
    std::fs::write(&healthy, b"a source on a disk that answers").unwrap();
    let (stall, began) = Stall::new(&stalled);
    let (owner, notices, registry, _memory) = held_supervisor(dir.path(), Some(stall.clone()), None, Duration::from_secs(10));
    let first = submit_export(&owner, dir.path(), "stalled", 3, &stalled);
    // The next export is queued as the page queues one: admitted at once, then waiting for the running export's output.
    let queued = {
      let (owner, dir, healthy) = (owner.clone(), dir.path().to_owned(), healthy.clone());
      std::thread::spawn(move || submit_export(&owner, &dir, "healthy", 1, &healthy))
    };
    until_output(&notices, |chunk| chunk.contains("frame="), "progress");
    stall.arm();
    // Its record moves, so the next check of it reads it in full.
    std::fs::File::options().write(true).open(&stalled).unwrap()
      .set_modified(std::time::SystemTime::now() + Duration::from_secs(5)).unwrap();
    until_stalled(&began, &notices, "the export whose source stalls");
    let cancelled = { let owner = owner.clone(); within_patience(move || owner.kill("stalled")) };
    assert_eq!(cancelled, Some(true), "the cancel waited for a source check");
    let stopped = ended_by(&notices, Instant::now() + PATIENCE, "the cancelled export did not end while its source check blocked");
    assert_eq!(stopped.id, "stalled");
    assert!(stopped.killed);
    let ran = ended_by(&notices, Instant::now() + PATIENCE * 2, "the next export did not run while a cancelled export's source check blocked");
    assert_eq!(ran.id, "healthy");
    assert!(!ran.killed);
    assert_eq!(ran.code, Some(0), "{}{}", ran.stderr_head, ran.stderr_tail);
    assert_eq!(stall.reads(), 1, "the stalled source's check came back before the next export ended");
    let next = queued.join().unwrap();
    assert!(std::fs::metadata(dir.path().join("healthy.partial")).unwrap().len() > 0, "the next export wrote nothing");
    let journal = dir.path().join("journal").join("stalled.json");
    let recorded = std::fs::read(&journal).unwrap();
    stall.open();
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(stall.reads(), 1, "the stalled source was read again after its export ended");
    assert!(registry.lock().unwrap().is_empty(), "a worker started after its export ended");
    assert_eq!(std::fs::read(&journal).unwrap(), recorded, "a check that came back after its export ended wrote its intent");
    assert_eq!(std::fs::read(&first).unwrap(), b"prior output", "a cancelled export published");
    assert_eq!(std::fs::read(&next).unwrap(), b"prior output", "the next export published without being asked to");
    assert_eq!(delivery_state(&owner, "stalled"), "cancelled");
  }

  // art-daddy/artdaddy#197's review, round 3, blocker 1. An export stopped while it still leases its files (nothing has retired
  // it: its page has not cleaned up), one of them on a disk that has stopped answering: the next export, whose own media and
  // destination answer, is admitted, runs and ends well while that file stays stalled. Its checks (the read of every file an active
  // export leases, `require_unleased_path`) wait for the stalled file once, for the lease wait, and leave the stopped export's files
  // out: nothing that runs needs them. First round: the export is cancelled, then its file stops answering, and the next export is
  // admitted after. Second round: the next export is queued behind it, and the file that stops answering is read by the export's
  // own check of its next worker's start: that check gives up after the lease wait, the export fails as one whose source cannot be
  // read does (its intent still prepared: the page has not been told), and the export queued behind it runs. Nothing of the
  // stopped export is written or published once its file answers again.
  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn the_next_export_runs_to_its_end_while_a_stopped_exports_lease_path_stays_stalled() {
    for cancelled in [true, false] {
      let what = if cancelled { "cancelled, then its file stopped answering" } else { "failed as its file stopped answering" };
      let dir = tempfile::tempdir().unwrap();
      let stalled = dir.path().join("stalled-source.bin");
      let healthy = dir.path().join("healthy-source.bin");
      std::fs::write(&stalled, b"a source on a disk that is about to stop answering").unwrap();
      std::fs::write(&healthy, b"a source on a disk that answers").unwrap();
      let (stall, began) = Stall::new(&stalled);
      let (owner, notices, registry, _memory) = held_supervisor(dir.path(), None, Some(stall.clone()), Duration::from_millis(500));
      let first = submit_export(&owner, dir.path(), "stalled", 3, &stalled);
      let queue = |owner: &Supervisor| {
        let (owner, dir, healthy) = (owner.clone(), dir.path().to_owned(), healthy.clone());
        std::thread::spawn(move || submit_export(&owner, &dir, "healthy", 1, &healthy))
      };
      until_output(&notices, |chunk| chunk.contains("frame="), &format!("{what}: progress"));
      let next = if cancelled {
        let stopping = { let owner = owner.clone(); within_patience(move || owner.kill("stalled")) };
        assert_eq!(stopping, Some(true), "{what}: the cancel did not go through");
        let stopped = ended_by(&notices, Instant::now() + PATIENCE, &format!("{what}: the cancelled export did not end"));
        assert_eq!(stopped.id, "stalled", "{what}");
        assert!(stopped.killed, "{what}");
        stall.arm();
        queue(&owner)
      } else {
        // Admitted at once, then waiting for the running export's output.
        let next = queue(&owner);
        let until = Instant::now() + PATIENCE;
        while !owner.delivery_list().iter().any(|delivery| delivery.id == "healthy") {
          assert!(Instant::now() < until, "{what}: the next export was not admitted");
          std::thread::sleep(Duration::from_millis(10));
        }
        stall.arm();
        until_stalled(&began, &notices, &what);
        let stopped = ended_by(&notices, Instant::now() + PATIENCE, &format!("{what}: the export whose file stopped answering did not end"));
        assert_eq!(stopped.id, "stalled", "{what}");
        assert!(!stopped.killed, "{what}");
        assert_ne!(stopped.code, Some(0), "{what}: {}{}", stopped.stderr_head, stopped.stderr_tail);
        next
      };
      let ran = ended_by(&notices, Instant::now() + PATIENCE * 2,
        &format!("{what}: the next export did not run to its end while the stopped export's file stayed stalled"));
      assert_eq!(ran.id, "healthy", "{what}");
      assert!(!ran.killed, "{what}");
      assert_eq!(ran.code, Some(0), "{what}: {}{}", ran.stderr_head, ran.stderr_tail);
      assert_eq!(stall.reads(), 1, "{what}: the file that did not answer was read again before it answered");
      let next = next.join().unwrap();
      assert!(std::fs::metadata(dir.path().join("healthy.partial")).unwrap().len() > 0, "{what}: the next export wrote nothing");
      let journal = dir.path().join("journal").join("stalled.json");
      let recorded = std::fs::read(&journal).unwrap();
      stall.open();
      std::thread::sleep(Duration::from_secs(1));
      assert!(registry.lock().unwrap().is_empty(), "{what}: a worker started once the file answered");
      assert_eq!(std::fs::read(&journal).unwrap(), recorded, "{what}: the stopped export's intent was written once its file answered");
      assert_eq!(std::fs::read(&first).unwrap(), b"prior output", "{what}: the stopped export published");
      assert_eq!(std::fs::read(&next).unwrap(), b"prior output", "{what}: the next export published without being asked to");
      assert_eq!(delivery_state(&owner, "stalled"), if cancelled { "cancelled" } else { "prepared" }, "{what}");
    }
  }

  // A real export held still part of the way through, its producer frozen mid-partition, and let go writes the same file byte
  // for byte as the same export never held; while held it writes nothing.
  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn an_export_held_and_let_go_writes_the_same_file_as_one_never_held() {
    use sha2::Digest;
    let export = |held: bool| -> String {
      let dir = tempfile::tempdir().unwrap();
      let mut spec = spec(dir.path());
      spec.args.splice(0..0, strings(&["-re", "-progress", "pipe:1"]));
      let input = spec.args.iter().position(|arg| arg == "testsrc2=s=320x180:r=30:d=1").unwrap();
      spec.args[input] = "testsrc2=s=320x180:r=30:d=3".into();
      let duration = spec.args.iter().rposition(|arg| arg == "-t").unwrap();
      spec.args[duration + 1] = "3".into();
      let final_args = spec.steps.last_mut().unwrap();
      let duration = final_args.iter().rposition(|arg| arg == "-t").unwrap();
      final_args[duration + 1] = "4".into();
      let memory = Arc::new(AtomicU64::new(PLENTY));
      let sample = reading(&memory);
      let registry: Registry = Arc::default();
      let (sender, events) = mpsc::channel();
      let observer: Observer = Arc::new(move |event: ProcEvent| { let _ = sender.send(event); });
      let pid = spawn_with(&ffmpeg(), &spec, observer, Arc::new(|| Ok(())), registry.clone(), super::super::Workspace::new(20_000_000_000),
        move |control| control.with_floor_watch(super::super::budget::FloorWatch::holding(FLOOR, quick_hold(Duration::from_secs(60))),
          Duration::from_millis(10), sample)).unwrap();
      let control = registry.lock().unwrap().get(&(spec.id.clone(), pid)).cloned().expect("a started export is registered");
      let output = dir.path().join("delivered.nut");
      let next = || match events.recv_timeout(PATIENCE).expect("the export went quiet") {
        ProcEvent::Exit(code) => Err(code),
        ProcEvent::Stdout(text) => Ok(text),
        ProcEvent::Stderr(_) => Ok(String::new()),
      };
      if held {
        while !next().expect("the export ended before it made progress").contains("frame=") {}
        memory.store(SHORT, Ordering::SeqCst);
        while next().expect("the export ended before it was held") != PAUSED_MARK {}
        let producing = control.state.lock().unwrap().children.values()
          .filter(|worker| matches!(worker.role, WorkerRole::PartitionProducer)).map(|worker| worker.child.id()).collect::<Vec<_>>();
        let held_now = held_pids(&control);
        assert!(!producing.is_empty() && producing.iter().all(|pid| held_now.contains(pid)), "held between partitions: {held_now:?}");
        let size = || std::fs::metadata(&output).map_or(0, |metadata| metadata.len());
        std::thread::sleep(Duration::from_millis(500));
        let before = size();
        assert!(before > 0, "the export had written nothing when it was held, so a held export writing nothing shows nothing");
        std::thread::sleep(Duration::from_secs(2));
        assert_eq!(size(), before, "a held export went on writing");
        memory.store(PLENTY, Ordering::SeqCst);
        while next().expect("the export ended while held") != RESUMED_MARK {}
      }
      let code = loop { if let Err(code) = next() { break code; } };
      assert_eq!(code, Some(0), "held={held}");
      format!("{:x}", sha2::Sha256::digest(std::fs::read(&output).unwrap()))
    };
    let never = export(false);
    let held = export(true);
    assert_eq!(held, never, "an export held and let go wrote a different file");
  }
  } // where_exports_are_held!

  #[test]
  #[ignore = "controlled allocation child; invoked by its ownership test"]
  fn resident_allocator_child() {
    use std::io::Write;
    let root = std::env::current_dir().unwrap();
    if !root.file_name().unwrap_or_default().to_string_lossy().starts_with("artdaddy-memory-qa-") { return; }
    // Its first step, before anything else: a worker that runs at all leaves this behind.
    std::fs::write(root.join("started.bin"), std::process::id().to_string()).unwrap();
    let bytes = vec![37u8; 64 * 1024 * 1024];
    println!("resident-child-ready");
    std::io::stdout().flush().unwrap();
    let mut input = [0u8; 1];
    std::io::stdin().read_exact(&mut input).unwrap();
    std::hint::black_box(&bytes);
    std::fs::write(root.join("completed.bin"), &bytes[..32]).unwrap();
  }

  #[test]
  fn resident_guard_stops_real_owned_allocations_without_allowing_a_final_side_effect() {
    use std::io::{BufRead, Write};
    for (limit, refused) in [(512 * 1024 * 1024, false), (32 * 1024 * 1024, true)] {
      let dir = tempfile::Builder::new().prefix("artdaddy-memory-qa-").tempdir().unwrap();
      let mut control = Control::new(Some(super::super::now_ms() + 10_000), None).unwrap();
      *control.resident_limit.get_mut() = limit;
      let control = Arc::new(control);
      let args = strings(&["--exact", "jobs::stream::tests::resident_allocator_child", "--ignored", "--nocapture"]);
      let guard: StartGuard = Arc::new(|| Ok(()));
      let worker = control.spawn(&std::env::current_exe().unwrap(), &args, dir.path().to_str(), true, WorkerRole::Single, &guard).unwrap();
      let pid = worker.child().id();
      let mut input = worker.child().take_stdin().unwrap();
      let output = worker.child().take_stdout().unwrap();
      let _errors = worker.child().take_stderr().unwrap();
      control.watch(Arc::new(|_| {}));
      if !refused {
        let mut output = std::io::BufReader::new(output);
        let mut line = String::new();
        loop {
          line.clear();
          assert_ne!(output.read_line(&mut line).unwrap(), 0, "allocation control exited before its outcome");
          if line.contains("resident-child-ready") { break; }
        }
        input.write_all(&[1]).unwrap();
        assert!(worker.wait().is_ok());
        assert!(control.settle().is_ok());
        assert_eq!(std::fs::read(dir.path().join("completed.bin")).unwrap(), vec![37; 32]);
      } else {
        assert!(worker.wait().is_err());
        assert!(control.settle().unwrap_err().contains("resident memory budget exceeded"));
        let state = control.state.lock().unwrap();
        assert!(state.resident_peak > limit);
        assert_eq!(state.resident_workers.len(), 1);
        assert_eq!(state.resident_workers[0].pid, pid);
        assert!(state.resident_workers[0].bytes > limit);
        assert!(state.children.is_empty());
        assert!(!dir.path().join("completed.bin").exists());
        drop(state);
        let diagnostic = control.memory_diagnostics();
        let parsed: serde_json::Value = serde_json::from_str(diagnostic.trim().strip_prefix("native render resident: ").unwrap()).unwrap();
        assert_eq!(parsed["workers_at_peak"][0]["role"], "single");
        assert_eq!(parsed["workers_at_peak"][0]["bytes"], parsed["sampled_peak"]);
      }
    }
  }

  // The limits an export runs under are the ones it was given, read back from the operating system where
  // there is a commit cap, and the diagnostics every run prints name that same limit.
  #[test]
  fn a_control_installs_exactly_the_limits_it_is_given() {
    let limits = super::super::budget::RenderLimits { resident: 6 * 1024 * 1024 * 1024, commit: 7 * 1024 * 1024 * 1024 };
    let control = Control::with_limits(Some(super::super::now_ms() + 10_000), None, limits).unwrap();
    assert_eq!(control.resident_limit.load(Ordering::Acquire), limits.resident);
    if let Ok((configured, _)) = control.budget.commit_accounting() { assert_eq!(configured, limits.commit); }
    assert!(control.memory_diagnostics().contains(&format!("\"limit\":{}", limits.resident)), "{}", control.memory_diagnostics());
  }

  #[test]
  fn a_control_built_the_way_the_app_builds_it_never_runs_under_less_than_the_fixed_limits() {
    let control = Control::new(Some(super::super::now_ms() + 10_000), None).unwrap();
    assert!(control.resident_limit.load(Ordering::Acquire) >= super::super::budget::RENDER_RESIDENT_LIMIT);
    assert!(control.resident_limit.load(Ordering::Acquire) <= super::super::budget::RENDER_RESIDENT_CEILING);
    if let Ok((configured, _)) = control.budget.commit_accounting() { assert!(configured >= super::super::budget::RENDER_COMMIT_LIMIT); }
  }

  // JOURNEY REPLAY (field, 0.22.x). One 8K vertical HEVC clip exported to 1080x1920 needs about 3.5 GiB of
  // working set at ffmpeg's default decoder threads, which is where the fixed 3.5 GiB limit every release
  // had stopped it. Set ARTDADDY_REPLAY_8K to such a clip (it is only read) and ARTDADDY_REPLAY_FFMPEG to
  // the bundled ffmpeg: the same export then runs under the old fixed limits and under the limits this
  // PC's free memory gives, through the real watcher and the real job object, and prints what each did.
  #[test]
  #[ignore = "journey replay: needs ARTDADDY_REPLAY_8K and ARTDADDY_REPLAY_FFMPEG"]
  fn replay_an_8k_export_under_the_old_and_the_derived_limits() {
    use std::io::Read;
    let (Some(clip), Some(ffmpeg)) = (std::env::var_os("ARTDADDY_REPLAY_8K"), std::env::var_os("ARTDADDY_REPLAY_FFMPEG")) else { return };
    let old = super::super::budget::RenderLimits { resident: super::super::budget::RENDER_RESIDENT_LIMIT, commit: super::super::budget::RENDER_COMMIT_LIMIT };
    let derived = super::super::budget::render_limits(super::super::resources::export_memory());
    let mut outcomes = Vec::new();
    for (name, limits) in [("old", old), ("derived", derived)] {
      let dir = tempfile::tempdir().unwrap();
      let output = dir.path().join("out.mp4");
      let control = Arc::new(Control::with_limits(Some(super::super::now_ms() + 600_000), None, limits).unwrap());
      let args = strings(&["-hide_banner", "-nostdin", "-y", "-ss", "3", "-t", "6", "-i", &clip.to_string_lossy(), "-an",
        "-vf", "scale=1080:1920:flags=bicubic,fps=30", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "medium", "-crf", "23",
        &output.to_string_lossy()]);
      let guard: StartGuard = Arc::new(|| Ok(()));
      let worker = control.spawn(Path::new(&ffmpeg), &args, dir.path().to_str(), false, WorkerRole::Single, &guard).unwrap();
      let mut stdout = worker.child().take_stdout().unwrap();
      let mut stderr = worker.child().take_stderr().unwrap();
      let drain_out = std::thread::spawn(move || { let mut sink = Vec::new(); let _ = stdout.read_to_end(&mut sink); });
      let drain_err = std::thread::spawn(move || { let mut text = String::new(); let _ = stderr.read_to_string(&mut text); text });
      control.watch(Arc::new(|_| {}));
      let started = std::time::Instant::now();
      let waited = worker.wait();
      let settled = control.settle();
      let _ = drain_out.join();
      let log = drain_err.join().unwrap_or_default();
      let peak = control.state.lock().unwrap().resident_peak;
      let commit = control.budget.commit_accounting().ok();
      let size = std::fs::metadata(&output).map(|meta| meta.len()).unwrap_or(0);
      let finished = waited.is_ok() && settled.is_ok() && size > 0;
      println!("REPLAY {name}: finished={finished} after {:.1}s | resident limit {} MiB, sampled peak {} MiB | commit limit {:?} MiB, commit peak {:?} MiB | output {} bytes | settle={:?} | ffmpeg says: {}",
        started.elapsed().as_secs_f64(), limits.resident >> 20, peak >> 20, commit.map(|c| c.0 >> 20), commit.map(|c| c.1 >> 20), size, settled,
        log.lines().rev().find(|line| line.contains("rror") || line.contains("annot allocate")).unwrap_or("(no error line)"));
      outcomes.push((name, finished));
    }
    // The point of the raise: what the old limits stopped, the derived limits let through.
    assert!(outcomes[1].1, "the export did not finish under the derived limits");
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn terminal_sampling_cannot_release_a_final_writer_or_its_output_capacity() {
    use std::io::{BufRead, Write};
    let dir = tempfile::tempdir().unwrap();
    let stage = dir.path().join("completed.bin");
    std::fs::File::create(&stage).unwrap();
    let workspace = super::super::Workspace::new(64);
    let key = super::super::Supervisor::workspace_key(&stage);
    let _claim = workspace.claim_output(&key, &|| Ok(())).unwrap();
    let mut admitted = spec(dir.path());
    admitted.meta["_native_final_stage"] = serde_json::json!(stage.to_string_lossy());
    let mut final_args = vec![stage.to_string_lossy().into_owned()];
    let final_output = FinalOutput::open(&admitted, &mut final_args, workspace.clone()).unwrap().unwrap();
    let control = Arc::new(Control::new(Some(super::super::now_ms() + 10_000), Some(final_output)).unwrap());
    let args = strings(&["-c", "printf 'ready\\n'; read -r finish; printf completed > completed.bin"]);
    let guard: StartGuard = Arc::new(|| Ok(()));
    let worker = control.spawn(Path::new("/bin/sh"), &args, dir.path().to_str(), true, WorkerRole::FinalEncoder, &guard).unwrap();
    let pid = worker.child().id();
    let mut input = worker.child().take_stdin().unwrap();
    let mut output = std::io::BufReader::new(worker.child().take_stdout().unwrap());
    let mut ready = String::new();
    output.read_line(&mut ready).unwrap();
    assert_eq!(ready.trim(), "ready");
    let (_, live) = super::super::budget::resident_samples(&[worker.child.as_ref().unwrap().clone()]).unwrap();
    assert_eq!(live.len(), 1);
    assert!(live[0].1 > 0);
    input.write_all(b"finish\n").unwrap();
    drop(input);
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
      let (_, live) = super::super::budget::resident_samples(&[worker.child.as_ref().unwrap().clone()]).unwrap();
      if live.is_empty() { break; }
      assert!(Instant::now() < deadline, "terminal writer remained a live memory sample");
      std::thread::yield_now();
    }
    assert!(control.state.lock().unwrap().children.contains_key(&pid));
    assert!(control.finish_output(Ok(())).unwrap_err().contains("unsettled writers"));
    assert_eq!(workspace.available_bytes(), 0);
    assert!(workspace.reserve("peer", 1, 1).is_err(), "sampling released a writer's reserved output capacity");
    worker.wait().unwrap();
    control.finish_output(Ok(())).unwrap();
    assert_eq!(std::fs::read(&stage).unwrap(), b"completed");
    let _peer = workspace.reserve("peer", 55, 1).unwrap();
    assert!(workspace.reserve("overflow", 1, 1).is_err());
    control.settle().unwrap();
  }

  #[test]
  fn refuses_unknown_transport_before_starting_workers() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = spec(dir.path());
    spec.steps.last_mut().unwrap().retain(|arg| arg != "segments.ffconcat");
    let started = Arc::new(AtomicBool::new(false));
    let guard_started = started.clone();
    let guard: StartGuard = Arc::new(move || { guard_started.store(true, Ordering::Release); Ok(()) });
    assert!(spawn(Path::new("absent-worker"), &spec, Arc::new(|_| {}), guard, Arc::default(), super::super::Workspace::new(20_000_000_000)).is_err());
    assert!(!started.load(Ordering::Acquire));
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn streamed_frames_and_stereo_samples_match_file_transport() {
    let dir = tempfile::tempdir().unwrap();
    let spec = spec(dir.path());
    let checks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let guarded = checks.clone();
    for _attempt in 0..5 {
      let guarded = guarded.clone();
      let (code, errors) = run(&spec, Arc::new(move || { guarded.fetch_add(1, Ordering::Relaxed); Ok(()) }));
      assert_eq!(code, 0, "{errors}");
      for (stream, format, expected) in [("0:v:0", "rawvideo", 5_184_000), ("0:a:0", "f64le", 1_536_000)] {
        let output = Command::new(ffmpeg()).args(["-nostdin", "-v", "error", "-i", "delivered.nut", "-map", stream, "-f", format, "pipe:1"])
          .current_dir(dir.path()).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(output.stdout.len(), expected, "streamed artifact {stream} attempt {_attempt}");
      }
    }
    assert_eq!(checks.load(Ordering::Relaxed), 15);
    assert!(!dir.path().join("part0.nut").exists());
    assert!(!dir.path().join("part1.nut").exists());
    std::fs::rename(dir.path().join("delivered.nut"), dir.path().join("streamed.nut")).unwrap();
    for args in std::iter::once(&spec.args).chain(spec.steps.iter().take(1)) {
      let output = Command::new(ffmpeg()).args(args).current_dir(dir.path()).output().unwrap();
      assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }
    std::fs::write(dir.path().join("segments.ffconcat"), "ffconcat version 1.0\nfile 'part0.nut'\nduration 1\nfile 'part1.nut'\nduration 1\n").unwrap();
    assert!(Command::new(ffmpeg()).args(spec.steps.last().unwrap()).current_dir(dir.path()).status().unwrap().success());
    for (stream, format, expected) in [("0:v:0", "rawvideo", 5_184_000), ("0:a:0", "f64le", 1_536_000)] {
      let decode = |name: &str| {
        let output = Command::new(ffmpeg()).args(["-nostdin", "-v", "error", "-i", name, "-map", stream, "-f", format, "pipe:1"])
          .current_dir(dir.path()).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(output.stdout.len(), expected, "{name} {stream}");
        output.stdout
      };
      assert_eq!(decode("streamed.nut"), decode("delivered.nut"), "{stream} decoded bytes differ");
    }
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn rejects_a_later_guard_failure_without_running_that_producer() {
    let dir = tempfile::tempdir().unwrap();
    let spec = spec(dir.path());
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let saved = calls.clone();
    let (code, errors) = run(&spec, Arc::new(move || {
      if saved.fetch_add(1, Ordering::Relaxed) == 2 { Err("request superseded".into()) } else { Ok(()) }
    }));
    assert_ne!(code, 0);
    assert!(errors.contains("request superseded"), "{errors}");
    assert_eq!(calls.load(Ordering::Relaxed), 3);
    assert!(!dir.path().join("part1.nut").exists());
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn producer_failure_is_not_hidden_by_a_successful_partial_consumer() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = spec(dir.path());
    let input = spec.steps[0].iter().position(|arg| arg == "-i").unwrap();
    spec.steps[0][input + 1] = "nonexistent_stream_source".into();
    let (code, errors) = run(&spec, Arc::new(|| Ok(())));
    assert_ne!(code, 0);
    assert!(errors.contains("producer 2 failed"), "{errors}");
    assert!(errors.contains("nonexistent_stream_source"), "{errors}");
    assert!(!dir.path().join("part0.nut").exists());
    assert!(!dir.path().join("part1.nut").exists());
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn consumer_failure_stops_the_producers_and_settles() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = spec(dir.path());
    let final_args = spec.steps.last_mut().unwrap();
    let encoder = final_args.iter().position(|arg| arg == "-c:v").unwrap();
    final_args[encoder + 1] = "nonexistent_stream_encoder".into();
    let (code, errors) = run(&spec, Arc::new(|| Ok(())));
    assert_ne!(code, 0);
    assert!(errors.contains("nonexistent_stream_encoder"), "{errors}");
    assert!(errors.contains("native streaming render failed"), "{errors}");
  }

  // art-daddy/backlog#591: what an export reports is the failure that came first, never the first in the order the results
  // happen to be read (the continuous audio before the producers, the producers before the final encoder). Read from the
  // last line the render writes, the one the page reports: a worker's own words also reach the diagnostics before it.
  fn reported(diagnostics: &str) -> &str {
    diagnostics.lines().rev().find(|line| line.starts_with("native streaming render failed: ")).unwrap_or_default()
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn a_producer_that_fails_first_is_reported_rather_than_the_audio_its_stop_cut_short() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = continuous_spec(dir.path());
    let input = spec.steps[0].iter().position(|arg| arg == "-i").unwrap();
    spec.steps[0][input + 1] = "nonexistent_stream_source".into();
    let (code, diagnostics) = run(&spec, Arc::new(|| Ok(())));
    assert_ne!(code, 0);
    let reported = reported(&diagnostics);
    println!("reported: {reported}");
    assert!(reported.contains("producer 2 failed"), "{diagnostics}");
    assert!(reported.contains("nonexistent_stream_source"), "the producer's own words travel with its failure: {diagnostics}");
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn a_final_encoder_that_fails_first_is_reported_rather_than_the_producer_its_end_cut_short() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = spec(dir.path());
    let final_args = spec.steps.last_mut().unwrap();
    let encoder = final_args.iter().position(|arg| arg == "-c:v").unwrap();
    final_args[encoder + 1] = "nonexistent_stream_encoder".into();
    let (code, diagnostics) = run(&spec, Arc::new(|| Ok(())));
    assert_ne!(code, 0);
    let reported = reported(&diagnostics);
    println!("reported: {reported}");
    assert!(reported.contains("final encoder failed"), "{diagnostics}");
    assert!(reported.contains("nonexistent_stream_encoder"), "the encoder's own words travel with its failure: {diagnostics}");
    assert!(!reported.contains("producer 1 failed"), "{diagnostics}");
  }

  // Every order the results can be read in reports the same failure: a cause before a symptom before a knock-on whatever
  // their times, and of two of a kind the earlier.
  #[test]
  fn the_failure_reported_does_not_depend_on_the_order_the_results_are_read_in() {
    fn orders<T: Clone>(items: &[T]) -> Vec<Vec<T>> {
      if items.len() <= 1 { return vec![items.to_vec()]; }
      (0..items.len()).flat_map(|index| {
        let mut rest = items.to_vec();
        let first = rest.remove(index);
        orders(&rest).into_iter().map(move |mut order| { order.insert(0, first.clone()); order })
      }).collect()
    }
    let start = Instant::now();
    let failure = |weight, after: u64, text: &str| Err(Failure { weight, at: start + Duration::from_millis(after), text: text.into() });
    let cases: [(Vec<Result<(), Failure>>, Result<(), String>); 5] = [
      (vec![failure(Weight::KnockOn, 0, "stopped by the app"), failure(Weight::Symptom, 1, "pipe closed"),
        failure(Weight::Cause, 3, "later cause"), failure(Weight::Cause, 2, "first cause"), Ok(())], Err("first cause".into())),
      (vec![failure(Weight::KnockOn, 0, "stopped by the app"), failure(Weight::Symptom, 5, "pipe closed"), Ok(())], Err("pipe closed".into())),
      (vec![failure(Weight::KnockOn, 9, "later knock-on"), failure(Weight::KnockOn, 4, "first knock-on"), Ok(())], Err("first knock-on".into())),
      (vec![Ok(()), Ok(()), Ok(())], Ok(())),
      (vec![failure(Weight::Cause, 7, "the only cause"), Ok(())], Err("the only cause".into())),
    ];
    for (results, expected) in cases {
      for order in orders(&results) { assert_eq!(first_cause(order), expected); }
    }
  }

  #[test]
  fn a_workers_last_words_are_kept_without_its_progress_report() {
    let mut tail = Tail::default();
    tail.push("frame=12\nfps=0.0\nbitrate=  12.3kbits/s\nspeed=   1x\nprogress=continue\n", false);
    tail.push("[in#0 @ 0000021] Error opening input: No such file or direc", false);
    tail.push("tory\r\nError opening input file nonexistent_stream_source.\n\n", false);
    tail.push("Conversion failed!", true);
    assert_eq!(tail.summary(), "[in#0 @ 0000021] Error opening input: No such file or directory | \
      Error opening input file nonexistent_stream_source. | Conversion failed!");
    for said in ["[h264_amf @ 000001] AMF failed: result=AMF_FAIL", "Unknown encoder 'nonexistent_stream_encoder'",
      "Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height", "a = b", "=1"] {
      assert!(!is_progress(said), "{said}");
    }
  }

  // The end of a real artdaddy-ffmpeg that failed (7.1, writing NUT to a pipe whose reader went away; captured 13 Dec 2026): the
  // line that says what went wrong comes first, and the page reads the reason from it (src/api/exportReason.ts).
  #[test]
  fn a_workers_last_words_keep_the_line_that_says_what_went_wrong() {
    let mut tail = Tail::default();
    tail.push("[aost#0:1/aac @ 0000029bc4fe3b00] Error submitting a packet to the muxer: Invalid argument\n\
          Last message repeated 1 times\n\
      [out#0/nut @ 0000029bc3285140] Error muxing a packet\n\
      [out#0/nut @ 0000029bc3285140] Task finished with error: Invalid argument\n\
      [out#0/nut @ 0000029bc3285140] Terminating thread with error: Invalid argument\n\
      [out#0/nut @ 0000029bc3285140] Error writing trailer: Invalid argument\n\
      [out#0/nut @ 0000029bc3285140] Error closing file: Invalid argument\n", true);
    let summary = tail.summary();
    assert!(summary.starts_with("[aost#0:1/aac @ 0000029bc4fe3b00] Error submitting a packet to the muxer: Invalid argument | "), "{summary}");
    assert!(summary.ends_with("Error closing file: Invalid argument"), "{summary}");
  }

  #[test]
  fn a_workers_last_words_stay_short_and_keep_their_end() {
    let mut tail = Tail::default();
    for line in 0..100 { tail.push(&format!("line {line} {}\n", "é".repeat(400)), false); }
    // A line longer than the tail holds, cut inside a character.
    tail.push(&format!("x{}", "é".repeat(600)), false);
    tail.push("\nthe last words", true);
    let summary = tail.summary();
    assert!(summary.chars().count() <= TAIL_CHARS, "{} characters", summary.chars().count());
    assert!(summary.ends_with("the last words"), "{summary}");
    assert!(summary.contains("x\u{e9}") && summary.contains("..."), "{summary}");
    assert!(!summary.contains("line 0 "), "{summary}");
    let mut short = Tail::default();
    short.push("", true);
    assert_eq!(short.summary(), "");
  }

  #[test]
  #[ignore = "controlled worker; invoked by its stop test"]
  fn stop_marking_child() {
    let root = std::env::current_dir().unwrap();
    if !root.file_name().unwrap_or_default().to_string_lossy().starts_with("artdaddy-stop-qa-") { return; }
    let mut told = [0u8; 1];
    if std::io::stdin().read_exact(&mut told).is_ok() {
      match told[0] {
        b'x' => std::process::exit(3),
        // An end that looks like the app's, from elsewhere: Windows' code the app ends a worker with, a SIGKILL on Unix (as the
        // kernel's out-of-memory killer sends).
        #[cfg(windows)]
        b's' => std::process::exit(STOPPED_BY_APP as i32),
        #[cfg(unix)]
        b's' => unsafe { libc::kill(libc::getpid(), libc::SIGKILL); },
        _ => {}
      }
    }
    std::thread::sleep(Duration::from_secs(60));
    std::process::exit(4);
  }

  // A worker the app ends while stopping the work is a knock-on of whatever stopped it; one that ended by itself keeps its
  // own end, even when the stop came after it and its end looks like the app's.
  #[test]
  fn a_worker_the_app_ended_is_told_apart_from_one_that_ended_by_itself() {
    use std::io::Write;
    let dir = tempfile::Builder::new().prefix("artdaddy-stop-qa-").tempdir().unwrap();
    let start = |control: &Arc<Control>| {
      let args = strings(&["--exact", "jobs::stream::tests::stop_marking_child", "--ignored", "--nocapture"]);
      let guard: StartGuard = Arc::new(|| Ok(()));
      control.spawn(&std::env::current_exe().unwrap(), &args, dir.path().to_str(), true, WorkerRole::PartitionProducer, &guard).unwrap()
    };
    let control = || Arc::new(Control::new(Some(super::super::now_ms() + 60_000), None).unwrap());
    let stopped = control();
    let worker = start(&stopped);
    let _input = worker.child().take_stdin().unwrap();
    stopped.stop();
    let ended = worker.wait().unwrap_err();
    assert_eq!(ended.weight, Weight::KnockOn, "{}", ended.text);
    for told in [b"x", b"s"] {
      let control = control();
      let worker = start(&control);
      worker.child().take_stdin().unwrap().write_all(told).unwrap();
      let until = Instant::now() + Duration::from_secs(30);
      while matches!(worker.child().try_wait(), Ok(None)) && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
      control.stop();
      let ended = worker.wait().unwrap_err();
      assert_eq!(ended.weight, Weight::Cause, "told {:?}: {}", told[0] as char, ended.text);
      assert!(ended.text.contains("worker exited with"), "{}", ended.text);
    }
  }

  // The person cancels, and the workers' memory still squeezes the PC a moment after: the report says cancelled.
  #[test]
  fn a_cancel_is_reported_rather_than_what_the_watch_saw_after_it() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let squeezed = Arc::new(AtomicBool::new(false));
    let squeezing = squeezed.clone();
    let control = Arc::new(Control::new(Some(super::super::now_ms() + 120_000), None).unwrap()
      .with_floor_every(1024 * 1024 * 1024, Duration::from_millis(10),
        move || Some(if squeezing.load(Ordering::SeqCst) { 100 * 1024 * 1024 } else { 8 * 1024 * 1024 * 1024 })));
    let registry: Registry = Arc::default();
    registry.lock().unwrap().insert(("cancelled".into(), 1), control.clone());
    control.watch(Arc::new(|_| {}));
    assert!(cancel(&registry, "cancelled", 1));
    squeezed.store(true, Ordering::SeqCst);
    let until = Instant::now() + Duration::from_secs(30);
    while control.state.lock().unwrap().resource_failure.is_none() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
    assert!(control.state.lock().unwrap().resource_failure.is_some(), "the watch never saw the squeeze after the cancel");
    let error = control.settle().unwrap_err();
    assert!(error.contains("cancelled") && !error.contains("memory floor"), "{error}");
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn cancellation_reaps_every_worker_before_reporting_exit() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = spec(dir.path());
    spec.args.splice(0..0, strings(&["-re", "-progress", "pipe:1"]));
    let input = spec.args.iter().position(|arg| arg == "testsrc2=s=320x180:r=30:d=1").unwrap();
    spec.args[input] = "testsrc2=s=320x180:r=30:d=60".into();
    let (armed, progress) = mpsc::channel();
    let (ended, completion) = mpsc::channel();
    let observer: Observer = Arc::new(move |event| match event {
      ProcEvent::Stdout(text) if text.contains("frame=") => { let _ = armed.send(()); },
      ProcEvent::Exit(code) => { ended.send(code).unwrap(); },
      _ => {},
    });
    let registry: Registry = Arc::default();
    let pid = spawn(&ffmpeg(), &spec, observer, Arc::new(|| Ok(())), registry.clone(), super::super::Workspace::new(20_000_000_000)).unwrap();
    let control = registry.lock().unwrap().get(&(spec.id.clone(), pid)).unwrap().clone();
    progress.recv_timeout(Duration::from_secs(10)).expect("producer never made real progress");
    assert!(!cancel(&registry, "unrelated-job", pid));
    assert!(!control.state.lock().unwrap().cancelled);
    assert!(cancel(&registry, &spec.id, pid));
    assert_ne!(completion.recv_timeout(Duration::from_secs(10)).expect("cancelled workers did not settle"), Some(0));
    assert!(control.state.lock().unwrap().children.is_empty());
    assert!(registry.lock().unwrap().is_empty());
    assert!(!cancel(&registry, &spec.id, pid));
    assert!(!dir.path().join("part0.nut").exists());
    assert!(!dir.path().join("part1.nut").exists());
  }

  struct NativeStreamSpawner { registry: Registry, legacy_starts: Arc<std::sync::atomic::AtomicUsize> }

  impl Spawner for NativeStreamSpawner {
    fn identity(&self, _: &str) -> Result<ArtifactIdentity, String> { super::super::artifact_identity(&ffmpeg()) }
    fn spawn(&self, _: &JobSpec, _: Observer, _: Arc<super::super::Workspace>) -> Result<u32, String> {
      self.legacy_starts.fetch_add(1, Ordering::Relaxed);
      Err("streaming export must not replay through the retained-file transport".into())
    }
    fn spawn_stream(&self, spec: &JobSpec, observer: Observer, guard: StartGuard, workspace: Arc<super::super::Workspace>) -> Result<u32, String> {
      spawn(&ffmpeg(), spec, observer, guard, self.registry.clone(), workspace)
    }
    fn kill(&self, id: &str, pid: u32) { let _ = cancel(&self.registry, id, pid); }
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn supervisor_recovery_owns_stream_completion_and_publication() {
    let dir = tempfile::tempdir().unwrap();
    let journal = dir.path().join("journal");
    let work = dir.path().join("work");
    let legacy_starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let worker = Arc::new(NativeStreamSpawner { registry: Arc::default(), legacy_starts: legacy_starts.clone() });
    let original = Supervisor::new(worker.clone(), Arc::new(|_| {})).with_export_work_root(work.clone()).unwrap().with_export_root(journal.clone()).unwrap();
    let mut spec = spec(&work);
    spec.meta = serde_json::json!({ "kind": "export", "renderTransport": "partition-pipes-v1" });
    let stage = dir.path().join("delivered.partial");
    *spec.steps.last_mut().unwrap().last_mut().unwrap() = stage.to_string_lossy().into_owned();
    let destination = dir.path().join("delivered.nut");
    std::fs::write(&destination, b"old destination").unwrap();
    original.prepare_delivery(spec.id.clone(), "isolated-project".into(), stage.to_string_lossy().into(),
      destination.to_string_lossy().into(), DeliverySource::Render { paths: Vec::new() }).unwrap();
    let scratch = std::path::PathBuf::from(original.stage_render_scratch(&spec.id, vec![super::super::RenderScratchFile {
      name: "segments.ffconcat".into(), content: "ffconcat version 1.0\nfile 'part0.nut'\nduration 1\nfile 'part1.nut'\nduration 1\n".into(),
    }], vec![]).unwrap());
    spec.cwd = Some(scratch.to_string_lossy().into());
    original.retain_render_job(&spec).unwrap();
    drop(original);
    let (sender, receiver) = mpsc::channel();
    let recovered = Supervisor::new(worker, Arc::new(move |notice| {
      if let Notice::Changed(job) = notice { if job.state == JobState::Exited { sender.send(job).unwrap(); } }
    })).with_export_work_root(work).unwrap().with_export_root(journal).unwrap();
    assert!(recovered.recover_exports().is_empty());
    let job = receiver.recv_timeout(Duration::from_secs(30)).expect("recovered stream did not settle");
    assert_eq!(job.code, Some(0), "{}{}", job.stderr_head, job.stderr_tail);
    assert!(!job.killed);
    assert_eq!(legacy_starts.load(Ordering::Relaxed), 0);
    let delivery = recovered.delivery_list().pop().unwrap();
    assert!(delivery.producer_complete);
    assert_eq!(delivery.recovery_attempts, 1);
    assert_eq!(delivery.render_job.unwrap().steps.len(), 2);
    assert!(!scratch.join("part0.nut").exists());
    assert!(!scratch.join("part1.nut").exists());
    assert_eq!(std::fs::read(&destination).unwrap(), b"old destination");
    recovered.verify_delivery(&spec.id).unwrap();
    // The recovery keeps the file at the destination and saves the export beside it.
    let published = recovered.publish_delivery(&spec.id).unwrap();
    let beside = std::path::PathBuf::from(&published.dest_path);
    assert_eq!(beside.file_name().unwrap(), "delivered 2.nut");
    assert_eq!(std::fs::read(&destination).unwrap(), b"old destination");
    assert_eq!(published.identity.unwrap().sha256, super::super::artifact_identity(&beside).unwrap().sha256);
    let decoded = Command::new(ffmpeg()).args(["-v", "error", "-i"]).arg(&beside)
      .args(["-map", "0:v:0", "-f", "rawvideo", "pipe:1"]).output().unwrap();
    assert!(decoded.status.success());
    assert_eq!(decoded.stdout.len(), 5_184_000);
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn supervisor_rechecks_the_retained_identity_after_the_first_producer() {
    let dir = tempfile::tempdir().unwrap();
    let manifest = Arc::new(Mutex::new(None::<std::path::PathBuf>));
    let changed_manifest = manifest.clone();
    let legacy_starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let worker = Arc::new(NativeStreamSpawner { registry: Arc::default(), legacy_starts: legacy_starts.clone() });
    let changed = Arc::new(AtomicBool::new(false));
    let changed_once = changed.clone();
    let (sender, receiver) = mpsc::channel();
    let owner = Supervisor::new(worker, Arc::new(move |notice| match notice {
      Notice::Stdout { chunk, .. } if chunk.contains("frame=") && !changed_once.swap(true, Ordering::AcqRel) => {
        std::fs::write(changed_manifest.lock().unwrap().as_ref().unwrap(), "changed after producer admission").unwrap();
      },
      Notice::Changed(job) if job.state == JobState::Exited => { sender.send(job).unwrap(); },
      _ => {},
    })).with_export_work_root(dir.path().join("work")).unwrap().with_export_root(dir.path().join("journal")).unwrap();
    let mut spec = spec(dir.path());
    spec.args.splice(0..0, strings(&["-progress", "pipe:1"]));
    spec.meta = serde_json::json!({ "kind": "export", "renderTransport": "partition-pipes-v1" });
    let stage = dir.path().join("delivered.partial");
    let destination = dir.path().join("delivered.nut");
    *spec.steps.last_mut().unwrap().last_mut().unwrap() = stage.to_string_lossy().into_owned();
    std::fs::write(&destination, b"prior output").unwrap();
    owner.prepare_delivery(spec.id.clone(), "isolated-project".into(), stage.to_string_lossy().into(), destination.to_string_lossy().into(),
      DeliverySource::Render { paths: Vec::new() }).unwrap();
    let scratch = std::path::PathBuf::from(owner.stage_render_scratch(&spec.id, vec![super::super::RenderScratchFile {
      name: "segments.ffconcat".into(), content: "ffconcat version 1.0\nfile 'part0.nut'\nduration 1\nfile 'part1.nut'\nduration 1\n".into(),
    }], vec![]).unwrap());
    *manifest.lock().unwrap() = Some(scratch.join("segments.ffconcat"));
    spec.cwd = Some(scratch.to_string_lossy().into());
    owner.submit(spec).unwrap();
    let job = receiver.recv_timeout(Duration::from_secs(30)).expect("changed stream did not settle");
    assert!(changed.load(Ordering::Acquire));
    assert_ne!(job.code, Some(0));
    assert!(format!("{}{}", job.stderr_head, job.stderr_tail).contains("staged input changed"));
    assert!(!owner.delivery_list()[0].producer_complete);
    assert_eq!(std::fs::read(destination).unwrap(), b"prior output");
    assert_eq!(legacy_starts.load(Ordering::Relaxed), 0);
  }
}

/// Whether an export held still for minutes keeps everything it holds open: the pipes between its workers, the app's own
/// output sink and the graphics chip's encoder session (art-daddy/backlog#600). Run by hand on a PC with an AMD graphics
/// chip, which no CI runner has: ARTDADDY_FREEZE_GATE_SECONDS says how long to hold the export, and the test does nothing
/// without it.
///   cargo test --lib -- jobs::stream::freeze_gate:: --include-ignored --nocapture --test-threads 1
#[cfg(all(test, windows))]
mod freeze_gate {
  use super::*;
  use super::super::budget::Frozen;
  use sha2::Digest;
  use std::sync::mpsc;

  const FRAMES: usize = 480;
  const SMALL_FRAME: usize = 64 * 36 * 3 / 2;

  fn ffmpeg() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries").join("artdaddy-ffmpeg-x86_64-pc-windows-msvc.exe")
  }

  fn strings(args: &[&str]) -> Vec<String> { args.iter().map(|arg| (*arg).to_owned()).collect() }

  /// Two partitions drawn at 1080p, streamed through the app's pipes into the AMD chip's encoder with the arguments the app
  /// gives it (exportEncoder.ts) and written through the app's own output sink.
  fn chip_export(root: &Path, stage: &Path) -> JobSpec {
    let producer = |pattern: &str, name: &str| strings(&["-y", "-v", "error", "-nostdin", "-f", "lavfi", "-i", pattern,
      "-c:v", "ffv1", "-pix_fmt", "yuv420p", "-an", "-t", "8", "-f", "nut", name]);
    let mut last = strings(&["-y", "-v", "error", "-nostdin", "-f", "concat", "-safe", "1", "-i", "segments.ffconcat",
      "-c:v", "h264_amf", "-pix_fmt", "yuv420p", "-usage", "transcoding", "-quality", "quality", "-rc", "cqp",
      "-qp_i", "18", "-qp_p", "18", "-qp_b", "18", "-an", "-t", "16"]);
    last.push(stage.to_string_lossy().into_owned());
    JobSpec { id: "freeze-gate".into(), lane: "export".into(), program: "ffmpeg".into(),
      args: producer("testsrc2=s=1920x1080:r=30:d=8", "part0.nut"),
      steps: vec![producer("testsrc2=s=1920x1080:r=30:d=8,hue=H=t", "part1.nut"), last],
      cwd: Some(root.to_string_lossy().into_owned()),
      meta: serde_json::json!({ "_native_final_stage": stage.to_string_lossy(), "pcFloor": false, "activityMarks": false }) }
  }

  /// One run of the export, held still for `hold` once the chip has written part of the file while a producer still draws:
  /// the file it wrote, its frames decoded small, and what the hold saw.
  fn export(hold: Option<Duration>) -> (Vec<u8>, Vec<u8>, String) {
    let root = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let stage = out.path().join("chip.mp4");
    std::fs::File::create(&stage).unwrap();
    let workspace = super::super::Workspace::new(20_000_000_000);
    let key = super::super::Supervisor::workspace_key(&stage);
    let _claim = workspace.claim_output(&key, &|| Ok(())).unwrap();
    let spec = chip_export(root.path(), &stage);
    let (sender, receiver) = mpsc::channel();
    let log = Arc::new(Mutex::new(String::new()));
    let kept = log.clone();
    let observer: Observer = Arc::new(move |event| match event {
      ProcEvent::Exit(code) => { let _ = sender.send(code); },
      ProcEvent::Stderr(text) => kept.lock().unwrap().push_str(&text),
      ProcEvent::Stdout(_) => {},
    });
    let registry: Registry = Arc::default();
    let started = Instant::now();
    let pid = spawn(&ffmpeg(), &spec, observer, Arc::new(|| Ok(())), registry.clone(), workspace.clone()).unwrap();
    let control = registry.lock().unwrap().get(&(spec.id.clone(), pid)).cloned().unwrap();
    let mut seen = String::from("not held");
    if let Some(hold) = hold {
      let until = Instant::now() + Duration::from_secs(120);
      loop {
        let written = control.output_written();
        let producing = control.state.lock().unwrap().children.values()
          .any(|worker| matches!(worker.role, WorkerRole::PartitionProducer));
        if written > 0 && producing { break; }
        assert!(Instant::now() < until, "the export never reached its middle: written={written}");
        std::thread::sleep(Duration::from_millis(20));
      }
      let mut held: HashMap<u32, (WorkerRole, Arc<SharedChild>, Frozen)> = HashMap::new();
      let hold_all = |held: &mut HashMap<u32, (WorkerRole, Arc<SharedChild>, Frozen)>| {
        let workers = control.state.lock().unwrap().children.values().cloned().collect::<Vec<_>>();
        for worker in workers {
          match held.get_mut(&worker.child.id()) {
            Some((_, _, frozen)) => frozen.again().unwrap(),
            None => { held.insert(worker.child.id(), (worker.role, worker.child.clone(), Frozen::hold(&worker.child).unwrap())); },
          }
        }
      };
      hold_all(&mut held);
      let at = started.elapsed();
      // Bytes the encoder sent before it stopped can still be on their way to the sink: count from a moment later.
      std::thread::sleep(Duration::from_millis(500));
      hold_all(&mut held);
      let still = control.output_written();
      let begun = Instant::now();
      while begun.elapsed() < hold {
        std::thread::sleep(Duration::from_secs(1).min(hold.saturating_sub(begun.elapsed())).max(Duration::from_millis(1)));
        hold_all(&mut held);
        assert_eq!(control.output_written(), still, "a held export went on writing");
        for (role, child, _) in held.values() {
          assert!(matches!(child.try_wait(), Ok(None)), "a held {} ended while held", serde_json::json!(role));
        }
      }
      let roles = held.values().map(|(role, child, _)| format!("{} {}", serde_json::json!(role), child.id())).collect::<Vec<_>>();
      seen = format!("held {} workers ({}) {:.1} s into the export at {still} bytes written, for {:.1} s",
        held.len(), roles.join(", "), at.as_secs_f64(), begun.elapsed().as_secs_f64());
      held.clear();
    }
    let let_go = Instant::now();
    let code = receiver.recv_timeout(Duration::from_secs(600)).expect("the export did not settle");
    let log = log.lock().unwrap().clone();
    assert_eq!(code, Some(0), "{seen}\n{log}");
    seen.push_str(&format!("; settled {:.1} s after that, {:.1} s in all", let_go.elapsed().as_secs_f64(), started.elapsed().as_secs_f64()));
    let bytes = std::fs::read(&stage).unwrap();
    let decoded = Command::new(ffmpeg()).args(["-nostdin", "-v", "error", "-i"]).arg(&stage)
      .args(["-map", "0:v:0", "-vf", "scale=64:36", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]).output().unwrap();
    assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));
    assert_eq!(decoded.stdout.len(), FRAMES * SMALL_FRAME, "{seen}: the file does not hold every frame");
    (bytes, decoded.stdout, seen)
  }

  fn hash(bytes: &[u8]) -> String { format!("{:x}", sha2::Sha256::digest(bytes)) }

  #[test]
  #[ignore = "needs an AMD graphics chip and ARTDADDY_FREEZE_GATE_SECONDS; run by hand"]
  fn an_export_held_still_for_minutes_keeps_its_pipes_its_sink_and_its_chip_session() {
    let Ok(seconds) = std::env::var("ARTDADDY_FREEZE_GATE_SECONDS") else { return };
    let hold = Duration::from_secs(seconds.parse().expect("ARTDADDY_FREEZE_GATE_SECONDS is a whole number of seconds"));
    let (first, first_frames, first_seen) = export(None);
    let (again, again_frames, again_seen) = export(None);
    let (held, held_frames, held_seen) = export(Some(hold));
    println!("FREEZE GATE uninterrupted: {} ({} bytes; frames {}; {first_seen})", hash(&first), first.len(), hash(&first_frames));
    println!("FREEZE GATE again:         {} ({} bytes; frames {}; {again_seen})", hash(&again), again.len(), hash(&again_frames));
    println!("FREEZE GATE held:          {} ({} bytes; frames {}; {held_seen})", hash(&held), held.len(), hash(&held_frames));
    assert_eq!(hash(&first), hash(&again), "the chip does not write the same file twice, so a held run cannot be compared by its bytes");
    assert_eq!(hash(&held), hash(&first), "the export held still wrote a different file");
  }
}
