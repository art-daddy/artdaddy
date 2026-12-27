//! A stable identifier for THIS computer, for the server's free-credit rule (one grant per computer).
//!
//! The operating system's own machine ID is read here and never leaves this module. The page
//! receives only a SHA-256 of it under an app-specific prefix (64 hexadecimal characters), and asks
//! for it only once the server has asked for it (src/api/device.ts). Nothing is written to disk and
//! nothing is kept between calls: the page keeps the answer for the account and server that asked,
//! and no longer, so this side keeps none of its own.
//! When no usable ID can be read the answer is `None` and the app sends nothing at all: there is
//! deliberately no random fallback, because a reinstall would then mint a fresh identity.

use sha2::{Digest, Sha256};

/// Mixed into the hash so that it is not the bare SHA-256 of the machine ID, which any other
/// program on the computer could also compute and compare.
const DOMAIN: &str = "artdaddy-device-v1:";

/// Is this a machine ID worth hashing? Rejects empty and placeholder values (an all-zero GUID, a
/// repeated character), which cloned or half-installed systems carry and which would make every
/// such computer look like the same one.
fn plausible(id: &str) -> bool {
  if !(16..=64).contains(&id.len()) {
    return false;
  }
  if !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
    return false;
  }
  let mut distinct: Vec<u8> = id.bytes().filter(|b| *b != b'-').collect();
  distinct.sort_unstable();
  distinct.dedup();
  distinct.len() >= 4
}

fn to_hex(bytes: &[u8]) -> String {
  bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The device hash for one machine ID, or `None` when the ID is not plausible. Case and
/// surrounding whitespace do not matter: macOS prints its UUID in capitals, Windows in lower case.
pub fn device_hash_of(machine_id: &str) -> Option<String> {
  let id = machine_id.trim().to_ascii_lowercase();
  if !plausible(&id) {
    return None;
  }
  let mut hasher = Sha256::new();
  hasher.update(DOMAIN.as_bytes());
  hasher.update(id.as_bytes());
  Some(to_hex(&hasher.finalize()))
}

/// Windows: `MachineGuid`, written when the system is installed. Read from the 64-bit view of the
/// registry whatever this process is, so a 32-bit build could not see a different value.
#[cfg(windows)]
fn machine_id() -> Option<String> {
  use windows_sys::Win32::Foundation::ERROR_SUCCESS;
  use windows_sys::Win32::System::Registry::{
    RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY,
  };

  let subkey: Vec<u16> = "SOFTWARE\\Microsoft\\Cryptography\0".encode_utf16().collect();
  let value: Vec<u16> = "MachineGuid\0".encode_utf16().collect();
  let flags = RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY;

  let mut bytes: u32 = 0;
  // SAFETY: both names are NUL-terminated and outlive the call; a null data pointer asks only for
  // the size.
  let status = unsafe {
    RegGetValueW(
      HKEY_LOCAL_MACHINE,
      subkey.as_ptr(),
      value.as_ptr(),
      flags,
      std::ptr::null_mut(),
      std::ptr::null_mut(),
      &mut bytes,
    )
  };
  if status != ERROR_SUCCESS || bytes == 0 || bytes > 1024 {
    return None;
  }
  let mut buffer: Vec<u16> = vec![0; (bytes as usize).div_ceil(2)];
  let mut written = bytes;
  // SAFETY: `buffer` holds at least `bytes` bytes and `written` says so.
  let status = unsafe {
    RegGetValueW(
      HKEY_LOCAL_MACHINE,
      subkey.as_ptr(),
      value.as_ptr(),
      flags,
      std::ptr::null_mut(),
      buffer.as_mut_ptr().cast::<core::ffi::c_void>(),
      &mut written,
    )
  };
  if status != ERROR_SUCCESS {
    return None;
  }
  let units = (written as usize / 2).min(buffer.len());
  let text = String::from_utf16_lossy(&buffer[..units]);
  Some(text.trim_end_matches('\0').to_string())
}

/// The `IOPlatformUUID` out of what `ioreg -rd1 -c IOPlatformExpertDevice` prints.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_ioreg(text: &str) -> Option<String> {
  text.lines().find_map(|line| {
    let (key, value) = line.split_once('=')?;
    if key.trim() != "\"IOPlatformUUID\"" {
      return None;
    }
    let value = value.trim().strip_prefix('"')?.strip_suffix('"')?;
    Some(value.to_string())
  })
}

