use std::process::Command;
use shared_child::SharedChild;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub(super) const RENDER_COMMIT_LIMIT: usize = 4 * 1024 * 1024 * 1024;
pub(super) const RENDER_RESIDENT_LIMIT: u64 = 7 * 1024 * 1024 * 1024 / 2;
/// The most an export's resident limit is raised to while the exporter plan's own ceilings do not exist yet.
pub(super) const RENDER_RESIDENT_CEILING: u64 = 8 * 1024 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct RenderLimits {
  /// Where the watcher stops an export: the working set of the export's own processes.
  pub resident: u64,
  /// What Windows enforces: the committed (promised) memory of the export's processes.
  pub commit: usize,
}

/// The memory limits of one export, from the memory a new process can get right now (`None`: unknown).
///
/// Never below the fixed limits every earlier release had (`RENDER_RESIDENT_LIMIT`, `RENDER_COMMIT_LIMIT`), so
/// nothing that passed before can fail because of this. On a PC with room they rise to three quarters of the free
/// memory, up to `RENDER_RESIDENT_CEILING`, so an export is no longer stopped at numbers chosen for the smallest
/// PC. Commit keeps the old ratio to resident (4 GiB to 3.5 GiB): decoders and encoders promise more memory than
/// they touch, and a refused promise ("Cannot allocate memory") ended exports that never reached the working-set
/// limit.
pub(super) fn render_limits(available_memory: Option<u64>) -> RenderLimits {
  let share = available_memory.map_or(0, |bytes| bytes / 4 * 3);
  let resident = share.clamp(RENDER_RESIDENT_LIMIT, RENDER_RESIDENT_CEILING);
  let commit = usize::try_from(resident / 7 * 8).unwrap_or(usize::MAX).max(RENDER_COMMIT_LIMIT);
  RenderLimits { resident, commit }
}

/// The least memory the PC keeps for itself while an export runs.
const PC_FLOOR_MIN: u64 = 3 * 1024 * 1024 * 1024 / 4;
/// How many looks in a row the PC must be under its floor before the export is stopped: a browser tab that opens
/// and closes is not a squeeze.
pub(super) const PC_FLOOR_LOOKS: u32 = 3;

/// What the PC keeps free for itself and the person's other work while an export runs: 0.75 GiB or 6% of the PC's
/// memory, whichever is more, and never more than a quarter of what was free when the export started (the exporter
/// plan's "PC floor"). The quarter is what keeps the floor and the plan agreeing: the plan lets an export use three
/// quarters of the free memory (`render_limits` takes the same share), so an export that stays inside its share leaves
/// at least the floor; a larger floor would stop an export the plan had accepted. It also means a PC that began tight
/// can still export at all. The memory the export's own processes may use is a separate limit (`render_limits`); this
/// one protects the PC whatever took the memory.
pub(super) fn pc_floor(total: u64, free_at_start: u64) -> u64 {
  (total / 100 * 6).max(PC_FLOOR_MIN).min(free_at_start / 4)
}

/// How an export held still at the floor waits for the PC to have room again (art-daddy/backlog#600; the owner's
/// delegate chose the numbers, Q2 of the export-resume design): it goes on once the PC has kept 256 MiB more than its
/// floor for 10 s, so an export let go at the floor's edge is not held again at once. One dip is waited out for 10
/// minutes: past that, the first look that finds the PC still short stops the export, as it was stopped before exports
/// were held.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Hold {
  /// What the PC must have above its floor for the export to go on.
  pub margin: u64,
  /// How long every look must find that much before the export goes on.
  pub settle: Duration,
  /// How long one dip is waited out.
  pub limit: Duration,
}

impl Hold {
  pub(super) const EXPORT: Self = Self {
    margin: 256 * 1024 * 1024, settle: Duration::from_secs(10), limit: Duration::from_secs(10 * 60),
  };
}

/// Whether an export is held still at the floor on the system `os` names (`std::env::consts::OS`), rather than stopped there
/// as before (art-daddy/backlog#600). Windows and Linux hold: their CI proves that a held export goes on, and that Cancel, Quit
/// and a failure end it. macOS does not: in CI there a held export did not go on and Quit while it was held hung (run
/// 49138822744), likely because a worker's blocking wait also returns on macOS for a worker that is only stopped and then
/// keeps the lock that every signal and every kill needs. So a Mac export stops at the floor exactly as it did before exports
/// were held, until a fix is proven on a Mac. No other system has proven the hold, so none holds.
pub(super) fn holds_on(os: &str) -> bool { matches!(os, "windows" | "linux") }

/// How long a held worker may take to stop once it has been told to (`Frozen`). A stop normally takes well under a millisecond;
/// a thread inside a call into the kernel stops only on its way out. A worker that takes longer is not held, so the export stops
/// at the floor as it did before exports were held.
#[cfg(any(windows, target_os = "linux"))]
pub(super) const STOP_WAIT: Duration = Duration::from_secs(2);

/// What the watch says after one look.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Look {
  /// Nothing to do.
  Run,
  /// The PC has stayed under its floor: hold the export still. The words are the stop's, for an export that cannot be
  /// held.
  Pause(String),
  /// Held, and the PC has not had room for long enough yet.
  Wait,
  /// The PC has had room for long enough: let the export go.
  Resume,
  /// Stop the export with these words, which the page reads as a memory limit (src/api/exportReason.ts).
  Stop(String),
}

struct Held {
  since: Instant,
  /// Since when every look has found room enough to go on, while the last one did.
  room_since: Option<Instant>,
  /// The last reading, for the words should the export be stopped.
  last: u64,
}

/// A watch over the memory the PC has available, one look at a time.
pub(super) struct FloorWatch {
  floor: u64,
  under: u32,
  /// How an export is held at the floor. Absent: the job is stopped there, as every job was before.
  hold: Option<Hold>,
  held: Option<Held>,
}

impl FloorWatch {
  /// A watch that stops the job once the PC has stayed under `floor`.
  pub(super) fn new(floor: u64) -> Self { Self { floor, under: 0, hold: None, held: None } }

  /// A watch that holds the export still once the PC has stayed under `floor`, lets it go once the PC has room again,
  /// and stops it once one dip has outlasted `hold.limit`.
  pub(super) fn holding(floor: u64, hold: Hold) -> Self { Self { hold: Some(hold), ..Self::new(floor) } }

  #[cfg(test)]
  pub(super) fn floor(&self) -> u64 { self.floor }

  #[cfg(test)]
  pub(super) fn holds(&self) -> bool { self.hold.is_some() }

  fn words(&self, available: u64) -> String {
    format!("render memory floor crossed: the PC has {} MiB left and keeps {} MiB for itself", available >> 20, self.floor >> 20)
  }

  /// One look, taken at `now`, at the memory the PC has available (`None`: the PC does not say). Not held, the PC must be
  /// under the floor on `PC_FLOOR_LOOKS` looks in a row to stop or hold the export: a PC that does not say is not stopped
  /// for it, and the run of looks starts again. Held, a PC that does not say is not taken to have room, and once the dip
  /// has lasted the limit the first look that finds the PC without room stops the export: a dip that ended before the
  /// limit (the room was found and is being waited out) is let go when its wait is over.
  pub(super) fn look(&mut self, available: Option<u64>, now: Instant) -> Look {
    if let (Some(hold), Some(held)) = (self.hold, self.held.as_mut()) {
      match available {
        Some(available) if available >= self.floor.saturating_add(hold.margin) => {
          held.last = available;
          held.room_since.get_or_insert(now);
        }
        Some(available) => { held.last = available; held.room_since = None; }
        None => held.room_since = None,
      }
      if let Some(since) = held.room_since {
        if now.saturating_duration_since(since) < hold.settle { return Look::Wait; }
        self.held = None;
        return Look::Resume;
      }
      if now.saturating_duration_since(held.since) < hold.limit { return Look::Wait; }
      let last = held.last;
      self.held = None;
      return Look::Stop(self.words(last));
    }
    let Some(available) = available else { self.under = 0; return Look::Run };
    if available >= self.floor { self.under = 0; return Look::Run; }
    self.under = self.under.saturating_add(1);
    if self.under < PC_FLOOR_LOOKS { return Look::Run; }
    let words = self.words(available);
    if self.hold.is_none() { return Look::Stop(words); }
    self.under = 0;
    self.held = Some(Held { since: now, room_since: None, last: available });
    Look::Pause(words)
  }
}

#[derive(Debug)]
enum ResidentObservation {
  Live(u64),
  #[cfg(target_os = "macos")]
  Retiring,
}

#[cfg(target_os = "macos")]
#[derive(Debug)]
enum TaskInfoError {
  MissingProcess(String),
  Unavailable(String),
}

#[cfg(target_os = "macos")]
fn macos_resident_bytes(pid: u32) -> Result<u64, TaskInfoError> {
  let process: libc::c_int = pid.try_into().map_err(|_| TaskInfoError::Unavailable(
    format!("owned render worker {pid} PID is outside the supported range")))?;
  let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::uninit();
  let expected = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
  let observed = unsafe { libc::proc_pidinfo(process, libc::PROC_PIDTASKINFO, 0, info.as_mut_ptr().cast(), expected) };
  if observed != expected {
    let error = std::io::Error::last_os_error();
    let detail = format!("cannot measure owned render worker {pid}: task bytes={observed}, expected={expected}, error={error}");
    return Err(if observed == 0 && error.raw_os_error() == Some(libc::ESRCH) {
      TaskInfoError::MissingProcess(detail)
    } else { TaskInfoError::Unavailable(detail) });
  }
  Ok(unsafe { info.assume_init() }.pti_resident_size)
}

#[cfg(target_os = "macos")]
fn macos_missing_task_observation(child: &SharedChild, detail: String) -> Result<ResidentObservation, String> {
  // Public Darwin proc_info.h ABI; the pinned libc does not expose this flag.
  const PROC_FLAG_INEXIT: u32 = 4;
  let pid = child.id();
  let process: libc::c_int = pid.try_into().map_err(|_| format!("owned render worker {pid} PID is outside the supported range"))?;
  let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
  let expected = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
  let observed = unsafe { libc::proc_pidinfo(process, libc::PROC_PIDTBSDINFO, 1, info.as_mut_ptr().cast(), expected) };
  let error = std::io::Error::last_os_error();
  let info = if observed == expected { Some(unsafe { info.assume_init() }) } else { None };
  // Kernel exit starts before SZOMB. Observe it without waiting here: Control
  // retains the child and its output reservation until the actual waiter settles.
  if info.as_ref().is_some_and(|info| info.pbi_flags & PROC_FLAG_INEXIT != 0) ||
    observed == 0 && error.raw_os_error() == Some(libc::ESRCH) {
    return Ok(ResidentObservation::Retiring);
  }
  if child.try_wait().map_err(|error| error.to_string())?.is_some() { return Ok(ResidentObservation::Retiring); }
  let exit_detail = match info {
    Some(info) => format!("BSD status={}, flags={:#x}", info.pbi_status, info.pbi_flags),
    None => format!("BSD bytes={observed}, expected={expected}, error={error}"),
  };
  Err(format!("{detail}; owned worker exit is unconfirmed: {exit_detail}"))
}

pub(super) fn resident_samples(children: &[Arc<SharedChild>]) -> Result<(u64, Vec<(u32, u64)>), String> {
  if !sysinfo::IS_SUPPORTED_SYSTEM { return Err("resident memory accounting is unavailable on this platform".into()); }
  #[cfg(not(target_os = "macos"))]
  let mut system = sysinfo::System::new();
  let mut total = 0u64;
  let mut samples = Vec::with_capacity(children.len());
  for child in children {
    if child.try_wait().map_err(|error| error.to_string())?.is_some() { continue; }
    let pid = child.id();
    #[cfg(target_os = "macos")]
    let measured = match macos_resident_bytes(pid) {
      Ok(bytes) => Ok(ResidentObservation::Live(bytes)),
      Err(TaskInfoError::MissingProcess(detail)) => macos_missing_task_observation(child, detail),
      Err(TaskInfoError::Unavailable(detail)) => Err(detail),
    };
    #[cfg(not(target_os = "macos"))]
    let measured = {
      let process = sysinfo::Pid::from_u32(pid);
      if system.refresh_process_specifics(process, sysinfo::ProcessRefreshKind::new().with_memory()) {
        system.process(process).map(|process| process.memory())
          .ok_or_else(|| format!("owned render worker {pid} has no memory sample"))
      } else { Err(format!("cannot measure a live owned render worker {pid}")) }
    }.map(ResidentObservation::Live);
    if child.try_wait().map_err(|error| error.to_string())?.is_some() { continue; }
    let memory = match measured? {
      ResidentObservation::Live(memory) => memory,
      #[cfg(target_os = "macos")]
      ResidentObservation::Retiring => continue,
    };
    total = total.checked_add(memory).ok_or("resident memory accounting overflow")?;
    samples.push((pid, memory));
  }
  Ok((total, samples))
}

