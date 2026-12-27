// Work nobody waits on runs below normal priority (art-daddy/backlog#273): the import's preview copy and posters, and the
// index's speech and loudness runs. A look, an export and the app's window then get the processors first, and the
// background work takes what they leave; on a PC with nothing else to do it runs as fast as before.
//
// Why: on a 16-processor PC a look of 12 frames took 3 s alone, and 7 to 51 s beside an import's preview copy or the
// speech engine running at the same priority (looks-media-speed, 15 Dec 2026). With that work below normal the same looks
// took 3 to 18 s.
//
// The page says which runs are background (tauri.ts `backgroundWork` for a run, `background` in a job's meta); the priority
// is set once, right after the process starts, and stays for its life. A refusal is logged and the work runs at normal
// priority, as before: the priority is a courtesy to the rest of the PC, never a reason to fail the work.

/// The key of a job's meta (jobs.rs `JobSpec::meta`) by which the page says the job is background work.
pub const BACKGROUND_META: &str = "background";

/// Whether a job's meta says it is background work: `"background": true`, nothing else.
pub fn is_background(meta: &serde_json::Value) -> bool {
  meta.get(BACKGROUND_META).and_then(serde_json::Value::as_bool) == Some(true)
}

/// Lower a started process to below normal priority (Windows: its priority class; elsewhere: nice 10).
#[cfg(windows)]
pub fn run_below_normal(pid: u32) -> Result<(), String> {
  use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
  use windows_sys::Win32::System::Threading::{
    OpenProcess, SetPriorityClass, BELOW_NORMAL_PRIORITY_CLASS, PROCESS_SET_INFORMATION,
  };
  let process = unsafe { OpenProcess(PROCESS_SET_INFORMATION, 0, pid) };
  if process.is_null() {
    return Err(std::io::Error::last_os_error().to_string());
  }
  let process = unsafe { OwnedHandle::from_raw_handle(process) };
  if unsafe { SetPriorityClass(process.as_raw_handle(), BELOW_NORMAL_PRIORITY_CLASS) } == 0 {
    return Err(std::io::Error::last_os_error().to_string());
  }
  Ok(())
}

/// Lower a started process to below normal priority (Windows: its priority class; elsewhere: nice 10).
#[cfg(unix)]
pub fn run_below_normal(pid: u32) -> Result<(), String> {
  // Any process may lower its own children; nice 10 is the usual "background" step below the default 0.
  if unsafe { libc::setpriority(libc::PRIO_PROCESS, pid as libc::id_t, 10) } == 0 {
    Ok(())
  } else {
    Err(std::io::Error::last_os_error().to_string())
  }
}

/// Lower `pid` when `background`, logging a refusal; `what` names the process in the log.
pub fn lower_if(background: bool, pid: u32, what: &str) {
  if !background {
    return;
  }
  if let Err(error) = run_below_normal(pid) {
    log::warn!("background {what} (pid {pid}) runs at normal priority: {error}");
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  /// A process that lives for a few seconds and does nothing, at normal priority whatever runs the tests.
  fn sleeper() -> std::process::Child {
    #[cfg(windows)]
    let mut command = {
      use std::os::windows::process::CommandExt;
      let mut c = std::process::Command::new("cmd");
      // CREATE_NO_WINDOW | NORMAL_PRIORITY_CLASS: a child takes a below-normal parent's class unless it is told.
      c.args(["/C", "ping -n 6 127.0.0.1 >NUL"]).creation_flags(0x0800_0000 | 0x0000_0020);
      c
    };
    #[cfg(unix)]
    let mut command = {
      let mut c = std::process::Command::new("sleep");
      c.arg("5");
      c
    };
    command.spawn().expect("a process to lower")
  }

  /// The priority the operating system holds for `pid`: Windows its priority class, elsewhere its nice value.
  fn priority_of(pid: u32) -> i64 {
    #[cfg(windows)]
    {
      use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
      use windows_sys::Win32::System::Threading::{GetPriorityClass, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
      let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
      assert!(!process.is_null(), "{}", std::io::Error::last_os_error());
      let process = unsafe { OwnedHandle::from_raw_handle(process) };
      i64::from(unsafe { GetPriorityClass(process.as_raw_handle()) })
    }
    #[cfg(unix)]
    {
      i64::from(unsafe { libc::getpriority(libc::PRIO_PROCESS, pid as libc::id_t) })
    }
  }

  #[cfg(windows)]
  const BELOW: i64 = windows_sys::Win32::System::Threading::BELOW_NORMAL_PRIORITY_CLASS as i64;
  #[cfg(unix)]
  const BELOW: i64 = 10;

  #[test]
  fn background_work_runs_below_normal_and_other_work_as_before() {
    let mut background = sleeper();
    let mut foreground = sleeper();
    let before = priority_of(foreground.id());
    #[cfg(windows)]
    assert_eq!(before, windows_sys::Win32::System::Threading::NORMAL_PRIORITY_CLASS as i64);
    lower_if(true, background.id(), "test sleeper");
    lower_if(false, foreground.id(), "test sleeper");
    assert_eq!(priority_of(background.id()), BELOW);
    assert_eq!(priority_of(foreground.id()), before);
    for child in [&mut background, &mut foreground] {
      let _ = child.kill();
      let _ = child.wait();
    }
  }

  #[test]
  fn a_process_that_cannot_be_found_is_a_refusal_never_a_panic() {
    // No process has this id anywhere (Windows' ids are multiples of 4; Linux's end at 4,194,304). A process that has just
    // ended is no test of this: on Windows it stays while any handle to it is open, and the antivirus may hold one.
    let none = i32::MAX as u32;
    assert!(run_below_normal(none).is_err());
    lower_if(true, none, "a process that cannot be found");
  }

  #[test]
  fn only_a_meta_that_says_background_true_is_background() {
    use serde_json::json;
    assert!(is_background(&json!({ "background": true, "kind": "transcript" })));
    for meta in [json!({}), json!(null), json!({ "background": false }), json!({ "background": "true" }), json!({ "background": 1 })] {
      assert!(!is_background(&meta), "{meta}");
    }
  }
}