#[cfg(target_os = "macos")]
fn machine_id() -> Option<String> {
  let output = std::process::Command::new("/usr/sbin/ioreg")
    .args(["-rd1", "-c", "IOPlatformExpertDevice"])
    .output()
    .ok()?;
  if !output.status.success() {
    return None;
  }
  parse_ioreg(&String::from_utf8_lossy(&output.stdout))
}

/// Linux and the other Unixes: the ID systemd (or dbus) wrote at install time.
#[cfg(all(unix, not(target_os = "macos")))]
fn machine_id() -> Option<String> {
  ["/etc/machine-id", "/var/lib/dbus/machine-id"]
    .iter()
    .find_map(|path| std::fs::read_to_string(path).ok())
}

#[cfg(not(any(windows, unix)))]
fn machine_id() -> Option<String> {
  None
}

/// Read and hash now. Nothing is kept between calls: the page keeps the answer only as long as the account and the
/// server that asked for it (src/api/device.ts) and drops it the moment either changes, so nothing here may outlive
/// that. A failed read is not kept either: the next call simply reads again.
fn hash_now(read_id: impl FnOnce() -> Option<String>) -> Option<String> {
  read_id().as_deref().and_then(device_hash_of)
}

pub fn current() -> Option<String> {
  hash_now(machine_id)
}