#[cfg(windows)]
mod platform {
  use super::*;
  use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
  use std::os::windows::process::CommandExt;
  use windows_sys::Wdk::System::SystemInformation::{NtQuerySystemInformation, SystemProcessInformation};
  use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, INVALID_HANDLE_VALUE, STATUS_INFO_LENGTH_MISMATCH, STILL_ACTIVE};
  use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, THREADENTRY32, TH32CS_SNAPTHREAD};
  use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW,
    QueryInformationJobObject, SetInformationJobObject, JobObjectBasicAndIoAccountingInformation, JobObjectExtendedLimitInformation,
    JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
  use windows_sys::Win32::System::Threading::{GetExitCodeThread, GetProcessIdOfThread, OpenProcess, OpenThread, ResumeThread,
    SetProcessInformation, SuspendThread, CREATE_NO_WINDOW, CREATE_SUSPENDED, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
    PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_STATE, PROCESS_SET_INFORMATION, PROCESS_SET_QUOTA,
    PROCESS_TERMINATE, ProcessPowerThrottling, THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME};
  use windows_sys::Win32::System::WindowsProgramming::{QueryThreadCycleTime, SYSTEM_PROCESS_INFORMATION, SYSTEM_THREAD_INFORMATION};

  /// Asks Windows to run `process` at full speed whatever the app's window does (art-daddy/backlog#474; the owner, 9 Dec 2026:
  /// "Full speed always", on mains and on battery alike).
  ///
  /// A process started under a window takes that window's quality of service: High while the window has the focus, Medium
  /// while it is only visible, Low once it is minimised or fully covered, and Windows runs a Low process on slower,
  /// power-saving clocks. On the lab laptop E4's commands ran 74.9 s at 2.8 GHz under the covered app window and 60.0 s at
  /// 3.2 GHz once tagged like this, with the same file byte for byte. Taking execution-speed throttling under the process's
  /// own control and switching it off is Microsoft's documented way to keep it at High; only the processor's speed choice
  /// changes, never the scheduling priority. A Windows older than 10 1709 does not know the setting and refuses it: the
  /// process then runs as every earlier release ran it, so a refusal is never a reason to fail the work.
  fn run_at_full_speed(process: &OwnedHandle) -> Result<(), String> {
    let state = PROCESS_POWER_THROTTLING_STATE {
      Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
      ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
      StateMask: 0,
    };
    if unsafe { SetProcessInformation(process.as_raw_handle(), ProcessPowerThrottling,
      (&state as *const PROCESS_POWER_THROTTLING_STATE).cast(), std::mem::size_of_val(&state) as u32) } == 0 {
      return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
  }

  /// The one way a suspended process is let go (art-daddy/backlog#474): first it joins `job`, so a process that is ever
  /// let run at full speed is already owned and dies with its owner; then it runs at full speed; then its thread resumes.
  /// Every step before the resume happens before its first instruction. `job_refused` names what a refused join means.
  fn admit(child: &SharedChild, job: &OwnedHandle, job_refused: &str, what: &str) -> Result<(), String> {
    let process = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_SET_INFORMATION, 0, child.id()) };
    if process.is_null() { return Err(std::io::Error::last_os_error().to_string()); }
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle()) } == 0 {
      return Err(format!("{job_refused}: {}", std::io::Error::last_os_error()));
    }
    // Before its first instruction runs, so no part of the work is done on the covered window's slow clocks.
    if let Err(error) = run_at_full_speed(&process) {
      log::warn!("{what} {} keeps the window's speed: Windows refused to run it at full speed: {error}", child.id());
    }
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE { return Err(std::io::Error::last_os_error().to_string()); }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
    let mut present = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) } != 0;
    while present {
      if entry.th32OwnerProcessID == child.id() {
        let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
        if thread.is_null() { return Err(std::io::Error::last_os_error().to_string()); }
        let thread = unsafe { OwnedHandle::from_raw_handle(thread) };
        if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX { return Err(std::io::Error::last_os_error().to_string()); }
        return Ok(());
      }
      present = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) } != 0;
    }
    Err(format!("suspended {what} has no owned thread"))
  }

  /// The job that owns every process an export starts through the page (`spawn_for_export`). It has no limit but one: it is
  /// killed when it closes, and nothing but this process holds it, so its processes end with the app however the app ends
  /// (a crash, a kill, a power-off of the process), and not only when its exit handler runs.
  pub(super) fn export_job() -> Result<&'static OwnedHandle, String> {
    static JOB: std::sync::OnceLock<Result<OwnedHandle, String>> = std::sync::OnceLock::new();
    JOB.get_or_init(|| {
      let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
      if job.is_null() { return Err(std::io::Error::last_os_error().to_string()); }
      let job = unsafe { OwnedHandle::from_raw_handle(job) };
      let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      if unsafe { SetInformationJobObject(job.as_raw_handle(), JobObjectExtendedLimitInformation,
        (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), std::mem::size_of_val(&limits) as u32) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
      }
      Ok(job)
    }).as_ref().map_err(Clone::clone)
  }

  /// THE door for a process an export starts through the page, not as a job of its own (sidecar_run.rs, `exportWork`): its
  /// preparation's ffprobe and ffmpeg, its finished-file check. Started suspended, owned by `export_job` before it may run at
  /// full speed, then resumed: the process never runs unowned, and never runs at full speed after the app is gone
  /// (art-daddy/backlog#474, round 2 of #160's review).
  pub(crate) fn spawn_for_export(command: &mut Command) -> Result<SharedChild, String> {
    let job = export_job()?;
    command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    let child = SharedChild::spawn(command).map_err(|error| error.to_string())?;
    if let Err(error) = admit(&child, job, "could not tie the export's process to the app", "export process") {
      let _ = child.kill();
      let _ = child.wait();
      return Err(error);
    }
    Ok(child)
  }

  pub struct Budget { job: OwnedHandle }

  impl Budget {
    pub fn new(limit: usize) -> Result<Self, String> {
      if limit == 0 { return Err("render commit limit must be positive".into()); }
      let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
      if job.is_null() { return Err(std::io::Error::last_os_error().to_string()); }
      let job = unsafe { OwnedHandle::from_raw_handle(job) };
      let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
      limits.BasicLimitInformation.ActiveProcessLimit = 3;
      limits.JobMemoryLimit = limit;
      if unsafe { SetInformationJobObject(job.as_raw_handle(), JobObjectExtendedLimitInformation,
        (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), std::mem::size_of_val(&limits) as u32) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
      }
      Ok(Self { job })
    }

    pub fn spawn(&self, mut command: Command) -> Result<SharedChild, String> {
      command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
      let child = SharedChild::spawn(&mut command).map_err(|error| error.to_string())?;
      if let Err(error) = admit(&child, &self.job, "could not enforce render commit budget", "render worker") {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
      }
      Ok(child)
    }

    pub fn commit_accounting(&self) -> Result<(usize, usize), String> {
      let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
      if unsafe { QueryInformationJobObject(self.job.as_raw_handle(), JobObjectExtendedLimitInformation,
        (&mut limits as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), std::mem::size_of_val(&limits) as u32, std::ptr::null_mut()) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
      }
      Ok((limits.JobMemoryLimit, limits.PeakJobMemoryUsed))
    }

    /// What every process that has run in the job has used so far, the ones that have exited included: processor time
    /// (user plus kernel, in milliseconds), bytes read and page faults taken. The operating system keeps the totals, so
    /// they never go down.
    pub fn accounting(&self) -> Result<(u64, u64, u64), String> {
      let used = self.used()?;
      // Times come in 100-nanosecond ticks.
      let ticks = (used.BasicInfo.TotalUserTime.max(0) as u64).saturating_add(used.BasicInfo.TotalKernelTime.max(0) as u64);
      Ok((ticks / 10_000, used.IoInfo.ReadTransferCount, u64::from(used.BasicInfo.TotalPageFaultCount)))
    }

    /// How many processes have been in the job, the ones that have ended included (the operating system's count).
    #[cfg(test)]
    pub fn processes(&self) -> Result<u32, String> { Ok(self.used()?.BasicInfo.TotalProcesses) }

    fn used(&self) -> Result<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION, String> {
      let mut used = JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION::default();
      if unsafe { QueryInformationJobObject(self.job.as_raw_handle(), JobObjectBasicAndIoAccountingInformation,
        (&mut used as *mut JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION).cast(), std::mem::size_of_val(&used) as u32, std::ptr::null_mut()) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
      }
      Ok(used)
    }
  }

  /// A render worker held still while the PC is short of memory (art-daddy/backlog#600): every thread of it suspended, its
  /// memory, pipes and connections kept. Letting it go (dropping this) resumes each thread once, so the worker runs on from
  /// where it stopped. A held worker is ended like any other: Windows ends a process whatever its threads are doing.
  ///
  /// Windows has no call that stops a whole process, and `SuspendThread` only asks: a running thread stops when the kernel next
  /// gets to it, a thread inside a call into the kernel only on its way out (art-daddy/artdaddy#197's review). So a hold reads the
  /// worker's threads from the kernel (`threads`), holds each one it has not held yet, and returns only once the kernel reports
  /// every one of them stopped (`again`). A thread the worker starts while it is being held is in a later report and is held in
  /// turn; the watch also holds again on every look while the export waits.
  pub struct Frozen {
    child: Arc<SharedChild>,
    threads: std::collections::HashMap<u32, OwnedHandle>,
    /// The threads the last hold took as blocked (`again`): a test lets only these finish, in the kernel, what they were in.
    #[cfg(test)]
    pub(super) blocked: std::collections::HashSet<u32>,
  }

  impl Frozen {
    pub fn hold(child: &Arc<SharedChild>) -> Result<Self, String> {
      let mut frozen = Self { child: Arc::clone(child), threads: std::collections::HashMap::new(),
        #[cfg(test)] blocked: std::collections::HashSet::new() };
      frozen.again()?;
      Ok(frozen)
    }

    /// Holds every thread of the worker not held yet, and returns once the kernel reports each thread of the worker stopped, at
    /// most `STOP_WAIT` after it began: suspended, ended, or blocked. Blocked is a thread in a wait the suspension does not break
    /// into (a read of a pipe, a call into a driver), seen in that one wait without running a single cycle for `BLOCKED`: it runs
    /// nothing while it waits, and when the wait ends it stops, on its way out of the kernel, before it runs any more of its
    /// program; what it was waiting for (its read of a pipe) may still complete while it is held. A thread that only waits a
    /// moment between bouts of work inside the kernel (a large write) runs cycles in between, so it is waited for until it has
    /// stopped. An error leaves the threads held so far held, until this is dropped.
    pub fn again(&mut self) -> Result<(), String> {
      // The kernel's KTHREAD_STATE and KWAIT_REASON values (wdm.h), which windows-sys does not carry.
      const TERMINATED: u32 = 4;
      const WAITING: u32 = 5;
      const SUSPENDED: u32 = 5;
      const WR_SUSPENDED: u32 = 12;
      let pid = self.child.id();
      let until = Instant::now() + STOP_WAIT;
      let mut report = Vec::new();
      // Each thread seen waiting in some other wait: since when, and the cycles it had run then.
      let mut waiting: std::collections::HashMap<u32, (Instant, u64)> = std::collections::HashMap::new();
      loop {
        let now = Instant::now();
        let mut running = None;
        #[cfg(test)]
        self.blocked.clear();
        // A thread that could not be held: one that is ending cannot be suspended (the kernel refuses it as access denied) and
        // is read again until the report says it has ended; one that still cannot be held at the end is the hold's failure.
        let mut refused = None;
        for (id, state, reason) in threads(pid, &mut report)? {
          if state == TERMINATED { continue; }
          let Some(thread) = self.threads.get(&id) else {
            // Told to stop now, so read again: the hold returns only once the report says it has.
            match hold_thread(pid, id) {
              Ok(Some(thread)) => { self.threads.insert(id, thread); }
              Ok(None) => continue,
              Err(error) => refused = Some(error),
            }
            running = Some((id, state, reason));
            continue;
          };
          if state == WAITING && matches!(reason, SUSPENDED | WR_SUSPENDED) { continue; }
          if state == WAITING {
            let cycles = cycles(thread).map_err(|error| format!("cannot read thread {id} of render worker {pid}: {error}"))?;
            let (since, then) = *waiting.entry(id).or_insert((now, cycles));
            if then != cycles { waiting.insert(id, (now, cycles)); }
            else if now.saturating_duration_since(since) >= BLOCKED {
              #[cfg(test)]
              self.blocked.insert(id);
              continue;
            }
          } else { waiting.remove(&id); }
          running = Some((id, state, reason));
        }
        let Some((id, state, reason)) = running else { return Ok(()) };
        if Instant::now() >= until {
          return Err(refused.unwrap_or_else(|| format!(
            "render worker {pid} thread {id} had not stopped {STOP_WAIT:?} after it was told to (state {state}, wait reason {reason})")));
        }
        std::thread::sleep(Duration::from_millis(1));
      }
    }
  }

  /// How long a held thread that the suspension does not reach must have waited, without running a single cycle, to be taken as
  /// blocked (`Frozen::again`).
  const BLOCKED: Duration = Duration::from_millis(20);

  /// The CPU cycles thread `thread` has run so far, in the kernel and in its program.
  fn cycles(thread: &OwnedHandle) -> Result<u64, std::io::Error> {
    let mut cycles = 0u64;
    if unsafe { QueryThreadCycleTime(thread.as_raw_handle(), &mut cycles) } == 0 { return Err(std::io::Error::last_os_error()); }
    Ok(cycles)
  }

  /// The threads of process `pid` as the kernel reports them (`NtQuerySystemInformation`, what the PC's task manager reads), each
  /// by id with its state and wait reason (KTHREAD_STATE, KWAIT_REASON). No thread for a process that has ended. `buffer` is kept
  /// between reads.
  fn threads(pid: u32, buffer: &mut Vec<u64>) -> Result<Vec<(u32, u32, u32)>, String> {
    if buffer.is_empty() { buffer.resize(1 << 17, 0); }
    loop {
      let mut needed = 0u32;
      let bytes = u32::try_from(buffer.len() * 8).unwrap_or(u32::MAX);
      let status = unsafe { NtQuerySystemInformation(SystemProcessInformation, buffer.as_mut_ptr().cast(), bytes, &mut needed) };
      if status == STATUS_INFO_LENGTH_MISMATCH {
        // Processes and threads can start between two reads: some room to spare.
        buffer.resize((needed as usize).div_ceil(8) + (1 << 14), 0);
        continue;
      }
      if status < 0 { return Err(format!("cannot read the threads of render worker {pid}: NTSTATUS {status:#010x}")); }
      break;
    }
    // One entry per process, each followed by its threads, every entry 8-byte aligned (the buffer is of u64s).
    let base = buffer.as_ptr().cast::<u8>();
    let mut offset = 0usize;
    loop {
      let process = unsafe { &*base.add(offset).cast::<SYSTEM_PROCESS_INFORMATION>() };
      if process.UniqueProcessId as usize == pid as usize {
        let first = unsafe { base.add(offset + std::mem::size_of::<SYSTEM_PROCESS_INFORMATION>()).cast::<SYSTEM_THREAD_INFORMATION>() };
        return Ok((0..process.NumberOfThreads as usize).map(|index| {
          let thread = unsafe { &*first.add(index) };
          (thread.ClientId.UniqueThread as usize as u32, thread.ThreadState, thread.WaitReason)
        }).collect());
      }
      if process.NextEntryOffset == 0 { return Ok(Vec::new()); }
      offset += process.NextEntryOffset as usize;
    }
  }

  impl Drop for Frozen {
    fn drop(&mut self) {
      for (id, thread) in self.threads.drain() {
        if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
          let error = std::io::Error::last_os_error();
          if !thread_ended(&thread) { log::warn!("render worker {} thread {id} could not be let go: {error}", self.child.id()); }
        }
      }
    }
  }

  /// Suspends thread `id` of process `pid`. `None`: the thread ended before it was held, or its id is now another process's.
  fn hold_thread(pid: u32, id: u32) -> Result<Option<OwnedHandle>, String> {
    let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION, 0, id) };
    if thread.is_null() {
      let error = std::io::Error::last_os_error();
      if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) { return Ok(None); }
      return Err(format!("cannot hold thread {id} of render worker {pid}: {error}"));
    }
    let thread = unsafe { OwnedHandle::from_raw_handle(thread) };
    // An ended thread's id can be given to a new thread of any process; the handle held from here on keeps it this one's.
    if unsafe { GetProcessIdOfThread(thread.as_raw_handle()) } != pid { return Ok(None); }
    if unsafe { SuspendThread(thread.as_raw_handle()) } == u32::MAX {
      let error = std::io::Error::last_os_error();
      if thread_ended(&thread) { return Ok(None); }
      return Err(format!("cannot hold thread {id} of render worker {pid}: {error}"));
    }
    Ok(Some(thread))
  }

  fn thread_ended(thread: &OwnedHandle) -> bool {
    let mut code = 0u32;
    let read = unsafe { GetExitCodeThread(thread.as_raw_handle(), &mut code) };
    read != 0 && code != STILL_ACTIVE as u32
  }
}

