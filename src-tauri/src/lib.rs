mod build_profile;
// Work nobody waits on runs below normal priority (background.rs).
#[cfg(desktop)]
mod background;
// The pages billing may open in the person's browser, and nothing else (billing_links.rs).
#[cfg(desktop)]
mod billing_links;
// build.rs compiles it into the build script; here only for its tests.
#[cfg(test)]
mod bundle_identity;
// This computer's hash for the free-grant rule; the page asks for it only once the server does (src/api/device.ts).
#[cfg(desktop)]
mod device;
mod fdlimit;
#[cfg(desktop)]
mod jobs;
mod mcp;
#[cfg(target_os = "macos")]
mod macos_quit;
#[cfg(desktop)]
mod os_exit_cause;
#[cfg(all(unix, desktop))]
mod exit_signal;
// A second launch brings the window back (raise_window.rs).
#[cfg(desktop)]
mod raise_window;
mod reload_guard;
#[cfg(desktop)]
mod runtime_health;
#[cfg(desktop)]
mod sidecar_run;
// Where the browser brings a sign-in back to, on this computer only (sign_in_return.rs).
#[cfg(desktop)]
mod sign_in_return;
#[cfg(desktop)]
mod startup;
#[cfg(desktop)]
mod token_store;

/// Move a file or directory to the OS Recycle Bin / Trash (recoverable) instead of
/// deleting it irreversibly. Backs the client's project-delete path (`fs.trash`).
#[tauri::command]
fn trash_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
  use tauri::Manager;
  let jobs = app.try_state::<jobs::Supervisor>().ok_or("export dependency owner unavailable")?;
  trash_path_owned(&jobs, path)
}

fn trash_path_owned(jobs: &jobs::Supervisor, path: String) -> Result<(), String> {
  jobs.with_unleased_path(std::path::Path::new(&path), || {
    #[cfg(target_os = "macos")]
    {
      use trash::macos::{DeleteMethod, TrashContextExtMacos};
      let mut context = trash::TrashContext::default();
      context.set_delete_method(DeleteMethod::NsFileManager);
      context.delete(&path).map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
      trash::delete(&path).map_err(|e| e.to_string())
    }
  })
}

/// Terminate a process AND everything it spawned. The shell plugin's `Child::kill`
/// signals only the direct child, so a tool that re-execs itself (yt-dlp spawns a
/// worker, which spawns ffmpeg to merge) keeps running after Stop and finishes the
/// job the user cancelled.
#[tauri::command]
fn kill_process_tree(pid: u32) -> Result<(), String> {
  kill_tree(pid)
}

/// Commit a staged file onto its final path, for destinations the fs plugin cannot reach.
///
/// Its scope is $DATA/$DOWNLOAD/$HOME. Sidecars ignore that, so ffmpeg renders happily onto a
/// second drive and the fs plugin then refuses to rename the result into place — every export
/// off the home volume failed and left its `.part` file behind. Encoding straight to the
/// destination "fixes" it by making a half-written file visible under the user's chosen name,
/// which is the thing staging exists to prevent. So the MOVE is what belongs down here.
///
/// `rename` first (atomic, same volume); copy+remove only when that fails across volumes.
#[tauri::command]
fn commit_file(app: tauri::AppHandle, from: String, to: String) -> Result<(), String> {
  use tauri::Manager;
  let jobs = app.try_state::<jobs::Supervisor>().ok_or("export dependency owner unavailable")?;
  commit_file_owned(&jobs, &from, &to)
}

fn commit_file_owned(jobs: &jobs::Supervisor, from: &str, to: &str) -> Result<(), String> {
  jobs.with_unleased_paths(&[std::path::Path::new(from), std::path::Path::new(to)], || {
  if let Some(parent) = std::path::Path::new(&to).parent() {
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
  }
  match std::fs::rename(from, to) {
    Ok(()) => return Ok(()),
    Err(error) if cross_device_error(&error) => {}
    Err(error) => return Err(error.to_string()),
  }
  let mut source = std::fs::File::open(from).map_err(|error| error.to_string())?;
  let permissions = source.metadata().map_err(|error| error.to_string())?.permissions();
  copy_commit_bytes(&mut source, std::path::Path::new(to), permissions)?;
  // The copy IS the commit; failing to tidy the staging file must not fail the export.
  let _ = std::fs::remove_file(from);
  Ok(())
  })
}

fn cross_device_error(error: &std::io::Error) -> bool {
  #[cfg(unix)]
  { error.raw_os_error() == Some(libc::EXDEV) }
  #[cfg(windows)]
  { error.raw_os_error() == Some(17) }
  #[cfg(not(any(unix, windows)))]
  { let _ = error; false }
}

fn copy_commit_bytes(source: &mut impl std::io::Read, to: &std::path::Path, permissions: std::fs::Permissions) -> Result<(), String> {
  let parent = to.parent().filter(|parent| !parent.as_os_str().is_empty()).unwrap_or_else(|| std::path::Path::new("."));
  let mut destination = tempfile::Builder::new().prefix(".artdaddy-commit-").tempfile_in(parent).map_err(|error| error.to_string())?;
  std::io::copy(source, destination.as_file_mut()).map_err(|error| error.to_string())?;
  destination.as_file().set_permissions(permissions).map_err(|error| error.to_string())?;
  destination.as_file().sync_all().map_err(|error| error.to_string())?;
  destination.persist(to).map_err(|error| error.error.to_string())?;
  Ok(())
}

/// Delete a file outright, for the same out-of-scope destinations as `commit_file` — a failed
/// export must not leave its staging file sitting in the user's folder. `file_only` (a library
/// delete, art-daddy/backlog#824): a folder under the name is refused, never removed with what it holds.
#[tauri::command]
fn remove_file(app: tauri::AppHandle, path: String, file_only: Option<bool>) -> Result<(), String> {
  use tauri::Manager;
  let jobs = app.try_state::<jobs::Supervisor>().ok_or("export dependency owner unavailable")?;
  jobs.with_unleased_path(std::path::Path::new(&path), || remove_path(std::path::Path::new(&path), file_only.unwrap_or(false)))
}

/// `remove_file` once no export holds `path`. Nothing there is success. A folder goes with what it holds, unless
/// `file_only`: then it is refused, and a folder put there after the look is still never removed, because
/// `std::fs::remove_file` removes no folder.
fn remove_path(path: &std::path::Path, file_only: bool) -> Result<(), String> {
  match std::fs::symlink_metadata(path) {
    Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
      if file_only {
        Err(format!("a folder is under the file's name, so nothing was removed: {}", path.display()))
      } else {
        std::fs::remove_dir_all(path).map_err(|error| error.to_string())
      }
    }
    Ok(_) => std::fs::remove_file(path).map_err(|error| error.to_string()),
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
    Err(error) => Err(error.to_string()),
  }
}

/// Let the preview read a project's folder or a file its library links (UJ-027). The asset
/// protocol's static scope is the app's data folder and the home folder, so footage on a second
/// drive or a camera card, or a project kept there, played black after every restart. The page
/// asks from its one URL door (preview/resolve.ts), once per path per run. The fs scope is already
/// the whole disk, so this gives the page nothing it could not read anyway.
#[tauri::command]
fn allow_preview_path(app: tauri::AppHandle, path: String, directory: bool) -> Result<(), String> {
  use tauri::Manager;
  let p = std::path::Path::new(&path);
  preview_grant_check(p, directory)?;
  let scope = app.asset_protocol_scope();
  if directory {
    scope.allow_directory(p, true)
  } else {
    scope.allow_file(p)
  }
  .map_err(|e| e.to_string())
}

/// What may be opened to the preview: an existing file, or an existing folder that is not a root.
fn preview_grant_check(p: &std::path::Path, directory: bool) -> Result<(), String> {
  if !p.is_absolute() {
    return Err(format!("not an absolute path: {}", p.display()));
  }
  let meta = std::fs::metadata(p).map_err(|e| format!("{}: {e}", p.display()))?;
  match (directory, meta.is_dir()) {
    (true, true) if p.parent().is_some() => Ok(()),
    (true, true) => Err(format!("refusing a whole drive: {}", p.display())),
    (false, false) if meta.is_file() => Ok(()),
    _ => Err(format!("not a {}: {}", if directory { "folder" } else { "file" }, p.display())),
  }
}

/// Everything the importer needs to know about a media file WITHOUT the webview ever
/// holding it: the content-hash id, the size, and enough leading bytes to check the
/// header. Reading a 1 GB file through `arrayBuffer()` killed the renderer outright.
#[derive(serde::Serialize)]
pub struct MediaProbe {
  id12: String,
  sha256: String,
  size: u64,
  head: Vec<u8>,
}

/// SHA-256 over the whole file, so this is seconds of work for a large import. Declared
/// `async` and moved onto a blocking thread deliberately: a SYNC `#[tauri::command]` runs on
/// the MAIN thread, where hashing a 1.75 GB file froze the window for ~20s ("Not Responding").
///
/// `on_progress` reports bytes read so the UI can show a real percentage rather than a spinner
/// that says nothing for a minute.
#[tauri::command]
async fn probe_media_file(
  path: String,
  head_bytes: usize,
  on_progress: tauri::ipc::Channel<ProbeProgress>,
) -> Result<MediaProbe, String> {
  tauri::async_runtime::spawn_blocking(move || probe_media_blocking(path, head_bytes, on_progress))
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Clone, serde::Serialize)]
struct ProbeProgress {
  read: u64,
  total: u64,
}

/// The most `read_file_head` returns: a header, never a file.
const HEAD_READ_LIMIT: usize = 1 << 20;

/// The first `max_bytes` of a file and nothing past them, for a header a render must judge (which
/// reader ffmpeg opens a still with). Off the main thread like `probe_media_file`: a cloud-synced
/// placeholder can stall even a small read.
#[tauri::command]
async fn read_file_head(path: String, max_bytes: usize) -> Result<Vec<u8>, String> {
  tauri::async_runtime::spawn_blocking(move || read_head_blocking(&path, max_bytes))
    .await
    .map_err(|e| e.to_string())?
}

fn read_head_blocking(path: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
  read_range_blocking(path, 0, max_bytes)
}

/// `max_bytes` from `offset` on, for a header field a still keeps past its first bytes (an animated
/// WebP's loop count behind a colour profile). Short or empty past the end; never more than the limit.
#[tauri::command]
async fn read_file_range(path: String, offset: u64, max_bytes: usize) -> Result<Vec<u8>, String> {
  tauri::async_runtime::spawn_blocking(move || read_range_blocking(&path, offset, max_bytes))
    .await
    .map_err(|e| e.to_string())?
}

fn read_range_blocking(path: &str, offset: u64, max_bytes: usize) -> Result<Vec<u8>, String> {
  use std::io::{Read, Seek, SeekFrom};
  let mut file = std::fs::File::open(path).map_err(|e| format!("{path}: {e}"))?;
  file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
  let mut bytes = Vec::new();
  file
    .take(max_bytes.min(HEAD_READ_LIMIT) as u64)
    .read_to_end(&mut bytes)
    .map_err(|e| e.to_string())?;
  Ok(bytes)
}

/// Whether each path exists, in the order asked, for the page's every existence check (is a
/// linked file still there, is a name free). The fs plugin's `exists` is a SYNC command, so it
/// runs on the window's thread: a folder import made hundreds of them per file and froze the
/// window for up to half a minute (backlog#740). Off that thread like `probe_media_file`, and one
/// call answers a whole library. `null` for a path the filesystem could not answer about.
#[tauri::command]
async fn paths_exist(paths: Vec<String>) -> Result<Vec<Option<bool>>, String> {
  tauri::async_runtime::spawn_blocking(move || paths_exist_blocking(&paths))
    .await
    .map_err(|e| e.to_string())
}

/// `Some(true)` there, `Some(false)` not there, `None` when the filesystem could not tell: a folder
/// this user may not read, a drive that did not answer. `Path::exists` says no to those too, and a
/// project's library taken for not there was shown empty, with nothing left to read it again
/// (review-230 r3, finding 3).
fn paths_exist_blocking(paths: &[String]) -> Vec<Option<bool>> {
  paths.iter().map(|p| path_there(p)).collect()
}

fn path_there(path: &str) -> Option<bool> {
  if path.is_empty() {
    return Some(false);
  }
  match std::fs::metadata(path) {
    Ok(_) => Some(true),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(false),
    Err(_) => None,
  }
}

fn probe_media_blocking(
  path: String,
  head_bytes: usize,
  on_progress: tauri::ipc::Channel<ProbeProgress>,
) -> Result<MediaProbe, String> {
  let file = std::fs::File::open(&path).map_err(|e| format!("{path}: {e}"))?;
  let size = file.metadata().map_err(|e| e.to_string())?.len();
  let reader = std::io::BufReader::with_capacity(1 << 20, file);
  hash_reader(reader, size, head_bytes, std::time::Instant::now, |read| {
    let _ = on_progress.send(ProbeProgress { read, total: size });
  })
}

/// The longest a hash that is still reading goes without saying how far it got. A waiting caller
/// (an outside agent's import, backlog#747) gives up on a film that says nothing for its idle limit,
/// and the byte step alone is minutes apart on a slow read: 1% of a 256 GiB film read at 4 MiB/s.
const PROBE_REPORT_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

/// When a hash reports: every `step` bytes (~1%, so a 1.75 GB file sends ~100 messages, not
/// 1750), and at least every `every` while bytes advance. Never for a read that added nothing, so
/// a read that has stalled stays silent and the caller's idle limit still ends the wait.
struct ReadReports {
  step: u64,
  every: std::time::Duration,
  next_at: u64,
  last_read: u64,
  last_at: std::time::Instant,
}

impl ReadReports {
  fn new(size: u64, every: std::time::Duration, now: std::time::Instant) -> Self {
    let step = (size / 100).max(8 << 20);
    ReadReports { step, every, next_at: step, last_read: 0, last_at: now }
  }

  /// Whether to report `read_total` bytes read, at `now`.
  fn after_read(&mut self, read_total: u64, now: std::time::Instant) -> bool {
    if read_total <= self.last_read {
      return false;
    }
    if read_total < self.next_at && now.saturating_duration_since(self.last_at) < self.every {
      return false;
    }
    self.next_at = read_total + self.step;
    self.last_read = read_total;
    self.last_at = now;
    true
  }
}

/// The hash, the size and the head of whatever `reader` yields, reporting through `report` as
/// `ReadReports` says. The clock is a parameter so a test can run a slow read in no time.
fn hash_reader(
  mut reader: impl std::io::Read,
  size: u64,
  head_bytes: usize,
  mut now: impl FnMut() -> std::time::Instant,
  mut report: impl FnMut(u64),
) -> Result<MediaProbe, String> {
  use sha2::{Digest, Sha256};

  let mut hasher = Sha256::new();
  let mut head = Vec::with_capacity(head_bytes.min(size as usize));
  let mut buf = vec![0u8; 1 << 20];
  let mut read_total: u64 = 0;
  let mut reports = ReadReports::new(size, PROBE_REPORT_EVERY, now());
  loop {
    let n = std::io::Read::read(&mut reader, &mut buf).map_err(|e| e.to_string())?;
    if n == 0 {
      break;
    }
    if head.len() < head_bytes {
      let want = (head_bytes - head.len()).min(n);
      head.extend_from_slice(&buf[..want]);
    }
    hasher.update(&buf[..n]);
    read_total += n as u64;
    if reports.after_read(read_total, now()) {
      report(read_total);
    }
  }
  let digest = hasher.finalize();
  let sha256 = digest.iter().map(|b| format!("{b:02x}")).collect::<String>();
  Ok(MediaProbe {
    id12: sha256[..12].to_string(),
    sha256,
    size,
    head,
  })
}

