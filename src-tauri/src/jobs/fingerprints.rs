//! What the app remembers of a file it has already fingerprinted in this launch (art-daddy/backlog#474; the owner, 9 Dec 2026:
//! "Fingerprint once per export; fully again after a restart (recommended)").
//!
//! An export proves its sources and the bundled ffmpeg are the ones it was admitted with. It used to read every one of them
//! to the end and hash it again before each of its workers started and once more at verification: about 3.4 s of a 22-second
//! 4K export (E4) and 17 s of a 10-minute one (L10, 19 passes over 0.6 GB), most of it while the final ffmpeg already waited.
//!
//! Now each source is hashed in full when the export is admitted, and the bundled ffmpeg once per launch. The checks up to the
//! encode (the submit's own, each step's, each worker's start guard) read the file system's record of the file instead
//! (`Stamp`: its size, its last write and change times, and which file it is) and hash it again only when that record
//! differs. The final verification, before the file is published, reads every source in full again and never trusts a stamp
//! (see "What a stamp cannot see"). A launch keeps what it learned in memory only, so after a crash or a restart recovery
//! hashes everything in full again, as it always did. The finished file itself is still hashed at verification and again at
//! publication.
//!
//! An export's fingerprints last no longer than the export. They are kept only under a `Lease`, which `open` gives under the
//! same lock that cancels and retires the export, and only while the export can still be checked; retiring it (`forget`)
//! drops them and voids the lease. A hash still running then (admission reads its sources outside that lock, before the
//! export has a job) puts nothing back, so a launch keeps fingerprints only for exports its journal has not retired yet.
//!
//! What a stamp cannot see: a file rewritten in place with the same size whose stamp comes out the same. On Windows that needs
//! nothing deliberate: a write through a memory-mapped view moves neither the write time nor the change time (QA of #162, 10
//! Dec 2026). A program can also set both times back, and where the file system keeps coarse times (FAT and exFAT, some
//! network drives) a rewrite within one tick of its clock leaves them as they were. The checks up to the encode then trust
//! the file unread, so an encode can read changed bytes; the final verification reads every source in full and refuses the
//! export, so no file that mixes old and new pictures is published. Recovery after a restart reads everything in full too.

use super::{ArtifactIdentity, ExportDelivery};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// The file system's record of a file, read without reading the file: equal stamps are taken to mean nothing wrote to it
/// between them (see "What a stamp cannot see" above).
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

/// The stamp of the file at `path` as one string, for what the page keeps of a file (`file_record`). Refused where the file
/// system keeps no change time (Windows then answers 0): a rewrite that puts the write time back would leave such a stamp
/// as it was.
pub(super) fn record(path: &Path) -> Result<String, String> {
  let Stamp { size, written, changed, volume, file } = stamp(path)?;
  if changed == 0 { return Err("the file system keeps no change time".into()); }
  Ok(format!("{size}:{written}:{changed}:{volume}:{file}"))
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
  /// By export, then path: a source is trusted only for the export that hashed it, and only while that export is open.
  sources: Mutex<Exports>,
  /// By the worker's own file: the bundled ffmpeg, once per launch.
  workers: Mutex<HashMap<PathBuf, (ArtifactIdentity, Stamp)>>,
}

/// The exports that may still remember what they hash, each under the number it was opened with.
#[derive(Default)]
struct Exports {
  open: HashMap<String, Opened>,
  /// The last number given: an id opened again after it was forgotten (a new export under an old id) gets a new one, so an
  /// old lease never matches it.
  opened: u64,
}

struct Opened {
  generation: u64,
  files: HashMap<PathBuf, (ArtifactIdentity, Stamp)>,
}

/// Leave to remember what one export hashes, from `open`. It is void from the start for an export that can no longer be
/// checked, and becomes void when the export is forgotten, even while a hash made under it is still running.
pub(super) struct Lease {
  id: String,
  generation: Option<u64>,
}

impl Fingerprints {
  /// The lease for export `id`, decided under the deliveries' lock, the one under which an export is cancelled and retired
  /// (`complete_delivery` forgets it while holding it). Only an export that can still be checked (prepared or verified, and
  /// not retired) gets a live one: no new lease is live for an export that is cancelled, failed, published or retired.
  pub(super) fn open(&self, deliveries: &MutexGuard<'_, HashMap<String, ExportDelivery>>, id: &str) -> Lease {
    let checkable = deliveries.get(id)
      .is_some_and(|delivery| !delivery.followups_done && matches!(delivery.state.as_str(), "prepared" | "verified"));
    if !checkable { return Lease { id: id.to_string(), generation: None }; }
    let mut exports = self.sources.lock().unwrap_or_else(|error| error.into_inner());
    let generation = match exports.open.get(id) {
      Some(opened) => opened.generation,
      None => {
        exports.opened += 1;
        let generation = exports.opened;
        exports.open.insert(id.to_string(), Opened { generation, files: HashMap::new() });
        generation
      }
    };
    Lease { id: id.to_string(), generation: Some(generation) }
  }

  /// Export `id`'s source at `path` is the one fingerprinted `expected` in this launch, by a stamp that has not moved since.
  /// False whenever that cannot be shown without reading it: never fingerprinted in this launch, a different fingerprint,
  /// a stamp that moved or cannot be read, an export forgotten since.
  pub(super) fn source_unchanged(&self, id: &str, path: &Path, expected: &ArtifactIdentity) -> bool {
    let known = self.sources.lock().unwrap_or_else(|error| error.into_inner())
      .open.get(id).and_then(|opened| opened.files.get(path)).cloned();
    known.is_some_and(|(identity, recorded)| same(&identity, expected) && stamp(path).is_ok_and(|now| now == recorded))
  }

  /// Hash a source of the lease's export at `path` in full with `hash` and remember it with its stamp, when the stamp held
  /// still while it was read (a file written meanwhile is hashed in full again next time) and the lease is still live once
  /// the hash is done. That last check and the insert share the lock `forget` takes, so an export retired while its file was
  /// being read gets nothing back.
  pub(super) fn hash_source(&self, lease: &Lease, path: &Path, hash: impl FnOnce() -> Result<ArtifactIdentity, String>)
    -> Result<ArtifactIdentity, String> {
    let Some(generation) = lease.generation else { return hash() };
    let before = stamp(path);
    let identity = hash()?;
    if let (Ok(before), Ok(after)) = (before, stamp(path)) {
      if before == after {
        let mut exports = self.sources.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(opened) = exports.open.get_mut(&lease.id).filter(|opened| opened.generation == generation) {
          opened.files.insert(path.to_path_buf(), (identity.clone(), after));
        }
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

  /// Export `id` is retired: what it hashed is dropped and its lease is void, so a hash still running for it remembers nothing.
  /// Called under the deliveries' lock, once the export is past every check (`complete_delivery`).
  pub(super) fn forget(&self, id: &str) {
    self.sources.lock().unwrap_or_else(|error| error.into_inner()).open.remove(id);
  }
}

fn same(left: &ArtifactIdentity, right: &ArtifactIdentity) -> bool { left.sha256 == right.sha256 && left.size == right.size }
