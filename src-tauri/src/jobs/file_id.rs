//! What a file is to its disk, for an export whose drive may leave and come back. A path says where a file was, not that it is
//! still the one the export made: another disk can take the drive letter, and another file the name.
use std::path::Path;

/// A file's disk (its volume serial number) and, where the disk numbers its files for good (NTFS, ReFS; FAT and exFAT renumber
/// them), its number there.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FileId {
  pub volume: u32,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub index: Option<u64>,
}

impl FileId {
  /// Whether `now` is the file this one was taken of.
  pub fn same(&self, now: &FileId) -> bool {
    self.volume == now.volume && self.index.is_none_or(|index| now.index == Some(index))
  }

  /// The identity of what is at `path`; None where the disk tells none, and always off Windows.
  pub fn at(path: &Path) -> std::io::Result<Option<FileId>> {
    #[cfg(windows)]
    {
      use std::os::windows::fs::OpenOptionsExt;
      let mut options = std::fs::OpenOptions::new();
      options.access_mode(0).custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS);
      super::ask_disk(path, |path| options.open(path)).map(|file| Self::of(&file))
    }
    #[cfg(not(windows))]
    {
      let _ = path;
      Ok(None)
    }
  }

  /// The identity of an open file or folder.
  pub fn of(file: &std::fs::File) -> Option<FileId> {
    #[cfg(windows)]
    {
      use std::os::windows::io::AsRawHandle;
      use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, GetVolumeInformationByHandleW,
        BY_HANDLE_FILE_INFORMATION};
      const FILE_SUPPORTS_HARD_LINKS: u32 = 0x0040_0000;
      let handle = file.as_raw_handle();
      let mut information = BY_HANDLE_FILE_INFORMATION::default();
      let mut flags = 0u32;
      // SAFETY: the handle stays open for both calls, and every out-pointer is valid for its call.
      unsafe {
        if GetFileInformationByHandle(handle, &mut information) == 0 || information.dwVolumeSerialNumber == 0 { return None; }
        if GetVolumeInformationByHandleW(handle, std::ptr::null_mut(), 0, std::ptr::null_mut(), std::ptr::null_mut(), &mut flags,
          std::ptr::null_mut(), 0) == 0 { flags = 0; }
      }
      let index = (flags & FILE_SUPPORTS_HARD_LINKS != 0)
        .then(|| (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow));
      Some(FileId { volume: information.dwVolumeSerialNumber, index })
    }
    #[cfg(not(windows))]
    {
      let _ = file;
      None
    }
  }
}