/// How long a root that `taskkill` has just killed may take to finish exiting before it counts as
/// still running. Bounded because Stop runs on the main thread.
#[cfg(windows)]
const ROOT_EXIT_GRACE_MS: u32 = 1_000;

#[cfg(windows)]
fn observe_windows_process(pid: u32) -> Result<Option<(std::os::windows::io::OwnedHandle, u64)>, String> {
  use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
  use windows_sys::Win32::Foundation::{GetLastError, ERROR_INVALID_PARAMETER, FILETIME};
  use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
  let process = unsafe { OpenProcess(0x0010_0000 | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
  if process.is_null() {
    let error = unsafe { GetLastError() };
    return if error == ERROR_INVALID_PARAMETER { Ok(None) }
      else { Err(format!("could not observe Windows process {pid} (Windows error {error})")) };
  }
  let process = unsafe { OwnedHandle::from_raw_handle(process) };
  let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
  if unsafe { GetProcessTimes(process.as_raw_handle(), &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
    return Err(format!("could not identify Windows process {pid}: {}", std::io::Error::last_os_error()));
  }
  Ok(Some((process, (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))))
}

#[cfg(windows)]
fn windows_process_tree(pid: u32) -> Result<Vec<(u32, std::os::windows::io::OwnedHandle)>, String> {
  use std::collections::{HashMap, HashSet};
  use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
  use windows_sys::Win32::Foundation::{GetLastError, ERROR_NO_MORE_FILES, INVALID_HANDLE_VALUE};
  use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
  };

  if pid == 0 { return Err("Windows process-tree stop requires a nonzero PID".into()); }
  let Some((root, created)) = observe_windows_process(pid)? else { return Ok(Vec::new()); };
  let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
  if snapshot == INVALID_HANDLE_VALUE { return Err(format!("could not snapshot Windows process tree: {}", std::io::Error::last_os_error())); }
  let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
  let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
  entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>().try_into().map_err(|_| "Windows process snapshot ABI size overflow")?;
  let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
  let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
  loop {
    if found == 0 {
      let error = unsafe { GetLastError() };
      if error == ERROR_NO_MORE_FILES { break; }
      return Err(format!("could not enumerate Windows process tree (Windows error {error})"));
    }
    children.entry(entry.th32ParentProcessID).or_default().push(entry.th32ProcessID);
    found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
  }
  let mut pending = vec![(pid, created)];
  let mut visited = HashSet::from([pid]);
  let mut captured = vec![(pid, root)];
  while let Some((parent, parent_created)) = pending.pop() {
    for id in children.remove(&parent).unwrap_or_default() {
      if !visited.insert(id) { continue; }
      let Some((process, created)) = observe_windows_process(id)? else { continue; };
      if created < parent_created { continue; }
      captured.push((id, process));
      pending.push((id, created));
    }
  }
  Ok(captured)
}

#[cfg(windows)]
fn verify_windows_tree_stopped(processes: &[(u32, std::os::windows::io::OwnedHandle)],
  status: std::process::ExitStatus) -> Result<(), String> {
  use std::os::windows::io::AsRawHandle;
  use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
  use windows_sys::Win32::System::Threading::WaitForSingleObject;

  let started = std::time::Instant::now();
  for (pid, process) in processes {
    let remaining = std::time::Duration::from_secs(2).saturating_sub(started.elapsed());
    let timeout = remaining.as_millis().try_into().map_err(|_| "Windows process stop wait overflow")?;
    match unsafe { WaitForSingleObject(process.as_raw_handle(), timeout) } {
      WAIT_OBJECT_0 => {}
      WAIT_TIMEOUT => return Err(format!("Windows process {pid} survived tree stop (taskkill status {:?})", status.code())),
      result => return Err(format!("could not verify stopped Windows process {pid}: wait result {result}, {}", std::io::Error::last_os_error())),
    }
  }
  Ok(())
}

#[cfg(windows)]
fn kill_tree(pid: u32) -> Result<(), String> {
  kill_tree_with(pid, run_taskkill, |pid| process_gone(pid, ROOT_EXIT_GRACE_MS))
}

#[cfg(windows)]
fn run_taskkill(pid: u32) -> Result<Option<i32>, String> {
  use std::os::windows::process::CommandExt;
  // The whole tree is captured BEFORE the kill, so a member that ends by itself, or is reparented,
  // is still accounted for afterwards: Stop means every one of them stopped, not that taskkill said so.
  let processes = windows_process_tree(pid)?;
  if processes.is_empty() { return Ok(None); }
  let status = std::process::Command::new("taskkill")
    .args(["/PID", &pid.to_string(), "/T", "/F"])
    .creation_flags(0x0800_0000)
    .status()
    .map_err(|error| error.to_string())?;
  verify_windows_tree_stopped(&processes, status)?;
  if !status.success() { log::debug!("taskkill status {:?}; every captured process termination was verified", status.code()); }
  Ok(status.code())
}

/// Stopping succeeded when the process we were asked to stop is gone. `taskkill`'s exit code is
/// not that answer: it follows the last member it tried, and a member that ends by itself between
/// its snapshot and its kill (a worker that exits when its child is killed, the yt-dlp shape this
/// exists for) fails that attempt although the tree is gone. The same run can print "could not be
/// terminated" and still exit 0. So a code that is neither success nor "not found" is a failure
/// only while the root still runs, or when that cannot be told.
#[cfg(windows)]
fn kill_tree_with(
  pid: u32,
  taskkill: impl FnOnce(u32) -> Result<Option<i32>, String>,
  gone: impl FnOnce(u32) -> Option<bool>,
) -> Result<(), String> {
  match taskkill(pid)? {
    // 128 = "process not found": it already exited, which is the state we wanted.
    Some(0) | Some(128) | None => Ok(()),
    Some(code) => match gone(pid) {
      Some(true) => Ok(()),
      _ => Err(format!("taskkill exited with {code}")),
    },
  }
}

/// `Some(true)` once nothing runs under this id (it never did, or it finished exiting within
/// `grace_ms`), `Some(false)` while it still runs, `None` when that cannot be told.
#[cfg(windows)]
fn process_gone(pid: u32, grace_ms: u32) -> Option<bool> {
  use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
  use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT};
  use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
  let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
  if handle.is_null() {
    // An id nothing runs under answers "the parameter is incorrect"; any other refusal (access
    // denied, say) says nothing about whether the process is gone.
    return (std::io::Error::last_os_error().raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32)).then_some(true);
  }
  let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
  match unsafe { WaitForSingleObject(handle.as_raw_handle(), grace_ms) } {
    WAIT_OBJECT_0 => Some(true),
    WAIT_TIMEOUT => Some(false),
    _ => None,
  }
}

#[cfg(not(windows))]
fn kill_tree(pid: u32) -> Result<(), String> {
  // Depth-first: descendants before the parent, so killing the parent can't
  // reparent grandchildren out of reach before we get to them.
  for child in child_pids(pid) {
    let _ = kill_tree(child);
  }
  let _ = std::process::Command::new("kill")
    .args(["-9", &pid.to_string()])
    .status();
  Ok(())
}

#[cfg(not(windows))]
fn child_pids(pid: u32) -> Vec<u32> {
  std::process::Command::new("pgrep")
    .args(["-P", &pid.to_string()])
    .output()
    .ok()
    .map(|out| {
      String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| line.trim().parse().ok())
        .collect()
    })
    .unwrap_or_default()
}

/// What an available update looks like to the UI. `None` from the check means
/// "already current" — not an error.
#[derive(serde::Serialize)]
pub struct UpdateInfo {
  version: String,
  current_version: String,
  notes: String,
  date: String,
}

#[cfg(desktop)]
fn update_error(stage: &str, error: tauri_plugin_updater::Error) -> String {
  let error = match error {
    tauri_plugin_updater::Error::Reqwest(error) => {
      tauri_plugin_updater::Error::Reqwest(error.without_url())
    }
    error => error,
  };
  let mut detail = error.to_string();
  let mut source = std::error::Error::source(&error);
  while let Some(cause) = source {
    let message = cause.to_string();
    if !detail.ends_with(&message) {
      detail.push_str(": ");
      detail.push_str(&message);
    }
    source = cause.source();
  }
  format!("{stage}: {detail}")
}

#[cfg(desktop)]
async fn retry_update_request<T, Request, Pending>(
  mut request: Request,
) -> Result<T, tauri_plugin_updater::Error>
where
  Request: FnMut() -> Pending,
  Pending: std::future::Future<Output = Result<T, tauri_plugin_updater::Error>>,
{
  let mut retries = 0;
  loop {
    let result = request().await;
    let retryable = match &result {
      Err(tauri_plugin_updater::Error::Reqwest(error)) => {
        error.is_decode() || error.is_timeout() || error.is_connect() || error.is_body()
      }
      Err(
        tauri_plugin_updater::Error::Serialization(_) | tauri_plugin_updater::Error::ReleaseNotFound,
      ) => true,
      _ => false,
    };
    if !retryable || retries == 2 {
      return result;
    }
    retries += 1;
    tokio::time::sleep(std::time::Duration::from_millis(250 * retries)).await;
  }
}

/// What the updater runs just before it starts the installer. On Windows the plugin ends the process with
/// `std::process::exit(0)` inside `Update::install`, so nothing written after `install` ever runs and no exit event
/// fires: the mark that says "this exit is an update restart" has to be written here, or the next launch records the
/// update as a crash (UJ-001).
#[cfg(desktop)]
fn update_exit_hook(
  health: Option<std::sync::Arc<runtime_health::RuntimeHealth>>,
) -> impl Fn() + Send + Sync + 'static {
  move || {
    if let Some(health) = &health {
      health.mark_exit(runtime_health::CleanExit::UpdateRestart);
    }
  }
}

/// The one place that asks the update feed. The testers' app never does (`build_profile::Profile::takes_updates`): to the
/// page it is always up to date.
#[cfg(desktop)]
async fn available_update(app: &tauri::AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
  use tauri::Manager;
  use tauri_plugin_updater::UpdaterExt;
  if !build_profile_of(app).takes_updates() {
    return Ok(None);
  }
  let health = app
    .try_state::<std::sync::Arc<runtime_health::RuntimeHealth>>()
    .map(|state| state.inner().clone());
  let updater = app
    .updater_builder()
    .on_before_exit(update_exit_hook(health))
    .configure_client(|client| {
      client
        .connect_timeout(std::time::Duration::from_secs(15))
        .read_timeout(std::time::Duration::from_secs(30))
    })
    .build()
    .map_err(|error| update_error("Could not prepare the updater", error))?;
  retry_update_request(|| updater.check())
    .await
    .map_err(|error| update_error("Could not read update information. Please retry", error))
}

/// Ask the update endpoint whether a newer signed build exists. Never throws on a
/// network failure — being offline is not an error worth interrupting anyone for.
#[cfg(desktop)]
#[tauri::command]
async fn check_for_update(app: tauri::AppHandle) -> Result<Option<UpdateInfo>, String> {
  match available_update(&app).await {
    Ok(Some(update)) => Ok(Some(UpdateInfo {
      version: update.version.clone(),
      current_version: update.current_version.clone(),
      notes: update.body.clone().unwrap_or_default(),
      date: update.date.map(|d| d.to_string()).unwrap_or_default(),
    })),
    Ok(None) => Ok(None),
    Err(e) => Err(e.to_string()),
  }
}

/// The update `download_update` fetched and verified, held until the page's exit guard has
/// closed the project and calls `install_update`.
#[cfg(desktop)]
#[derive(Default)]
struct StagedUpdate(std::sync::Mutex<Option<(tauri_plugin_updater::Update, Vec<u8>)>>);

/// Download and verify the update without installing it. Re-checks rather than holding the
/// Update handle from app start, so the install is whatever is CURRENT when the user consents.
#[cfg(desktop)]
#[tauri::command]
async fn download_update(
  app: tauri::AppHandle,
  staged: tauri::State<'_, StagedUpdate>,
) -> Result<String, String> {
  use std::sync::atomic::{AtomicU64, Ordering};

  let update = available_update(&app)
    .await?
    .ok_or_else(|| "no update available".to_string())?;
  let received = AtomicU64::new(0);
  let bytes = retry_update_request(|| {
    received.store(0, Ordering::Relaxed);
    update.download(
      |chunk, _total| {
        received.fetch_add(chunk as u64, Ordering::Relaxed);
      },
      || {},
    )
  })
  .await
  .map_err(|error| {
    update_error(
      &format!(
        "Could not download and verify the update (received {} bytes)",
        received.load(Ordering::Relaxed)
      ),
      error,
    )
  })?;
  let version = update.version.clone();
  *staged.0.lock().map_err(|e| e.to_string())? = Some((update, bytes));
  Ok(version)
}

