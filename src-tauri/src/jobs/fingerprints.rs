//! What the app remembers of a file it has already fingerprinted in this launch (art-daddy/backlog#474; the owner, 9 Dec 2026:
//! "Fingerprint once per export; fully again after a restart (recommended)").
//!
//! An export proves its sources and the bundled ffmpeg are the ones it was admitted with. It used to read every one of them
//! to the end and hash it again before each of its workers started and once more at verification: about 3.4 s of a 22-second
//! 4K export (E4) and 17 s of a 10-minute one (L10, 19 passes over 0.6 GB), most of it while the final ffmpeg already waited.
//!
//! Now each source is hashed once per export, when the export is admitted, and the bundled ffmpeg once per launch. Every later
//! check in the same launch reads the file system's record of the file instead (`Stamp`: its size, its last write and change
//! times, and which file it is) and hashes the file again only when that record differs. A launch keeps what it learned in
//! memory only, so after a crash or a restart recovery hashes everything in full again, as it always did. The finished file
//! itself is still hashed at verification and again at publication.
//!
//! What a stamp cannot see: a file rewritten in place with the same size whose write and change times are then set back (a
//! deliberate act; no editor does it). Recovery after a restart would still find it.

use super::ArtifactIdentity;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The file system's record of a file, read without reading the file: equal stamps mean nothing wrote to it between them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Stamp {
  size: u64,
  written: i128,
  changed: i128,
  volume: u64,
  file: u128,
}

/// The stamp of the file at `path` now.
pub(super) fn stamp(path: &Path) -> Result<Stamp, String> {
  let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
  let metadata = file.metadata().map_err(|error| error.to_string())?;
  if !metadata.is_file() { return Err("a fingerprinted file is not a regular file".into()); }
  platform::stamp(&file, metadata.len())
}

#[cfg(windows)]
mod platform {
  use super::Stamp;
  use std::os::windows::io::AsRawHandle;
  use windows_sys::Win32::Storage::FileSystem::{FileBasicInfo, FileIdInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO, FILE_ID_INFO};

  /// The size, the last write and change times (FILE_BASIC_INFO) and the volume's serial number with the 128-bit file id
  /// (FILE_ID_INFO, which ReFS needs where the older 64-bit index is not unique).
  pub(super) fn stamp(file: &std::fs::File, size: u64) -> Result<Stamp, String> {
    let mut basic = FILE_BASIC_INFO::default();
    if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), FileBasicInfo, (&mut basic as *mut FILE_BASIC_INFO).cast(),
      std::mem::size_of::<FILE_BASIC_INFO>() as u32) } == 0 {
      return Err(std::io::Error::last_os_error().to_string());
    }
    let mut id = FILE_ID_INFO::default();
    if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), FileIdInfo, (&mut id as *mut FILE_ID_INFO).cast(),
      std::mem::size_of::<FILE_ID_INFO>() as u32) } == 0 {
      return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(Stamp { size, written: basic.LastWriteTime.into(), changed: basic.ChangeTime.into(), volume: id.VolumeSerialNumber,
      file: u128::from_le_bytes(id.FileId.Identifier) })
  }
}

#[cfg(unix)]
mod platform {
  use super::Stamp;
  use std::os::unix::fs::MetadataExt;

  /// The size, the modification and status-change times to the nanosecond, the device and the inode. The status-change
  /// time cannot be set back by a program, so a rewrite in place always moves it.
  pub(super) fn stamp(file: &std::fs::File, size: u64) -> Result<Stamp, String> {
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    let nanos = |seconds: i64, nanos: i64| i128::from(seconds) * 1_000_000_000 + i128::from(nanos);
    Ok(Stamp { size, written: nanos(metadata.mtime(), metadata.mtime_nsec()), changed: nanos(metadata.ctime(), metadata.ctime_nsec()),
      volume: metadata.dev(), file: u128::from(metadata.ino()) })
  }
}

#[cfg(not(any(windows, unix)))]
mod platform {
  use super::Stamp;
  pub(super) fn stamp(_: &std::fs::File, _: u64) -> Result<Stamp, String> { Err("file stamps are unavailable on this platform".into()) }
}

/// The fingerprints this launch has made, each with the stamp its file had while it was read. Shared by every clone of one
/// supervisor, so it lives exactly as long as the launch.
#[derive(Default)]
pub(super) struct Fingerprints {
  /// By export and path: a source is trusted only for the export that hashed it.
  sources: Mutex<HashMap<(String, PathBuf), (ArtifactIdentity, Stamp)>>,
  /// By the worker's own file: the bundled ffmpeg, once per launch.
  workers: Mutex<HashMap<PathBuf, (ArtifactIdentity, Stamp)>>,
}

impl Fingerprints {
  /// Export `id`'s source at `path` is the one fingerprinted `expected` in this launch, by a stamp that has not moved since.
  /// False whenever that cannot be shown without reading it: never fingerprinted in this launch, a different fingerprint,
  /// a stamp that moved or cannot be read.
  pub(super) fn source_unchanged(&self, id: &str, path: &Path, expected: &ArtifactIdentity) -> bool {
    let known = self.sources.lock().unwrap_or_else(|error| error.into_inner()).get(&(id.to_string(), path.to_path_buf())).cloned();
    known.is_some_and(|(identity, recorded)| same(&identity, expected) && stamp(path).is_ok_and(|now| now == recorded))
  }

  /// Hash export `id`'s source at `path` in full with `hash` and remember it with its stamp, when the stamp held still
  /// while it was read (a file written meanwhile is hashed in full again next time).
  pub(super) fn hash_source(&self, id: &str, path: &Path, hash: impl FnOnce() -> Result<ArtifactIdentity, String>)
    -> Result<ArtifactIdentity, String> {
    let before = stamp(path);
    let identity = hash()?;
    if let (Ok(before), Ok(after)) = (before, stamp(path)) {
      if before == after {
        self.sources.lock().unwrap_or_else(|error| error.into_inner())
          .insert((id.to_string(), path.to_path_buf()), (identity.clone(), after));
      }
    }
    Ok(identity)
  }

  /// The fingerprint of the worker whose file is `path`: hashed with `hash` once per launch, and again only when its stamp moved.
  pub(super) fn worker(&self, path: &Path, hash: impl FnOnce() -> Result<ArtifactIdentity, String>) -> Result<ArtifactIdentity, String> {
    let before = stamp(path);
    if let Ok(now) = &before {
      if let Some((identity, recorded)) = self.workers.lock().unwrap_or_else(|error| error.into_inner()).get(path) {
        if recorded == now { return Ok(identity.clone()); }
      }
    }
    let identity = hash()?;
    if let (Ok(before), Ok(after)) = (before, stamp(path)) {
      if before == after {
        self.workers.lock().unwrap_or_else(|error| error.into_inner()).insert(path.to_path_buf(), (identity.clone(), after));
      }
    }
    Ok(identity)
  }

  /// Export `id` is over: its sources are not trusted again without a new hash.
  pub(super) fn forget(&self, id: &str) {
    self.sources.lock().unwrap_or_else(|error| error.into_inner()).retain(|(owner, _), _| owner != id);
  }
}

fn same(left: &ArtifactIdentity, right: &ArtifactIdentity) -> bool { left.sha256 == right.sha256 && left.size == right.size }