#[cfg(not(windows))]
mod platform {
  use super::*;

  pub struct Budget;

  impl Budget {
    pub fn new(limit: usize) -> Result<Self, String> {
      if limit == 0 { return Err("render commit limit must be positive".into()); }
      Ok(Self)
    }

    /// Linux, where an export is held still (`holds_on`): a worker that ends with the app however the app ends (`owned`).
    #[cfg(target_os = "linux")]
    pub fn spawn(&self, command: Command) -> Result<SharedChild, String> { owned::spawn(command) }

    /// Anywhere else (macOS): as every worker was started before exports were held.
    #[cfg(not(target_os = "linux"))]
    pub fn spawn(&self, mut command: Command) -> Result<SharedChild, String> {
      SharedChild::spawn(&mut command).map_err(|error| error.to_string())
    }

    pub fn commit_accounting(&self) -> Result<(usize, usize), String> {
      Err("aggregate commit accounting is not available on this platform".into())
    }
    pub fn accounting(&self) -> Result<(u64, u64, u64), String> {
      Err("aggregate processor accounting is not available on this platform".into())
    }
  }

  /// Linux: every render worker ends with the app, however the app ends (art-daddy/backlog#600). A worker held still (`Frozen`)
  /// would otherwise be left stopped for good when the app dies: nothing would be left to let it go or end it, whatever process
  /// takes it in, and the stop the app asked for may complete only after the app is gone. A process group of its own is no guard
  /// (art-daddy/artdaddy#197's review): the kernel sends a group SIGHUP and SIGCONT only if the app's death orphans it, and only
  /// if the stop had completed by then. So the kernel is told to send each worker SIGKILL when what started it ends
  /// (`PR_SET_PDEATHSIG`), which ends a stopped worker too, and one whose stop is still on its way. What started it is a thread,
  /// not the app: every worker is started by one thread that lives as long as the app does.
  #[cfg(target_os = "linux")]
  mod owned {
    use super::*;
    use std::sync::mpsc;

    /// A worker to start, and where its start is told.
    struct Start { command: Command, started: mpsc::Sender<std::io::Result<SharedChild>> }

    /// The thread that starts every render worker: it ends only with the app.
    fn starter() -> Result<&'static mpsc::Sender<Start>, String> {
      static STARTER: std::sync::OnceLock<Result<mpsc::Sender<Start>, String>> = std::sync::OnceLock::new();
      STARTER.get_or_init(|| {
        let (starts, requests) = mpsc::channel::<Start>();
        std::thread::Builder::new().name("render-worker-starter".into()).spawn(move || {
          for Start { mut command, started } in requests { let _ = started.send(SharedChild::spawn(&mut command)); }
        }).map_err(|error| format!("cannot start the render workers' starter: {error}"))?;
        Ok(starts)
      }).as_ref().map_err(Clone::clone)
    }

    pub(super) fn spawn(mut command: Command) -> Result<SharedChild, String> {
      use std::os::unix::process::CommandExt;
      let app = std::process::id();
      // In the worker, between fork and exec: only calls that are safe there.
      unsafe {
        command.pre_exec(move || {
          if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL as libc::c_ulong) != 0 { return Err(std::io::Error::last_os_error()); }
          // The app died before the line above took effect: the kernel would never end this worker.
          if libc::getppid() as u32 != app { return Err(std::io::ErrorKind::Other.into()); }
          Ok(())
        });
      }
      let gone = || "the render workers' starter has ended".to_string();
      let (started, start) = mpsc::channel();
      starter()?.send(Start { command, started }).map_err(|_| gone())?;
      start.recv().map_err(|_| gone())?.map_err(|error| error.to_string())
    }
  }

  /// A render worker held still while the PC is short of memory (art-daddy/backlog#600): stopped by SIGSTOP, its memory,
  /// pipes and connections kept, and let go (dropping this) by SIGCONT, so it runs on from where it stopped. A stopped
  /// worker is ended like any other: SIGKILL ends a stopped process. Signals to a worker already waited on are not sent,
  /// so its id cannot reach another process. Linux only: the one Unix that holds an export (`holds_on`).
  #[cfg(target_os = "linux")]
  pub struct Frozen { child: Arc<SharedChild> }

  #[cfg(target_os = "linux")]
  impl Frozen {
    pub fn hold(child: &Arc<SharedChild>) -> Result<Self, String> {
      let mut frozen = Self { child: Arc::clone(child) };
      frozen.again()?;
      Ok(frozen)
    }

    /// Stops the worker again, should anything outside the app have let it go, and returns once it has stopped.
    pub fn again(&mut self) -> Result<(), String> {
      use shared_child::unix::SharedChildExt;
      self.child.send_signal(libc::SIGSTOP)
        .map_err(|error| format!("cannot hold render worker {}: {error}", self.child.id()))?;
      stopped(self.child.id(), STOP_WAIT)
    }
  }

  #[cfg(target_os = "linux")]
  impl Drop for Frozen {
    fn drop(&mut self) {
      use shared_child::unix::SharedChildExt;
      if let Err(error) = self.child.send_signal(libc::SIGCONT) {
        log::warn!("render worker {} could not be let go: {error}", self.child.id());
      }
    }
  }

  /// Waits, for at most `within`, until worker `pid` has stopped or ended. `kill` returns as soon as SIGSTOP is queued: the
  /// kernel then wakes one thread of the worker, which stops the others, and until it has, a thread that is running, or that
  /// its input wakes, runs on. The kernel reports the stop to the worker's parent once its last thread has stopped. WNOWAIT
  /// leaves the worker's state to its own waiter; a worker that has ended, or has already been waited on, needs no holding.
  #[cfg(target_os = "linux")]
  pub fn stopped(pid: u32, within: Duration) -> Result<(), String> {
    let until = Instant::now() + within;
    loop {
      // Zeroed, so that a worker with nothing to report reads as a pid of 0 (waitid(2)).
      let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
      let options = libc::WSTOPPED | libc::WEXITED | libc::WNOWAIT | libc::WNOHANG;
      if unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, options) } != 0 {
        let error = std::io::Error::last_os_error();
        match error.raw_os_error() {
          Some(libc::EINTR) => continue,
          Some(libc::ECHILD) => return Ok(()),
          _ => return Err(format!("cannot tell whether render worker {pid} has stopped: {error}")),
        }
      }
      if unsafe { info.si_pid() } != 0 { return Ok(()); }
      if Instant::now() >= until { return Err(format!("render worker {pid} had not stopped {within:?} after it was told to")); }
      std::thread::sleep(Duration::from_millis(1));
    }
  }

  /// Where an export is not held (`holds_on`: a Mac, and any system the hold was not proven on), no worker is held still:
  /// the export stops at the floor as it did before exports were held.
  #[cfg(not(target_os = "linux"))]
  pub struct Frozen;

  #[cfg(not(target_os = "linux"))]
  impl Frozen {
    pub fn hold(_child: &Arc<SharedChild>) -> Result<Self, String> {
      Err("render workers are not held still on this system".into())
    }
    pub fn again(&mut self) -> Result<(), String> { Ok(()) }
  }
}

