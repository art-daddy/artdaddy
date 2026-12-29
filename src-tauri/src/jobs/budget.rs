use std::process::Command;
use shared_child::SharedChild;
use std::sync::Arc;
use super::system_error;

// An export is held to no memory limit of the app's own and is never stopped because the PC is low on memory (the owner,
// 16 Dec 2026: "dont pause exports on low memory, let the pc handle it. remove any stops."). Windows, macOS and Linux page and
// compress memory and give it back, so a dip makes an export slower, not broken; an export fails for memory only when the system
// itself refuses it memory or ends a worker for it, and the page says so (src/api/exportReason.ts). Until then the app stopped an
// export under a floor of the PC's available memory (0.75 GiB or 6% of it, three looks in a row), at a resident limit of three
// quarters of the free memory (3.5 to 8 GiB), and on Windows at a commit limit of its job. What is measured here is for the
// report and the plan's memory history only (`resident_samples`, `Budget::commit_accounting`).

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
  use std::time::{Duration, Instant};
  use windows_sys::Win32::Foundation::{ERROR_NOT_ENOUGH_QUOTA, INVALID_HANDLE_VALUE};
  use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, THREADENTRY32, TH32CS_SNAPTHREAD};
  use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW,
    QueryInformationJobObject, SetInformationJobObject, JobObjectBasicAndIoAccountingInformation, JobObjectExtendedLimitInformation,
    JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
  use windows_sys::Win32::System::Threading::{OpenProcess, OpenThread, ResumeThread, SetProcessInformation, CREATE_NO_WINDOW,
    CREATE_SUSPENDED, PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
    PROCESS_POWER_THROTTLING_STATE, PROCESS_SET_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE, ProcessPowerThrottling,
    THREAD_SUSPEND_RESUME};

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

  /// Why `admit` did not let a process go. `full`: the job already held as many processes as it may (ERROR_NOT_ENOUGH_QUOTA;
  /// Windows then ends the new process before its first instruction), which the end of one of them changes.
  struct Refusal { text: String, full: bool }

  impl From<String> for Refusal {
    fn from(text: String) -> Self { Self { text, full: false } }
  }

  /// The one way a suspended process is let go (art-daddy/backlog#474): first it joins `job`, so a process that is ever
  /// let run at full speed is already owned and dies with its owner; then it runs at full speed; then its thread resumes.
  /// Every step before the resume happens before its first instruction. `job_refused` names what a refused join means.
  fn admit(child: &SharedChild, job: &OwnedHandle, job_refused: &str, what: &str) -> Result<(), Refusal> {
    let process = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_SET_INFORMATION, 0, child.id()) };
    if process.is_null() { return Err(system_error(&std::io::Error::last_os_error()).into()); }
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle()) } == 0 {
      let error = std::io::Error::last_os_error();
      return Err(Refusal { full: error.raw_os_error() == Some(ERROR_NOT_ENOUGH_QUOTA as i32), text: format!("{job_refused}: {}", system_error(&error)) });
    }
    // Before its first instruction runs, so no part of the work is done on the covered window's slow clocks.
    if let Err(error) = run_at_full_speed(&process) {
      log::warn!("{what} {} keeps the window's speed: Windows refused to run it at full speed: {error}", child.id());
    }
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE { return Err(system_error(&std::io::Error::last_os_error()).into()); }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
    let mut present = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) } != 0;
    while present {
      if entry.th32OwnerProcessID == child.id() {
        let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
        if thread.is_null() { return Err(system_error(&std::io::Error::last_os_error()).into()); }
        let thread = unsafe { OwnedHandle::from_raw_handle(thread) };
        if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX { return Err(system_error(&std::io::Error::last_os_error()).into()); }
        return Ok(());
      }
      present = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) } != 0;
    }
    Err(format!("suspended {what} has no owned thread").into())
  }

  /// The job that owns every process an export starts through the page (`spawn_for_export`). It has no limit but one: it is
  /// killed when it closes, and nothing but this process holds it, so its processes end with the app however the app ends
  /// (a crash, a kill, a power-off of the process), and not only when its exit handler runs.
  pub(super) fn export_job() -> Result<&'static OwnedHandle, String> {
    static JOB: std::sync::OnceLock<Result<OwnedHandle, String>> = std::sync::OnceLock::new();
    JOB.get_or_init(|| {
      let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
      if job.is_null() { return Err(system_error(&std::io::Error::last_os_error())); }
      let job = unsafe { OwnedHandle::from_raw_handle(job) };
      let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      if unsafe { SetInformationJobObject(job.as_raw_handle(), JobObjectExtendedLimitInformation,
        (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), std::mem::size_of_val(&limits) as u32) } == 0 {
        return Err(system_error(&std::io::Error::last_os_error()));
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
    let child = SharedChild::spawn(command).map_err(|error| system_error(&error))?;
    if let Err(refusal) = admit(&child, job, "could not tie the export's process to the app", "export process") {
      let _ = child.kill();
      let _ = child.wait();
      return Err(refusal.text);
    }
    Ok(child)
  }

  /// How long a render worker waits for a seat in its export's full job. Windows still counts an ended worker in the job a
  /// moment after a wait on its end returns (on the lab PC, after every one of 200 ends), and the next worker is started at once
  /// into the seat it frees. On a PC with two processors kept busy by a four-thread final, that moment outlasted the start, and
  /// the export failed at its second part (QA of #190, 17 Dec 2026, os error 1816). The wait ends when the seat is free; it
  /// runs out only when three workers really live, which is reported as before.
  const SEAT_WAIT: Duration = Duration::from_secs(5);

  pub struct Budget { job: OwnedHandle }

  impl Budget {
    /// The job an export's render workers run in: it ends them when it closes, and holds at most three at once. It sets no
    /// memory limit: Windows gives an export's processes what it gives any program.
    pub fn new() -> Result<Self, String> {
      let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
      if job.is_null() { return Err(system_error(&std::io::Error::last_os_error())); }
      let job = unsafe { OwnedHandle::from_raw_handle(job) };
      let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
      limits.BasicLimitInformation.ActiveProcessLimit = 3;
      if unsafe { SetInformationJobObject(job.as_raw_handle(), JobObjectExtendedLimitInformation,
        (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), std::mem::size_of_val(&limits) as u32) } == 0 {
        return Err(system_error(&std::io::Error::last_os_error()));
      }
      Ok(Self { job })
    }

    /// Start a render worker in the job. `before` runs right before every try and may refuse it: what it returns is held through
    /// the try, given back with the worker it let run, and let go while the worker waits for a seat. So a check it makes under a
    /// lock it holds is made again after every wait, and nothing waits for a seat while holding it (review of #190, finding 4).
    pub fn spawn<T>(&self, command: &mut Command, before: impl FnMut(&mut Command) -> Result<T, String>)
      -> Result<(SharedChild, T), String> { self.spawn_within(command, SEAT_WAIT, before) }

    /// `spawn`, waiting at most `wait` for a seat while the job is full. Each try starts the process again: Windows ends the
    /// one it refused, and counts it in the job until every handle to it is closed, so they are all closed before the next.
    pub(super) fn spawn_within<T>(&self, command: &mut Command, wait: Duration,
      mut before: impl FnMut(&mut Command) -> Result<T, String>) -> Result<(SharedChild, T), String> {
      let until = Instant::now() + wait;
      let mut pause = Duration::from_millis(5);
      loop {
        let held = before(command)?;
        command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        let child = SharedChild::spawn(command).map_err(|error| system_error(&error))?;
        let refusal = match admit(&child, &self.job, "could not tie the render worker to the export's job", "render worker") {
          Ok(()) => return Ok((child, held)),
          Err(refusal) => refusal,
        };
        let _ = child.kill();
        let _ = child.wait();
        drop(child);
        drop(held);
        let now = Instant::now();
        if !refusal.full || now >= until { return Err(refusal.text); }
        std::thread::sleep(pause.min(until - now));
        pause = (pause * 2).min(Duration::from_millis(250));
      }
    }

    /// The job's memory limit as Windows holds it (0: none, as `new` sets) and the peak of what its processes committed.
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
      let mut used = JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION::default();
      if unsafe { QueryInformationJobObject(self.job.as_raw_handle(), JobObjectBasicAndIoAccountingInformation,
        (&mut used as *mut JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION).cast(), std::mem::size_of_val(&used) as u32, std::ptr::null_mut()) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
      }
      // Times come in 100-nanosecond ticks.
      let ticks = (used.BasicInfo.TotalUserTime.max(0) as u64).saturating_add(used.BasicInfo.TotalKernelTime.max(0) as u64);
      Ok((ticks / 10_000, used.IoInfo.ReadTransferCount, u64::from(used.BasicInfo.TotalPageFaultCount)))
    }
  }
}