/// The hash the app sends as `X-ArtDaddy-Device`, or `None` when this computer has no usable ID.
/// On a blocking thread: on macOS each call starts a process (the page asks once per account and server).
#[tauri::command]
pub async fn device_hash() -> Option<String> {
  tauri::async_runtime::spawn_blocking(current)
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
  use super::*;

  const ID: &str = "0123456789abcdef0123456789abcdef";

  // Computed independently (Python hashlib), never from this code.
  const KNOWN: &str = "cbcb5e654957c980e9ab0d4e1514b2a834be881d4f989e95737fe0833cca82e2";
  const KNOWN_BARE_SHA256: &str = "3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9";
  const KNOWN_GUID: &str = "d8ddd9aa33de08302b0f3d8a1e1ce2da78003a554d442fe41e94355e04738c74";

  #[test]
  fn the_hash_is_the_sha256_of_the_domain_and_the_id() {
    assert_eq!(device_hash_of(ID).as_deref(), Some(KNOWN));
    assert_eq!(
      device_hash_of("abcdef01-2345-6789-abcd-ef0123456789").as_deref(),
      Some(KNOWN_GUID)
    );
  }

  #[test]
  fn the_hash_is_not_the_bare_sha256_of_the_machine_id() {
    let hash = device_hash_of(ID).unwrap();
    assert_ne!(hash, KNOWN_BARE_SHA256);
  }

  #[test]
  fn the_hash_is_exactly_what_the_server_accepts_sixty_four_lower_case_hex_characters() {
    for id in [ID, "ABCDEF01-2345-6789-ABCD-EF0123456789", "a1b2c3d4e5f60718a1b2c3d4e5f60718"] {
      let hash = device_hash_of(id).unwrap();
      assert_eq!(hash.len(), 64);
      assert!(hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    }
  }

  #[test]
  fn case_does_not_change_the_hash() {
    let plain = device_hash_of("abcdef01-2345-6789-abcd-ef0123456789");
    assert_eq!(device_hash_of("ABCDEF01-2345-6789-ABCD-EF0123456789"), plain);
  }

  #[test]
  fn surrounding_whitespace_does_not_change_the_hash() {
    let plain = device_hash_of("abcdef01-2345-6789-abcd-ef0123456789");
    assert_eq!(device_hash_of("  abcdef01-2345-6789-abcd-ef0123456789\r\n"), plain);
  }

  #[test]
  fn two_different_computers_get_different_hashes() {
    assert_ne!(
      device_hash_of("abcdef01-2345-6789-abcd-ef0123456789"),
      device_hash_of("abcdef01-2345-6789-abcd-ef012345678a")
    );
  }

  #[test]
  fn an_id_made_of_a_repeated_pattern_is_refused_not_hashed() {
    for placeholder in [
      "00000000-0000-0000-0000-000000000000",
      "00000000000000000000000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "abababababababababababababababab",
    ] {
      assert_eq!(device_hash_of(placeholder), None, "{placeholder:?}");
    }
  }

  #[test]
  fn an_id_of_the_wrong_length_is_refused_not_hashed() {
    for odd in [
      "",
      "   ",
      "unknown",
      "short",
      "0123456789abcde",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0",
    ] {
      assert_eq!(device_hash_of(odd), None, "{odd:?}");
    }
  }

  #[test]
  fn an_id_with_anything_but_letters_digits_and_dashes_is_refused() {
    for odd in [
      "0123456789abcdef 0123456789abcdef",
      "0123456789abcdef\n0123456789abcdef",
      "0123456789abcdef_0123456789abcdef",
      "0123456789abcdefé0123456789abcdef",
      "{abcdef01-2345-6789-abcd-ef0123456789}",
    ] {
      assert_eq!(device_hash_of(odd), None, "{odd:?}");
    }
  }

  #[test]
  fn the_platform_uuid_is_found_in_what_ioreg_prints() {
    let output = "+-o Root  <class IORegistryEntry, id 0x100000100, retain 20>\n\
      \x20 +-o MacBookPro18,3  <class IOPlatformExpertDevice, id 0x10000020f, registered, matched, active>\n\
      \x20   {\n\
      \x20     \"IOPolledInterface\" = \"AppleARMWatchdogTimer is not serializable\"\n\
      \x20     \"IOPlatformSerialNumber\" = \"C02XXXXXXXXX\"\n\
      \x20     \"IOPlatformUUID\" = \"ABCDEF01-2345-6789-ABCD-EF0123456789\"\n\
      \x20     \"manufacturer\" = <\"Apple Inc.\">\n\
      \x20   }\n";
    assert_eq!(
      parse_ioreg(output).as_deref(),
      Some("ABCDEF01-2345-6789-ABCD-EF0123456789")
    );
  }

  #[test]
  fn ioreg_output_without_a_platform_uuid_gives_nothing_not_the_serial_number() {
    assert_eq!(parse_ioreg("\"IOPlatformSerialNumber\" = \"C02XXXXXXXXX\"\n"), None);
    assert_eq!(parse_ioreg("\"IOPlatformUUID\" = <not a string>\n"), None);
    assert_eq!(parse_ioreg(""), None);
  }

  // The page drops the hash when the account or the server changes, so this side must not hand back one it read
  // earlier: every call reads the machine again, and a read that found nothing is not remembered either.
  #[test]
  fn every_call_reads_the_machine_again_and_keeps_nothing() {
    let reads = std::cell::Cell::new(0);
    let read = |id: Option<&str>| {
      reads.set(reads.get() + 1);
      id.map(str::to_string)
    };
    let first = "abcdef01-2345-6789-abcd-ef0123456789";
    let second = "fedcba98-7654-3210-fedc-ba9876543210";
    assert_eq!(hash_now(|| read(Some(first))), device_hash_of(first));
    assert_eq!(hash_now(|| read(Some(second))), device_hash_of(second));
    assert_eq!(hash_now(|| read(None)), None);
    assert_eq!(hash_now(|| read(Some(first))), device_hash_of(first));
    assert_eq!(reads.get(), 4);
  }

  // The unsafe registry read is the one part no table test can reach: on Windows every
  // installation has a MachineGuid, so a `None` here means the read itself is broken. Nothing here
  // prints the ID or its hash, even on failure: a test log must not carry a computer's identifier.
  #[cfg(windows)]
  #[test]
  fn windows_has_a_readable_machine_guid_and_it_hashes() {
    let id = machine_id();
    assert!(id.is_some(), "MachineGuid could not be read");
    let id = id.unwrap_or_default();
    assert!(device_hash_of(&id).is_some(), "MachineGuid is not plausible");
    assert!(machine_id().as_deref() == Some(id.as_str()), "the value is not stable");
    assert_eq!(current().map(|h| h.len()), Some(64));
  }
}