/// Install the staged update and relaunch (on Windows the installer ends this process).
#[cfg(desktop)]
#[tauri::command]
fn install_update(app: tauri::AppHandle, staged: tauri::State<'_, StagedUpdate>) -> Result<(), String> {
  let (update, bytes) = staged
    .0
    .lock()
    .map_err(|e| e.to_string())?
    .take()
    .ok_or_else(|| "the update has not been downloaded".to_string())?;
  update.install(bytes).map_err(|e| e.to_string())?;
  runtime_health::mark_exit(&app, runtime_health::CleanExit::UpdateRestart);
  app.restart();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  // The very first thing: the clock the launch marker's start-up timing is measured on.
  #[cfg(desktop)]
  startup::mark_process_start();
  // Before anything can spawn: every sidecar inherits this limit (UJ-020).
  let open_files = fdlimit::raise();
  // Before anything is built from it: a test build runs under an identity of its own (build_profile.rs).
  let (context, profile) = app_context();
  let builder = tauri::Builder::default();

  // MUST be the first plugin registered, and must come before deep-link: it is what makes a
  // second launch hand its argv to the running app instead of starting a rival instance.
  //
  // Who forwards the link depends on the plugin version. In the locked 2.4.4, `init()` wraps this closure
  // and, with the `deep-link` feature, forwards the URL BEFORE calling it, so the call below sends it a
  // second time and a running app gets every link twice. It stays because an older plugin forwarded only
  // from its default callback, which this closure replaces (the app raised and the URL was dropped). The
  // page ignores a link it has already handled (AuthProvider), so either behaviour is correct.
  #[cfg(desktop)]
  let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
    use tauri::Manager;
    if let Some(deep_link) = app.try_state::<tauri_plugin_deep_link::DeepLink<tauri::Wry>>() {
      deep_link.handle_cli_arguments(argv.iter());
    }
    raise_window::raise_main(app);
  }));

  let builder = builder
    // Release builds log too: a beta tester whose MCP server or export dies at boot has no
    // console to read, and "it just didn't work" is the only report we would otherwise get.
    // Registered here, first after single-instance, and not in `setup` below: Tauri sets plugins up
    // in the order they are registered, all of them before `setup` runs, so whatever a plugin logs
    // while it starts (the export journal: its recovery and its sweep of unused render folders) was
    // lost while this was registered in `setup`.
    .plugin(
      tauri_plugin_log::Builder::default()
        .level(log::LevelFilter::Info)
        .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
        .max_file_size(2_000_000)
        .build(),
    )
    // The page learns whether this is the shipped app before any of its scripts run.
    .plugin(build_profile::plugin(profile))
    .plugin(tauri_plugin_shell::init())
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_deep_link::init());

  #[cfg(target_os = "macos")]
  let builder = builder.plugin(macos_quit::plugin()).plugin(raise_window::plugin());

  let guard = std::sync::Arc::new(reload_guard::GuardState::default());
  #[cfg(target_os = "macos")]
  let builder = {
    let state = guard.clone();
    builder.on_web_content_process_terminate(move |webview| {
      reload_guard::on_web_content_terminated(&state, webview)
    })
  };
  let builder = builder.plugin(reload_guard::plugin(guard));

  #[cfg(desktop)]
  let builder = builder
    .plugin(tauri_plugin_updater::Builder::new().build())
    // After the shell plugin: its jobs run the shell's sidecars.
    .plugin(jobs::plugin())
    .plugin(runtime_health::plugin())
    // The page's own sidecar runs (every tool's ffmpeg/ffprobe/whisper/yt-dlp/browser).
    .plugin(sidecar_run::plugin())
    .manage(StagedUpdate::default())
    .manage(sign_in_return::Door::default())
    .invoke_handler(tauri::generate_handler![
      trash_path,
      kill_process_tree,
      commit_file,
      remove_file,
      allow_preview_path,
      probe_media_file,
      read_file_head,
      read_file_range,
      paths_exist,
      jobs::file_record,
      host_platform,
      check_for_update,
      download_update,
      install_update,
      open_install_link,
      open_community_link,
      billing_links::open_billing_link,
      device::device_hash,
      reveal_mcp_bundle,
      open_desktop_auth,
      data_folder,
      store_refresh_token,
      load_refresh_token,
      clear_refresh_token,
      jobs::jobs_submit,
      jobs::jobs_submit_sequence,
      jobs::jobs_kill,
      jobs::jobs_list,
      jobs::jobs_commit,
      jobs::jobs_forget,
      jobs::jobs_launch_id,
      jobs::jobs_export_protocol,
      jobs::jobs_export_resources,
      jobs::processor_name,
      jobs::jobs_prepare_export,
      jobs::jobs_stage_render_scratch,
      jobs::jobs_verify_export,
      jobs::jobs_publish_export,
      jobs::jobs_cancel_export,
      jobs::jobs_export_intents,
      jobs::jobs_claim_export_name,
      jobs::jobs_release_export_name,
      jobs::jobs_fail_export,
      jobs::jobs_complete_export,
      jobs::jobs_export_told,
      jobs::jobs_copy_export,
      runtime_health::runtime_health_begin,
      runtime_health::runtime_health_status,
      runtime_health::runtime_health_update,
      runtime_health::runtime_health_ack,
      runtime_health::runtime_health_cause,
      startup::process_age_ms,
      reload_guard::qa_renderer_process,
      sidecar_run::sidecar_run,
      sidecar_run::sidecar_kill,
      mcp::mcp_start,
      mcp::mcp_stop,
      mcp::mcp_status,
      mcp::mcp_port_holder,
      mcp::mcp_reply,
      mcp::mcp_progress,
      mcp::mcp_set_instructions
    ]);

  #[cfg(not(desktop))]
  let builder = builder.invoke_handler(tauri::generate_handler![
    trash_path,
    kill_process_tree,
    commit_file,
    remove_file,
    allow_preview_path,
    probe_media_file,
    read_file_head,
    read_file_range,
    paths_exist,
    host_platform,
    data_folder
  ]);

  builder
    .setup(move |app| {
      match open_files {
        Ok(Some((was, now))) => log::info!("open-file limit raised from {was} to {now}"),
        Ok(None) => {}
        Err(e) => log::warn!("open-file limit could not be raised: {e}"),
      }
      #[cfg(desktop)]
      migrate_data_folder(app.handle());
      #[cfg(desktop)]
      runtime_health::initialize(app.handle());
      #[cfg(desktop)]
      if cfg!(target_os = "macos") {
        install_macos_menu(app.handle())?;
      }
      // macOS registers the scheme from tauri.conf.json at BUILD time; Linux/Windows only pick
      // it up once the app is installed unless we force it here too — otherwise the desktop-auth
      // deep link works in a packaged build but silently does nothing in dev on those platforms.
      // A test build's config names the dev link in place of the shipped scheme (build_profile.rs),
      // so it registers that or a lane's own scheme, never the installed app's link.
      #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
      {
        use tauri_plugin_deep_link::DeepLinkExt;
        app.deep_link().register_all()?;
      }
      // A sign-in that comes back as the app's link is over for the door too (sign_in_return.rs).
      #[cfg(desktop)]
      {
        use tauri::Manager;
        use tauri_plugin_deep_link::DeepLinkExt;
        let running = app.handle().clone();
        app.deep_link().on_open_url(move |event| {
          for link in event.urls() {
            running.state::<sign_in_return::Door>().came_by_link(link.as_str());
          }
        });
      }
      mcp::init(app.handle());
      Ok(())
    })
    .run(context)
    .expect("error while running tauri application");
}

/// The profile this process runs with (build_profile.rs), set once from the config the app runs with.
static PROFILE: std::sync::OnceLock<build_profile::Profile> = std::sync::OnceLock::new();

/// The context the app runs with: the one it was compiled with, made a test build's unless this is a production build
/// of the shipped app (build_profile.rs `isolate`), before the app is built from it. Every place Tauri and its plugins
/// derive from the identifier (the folders, the web view's data folder, the single-instance lock) comes from this.
fn app_context() -> (tauri::Context<tauri::Wry>, &'static build_profile::Profile) {
  let mut context = compiled_context();
  let profile = build_profile::isolate(context.config_mut(), build_profile::PRODUCTION_BUILD);
  (context, PROFILE.get_or_init(|| profile))
}

/// The context exactly as compiled from tauri.conf.json (and TAURI_CONFIG, which the lanes build with).
fn compiled_context() -> tauri::Context<tauri::Wry> {
  tauri::generate_context!()
}

/// The only URLs the webview may hand to the OS. Prefixes, not schemes: `vscode:` alone would
/// let any vscode command through, and a bare host match on cursor.com would allow any page.
#[cfg(desktop)]
const INSTALL_LINK_PREFIXES: &[&str] = &[
  "https://cursor.com/en/install-mcp?",
  "vscode:mcp/install?",
  "vscode-insiders:mcp/install?",
];

#[cfg(desktop)]
fn is_install_link(url: &str) -> bool {
  INSTALL_LINK_PREFIXES.iter().any(|p| url.starts_with(p))
}

/// Hand an MCP install link to the OS so the target editor registers the server itself.
///
/// Deliberately a command of ours calling the shell plugin's RUST api, not the plugin's own
/// command: `Shell::open` passes no scope, so the frontend gains no `shell:allow-open`
/// capability and cannot open anything `is_install_link` did not approve.
#[cfg(desktop)]
#[tauri::command]
fn open_install_link(app: tauri::AppHandle, url: String) -> Result<(), String> {
  if !is_install_link(&url) {
    return Err("refused: not an MCP install link".to_string());
  }
  #[allow(deprecated)]
  {
    use tauri_plugin_shell::ShellExt;
    app.shell().open(url, None).map_err(|e| e.to_string())
  }
}

/// The ArtDaddy Discord, and nothing else. Two forms because they do different jobs: the invite
/// is what someone who is not a member yet needs, while the channels URL jumps an existing member
/// straight into the server. Prefixes, so the invite code can be reissued without a rebuild, and
/// the same reasoning as `is_install_link`: a bare `discord.com` host match would allow any page
/// on it, including someone else's server.
#[cfg(desktop)]
const COMMUNITY_LINK_PREFIXES: &[&str] = &[
  "https://discord.gg/",
  "https://discord.com/channels/1550040801680302192",
];

#[cfg(desktop)]
fn is_community_link(url: &str) -> bool {
  COMMUNITY_LINK_PREFIXES.iter().any(|p| url.starts_with(p))
}

#[cfg(desktop)]
#[tauri::command]
fn open_community_link(app: tauri::AppHandle, url: String) -> Result<(), String> {
  if !is_community_link(&url) {
    return Err("refused: not the community link".to_string());
  }
  #[allow(deprecated)]
  {
    use tauri_plugin_shell::ShellExt;
    app.shell().open(url, None).map_err(|e| e.to_string())
  }
}

/// The real OS and CPU, which the webview cannot tell us: its user-agent reports an Intel Mac on
/// Apple Silicon, and that distinction decides which native sidecar build is running — exactly the
/// thing we need to know when transcription or export dies on one machine and not another.
#[tauri::command]
fn host_platform() -> (String, String) {
  (
    std::env::consts::OS.to_string(),
    std::env::consts::ARCH.to_string(),
  )
}

/// The one page the desktop-auth flow is ever allowed to open: Clerk cannot run inside this
/// webview at all (wrong origin for a `pk_live_` key), so sign-in happens in the SYSTEM browser
/// on the real, verified domain instead, and hands a one-time code back via the `artdaddy://`
/// deep link. A prefix match, not a bare host check, for the same reason as the MCP links above.
/// A test build opens only its own sign-in page, on this computer, and takes its code back on its
/// own link (build_profile.rs `may_open_sign_in_page`, art-daddy/backlog#465).
///
/// On Windows and Linux the page is also told where the app waits for the code on this computer
/// (sign_in_return.rs), which spares the person the browser's question about the link. macOS keeps
/// the link alone: there the system brings the app forward with it, and an app that brings itself
/// forward may be left behind the browser.
#[cfg(desktop)]
#[tauri::command]
fn open_desktop_auth(
  app: tauri::AppHandle,
  door: tauri::State<'_, sign_in_return::Door>,
  url: String,
) -> Result<(), String> {
  let profile = build_profile_of(&app);
  if !profile.may_open_sign_in_page(&url) {
    return Err("refused: not the desktop-auth URL".to_string());
  }
  let url = if cfg!(target_os = "macos") {
    url
  } else {
    let running = app.clone();
    door.address_for(&url, profile.sign_in_link(), move |link| take_sign_in(&running, link))
  };
  let opened = open_sign_in_page(&app, profile, url);
  if opened.is_err() {
    door.close();
  }
  opened
}

/// A sign-in that came back through the app's own door goes where one that came back as a link goes:
/// the page gets the deep-link plugin's own event, and the one judge there decides
/// (src/api/desktopAuth.ts). Then the app comes forward, as the system does for a link.
#[cfg(desktop)]
fn take_sign_in(app: &tauri::AppHandle, link: String) {
  use tauri::{Emitter, Manager};
  if let Err(e) = app.emit("deep-link://new-url", vec![link]) {
    log::warn!("[sign-in] the page could not be told: {e}");
  }
  if let Some(window) = app.webview_windows().values().next() {
    // A minimized window takes no focus.
    let _ = window.unminimize();
    let _ = window.set_focus();
  }
}

#[cfg(desktop)]
fn open_sign_in_page(app: &tauri::AppHandle, profile: &build_profile::Profile, url: String) -> Result<(), String> {
  if !profile.is_production() {
    if let Some(file) = std::env::var_os(build_profile::TEST_SIGN_IN_PAGE_FILE) {
      return std::fs::write(file, &url).map_err(|e| e.to_string());
    }
  }
  #[allow(deprecated)]
  {
    use tauri_plugin_shell::ShellExt;
    app.shell().open(url, None).map_err(|e| e.to_string())
  }
}

/// Where the desktop-auth refresh token lives: the OS's own secure credential store (macOS
/// Keychain / Windows Credential Manager / Linux Secret Service), under this build's service
/// (build_profile.rs: the shipped app's only in a production build). On Linux with no Secret
/// Service at all, a file only the user can read instead (token_store.rs).
#[cfg(desktop)]
const KEYCHAIN_ACCOUNT: &str = "desktop-auth-refresh-token";

#[cfg(all(desktop, test))]
fn store_refresh_token_at(service: &str, account: &str, token: &str) -> Result<(), String> {
  use token_store::Vault;
  token_store::KeyringVault { service, account }.store(token)
}

#[cfg(all(desktop, test))]
fn load_refresh_token_at(service: &str, account: &str) -> Option<String> {
  use token_store::Vault;
  token_store::KeyringVault { service, account }.load().ok().flatten()
}

#[cfg(all(desktop, test))]
fn clear_refresh_token_at(service: &str, account: &str) -> Result<(), String> {
  use token_store::Vault;
  token_store::KeyringVault { service, account }.clear()
}

/// The OS credential store when the OS has one (the Linux store finds out once per process), and
/// on Linux the private file the session falls back to without one. Both are this build's own
/// (build_profile.rs): a test build never reads, replaces or clears the shipped app's sign-in.
#[cfg(desktop)]
fn token_vaults(
  app: &tauri::AppHandle,
) -> (Option<token_store::KeyringVault<'static>>, Option<token_store::FileVault>) {
  let profile = build_profile_of(app);
  #[cfg(target_os = "linux")]
  let config = {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|dir| profile.token_folder(dir))
  };
  #[cfg(not(target_os = "linux"))]
  let config = None;
  token_vaults_at(&profile.keychain_service, KEYCHAIN_ACCOUNT, config)
}

#[cfg(desktop)]
fn token_vaults_at<'a>(
  service: &'a str,
  account: &'a str,
  config_dir: Option<std::path::PathBuf>,
) -> (Option<token_store::KeyringVault<'a>>, Option<token_store::FileVault>) {
  let keyring = keyring::Entry::store_status()
    .is_ok()
    .then_some(token_store::KeyringVault { service, account });
  let file = config_dir.map(|dir| token_store::FileVault { path: dir.join("auth").join("refresh-token") });
  (keyring, file)
}

#[cfg(desktop)]
fn as_vault<V: token_store::Vault>(v: &Option<V>) -> Option<&dyn token_store::Vault> {
  v.as_ref().map(|v| v as &dyn token_store::Vault)
}

#[cfg(desktop)]
#[tauri::command]
fn store_refresh_token(app: tauri::AppHandle, token: String) -> Result<(), String> {
  let (keyring, file) = token_vaults(&app);
  token_store::store(as_vault(&keyring), as_vault(&file), &token)
}

/// `None` covers BOTH "never signed in" and "the OS has no entry" identically — callers must
/// treat either as "no session", not as an error worth surfacing.
#[cfg(desktop)]
#[tauri::command]
fn load_refresh_token(app: tauri::AppHandle) -> Option<String> {
  let (keyring, file) = token_vaults(&app);
  token_store::load(as_vault(&keyring), as_vault(&file))
}

/// Idempotent: signing out (or a rejected/rotated token) clears the entry even if none exists.
#[cfg(desktop)]
#[tauri::command]
fn clear_refresh_token(app: tauri::AppHandle) -> Result<(), String> {
  let (keyring, file) = token_vaults(&app);
  token_store::clear(as_vault(&keyring), as_vault(&file))
}