#[cfg(not(windows))]
mod platform {
  use super::*;

  pub struct Budget;

  impl Budget {
    pub fn new() -> Result<Self, String> { Ok(Self) }
    /// Start a render worker: `before` runs first and may refuse it, and what it returns is given back with the worker. There is
    /// one try: nothing here holds an export to a number of workers.
    pub fn spawn<T>(&self, command: &mut Command, mut before: impl FnMut(&mut Command) -> Result<T, String>)
      -> Result<(SharedChild, T), String> {
      let held = before(command)?;
      let child = SharedChild::spawn(command).map_err(|error| system_error(&error))?;
      Ok((child, held))
    }
    pub fn commit_accounting(&self) -> Result<(usize, usize), String> {
      Err("aggregate commit accounting is not available on this platform".into())
    }
    pub fn accounting(&self) -> Result<(u64, u64, u64), String> {
      Err("aggregate processor accounting is not available on this platform".into())
    }
  }
}

pub(super) use platform::Budget;
#[cfg(windows)]
pub(crate) use platform::spawn_for_export;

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
    bytes.try_reserve_exact(256 * 1024 * 1024).unwrap();
    bytes.resize(256 * 1024 * 1024, 37);
    std::hint::black_box(&bytes);
    println!("allocation-complete");
  }

  // The job holds no memory limit (Windows gives an export's processes what it gives any program), and still counts what they
  // commit: the peak the report and the plan's memory history read.
  #[test]
  fn a_real_allocation_runs_in_the_job_with_no_limit_and_is_counted() {
    let budget = Budget::new().unwrap();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(["--exact", "jobs::budget::tests::allocation_child", "--ignored", "--nocapture"])
      .env("ARTDADDY_BUDGET_ALLOCATION", "complete").stdout(Stdio::piped()).stderr(Stdio::piped());
    let child = started(&budget, &mut command).unwrap();
    let mut output = String::new();
    child.take_stdout().unwrap().read_to_string(&mut output).unwrap();
    let result = child.wait().unwrap();
    assert!(result.success(), "allocation child failed before its outcome: {output}");
    assert!(output.contains("allocation-complete"), "{output}");
    let (configured, peak) = budget.commit_accounting().unwrap();
    println!("allocation in the job: configured_limit={configured}; reported_peak={peak}");
    assert_eq!(configured, 0, "the job holds a memory limit");
    assert!(peak >= 256 * 1024 * 1024, "the job did not count the allocation: {peak}");
  }

  #[test]
  fn dropping_the_budget_terminates_its_still_running_worker() {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};
    let dir = tempfile::tempdir().unwrap();
    let survived = dir.path().join("survived.txt");
    let budget = Budget::new().unwrap();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(["--exact", "jobs::budget::tests::allocation_child", "--ignored", "--nocapture"])
      .env("ARTDADDY_BUDGET_ALLOCATION", "hold").env("ARTDADDY_BUDGET_SURVIVAL", &survived)
      .stdin(Stdio::piped()).stdout(Stdio::piped());
    let child = started(&budget, &mut command).unwrap();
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

  /// `Budget::spawn` with no check of its own before each try.
  fn started(budget: &Budget, command: &mut Command) -> Result<SharedChild, String> {
    budget.spawn(command, |_| Ok(())).map(|(child, ())| child)
  }

  /// art-daddy/backlog#474, the owner's "Full speed always": every export worker controls its own speed and is never
  /// throttled, so a covered or minimised app window cannot put it on Windows' power-saving clocks. Read back from the
  /// live worker, as Windows holds it.
  #[test]
  fn every_render_worker_runs_at_full_speed_whatever_the_window_does() {
    let dir = tempfile::tempdir().unwrap();
    let budget = Budget::new().unwrap();
    let child = started(&budget, &mut holding_worker(&dir.path().join("survived.txt"))).unwrap();
    let _input = child.take_stdin().unwrap();
    assert_eq!(execution_speed_throttling(child.id()), (true, false),
      "(controls its speed, throttled): Windows still sets the worker's speed from the app's window");
    drop(budget);
    child.wait().unwrap();
  }

  /// QA of #190 (17 Dec 2026): a vertical export failed at the start of its second part, "could not tie the render worker to
  /// the export's job: Not enough quota is available to process this command. (os error 1816)", because Windows still counted
  /// the first part's worker in the job a moment after its end was seen. A worker started into a full job whose seat is being
  /// freed waits for that seat; it never runs beside three others.
  #[test]
  fn a_worker_started_while_a_seat_is_being_freed_waits_for_it() {
    let dir = tempfile::tempdir().unwrap();
    let budget = Budget::new().unwrap();
    let held = (0..3).map(|seat| started(&budget, &mut holding_worker(&dir.path().join(format!("held-{seat}.txt")))).unwrap())
      .collect::<Vec<_>>();
    let mut inputs = held.iter().map(|child| child.take_stdin().unwrap()).collect::<Vec<_>>();
    let ending = inputs.pop().unwrap();
    let freeing = std::thread::spawn(move || {
      std::thread::sleep(std::time::Duration::from_millis(300));
      drop(ending);
    });
    let next = started(&budget, &mut holding_worker(&dir.path().join("next.txt")));
    freeing.join().unwrap();
    let next = next.unwrap_or_else(|error| panic!("the job refused a worker while a seat was being freed: {error}"));
    assert!(held[2].try_wait().unwrap().is_some(), "the fourth worker ran beside three others");
    let _next_input = next.take_stdin().unwrap();
    let mut output = std::io::BufReader::new(next.take_stdout().unwrap());
    let mut line = String::new();
    while !line.contains("worker-ready") {
      line.clear();
      assert_ne!(output.read_line(&mut line).unwrap(), 0, "the worker that waited for its seat never ran");
    }
    drop(budget);
    next.wait().unwrap();
    for child in held { child.wait().unwrap(); }
    drop(inputs);
  }

  /// The wait for a seat is bounded: a job whose three workers all live refuses a fourth once the wait runs out, as before,
  /// and leaves the three running. Every refused try is let go whole: Windows counts a refused process in the job until every
  /// handle to it is closed, so one kept open would fill the seat the next worker needs.
  #[test]
  fn a_job_that_stays_full_refuses_after_its_wait() {
    let dir = tempfile::tempdir().unwrap();
    let budget = Budget::new().unwrap();
    let mut held = (0..3).map(|seat| started(&budget, &mut holding_worker(&dir.path().join(format!("held-{seat}.txt")))).unwrap())
      .collect::<Vec<_>>();
    let mut inputs = held.iter().map(|child| child.take_stdin().unwrap()).collect::<Vec<_>>();
    let asked = std::time::Instant::now();
    let refused = budget.spawn_within(&mut holding_worker(&dir.path().join("fourth.txt")), std::time::Duration::from_millis(400),
      |_| Ok(())).map(|(child, ())| child);
    let waited = asked.elapsed();
    let error = refused.err().expect("a fourth worker ran beside three live ones");
    assert!(error.contains("could not tie the render worker to the export's job"), "{error}");
    assert!(waited >= std::time::Duration::from_millis(400), "refused after {waited:?}, before its wait ran out");
    for child in &held { assert!(child.try_wait().unwrap().is_none(), "a held worker ended while the fourth waited"); }
    drop(inputs.pop());
    held.pop().unwrap().wait().unwrap();
    let next = started(&budget, &mut holding_worker(&dir.path().join("next.txt")))
      .unwrap_or_else(|error| panic!("a refused try still fills a seat: {error}"));
    let _next_input = next.take_stdin().unwrap();
    let mut output = std::io::BufReader::new(next.take_stdout().unwrap());
    let mut line = String::new();
    while !line.contains("worker-ready") {
      line.clear();
      assert_ne!(output.read_line(&mut line).unwrap(), 0, "the worker started into the freed seat never ran");
    }
    drop(budget);
    next.wait().unwrap();
    for child in held { child.wait().unwrap(); }
    drop(inputs);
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