pub(super) use platform::{Budget, Frozen};
#[cfg(windows)]
pub(crate) use platform::spawn_for_export;

// The floor is a pure function of the PC's memory and the watch over it is a small state machine, so the rules
// that keep it from locking a tight PC out, or stopping an export for a blip, are properties of those two.
#[cfg(test)]
mod floor_tests {
  use super::*;
  const GIB: u64 = 1024 * 1024 * 1024;
  const MIB: u64 = 1024 * 1024;

  fn machines() -> Vec<(u64, u64)> {
    let mut all = vec![(0, 0), (1, 0), (GIB, GIB), (8 * GIB, 0), (8 * GIB, GIB), (u64::MAX, u64::MAX)];
    for total in [2 * GIB, 4 * GIB, 8 * GIB, 16 * GIB, 24 * GIB, 64 * GIB, 128 * GIB, 1024 * GIB] {
      for free in [total / 20, total / 8, total / 4, total / 2, total * 3 / 4, total] {
        all.push((total, free));
      }
    }
    let mut seed = 0xD1B5_4A32_D192_ED03u64;
    for _ in 0..3000 {
      seed ^= seed << 13;
      seed ^= seed >> 7;
      seed ^= seed << 17;
      let total = seed >> (seed % 36);
      seed ^= seed << 13;
      seed ^= seed >> 7;
      seed ^= seed << 17;
      all.push((total, if total == 0 { 0 } else { seed % total }));
    }
    all
  }

  #[test]
  fn the_floor_never_locks_out_a_pc_that_began_tight() {
    for (total, free) in machines() {
      assert!(pc_floor(total, free) <= free / 4, "{total} total, {free} free");
    }
  }

  // The plan lets an export use three quarters of the free memory (`exportPlan.ts`, the same share `render_limits` takes).
  // An export that keeps to that must never be stopped by the floor for keeping to it: the share and the floor fit in
  // what was free, on every PC. Found by review: with a floor of half the free memory, an 8 GiB PC with 2 GiB free planned
  // an export up to 1.5 GiB and then stopped it at 1.25.
  #[test]
  fn an_export_that_keeps_to_the_plans_share_never_trips_the_floor_by_doing_so() {
    for (total, free) in machines() {
      assert!(free / 4 * 3 + pc_floor(total, free) <= free, "{total} total, {free} free");
    }
    // The review's own cases: the plan accepts up to 75% of free, so the PC must still have the floor left over.
    for (total, free) in [(8 * GIB, 2 * GIB), (16 * GIB, 3 * GIB), (32 * GIB, 4 * GIB), (8 * GIB, 19 * GIB / 10)] {
      let allowed = free / 4 * 3;
      assert!(free - allowed >= pc_floor(total, free), "{total} total, {free} free: {allowed} allowed");
    }
  }

  #[test]
  fn the_floor_is_what_the_pc_keeps_for_itself_and_no_more() {
    for (total, free) in machines() {
      let floor = pc_floor(total, free);
      let wanted = (total / 100 * 6).max(3 * GIB / 4);
      assert!(floor <= wanted, "{total} total, {free} free: {floor}");
      // Unless a tight start capped it, it is at least the smallest floor there is.
      if free / 4 >= 3 * GIB / 4 { assert!(floor >= 3 * GIB / 4, "{total} total, {free} free: {floor}"); }
    }
  }

  #[test]
  fn the_floor_never_falls_as_the_pc_has_more_memory_or_more_of_it_free() {
    let mut last_by_total = 0;
    for total in (1..=2000u64).map(|step| step * 512 * MIB) {
      let floor = pc_floor(total, total);
      assert!(floor >= last_by_total, "{total}");
      last_by_total = floor;
    }
    let mut last_by_free = 0;
    for free in (0..=2000u64).map(|step| step * 16 * MIB) {
      let floor = pc_floor(32 * GIB, free);
      assert!(floor >= last_by_free, "{free}");
      last_by_free = floor;
    }
  }

  #[test]
  fn known_machines() {
    let near = |a: u64, b: u64| a.abs_diff(b) <= 8;
    assert!(near(pc_floor(64 * GIB, 50 * GIB), 64 * GIB / 100 * 6)); // 3.84 GiB
    assert!(near(pc_floor(16 * GIB, 8 * GIB), 16 * GIB / 100 * 6)); // 0.96 GiB
    assert_eq!(pc_floor(8 * GIB, 3 * GIB), 3 * GIB / 4); // 6% would be 0.48 GiB: the smallest floor holds
    assert_eq!(pc_floor(8 * GIB, 5 * GIB / 4), 5 * GIB / 16); // began with 1.25 GiB free: a quarter of it, not 0.75 GiB
    assert_eq!(pc_floor(8 * GIB, 0), 0);
  }

  fn secs(seconds: u64) -> Duration { Duration::from_secs(seconds) }

  #[test]
  fn the_pc_must_stay_under_its_floor_for_every_one_of_the_looks_in_a_row() {
    let floor = GIB;
    let origin = Instant::now();
    for pattern in 0u32..(1 << 12) {
      let under = |index: usize| pattern >> index & 1 == 1;
      let first_run = (0..12 - (PC_FLOOR_LOOKS as usize - 1))
        .find(|start| (*start..*start + PC_FLOOR_LOOKS as usize).all(under));
      // A job stopped at the floor and an export held there are moved on the very same look, and on no look before it.
      let mut stopping = FloorWatch::new(floor);
      let mut holding = FloorWatch::holding(floor, Hold::EXPORT);
      let (mut stopped_at, mut held_at) = (None, None);
      for index in 0..12 {
        let (available, at) = (Some(if under(index) { floor - 1 } else { floor }), origin + secs(index as u64));
        if stopped_at.is_none() {
          match stopping.look(available, at) { Look::Run => {} Look::Stop(_) => stopped_at = Some(index), other => panic!("{other:?}") }
        }
        if held_at.is_none() {
          match holding.look(available, at) { Look::Run => {} Look::Pause(_) => held_at = Some(index), other => panic!("{other:?}") }
        }
      }
      let expected = first_run.map(|start| start + PC_FLOOR_LOOKS as usize - 1);
      assert_eq!(stopped_at, expected, "pattern {pattern:012b}");
      assert_eq!(held_at, expected, "pattern {pattern:012b}");
    }
  }

  #[test]
  fn exactly_the_floor_is_not_under_it() {
    let origin = Instant::now();
    for mut watch in [FloorWatch::new(GIB), FloorWatch::holding(GIB, Hold::EXPORT)] {
      for second in 0..50 { assert_eq!(watch.look(Some(GIB), origin + secs(second)), Look::Run); }
    }
  }

  #[test]
  fn a_look_the_pc_does_not_answer_starts_the_run_of_looks_again() {
    let origin = Instant::now();
    for mut watch in [FloorWatch::new(GIB), FloorWatch::holding(GIB, Hold::EXPORT)] {
      let readings = [Some(GIB - 1), Some(GIB - 1), None, Some(GIB - 1), Some(GIB - 1), None, Some(0), Some(0)];
      for (second, available) in readings.into_iter().enumerate() {
        assert_eq!(watch.look(available, origin + secs(second as u64)), Look::Run, "look {second}");
      }
    }
  }

  #[test]
  fn the_message_says_what_the_pc_has_and_what_it_keeps_in_words_the_page_reads_as_a_memory_limit() {
    let origin = Instant::now();
    let mut watch = FloorWatch::new(768 * MIB);
    let message = (0..PC_FLOOR_LOOKS).filter_map(|look| match watch.look(Some(410 * MIB), origin + secs(look.into())) {
      Look::Stop(words) => Some(words),
      _ => None,
    }).last().unwrap();
    assert_eq!(message, "render memory floor crossed: the PC has 410 MiB left and keeps 768 MiB for itself");
    let lowered = message.to_lowercase();
    assert!(lowered.contains("memory floor crossed"), "the page names this stop by these words");
    assert!(!lowered.contains("resident memory budget"), "and never mistakes it for the job's own limit");
    // An export held at the floor carries the same words, for when it cannot be held, and is stopped with them, the PC's
    // last reading in them, once the dip has outlasted the limit.
    let mut holding = FloorWatch::holding(768 * MIB, Hold::EXPORT);
    let paused = (0..PC_FLOOR_LOOKS).map(|look| holding.look(Some(410 * MIB), origin + secs(look.into()))).last().unwrap();
    assert_eq!(paused, Look::Pause(message));
    let held_at = origin + secs(u64::from(PC_FLOOR_LOOKS) - 1);
    assert_eq!(holding.look(Some(300 * MIB), held_at + secs(1)), Look::Wait);
    assert_eq!(holding.look(Some(900 * MIB), held_at + Hold::EXPORT.limit),
      Look::Stop("render memory floor crossed: the PC has 900 MiB left and keeps 768 MiB for itself".into()),
      "900 MiB is over the floor but short of the room to go on");
  }

  /// A deterministic spread of what a PC says of its memory through an export, one look after another: stretches short of
  /// memory and stretches with room, long or short as the seed has it; readings it does not give; readings on every edge
  /// of the floor and of the room to go on; looks a little early or late; and the PC asleep for up to an hour.
  fn trace(seed: u64, floor: u64, margin: u64) -> Vec<(Duration, Option<u64>)> {
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut below = move |bound: u64| {
      state ^= state << 13;
      state ^= state >> 7;
      state ^= state << 17;
      state % bound
    };
    let readings = [None, Some(0), Some(floor / 2), Some(floor - 1), Some(floor), Some(floor + margin / 2),
      Some(floor + margin - 1), Some(floor + margin), Some(4 * floor + margin)];
    let stretch = [4, 12, 60, 400][(seed % 4) as usize];
    let mut reading = readings[below(readings.len() as u64) as usize];
    (0..=below(1500)).map(|_| {
      if below(stretch) == 0 { reading = readings[below(readings.len() as u64) as usize]; }
      let step = match below(40) {
        0 => secs(45 + below(3600)),
        1 => Duration::from_millis(below(1000)),
        2..=4 => secs(2),
        _ => secs(1),
      };
      (step, reading)
    }).collect()
  }

  /// The export-resume design's property test of the pause (art-daddy/backlog#600, its section 10, Rust 7): over every trace
  /// of the spread, the watch holds the export only after `PC_FLOOR_LOOKS` looks in a row under the floor, lets it go only
  /// once every look for the whole wait found the floor plus the margin, never stops it before the dip has lasted the limit,
  /// and stops it at the first look past the limit that finds the PC without that room.
  #[test]
  fn a_held_export_goes_on_only_after_the_wait_with_room_and_is_stopped_only_once_a_dip_outlasts_the_limit() {
    let (floor, hold) = (GIB, Hold::EXPORT);
    let room = |available: Option<u64>| available.is_some_and(|available| available >= floor + hold.margin);
    let short = |available: Option<u64>| available.is_some_and(|available| available < floor);
    let mut seen = std::collections::BTreeMap::<&str, usize>::new();
    for seed in 0..3000u64 {
      let mut watch = FloorWatch::holding(floor, hold);
      let mut now = Instant::now();
      let mut held_since = None::<Instant>;
      // Read from the trace alone, since the watch last held or let go: the looks in a row under the floor, and since when
      // every look in a row had room.
      let (mut short_run, mut room_from) = (0usize, None::<Instant>);
      for (step, available) in trace(seed, floor, hold.margin) {
        now += step;
        short_run = if short(available) { short_run + 1 } else { 0 };
        room_from = if room(available) { room_from.or(Some(now)) } else { None };
        let look = watch.look(available, now);
        let name = match (&look, held_since) {
          (Look::Run, None) => {
            assert!(short_run < PC_FLOOR_LOOKS as usize, "seed {seed}: not held after {short_run} looks under the floor");
            "run"
          }
          (Look::Pause(_), None) => {
            assert!(short_run >= PC_FLOOR_LOOKS as usize, "seed {seed}: held after {short_run} looks under the floor");
            held_since = Some(now);
            (short_run, room_from) = (0, None);
            "pause"
          }
          (Look::Wait, Some(since)) => {
            assert!(room_from.map_or(true, |from| now - from < hold.settle), "seed {seed}: still held after the wait with room");
            if now - since < hold.limit { "wait" } else {
              assert!(room(available), "seed {seed}: still held past the limit with the PC short of room");
              "wait past the limit, the room back"
            }
          }
          (Look::Resume, Some(_)) => {
            let from = room_from.unwrap_or_else(|| panic!("seed {seed}: let go with the PC short of room"));
            assert!(now - from >= hold.settle, "seed {seed}: let go after {:?} with room", now - from);
            held_since = None;
            (short_run, room_from) = (0, None);
            "resume"
          }
          (Look::Stop(words), Some(since)) => {
            assert!(now - since >= hold.limit, "seed {seed}: stopped after {:?} held", now - since);
            assert!(!room(available), "seed {seed}: stopped with the PC back at its room");
            assert!(words.starts_with("render memory floor crossed: the PC has "), "{words}");
            "stop"
          }
          (look, held) => panic!("seed {seed}: {look:?} while held since {held:?}"),
        };
        *seen.entry(name).or_default() += 1;
        if matches!(look, Look::Stop(_)) { break; }
      }
    }
    assert_eq!(seen.len(), 6, "the spread reaches every outcome: {seen:?}");
  }