/// Where Claude Desktop lives, or None when it is not installed.
///
/// This is the difference between "we handed the OS a path" and "the user got a connector".
/// Opening the bundle when Claude is absent does nothing visible on Windows, so the UI has to
/// be able to ASK before it claims anything.
#[cfg(desktop)]
fn claude_desktop_path() -> Option<std::path::PathBuf> {
  #[cfg(target_os = "windows")]
  {
    // The classic per-user installer.
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
      let exe = std::path::Path::new(&local)
        .join("AnthropicClaude")
        .join("claude.exe");
      if exe.exists() {
        return Some(exe);
      }
    }
    // ...and the Microsoft Store build, which lives under a VERSIONED WindowsApps folder that
    // cannot be globbed (listing that directory is denied) — so ask the package registry for the
    // root instead. Checking only the path above reported "Claude Desktop was not found" to
    // someone who had it installed and running.
    return msix_claude_exe();
  }
  #[cfg(target_os = "macos")]
  {
    for candidate in ["/Applications/Claude.app"] {
      let p = std::path::PathBuf::from(candidate);
      if p.exists() {
        return Some(p);
      }
    }
    // Also honour a per-user install.
    if let Some(home) = std::env::var_os("HOME") {
      let p = std::path::Path::new(&home).join("Applications/Claude.app");
      if p.exists() {
        return Some(p);
      }
    }
    return None;
  }
  #[cfg(not(any(target_os = "windows", target_os = "macos")))]
  {
    None
  }
}

/// The Store (MSIX) Claude's executable, via `reg.exe` — no registry crate, and no dependency on
/// a version number that changes with every update.
#[cfg(all(desktop, target_os = "windows"))]
fn msix_claude_exe() -> Option<std::path::PathBuf> {
  use std::os::windows::process::CommandExt;
  const PACKAGES: &str = r"HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages";
  const NO_WINDOW: u32 = 0x0800_0000; // CREATE_NO_WINDOW — never flash a console

  let reg = |args: &[&str]| -> Option<String> {
    let out = std::process::Command::new("reg.exe")
      .args(args)
      .creation_flags(NO_WINDOW)
      .output()
      .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
  };

  let keys = reg(&["query", PACKAGES, "/f", "Claude_*", "/k"])?;
  // Several versions can be registered at once; take whichever actually has the exe on disk.
  for key in claude_package_keys(&keys) {
    let Some(values) = reg(&["query", key, "/v", "PackageRootFolder"]) else {
      continue;
    };
    let Some(root) = package_root_folder(&values) else {
      continue;
    };
    let exe = std::path::Path::new(root).join("app").join("Claude.exe");
    if exe.exists() {
      return Some(exe);
    }
  }
  None
}

/// Package keys from `reg query ... /f Claude_* /k` output, skipping the blank lines and the
/// "End of search:" footer it also prints.
#[cfg(all(desktop, target_os = "windows"))]
fn claude_package_keys(out: &str) -> impl Iterator<Item = &str> {
  out
    .lines()
    .map(str::trim)
    .filter(|l| l.starts_with("HKEY_") && l.contains(r"\Claude_"))
}

/// The path out of a `reg query ... /v PackageRootFolder` line. The value can contain spaces
/// ("C:\Program Files\..."), so it is everything after the type, not a whitespace split.
#[cfg(all(desktop, target_os = "windows"))]
fn package_root_folder(out: &str) -> Option<&str> {
  out
    .lines()
    .find(|l| l.contains("PackageRootFolder"))
    .and_then(|l| l.split_once("REG_SZ"))
    .map(|(_, v)| v.trim())
    .filter(|v| !v.is_empty())
}

#[cfg(all(test, desktop, target_os = "windows"))]
mod claude_msix_tests {
  use super::{claude_package_keys, package_root_folder};

  // Captured verbatim from reg.exe on a machine with the Store build installed — a fixture we
  // invent could just encode our own misreading of the format.
  const KEYS: &str = "\r\nHKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\Claude_1.37937.3.0_x64__pzs8sxrjxfjjc\r\n\r\nEnd of search: 1 match(es) found.\r\n";
  const VALUES: &str = "\r\nHKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\Claude_1.37937.3.0_x64__pzs8sxrjxfjjc\r\n    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\Claude_1.37937.3.0_x64__pzs8sxrjxfjjc\r\n\r\n";

  #[test]
  fn finds_the_package_key_and_ignores_the_footer() {
    let keys: Vec<&str> = claude_package_keys(KEYS).collect();
    assert_eq!(keys.len(), 1, "the 'End of search' footer must not be treated as a key");
    assert!(keys[0].ends_with("Claude_1.37937.3.0_x64__pzs8sxrjxfjjc"));
  }

  #[test]
  fn a_value_line_naming_the_package_is_not_a_key() {
    // VALUES holds a key line AND a value line whose PATH also contains "\Claude_". Matching on
    // the package name alone would yield two "keys" and send a reg query at a value.
    let keys: Vec<&str> = claude_package_keys(VALUES).collect();
    assert_eq!(keys.len(), 1, "only the HKEY_ line is a key");
    assert!(keys[0].starts_with("HKEY_"));
  }

  #[test]
  fn reads_a_root_path_that_contains_spaces() {
    // The whole point: "Program Files" has a space, so a whitespace split loses the path.
    assert_eq!(
      package_root_folder(VALUES),
      Some(r"C:\Program Files\WindowsApps\Claude_1.37937.3.0_x64__pzs8sxrjxfjjc")
    );
  }

  #[test]
  fn refuses_output_that_names_no_package() {
    assert_eq!(claude_package_keys("\r\nEnd of search: 0 match(es) found.\r\n").count(), 0);
    assert_eq!(package_root_folder("ERROR: The system was unable to find the specified registry key"), None);
  }
}

/// Put the bundled `.mcpb` somewhere the user can reach and show it to them.
///
/// It used to hand the file straight to Claude Desktop and report success the moment `spawn`
/// returned. That is not evidence of anything: with Claude already running the argument was
/// silently dropped (the window just came forward), and against the Store build Claude opened
/// and immediately exited. Both looked like success in the UI and installed nothing.
///
/// Revealing the file works on every install type, running or not, and the one manual step
/// that follows is honest about what the user still has to do.
#[cfg(desktop)]
#[tauri::command]
fn reveal_mcp_bundle(app: tauri::AppHandle) -> Result<String, String> {
  use tauri::Manager;

  let bundle = app
    .path()
    .resolve("resources/artdaddy.mcpb", tauri::path::BaseDirectory::Resource)
    .map_err(|e| format!("could not locate the connector bundle: {e}"))?;
  if !bundle.exists() {
    return Err(format!(
      "the connector bundle is missing from this build ({})",
      bundle.display()
    ));
  }

  // Downloads is where a user expects to find something they were just handed; the resource
  // lives inside the install directory, which is awkward to browse and may be read-only.
  let dest = app
    .path()
    .download_dir()
    .ok()
    .map(|d| d.join("artdaddy.mcpb"))
    .unwrap_or_else(|| std::env::temp_dir().join("artdaddy.mcpb"));
  std::fs::copy(&bundle, &dest).map_err(|e| format!("could not save the connector: {e}"))?;

  reveal_in_file_manager(&dest);
  // Not a refusal: the file is saved and shown either way. Saying so up front is kinder than
  // letting someone hunt through Claude's settings for an app they have not installed.
  let Some(_claude) = claude_desktop_path() else {
    return Ok(format!("{} (Claude Desktop was not found on this machine)", dest.display()));
  };

  #[cfg(target_os = "macos")]
  {
    // `open -a <app> <file>` is the documented way to force a handler, and macOS delivers the
    // file to an app that is ALREADY running. Windows has no equivalent: there is no `.mcpb`
    // association to shell out to (verified: HKCR, UserChoice and `assoc` all have none), and
    // exec'ing the packaged exe directly is what opened Claude and immediately closed it.
    let _ = std::process::Command::new("open")
      .arg("-a")
      .arg(&_claude)
      .arg(&dest)
      .spawn();
    return Ok(format!(
      "{} - Claude should show an install dialog. If it does not: Settings > Extensions > Install Extension.",
      dest.display()
    ));
  }
  #[cfg(not(target_os = "macos"))]
  Ok(dest.to_string_lossy().into_owned())
}

/// Best-effort: the path is returned to the UI either way, so a file manager that refuses to
/// open must not turn into a failed install.
#[cfg(desktop)]
fn reveal_in_file_manager(path: &std::path::Path) {
  #[cfg(target_os = "windows")]
  {
    use std::os::windows::process::CommandExt;
    const NO_WINDOW: u32 = 0x0800_0000;
    let _ = std::process::Command::new("explorer.exe")
      .arg(format!("/select,{}", path.display()))
      .creation_flags(NO_WINDOW)
      .spawn();
  }
  #[cfg(target_os = "macos")]
  {
    let _ = std::process::Command::new("open").arg("-R").arg(path).spawn();
  }
  #[cfg(not(any(target_os = "windows", target_os = "macos")))]
  {
    if let Some(dir) = path.parent() {
      let _ = std::process::Command::new("xdg-open").arg(dir).spawn();
    }
  }
}

/// This build's places (build_profile.rs): the shipped app's data folder and saved sign-in only in
/// a production build, a test build's own otherwise. Kept for the process: its identifier and the
/// way it was compiled cannot change while it runs. `app_context` sets it before the app exists;
/// the config's identifier it would otherwise be worked out from is the same one.
fn build_profile_of<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> &'static build_profile::Profile {
  PROFILE.get_or_init(|| build_profile::resolve(&app.config().identifier, build_profile::PRODUCTION_BUILD))
}

/// The name of this build's data folder, which the page joins to the OS data folder
/// (src/tools/dataRoot.ts). The page cannot work it out by itself: whether this is the shipped
/// app is known only here.
#[tauri::command]
fn data_folder(app: tauri::AppHandle) -> &'static str {
  build_profile_of(&app).data_folder
}

/// Every project lives in `<appData>/<data folder>`, and that folder is named after the
/// app — so renaming the app would hide all of someone's work. This moves the old folder
/// into place before the webview exists, which is the only point where nothing can be
/// holding a path yet. Only the shipped app has old names: a test build moves nothing.
///
/// Deliberately re-checked on EVERY launch rather than recorded as done once: the guard is
/// "the new name is absent and an old one is present", so a rename that loses to a lock
/// (antivirus, a stale sidecar) just retries next launch instead of stranding the projects.
/// `rename` is atomic within a volume and both paths sit under the same one, so a failure
/// leaves the old folder fully intact rather than half-moved.
///
/// If BOTH names exist someone has already migrated and then restored an old folder by hand;
/// merging them could silently overwrite, so this leaves them alone and says so.
#[cfg(desktop)]
fn migrate_data_folder(app: &tauri::AppHandle) {
  use tauri::Manager;
  if let Ok(base) = app.path().data_dir() {
    migrate_data_folder_in(&base, build_profile_of(app));
  }
}

/// Split from the Tauri handle so it can be driven against a real directory in tests —
/// the thing worth proving is that the files arrive, not that the call was made.
#[cfg(desktop)]
fn migrate_data_folder_in(base: &std::path::Path, profile: &build_profile::Profile) {
  let folder = profile.data_folder;
  let current = base.join(folder);
  let stale: Vec<&&str> = profile
    .legacy_data_folders
    .iter()
    .filter(|n| base.join(n).is_dir())
    .collect();

  if current.exists() {
    for old in stale {
      log::warn!("project data exists under both {old} and {folder}; leaving {old} untouched");
    }
    return;
  }

  let Some(old) = stale.first() else { return };
  match std::fs::rename(base.join(old), &current) {
    Ok(()) => log::info!("moved project data from {old} to {folder}"),
    // Not fatal: the projects are still under the old name and the next launch retries.
    Err(e) => log::error!("could not move project data from {old} to {folder}: {e}"),
  }
}

/// The app draws its own File/Edit/View/Window/Help bar inside the window on every
/// platform, and macOS always renders a native bar too — Tauri's default duplicates
/// those exact labels with different contents. This shrinks the native bar to the one
/// item macOS insists on. The clipboard items live INSIDE it, unshown but present, so
/// Cmd+C/V/X still reach the webview (macOS routes them through menu accelerators).
#[cfg(desktop)]
fn install_macos_menu(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
  use tauri::menu::{AboutMetadata, Menu, PredefinedMenuItem, Submenu};

  let app_menu = Submenu::with_items(
    app,
    "ArtDaddy",
    true,
    &[
      &PredefinedMenuItem::about(app, Some("About ArtDaddy"), Some(AboutMetadata::default()))?,
      &PredefinedMenuItem::separator(app)?,
      &PredefinedMenuItem::undo(app, None)?,
      &PredefinedMenuItem::redo(app, None)?,
      &PredefinedMenuItem::cut(app, None)?,
      &PredefinedMenuItem::copy(app, None)?,
      &PredefinedMenuItem::paste(app, None)?,
      &PredefinedMenuItem::select_all(app, None)?,
      &PredefinedMenuItem::separator(app)?,
      &PredefinedMenuItem::hide(app, None)?,
      &PredefinedMenuItem::quit(app, None)?,
    ],
  )?;

  app.set_menu(Menu::with_items(app, &[&app_menu])?)?;
  Ok(())
}

#[cfg(test)]
mod tests {
  /// A library delete removes a file, never a folder put under its name with what it holds (art-daddy/backlog#824).
  #[test]
  fn a_file_only_removal_refuses_a_folder_and_keeps_what_it_holds() {
    let directory = tempfile::tempdir().unwrap();
    let folder = directory.path().join("media_0123456789ab.mp4");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join("take.mov"), b"someone's footage").unwrap();
    assert!(super::remove_path(&folder, true).is_err());
    assert_eq!(std::fs::read(folder.join("take.mov")).unwrap(), b"someone's footage");

