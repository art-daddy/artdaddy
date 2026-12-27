use super::{system_error, JobSpec, ProcEvent};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use shared_child::SharedChild;

mod pipe;
mod output;
mod activity;
pub(super) mod group;

/// A worker's start is let go only if this holds: checked right before every try to start it (`Control::spawn`).
pub(super) type StartGuard = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;
pub(super) type Registry = Arc<Mutex<HashMap<(String, u32), Arc<Control>>>>;
type Observer = Arc<dyn Fn(ProcEvent) + Send + Sync>;

struct ManifestScratch {
  owned: Option<(tempfile::TempDir, super::workspace::Charge)>,
  /// The export's record that the folder is its own (`super::TRANSIENTS`), dropped with this, once the folder has settled.
  _transient: super::TransientEntry,
}

impl ManifestScratch {
  fn open(cwd: &Path, workspace: &Arc<super::Workspace>, key: &str, entries: u64) -> Result<Self, String> {
    let usage = super::measured_scratch_usage(cwd, Path::new(""))?;
    workspace.account_allocated(key, usage)?;
    let charge = workspace.reserve_in(key, 0, entries, usage.volume)?;
    let directory = tempfile::Builder::new().prefix("native-stream-").tempdir_in(cwd).map_err(|error| system_error(&error))?;
    let transient = super::TransientEntry::own(directory.path());
    let scratch = Self { owned: Some((directory, charge)), _transient: transient };
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      if let Err(error) = std::fs::set_permissions(scratch.path(), std::fs::Permissions::from_mode(0o700)) {
        return Err(scratch.cleanup_error(system_error(&error)));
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
    // The lines are told joined by " | ", and a file's name can hold one on a Mac: inside a line it is written "|", so what stands
    // behind the sign is always the worker's next line (src/api/failureNames.ts).
    let line = line.split('|').map(str::trim).collect::<Vec<_>>().join("|");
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
    if Path::new(output).canonicalize().map_err(|error| system_error(&error))? !=
      Path::new(path).canonicalize().map_err(|error| system_error(&error))? {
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
    let settled = self.settle(charge, producer_complete, boundary);
    // However settlement ends, the writer is done: its claim must not hold the next export (backlog#1120).
    self.workspace.settle_output_writer(&self.key);
    settled
  }

  /// Keeps in `charge` only what is left on disk; an error before that returns the whole reservation.
  fn settle(&self, charge: super::workspace::Charge, producer_complete: bool, boundary: Result<(), String>) -> Result<(), String> {
    let metadata = std::fs::symlink_metadata(&self.path).map_err(|error| system_error(&error))?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
      return Err("native pending output is not a regular file".into());
    }
    let actual = metadata.len();
    let capped = actual >= self.limit;
    let discard = capped || !producer_complete || boundary.is_err();
    if discard {
      if let Err(error) = std::fs::remove_file(&self.path) {
        charge.retain();
        self.workspace.release(&self.key, self.limit.saturating_sub(actual), 0);
        return Err(format!("native incomplete output could not be cleaned: {}", system_error(&error)));
      }
    }
    charge.retain();
    self.workspace.release(&self.key, self.limit.saturating_sub(if discard { 0 } else { actual }), u64::from(discard));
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

/// Why the supervisor stopped a group of workers. Only the first reason is kept: the final encoder's end is read against it
/// (`EncoderEnd`), because a worker the supervisor killed for something else did not fail on its own.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum StopCause {
  /// A Cancel: the person, the app, or a test.
  Cancel,
  /// The deadline (the watch). Nothing stops an export for its memory or the PC's (budget.rs).
  Limit,
  /// A part of the picture or the continuous sound failed, or could not be started.
  Part,
  /// A pipe the supervisor reads from a worker failed.
  Reader,
  /// The final encoder ended, or closed its input while a part was still writing to it.
  Final,
}

/// How an export's worker ended, as the supervisor that owns it saw it: never from the worker's own words, so a worker that dies
/// printing nothing is still told apart from one the supervisor stopped. The page reads it to tell a failure of the graphics chip,
/// which encodes in the worker its line says ran it (`EncoderWorker`), from every other (exportQueue.ts `chipFailureOf`).
#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
enum EncoderEnd {
  /// It exited cleanly after all of its input.
  Completed,
  /// A fault of its own ended it (a crash's signal, or an exception code on Windows): nothing here ever ends a worker so.
  Faulted,
  /// It exited with an error before the supervisor stopped anything for another reason, or the supervisor ended it after the
  /// group was stopped for its own end.
  Failed,
  /// A signal ended it that the supervisor did not send (the system's, for one).
  Killed,
  /// The supervisor stopped it for something else first: a Cancel, a limit, a part that failed.
  Stopped,
  /// It exited cleanly before all of its input had come.
  Early,
  /// Its end could not be read, or it never started (`not_started_account`).
  Unknown,
}

/// The end of a crash: a status no supervisor here gives a worker. It ends a worker with SIGKILL (Unix) and with the exit code
/// `STOPPED_BY_APP` (Windows; exit code 1 when it cannot open the process). On Windows a crash is an exception status (`0xC000xxxx`:
/// an access violation, a stack overrun, an illegal instruction); ffmpeg's own error exits are its error codes, negative numbers
/// that are never of that form (`AVERROR(EINVAL)` is 0xFFFFFFEA, a missing filter 0xB3B6B908), so they are never taken for one.
fn faulted(status: &std::process::ExitStatus) -> bool {
  #[cfg(unix)]
  {
    use std::os::unix::process::ExitStatusExt;
    status.signal().is_some_and(|signal|
      [libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGABRT, libc::SIGFPE, libc::SIGTRAP, libc::SIGSYS].contains(&signal))
  }
  #[cfg(windows)]
  { status.code().is_some_and(|code| code as u32 & 0xFFFF_0000 == 0xC000_0000) }
  #[cfg(not(any(unix, windows)))]
  { let _ = status; false }
}

fn signalled(status: &std::process::ExitStatus) -> bool {
  #[cfg(unix)]
  { use std::os::unix::process::ExitStatusExt; status.signal().is_some() }
  #[cfg(not(unix))]
  { let _ = status; false }
}

/// How an export's worker ended, from how it exited (`WorkerExit`: its status, and whether the app itself ended it), whether all of
/// its input had come, and the first reason the supervisor stopped the group for, if it did. A worker the app ended after the
/// group was stopped for its own end (it closed its input while a part still wrote to it, and had not exited by itself in the
/// moment it was given, `Control::stop_after_copy`) failed on its own.
fn encoder_end(exit: Option<WorkerExit>, input_complete: bool, first_stop: Option<StopCause>) -> EncoderEnd {
  let Some(WorkerExit { status, by_app }) = exit else { return EncoderEnd::Unknown };
  if status.success() { return if input_complete { EncoderEnd::Completed } else { EncoderEnd::Early }; }
  if faulted(&status) { return EncoderEnd::Faulted; }
  if !matches!(first_stop, None | Some(StopCause::Final)) { return EncoderEnd::Stopped; }
  if !by_app && signalled(&status) { EncoderEnd::Killed } else { EncoderEnd::Failed }
}

fn status_words(status: Option<&std::process::ExitStatus>) -> String {
  let Some(status) = status else { return "unknown".into() };
  #[cfg(unix)]
  {
    use std::os::unix::process::ExitStatusExt;
    if let Some(signal) = status.signal() { return format!("signal {signal}"); }
  }
  match status.code() {
    Some(code) if cfg!(windows) && code < 0 => format!("exit 0x{:08x}", code as u32),
    Some(code) => format!("exit {code}"),
    None => "unknown".into(),
  }
}

/// The endings of the names of the graphics chips' own video encoders (ffmpeg's `<codec>_<api>`): AMD's AMF, NVIDIA's NVENC,
/// Intel's Quick Sync and Apple's VideoToolbox, the makers the exporter has an encoder for (src/timeline/exportEncoder.ts
/// `CHIPS`, which `every_chip_encoder_the_page_names_is_told_as_one` reads).
const CHIP_ENCODER_ENDINGS: [&str; 4] = ["_amf", "_nvenc", "_qsv", "_videotoolbox"];

/// Whether a worker's command runs a graphics chip's video encoder: the encoder named after its last `-c:v`, where the export's
/// builder names it (render.ts). A lossless part (`ffv1`), the join that copies the segments (`copy`), the sound (none) and the
/// processor (`libx264`) do not.
fn runs_chip_encoder(args: &[String]) -> bool {
  args.iter().rposition(|arg| arg == "-c:v").and_then(|at| args.get(at + 1))
    .is_some_and(|codec| CHIP_ENCODER_ENDINGS.iter().any(|ending| codec.ends_with(ending)))
}

/// Which export worker the supervisor's account (`encoder_diagnostics`) is of: whether it writes the export's file (`final`; a
/// part of a sequence, a segment and the sound write into the scratch) and whether its command runs a graphics chip's encoder
/// (`chip`: the final encode of a streamed or one-pass export on a chip, and each segment).
#[derive(Clone, Copy, Debug)]
struct EncoderWorker {
  writes_file: bool,
  chip: bool,
}

impl EncoderWorker {
  fn new(writes_file: bool, args: &[String]) -> Self { Self { writes_file, chip: runs_chip_encoder(args) } }
}

/// How the supervisor's own account of how an export's worker ended starts (`encoder_diagnostics`), as the page reads it
/// (src/timeline/nativeDiagnostics.ts).
pub(super) const ENCODER_ACCOUNT: &str = "native render encoder: ";
/// How the supervisor's own account of why a render failed starts, on a line of its own (jobs.rs `push_own`): a step's, on its own or
/// beside others, and the streamed engine's. The page reads a failure's cause from the last of them on (src/api/exportReason.ts
/// `causeAt`).
pub(super) const RENDER_FAILED: &str = "native render failed: ";
pub(super) const STREAMING_RENDER_FAILED: &str = "native streaming render failed: ";

/// The supervisor's own account of how an export's worker ended: whether it wrote the export's file, whether it ran a graphics
/// chip's encoder (a yes or no only: the line can reach a failure's report, so it never names the encoder), and how it ended.
/// Printed once a worker has gone and every pipe from it has been read (the streamed engine's once all of its workers have), so
/// the last such line of a step in a job's output is always the supervisor's, whatever a worker printed; a failed export's
/// output ends with the failed step's own, told again when a step beside it spoke after it (jobs.rs `end_with_own_words`). No
/// word of it is one the page's reason for a failure reads (exportReason.ts): it adds no reason, it only tells the end.
fn encoder_diagnostics(worker: EncoderWorker, end: EncoderEnd, status: Option<&std::process::ExitStatus>) -> String {
  encoder_account(worker, end, &status_words(status))
}

fn encoder_account(worker: EncoderWorker, end: EncoderEnd, status: &str) -> String {
  format!("{ENCODER_ACCOUNT}{}\n", serde_json::json!({ "final": worker.writes_file, "chip": worker.chip, "ended": end,
    "status": status }))
}

/// The account of a step whose worker never started (refused at its start, or a start that failed): it ran no encoder, a chip's
/// or any other, and has no end to read. The supervisor tells it for a failed step that has no account of its own, so the page
/// does not read another step's as this one's (jobs.rs `end_with_own_words`).
pub(super) fn not_started_account(writes_file: bool) -> String {
  encoder_account(EncoderWorker { writes_file, chip: false }, EncoderEnd::Unknown, "not started")
}

/// The account a worker gives that wrote the export's file or not, ran a chip's encoder or not, and exited cleanly after all of its
/// input or crashed (an access violation's status), for the tests of the steps that run beside it (jobs/parallel_tests.rs).
#[cfg(test)]
pub(super) fn account_for_tests(writes_file: bool, chip: bool, crashed: bool) -> String {
  let (end, status) = if crashed { (EncoderEnd::Faulted, "exit 0xc0000005") } else { (EncoderEnd::Completed, "exit 0") };
  encoder_account(EncoderWorker { writes_file, chip }, end, status)
}

/// The account a worker gives that wrote the export's file or not, ran a chip's encoder or not, and exited with an error of its
/// own before anything else was stopped (exit 1), for the same tests.
#[cfg(test)]
pub(super) fn failed_account_for_tests(writes_file: bool, chip: bool) -> String {
  encoder_account(EncoderWorker { writes_file, chip }, EncoderEnd::Failed, "exit 1")
}

#[derive(Default)]
struct State {
  /// Why the group was first stopped, when it was (see `StopCause`).
  first_stop: Option<StopCause>,
  cancelled: bool,
  input_closed: bool,
  last_producer_started: bool,
  consumer_completed: bool,
  /// The final encoder's end has been recorded (`consumer_completed` says how it ended).
  consumer_ended: bool,
  settled: bool,
  /// Why the deadline stopped the work, once it has.
  expiry: Option<Failure>,
  /// Why the app was asked to stop the work (a cancel), when the asking stopped it.
  stop_cause: Option<Failure>,
  /// The workers the app itself set out to end: an end like the app's is then the app's doing, not the worker's.
  stopped: HashSet<u32>,
  resident_peak: u64,
  resident_workers: Vec<ResidentWorker>,
  children: HashMap<u32, RegisteredWorker>,
  final_output: Option<FinalOutput>,
}

pub(super) struct Control {
  state: Mutex<State>,
  wake: pipe::Wake,
  budget: super::budget::Budget,
  /// When the job is stopped for running long, if ever: never for an export (see `execution_deadline`).
  deadline: Option<Instant>,
  settled: Condvar,
  /// Told when the final encoder's end is recorded or the work is stopped (`ended_by_complete_encoder`).
  consumer_end: Condvar,
}

fn admitted_deadline(deadline_ms: Option<u64>) -> Result<Option<Instant>, String> {
  let Some(deadline_ms) = deadline_ms else { return Ok(None) };
  let remaining = deadline_ms.checked_sub(super::now_ms()).filter(|remaining| *remaining > 0)
    .ok_or("render execution deadline has already expired")?;
  Instant::now().checked_add(Duration::from_millis(remaining)).map(Some).ok_or_else(|| "render execution deadline overflow".into())
}

impl Control {
  /// The control of one render's workers. It holds them to no memory limit and never stops them for memory: what it measures
  /// of their memory is for the report and the plan (budget.rs says why).
  fn new(deadline_ms: Option<u64>, final_output: Option<FinalOutput>) -> Result<Self, String> {
    let deadline = admitted_deadline(deadline_ms)?;
    Ok(Self { state: Mutex::new(State { final_output, ..State::default() }), wake: pipe::Wake::new().map_err(|error| system_error(&error))?,
      budget: super::budget::Budget::new()?, deadline, settled: Condvar::new(), consumer_end: Condvar::new() })
  }

  fn spawn(self: &Arc<Self>, executable: &Path, args: &[String], cwd: Option<&str>,
    input: bool, role: WorkerRole, guard: &StartGuard) -> Result<TrackedChild, String> {
    let mut command = Command::new(executable);
    command.args(args).stdin(if input { Stdio::piped() } else { Stdio::null() })
      .stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(cwd) = cwd { command.current_dir(cwd); }
    #[cfg(windows)]
    {
      use std::os::windows::process::CommandExt;
      command.creation_flags(0x08000000);
    }
    // The checks a start must pass are made right before every try, under the group's lock, which is held until the worker is
    // registered and let go while it waits for a seat (budget.rs `SEAT_WAIT`). A stop, a passed deadline or a guard taken back
    // while it waited refuses it; checked once before the wait, they let it run (review of #190, finding 4).
    let (group, deadline) = (&self.state, self.deadline);
    let (child, mut state) = self.budget.spawn(&mut command, move |command| {
      let state = group.lock().unwrap_or_else(|error| error.into_inner());
      if state.cancelled { return Err("streaming render was cancelled before worker start".into()); }
      if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
        return Err("render execution deadline expired before worker start".into());
      }
      guard()?;
      if let Some(output) = state.final_output.as_ref() {
        output.output_limit.as_ref().ok_or("native output write limit is missing")?.configure(command);
      }
      Ok(state)
    })?;
    let child = Arc::new(child);
    state.children.insert(child.id(), RegisteredWorker { child: child.clone(), role });
    Ok(TrackedChild { child: Some(child), control: self.clone() })
  }

  /// Stop every worker, for a Cancel. The ones still running are ended by the app, and marked so that their end is not taken
  /// for their own; only then is the output refused and every copy woken, so that no worker sees a closed pipe before it is ended.
  fn stop(&self) { self.stop_with(StopCause::Cancel, None); }

  /// Stop every worker of the group, for `cause`. The first stop's cause is the one kept (`first_stop`).
  fn stop_for(&self, cause: StopCause) { self.stop_with(cause, None); }

  /// Stop for a Cancel asked of the work, with `words`: the failure to report if this is what stops the work.
  fn cancel_with(&self, words: &str) { self.stop_with(StopCause::Cancel, Some(words)); }

  fn stop_with(&self, cause: StopCause, words: Option<&str>) {
    let children = {
      let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
      if state.cancelled { return; }
      if let Some(words) = words { state.stop_cause = Some(Failure::new(Weight::Cause, words)); }
      state.cancelled = true;
      state.first_stop = Some(cause);
      self.consumer_end.notify_all();
      state.children.values().map(|worker| worker.child.clone()).collect::<Vec<_>>()
    };
    for child in children { self.end(&child); }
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

  /// Stop for `cause` after a copy into the final encoder failed. The encoder is first given up to 2 s to end by itself: one
  /// that fails closes its inputs while it cleans up, before it exits, and ending it then would hide its own failure behind the
  /// copy's (and its own end, which it then tells first, is the stop's cause: `first_stop`).
  fn stop_after_copy(&self, cause: StopCause) {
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
    self.stop_for(cause);
  }

  /// Record how the final encoder ended and wake whatever waits for it (`ended_by_complete_encoder`). True when the end was
  /// expected: every producer had started.
  fn record_consumer_end(&self, completed: bool) -> bool {
    let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    state.consumer_completed = completed;
    state.consumer_ended = true;
    self.consumer_end.notify_all();
    state.input_closed || state.last_producer_started
  }

  /// Whether a copy into the final encoder that stopped with `error` was ended by the encoder completing, so that what is left
  /// is drained rather than reported. A closed pipe is judged by the encoder's end, waited for (a stop ends the wait as a
  /// failure): an encoder that completes closes its inputs while it cleans up, before it exits, so a copy can find its pipe
  /// closed before the end is recorded, and reading the record without waiting took a complete export for a failed copy
  /// (art-daddy/backlog#852). An interruption is judged by the record as it stands: the wake comes only once the end is
  /// recorded or the work is stopped, and one that is not the wake's fails the copy rather than wait for an encoder that may
  /// be waiting for it.
  fn ended_by_complete_encoder(&self, error: &std::io::Error) -> bool {
    let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    match error.kind() {
      std::io::ErrorKind::BrokenPipe => self.consumer_end.wait_while(state, |state| !state.consumer_ended && !state.cancelled)
        .unwrap_or_else(|error| error.into_inner()).consumer_completed,
      std::io::ErrorKind::Interrupted => state.consumer_completed,
      _ => false,
    }
  }

  /// A failure seen now: of `weight`, unless the app had already stopped the work, when it is what the stop did.
  fn failure(&self, weight: Weight, text: impl Into<String>) -> Failure {
    Self::failure_in(&self.state.lock().unwrap_or_else(|error| error.into_inner()), weight, text)
  }

  fn failure_in(state: &State, weight: Weight, text: impl Into<String>) -> Failure {
    Failure::new(if state.cancelled { Weight::KnockOn } else { weight }, text)
  }

  fn first_stop(&self) -> Option<StopCause> {
    self.state.lock().unwrap_or_else(|error| error.into_inner()).first_stop
  }

  fn redactor(&self) -> output::Redactor {
    self.state.lock().unwrap_or_else(|error| error.into_inner()).final_output.as_ref()
      .and_then(|output| output.output_limit.as_ref()).map(output::OutputLimit::redactor).unwrap_or_default()
  }

  fn watch(self: &Arc<Self>) {
    let control = self.clone();
    std::thread::spawn(move || {
      let mut state = control.state.lock().unwrap_or_else(|error| error.into_inner());
      while !state.settled {
        let remaining = control.deadline.map(|deadline| deadline.saturating_duration_since(Instant::now()));
        if remaining.is_some_and(|remaining| remaining.is_zero()) {
          let expiry = Self::failure_in(&state, Weight::Cause, "render execution deadline expired; worker group stopped");
          state.expiry = Some(expiry);
          drop(state);
          control.stop_for(StopCause::Limit);
          return;
        }
        let workers = state.children.values().cloned().collect::<Vec<_>>();
        let children = workers.iter().map(|worker| worker.child.clone()).collect::<Vec<_>>();
        drop(state);
        // What the workers hold, for the peak the report and the plan read; a reading that fails is left out. Nothing here
        // stops a worker for its memory or the PC's (budget.rs).
        let resident = super::budget::resident_samples(&children);
        state = control.state.lock().unwrap_or_else(|error| error.into_inner());
        if state.settled { return; }
        if let Ok((bytes, samples)) = resident {
          if bytes >= state.resident_peak {
            state.resident_peak = bytes;
            state.resident_workers = workers.iter().filter_map(|worker|
              samples.iter().find(|(pid, _)| *pid == worker.child.id()).map(|(pid, bytes)|
                ResidentWorker { pid: *pid, role: worker.role, bytes: *bytes })).collect();
            state.resident_workers.sort_by_key(|worker| worker.pid);
          }
        }
        let poll = Duration::from_millis(100);
        state = control.settled.wait_timeout(state, remaining.map_or(poll, |remaining| remaining.min(poll)))
          .unwrap_or_else(|error| error.into_inner()).0;
      }
    });
  }

  fn memory_diagnostics(&self) -> String {
    let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    format!("native render resident: {}\n", serde_json::json!({ "sampled_peak": state.resident_peak,
      "workers_at_peak": state.resident_workers }))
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
    let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    let cleanup = if !state.children.is_empty() { Err("native output still has unsettled writers".into()) }
      else if let Some(output) = state.final_output.as_mut() { output.finish(producer.is_ok()) }
      else { Ok(()) };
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
    if state.expiry.is_none() && self.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
      let expiry = Self::failure_in(&state, Weight::Cause, "render execution deadline expired; worker group stopped");
      state.expiry = Some(expiry);
    }
    self.settled.notify_all();
    earliest([state.expiry.clone(), state.stop_cause.clone()].into_iter().flatten().map(Err))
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

/// How a worker ended, as the app saw it: its exit status, and whether the app itself ended it while stopping the work (it set out
/// to end it, and it ended the way the app ends a worker).
#[derive(Clone, Copy, Debug)]
struct WorkerExit {
  status: std::process::ExitStatus,
  by_app: bool,
}

impl TrackedChild {
  fn child(&self) -> &SharedChild { self.child.as_ref().expect("tracked worker exists") }

  /// Wait for the worker to end: how it ended, when that could be read, and its end told when it is observed: its own failure is
  /// a cause, an end the app gave it while stopping the work is a knock-on.
  fn wait_exit(mut self) -> (Option<WorkerExit>, Result<(), Failure>) {
    let status = match self.child().wait() {
      Ok(status) => status,
      Err(error) => return (None, Err(Failure::new(Weight::Cause, system_error(&error)))),
    };
    let pid = self.child().id();
    let marked = {
      let mut state = self.control.state.lock().unwrap_or_else(|error| error.into_inner());
      state.children.remove(&pid);
      state.stopped.contains(&pid)
    };
    self.child.take();
    let by_app = marked && ended_by_app(&status);
    let ended = if status.success() { Ok(()) }
      else if by_app { Err(Failure::new(Weight::KnockOn, format!("worker stopped by the app ({status})"))) }
      else { Err(Failure::new(Weight::Cause, format!("worker exited with {status}"))) };
    (Some(WorkerExit { status, by_app }), ended)
  }

  /// The worker's end: its own failure is a cause, an end the app gave it while stopping the work is a knock-on.
  fn wait(self) -> Result<(), Failure> { self.wait_exit().1 }
}

impl Drop for TrackedChild {
  fn drop(&mut self) {
    if let Some(child) = self.child.take() {
      let _ = child.kill();
      if child.wait().is_ok() {
        self.control.state.lock().unwrap_or_else(|error| error.into_inner()).children.remove(&child.id());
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

fn pump_audio(executable: &Path, cwd: Option<&str>, audio: AudioProducer, mut pipe: pipe::Pipe,
  control: Arc<Control>, observer: Observer, guard: StartGuard) -> JoinHandle<Result<(), Failure>> {
  let executable = executable.to_path_buf();
  let cwd = cwd.map(str::to_owned);
  std::thread::spawn(move || {
    let result = (|| -> Result<(), Failure> {
      let args = super::captured_output_args(&audio.args).map_err(|error| control.failure(Weight::Cause, error))?;
      let producer = control.spawn(&executable, &args, cwd.as_deref(), false, WorkerRole::ContinuousAudio, &guard)
        .map_err(|error| control.failure(Weight::Cause, format!("could not start ffmpeg: {error}")))?;
      let mut bytes = producer.child().take_stdout().ok_or_else(|| control.failure(Weight::Cause, "continuous audio producer has no output"))?;
      let errors = producer.child().take_stderr().ok_or_else(|| control.failure(Weight::Cause, "continuous audio producer has no diagnostics"))?;
      let tail = SharedTail::default();
      let diagnostics = reader_with_tail(errors, observer, control.clone(), None, true, Some(tail.clone()));
      let copied = match pipe.copy(&mut bytes, &control.wake) {
        Err(error) if control.ended_by_complete_encoder(&error) =>
            std::io::copy(&mut bytes, &mut std::io::sink()).map(|_| ()),
        result => result,
      };
      // A pipe the final encoder no longer reads is the final encoder's end, not the sound's.
      let copied = copied.map_err(|error| {
        let failure = control.failure(Weight::Symptom, system_error(&error));
        control.stop_after_copy(if error.kind() == std::io::ErrorKind::BrokenPipe { StopCause::Final } else { StopCause::Part });
        failure
      });
      let ended = producer.wait();
      let errors = join(diagnostics);
      earliest([copied, ended.map_err(|failure| failure.with_tail(&tail)), errors])
    })();
    // The sound's own failure is told before the final encoder can hear of it: its pipe closes only once the group was stopped
    // for it, so the final encoder, which would find its sound cut short and could end with an error first, is never taken to
    // have failed by itself.
    if result.is_err() { control.stop_for(StopCause::Part); }
    drop(pipe);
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
          let failure = control.failure(Weight::Symptom, system_error(&error));
          control.stop_for(StopCause::Reader);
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
  if let Some(control) = control { control.cancel_with("streaming render was cancelled"); true } else { false }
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
    // Whether this worker writes the export's file (the final encode) or a step whose output is captured (a part of a sequence):
    // either is an export's worker, and says how it ended and whether it ran a graphics chip's encoder (`encoder_diagnostics`).
    let writes = final_output.as_ref().map(|_| true).or(captured.then_some(false)).map(|writes| EncoderWorker::new(writes, &args));
    let control = Arc::new(Control::new(deadline, final_output)?);
    let guard: StartGuard = Arc::new(|| Ok(()));
    let worker = control.spawn(executable, &args, spec.cwd.as_deref(), false, WorkerRole::Single, &guard)?;
    let output = worker.child().take_stdout().ok_or("native worker has no output stream")?;
    let errors = worker.child().take_stderr().ok_or("native worker has no error stream")?;
    Ok((control, worker, output, errors, writes))
  })();
  let (control, worker, mut output, errors, writes) = match started {
    Ok(started) => started,
    Err(error) => return Err(match capture { Some(capture) => capture.abort(error), None => error }),
  };
  let pid = worker.child().id();
  let key = (spec.id.clone(), pid);
  registry.lock().unwrap_or_else(|error| error.into_inner()).insert(key.clone(), control.clone());
  control.watch();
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
          let count = output.read(&mut buffer).map_err(|error| output_control.failure(Weight::Symptom, system_error(&error)))?;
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
        output_control.stop_for(StopCause::Reader);
        if capture.is_none() {
          let filtered = redactor.push(&[], true);
          if !filtered.is_empty() { output_observer(ProcEvent::Stdout(String::from_utf8_lossy(&filtered).into_owned())); }
        }
      }
      (read, capture)
    });
    let (exit, ended) = worker.wait_exit();
    let end = writes.map(|writes| (writes, encoder_end(exit, true, control.first_stop()), exit.map(|exit| exit.status)));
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
    // After the worker has gone and both of its pipes have been read: nothing it printed can come after this line.
    if let Some((writes, end, status)) = end { observer(ProcEvent::Stderr(encoder_diagnostics(writes, end, status.as_ref()))); }
    registry.lock().unwrap_or_else(|error| error.into_inner()).remove(&key);
    match result {
      Ok(()) => observer(ProcEvent::Exit(Some(0))),
      Err(error) => {
        observer(ProcEvent::Stderr(format!("{RENDER_FAILED}{error}\n")));
        observer(ProcEvent::Exit(Some(-1)));
      }
    }
  });
  Ok(pid)
}

pub(super) fn spawn(executable: &Path, spec: &JobSpec, observer: Observer,
  guard: StartGuard, registry: Registry, workspace: Arc<super::Workspace>) -> Result<u32, String> {
  let (final_args, remaining) = spec.steps.split_last().ok_or("streaming render needs producers and a final command")?;
  // The final encoder writes the export's file, and runs a graphics chip's encoder when the export does.
  let encoder = EncoderWorker::new(true, final_args);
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
      let pipe = pipe::Pipe::new(scratch_guard.path(), index).map_err(|error| system_error(&error))?;
      manifest_content.push_str(&format!("file '{}'\nduration {duration:.9}\n", pipe.path().replace('\'', "'\\''")));
      pipes.push(pipe);
    }
    let audio_pipe = audio.as_ref().map(|_| pipe::Pipe::new(scratch_guard.path(), producers.len())).transpose().map_err(|error| system_error(&error))?;
    let mut final_args = consumer_args(final_args, &manifest, audio_pipe.as_ref().map(|pipe| pipe.path()))?;
    scratch_guard.admit_manifest(manifest_content.len() as u64)?;
    std::fs::write(&manifest, manifest_content).map_err(|error| system_error(&error))?;
    let final_budget = FinalOutput::open(spec, &mut final_args, workspace.clone())?;
    let control = Arc::new(Control::new(deadline, final_budget)?);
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
  control.watch();
  if activity::wanted(spec) { activity::start(&control, observer.clone()); }
  let executable = executable.to_path_buf();
  let cwd = spec.cwd.clone();
  // The stand-in for a loaded PC in the tests: the encoder's end is recorded this long after it exits, as when the PC is
  // slow to run the thread that waits for it (art-daddy/backlog#852).
  #[cfg(test)]
  let recorded_late = spec.meta.get("_test_consumer_end_delay_ms").and_then(serde_json::Value::as_u64).map(Duration::from_millis);
  std::thread::spawn(move || {
    let audio_worker = audio.zip(audio_pipe).map(|(audio, pipe)|
      pump_audio(&executable, cwd.as_deref(), audio, pipe, control.clone(), observer.clone(), guard.clone()));
    let final_phase = Arc::new(AtomicBool::new(false));
    let final_output = reader(output, observer.clone(), control.clone(), Some((Some(producers.len()), final_phase.clone())), false);
    let final_tail = SharedTail::default();
    let final_errors = reader_with_tail(errors, observer.clone(), control.clone(), None, true, Some(final_tail.clone()));
    let waiting_control = control.clone();
    let waiter = std::thread::spawn(move || {
      let (exit, result) = consumer.wait_exit();
      #[cfg(test)]
      if let Some(late) = recorded_late { std::thread::sleep(late); }
      let expected_end = waiting_control.record_consumer_end(result.is_ok());
      let result = result.and_then(|()| if expected_end { Ok(()) }
        else { Err(waiting_control.failure(Weight::Cause, "worker exited before its producer input completed")) });
      if result.is_err() { waiting_control.stop_for(StopCause::Final); }
      else { waiting_control.wake.signal(); }
      let end = encoder_end(exit, expected_end, waiting_control.first_stop());
      (result, end, exit.map(|exit| exit.status))
    });
    // Each part's pipe is held here until the part has ended well (then it closes, and the final encoder reads its end) or the group
    // was stopped for it: a part that fails on its own is told before the final encoder can hear of it, so the final encoder, which
    // would find its input cut short and could end with an error first, is never taken to have failed by itself.
    let mut pipes = pipes.into_iter().map(Some).collect::<Vec<_>>();
    let produced = (|| -> Result<(), Failure> {
      for (step, (args, held)) in producers.iter().zip(pipes.iter_mut()).enumerate() {
        let last = step + 1 == producers.len();
        if last { control.state.lock().unwrap_or_else(|error| error.into_inner()).last_producer_started = true; }
        observer(ProcEvent::Stdout(format!("artdaddy_step={step}\n")));
        let pipe = held.as_mut().ok_or_else(|| control.failure(Weight::Cause, format!("producer {} has no pipe", step + 1)))?;
        let producer = control.spawn(&executable, args, cwd.as_deref(), false, WorkerRole::PartitionProducer, &guard)
          .map_err(|error| control.failure(Weight::Cause, format!("producer {} could not start: {error}", step + 1)))?;
        let mut bytes = producer.child().take_stdout().ok_or_else(|| control.failure(Weight::Cause, "streaming producer has no media output"))?;
        let errors = producer.child().take_stderr().ok_or_else(|| control.failure(Weight::Cause, "streaming producer has no error output"))?;
        let tail = SharedTail::default();
        let progress = reader_with_tail(errors, observer.clone(), control.clone(), Some((Some(step), Arc::new(AtomicBool::new(true)))), true,
          Some(tail.clone()));
        let drained = |bytes: &mut std::process::ChildStdout| std::io::copy(bytes, &mut std::io::sink()).map(|_| ());
        let copied = match pipe.copy(&mut bytes, &control.wake) {
          Err(error) if last && error.kind() == std::io::ErrorKind::BrokenPipe => drained(&mut bytes),
          Err(error) if last && error.kind() == std::io::ErrorKind::Interrupted &&
              control.state.lock().unwrap_or_else(|error| error.into_inner()).consumer_completed => drained(&mut bytes),
          result => result,
        };
        // A pipe the final encoder no longer reads (it ended, or closed its input) is the final encoder's end: a part that
        // finds it gone has not failed on its own, whichever of the two the supervisor hears about first.
        let copied = copied.map_err(|error| {
          let failure = control.failure(Weight::Symptom, system_error(&error));
          let closed = matches!(error.kind(), std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::NotConnected);
          control.stop_after_copy(if closed { StopCause::Final } else { StopCause::Part });
          failure
        });
        let ended = producer.wait();
        let read = join(progress);
        earliest([copied, ended.map_err(|failure| failure.with_tail(&tail)), read])
          .map_err(|failure| failure.prefixed(&format!("producer {} failed: ", step + 1)))?;
        // The part ended well: its pipe closes, and the final encoder reads its end.
        *held = None;
      }
      control.state.lock().unwrap_or_else(|error| error.into_inner()).input_closed = true;
      final_phase.store(true, Ordering::Release);
      observer(ProcEvent::Stdout(format!("artdaddy_step={}\n", producers.len())));
      Ok(())
    })();
    if produced.is_err() { control.stop_for(StopCause::Part); }
    drop(pipes);
    let audio_result = audio_worker.map(join).unwrap_or(Ok(()));
    let (consumed, end, status) = waiter.join()
      .unwrap_or_else(|_| (Err(Failure::from("streaming worker thread panicked")), EncoderEnd::Unknown, None));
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
    // After every worker of the group has gone and every pipe from them has been read: nothing a worker printed can come
    // after this line.
    observer(ProcEvent::Stderr(encoder_diagnostics(encoder, end, status.as_ref())));
    result = with_cleanup(result, control.finish_scratch(scratch_guard));
    registry.lock().unwrap_or_else(|error| error.into_inner()).remove(&child_key);
    match result {
      Ok(()) => observer(ProcEvent::Exit(Some(0))),
      Err(error) => {
        observer(ProcEvent::Stderr(format!("{STREAMING_RENDER_FAILED}{error}\n")));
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

  /// How long a test waits for a render to settle: far past what any render here takes (seconds; most are also stopped by their
  /// 60 s execution deadline), so that only a hang reaches it.
  const HANG: Duration = Duration::from_secs(120);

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

  // art-daddy/backlog#474 P3, review round 3: a streamed render's folder is one of the export's own transient entries by the
  // export's records, from when it is made until it has been removed. A walk of its scratch that lists it and then finds it
  // removed (its render ended in between) measures the scratch as it is now, as a walk after the removal does.
  #[test]
  fn a_walk_measures_through_a_streamed_renders_folder_being_removed() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(directory.path().join("segments.ffconcat"), [b'c'; 100]).unwrap();
    let workspace = super::super::Workspace::new(1024 * 1024);
    let key = Supervisor::workspace_key(directory.path());
    let scratch = ManifestScratch::open(directory.path(), &workspace, &key, 2).unwrap();
    let folder = scratch.path().to_path_buf();
    std::fs::write(folder.join("producers.ffconcat"), [b'm'; 50]).unwrap();
    let owner = Arc::new(Mutex::new(Some(scratch)));
    let ending = owner.clone();
    let listed_folder = folder.clone();
    let _hook = super::super::ScratchWalkHookGuard::install(Arc::new(move |listed: &Path| {
      if listed == listed_folder { if let Some(scratch) = ending.lock().unwrap().take() { scratch.close().unwrap(); } }
    }));
    let walked = super::super::measured_scratch_usage(directory.path(), Path::new(""))
      .unwrap_or_else(|error| panic!("the walk failed: {error}"));
    assert!(owner.lock().unwrap().is_none() && !folder.exists(), "the walk never listed the folder");
    let after = super::super::measured_scratch_usage(directory.path(), Path::new("")).unwrap();
    assert_eq!((walked.bytes, walked.allocated, walked.entries), (after.bytes, after.allocated, after.entries));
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

  /// The export of `stage` as its running encode holds it: its output claim and its temporary space.
  fn admitted_output(workspace: &Arc<super::super::Workspace>, stage: &Path)
    -> Result<(String, super::super::workspace::OutputClaim, FinalOutput), String> {
    std::fs::File::create(stage).unwrap();
    let key = super::super::Supervisor::workspace_key(stage);
    let polls = std::cell::Cell::new(0);
    let claim = workspace.claim_output(&key, &|| {
      polls.set(polls.get() + 1);
      if polls.get() > 20 { Err("it still waits for the export before it".into()) } else { Ok(()) }
    })?;
    let mut admitted = spec(stage.parent().unwrap());
    admitted.meta["_native_final_stage"] = serde_json::json!(stage.to_string_lossy());
    let mut args = vec![stage.to_string_lossy().into_owned()];
    let final_output = FinalOutput::open(&admitted, &mut args, workspace.clone())?.ok_or("no final output")?;
    Ok((key, claim, final_output))
  }

  // art-daddy/backlog#1120: a drive pulled while its export runs. The dead export must give back its claim and its temporary
  // space, or every later export waits for it (or gets almost no space) until the app restarts.
  #[test]
  fn an_output_whose_drive_is_gone_leaves_no_claim_or_space_behind() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = super::super::Workspace::with_admission_headroom(16 * 1024 * 1024, 64 * 1024);
    let export = |name: &str| admitted_output(&workspace, &directory.path().join(name));
    let (key, claim, mut first) = export("first.mp4").unwrap();
    let limit = first.limit;
    first.path = directory.path().join("gone-drive").join("first.mp4");
    assert!(first.finish(false).is_err());
    drop(first);
    drop(claim);
    workspace.finish_output_claim(&key);
    let (_, _claim, next) = export("next.mp4").unwrap_or_else(|error| panic!("the next export could not start: {error}"));
    assert!(next.limit >= limit, "the next export got {} of the {limit} bytes of temporary space", next.limit);
  }

  // art-daddy/backlog#1120, another way settlement ends: a stage that cannot be removed stays on disk and stays counted, and
  // the export still gives back its claim and the rest of its space.
  #[test]
  fn an_output_that_cannot_be_removed_leaves_no_claim_behind() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = super::super::Workspace::with_admission_headroom(16 * 1024 * 1024, 64 * 1024);
    let held = directory.path().join("held");
    std::fs::create_dir(&held).unwrap();
    let (_, claim, mut first) = admitted_output(&workspace, &held.join("first.mp4")).unwrap();
    let limit = first.limit;
    first.output_limit = None; // closes the app's writer, so the test can write the stage
    std::fs::write(&first.path, [1u8; 1000]).unwrap();
    let _blocker = super::super::export_delivery_tests::CleanupBlocker::open(&first.path);
    let error = first.finish(false).unwrap_err();
    assert!(error.contains("could not be cleaned"), "{error}");
    drop(claim);
    let (_, _claim, next) = admitted_output(&workspace, &directory.path().join("next.mp4"))
      .unwrap_or_else(|error| panic!("the next export could not start: {error}"));
    assert_eq!(next.limit, limit - 1000);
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
    let code = receiver.recv_timeout(HANG).expect("streaming render did not settle");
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
      // The clean-up is the only failure: the workers' own work succeeded, so a short file below is not explained by a
      // failure of theirs (art-daddy/backlog#852).
      assert!(diagnostics.contains("native streaming render failed: native streaming scratch cleanup failed"), "audio={audio}: {diagnostics}");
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
      assert_eq!(decoded.stdout.len(), frame_bytes * 60, "audio={audio}: {} of 60 frames delivered\n{diagnostics}", decoded.stdout.len() / frame_bytes);
      assert_ne!(&decoded.stdout[..frame_bytes], &decoded.stdout[frame_bytes * 59..]);
      std::fs::remove_dir_all(manifest.parent().unwrap()).unwrap();
      let key = super::super::Supervisor::workspace_key(directory.path());
      workspace.release(&key, bytes.len() as u64, 4 + u64::from(audio));
      assert_eq!(workspace.available_bytes(), 1024 * 1024);
      println!("native streaming cleanup refusal: audio={audio}, workers_reaped=true, decoded_frames=60, retained_manifest_bytes={}", bytes.len());
    }
  }

  // art-daddy/backlog#852: an encoder that has all it needs stops reading its sound and closes that input while it cleans up,
  // before it exits. The copy of the sound it left unread then finds its pipe closed (on Windows the write fails) before the
  // encoder's end is recorded, and is judged by that end, waited for: a complete encoder makes a complete export, a failed one
  // is reported as the encoder's failure. The stand-in for a loaded PC records the encoder's end 1 s after it exits
  // (`_test_consumer_end_delay_ms`), the order a busy PC produced by chance.
  #[test]
  fn sound_left_unread_by_the_encoder_is_judged_by_how_the_encoder_ended() {
    for fails in [false, true] {
      let dir = tempfile::tempdir().unwrap();
      let mut spec = continuous_spec(dir.path());
      // 3 s of sound for an export of 2 s: the encoder stops reading the sound a second before its producer ends.
      spec.meta["renderAudio"] = serde_json::json!({ "duration": 3,
        "args": strings(&["-y", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
          "aevalsrc=0.1*sin(2*PI*440*t)|0.08*sin(2*PI*880*t):s=48000:d=3", "-map", "0:a:0", "-vn", "-c:a", "pcm_f64le",
          "-ar", "48000", "-t", "3", "-f", "nut", "audio.nut"]) });
      spec.meta["_test_consumer_end_delay_ms"] = serde_json::json!(1000);
      if fails {
        let final_args = spec.steps.last_mut().unwrap();
        let encoder = final_args.iter().position(|arg| arg == "-c:v").unwrap();
        final_args[encoder + 1] = "nonexistent_stream_encoder".into();
      }
      let (code, diagnostics) = run(&spec, Arc::new(|| Ok(())));
      if fails {
        assert_ne!(code, 0, "a failed encoder made an export");
        let reported = reported(&diagnostics);
        assert!(reported.contains("final encoder failed"), "{diagnostics}");
        assert!(reported.contains("nonexistent_stream_encoder"), "{diagnostics}");
        assert!(!reported.contains("continuous audio producer failed"), "{diagnostics}");
        continue;
      }
      assert_eq!(code, 0, "a complete encoder's export failed: {diagnostics}");
      let decode = |filename: &str, stream: &str, format: &str| {
        let output = Command::new(ffmpeg()).args(["-nostdin", "-v", "error", "-i", filename, "-map", stream, "-f", format, "pipe:1"])
          .current_dir(dir.path()).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        output.stdout
      };
      let frame_bytes = 320 * 180 * 3 / 2;
      let pictures = decode("delivered.nut", "0:v:0", "rawvideo");
      assert_eq!(pictures.len(), frame_bytes * 60, "{} of 60 frames delivered\n{diagnostics}", pictures.len() / frame_bytes);
      let audio = audio_producer(&spec).unwrap().unwrap();
      let reference = Command::new(ffmpeg()).args(&audio.args).current_dir(dir.path()).output().unwrap();
      assert!(reference.status.success(), "{}", String::from_utf8_lossy(&reference.stderr));
      let sound = decode("delivered.nut", "0:a:0", "f64le");
      assert_eq!(sound.len(), 1_536_000, "the export's 2 s of sound");
      assert!(sound == decode("audio.nut", "0:a:0", "f64le")[..1_536_000], "the delivered sound is not the first 2 s of its producer's");
    }
  }

  // art-daddy/backlog#852: a copy that found its pipe closed waits for the encoder's end, and a stop lets it go as a failure,
  // whether the stop comes before the copy waits or while it does: a cancel never waits for an encoder that does not end.
  #[test]
  fn a_closed_pipe_is_judged_by_the_encoders_recorded_end_or_else_by_a_stop() {
    for (end, expected) in [(Some(true), true), (Some(false), false), (None, false)] {
      for settled_first in [false, true] {
        let control = Arc::new(Control::new(None, None).unwrap());
        let settle = |control: &Control| match end { Some(completed) => { control.record_consumer_end(completed); }, None => control.stop() };
        if settled_first { settle(&control); }
        let (sender, receiver) = mpsc::channel();
        let waiting = control.clone();
        std::thread::spawn(move || sender.send(waiting.ended_by_complete_encoder(&std::io::Error::from(std::io::ErrorKind::BrokenPipe))).unwrap());
        if !settled_first {
          // Only an early answer can end this wait: it is passed by a copy that waits, as it must, and by one not yet started.
          assert!(receiver.recv_timeout(Duration::from_millis(200)).is_err(), "end={end:?}: judged before the encoder ended or the work stopped");
          settle(&control);
        }
        let judged = receiver.recv_timeout(HANG).expect("a copy kept waiting after the encoder's end or a stop");
        assert_eq!(judged, expected, "end={end:?}, settled_first={settled_first}");
      }
    }
    // An interruption is the wake, given once the end is recorded or the work is stopped, and is judged by the record as it
    // stands. One that is not the wake's (a signal, on a Mac or Linux) fails the copy at once: waiting would hang the export,
    // the encoder waiting for the copy that waits for it.
    for (end, expected) in [(Some(true), true), (Some(false), false), (None, false)] {
      let control = Arc::new(Control::new(None, None).unwrap());
      if let Some(completed) = end { control.record_consumer_end(completed); }
      let (sender, receiver) = mpsc::channel();
      std::thread::spawn(move || sender.send(control.ended_by_complete_encoder(&std::io::Error::from(std::io::ErrorKind::Interrupted))).unwrap());
      assert_eq!(receiver.recv_timeout(HANG).expect("an interrupted copy waited for the encoder's end"), expected, "end={end:?}");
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
    // The sound failed first: the final encoder was stopped for it before its sound could end. Never its own failure.
    let said = encoder_end_said(&diagnostics);
    assert_eq!((said["final"].clone(), said["ended"].clone()), (serde_json::json!(true), serde_json::json!("stopped")), "{diagnostics}");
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

  // The owner, 16 Dec 2026: an export never stops because the PC is low on memory ("dont pause exports on low memory, let the pc
  // handle it"). Windows, macOS and Linux page and compress memory and give it back, so a dip makes an export slower, not broken.
  // The PC's memory is the stand-in `resources::memory_figures` reads in a test process started for it, so the squeeze is the app's
  // view of the PC and never the machine the tests run on: 16 GiB, 8 GiB available as the export starts, then 100 MiB for the rest
  // of it. That is under every floor the app kept until 16 Dec 2026 (0.75 GiB or 6% of the PC, here 0.96 GiB), which stopped an export on
  // its third look, 3 s in; the export runs 8 s.
  const SHORT_MEMORY: &str = "17179869184,8589934592,104857600";

  /// Runs the test `name` in a process of its own whose PC has the memory of SHORT_MEMORY, and gives back what it said once it passed.
  fn on_a_pc_short_of_memory(name: &str) -> String {
    let ran = Command::new(std::env::current_exe().unwrap())
      .args(["--exact", name, "--ignored", "--nocapture", "--test-threads=1"])
      .env("ARTDADDY_TEST_PC_MEMORY", SHORT_MEMORY).output().unwrap();
    let said = format!("{}{}", String::from_utf8_lossy(&ran.stdout), String::from_utf8_lossy(&ran.stderr));
    assert!(ran.status.success(), "{name}, on a PC short of memory: {said}");
    assert!(said.contains("1 passed"), "{name} did not run: {said}");
    said
  }

  /// The worker of an export on a PC short of memory: 8 s of work, then its mark. Does nothing outside a folder made for it.
  #[test]
  #[ignore = "the worker of an export on a PC short of memory; started by an_export_on_a_pc_short_of_memory"]
  fn short_memory_worker() {
    let root = std::env::current_dir().unwrap();
    if !root.file_name().unwrap_or_default().to_string_lossy().starts_with("artdaddy-short-memory-") { return; }
    std::thread::sleep(Duration::from_secs(8));
    std::fs::write(root.join("completed.bin"), b"completed").unwrap();
  }

  /// An export started the way the app starts one (`spawn_single`), in a test process whose PC is short of memory (SHORT_MEMORY).
  #[test]
  #[ignore = "runs in a process of its own; started by an_export_on_a_pc_short_of_memory_runs_to_its_end"]
  fn an_export_on_a_pc_short_of_memory() {
    if std::env::var_os("ARTDADDY_TEST_PC_MEMORY").is_none() { return; }
    let dir = tempfile::Builder::new().prefix("artdaddy-short-memory-").tempdir().unwrap();
    let spec = JobSpec { id: "short-memory".into(), lane: "export".into(), program: "ffmpeg".into(),
      args: strings(&["--exact", "jobs::stream::tests::short_memory_worker", "--ignored", "--nocapture"]), steps: vec![],
      cwd: Some(dir.path().to_string_lossy().into_owned()), meta: serde_json::json!({}) };
    // The PC's memory as the export starts: 8 GiB available, then 100 MiB from a second on (the stand-in's clock starts here).
    assert_eq!(super::super::resources::memory_figures().1, Some(8 * 1024 * 1024 * 1024));
    let started = Instant::now();
    let (code, said) = observed(|observer, registry|
      spawn_single(&std::env::current_exe().unwrap(), &spec, observer, registry, super::super::Workspace::new(20_000_000_000)));
    let took = started.elapsed();
    // The squeeze was there: the PC said it had 100 MiB once the export had started.
    assert_eq!(super::super::resources::memory_figures().1, Some(100 * 1024 * 1024));
    assert_eq!(code, 0, "the export was stopped on a PC short of memory: {said}");
    assert!(dir.path().join("completed.bin").exists(), "the export's work was not done: {said}");
    assert!(took >= Duration::from_secs(8), "the worker did not run its 8 s: {took:?}");
    println!("short-memory export finished after {took:?}");
  }

  #[test]
  fn an_export_on_a_pc_short_of_memory_runs_to_its_end() {
    let said = on_a_pc_short_of_memory("jobs::stream::tests::an_export_on_a_pc_short_of_memory");
    assert!(said.contains("short-memory export finished"), "{said}");
  }

  /// A real export of the streamed engine (`spawn`: two producers and the final encode, with the bundled ffmpeg), 8 s of pictures read
  /// at their own pace, in a test process whose PC is short of memory (SHORT_MEMORY). The delivered file is decoded.
  #[test]
  #[ignore = "runs in a process of its own; started by a_real_export_on_a_pc_short_of_memory_runs_to_its_end"]
  fn a_real_export_on_a_pc_short_of_memory() {
    if std::env::var_os("ARTDADDY_TEST_PC_MEMORY").is_none() { return; }
    let dir = tempfile::tempdir().unwrap();
    let mut spec = spec(dir.path());
    // Each part 4 s long, and read at its own pace (`-re` before each input).
    let last = spec.steps.len() - 1;
    for args in std::iter::once(&mut spec.args).chain(spec.steps[..last].iter_mut()) {
      let mut paced = Vec::new();
      for arg in args.drain(..) {
        if arg == "lavfi" && paced.last().is_some_and(|previous: &String| previous == "-f") { paced.insert(paced.len() - 1, "-re".into()); }
        paced.push(arg.replace(":d=1", ":d=4"));
      }
      let duration = paced.iter().rposition(|arg| arg == "-t").unwrap();
      paced[duration + 1] = "4".into();
      *args = paced;
    }
    let duration = spec.steps[last].iter().rposition(|arg| arg == "-t").unwrap();
    spec.steps[last][duration + 1] = "8".into();
    assert_eq!(super::super::resources::memory_figures().1, Some(8 * 1024 * 1024 * 1024));
    let started = Instant::now();
    let (code, said) = observed(|observer, registry|
      spawn(&ffmpeg(), &spec, observer, Arc::new(|| Ok(())), registry, super::super::Workspace::new(20_000_000_000)));
    let took = started.elapsed();
    assert_eq!(super::super::resources::memory_figures().1, Some(100 * 1024 * 1024));
    assert_eq!(code, 0, "the export was stopped on a PC short of memory: {said}");
    let decoded = Command::new(ffmpeg()).args(["-v", "error", "-i"]).arg(dir.path().join("delivered.nut"))
      .args(["-map", "0:v:0", "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]).output().unwrap();
    assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));
    let frame = 320 * 180 * 3 / 2;
    assert_eq!(decoded.stdout.len(), frame * 240, "the delivered file is not 8 s at 30 frames a second");
    assert_ne!(&decoded.stdout[..frame], &decoded.stdout[frame * 239..], "the first and last pictures are the same");
    // `-re` hands over a part's first 0.5 s at once and each later picture when its time has come. So the last of a part's 4 s is read
    // that 0.5 s and one picture's time before the 4 s are over, and the two parts are read one after the other.
    let paced = Duration::from_secs_f64(2.0 * (4.0 - 0.5 - 1.0 / 30.0));
    assert!(took >= paced, "the export's pictures were not read at their own pace, which takes {paced:?}: {took:?}");
    println!("short-memory real export finished after {took:?}: 240 frames");
  }

  #[test]
  #[ignore = "requires the real bundled ffmpeg"]
  fn a_real_export_on_a_pc_short_of_memory_runs_to_its_end() {
    let said = on_a_pc_short_of_memory("jobs::stream::tests::a_real_export_on_a_pc_short_of_memory");
    assert!(said.contains("short-memory real export finished"), "{said}");
  }

  // Windows holds every process of an export in one job (it dies with the app and runs at full speed). Until 16 Dec 2026 that job had
  // a memory limit of the app's own (three quarters of the memory free as the export started, at least 4 GiB): Windows refused the
  // export's memory past it and the export failed "Cannot allocate memory" with memory to spare (art-daddy/backlog#329). An export now
  // gets what Windows gives any program: its job has no memory limit.
  #[cfg(windows)]
  #[test]
  fn windows_holds_an_exports_processes_to_no_memory_limit_of_the_apps_own() {
    let control = Control::new(None, None).unwrap();
    let (configured, _) = control.budget.commit_accounting().unwrap();
    assert_eq!(configured, 0, "the export's job has a memory limit of {configured} bytes");
  }

  #[test]
  #[ignore = "controlled allocation child; invoked by its ownership test"]
  fn resident_allocator_child() {
    use std::io::Write;
    let root = std::env::current_dir().unwrap();
    if !root.file_name().unwrap_or_default().to_string_lossy().starts_with("artdaddy-memory-qa-") { return; }
    let bytes = vec![37u8; 64 * 1024 * 1024];
    println!("resident-child-ready");
    std::io::stdout().flush().unwrap();
    let mut input = [0u8; 1];
    std::io::stdin().read_exact(&mut input).unwrap();
    std::hint::black_box(&bytes);
    std::fs::write(root.join("completed.bin"), &bytes[..32]).unwrap();
  }

  // An export's own memory is measured, for the report and the plan's memory history, and never stops it: a worker that holds
  // 64 MiB runs to its end, and the peak names it. Until 16 Dec 2026 a worker over the export's resident limit was stopped.
  #[test]
  fn an_exports_own_memory_is_measured_and_never_stops_it() {
    use std::io::{BufRead, Write};
    let dir = tempfile::Builder::new().prefix("artdaddy-memory-qa-").tempdir().unwrap();
    let control = Arc::new(Control::new(Some(super::super::now_ms() + 30_000), None).unwrap());
    let args = strings(&["--exact", "jobs::stream::tests::resident_allocator_child", "--ignored", "--nocapture"]);
    let guard: StartGuard = Arc::new(|| Ok(()));
    let worker = control.spawn(&std::env::current_exe().unwrap(), &args, dir.path().to_str(), true, WorkerRole::Single, &guard).unwrap();
    let pid = worker.child().id();
    let mut input = worker.child().take_stdin().unwrap();
    let mut output = std::io::BufReader::new(worker.child().take_stdout().unwrap());
    let _errors = worker.child().take_stderr().unwrap();
    control.watch();
    let mut line = String::new();
    loop {
      line.clear();
      assert_ne!(output.read_line(&mut line).unwrap(), 0, "the worker exited before it held its memory");
      if line.contains("resident-child-ready") { break; }
    }
    // The watch looks every 100 ms: it has seen the worker's memory by the time it is let finish.
    let until = Instant::now() + Duration::from_secs(10);
    while control.state.lock().unwrap().resident_peak < 64 * 1024 * 1024 {
      assert!(Instant::now() < until, "the watch never saw the worker's memory");
      std::thread::sleep(Duration::from_millis(20));
    }
    input.write_all(&[1]).unwrap();
    assert!(worker.wait().is_ok());
    assert!(control.settle().is_ok());
    assert_eq!(std::fs::read(dir.path().join("completed.bin")).unwrap(), vec![37; 32]);
    let state = control.state.lock().unwrap();
    assert_eq!(state.resident_workers.len(), 1);
    assert_eq!(state.resident_workers[0].pid, pid);
    drop(state);
    let diagnostic = control.memory_diagnostics();
    let parsed: serde_json::Value = serde_json::from_str(diagnostic.trim().strip_prefix("native render resident: ").unwrap()).unwrap();
    assert_eq!(parsed["workers_at_peak"][0]["role"], "single");
    assert_eq!(parsed["workers_at_peak"][0]["bytes"], parsed["sampled_peak"]);
    assert!(parsed.get("limit").is_none(), "the export ran under a limit: {diagnostic}");
  }

  #[test]
  #[ignore = "seat-holding child; invoked by the seat-wait test"]
  fn seat_holding_child() {
    use std::io::Write;
    let root = std::env::current_dir().unwrap();
    if !root.file_name().unwrap_or_default().to_string_lossy().starts_with("artdaddy-seat-qa-") { return; }
    std::fs::write(root.join(format!("ran-{}.txt", std::process::id())), b"ran").unwrap();
    println!("seat-child-ready");
    std::io::stdout().flush().unwrap();
    let mut input = [0u8; 1];
    let _ = std::io::stdin().read_exact(&mut input);
  }

  /// Review of #190, finding 4: a worker that waits for a seat in its export's full job (budget.rs `SEAT_WAIT`) is let run only
  /// if every check a start must pass still holds when the seat comes free. Its guard taken back (the export cancelled or
  /// superseded), a stop of its group or its deadline passed while it waited refuses it. Until then the checks ran once, before
  /// the wait, and the worker ran.
  #[cfg(windows)]
  #[test]
  fn a_worker_waiting_for_a_seat_starts_only_if_its_checks_still_hold() {
    use std::io::BufRead;
    let executable = std::env::current_exe().unwrap();
    let args = strings(&["--exact", "jobs::stream::tests::seat_holding_child", "--ignored", "--nocapture"]);
    let mut failures = Vec::<String>::new();
    for case in ["guard", "stop", "deadline"] {
      let dir = tempfile::Builder::new().prefix("artdaddy-seat-qa-").tempdir().unwrap();
      let deadline = (case == "deadline").then(|| super::super::now_ms() + 3_000);
      let control = Arc::new(Control::new(deadline, None).unwrap());
      let open: StartGuard = Arc::new(|| Ok(()));
      let held = (0..3).map(|_| control.spawn(&executable, &args, dir.path().to_str(), true, WorkerRole::PartitionProducer, &open)
        .unwrap()).collect::<Vec<_>>();
      for worker in &held {
        let mut output = std::io::BufReader::new(worker.child().take_stdout().unwrap());
        let mut line = String::new();
        while !line.contains("seat-child-ready") {
          line.clear();
          assert_ne!(output.read_line(&mut line).unwrap(), 0, "{case}: a seat holder ended before it ran");
        }
      }
      let mut inputs = held.iter().map(|worker| worker.child().take_stdin().unwrap()).collect::<Vec<_>>();
      let revoked = Arc::new(AtomicBool::new(false));
      let taken_back = revoked.clone();
      let guard: StartGuard = Arc::new(move || if taken_back.load(Ordering::Acquire) {
        Err("the export was superseded while its worker waited for a seat".into())
      } else { Ok(()) });
      // The check turns false first; a seat comes free 200 ms later, from a thread of its own, so a stop that has to wait for the
      // group's lock cannot hold the seat back.
      let turned_false = match case {
        "deadline" => control.deadline.unwrap(),
        _ => Instant::now() + Duration::from_millis(300),
      };
      assert!(Instant::now() + Duration::from_millis(100) < turned_false,
        "{case}: the seat holders took so long to start that the check turns false before the worker waits for its seat");
      let stopping = control.clone();
      let revoking = std::thread::spawn(move || {
        std::thread::sleep(turned_false.saturating_duration_since(Instant::now()));
        match case {
          "guard" => revoked.store(true, Ordering::Release),
          "stop" => stopping.stop(),
          _ => {}
        }
      });
      let ending = inputs.pop().unwrap();
      let freeing = std::thread::spawn(move || {
        std::thread::sleep((turned_false + Duration::from_millis(200)).saturating_duration_since(Instant::now()));
        drop(ending);
      });
      let started = control.spawn(&executable, &args, dir.path().to_str(), true, WorkerRole::PartitionProducer, &guard);
      revoking.join().unwrap();
      freeing.join().unwrap();
      let expected = match case {
        "guard" => "superseded while its worker waited for a seat",
        "stop" => "cancelled before worker start",
        _ => "deadline expired before worker start",
      };
      match started {
        Ok(worker) => {
          failures.push(format!("{case}: a worker was let run after its {case} check turned false while it waited for a seat"));
          drop(worker);
        }
        Err(error) if !error.contains(expected) => failures.push(format!("{case}: refused for another reason: {error}")),
        Err(_) => {}
      }
      control.stop();
      drop(inputs);
      for worker in held { let _ = worker.wait(); }
      let ran = std::fs::read_dir(dir.path()).unwrap().filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("ran-")).count();
      if ran != 3 { failures.push(format!("{case}: {ran} workers ran, not the 3 that held the seats")); }
    }
    assert!(failures.is_empty(), "{failures:#?}");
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
    // A part failed first: the final encoder was stopped for it before its input could end. Never its own failure, whatever the
    // timing of the threads that heard of each end.
    let said = encoder_end_said(&errors);
    assert_eq!((said["final"].clone(), said["ended"].clone()), (serde_json::json!(true), serde_json::json!("stopped")), "{errors}");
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
    // The final encoder ended on its own, before anything else stopped the group.
    assert_eq!(encoder_end_said(&errors)["ended"], "failed", "{errors}");
    assert_eq!(encoder_end_said(&errors)["final"], true, "{errors}");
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

  // What stands behind " | " is the worker's next line to the page, which leaves the names of files out line by line
  // (src/api/failureNames.ts): a name that holds the sign ends no line of it.
  #[test]
  fn a_file_named_with_the_sign_between_a_workers_lines_ends_none_of_them() {
    let mut tail = Tail::default();
    tail.push("Error opening input file /Users/mia/a | no space left on device.mp4.\nConversion failed!", true);
    assert_eq!(tail.summary(), "Error opening input file /Users/mia/a|no space left on device.mp4. | Conversion failed!");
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

  // The person cancels, and the job's deadline passes a moment after: the report says cancelled (art-daddy/backlog#591).
  #[test]
  fn a_cancel_is_reported_rather_than_what_the_watch_saw_after_it() {
    let control = Arc::new(Control::new(Some(super::super::now_ms() + 300), None).unwrap());
    let registry: Registry = Arc::default();
    registry.lock().unwrap().insert(("cancelled".into(), 1), control.clone());
    control.watch();
    assert!(cancel(&registry, "cancelled", 1));
    let until = Instant::now() + Duration::from_secs(30);
    while control.state.lock().unwrap().expiry.is_none() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
    assert!(control.state.lock().unwrap().expiry.is_some(), "the watch never saw the deadline after the cancel");
    let error = control.settle().unwrap_err();
    assert!(error.contains("cancelled") && !error.contains("deadline"), "{error}");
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

  /// The supervisor's own last word on the worker that writes the file, as the page reads it: the last such line.
  fn encoder_end_said(errors: &str) -> serde_json::Value {
    let said = errors.lines().filter_map(|line| line.split_once("native render encoder: ").map(|(_, json)| json)).last()
      .unwrap_or_else(|| panic!("no encoder line in: {errors}"));
    serde_json::from_str(said).unwrap_or_else(|error| panic!("{error}: {said}"))
  }

  /// A crash of a running worker, ended the way a crash ends it: with a fault the supervisor never sends.
  fn crash(pid: u32) {
    #[cfg(unix)]
    assert_eq!(unsafe { libc::kill(pid as libc::pid_t, libc::SIGSEGV) }, 0, "could not crash worker {pid}");
    #[cfg(windows)]
    unsafe {
      use windows_sys::Win32::Foundation::CloseHandle;
      use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
      let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
      assert!(!handle.is_null(), "could not open worker {pid}");
      assert_ne!(TerminateProcess(handle, 0xC000_0005), 0, "could not crash worker {pid}");
      CloseHandle(handle);
    }
  }

  #[cfg(unix)]
  fn exited(code: i32) -> std::process::ExitStatus { use std::os::unix::process::ExitStatusExt; std::process::ExitStatus::from_raw(code << 8) }
  #[cfg(unix)]
  fn signalled_by(signal: i32) -> std::process::ExitStatus { use std::os::unix::process::ExitStatusExt; std::process::ExitStatus::from_raw(signal) }
  #[cfg(windows)]
  fn exited(code: u32) -> std::process::ExitStatus { use std::os::windows::process::ExitStatusExt; std::process::ExitStatus::from_raw(code) }

  /// What a crash leaves on this system, and what the supervisor's own end of a worker leaves (`end_marked`).
  fn crashed_status() -> std::process::ExitStatus {
    #[cfg(unix)]
    { signalled_by(libc::SIGSEGV) }
    #[cfg(windows)]
    { exited(0xC000_0005) }
  }
  fn killed_status() -> std::process::ExitStatus {
    #[cfg(unix)]
    { signalled_by(libc::SIGKILL) }
    #[cfg(windows)]
    { exited(STOPPED_BY_APP) }
  }

  /// A worker's exit as the supervisor saw it: one it ended by itself, and one the supervisor ended while stopping the group.
  fn own(status: std::process::ExitStatus) -> Option<WorkerExit> { Some(WorkerExit { status, by_app: false }) }
  fn ended_by_us(status: std::process::ExitStatus) -> Option<WorkerExit> { Some(WorkerExit { status, by_app: true }) }

  // The worker that writes the file is said to have FAULTED only by a crash's own status, whatever stopped the group (nothing here
  // ends a worker so), and to have FAILED only when it ended with an error before the supervisor stopped the group for anything
  // else: a worker the supervisor killed for a Cancel, a limit or a part that failed did not fail on its own. One the supervisor
  // ended after the group was stopped for its own end (it closed its input while a part still wrote to it, and had not exited in
  // the moment it was given) failed on its own, on every system: the supervisor's own end of it is never a signal from elsewhere.
  #[test]
  fn the_file_writer_is_faulted_only_by_a_crash_and_failed_only_when_nothing_stopped_it_first() {
    let causes = [None, Some(StopCause::Final), Some(StopCause::Part), Some(StopCause::Cancel), Some(StopCause::Limit), Some(StopCause::Reader)];
    for cause in causes {
      let own_end = matches!(cause, None | Some(StopCause::Final));
      assert_eq!(encoder_end(own(crashed_status()), true, cause), EncoderEnd::Faulted, "{cause:?}");
      assert_eq!(encoder_end(own(exited(0)), true, cause), EncoderEnd::Completed, "{cause:?}");
      assert_eq!(encoder_end(own(exited(0)), false, cause), EncoderEnd::Early, "{cause:?}");
      assert_eq!(encoder_end(None, true, cause), EncoderEnd::Unknown, "{cause:?}");
      assert_eq!(encoder_end(own(exited(187)), true, cause), if own_end { EncoderEnd::Failed } else { EncoderEnd::Stopped }, "{cause:?}");
      // The supervisor ends a worker only once the group is stopped.
      if cause.is_some() {
        assert_eq!(encoder_end(ended_by_us(killed_status()), true, cause), if own_end { EncoderEnd::Failed } else { EncoderEnd::Stopped },
          "{cause:?}");
      }
    }
    #[cfg(unix)]
    {
      for signal in [libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGABRT, libc::SIGFPE, libc::SIGTRAP, libc::SIGSYS] {
        assert_eq!(encoder_end(own(signalled_by(signal)), true, Some(StopCause::Part)), EncoderEnd::Faulted, "signal {signal}");
      }
      // A signal the supervisor did not send that is not a crash's (the system's kill, an end asked from outside): never a fault,
      // and never the worker's own failure, whether or not the group was stopped for the worker's own end first.
      for signal in [libc::SIGKILL, libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGPIPE] {
        for cause in [None, Some(StopCause::Final)] {
          assert_eq!(encoder_end(own(signalled_by(signal)), true, cause), EncoderEnd::Killed, "signal {signal}, {cause:?}");
        }
      }
      // ffmpeg exits with its own error code, cut to its low byte here (AVERROR(EINVAL) is 234): its own failure, never a crash.
      assert_eq!(encoder_end(own(exited(234)), true, None), EncoderEnd::Failed);
    }
    #[cfg(windows)]
    {
      for code in [0xC000_0005u32, 0xC000_0409, 0xC000_001D, 0xC000_00FD, 0xC000_0094] {
        assert_eq!(encoder_end(own(exited(code)), true, Some(StopCause::Part)), EncoderEnd::Faulted, "{code:#x}");
      }
      assert_eq!(encoder_end(own(exited(1)), true, None), EncoderEnd::Failed, "ffmpeg's own error exit, nothing stopped first");
      // ffmpeg exits with its own error code, a negative number: AVERROR(EINVAL), AVERROR(ENOMEM), a filter or an encoder it does not
      // have (the last two read from the real ffmpeg 9 here). Its own failure, never a crash; so is an end that only looks like the
      // supervisor's (its exit code) when the supervisor did not end it.
      for code in [0xFFFF_FFEAu32, 0xFFFF_FFF4, 0xB3B6_B908, 0xBCB1_BA08, STOPPED_BY_APP] {
        assert_eq!(encoder_end(own(exited(code)), true, None), EncoderEnd::Failed, "{code:#x}");
      }
    }
  }

  // The words the page reads (src/timeline/nativeDiagnostics.ts, whose test reads this same line): one line, the prefix, a JSON
  // object with whether it was the file's final encode, whether it ran a graphics chip's encoder (never which one), how it ended
  // and the exit status in words.
  #[test]
  fn the_encoder_line_is_the_one_the_page_reads() {
    let said = |line: String| -> serde_json::Value {
      assert!(line.ends_with('\n') && line.matches('\n').count() == 1, "{line}");
      serde_json::from_str(line.trim_end().strip_prefix("native render encoder: ").expect("prefix")).unwrap()
    };
    let status = if cfg!(windows) { "exit 0xc0000005".to_string() } else { format!("signal {}", 11) };
    let final_on_chip = EncoderWorker { writes_file: true, chip: true };
    assert_eq!(said(encoder_diagnostics(final_on_chip, EncoderEnd::Faulted, Some(&crashed_status()))),
      serde_json::json!({ "final": true, "chip": true, "ended": "faulted", "status": status }));
    assert_eq!(said(encoder_diagnostics(EncoderWorker { writes_file: false, chip: false }, EncoderEnd::Stopped, None)),
      serde_json::json!({ "final": false, "chip": false, "ended": "stopped", "status": "unknown" }));
    assert_eq!(said(encoder_diagnostics(final_on_chip, EncoderEnd::Failed, Some(&exited(187))))["status"], "exit 187");
    for (end, word) in [(EncoderEnd::Completed, "completed"), (EncoderEnd::Faulted, "faulted"), (EncoderEnd::Failed, "failed"),
      (EncoderEnd::Killed, "killed"), (EncoderEnd::Stopped, "stopped"), (EncoderEnd::Early, "early"), (EncoderEnd::Unknown, "unknown")] {
      assert_eq!(said(encoder_diagnostics(final_on_chip, end, None))["ended"], word);
    }
    // A step whose worker never started ran no encoder, a chip's or any other, and has no end to read (jobs.rs
    // `end_with_own_words`).
    assert_eq!(said(not_started_account(true)),
      serde_json::json!({ "final": true, "chip": false, "ended": "unknown", "status": "not started" }));
  }

  // Which of an export's workers ran a graphics chip's encoder, read from the command it ran: the chip's encode (the final of a
  // streamed or one-pass export, a segment), never a lossless part, the join that copies the segments, the sound or the processor.
  // And the line says only yes or no: the encoder's name is not in it.
  #[test]
  fn a_worker_runs_a_chip_encoder_only_when_its_command_names_one() {
    let command = |video: Option<&str>| {
      let mut args = strings(&["-y", "-i", "in.nut", "-map", "0:v"]);
      if let Some(video) = video { args.extend(strings(&["-c:v", video])); }
      args.extend(strings(&["-c:a", "aac", "-f", "mp4", "out.mp4"]));
      args
    };
    for chip in ["h264_amf", "h264_nvenc", "h264_qsv", "h264_videotoolbox", "hevc_videotoolbox", "av1_nvenc"] {
      let worker = EncoderWorker::new(false, &command(Some(chip)));
      assert!(worker.chip, "{chip}");
      let line = encoder_diagnostics(worker, EncoderEnd::Faulted, None);
      assert!(!line.contains(chip) && !line.contains("videotoolbox") && !line.contains("amf"), "{line}");
    }
    for other in [Some("libx264"), Some("ffv1"), Some("copy"), Some("rawvideo"), None] {
      assert!(!EncoderWorker::new(true, &command(other)).chip, "{other:?}");
    }
    // The last `-c:v` is the one the encoder runs (a later one overrides an earlier one).
    let mut overridden = command(Some("h264_amf"));
    overridden.splice(0..0, strings(&["-c:v", "libx264"]));
    assert!(EncoderWorker::new(true, &overridden).chip);
    let mut then_copy = command(Some("h264_amf"));
    then_copy.extend(strings(&["-c:v", "copy"]));
    assert!(!EncoderWorker::new(true, &then_copy).chip);
  }

  // The page names each maker's encoder in one table (src/timeline/exportEncoder.ts `CHIPS`), and the supervisor tells a chip's
  // worker by those names (`CHIP_ENCODER_ENDINGS`). The two live in two languages: were the page to name an encoder the
  // supervisor does not know, a crash of that chip would never be the chip's, and the export would not start again on the
  // processor. This reads the page's own table.
  #[test]
  fn every_chip_encoder_the_page_names_is_told_as_one() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src").join("timeline").join("exportEncoder.ts");
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let table = &text[text.find("const CHIPS: Record<ChipMaker, ChipSpec> = {").expect("the page's CHIPS table")..];
    let table = &table[..table.find("\n};").expect("the end of the CHIPS table")];
    let codecs = table.match_indices("codec: \"").map(|(at, found)| {
      let rest = &table[at + found.len()..];
      rest[..rest.find('"').expect("a closed codec name")].to_string()
    }).collect::<Vec<_>>();
    println!("the page's chip encoders: {codecs:?}");
    assert_eq!(codecs.len(), table.matches("codec:").count(), "every codec in the table is a plain string");
    assert!(codecs.len() >= 4, "{codecs:?}");
    for codec in &codecs {
      assert!(EncoderWorker::new(true, &strings(&["-c:v", codec, "out.mp4"])).chip, "{codec} is not told as a chip's encoder");
    }
  }

  // A final encoder that dies mid-stream printing nothing, as a graphics chip's encoder can. Since art-daddy/backlog#591 the run's own
  // failure names the worker whose end came first, the final encoder, by its exit status alone: nothing in it names the encoder it
  // ran (before, it named a part whose pipe found the encoder gone). The supervisor's own word says how the encoder ended. The worker
  // is the real ffmpeg, ended from outside the way a crash ends it.
  #[test]
  fn a_final_encoder_that_crashes_mid_stream_is_told_as_faulted() {
    let dir = tempfile::tempdir().unwrap();
    let spec = minute_long_spec(dir.path());
    let (observer, progress, completion, output) = watched();
    let pid = spawn(&ffmpeg(), &spec, observer, Arc::new(|| Ok(())), Arc::default(), super::super::Workspace::new(20_000_000_000)).unwrap();
    progress.recv_timeout(Duration::from_secs(20)).expect("the parts never made progress");
    crash(pid);
    assert_ne!(completion.recv_timeout(Duration::from_secs(30)).expect("the group did not settle"), Some(0));
    let errors = output.lock().unwrap().clone();
    let failed = errors.lines().find(|line| line.starts_with("native streaming render failed: ")).unwrap_or_else(|| panic!("{errors}"));
    assert!(failed.starts_with("native streaming render failed: final encoder failed: worker exited with"),
      "the run's failure names the final encoder's own end: {failed}");
    assert!(!failed.contains("ffv1") && !failed.contains("libx264"), "the failure names no encoder: {failed}");
    let said = encoder_end_said(&errors);
    assert_eq!((said["final"].clone(), said["ended"].clone()), (serde_json::json!(true), serde_json::json!("faulted")), "{errors}");
    assert!(!dir.path().join("part0.nut").exists());
  }

  // The opposite order: a part dies mid-stream (a broken source can crash its decoder) and cuts the final encoder's input short. The
  // final encoder is stopped for the part before its input can end, so it is never taken to have failed by itself, whatever the
  // timing of the threads that hear of each end; the run's failure names the part. The part is the real ffmpeg, ended the way a
  // crash ends it.
  #[test]
  fn a_part_that_crashes_mid_stream_is_never_taken_for_a_failure_of_the_final_encoder() {
    let dir = tempfile::tempdir().unwrap();
    let spec = minute_long_spec(dir.path());
    let (observer, progress, completion, output) = watched();
    let registry: Registry = Arc::default();
    let pid = spawn(&ffmpeg(), &spec, observer, Arc::new(|| Ok(())), registry.clone(), super::super::Workspace::new(20_000_000_000)).unwrap();
    let control = registry.lock().unwrap().get(&(spec.id.clone(), pid)).unwrap().clone();
    progress.recv_timeout(Duration::from_secs(20)).expect("the part never made progress");
    let part = control.state.lock().unwrap().children.iter()
      .find(|(_, worker)| matches!(worker.role, WorkerRole::PartitionProducer)).map(|(part, _)| *part).expect("the part is running");
    crash(part);
    assert_ne!(completion.recv_timeout(Duration::from_secs(30)).expect("the group did not settle"), Some(0));
    let errors = output.lock().unwrap().clone();
    let failed = errors.lines().find(|line| line.starts_with("native streaming render failed: ")).unwrap_or_else(|| panic!("{errors}"));
    assert!(failed.contains("producer 1 failed"), "the run's failure names the part: {failed}");
    let said = encoder_end_said(&errors);
    assert_eq!((said["final"].clone(), said["ended"].clone()), (serde_json::json!(true), serde_json::json!("stopped")), "{errors}");
    assert!(registry.lock().unwrap().is_empty());
    assert!(!dir.path().join("part0.nut").exists());
  }

  /// A streamed run whose first part takes a minute at real speed and says how far it is: long enough to end a worker mid-stream.
  fn minute_long_spec(root: &Path) -> JobSpec {
    let mut spec = spec(root);
    spec.args.splice(0..0, strings(&["-re", "-progress", "pipe:1"]));
    let source = spec.args.iter().position(|arg| arg == "testsrc2=s=320x180:r=30:d=1").unwrap();
    spec.args[source] = "testsrc2=s=320x180:r=30:d=60".into();
    let length = spec.args.iter().rposition(|arg| arg == "-t").unwrap();
    spec.args[length + 1] = "60".into();
    let final_args = spec.steps.last_mut().unwrap();
    let total = final_args.iter().rposition(|arg| arg == "-t").unwrap();
    final_args[total + 1] = "61".into();
    spec
  }

  /// An observer that tells when a worker first made progress and when the run settled, and keeps every diagnostic line.
  fn watched() -> (Observer, mpsc::Receiver<()>, mpsc::Receiver<Option<i32>>, Arc<Mutex<String>>) {
    let (armed, progress) = mpsc::channel();
    let (ended, completion) = mpsc::channel();
    let output = Arc::new(Mutex::new(String::new()));
    let saved = output.clone();
    let observer: Observer = Arc::new(move |event| match event {
      ProcEvent::Stdout(text) => { if text.contains("frame=") { let _ = armed.send(()); } },
      ProcEvent::Stderr(text) => saved.lock().unwrap().push_str(&text),
      ProcEvent::Exit(code) => { let _ = ended.send(code); },
    });
    (observer, progress, completion, output)
  }

  // The same for an export the one worker makes on its own (one pass, or the last step of a sequence): a crash while it writes the
  // file is told as one, and a run that finishes says so.
  #[test]
  fn a_single_worker_that_crashes_while_it_writes_the_file_is_told_as_faulted_and_one_that_finishes_as_completed() {
    for crashes in [true, false] {
      let dir = tempfile::tempdir().unwrap();
      let stage = dir.path().join("delivered.nut");
      std::fs::File::create(&stage).unwrap();
      let workspace = super::super::Workspace::new(20_000_000_000);
      let _claim = workspace.claim_output(&super::super::Supervisor::workspace_key(&stage), &|| Ok(())).unwrap();
      let mut spec = spec(dir.path());
      spec.steps.clear();
      let source = format!("testsrc2=s=320x180:r=30:d={}", if crashes { 60 } else { 1 });
      spec.args = strings(&["-y", "-v", "error", "-nostdin", "-re", "-progress", "pipe:1", "-f", "lavfi", "-i", &source,
        "-c:v", "ffv1", "-pix_fmt", "yuv420p", "-an", "-f", "nut"]);
      spec.args.push(stage.to_string_lossy().into_owned());
      spec.meta["_native_final_stage"] = serde_json::json!(stage.to_string_lossy());
      let (armed, progress) = mpsc::channel();
      let (ended, completion) = mpsc::channel();
      let output = Arc::new(Mutex::new(String::new()));
      let saved = output.clone();
      let observer: Observer = Arc::new(move |event| match event {
        ProcEvent::Stdout(text) => { if text.contains("frame=") { let _ = armed.send(()); } },
        ProcEvent::Stderr(text) => saved.lock().unwrap().push_str(&text),
        ProcEvent::Exit(code) => { let _ = ended.send(code); },
      });
      let pid = spawn_single(&ffmpeg(), &spec, observer, Arc::default(), workspace).unwrap();
      if crashes {
        progress.recv_timeout(Duration::from_secs(20)).expect("the worker never made progress");
        crash(pid);
      }
      let code = completion.recv_timeout(Duration::from_secs(60)).expect("the worker did not settle");
      let errors = output.lock().unwrap().clone();
      let said = encoder_end_said(&errors);
      assert_eq!(said["final"], true, "{errors}");
      if crashes {
        assert_ne!(code, Some(0));
        assert_eq!(said["ended"], "faulted", "{errors}");
      } else {
        assert_eq!(code, Some(0), "{errors}");
        assert_eq!(said["ended"], "completed", "{errors}");
      }
    }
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