  #[test]
  fn a_pc_that_stops_saying_how_much_memory_it_has_keeps_a_held_export_held_until_the_limit() {
    let (origin, hold) = (Instant::now(), Hold::EXPORT);
    let mut watch = FloorWatch::holding(GIB, hold);
    assert_eq!((0..3).map(|second| watch.look(Some(GIB / 2), origin + secs(second))).last(),
      Some(Look::Pause("render memory floor crossed: the PC has 512 MiB left and keeps 1024 MiB for itself".into())));
    let held_at = origin + secs(2);
    for second in 1..hold.limit.as_secs() { assert_eq!(watch.look(None, held_at + secs(second)), Look::Wait, "{second} s held"); }
    assert_eq!(watch.look(None, held_at + hold.limit),
      Look::Stop("render memory floor crossed: the PC has 512 MiB left and keeps 1024 MiB for itself".into()));
  }

  #[test]
  fn a_dip_that_ends_before_the_limit_is_let_go_after_its_wait_and_one_that_comes_back_is_stopped() {
    let (origin, hold) = (Instant::now(), Hold::EXPORT);
    let enough = Some(GIB + hold.margin);
    for comes_back in [false, true] {
      let mut watch = FloorWatch::holding(GIB, hold);
      for second in 0..3 { watch.look(Some(0), origin + secs(second)); }
      let held_at = origin + secs(2);
      // The room is back 5 s before the limit: the export is still held at the limit, and let go 10 s after the room came.
      for second in 1..hold.limit.as_secs() - 5 { assert_eq!(watch.look(Some(GIB), held_at + secs(second)), Look::Wait); }
      for second in hold.limit.as_secs() - 5..=hold.limit.as_secs() + 1 {
        assert_eq!(watch.look(enough, held_at + secs(second)), Look::Wait, "{second} s held");
      }
      if comes_back {
        assert!(matches!(watch.look(Some(GIB), held_at + hold.limit + secs(2)), Look::Stop(_)), "short again past the limit");
      } else {
        for second in hold.limit.as_secs() + 2..hold.limit.as_secs() + 5 {
          assert_eq!(watch.look(enough, held_at + secs(second)), Look::Wait);
        }
        assert_eq!(watch.look(enough, held_at + hold.limit + secs(5)), Look::Resume);
        // Let go, the export is held again only after a whole run of looks under the floor.
        assert_eq!(watch.look(Some(0), held_at + hold.limit + secs(6)), Look::Run);
        assert_eq!(watch.look(Some(0), held_at + hold.limit + secs(7)), Look::Run);
        assert!(matches!(watch.look(Some(0), held_at + hold.limit + secs(8)), Look::Pause(_)));
      }
    }
  }

  #[test]
  fn a_pc_asleep_through_the_limit_is_stopped_when_it_wakes_only_if_it_is_still_short() {
    let (origin, hold) = (Instant::now(), Hold::EXPORT);
    for wakes_with_room in [false, true] {
      let mut watch = FloorWatch::holding(GIB, hold);
      for second in 0..3 { watch.look(Some(0), origin + secs(second)); }
      let woke = origin + secs(2) + Duration::from_secs(3 * 3600);
      if wakes_with_room {
        assert_eq!(watch.look(Some(4 * GIB), woke), Look::Wait);
        assert_eq!(watch.look(Some(4 * GIB), woke + hold.settle), Look::Resume);
      } else {
        assert!(matches!(watch.look(Some(GIB - 1), woke), Look::Stop(_)));
      }
    }
  }
}

// The limits are a pure function of the free memory, so the rules that make a raise safe are properties
// of that function, checked over the edges and a deterministic spread of every magnitude.
#[cfg(test)]
mod limit_tests {
  use super::*;
  const GIB: u64 = 1024 * 1024 * 1024;

  fn inputs() -> Vec<Option<u64>> {
    let mut all = vec![None, Some(0), Some(1), Some(GIB), Some(4 * GIB), Some(u64::MAX), Some(u64::MAX - 1)];
    for edge in [RENDER_RESIDENT_LIMIT, RENDER_RESIDENT_LIMIT / 3 * 4, RENDER_RESIDENT_CEILING, RENDER_RESIDENT_CEILING / 3 * 4] {
      all.extend([edge - 1, edge, edge + 1].map(Some));
    }
    let mut seed = 0x9E37_79B9_7F4A_7C15u64;
    for _ in 0..4000 {
      seed ^= seed << 13;
      seed ^= seed >> 7;
      seed ^= seed << 17;
      all.push(Some(seed >> (seed % 40)));
    }
    all
  }

  #[test]
  fn a_limit_is_never_below_the_fixed_limits_every_earlier_release_had() {
    for free in inputs() {
      let limits = render_limits(free);
      assert!(limits.resident >= RENDER_RESIDENT_LIMIT, "{free:?}: {limits:?}");
      assert!(limits.commit >= RENDER_COMMIT_LIMIT, "{free:?}: {limits:?}");
    }
  }

  #[test]
  fn an_unknown_or_small_amount_of_free_memory_gives_exactly_the_old_limits() {
    for free in [None, Some(0), Some(GIB), Some(RENDER_RESIDENT_LIMIT / 3 * 4)] {
      assert_eq!(render_limits(free), RenderLimits { resident: RENDER_RESIDENT_LIMIT, commit: RENDER_COMMIT_LIMIT }, "{free:?}");
    }
  }

  #[test]
  fn limits_never_fall_as_free_memory_rises() {
    let mut sorted = inputs().into_iter().flatten().collect::<Vec<_>>();
    sorted.sort_unstable();
    let mut last = render_limits(None);
    for free in sorted {
      let limits = render_limits(Some(free));
      assert!(limits.resident >= last.resident && limits.commit >= last.commit, "{free}: {limits:?} after {last:?}");
      last = limits;
    }
  }

  #[test]
  fn a_raised_limit_leaves_a_quarter_of_the_free_memory_and_stays_under_the_ceiling() {
    for free in inputs().into_iter().flatten() {
      let limits = render_limits(Some(free));
      assert!(limits.resident <= RENDER_RESIDENT_CEILING, "{free}: {limits:?}");
      if limits.resident > RENDER_RESIDENT_LIMIT {
        assert!(u128::from(limits.resident) * 4 <= u128::from(free) * 3, "{free}: {limits:?}");
      }
    }
  }

  #[test]
  fn commit_never_falls_below_resident_and_keeps_the_old_ratio() {
    for free in inputs().into_iter().flatten() {
      let limits = render_limits(Some(free));
      assert!(limits.commit as u64 >= limits.resident, "{free}: {limits:?}");
      assert!(limits.commit as u64 <= limits.resident / 7 * 8 + RENDER_COMMIT_LIMIT as u64, "{free}: {limits:?}");
    }
    assert_eq!(render_limits(None).commit as u64, RENDER_RESIDENT_LIMIT / 7 * 8);
  }

  #[test]
  fn known_machines() {
    assert_eq!(render_limits(Some(60 * GIB)).resident, 8 * GIB);
    assert_eq!(render_limits(Some(40 * GIB)).commit as u64, 8 * GIB / 7 * 8);
    assert_eq!(render_limits(Some(6 * GIB)).resident, 4 * GIB + GIB / 2);
    assert_eq!(render_limits(Some(6 * GIB)).commit as u64, (4 * GIB + GIB / 2) / 7 * 8);
    assert_eq!(render_limits(Some(4 * GIB)).resident, RENDER_RESIDENT_LIMIT);
  }
}