    let file = directory.path().join("media_fed8e2fc7a8c.mp4");
    std::fs::write(&file, b"bytes").unwrap();
    super::remove_path(&file, true).unwrap();
    assert!(!file.exists());
    // Nothing under the name is success, as before.
    super::remove_path(&file, true).unwrap();
    // Without `file_only` a folder still goes with what it holds (an export's scratch).
    super::remove_path(&folder, false).unwrap();
    assert!(!folder.exists());
  }

  #[cfg(desktop)]
  mod updater {
    use super::super::{retry_update_request, update_error};
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    fn runtime() -> tokio::runtime::Runtime {
      let _ = rustls::crypto::ring::default_provider().install_default();
      tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
    }

    fn metadata_server(bodies: &[&str]) -> (String, std::thread::JoinHandle<()>) {
      response_server(
        "application/json",
        bodies.iter().map(|body| (body.to_string(), body.len())).collect(),
      )
    }

    fn response_server(
      content_type: &'static str,
      bodies: Vec<(String, usize)>,
    ) -> (String, std::thread::JoinHandle<()>) {
      let listener = TcpListener::bind("127.0.0.1:0").unwrap();
      let address = format!("http://{}/latest.json", listener.local_addr().unwrap());
      let server = std::thread::spawn(move || {
        for (body, declared_length) in bodies {
          let (mut stream, _) = listener.accept().unwrap();
          stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
          let mut reader = BufReader::new(&stream);
          loop {
            let mut line = String::new();
            assert!(reader.read_line(&mut line).unwrap() > 0);
            if line == "\r\n" { break; }
          }
          let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {declared_length}\r\nConnection: close\r\n\r\n{body}"
          );
          stream.write_all(response.as_bytes()).unwrap();
        }
      });
      (address, server)
    }

    #[test]
    fn malformed_http_responses_recover_to_the_actual_manifest() {
      runtime().block_on(async {
        let (address, server) = metadata_server(&[
          "<html>temporary gateway response</html>", "{", r#"{"version":"0.21.4"}"#,
        ]);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let manifest = retry_update_request(|| async {
          Ok(client.get(&address).send().await?.json::<serde_json::Value>().await?)
        }).await.unwrap();
        assert_eq!(manifest["version"], "0.21.4");
        server.join().unwrap();
      });
    }

    #[test]
    fn repeated_bad_responses_stop_and_a_later_request_can_recover() {
      runtime().block_on(async {
        let (address, server) = metadata_server(&[
          "not JSON", "not JSON", "not JSON", r#"{"version":"0.21.4"}"#,
        ]);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let request = || async {
          Ok(client.get(&address).send().await?.json::<serde_json::Value>().await?)
        };
        let error = retry_update_request(request).await.unwrap_err();
        let message = update_error("Could not read update information", error);
        assert!(message.contains("expected"), "{message}");
        assert!(!message.contains("127.0.0.1"), "{message}");
        let manifest = retry_update_request(request).await.unwrap();
        assert_eq!(manifest["version"], "0.21.4");
        server.join().unwrap();
      });
    }

    #[test]
    fn interrupted_binary_downloads_retry_without_including_partial_bytes() {
      runtime().block_on(async {
        let complete = "MZcomplete";
        let (address, server) = response_server("application/octet-stream", vec![
          ("MZpartial".into(), 64), (String::new(), 64), (complete.into(), complete.len()),
        ]);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let delivered = retry_update_request(|| async {
          let mut response = client.get(&address).send().await?;
          let mut bytes = Vec::new();
          while let Some(chunk) = response.chunk().await? { bytes.extend_from_slice(&chunk); }
          Ok(bytes)
        }).await.unwrap();
        assert_eq!(delivered, complete.as_bytes());
        server.join().unwrap();
      });
    }

    #[test]
    fn invalid_signatures_and_unsupported_targets_are_not_retried() {
      for error in [
        tauri_plugin_updater::Error::SignatureUtf8("invalid signature".into()),
        tauri_plugin_updater::Error::TargetNotFound("unsupported-platform".into()),
      ] {
        let mut error = Some(error);
        let result = runtime().block_on(retry_update_request::<(), _, _>(|| {
          std::future::ready(Err(error.take().expect("permanent errors must not be retried")))
        }));
        assert!(result.is_err());
      }
    }

    /// UJ-001: the person updates, the app restarts, and the next launch recorded a crash. On Windows the updater plugin
    /// starts the installer and ends the process with `std::process::exit(0)` INSIDE `Update::install` (nothing after it
    /// runs and no exit event fires), so a mark written after `install` never existed: the mark has to be written by the
    /// hook the plugin runs just before it. This is that hook, and what the next launch makes of what it left behind.
    #[test]
    fn the_hook_before_the_installer_leaves_an_update_restart_that_the_next_launch_reads() {
      use crate::runtime_health::{CleanExit, RuntimeHealth};
      let directory = tempfile::tempdir().unwrap();
      let path = directory.path().join("health.json");
      let health = std::sync::Arc::new(RuntimeHealth::open(path.clone(), "old".into(), "test".into()));
      let before_exit = super::super::update_exit_hook(Some(health.clone()));
      before_exit();
      // The process ends here: no `drop`, no exit event, nothing after the installer starts.
      std::mem::forget(health);
      // The same release on both sides: only a mark written by the old app, before its end, can explain it.
      let next = RuntimeHealth::open(path, "next".into(), "test".into());
      assert_eq!(next.status().previous_exit, Some(CleanExit::UpdateRestart));
      assert!(next.status().failures.is_empty(), "the update was recorded as {:?}", next.status().failures);
    }

    #[test]
    fn a_hook_with_no_health_record_to_write_to_is_harmless() {
      super::super::update_exit_hook(None)();
    }

    /// The hook only helps if the updater is built with it: read the one place the app builds its updater.
    #[test]
    fn the_updater_the_app_builds_runs_that_hook_before_the_installer() {
      let source = include_str!("lib.rs");
      let body = source
        .split("async fn available_update(")
        .nth(1)
        .and_then(|rest| rest.split("\n}\n").next())
        .expect("the function that builds the updater is still called available_update");
      assert!(
        body.contains(".on_before_exit(update_exit_hook("),
        "available_update must pass update_exit_hook to the updater builder"
      );
    }

    /// The testers' app asks no update feed: an update from it would put the shipped app in its place. The updater is
    /// built in one function of the whole desktop side, and that function leaves before building it in such a build.
    #[test]
    fn the_one_place_that_asks_the_update_feed_leaves_first_in_a_build_that_takes_no_updates() {
      let builder = concat!(".updater", "_builder()");
      let plain = concat!(".up", "dater()");
      let sources = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
      let mut asks = Vec::new();
      let mut folders = vec![sources];
      while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).unwrap() {
          let path = entry.unwrap().path();
          if path.is_dir() {
            folders.push(path);
          } else if path.extension().is_some_and(|e| e == "rs") {
            let text = std::fs::read_to_string(&path).unwrap();
            asks.extend((0..text.matches(builder).count() + text.matches(plain).count()).map(|_| path.clone()));
          }
        }
      }
      assert_eq!(asks.len(), 1, "the update feed is asked in {asks:?}");
      let source = include_str!("lib.rs").replace("\r\n", "\n");
      let body = source.split("async fn available_update(").nth(1).and_then(|rest| rest.split("\n}\n").next()).unwrap();
      let leaves = body.find("if !build_profile_of(app).takes_updates() {\n    return Ok(None);");
      let asks = body.find(builder).expect("available_update builds the updater");
      assert!(leaves.is_some_and(|at| at < asks), "available_update asks the feed in a build that takes no updates");
    }
  }

  #[cfg(windows)]
  use super::{kill_tree, kill_tree_with, process_gone, run_taskkill};
  use super::trash_path_owned;
  use crate::jobs;
  use std::fs;
  use std::path::PathBuf;
  use std::time::{SystemTime, UNIX_EPOCH};

  fn scratch(tag: &str) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().subsec_nanos();
    let mut p = std::env::temp_dir();
    p.push(format!("artdaddy_trash_test_{tag}_{nanos}"));
    p
  }

  /// What the preview may be opened to (UJ-027): only what exists, in the kind asked for, and
  /// never a whole drive.
  mod preview_grant {
    use super::super::preview_grant_check;
    use super::scratch;
    use std::path::Path;

    #[test]
    fn an_existing_file_and_an_existing_folder_may_be_opened() {
      let dir = scratch("grant_dir");
      std::fs::create_dir_all(dir.join("internals")).unwrap();
      let file = dir.join("C0001.MP4");
      std::fs::write(&file, b"x").unwrap();
      assert_eq!(preview_grant_check(&file, false), Ok(()));
      assert_eq!(preview_grant_check(&dir, true), Ok(()));
      // Forward slashes, as the page sends them on Windows too.
      let fwd = file.to_string_lossy().replace('\\', "/");
      assert_eq!(preview_grant_check(Path::new(&fwd), false), Ok(()));
      std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_wrong_kind_a_missing_path_or_a_relative_one_is_refused() {
      let dir = scratch("grant_kind");
      std::fs::create_dir_all(&dir).unwrap();
      let file = dir.join("a.mp4");
      std::fs::write(&file, b"x").unwrap();
      assert!(preview_grant_check(&file, true).is_err(), "a file opened as a folder");
      assert!(preview_grant_check(&dir, false).is_err(), "a folder opened as a file");
      assert!(preview_grant_check(&dir.join("gone.mp4"), false).is_err());
      assert!(preview_grant_check(Path::new("library/a.mp4"), false).is_err());
      std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_whole_drive_is_never_opened() {
      let root = if cfg!(windows) { Path::new("C:\\") } else { Path::new("/") };
      let err = preview_grant_check(root, true).expect_err("a root must be refused");
      assert!(err.contains("whole drive"), "{err}");
    }
  }

  mod read_head {
    use super::super::{read_head_blocking, read_range_blocking, HEAD_READ_LIMIT};
    use super::scratch;

    #[test]
    fn a_range_is_exactly_the_bytes_at_its_offset() {
      let p = scratch("range");
      let data: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
      std::fs::write(&p, &data).unwrap();
      assert_eq!(read_range_blocking(p.to_str().unwrap(), 4097, 14).unwrap(), data[4097..4111]);
      assert_eq!(read_range_blocking(p.to_str().unwrap(), 0, 8).unwrap(), data[..8]);
      std::fs::remove_file(&p).ok();
    }

    #[test]
    fn a_range_past_the_end_is_short_or_empty_never_an_error() {
      let p = scratch("range_end");
      std::fs::write(&p, b"GIF89a").unwrap();
      assert_eq!(read_range_blocking(p.to_str().unwrap(), 4, 100).unwrap(), b"9a");
      assert!(read_range_blocking(p.to_str().unwrap(), 50, 10).unwrap().is_empty());
      std::fs::remove_file(&p).ok();
    }

    #[test]
    fn a_range_never_returns_more_than_the_limit() {
      let p = scratch("range_big");
      std::fs::write(&p, vec![7u8; HEAD_READ_LIMIT + 4096]).unwrap();
      assert_eq!(read_range_blocking(p.to_str().unwrap(), 10, usize::MAX).unwrap().len(), HEAD_READ_LIMIT);
      std::fs::remove_file(&p).ok();
    }

    #[test]
    fn returns_exactly_the_first_bytes_asked_for() {
      let p = scratch("head");
      let data: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
      std::fs::write(&p, &data).unwrap();
      let head = read_head_blocking(p.to_str().unwrap(), 2048).unwrap();
      assert_eq!(head, data[..2048]);
      std::fs::remove_file(&p).ok();
    }

    #[test]
    fn a_short_file_is_returned_whole() {
      let p = scratch("short");
      std::fs::write(&p, b"GIF89a").unwrap();
      assert_eq!(read_head_blocking(p.to_str().unwrap(), 2048).unwrap(), b"GIF89a");
      std::fs::remove_file(&p).ok();
    }

    #[test]
    fn never_returns_more_than_the_limit() {
      let p = scratch("big");
      std::fs::write(&p, vec![7u8; HEAD_READ_LIMIT + 4096]).unwrap();
      assert_eq!(read_head_blocking(p.to_str().unwrap(), usize::MAX).unwrap().len(), HEAD_READ_LIMIT);
      std::fs::remove_file(&p).ok();
    }

    #[test]
    fn a_missing_file_is_an_error_naming_it() {
      let err = read_head_blocking("Z:/no/such/still.png", 2048).unwrap_err();
      assert!(err.contains("still.png"), "{err}");
    }
  }

  /// The page's one existence check (backlog#740): an answer per path, in the order asked.
  mod paths_exist {
    use super::super::paths_exist_blocking;
    use super::scratch;

    #[test]
    fn answers_each_path_in_the_order_asked() {
      let dir = scratch("exists");
      std::fs::create_dir_all(dir.join("Footage")).unwrap();
      let file = dir.join("C0001.MP4");
      std::fs::write(&file, b"x").unwrap();
      let as_text = |p: &std::path::Path| p.to_string_lossy().to_string();
      let fwd = as_text(&file).replace('\\', "/");
      let asked = vec![
        as_text(&dir.join("gone.mp4")),
        as_text(&file),
        as_text(&dir.join("Footage")),
        fwd,
        as_text(&file),
        String::new(),
      ];
      assert_eq!(
        paths_exist_blocking(&asked),
        vec![Some(false), Some(true), Some(true), Some(true), Some(true), Some(false)]
      );
      assert!(paths_exist_blocking(&[]).is_empty());
      std::fs::remove_dir_all(&dir).ok();
    }

    /// review-230 r3, finding 3: `Path::exists` said no when the filesystem could not answer, and a
    /// library behind a folder the app could not read was taken for no library at all.
    #[test]
    fn says_so_when_the_filesystem_cannot_answer() {
      let dir = scratch("exists-unanswered");
      std::fs::create_dir_all(&dir).unwrap();
      let named = |name: &str| dir.join(name).to_string_lossy().to_string();
      let asked = vec![named("library\0.json"), named("gone.json")];
      assert_eq!(paths_exist_blocking(&asked), vec![None, Some(false)]);
      std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_it_may_not_read_is_not_taken_for_an_empty_one() {
      use std::os::unix::fs::PermissionsExt;
      let dir = scratch("exists-denied");
      let inner = dir.join("internals");
      std::fs::create_dir_all(&inner).unwrap();
      let library = inner.join("library.json");
      std::fs::write(&library, b"{\"clips\":[]}").unwrap();
      std::fs::set_permissions(&inner, std::fs::Permissions::from_mode(0o000)).unwrap();
      // Root reads through any mode, and then the file is simply there.
      let root = std::fs::read_dir(&inner).is_ok();
      let answer = paths_exist_blocking(&[library.to_string_lossy().to_string()]);
      std::fs::set_permissions(&inner, std::fs::Permissions::from_mode(0o755)).unwrap();
      std::fs::remove_dir_all(&dir).ok();
      assert_eq!(answer, vec![if root { Some(true) } else { None }]);
    }
  }

  /// A film hashed far slower than its byte step (review of backlog#747): while its bytes come in it
  /// says how far it got at least once a second, and while they do not it says nothing, so the
  /// caller's idle limit still ends a wait on a read that has stalled. The clock is a fake.
  mod hash_report {
    use super::super::{hash_reader, ReadReports, PROBE_REPORT_EVERY};
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;
    use std::time::{Duration, Instant};

    /// Yields `chunk` bytes a read until `left` run out; read `i` takes `took[i]` of the shared
    /// clock, or `each` once those run out.
    struct SlowFile {
      clock: Rc<Cell<Instant>>,
      left: u64,
      chunk: usize,
      took: Vec<Duration>,
      each: Duration,
      reads: usize,
    }

    impl std::io::Read for SlowFile {
      fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.left == 0 {
          return Ok(0);
        }
        let took = self.took.get(self.reads).copied().unwrap_or(self.each);
        self.reads += 1;
        self.clock.set(self.clock.get() + took);
        let n = (self.chunk as u64).min(self.left).min(buf.len() as u64) as usize;
        for (i, b) in buf[..n].iter_mut().enumerate() {
          *b = (i % 251) as u8;
        }
        self.left -= n as u64;
        Ok(n)
      }
    }

    /// Hashes `size` bytes through the real loop; every report as (bytes, seconds since the start),
    /// and the seconds the whole read took.
    fn hash_slowly(size: u64, chunk: usize, took: Vec<Duration>, each: Duration) -> (Vec<(u64, f64)>, f64) {
      let start = Instant::now();
      let clock = Rc::new(Cell::new(start));
      let file = SlowFile { clock: clock.clone(), left: size, chunk, took, each, reads: 0 };
      let seen = RefCell::new(Vec::new());
      let tick = clock.clone();
      let probe = hash_reader(file, size, 16, move || tick.get(), |read| {
        seen.borrow_mut().push((read, (clock.get() - start).as_secs_f64()));
      })
      .unwrap();
      assert_eq!(probe.size, size);
      assert_eq!(probe.head.len(), 16);
      (seen.into_inner(), (clock.get() - start).as_secs_f64())
    }

    #[test]
    fn a_slow_read_under_its_byte_step_reports_at_least_once_a_second() {
      // 4 MiB at 64 KiB per 300 ms: half of the 8 MiB step, 19.2 s of reading.
      let (seen, ended) = hash_slowly(4 << 20, 64 << 10, vec![], Duration::from_millis(300));
      assert!((ended - 19.2).abs() < 1e-6, "{ended}");
      assert!(!seen.is_empty(), "nothing reported in 19.2 s of reading");
      let mut last = (0u64, 0.0f64);
      for &(read, at) in &seen {
        assert!(read > last.0, "a report that adds nothing: {seen:?}");
        assert!(at - last.1 <= 1.3 + 1e-9, "silent for {:.1} s: {seen:?}", at - last.1);
        last = (read, at);
      }
      assert!(ended - last.1 <= 1.3 + 1e-9, "silent for the last {:.1} s: {seen:?}", ended - last.1);
    }

    #[test]
    fn a_stalled_read_is_silent_until_its_bytes_come() {
      // Four quick reads, then one that takes 30 s, then quick reads to the end.
      let mut took = vec![Duration::from_millis(100); 4];
      took.push(Duration::from_secs(30));
      let (seen, _) = hash_slowly(4 << 20, 64 << 10, took, Duration::from_millis(100));
      assert!(!seen.is_empty(), "nothing reported once the stalled read came back");
      let (first_read, first_at) = seen[0];
      assert_eq!(first_read, 5 * (64 << 10), "{seen:?}");
      assert!((first_at - 30.4).abs() < 1e-6, "{seen:?}");
      assert!(seen.windows(2).all(|w| w[1].0 > w[0].0), "a report that adds nothing: {seen:?}");
    }

    #[test]
    fn a_read_that_adds_nothing_is_never_reported_however_long_it_waits() {
      let t0 = Instant::now();
      let mut reports = ReadReports::new(1 << 40, PROBE_REPORT_EVERY, t0);
      assert!(reports.after_read(1 << 20, t0 + Duration::from_secs(2)));
      for s in [3u64, 60, 600, 6_000] {
        assert!(!reports.after_read(1 << 20, t0 + Duration::from_secs(s)), "reported at {s} s");
      }
      assert!(reports.after_read((1 << 20) + 1, t0 + Duration::from_secs(6_001)));
    }

    #[test]
    fn a_fast_read_reports_by_its_byte_step() {
      let (seen, _) = hash_slowly(40 << 20, 1 << 20, vec![], Duration::ZERO);
      let mib: Vec<u64> = seen.iter().map(|&(read, _)| read >> 20).collect();
      assert_eq!(mib, vec![8, 16, 24, 32, 40]);
    }
  }

  /// A video editor's footage lives on the big second drive, and the folder picker already lets
  /// anyone choose one. Reading the capability JSON cannot tell you whether its globs actually
  /// MATCH such a path -- a project on `D:\` failed every read with "forbidden path" while the
  /// file looked perfectly correct -- so this evaluates the shipped patterns with the same
  /// matcher and options tauri uses (`require_literal_separator: true`, which is why a bare `*`
  /// is not enough on its own).
  mod fs_scope {
    use glob::{MatchOptions, Pattern};

    fn allow_patterns() -> Vec<String> {
      let raw = include_str!("../capabilities/default.json");
      let v: serde_json::Value = serde_json::from_str(raw).expect("capability json must parse");
      let perms = v["permissions"].as_array().expect("permissions array");
      let scope = perms
        .iter()
        .find(|p| p["identifier"] == "fs:scope")
        .expect("an fs:scope entry must exist");
      scope["allow"]
        .as_array()
        .expect("allow array")
        .iter()
        .map(|e| e["path"].as_str().expect("path string").to_string())
        .collect()
    }

    fn options(unix: bool) -> MatchOptions {
      let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri config must parse");
      let leading_dot = config["plugins"]["fs"]["requireLiteralLeadingDot"].as_bool().unwrap_or(unix);
      MatchOptions { case_sensitive: false, require_literal_separator: true, require_literal_leading_dot: leading_dot }
    }

    fn allowed(path: &str) -> bool {
      allowed_on(path, cfg!(unix))
    }

    fn allowed_on(path: &str, unix: bool) -> bool {
      let opts = options(unix);
      allow_patterns()
        .iter()
        .filter_map(|p| Pattern::new(p).ok())
        .any(|p| p.matches_with(path, opts))
    }

    #[test]
    fn hidden_export_staging_is_allowed_on_unix_and_windows() {
      for unix in [true, false] {
        for path in [
          "/Users/editor/Downloads/.test_28764f.mp4.w9t626.partial",
          "/Volumes/Export/Final/.film.mp4.abc123.partial",
          "/home/editor/Downloads/.film.mp4.abc123.partial",
          "D:/Exports/.film.mp4.abc123.partial",
        ] {
          assert!(allowed_on(path, unix), "staged export refused on unix={unix}: {path}");
        }
      }
    }

    #[test]
    fn the_capability_still_declares_a_scope() {
      // Without this the checks below would pass vacuously if the entry were ever renamed.
      assert!(!allow_patterns().is_empty());
    }

    #[test]
    fn a_project_on_a_second_windows_drive_is_allowed() {
      // The exact path from the crash report that prompted this.
      assert!(allowed("D:/AIVEDIOEDITING/MAHESH/internals/project.json"));
      assert!(allowed("E:/footage/clip.mp4"));
    }

    #[test]
    fn a_project_on_a_mounted_volume_is_allowed() {
      // The same rule has to hold where our mac and Linux users keep external media.
      assert!(allowed("/Volumes/Scratch/project/internals/project.json"));
      assert!(allowed("/mnt/media/footage/clip.mp4"));
    }

    #[test]
    fn the_default_location_is_still_covered() {
      // What this proves is that the SHIPPED scope admits a default-location project, which is
      // the user-visible outcome. It does not prove the `$DATA`/`$HOME` entries specifically
      // still work: tauri expands those at runtime and this test does not, so today they are
      // admitted by the catch-all above. Kept because the outcome is what must not regress.
      assert!(allowed("C:/Users/someone/AppData/Roaming/ArtDaddy/projects/p/internals/project.json"));
      assert!(allowed("/home/someone/.local/share/ArtDaddy/projects/p/timeline.json"));
    }
  }

  fn unleased_trash(path: String) -> Result<(), String> {
    struct NoSpawn;
    impl jobs::Spawner for NoSpawn {
      fn identity(&self, _: &str) -> Result<jobs::ArtifactIdentity, String> { Err("trash fixture has no worker".into()) }
      fn spawn(&self, _: &jobs::JobSpec, _: std::sync::Arc<dyn Fn(jobs::ProcEvent) + Send + Sync>, _: std::sync::Arc<jobs::Workspace>) -> Result<u32, String> { Err("unused".into()) }
      fn kill(&self, _: &str, _: u32) {}
    }
    let journal = tempfile::tempdir().unwrap();
    let supervisor = jobs::Supervisor::new(std::sync::Arc::new(NoSpawn), std::sync::Arc::new(|_| {}))
      .with_export_root(journal.path().join("journal"))?;
    trash_path_owned(&supervisor, path)
  }

  #[test]
  fn trash_refuses_an_admitted_export_source() {
    struct NoSpawn;
    impl jobs::Spawner for NoSpawn {
      fn identity(&self, _: &str) -> Result<jobs::ArtifactIdentity, String> { Err("trash fixture has no worker".into()) }
      fn spawn(&self, _: &jobs::JobSpec, _: std::sync::Arc<dyn Fn(jobs::ProcEvent) + Send + Sync>, _: std::sync::Arc<jobs::Workspace>) -> Result<u32, String> { Err("unused".into()) }
      fn kill(&self, _: &str, _: u32) {}
    }
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("media_source.mp4");
    fs::write(&source, b"not trashable while export is admitted").unwrap();
    let supervisor = jobs::Supervisor::new(std::sync::Arc::new(NoSpawn), std::sync::Arc::new(|_| {}))
      .with_export_root(directory.path().join("journal")).unwrap();
    supervisor.prepare_delivery("trash-lease".into(), "original-project".into(), directory.path().join("render.partial").to_string_lossy().into(),
      directory.path().join("render.mp4").to_string_lossy().into(), jobs::DeliverySource::Render { paths: vec![source.to_string_lossy().into()] }).unwrap();
    assert!(trash_path_owned(&supervisor, source.to_string_lossy().into()).unwrap_err().contains("leased"));
    assert_eq!(fs::read(&source).unwrap(), b"not trashable while export is admitted");
    let receipt = directory.path().join("journal").join("trash-lease.json");
    let before = fs::read(&receipt).unwrap();
    assert!(trash_path_owned(&supervisor, receipt.to_string_lossy().into()).is_err());
    assert_eq!(fs::read(receipt).unwrap(), before);
  }

  #[test]
  fn interrupted_commit_copy_preserves_previous_destination_bytes() {
    use std::io::Read;
    struct Interrupted { emitted: bool }
    impl Read for Interrupted {
      fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.emitted { return Err(std::io::Error::new(std::io::ErrorKind::Other, "injected copy failure")); }
        let bytes = b"incomplete new artifact";
        buffer[..bytes.len()].copy_from_slice(bytes);
        self.emitted = true;
        Ok(bytes.len())
      }
    }
    let directory = tempfile::tempdir().unwrap();
    let destination = directory.path().join("existing.mp4");
    fs::write(&destination, b"complete previously delivered artifact").unwrap();
    let permissions = fs::metadata(&destination).unwrap().permissions();
    let result = super::copy_commit_bytes(&mut Interrupted { emitted: false }, &destination, permissions.clone());
    assert_eq!(fs::read(&destination).unwrap(), b"complete previously delivered artifact");
    assert!(result.is_err());
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    let absent = directory.path().join("not-yet-delivered.mp4");
    assert!(super::copy_commit_bytes(&mut Interrupted { emitted: false }, &absent, permissions).is_err());
    assert!(!absent.exists());
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
  }

  #[test]
  fn complete_commit_copy_replaces_only_after_success_and_cleans_failed_publish() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("source.mp4");
    let destination = directory.path().join("delivered.mp4");
    fs::write(&source, b"complete new copied artifact").unwrap();
    fs::write(&destination, b"previous delivery").unwrap();
    let permissions = fs::metadata(&source).unwrap().permissions();
    super::copy_commit_bytes(&mut fs::File::open(&source).unwrap(), &destination, permissions.clone()).unwrap();
    assert_eq!(fs::read(&destination).unwrap(), b"complete new copied artifact");
    assert_eq!(fs::read(&source).unwrap(), b"complete new copied artifact");
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 2);
    let blocked = directory.path().join("blocked");
    fs::create_dir(&blocked).unwrap();
    fs::write(blocked.join("keep.txt"), b"unrelated existing content").unwrap();
    assert!(super::copy_commit_bytes(&mut fs::File::open(&source).unwrap(), &blocked, permissions).is_err());
    assert_eq!(fs::read(blocked.join("keep.txt")).unwrap(), b"unrelated existing content");
    assert_eq!(fs::read(&source).unwrap(), b"complete new copied artifact");
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 3);
    let mut readonly = fs::metadata(&source).unwrap().permissions();
    readonly.set_readonly(true);
    assert!(super::copy_commit_bytes(&mut fs::File::open(&source).unwrap(), &blocked, readonly).is_err());
    assert_eq!(fs::read(blocked.join("keep.txt")).unwrap(), b"unrelated existing content");
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 3);
  }

  #[test]
  #[cfg(target_os = "linux")]
  fn cross_volume_commit_publishes_complete_bytes_before_source_cleanup() {
    use std::os::unix::fs::MetadataExt;
    struct NoSpawn;
    impl jobs::Spawner for NoSpawn {
      fn identity(&self, _: &str) -> Result<jobs::ArtifactIdentity, String> { Err("volume fixture has no worker".into()) }
      fn spawn(&self, _: &jobs::JobSpec, _: std::sync::Arc<dyn Fn(jobs::ProcEvent) + Send + Sync>, _: std::sync::Arc<jobs::Workspace>) -> Result<u32, String> { Err("unused".into()) }
      fn kill(&self, _: &str, _: u32) {}
    }
    let directory = tempfile::tempdir().unwrap();
    let target = match tempfile::tempdir_in("/dev/shm") {
      Ok(target) => target,
      Err(error) if std::env::var_os("CI").is_none() => { eprintln!("cross-volume scenario unavailable: {error}"); return; }
      Err(error) => panic!("Linux volume QA needs a writable second device: {error}"),
    };
    assert_ne!(fs::metadata(directory.path()).unwrap().dev(), fs::metadata(target.path()).unwrap().dev());
    let source = directory.path().join("source.mp4");
    let destination = target.path().join("delivered.mp4");
    fs::write(&source, b"complete cross-volume artifact").unwrap();
    fs::write(&destination, b"previous complete delivery").unwrap();
    let owner = jobs::Supervisor::new(std::sync::Arc::new(NoSpawn), std::sync::Arc::new(|_| {}))
      .with_export_root(directory.path().join("journal")).unwrap();
    super::commit_file_owned(&owner, &source.to_string_lossy(), &destination.to_string_lossy()).unwrap();
    assert_eq!(fs::read(&destination).unwrap(), b"complete cross-volume artifact");
    assert!(!source.exists());
    assert_eq!(fs::read_dir(target.path()).unwrap().count(), 1);
  }

  #[test]
  fn legacy_commit_preserves_leased_source_and_destination_bytes() {
    struct NoSpawn;
    impl jobs::Spawner for NoSpawn {
      fn identity(&self, _: &str) -> Result<jobs::ArtifactIdentity, String> { Err("filesystem fixture has no worker".into()) }
      fn spawn(&self, _: &jobs::JobSpec, _: std::sync::Arc<dyn Fn(jobs::ProcEvent) + Send + Sync>, _: std::sync::Arc<jobs::Workspace>) -> Result<u32, String> { Err("unused".into()) }
      fn kill(&self, _: &str, _: u32) {}
    }
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("leased.mp4");
    let alias = directory.path().join("leased-alias.mp4");
    let staged = directory.path().join("incoming.partial");
    let moved = directory.path().join("moved.mp4");
    fs::write(&source, b"original leased input bytes").unwrap();
    fs::hard_link(&source, &alias).unwrap();
    fs::write(&staged, b"replacement bytes must not reach the input").unwrap();
    let supervisor = jobs::Supervisor::new(std::sync::Arc::new(NoSpawn), std::sync::Arc::new(|_| {}))
      .with_export_root(directory.path().join("journal")).unwrap();
    supervisor.prepare_delivery("commit-lease".into(), "original-project".into(), directory.path().join("render.partial").to_string_lossy().into(),
      directory.path().join("render.mp4").to_string_lossy().into(), jobs::DeliverySource::Render { paths: vec![source.to_string_lossy().into()] }).unwrap();
    assert!(super::commit_file_owned(&supervisor, &staged.to_string_lossy(), &source.to_string_lossy()).is_err());
    assert!(super::commit_file_owned(&supervisor, &source.to_string_lossy(), &moved.to_string_lossy()).is_err());
    assert!(super::commit_file_owned(&supervisor, &staged.to_string_lossy(), &alias.to_string_lossy()).is_err());
    assert!(super::commit_file_owned(&supervisor, &alias.to_string_lossy(), &moved.to_string_lossy()).is_err());
    assert_eq!(fs::read(&source).unwrap(), b"original leased input bytes");
    assert_eq!(fs::read(&alias).unwrap(), b"original leased input bytes");
    assert_eq!(fs::read(&staged).unwrap(), b"replacement bytes must not reach the input");
    assert!(!moved.exists());
    super::commit_file_owned(&supervisor, &staged.to_string_lossy(), &moved.to_string_lossy()).unwrap();
    assert_eq!(fs::read(&moved).unwrap(), b"replacement bytes must not reach the input");
    assert!(!staged.exists());
    let receipt = directory.path().join("journal").join("commit-lease.json");
    let before = fs::read(&receipt).unwrap();
    let receipt_destination = directory.path().join("moved-receipt.json");
    assert!(super::commit_file_owned(&supervisor, &moved.to_string_lossy(), &receipt.to_string_lossy()).is_err());
    assert!(super::commit_file_owned(&supervisor, &receipt.to_string_lossy(), &receipt_destination.to_string_lossy()).is_err());
    assert_eq!(fs::read(&receipt).unwrap(), before);
    assert_eq!(fs::read(&moved).unwrap(), b"replacement bytes must not reach the input");
    assert!(!receipt_destination.exists());
  }

  #[test]
  fn trashes_a_file_so_the_path_is_gone() {
    let p = scratch("file");
    fs::write(&p, b"delete me").unwrap();
    assert!(p.exists());

    unleased_trash(p.to_string_lossy().into_owned()).expect("trash should succeed");

    // The OUTCOME, not the call: the path must no longer resolve. (The bytes still
    // exist in the Recycle Bin — that is the whole point of using trash over remove.)
    assert!(!p.exists(), "the file is still at its original path");
  }

  #[test]
  fn trashes_a_directory_and_its_contents() {
    let dir = scratch("dir");
    fs::create_dir_all(dir.join("internals")).unwrap();
    fs::write(dir.join("internals/timeline.json"), b"{}").unwrap();

    unleased_trash(dir.to_string_lossy().into_owned()).expect("trash should succeed");

    assert!(!dir.exists(), "the project directory survived");
  }

  #[test]
  fn a_missing_path_is_an_error_not_a_panic() {
    // The frontend awaits this across IPC; a panic would poison the webview call
    // instead of surfacing a message the delete flow can show the user.
    let p = scratch("missing");
    let err = unleased_trash(p.to_string_lossy().into_owned())
      .expect_err("trashing a non-existent path must fail");
    assert!(!err.is_empty(), "the error must carry a message");
  }

  #[test]
  fn an_empty_path_is_rejected_rather_than_deleting_the_cwd() {
    assert!(unleased_trash(String::new()).is_err());
  }

  #[test]
  #[cfg(windows)]
  fn windows_tree_stop_checks_surviving_descendants_and_verified_nonzero_exits() {
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::{CommandExt, ExitStatusExt};
    use std::process::{Command, ExitStatus, Stdio};
    use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    let mut parent = Command::new("cmd").args(["/C", "cmd /C ping -n 120 127.0.0.1 > nul"])
      .creation_flags(0x0800_0000).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    let pid = parent.id();
    let (child, ping) = wait_for_ping_tree(pid);
    let mut captured = Vec::new();
    let witness = (|| -> Result<_, String> {
      captured = super::windows_process_tree(pid)?;
      parent.kill().map_err(|error| error.to_string())?;
      parent.wait().map_err(|error| error.to_string())?;
      let parent_stopped = captured.iter().any(|(id, process)|
        *id == pid && unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } == WAIT_OBJECT_0);
      let surviving_descendants = captured.iter().filter(|(id, process)|
        *id != pid && unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } == WAIT_TIMEOUT).count();
      Ok((parent_stopped, surviving_descendants, super::verify_windows_tree_stopped(&captured, ExitStatus::from_raw(0))))
    })();
    let cleanup: Vec<_> = captured.iter().filter(|(_, process)|
      unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } == WAIT_TIMEOUT).map(|(id, _)| *id)
      .chain((captured.is_empty()).then_some(pid)).map(|id| {
        (id, Command::new("taskkill").args(["/PID", &id.to_string(), "/T", "/F"])
          .creation_flags(0x0800_0000).status())
      }).collect();
    let stopped = super::verify_windows_tree_stopped(&captured, ExitStatus::from_raw(255));
    let reaped = parent.wait();
    let (parent_stopped, survivors, false_success) = witness.unwrap();
    assert!([pid, child, ping].iter().all(|wanted| captured.iter().any(|(id, _)| id == wanted)),
      "the tree walk missed part of root {pid} > child {child} > grandchild {ping}");
    assert!(parent_stopped && survivors > 0, "the fixture must leave a live descendant behind a dead parent");
    assert!(false_success.is_err(), "a zero command status hid a surviving captured descendant");
    assert!(stopped.is_ok(), "a nonzero status hid verified termination: {stopped:?}; cleanup: {cleanup:?}");
    reaped.unwrap();
    for (id, process) in captured {
      assert_eq!(unsafe { WaitForSingleObject(process.as_raw_handle(), 0) }, WAIT_OBJECT_0, "captured process {id} survived");
    }
  }

  // ── kill_process_tree ──────────────────────────────────────────────────────

  /// The bug this exists for: Stop killed only the direct child, so yt-dlp's
  /// re-exec'd worker finished the download the user had cancelled. The test
  /// asserts the OUTCOME (a grandchild is gone), not that a kill was requested.
  #[test]
  #[cfg(windows)]
  fn kills_a_grandchild_not_just_the_direct_child() {
    use std::process::{Command, Stdio};
    use std::thread::sleep;
    use std::time::Duration;

    // parent cmd -> child cmd -> a long ping; killing only the parent would leave
    // the ping running, which is exactly the yt-dlp shape.
    let parent = Command::new("cmd")
      .args(["/C", "cmd /C ping -n 120 127.0.0.1 > nul"])
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .spawn()
      .expect("spawn parent");
    let pid = parent.id();
    let (child, ping) = wait_for_ping_tree(pid);

    kill_tree(pid).expect("kill_tree should succeed");
    sleep(Duration::from_millis(1500));

    for d in [child, ping] {
      assert!(!pid_alive(d), "descendant {d} survived the tree kill");
    }
    assert!(!pid_alive(pid), "the parent survived the tree kill");
  }

  #[test]
  #[cfg(windows)]
  fn killing_an_already_dead_process_is_not_an_error() {
    // Stop can land after the tool exited on its own; that must not surface as a
    // failure the user sees.
    use std::process::{Command, Stdio};
    let mut p = Command::new("cmd")
      .args(["/C", "exit"])
      .stdout(Stdio::null())
      .spawn()
      .expect("spawn");
    let pid = p.id();
    let _ = p.wait();
    assert!(kill_tree(pid).is_ok(), "a dead pid must be treated as success");
  }

  /// `taskkill` exits 255 when a member of the tree ended by itself while it was being killed
  /// (killing the ping makes its cmd exit), although the tree is gone, and the pre-push gate failed
  /// on it about one run in ten. The REAL taskkill kills a REAL tree here and only the exit code it
  /// reports is swapped for the racing one, so what must decide is the outcome: the root is gone.
  #[test]
  #[cfg(windows)]
  fn a_racing_taskkill_exit_code_is_not_a_failed_stop_when_the_tree_is_gone() {
    use std::process::{Command, Stdio};
    use std::thread::sleep;
    use std::time::Duration;

    let parent = Command::new("cmd")
      .args(["/C", "cmd /C ping -n 120 127.0.0.1 > nul"])
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .spawn()
      .expect("spawn parent");
    let pid = parent.id();
    let (child, ping) = wait_for_ping_tree(pid);

    let result = kill_tree_with(pid, |pid| run_taskkill(pid).map(|_| Some(255)), |pid| process_gone(pid, 5_000));

    assert_eq!(result, Ok(()), "a stop that left nothing running must not be reported as failed");
    sleep(Duration::from_millis(1500));
    for d in [child, ping] {
      assert!(!pid_alive(d), "descendant {d} survived the tree kill");
    }
    assert!(!pid_alive(pid), "the parent survived the tree kill");
  }

  /// The opposite direction: a failing taskkill with the process still running IS a failed stop,
  /// and so is one whose outcome cannot be checked, or one that never started.
  #[test]
  #[cfg(windows)]
  fn a_failing_taskkill_is_a_failed_stop_while_the_process_still_runs() {
    use std::process::{Command, Stdio};

    let mut running = Command::new("ping")
      .args(["-n", "60", "127.0.0.1"])
      .stdout(Stdio::null())
      .spawn()
      .expect("spawn");
    let pid = running.id();

    let result = kill_tree_with(pid, |_| Ok(Some(255)), |pid| process_gone(pid, 300));
    let judged_while_running = process_gone(pid, 0) == Some(false);
    let _ = running.kill();
    let _ = running.wait();

    assert!(judged_while_running, "the process had to be running when the stop was judged");
    assert_eq!(result, Err("taskkill exited with 255".to_string()));
    assert!(kill_tree_with(1, |_| Ok(Some(255)), |_| None).is_err(), "an unchecked failure must stay a failure");
    assert!(kill_tree_with(1, |_| Ok(Some(255)), |_| Some(false)).is_err());
    assert!(kill_tree_with(1, |_| Err("no taskkill".to_string()), |_| Some(true)).is_err(), "taskkill not starting is a failure");
  }

  #[test]
  #[cfg(windows)]
  fn a_taskkill_that_reports_success_or_not_found_needs_no_second_opinion() {
    for code in [Some(0), Some(128), None] {
      let result = kill_tree_with(1, move |_| Ok(code), |_| panic!("asked about a stop taskkill reported done"));
      assert_eq!(result, Ok(()), "exit code {code:?}");
    }
  }

  #[test]
  #[cfg(windows)]
  fn process_gone_tells_a_running_process_from_an_ended_one_and_from_one_that_never_was() {
    use std::process::{Command, Stdio};

    let mut running = Command::new("ping").args(["-n", "60", "127.0.0.1"]).stdout(Stdio::null()).spawn().expect("spawn");
    let pid = running.id();
    assert_eq!(process_gone(pid, 100), Some(false), "a running process is not gone");
    let _ = running.kill();
    let _ = running.wait();
    // Ended but still referenced by our handle: the process object exists and is signalled.
    assert_eq!(process_gone(pid, 1_000), Some(true), "an ended process is gone");
    // An id no process can hold: OpenProcess itself refuses, which is how a vanished process answers.
    assert_eq!(process_gone(0xFFFF_FFF0, 1_000), Some(true), "an id nothing runs under is gone");
  }

  #[cfg(windows)]
  fn pid_alive(pid: u32) -> bool {
    let out = std::process::Command::new("tasklist")
      .args(["/FI", &format!("PID eq {pid}"), "/NH"])
      .output()
      .expect("tasklist");
    String::from_utf8_lossy(&out.stdout).contains(&pid.to_string())
  }

  /// The child cmd and the ping it started under `root`, once both run: they take longer than any fixed wait on a busy
  /// PC. Found by a snapshot of the test's own, not by the tree walk under test.
  #[cfg(windows)]
  fn wait_for_ping_tree(root: u32) -> (u32, u32) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
      let processes = running_processes();
      let child_of = |parent: u32, name: &str| processes.iter()
        .find(|(of, _, image)| *of == parent && image.eq_ignore_ascii_case(name))
        .map(|(_, id, _)| *id);
      let child = child_of(root, "cmd.exe");
      if let (Some(child), Some(ping)) = (child, child.and_then(|id| child_of(id, "ping.exe"))) {
        return (child, ping);
      }
      if std::time::Instant::now() >= deadline {
        let _ = std::process::Command::new("taskkill").args(["/PID", &root.to_string(), "/T", "/F"]).status();
        let missing = if child.is_none() { "the child cmd and the grandchild ping" } else { "the grandchild ping" };
        panic!("after 30 s {missing} of the fixture under process {root} did not exist");
      }
      std::thread::sleep(std::time::Duration::from_millis(50));
    }
  }

  /// (parent id, id, image name) of every process running now.
  #[cfg(windows)]
  fn running_processes() -> Vec<(u32, u32, String)> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
      CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    assert!(snapshot != INVALID_HANDLE_VALUE, "process snapshot: {}", std::io::Error::last_os_error());
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut processes = Vec::new();
    let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
      let end = entry.szExeFile.iter().position(|&unit| unit == 0).unwrap_or(entry.szExeFile.len());
      processes.push((entry.th32ParentProcessID, entry.th32ProcessID, String::from_utf16_lossy(&entry.szExeFile[..end])));
      found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    processes
  }

  // ── data-folder migration ──────────────────────────────────────────────────
  //
  // The failure this guards against is silent: the app opens, finds no projects, and
  // looks like a fresh install to someone whose work is still on disk. So every test
  // below asserts where the BYTES ended up, never that a rename was attempted.

  #[cfg(desktop)]
  fn base_with(tag: &str, dirs: &[&str]) -> PathBuf {
    let base = scratch(tag);
    for d in dirs {
      fs::create_dir_all(base.join(d)).unwrap();
    }
    base
  }

  #[cfg(desktop)]
  fn timeline_under(base: &PathBuf, folder: &str) -> PathBuf {
    base.join(folder).join("projects/podcasts_9947b1/internals/timeline.json")
  }

  /// The shipped app's places: what an installed release migrates.
  #[cfg(desktop)]
  fn shipped() -> super::build_profile::Profile {
    super::build_profile::resolve(super::build_profile::SHIPPED_IDENTIFIER, true)
  }

  /// The config the app RUNS with, against the one it was compiled with (art-daddy/backlog#465). Tauri derives every
  /// identifier-based place from the first: the export journal and work folder, the web view's data folder (the page's
  /// storage, the pending browser sign-in), the single-instance lock. A production build of the shipped app runs with
  /// its config untouched. Every other build, this debug test binary among them, runs under an identifier no OS would
  /// take for the shipped app's folders and without the shipped sign-in link, with nothing else changed.
  #[test]
  fn the_app_runs_as_the_shipped_app_only_when_it_is_its_production_build() {
    use super::build_profile::{SHIPPED_IDENTIFIER, SHIPPED_LINK_SCHEME};
    let compiled = serde_json::to_value(super::compiled_context().config()).unwrap();
    let (context, profile) = super::app_context();
    let running = serde_json::to_value(context.config()).unwrap();
    let schemes = |config: &serde_json::Value| -> Vec<String> {
      let desktop = &config["plugins"]["deep-link"]["desktop"];
      let protocols = desktop.as_array().cloned().unwrap_or_else(|| vec![desktop.clone()]);
      protocols
        .iter()
        .flat_map(|p| p["schemes"].as_array().cloned().unwrap_or_default())
        .map(|s| s.as_str().unwrap_or_default().to_ascii_lowercase())
        .collect()
    };
    let identifier = running["identifier"].as_str().unwrap().to_string();
    println!("compiled as {}, runs as {identifier} (production: {})", compiled["identifier"], profile.is_production());
    if super::build_profile::PRODUCTION_BUILD && compiled["identifier"] == SHIPPED_IDENTIFIER {
      assert_eq!(running, compiled, "a production build of the shipped app must run with its config as compiled");
      assert!(profile.is_production());
      assert_eq!(identifier, "com.artdaddy.app");
      assert!(schemes(&running).contains(&"artdaddy".to_string()));
    } else {
      assert!(!profile.is_production());
      assert_ne!(identifier.trim_end_matches(['.', ' ']).to_ascii_lowercase(), "com.artdaddy.app");
      assert!(identifier.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-'), "{identifier:?}");
      assert!(!schemes(&running).contains(&SHIPPED_LINK_SCHEME.to_string()), "a test build takes the shipped link");
      if schemes(&compiled).contains(&SHIPPED_LINK_SCHEME.to_string()) {
        let dev = super::build_profile::DEV_LINK_SCHEME.to_string();
        assert!(schemes(&running).contains(&dev), "a dev build of the shipped config takes no sign-in link of its own");
      }
      // Only the identity changed: the identifier, the link schemes and the macOS web view store.
      let mut expected = compiled.clone();
      expected["identifier"] = running["identifier"].clone();
      expected["plugins"]["deep-link"]["desktop"] = running["plugins"]["deep-link"]["desktop"].clone();
      for (i, window) in running["app"]["windows"].as_array().unwrap().iter().enumerate() {
        expected["app"]["windows"][i]["dataStoreIdentifier"] = window["dataStoreIdentifier"].clone();
      }
      assert_eq!(running, expected, "a test build's config changed beyond its identity");
    }
  }

  /// A test build (a dev build of the shipped identifier, a QA lane's identity) on a PC whose
  /// shipped app has only its old folder: it must leave that folder exactly where it is, move
  /// nothing into its own, and create neither.
  #[test]
  #[cfg(desktop)]
  fn a_test_build_never_moves_the_shipped_apps_folders() {
    for (tag, identifier) in [("mig_dev", "com.artdaddy.app"), ("mig_qa", "com.artdaddy.qa.mcp")] {
      let test_build = super::build_profile::resolve(identifier, false);
      let base = base_with(tag, &["Akaru/projects/podcasts_9947b1/internals"]);
      fs::write(timeline_under(&base, "Akaru"), b"the owner's").unwrap();

      super::migrate_data_folder_in(&base, &test_build);
      super::migrate_data_folder_in(&base, &test_build);

      assert_eq!(fs::read(timeline_under(&base, "Akaru")).unwrap(), b"the owner's", "{identifier}");
      for folder in [super::build_profile::DATA_FOLDER, test_build.data_folder] {
        assert!(!base.join(folder).exists(), "{identifier}: made {folder}");
      }
    }
  }

  #[test]
  #[cfg(desktop)]
  fn a_project_made_under_the_old_name_is_still_there_after_the_rename() {
    let base = base_with("mig_move", &["Akaru/projects/podcasts_9947b1/internals"]);
    fs::write(timeline_under(&base, "Akaru"), b"{\"tracks\":[]}").unwrap();

    super::migrate_data_folder_in(&base, &shipped());

    assert_eq!(
      fs::read(timeline_under(&base, super::build_profile::DATA_FOLDER)).unwrap(),
      b"{\"tracks\":[]}",
      "the timeline did not arrive under the new name"
    );
    assert!(!base.join("Akaru").exists(), "moved, not copied — two roots must not coexist");
  }

  #[test]
  #[cfg(desktop)]
  fn a_second_launch_does_not_disturb_already_migrated_projects() {
    let base = base_with("mig_twice", &["Akaru/projects/podcasts_9947b1/internals"]);
    fs::write(timeline_under(&base, "Akaru"), b"first").unwrap();

    super::migrate_data_folder_in(&base, &shipped());
    super::migrate_data_folder_in(&base, &shipped());

    assert_eq!(fs::read(timeline_under(&base, super::build_profile::DATA_FOLDER)).unwrap(), b"first");
  }

  /// The dangerous ordering: someone restores an old folder by hand after migrating.
  /// Merging could overwrite newer work, so both must survive untouched.
  #[test]
  #[cfg(desktop)]
  fn when_both_names_exist_neither_is_clobbered() {
    let base = base_with(
      "mig_both",
      &["Akaru/projects/podcasts_9947b1/internals", "ArtDaddy/projects/podcasts_9947b1/internals"],
    );
    fs::write(timeline_under(&base, "Akaru"), b"old").unwrap();
    fs::write(timeline_under(&base, super::build_profile::DATA_FOLDER), b"new").unwrap();

    super::migrate_data_folder_in(&base, &shipped());

    assert_eq!(fs::read(timeline_under(&base, "Akaru")).unwrap(), b"old");
    assert_eq!(fs::read(timeline_under(&base, super::build_profile::DATA_FOLDER)).unwrap(), b"new");
  }

  #[test]
  #[cfg(desktop)]
  fn a_fresh_install_creates_nothing() {
    let base = base_with("mig_fresh", &[]);
    fs::create_dir_all(&base).unwrap();

    super::migrate_data_folder_in(&base, &shipped());

    assert!(!base.join(super::build_profile::DATA_FOLDER).exists(), "migration invented a data folder");
  }

  /// Only names this app has actually used may be consumed. A neighbouring vendor's
  /// folder sharing the same app-data parent must be left completely alone.
  #[test]
  #[cfg(desktop)]
  fn an_unrelated_sibling_folder_is_never_adopted() {
    let base = base_with("mig_sibling", &["SomeOtherApp/projects"]);
    fs::write(base.join("SomeOtherApp/projects/theirs.json"), b"theirs").unwrap();

    super::migrate_data_folder_in(&base, &shipped());

    assert!(base.join("SomeOtherApp/projects/theirs.json").exists());
    assert!(!base.join(super::build_profile::DATA_FOLDER).exists());
  }

  // ── install links ──────────────────────────────────────────────────────────
  //
  // This is the one place the webview can reach the OS handler, so the interesting cases are
  // the ones it must REFUSE, not the happy path.

  #[test]
  #[cfg(desktop)]
  fn accepts_the_editor_install_links() {
    assert!(super::is_install_link("https://cursor.com/en/install-mcp?name=a&config=e30="));
    assert!(super::is_install_link("vscode:mcp/install?%7B%7D"));
    assert!(super::is_install_link("vscode-insiders:mcp/install?%7B%7D"));
  }

  #[test]
  #[cfg(desktop)]
  fn refuses_anything_that_is_not_an_install_link() {
    for url in [
      "https://evil.example/steal",
      "file:///C:/Windows/System32/calc.exe",
      // A scheme match is not enough: these would run an editor command, not add a server.
      "vscode:extension/evil.publisher",
      "vscode://file/C:/secrets.txt",
      // Right host, wrong path — the prefix has to include the path or any page qualifies.
      "https://cursor.com/anything-else",
      // Prefix appears, but not at the START.
      "https://evil.example/?u=https://cursor.com/en/install-mcp?x",
      "",
    ] {
      assert!(!super::is_install_link(url), "should have refused {url}");
    }
  }

  // ── community link ──────────────────────────────────────────────────────────
  #[test]
  #[cfg(desktop)]
  fn accepts_our_discord_in_both_forms() {
    // What a non-member needs...
    assert!(super::is_community_link("https://discord.gg/abc123"));
    // ...and what jumps an existing member into the server.
    assert!(super::is_community_link("https://discord.com/channels/1550040801680302192"));
    assert!(super::is_community_link("https://discord.com/channels/1550040801680302192/999"));
  }

  #[test]
  #[cfg(desktop)]
  fn refuses_discord_pages_that_are_not_ours() {
    for url in [
      // The whole reason this is a prefix and not a host check: another server's id.
      "https://discord.com/channels/9999999999",
      "https://discord.com/login",
      "https://discord.com/",
      // Lookalike hosts.
      "https://discord.gg.evil.example/x",
      "https://notdiscord.gg/abc",
      "https://evil.example/?u=https://discord.gg/abc",
      // Not https.
      "http://discord.gg/abc",
      "file:///C:/Windows/System32/calc.exe",
      "",
    ] {
      assert!(!super::is_community_link(url), "should have refused {url}");
    }
  }

  // ── desktop-auth ────────────────────────────────────────────────────────────
  //
  // Same shape as the install-link allowlist above: the interesting cases are what a
  // malicious or malformed URL could try to sneak past a bare `contains`/host check.

  #[test]
  #[cfg(desktop)]
  fn accepts_the_real_desktop_auth_url() {
    assert!(shipped().may_open_sign_in_page(
      "https://artdaddy.app/auth?code_challenge=abc&code_challenge_method=S256&state=xyz"
    ));
  }

  #[test]
  #[cfg(desktop)]
  fn refuses_anything_that_is_not_the_desktop_auth_url() {
    for url in [
      "https://evil.example/steal",
      // Right registrable domain, wrong (attacker-controlled) subdomain.
      "https://artdaddy.app.evil.example/auth?x",
      // A DIFFERENT subdomain of the real root domain is still not this page.
      "https://sub.artdaddy.app/auth?x",
      // Right host, wrong path — the prefix has to include the path or any page qualifies.
      "https://artdaddy.app/other?x",
      // Right host and path, but missing the query-string marker the real URL always has.
      "https://artdaddy.app/auth",
      // http, not https.
      "http://artdaddy.app/auth?x",
      // Prefix appears, but not at the START.
      "https://evil.example/?u=https://artdaddy.app/auth?x",
      "",
    ] {
      assert!(!shipped().may_open_sign_in_page(url), "should have refused {url}");
    }
  }

  // ── desktop-auth keychain storage ───────────────────────────────────────────
  //
  // Exercises the REAL OS credential store (same backend production uses), under a service/
  // account distinct from the real app's so a test run can never read, clobber, or leave
  // behind the genuine refresh token. Cleans up unconditionally so a failed assertion never
  // leaves an orphaned entry in the developer's actual keychain.

  #[test]
  #[cfg(desktop)]
  fn refresh_token_round_trips_through_the_real_keychain() {
    let service = "com.artdaddy.app.test";
    let account = format!("desktop-auth-refresh-token-roundtrip-{}", std::process::id());
    let account = account.as_str();
    let _ = super::clear_refresh_token_at(service, account); // in case a prior run crashed mid-test

    assert_eq!(super::load_refresh_token_at(service, account), None);

    super::store_refresh_token_at(service, account, "rt-first").expect("store should succeed");
    assert_eq!(
      super::load_refresh_token_at(service, account),
      Some("rt-first".to_string())
    );

    // A rotation must REPLACE the value, never merely add to it.
    super::store_refresh_token_at(service, account, "rt-second").expect("re-store should succeed");
    assert_eq!(
      super::load_refresh_token_at(service, account),
      Some("rt-second".to_string())
    );

    super::clear_refresh_token_at(service, account).expect("clear should succeed");
    assert_eq!(super::load_refresh_token_at(service, account), None);
  }

  #[test]
  #[cfg(desktop)]
  fn clearing_an_absent_refresh_token_is_a_no_op_not_an_error() {
    let service = "com.artdaddy.app.test";
    let account = format!("desktop-auth-refresh-token-absent-{}", std::process::id());
    let account = account.as_str();
    let _ = super::clear_refresh_token_at(service, account);
    assert_eq!(super::load_refresh_token_at(service, account), None);
    // Idempotent: signing out twice, or a callback that races a manual sign-out, must not error.
    assert!(super::clear_refresh_token_at(service, account).is_ok());
  }

  // A session saved while there was no keyring, and the keyring back holding an OLDER token: the
  // file's (newest) token is the one used, and the next rotation moves the session into the
  // keyring and removes the file. The real credential store, through the commands' own wiring.
  #[test]
  #[cfg(desktop)]
  fn a_session_saved_without_a_keyring_moves_into_it_at_the_next_rotation() {
    use super::token_store::{self, Vault};
    let dir = std::env::temp_dir().join(format!("artdaddy-handover-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let account = format!("desktop-auth-refresh-token-handover-{}", std::process::id());
    let (keyring, file) =
      super::token_vaults_at("com.artdaddy.app.test", &account, Some(dir.clone()));
    let (k, f) = (super::as_vault(&keyring), super::as_vault(&file));
    let keyring_entry = keyring.as_ref().expect("needs a credential store (ci.yml gives Linux one)");
    let _ = token_store::clear(k, f);
    keyring_entry.store("rt-old").unwrap();
    file.as_ref().unwrap().store("rt-newest").unwrap();

    assert_eq!(token_store::load(k, f), Some("rt-newest".to_string()));
    token_store::store(k, f, "rt-rotated").unwrap();
    assert_eq!(file.as_ref().unwrap().load(), Ok(None));
    assert_eq!(keyring_entry.load(), Ok(Some("rt-rotated".to_string())));
    assert_eq!(token_store::load(k, f), Some("rt-rotated".to_string()));

    token_store::clear(k, f).unwrap();
    assert_eq!(token_store::load(k, f), None);
    let _ = std::fs::remove_dir_all(&dir);
  }

  // The owner's case (2026-10-06): Linux with no Secret Service at all. Sign-in is kept in a file
  // only the user can read. Needs a process that never found a Secret Service (the store checks
  // once per process), so ci.yml runs it alone with no session bus.
  #[test]
  #[cfg(all(desktop, target_os = "linux"))]
  #[ignore = "needs a process with no Secret Service; ci.yml runs it with no session bus"]
  fn without_a_secret_service_the_session_lives_in_a_private_file() {
    use super::token_store;
    use std::os::unix::fs::PermissionsExt;
    assert!(keyring::Entry::store_status().is_err(), "this process must have no Secret Service");
    let dir = std::env::temp_dir().join(format!("artdaddy-nokeyring-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let account = format!("desktop-auth-refresh-token-nokeyring-{}", std::process::id());
    let (keyring, file) =
      super::token_vaults_at("com.artdaddy.app.test", &account, Some(dir.clone()));
    assert!(keyring.is_none());
    let (k, f) = (super::as_vault(&keyring), super::as_vault(&file));

    token_store::store(k, f, "rt-1").unwrap();
    assert_eq!(token_store::load(k, f), Some("rt-1".to_string()));
    let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&dir.join("auth")), 0o700);
    assert_eq!(mode(&dir.join("auth").join("refresh-token")), 0o600);
    token_store::store(k, f, "rt-2").unwrap();
    assert_eq!(token_store::load(k, f), Some("rt-2".to_string()));

    token_store::clear(k, f).unwrap();
    assert_eq!(token_store::load(k, f), None);
    assert!(!dir.join("auth").join("refresh-token").exists());
    let _ = std::fs::remove_dir_all(&dir);
  }
}