#[cfg(test)]
mod resident_tests {
  #[test]
  fn memory_only_sampling_observes_a_real_touched_allocation() {
    let resident = || {
      #[cfg(target_os = "macos")]
      { super::macos_resident_bytes(std::process::id()).unwrap() }
      #[cfg(not(target_os = "macos"))]
      {
        let mut system = sysinfo::System::new();
        let pid = sysinfo::Pid::from_u32(std::process::id());
        assert!(system.refresh_process_specifics(pid, sysinfo::ProcessRefreshKind::new().with_memory()));
        system.process(pid).unwrap().memory()
      }
    };
    let before = resident();
    let mut bytes = vec![0u8; 32 * 1024 * 1024];
    for offset in (0..bytes.len()).step_by(4096) { bytes[offset] = 37; }
    std::hint::black_box(&bytes);
    let after = resident();
    assert!(after >= before + 16 * 1024 * 1024, "resident sampling did not observe touched memory: before={before}, after={after}");
    assert!(bytes.iter().step_by(4096).all(|byte| *byte == 37));
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn unavailable_task_information_is_an_error_not_a_zero_memory_sample() {
    assert!(super::macos_resident_bytes(i32::MAX as u32).is_err());
    assert!(super::macos_resident_bytes(u32::MAX).is_err());
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn a_terminal_writer_preserves_its_exit_and_output_without_a_live_zero_sample() {
    use super::*;
    let root = tempfile::tempdir().unwrap();
    let child = SharedChild::spawn(Command::new("/bin/sh")
      .args(["-c", "printf completed > completed.bin"]).current_dir(root.path())).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let missing = loop {
      match macos_resident_bytes(child.id()) {
        Err(TaskInfoError::MissingProcess(detail)) => break detail,
        Err(TaskInfoError::Unavailable(detail)) => {
          child.wait().unwrap();
          panic!("{detail}");
        }
        Ok(_) => {}
      }
      if std::time::Instant::now() >= deadline {
        child.kill().unwrap();
        child.wait().unwrap();
        panic!("short owned writer did not reach its zombie state");
      }
      std::thread::yield_now();
    };
    assert!(matches!(macos_missing_task_observation(&child, missing).unwrap(), ResidentObservation::Retiring));
    assert!(child.wait().unwrap().success());
    let (total, live) = resident_samples(&[Arc::new(child)]).unwrap();
    assert_eq!(total, 0);
    assert!(live.is_empty());
    assert_eq!(std::fs::read(root.path().join("completed.bin")).unwrap(), b"completed");
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn a_missing_task_report_for_a_live_owned_child_stays_an_error() {
    use super::*;
    use std::io::Write;
    let child = SharedChild::spawn(Command::new("/bin/sh").args(["-c", "read -r finish"])
      .stdin(std::process::Stdio::piped())).unwrap();
    let mut input = child.take_stdin().unwrap();
    let (release, released) = std::sync::mpsc::channel();
    let releaser = std::thread::spawn(move || {
      let signal = released.recv_timeout(std::time::Duration::from_secs(2));
      assert!(matches!(signal, Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Timeout)));
      input.write_all(b"finish\n").unwrap();
    });
    let result = macos_missing_task_observation(&child, "controlled missing task measurement".into());
    let live = child.try_wait().unwrap().is_none();
    let signal = release.send(());
    releaser.join().unwrap();
    assert!(child.wait().unwrap().success());
    assert!(live, "measurement error blocked until a genuinely live worker exited");
    assert!(result.unwrap_err().contains("exit is unconfirmed"));
    signal.unwrap();
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn concurrent_owned_waiters_preserve_every_short_writer_outcome() {
    use super::*;
    use std::io::{BufRead, Write};
    let root = tempfile::tempdir().unwrap();
    for iteration in 0..256 {
      let child = Arc::new(SharedChild::spawn(Command::new("/bin/sh")
        .args(["-c", "printf 'ready\\n'; read -r finish; printf completed > completed.bin"])
        .current_dir(root.path()).stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())).unwrap());
      let mut input = child.take_stdin().unwrap();
      let mut output = std::io::BufReader::new(child.take_stdout().unwrap());
      let mut ready = String::new();
      output.read_line(&mut ready).unwrap();
      assert_eq!(ready.trim(), "ready");
      let (_, live) = resident_samples(&[child.clone()]).unwrap();
      assert_eq!(live.len(), 1);
      assert!(live[0].1 > 0);
      let waiting = child.clone();
      let waiter = std::thread::spawn(move || waiting.wait().unwrap());
      input.write_all(b"finish\n").unwrap();
      drop(input);
      let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
      let mut failure = None;
      loop {
        if let Err(error) = resident_samples(&[child.clone()]) { failure = Some(error); break; }
        if child.try_wait().unwrap().is_some() { break; }
        if std::time::Instant::now() >= deadline {
          failure = Some("short owned writer did not exit".into());
          child.kill().unwrap();
          break;
        }
        std::thread::yield_now();
      }
      assert!(waiter.join().unwrap().success());
      assert!(failure.is_none(), "iteration {iteration}: {failure:?}");
      assert_eq!(std::fs::read(root.path().join("completed.bin")).unwrap(), b"completed");
      std::fs::remove_file(root.path().join("completed.bin")).unwrap();
    }
  }
}

// A worker held still must do nothing at all, run on from where it stopped once let go, and end with the app if the app dies
// while it is held (art-daddy/backlog#600). Each is shown on a real process of this test binary whose threads count out loud.
// Only on the systems that hold an export (`holds_on`): nothing may freeze a process on a Mac.
#[cfg(all(test, any(windows, target_os = "linux")))]
mod freeze_tests {
  use super::*;
  use std::collections::HashMap;
  use std::io::{BufRead, BufReader, Write};
  use std::process::Stdio;
  use std::sync::mpsc::{self, Receiver};
  use std::time::{Duration, Instant};

  const CHILD: &str = "ARTDADDY_FREEZE_CHILD";
  const COUNTERS: [&str; 4] = ["main", "a", "b", "c"];
  /// A file: one more thread of the counting worker writes it over and over, 256 MiB at a time, so that it is nearly always
  /// inside a call into the kernel, where a stop takes longest to reach a thread, and stays there longer than a hold takes. On
  /// Windows the file is a temporary one, which the system keeps in memory rather than writing to the disk.
  const WRITES: &str = "ARTDADDY_FREEZE_WRITES";
  /// Seconds (Linux): one more thread of the counting worker says `count slow 0`, then waits that long on a child that shares
  /// its memory until the child ends (vfork), a wait no stop signal ends; so the worker stops only once that wait is over.
  const SLOW_STOP: &str = "ARTDADDY_FREEZE_SLOW_STOP";

  /// Started by the tests below: the test's own thread and three more each print `count <name> <n>` every 10 ms, and the
  /// test's thread starts and ends a thread before each line, so a hold that misses a thread is seen.
  #[test]
  #[ignore = "a counting worker; started by the freeze tests"]
  fn freeze_counting_child() {
    if std::env::var(CHILD).as_deref() != Ok("count") { return; }
    fn say(name: &str, n: u64) {
      let mut out = std::io::stdout().lock();
      if writeln!(out, "count {name} {n}").and_then(|()| out.flush()).is_err() { std::process::exit(5); }
    }
    if let Some(path) = std::env::var_os(WRITES) {
      std::thread::spawn(move || {
        use std::io::{Seek, SeekFrom};
        let mut options = std::fs::OpenOptions::new();
        options.create(true).write(true).truncate(true);
        #[cfg(windows)]
        {
          use std::os::windows::fs::OpenOptionsExt;
          // FILE_ATTRIBUTE_TEMPORARY, FILE_FLAG_DELETE_ON_CLOSE.
          options.attributes(0x100).custom_flags(0x0400_0000);
        }
        let mut file = options.open(path).unwrap();
        let block = vec![7u8; 256 << 20];
        loop {
          file.seek(SeekFrom::Start(0)).unwrap();
          file.write_all(&block).unwrap();
        }
      });
    }
    #[cfg(target_os = "linux")]
    if let Some(seconds) = std::env::var(SLOW_STOP).ok().and_then(|seconds| seconds.parse::<u64>().ok()) {
      std::thread::spawn(move || { say("slow", 0); wait_on_a_vfork_child(seconds); });
    }
    for name in ["a", "b", "c"] {
      std::thread::spawn(move || for n in 0.. { say(name, n); std::thread::sleep(Duration::from_millis(10)); });
    }
    for n in 0.. {
      let _ = std::thread::spawn(|| std::thread::sleep(Duration::from_millis(1))).join();
      say("main", n);
      std::thread::sleep(Duration::from_millis(10));
    }
  }

  /// Linux: waits `seconds` on a child that shares this process's memory until the child ends (CLONE_VFORK). The kernel keeps the
  /// calling thread in a wait that only a fatal signal ends, so a stop of this process is complete only once the wait is over.
  #[cfg(target_os = "linux")]
  fn wait_on_a_vfork_child(seconds: u64) {
    extern "C" fn sleeper(seconds: *mut libc::c_void) -> libc::c_int {
      let pause = libc::timespec { tv_sec: seconds as usize as libc::time_t, tv_nsec: 0 };
      // System calls only: the child runs in the memory of the process it came from.
      unsafe {
        libc::syscall(libc::SYS_nanosleep, &pause as *const libc::timespec, std::ptr::null_mut::<libc::timespec>());
        libc::syscall(libc::SYS_exit_group, 0);
      }
      0
    }
    let mut stack = vec![0u8; 64 * 1024];
    let top = (stack.as_mut_ptr() as usize + stack.len()) & !15;
    let pid = unsafe { libc::clone(sleeper, top as *mut libc::c_void, libc::CLONE_VM | libc::CLONE_VFORK | libc::SIGCHLD,
      seconds as usize as *mut libc::c_void) };
    assert!(pid > 0, "{}", std::io::Error::last_os_error());
    unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) };
    drop(stack);
  }

  /// A counting worker started as an export's workers are, and its counts as they come.
  fn counting(budget: &Budget) -> (Arc<SharedChild>, Receiver<(String, u64)>) { counting_with(budget, &[]) }

  /// `counting`, with these variables set for the worker (`WRITES`, `SLOW_STOP`).
  fn counting_with(budget: &Budget, variables: &[(&str, std::ffi::OsString)]) -> (Arc<SharedChild>, Receiver<(String, u64)>) {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(["--exact", "jobs::budget::freeze_tests::freeze_counting_child", "--ignored", "--nocapture", "--test-threads=1"])
      .env(CHILD, "count").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    for (name, value) in variables { command.env(name, value); }
    let child = Arc::new(budget.spawn(command).unwrap());
    let stdout = child.take_stdout().unwrap();
    let (send, counts) = mpsc::channel();
    std::thread::spawn(move || {
      for line in BufReader::new(stdout).lines() {
        let Ok(line) = line else { return };
        // libtest prints the test's name on the same line, before what the test prints.
        let Some(at) = line.find("count ") else { continue };
        let mut words = line[at + "count ".len()..].split_whitespace();
        let (Some(name), Some(Ok(n))) = (words.next(), words.next().map(str::parse::<u64>)) else { continue };
        if send.send((name.to_owned(), n)).is_err() { return; }
      }
    });
    (child, counts)
  }

  /// The counts that come within `wait`, each name's last one kept in `last`; how many came.
  fn drain(counts: &Receiver<(String, u64)>, last: &mut HashMap<String, u64>, wait: Duration) -> usize {
    let until = Instant::now() + wait;
    let mut came = 0;
    while let Some(left) = until.checked_duration_since(Instant::now()) {
      let Ok((name, n)) = counts.recv_timeout(left) else { break };
      last.insert(name, n);
      came += 1;
    }
    came
  }

  /// Until every thread has counted once.
  fn running(counts: &Receiver<(String, u64)>) -> HashMap<String, u64> {
    let mut last = HashMap::new();
    let since = Instant::now();
    while COUNTERS.iter().any(|name| !last.contains_key(*name)) {
      assert!(since.elapsed() < Duration::from_secs(30), "the worker never counted on every thread: {last:?}");
      drain(counts, &mut last, Duration::from_millis(100));
    }
    last
  }

  #[test]
  fn a_held_worker_does_nothing_until_it_is_let_go_and_then_runs_on_from_where_it_stopped() {
    let budget = Budget::new(1 << 30).unwrap();
    let (child, counts) = counting(&budget);
    let mut last = running(&counts);
    let mut frozen = Frozen::hold(&child).unwrap();
    // What it wrote before it was held, still on its way through the pipe.
    drain(&counts, &mut last, Duration::from_millis(300));
    let held = last.clone();
    assert_eq!(drain(&counts, &mut last, Duration::from_secs(1)), 0, "a held worker went on: {last:?} after {held:?}");
    frozen.again().unwrap();
    frozen.again().unwrap();
    assert_eq!(drain(&counts, &mut last, Duration::from_millis(500)), 0, "holding again let it go: {last:?} after {held:?}");
    assert!(child.try_wait().unwrap().is_none(), "the worker ended while it was held");
    drop(frozen);
    let mut next = HashMap::new();
    let since = Instant::now();
    while COUNTERS.iter().any(|name| !next.contains_key(*name)) {
      assert!(since.elapsed() < Duration::from_secs(5), "a worker let go did not run on: {next:?} after {held:?}");
      if let Ok((name, n)) = counts.recv_timeout(Duration::from_millis(100)) { next.entry(name).or_insert(n); }
    }
    for name in COUNTERS {
      assert_eq!(next[name], held[name] + 1, "{name} did not run on from where it stopped");
    }
    child.kill().unwrap();
    child.wait().unwrap();
  }

  /// The state of each thread of process `pid` that has not begun to exit (`/proc/<pid>/task/*/stat`): `T` for one stopped by
  /// a signal. A thread that has begun to exit (PF_EXITING in its flags) runs no more of the program, and a stop does not wait
  /// for it: the counting worker starts and ends a thread before each line it prints.
  #[cfg(target_os = "linux")]
  fn thread_states(pid: u32) -> Vec<char> {
    const PF_EXITING: u64 = 0x4;
    let mut states = Vec::new();
    for entry in std::fs::read_dir(format!("/proc/{pid}/task")).unwrap().flatten() {
      // A thread that ended between the listing and the read has no state left to read.
      let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else { continue };
      // The name in brackets can hold spaces and brackets of its own: the fields start after the last bracket, with the
      // state first and the flags seventh.
      let Some(end) = stat.rfind(')') else { continue };
      let fields = stat[end + 1..].split_whitespace().collect::<Vec<_>>();
      let state = fields.first().and_then(|field| field.chars().next());
      let flags = fields.get(6).and_then(|field| field.parse::<u64>().ok());
      if let (Some(state), Some(flags)) = (state, flags) {
        if flags & PF_EXITING == 0 { states.push(state); }
      }
    }
    states
  }

  // A hold has taken effect when it returns: no thread of the worker runs any more of its program (art-daddy/artdaddy#197's review).
  // Neither system stops a thread at once: on Linux `kill` returns as soon as SIGSTOP is queued, and the kernel then wakes one
  // thread of the worker, which stops the others; on Windows `SuspendThread` only asks, and a running thread stops when the kernel
  // next gets to it, a thread inside a call into the kernel on its way out. In CI a Linux worker held that way read its input and
  // began writing a file (art-daddy/artdaddy#197 at 5242e359). One thread of this worker writes 256 MiB at a time, so a hold nearly
  // always finds it inside the kernel. Read at once, with no grace: each thread's state (Linux: `T`, stopped), or the CPU cycles
  // each thread runs from the moment the hold returns and whether the worker starts a thread (Windows). On Windows the only
  // thread that may run on is one the hold took as blocked (`Frozen::again`): it finishes, inside the kernel, the request it was
  // blocked in (under load the writer's 256 MiB write did, once in a busy run of round 4), and stops on its way out, as the
  // review accepts; any other thread that runs fails the test.
  #[test]
  fn a_hold_returns_only_once_every_thread_of_the_worker_has_stopped() {
    let budget = Budget::new(1 << 30).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (child, counts) = counting_with(&budget, &[(WRITES, dir.path().join("written.bin").into())]);
    running(&counts);
    for round in 0..20 {
      #[cfg(windows)]
      let mut threads = Threads::of(child.id());
      let frozen = Frozen::hold(&child).unwrap();
      #[cfg(windows)]
      {
        let first = threads.cycles();
        threads.open_new();
        let mut held = threads.cycles();
        held.extend(first);
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(threads.open_new(), 0, "round {round}: a held worker started a thread");
        let ran = threads.cycles().into_iter()
          .filter(|(id, cycles)| held.get(id) != Some(cycles) && !frozen.blocked.contains(id)).collect::<Vec<_>>();
        assert!(ran.is_empty(), "round {round}: held, but threads of it ran on (thread, cycles): {ran:?} after {held:?}; blocked when held: {:?}",
          frozen.blocked);
      }
      #[cfg(target_os = "linux")]
      {
        let states = thread_states(child.id());
        assert!(!states.is_empty() && states.iter().all(|state| *state == 'T'), "round {round}: held, but its threads were {states:?}");
      }
      drop(frozen);
    }
    child.kill().unwrap();
    child.wait().unwrap();
  }

  /// The threads of a Windows process, each opened once as the system lists them (Toolhelp), and the CPU cycles each has run
  /// (`QueryThreadCycleTime`): a thread that is held runs none.
  #[cfg(windows)]
  struct Threads { pid: u32, open: HashMap<u32, std::os::windows::io::OwnedHandle> }

  #[cfg(windows)]
  impl Threads {
    fn of(pid: u32) -> Self {
      let mut threads = Self { pid, open: HashMap::new() };
      threads.open_new();
      threads
    }

    /// Opens each thread of the process not opened yet; how many it opened.
    fn open_new(&mut self) -> usize {
      use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
      use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
      use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, THREADENTRY32,
        TH32CS_SNAPTHREAD};
      use windows_sys::Win32::System::Threading::{OpenThread, THREAD_QUERY_LIMITED_INFORMATION};
      let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
      assert_ne!(snapshot, INVALID_HANDLE_VALUE, "{}", std::io::Error::last_os_error());
      let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
      let mut entry = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
      let mut present = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) } != 0;
      let mut opened = 0;
      while present {
        if entry.th32OwnerProcessID == self.pid && !self.open.contains_key(&entry.th32ThreadID) {
          // A thread that ended since the list was taken cannot be opened, and runs nothing.
          let thread = unsafe { OpenThread(THREAD_QUERY_LIMITED_INFORMATION, 0, entry.th32ThreadID) };
          if !thread.is_null() {
            self.open.insert(entry.th32ThreadID, unsafe { OwnedHandle::from_raw_handle(thread) });
            opened += 1;
          }
        }
        present = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) } != 0;
      }
      opened
    }

    /// The cycles each thread opened so far has run.
    fn cycles(&self) -> HashMap<u32, u64> {
      use std::os::windows::io::AsRawHandle;
      use windows_sys::Win32::System::WindowsProgramming::QueryThreadCycleTime;
      self.open.iter().map(|(id, thread)| {
        let mut cycles = 0u64;
        assert_ne!(unsafe { QueryThreadCycleTime(thread.as_raw_handle(), &mut cycles) }, 0, "{}", std::io::Error::last_os_error());
        (*id, cycles)
      }).collect()
    }
  }

  // Linux: what the hold reads. A worker that runs has not stopped, however long it is waited for; one sent SIGSTOP has, once
  // all its threads have; one let go has not; one that has ended needs no holding; and the read leaves the worker's end to its
  // own waiter.
  #[cfg(target_os = "linux")]
  #[test]
  fn a_stop_is_read_from_the_kernel_and_the_workers_end_is_left_to_its_waiter() {
    use shared_child::unix::SharedChildExt;
    let budget = Budget::new(1 << 30).unwrap();
    let (child, counts) = counting(&budget);
    running(&counts);
    let (pid, short) = (child.id(), Duration::from_millis(200));
    assert!(platform::stopped(pid, short).is_err(), "a running worker was taken for stopped");
    child.send_signal(libc::SIGSTOP).unwrap();
    assert_eq!(platform::stopped(pid, Duration::from_secs(10)), Ok(()));
    assert!(thread_states(pid).iter().all(|state| *state == 'T'), "{:?}", thread_states(pid));
    child.send_signal(libc::SIGCONT).unwrap();
    assert!(platform::stopped(pid, short).is_err(), "a worker let go was taken for stopped");
    child.kill().unwrap();
    assert_eq!(platform::stopped(pid, Duration::from_secs(10)), Ok(()), "an ended worker needs no holding");
    assert!(!child.wait().unwrap().success(), "the worker's end was taken from its own waiter");
  }

  /// Plays the app: starts a counting worker as an export's workers are started, holds it once it counts, says its id, and
  /// waits to be killed. As `app` it says the id once the hold has taken effect; as `app-early` it says it as the hold begins, so
  /// that it can be killed while its hold still waits for the worker to stop (on Linux one thread of the worker sits for 4 s in a
  /// wait no stop ends, `SLOW_STOP`). Started by `a_held_worker_ends_with_an_app_that_dies` and the tests after it.
  #[test]
  #[ignore = "a held app; started by a_held_worker_ends_with_an_app_that_dies"]
  fn freeze_app_child() {
    let early = match std::env::var(CHILD).as_deref() { Ok("app") => false, Ok("app-early") => true, _ => return };
    let say_held = |pid: u32| {
      let mut out = std::io::stdout().lock();
      writeln!(out, "held {pid}").unwrap();
      out.flush().unwrap();
    };
    let budget = Budget::new(1 << 30).unwrap();
    let slow: Vec<(&str, std::ffi::OsString)> = if early && cfg!(target_os = "linux") { vec![(SLOW_STOP, "4".into())] } else { Vec::new() };
    let (child, counts) = counting_with(&budget, &slow);
    let mut last = running(&counts);
    if !slow.is_empty() {
      // Once its slow thread has said it is about to wait, and a moment more for it to be in the wait.
      let since = Instant::now();
      while !last.contains_key("slow") {
        assert!(since.elapsed() < Duration::from_secs(10), "the slow thread never began");
        drain(&counts, &mut last, Duration::from_millis(100));
      }
      std::thread::sleep(Duration::from_millis(300));
    }
    if early { say_held(child.id()); }
    let frozen = Frozen::hold(&child);
    if !early {
      assert!(frozen.is_ok(), "{:?}", frozen.as_ref().err());
      // A stop takes effect after the signal is sent; the parent must see a worker that is stopped, not one about to be.
      #[cfg(unix)]
      {
        let since = Instant::now();
        while !Worker(child.id()).stopped() {
          assert!(since.elapsed() < Duration::from_secs(10), "the held worker never stopped");
          std::thread::sleep(Duration::from_millis(20));
        }
      }
      say_held(child.id());
    }
    std::thread::sleep(Duration::from_secs(120));
    drop(frozen);
    drop(budget);
  }

  /// Starts the app (`freeze_app_child` as `mode`) and kills it (no exit handler, no destructor) once it says it holds its
  /// worker; whether the worker then ended within 10 s. One that did not is ended here.
  fn a_worker_ends_with_its_app(mode: &str) -> bool {
    let mut app = Command::new(std::env::current_exe().unwrap())
      .args(["--exact", "jobs::budget::freeze_tests::freeze_app_child", "--ignored", "--nocapture", "--test-threads=1"])
      .env(CHILD, mode).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
      .spawn().unwrap();
    let mut said = BufReader::new(app.stdout.take().unwrap());
    let mut line = String::new();
    let pid = loop {
      line.clear();
      assert_ne!(said.read_line(&mut line).unwrap(), 0, "the app ended before it held its worker");
      if let Some(at) = line.find("held ") { break line[at + "held ".len()..].trim().parse::<u32>().unwrap(); }
    };
    // Taken while the app lives, so the id cannot be another process's by the time it is read.
    let worker = Worker::open(pid);
    app.kill().unwrap();
    app.wait().unwrap();
    let since = Instant::now();
    while !worker.ended() {
      if since.elapsed() > Duration::from_secs(10) {
        worker.end();
        return false;
      }
      std::thread::sleep(Duration::from_millis(50));
    }
    true
  }

  /// The app dies (killed: no exit handler, no destructor) while it holds its worker: the worker must end with it, not wait
  /// held for ever. On Windows the job the app held ends it; on Linux the kernel sends it SIGKILL as the thread that started it
  /// ends with the app (`platform::owned`).
  #[test]
  fn a_held_worker_ends_with_an_app_that_dies() {
    assert!(a_worker_ends_with_its_app("app"), "a held worker outlived the app that held it");
  }

  /// The app dies while its hold still waits for the worker to stop. On Linux the stop the app asked for completes after it has
  /// died, with nothing left to let the worker go: the worker must still end, not be left stopped (art-daddy/artdaddy#197's
  /// review: a process group is no guard for that).
  #[test]
  fn a_worker_ends_with_an_app_that_dies_before_its_hold_has_taken_effect() {
    assert!(a_worker_ends_with_its_app("app-early"), "a worker outlived the app that was holding it, and was left stopped");
  }

  /// Linux: plays a process in the app's own session that takes in what the app leaves when it dies (a child subreaper, as a
  /// desktop's session manager or a terminal can be). It starts the app (`freeze_app_child`), kills it once it holds its worker,
  /// and says whether the worker, now its own child, ended within 10 s. Started by the test below.
  #[cfg(target_os = "linux")]
  #[test]
  #[ignore = "a subreaper in the app's session; started by a_held_worker_ends_with_an_app_that_dies_even_when_a_process_of_its_session_takes_it_in"]
  fn freeze_reaper_child() {
    if std::env::var(CHILD).as_deref() != Ok("reaper") { return; }
    assert_eq!(unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1 as libc::c_ulong) }, 0, "{}", std::io::Error::last_os_error());
    let ended = a_worker_ends_with_its_app("app");
    let mut out = std::io::stdout().lock();
    writeln!(out, "worker {}", if ended { "ended" } else { "outlived its app" }).unwrap();
    out.flush().unwrap();
  }

  /// Linux: the worker of an app that dies while holding it falls to a process of the app's own session. Its process group is
  /// then not orphaned, so the kernel sends it no SIGHUP and no SIGCONT: the worker must end all the same, not stay stopped
  /// for ever in that process's care (art-daddy/artdaddy#197's review).
  #[cfg(target_os = "linux")]
  #[test]
  fn a_held_worker_ends_with_an_app_that_dies_even_when_a_process_of_its_session_takes_it_in() {
    let reaper = Command::new(std::env::current_exe().unwrap())
      .args(["--exact", "jobs::budget::freeze_tests::freeze_reaper_child", "--ignored", "--nocapture", "--test-threads=1"])
      .env(CHILD, "reaper").stdin(Stdio::null()).stderr(Stdio::null()).output().unwrap();
    let said = String::from_utf8_lossy(&reaper.stdout);
    assert!(said.contains("worker ended"), "a held worker outlived the app that held it: {said}");
  }

  #[cfg(windows)]
  struct Worker(std::os::windows::io::OwnedHandle);

  #[cfg(windows)]
  impl Worker {
    fn open(pid: u32) -> Self {
      use std::os::windows::io::FromRawHandle;
      use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE};
      let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
      assert!(!process.is_null(), "{}", std::io::Error::last_os_error());
      Self(unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(process) })
    }
    fn ended(&self) -> bool {
      use std::os::windows::io::AsRawHandle;
      let waited = unsafe { windows_sys::Win32::System::Threading::WaitForSingleObject(self.0.as_raw_handle(), 0) };
      waited == 0
    }
    fn end(&self) {
      use std::os::windows::io::AsRawHandle;
      unsafe { windows_sys::Win32::System::Threading::TerminateProcess(self.0.as_raw_handle(), 1) };
    }
  }

  #[cfg(unix)]
  struct Worker(u32);

  #[cfg(unix)]
  impl Worker {
    fn open(pid: u32) -> Self { Self(pid) }
    fn status(&self) -> Option<sysinfo::ProcessStatus> {
      let mut system = sysinfo::System::new();
      let pid = sysinfo::Pid::from_u32(self.0);
      if !system.refresh_process_specifics(pid, sysinfo::ProcessRefreshKind::new()) { return None; }
      system.process(pid).map(|process| process.status())
    }
    fn stopped(&self) -> bool { matches!(self.status(), Some(sysinfo::ProcessStatus::Stop)) }
    fn ended(&self) -> bool {
      matches!(self.status(), None | Some(sysinfo::ProcessStatus::Zombie | sysinfo::ProcessStatus::Dead))
    }
    fn end(&self) { unsafe { libc::kill(self.0 as libc::pid_t, libc::SIGKILL) }; }
  }
}

#[cfg(all(test, windows))]
pub(crate) mod tests {
  use super::*;
  use std::io::{BufRead, Read, Write};
  use std::process::Stdio;

  #[test]
  #[ignore = "allocation discriminator child; launched by the parent test"]
  fn allocation_child() {
    let Some(expected) = std::env::var_os("ARTDADDY_BUDGET_ALLOCATION") else { return; };
    if expected == "hold" {
      println!("worker-ready");
      std::io::stdout().flush().unwrap();
      let mut input = [0u8; 1];
      let read = std::io::stdin().read_exact(&mut input);
      std::fs::write(std::env::var_os("ARTDADDY_BUDGET_SURVIVAL").unwrap(), b"worker survived closure").unwrap();
      read.unwrap();
      panic!("owned worker unexpectedly survived job closure");
    }
    let mut bytes = Vec::<u8>::new();
    let allocated = bytes.try_reserve_exact(256 * 1024 * 1024);
    if expected == "refused" {
      assert!(allocated.is_err(), "OS commit budget did not reject the real allocation");
      println!("allocation-refused");
    } else {
      allocated.unwrap();
      bytes.resize(256 * 1024 * 1024, 37);
      std::hint::black_box(&bytes);
      println!("allocation-complete");
    }
  }

  #[test]
  fn real_allocation_fits_the_control_and_is_refused_by_the_smaller_job_budget() {
    for (limit, expected) in [(512 * 1024 * 1024, "complete"), (128 * 1024 * 1024, "refused")] {
      let budget = Budget::new(limit).unwrap();
      let mut command = Command::new(std::env::current_exe().unwrap());
      command.args(["--exact", "jobs::budget::tests::allocation_child", "--ignored", "--nocapture"])
        .env("ARTDADDY_BUDGET_ALLOCATION", expected).stdout(Stdio::piped()).stderr(Stdio::piped());
      let child = budget.spawn(command).unwrap();
      let mut output = String::new();
      child.take_stdout().unwrap().read_to_string(&mut output).unwrap();
      let result = child.wait().unwrap();
      assert!(result.success(), "allocation child failed before its outcome: {output}");
      assert!(output.contains(&format!("allocation-{expected}")), "{output}");
      let (configured, peak) = budget.commit_accounting().unwrap();
      println!("allocation outcome={expected}; configured_limit={limit}; reported_peak={peak}");
      assert_eq!(configured, limit, "OS did not retain its admitted allocation limit");
      if expected == "complete" { assert!(peak >= 256 * 1024 * 1024, "control did not exhibit the allocation"); }
    }
  }

  #[test]
  fn dropping_the_budget_terminates_its_still_running_worker() {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};
    let dir = tempfile::tempdir().unwrap();
    let survived = dir.path().join("survived.txt");
    let budget = Budget::new(128 * 1024 * 1024).unwrap();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(["--exact", "jobs::budget::tests::allocation_child", "--ignored", "--nocapture"])
      .env("ARTDADDY_BUDGET_ALLOCATION", "hold").env("ARTDADDY_BUDGET_SURVIVAL", &survived)
      .stdin(Stdio::piped()).stdout(Stdio::piped());
    let child = budget.spawn(command).unwrap();
    let _input = child.take_stdin().unwrap();
    let mut output = std::io::BufReader::new(child.take_stdout().unwrap());
    let mut line = String::new();
    loop {
      line.clear();
      assert_ne!(output.read_line(&mut line).unwrap(), 0, "worker exited before proving it was running");
      if line.contains("worker-ready") { break; }
    }
    assert!(child.try_wait().unwrap().is_none());
    let process = unsafe { OpenProcess(0x00100000, 0, child.id()) };
    assert!(!process.is_null());
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    drop(budget);
    assert_eq!(unsafe { WaitForSingleObject(process.as_raw_handle(), 10_000) }, 0, "job closure did not terminate its live worker");
    child.wait().unwrap();
    assert!(!survived.exists(), "worker reached the side effect after its owning budget closed");
  }

  /// What Windows reports about a live process's execution-speed throttling, read back from the process itself: (whether
  /// the process controls it, whether it is on). Two zeros: Windows decides from the window the process runs under.
  pub(crate) fn execution_speed_throttling(pid: u32) -> (bool, bool) {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::Threading::{GetProcessInformation, OpenProcess, ProcessPowerThrottling,
      PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_STATE,
      PROCESS_QUERY_LIMITED_INFORMATION};
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    assert!(!process.is_null(), "{}", std::io::Error::last_os_error());
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    let mut state = PROCESS_POWER_THROTTLING_STATE { Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION, ControlMask: 0, StateMask: 0 };
    assert_ne!(unsafe { GetProcessInformation(process.as_raw_handle(), ProcessPowerThrottling,
      (&mut state as *mut PROCESS_POWER_THROTTLING_STATE).cast(), std::mem::size_of_val(&state) as u32) }, 0,
      "{}", std::io::Error::last_os_error());
    (state.ControlMask & PROCESS_POWER_THROTTLING_EXECUTION_SPEED != 0, state.StateMask & PROCESS_POWER_THROTTLING_EXECUTION_SPEED != 0)
  }

  /// A worker that holds until its stdin closes, so its state can be read while it lives.
  fn holding_worker(survived: &std::path::Path) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(["--exact", "jobs::budget::tests::allocation_child", "--ignored", "--nocapture"])
      .env("ARTDADDY_BUDGET_ALLOCATION", "hold").env("ARTDADDY_BUDGET_SURVIVAL", survived)
      .stdin(Stdio::piped()).stdout(Stdio::piped());
    command
  }

  /// art-daddy/backlog#474, the owner's "Full speed always": every export worker controls its own speed and is never
  /// throttled, so a covered or minimised app window cannot put it on Windows' power-saving clocks. Read back from the
  /// live worker, as Windows holds it.
  #[test]
  fn every_render_worker_runs_at_full_speed_whatever_the_window_does() {
    let dir = tempfile::tempdir().unwrap();
    let budget = Budget::new(128 * 1024 * 1024).unwrap();
    let child = budget.spawn(holding_worker(&dir.path().join("survived.txt"))).unwrap();
    let _input = child.take_stdin().unwrap();
    assert_eq!(execution_speed_throttling(child.id()), (true, false),
      "(controls its speed, throttled): Windows still sets the worker's speed from the app's window");
    drop(budget);
    child.wait().unwrap();
  }

  /// Whether the live process `pid` is owned by the job of an export's processes (`export_job`), the job that dies with the app.
  pub(crate) fn in_export_job(pid: u32) -> bool {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::IsProcessInJob;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    assert!(!process.is_null(), "{}", std::io::Error::last_os_error());
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    let mut inside = 0;
    assert_ne!(unsafe { IsProcessInJob(process.as_raw_handle(), super::platform::export_job().unwrap().as_raw_handle(), &mut inside) },
      0, "{}", std::io::Error::last_os_error());
    inside != 0
  }

  /// art-daddy/backlog#474, round 2 of #160's review: a process an export starts through the page (its preparation's probes, its
  /// finished-file check) is owned by the job that dies with the app, and runs at full speed, from its start. A process started
  /// any other way (a thumbnail's, a poster's) is in neither and keeps the window's rule.
  #[test]
  fn an_export_process_is_owned_by_the_app_and_at_full_speed_from_its_start() {
    let dir = tempfile::tempdir().unwrap();
    let child = super::spawn_for_export(&mut holding_worker(&dir.path().join("survived.txt"))).unwrap();
    let input = child.take_stdin().unwrap();
    let mut output = std::io::BufReader::new(child.take_stdout().unwrap());
    let mut line = String::new();
    while !line.contains("worker-ready") {
      line.clear();
      assert_ne!(output.read_line(&mut line).unwrap(), 0, "the export's process never ran: it was left suspended");
    }
    assert!(in_export_job(child.id()), "the export's process runs outside the job that dies with the app");
    assert_eq!(execution_speed_throttling(child.id()), (true, false),
      "(controls its speed, throttled): Windows still sets the export's process's speed from the app's window");
    let mut plain = holding_worker(&dir.path().join("plain.txt")).spawn().unwrap();
    let _plain_input = plain.stdin.take().unwrap();
    assert!(!in_export_job(plain.id()), "a process started any other way joined the export's job");
    assert_eq!(execution_speed_throttling(plain.id()), (false, false), "a process started any other way keeps the window's rule");
    plain.kill().unwrap();
    plain.wait().unwrap();
    child.kill().unwrap();
    child.wait().unwrap();
    drop(input);
  }

  /// Sleeps long enough to be seen outliving the app; reads and writes nothing, so a parent that dies cannot end it by closing
  /// a pipe. Started by `export_parent`.
  #[test]
  #[ignore = "export sleeper; started by export_parent"]
  fn export_sleeper() {
    if std::env::var_os("ARTDADDY_EXPORT_SLEEPER").is_none() { return; }
    std::thread::sleep(std::time::Duration::from_secs(120));
  }

  /// Plays the app: starts `export_sleeper` through the export's door, says its id, and ends abruptly, as a crash does (no exit
  /// handler, no destructor), when told to. Started by `an_export_process_dies_with_an_app_that_ends_abruptly`.
  #[test]
  #[ignore = "abrupt app; started by an_export_process_dies_with_an_app_that_ends_abruptly"]
  fn export_parent() {
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
    if std::env::var_os("ARTDADDY_EXPORT_PARENT").is_none() { return; }
    let mut sleeper = Command::new(std::env::current_exe().unwrap());
    sleeper.args(["--exact", "jobs::budget::tests::export_sleeper", "--ignored", "--nocapture", "--test-threads=1"])
      .env("ARTDADDY_EXPORT_SLEEPER", "1").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let child = super::spawn_for_export(&mut sleeper).unwrap();
    println!("export-child {}", child.id());
    std::io::stdout().flush().unwrap();
    let mut go = String::new();
    std::io::stdin().read_line(&mut go).unwrap();
    unsafe { TerminateProcess(GetCurrentProcess(), 9) };
    unreachable!("the app survived its own termination");
  }

  /// art-daddy/backlog#474, round 2 of #160's review: an export's process at full speed must not outlive the app. The app ends
  /// abruptly (terminated, so no exit handler runs) while the process it started for an export runs; the process must end with
  /// it, ended by Windows when the app's last handle to its job closes.
  #[test]
  fn an_export_process_dies_with_an_app_that_ends_abruptly() {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, WaitForSingleObject,
      PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE};
    let mut app = Command::new(std::env::current_exe().unwrap())
      .args(["--exact", "jobs::budget::tests::export_parent", "--ignored", "--nocapture", "--test-threads=1"])
      .env("ARTDADDY_EXPORT_PARENT", "1").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
      .spawn().unwrap();
    let mut said = std::io::BufReader::new(app.stdout.take().unwrap());
    let mut line = String::new();
    // libtest prints the test's name on the same line, before what the test prints.
    let pid = loop {
      line.clear();
      assert_ne!(said.read_line(&mut line).unwrap(), 0, "the app ended before it started the export's process");
      if let Some(at) = line.find("export-child ") { break line[at + "export-child ".len()..].trim().parse::<u32>().unwrap(); }
    };
    // Opened while the app lives, so the id cannot be another process's by the time it is read.
    let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, pid) };
    assert!(!process.is_null(), "{}", std::io::Error::last_os_error());
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    assert_eq!(execution_speed_throttling(pid), (true, false), "the export's process does not run at full speed");
    let mut tell = app.stdin.take().unwrap();
    tell.write_all(b"go\n").unwrap();
    tell.flush().unwrap();
    assert_eq!(app.wait().unwrap().code(), Some(9), "the app did not end abruptly");
    if unsafe { WaitForSingleObject(process.as_raw_handle(), 10_000) } != 0 {
      let state = execution_speed_throttling(pid);
      unsafe { TerminateProcess(process.as_raw_handle(), 1) };
      panic!("the export's process outlived the app that started it, (controls its speed, throttled) = {state:?}");
    }
  }
}