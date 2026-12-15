// What an export's processes have used so far, printed on the job's output so the page can tell an export that is
// busy from one that has stopped (src/timeline/exportActivity.ts reads the line). One mark at once and then one every
// few seconds: `artdaddy_cpu=<processor ms>,<bytes read>,<page faults>,<bytes written to the output>`, all counted from
// the first process's start and never going down. The page faults show an export the PC is starving of memory (it
// pages while its processor time stays low); the bytes written show one whose output cannot be written as fast as it is
// made (ffmpeg waits on the writer, and its own progress lines stand still while the file still grows).
//
// It runs on a thread of its own, beside `Control::watch` and never inside it: `watch` is the memory guard, the PC
// floor and the execution deadline, and a reader that blocks or panics here must not be able to delay any of them.
// A reading that cannot be taken says nothing, and the page reads silence as "unknown": it never stops an export for
// being idle on silence.
use super::{Control, JobSpec, Observer, ProcEvent};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

/// How often a mark is printed. The page wants one at least every 20 s and keeps the last 48.
pub(super) const MARK_EVERY: Duration = Duration::from_secs(5);
/// The largest counter the page takes as real (2^53, `ACTIVITY_COUNTER_MAX`): a bigger one is brought down to it.
const COUNTER_MAX: u64 = 1 << 53;
/// Processor ticks in /proc are in USER_HZ, 100 a second on every Linux the app runs on.
const MS_PER_TICK: u64 = 10;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Used {
  /// Processor time, user plus kernel, in milliseconds.
  pub cpu_ms: u64,
  /// Bytes the processes have read.
  pub read_bytes: u64,
  /// Page faults the processes have taken.
  pub faults: u64,
  /// Bytes written to the export's output file. Not summed over the workers: it is the file's, read at each look.
  pub written: u64,
}

/// The line the page reads, newline included.
pub(super) fn mark_line(used: Used) -> String {
  format!("artdaddy_cpu={},{},{},{}\n", used.cpu_ms.min(COUNTER_MAX), used.read_bytes.min(COUNTER_MAX),
    used.faults.min(COUNTER_MAX), used.written.min(COUNTER_MAX))
}

/// Whether this job prints marks: an export (the page reads them nowhere else) that the page has not switched off
/// (`activityMarks`, the `idle_rule` switch; silence means on).
pub(super) fn wanted(spec: &JobSpec) -> bool {
  spec.lane == super::super::EXPORT_LANE &&
    spec.meta.get("activityMarks").and_then(|value| value.as_bool()).unwrap_or(true)
}

/// Totals over workers that come and go. A worker that exits keeps what it had used at the last look in the total, so
/// the total never goes down; a counter that went down belongs to a new process under a reused id, which counts from
/// zero again.
#[derive(Default)]
pub(super) struct Tally {
  total: Used,
  seen: HashMap<u32, Used>,
}

fn rise(before: u64, now: u64) -> u64 { if now >= before { now - before } else { now } }

impl Tally {
  pub(super) fn fold(&mut self, live: &[(u32, Used)]) -> Used {
    for (id, now) in live {
      let before = self.seen.insert(*id, *now).unwrap_or_default();
      self.total.cpu_ms = self.total.cpu_ms.saturating_add(rise(before.cpu_ms, now.cpu_ms));
      self.total.read_bytes = self.total.read_bytes.saturating_add(rise(before.read_bytes, now.read_bytes));
      self.total.faults = self.total.faults.saturating_add(rise(before.faults, now.faults));
    }
    let live: HashSet<u32> = live.iter().map(|(id, _)| *id).collect();
    self.seen.retain(|id, _| live.contains(id));
    self.total
  }
}

/// Processor time, in ms, from the text of `/proc/<pid>/stat`: the user and system ticks, fields 14 and 15, counted
/// after the command name, which may hold spaces and brackets of its own.
fn parse_stat(text: &str) -> Option<u64> {
  let after_name = &text[text.rfind(')')? + 1..];
  let mut fields = after_name.split_whitespace();
  let user: u64 = fields.nth(11)?.parse().ok()?;
  let system: u64 = fields.next()?.parse().ok()?;
  user.checked_add(system)?.checked_mul(MS_PER_TICK)
}

/// Page faults, minor and major, from the text of `/proc/<pid>/stat`: fields 10 and 12, counted after the command name.
fn parse_faults(text: &str) -> Option<u64> {
  let after_name = &text[text.rfind(')')? + 1..];
  let mut fields = after_name.split_whitespace();
  let minor: u64 = fields.nth(7)?.parse().ok()?;
  let major: u64 = fields.nth(1)?.parse().ok()?;
  minor.checked_add(major)
}

/// Bytes read, from the text of `/proc/<pid>/io`: `rchar`, every byte the process asked to read, the ones the page cache
/// served included (the Windows counter counts the same).
fn parse_io(text: &str) -> Option<u64> {
  text.lines().find_map(|line| line.strip_prefix("rchar:")).and_then(|rest| rest.trim().parse().ok())
}

/// One live worker's use, or nothing when it cannot be read: Linux reads /proc, a Mac asks the kernel (mac_use).
fn worker_use(pid: u32) -> Option<Used> {
  if cfg!(target_os = "macos") { return mac_use(pid); }
  if !cfg!(target_os = "linux") { return None; }
  let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
  let io = std::fs::read_to_string(format!("/proc/{pid}/io")).ok()?;
  Some(Used { cpu_ms: parse_stat(&stat)?, read_bytes: parse_io(&io)?, faults: parse_faults(&stat)?, written: 0 })
}

/// Processor time in ms from Mach absolute time units and the Mach timebase: nanoseconds are ticks * numer / denom (1/1 on
/// Intel, 125/3 on Apple silicon). Nothing for a timebase that cannot be real.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn mach_ms(ticks: u64, numer: u32, denom: u32) -> Option<u64> {
  if numer == 0 || denom == 0 { return None; }
  u64::try_from(u128::from(ticks) * u128::from(numer) / u128::from(denom) / 1_000_000).ok()
}

/// One live worker's use on a Mac: its task's processor time and page faults (proc_pidinfo, PROC_PIDTASKINFO; the faults
/// of every kind, as Windows and Linux count them) and the bytes it read from the disk itself (proc_pid_rusage: a file the
/// system holds in memory is read with processor time instead). Both are allowed on a process of the same user without
/// any entitlement. Without them a Mac printed no marks, and its hung exports were stopped only at the long ceilings.
#[cfg(target_os = "macos")]
fn mac_use(pid: u32) -> Option<Used> {
  #[repr(C)]
  struct Timebase { numer: u32, denom: u32 }
  extern "C" { fn mach_timebase_info(info: *mut Timebase) -> libc::c_int; }
  let pid = libc::c_int::try_from(pid).ok()?;
  let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_taskinfo>()).ok()?;
  let mut task = std::mem::MaybeUninit::<libc::proc_taskinfo>::zeroed();
  // SAFETY: the buffer is one proc_taskinfo and the kernel is told its size; it answers with how much it wrote.
  if unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, task.as_mut_ptr().cast(), size) } != size { return None; }
  // SAFETY: the kernel wrote the whole of it.
  let task = unsafe { task.assume_init() };
  let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v2>::zeroed();
  // SAFETY: RUSAGE_INFO_V2 writes one rusage_info_v2, the size of the buffer.
  if unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast()) } != 0 { return None; }
  // SAFETY: the call succeeded, so the kernel filled it.
  let usage = unsafe { usage.assume_init() };
  let mut base = Timebase { numer: 0, denom: 0 };
  // SAFETY: a plain out-parameter.
  if unsafe { mach_timebase_info(&mut base) } != 0 { return None; }
  Some(Used {
    cpu_ms: mach_ms(task.pti_total_user.checked_add(task.pti_total_system)?, base.numer, base.denom)?,
    read_bytes: usage.ri_diskio_bytesread,
    faults: u64::try_from(task.pti_faults).ok()?,
    written: 0,
  })
}

#[cfg(not(target_os = "macos"))]
fn mac_use(_pid: u32) -> Option<Used> { None }

/// Every live worker, looked at one by one. One that cannot be read spoils the look: half a total would read as idle.
fn per_worker(control: &Control, tally: &mut Tally) -> Option<Used> {
  let children = control.state.lock().unwrap_or_else(|error| error.into_inner())
    .children.values().map(|worker| worker.child.clone()).collect::<Vec<_>>();
  let mut live = Vec::with_capacity(children.len());
  for child in &children {
    if child.try_wait().ok()?.is_some() { continue; }
    let pid = child.id();
    live.push((pid, worker_use(pid)?));
  }
  Some(tally.fold(&live))
}

/// What the export's processes have used so far, and what has been written to its output, or nothing when it cannot be
/// read.
fn read_use(control: &Control, tally: &mut Tally) -> Option<Used> {
  let used = match control.budget.accounting() {
    Ok((cpu_ms, read_bytes, faults)) => Some(Used { cpu_ms, read_bytes, faults, written: 0 }),
    // The job object counts the processes that have exited too; a failed query there is a failed look, not a reason to
    // count the workers by hand.
    Err(_) if cfg!(windows) => None,
    Err(_) => per_worker(control, tally),
  }?;
  Some(Used { written: control.output_written(), ..used })
}

/// One look now, then one every `every`, until the export settles. `read` runs without the control's lock, and `say`
/// is not called under it either.
fn run(control: &Control, every: Duration, mut read: impl FnMut() -> Option<Used>, say: impl Fn(String)) {
  let mut state = control.state.lock().unwrap_or_else(|error| error.into_inner());
  while !state.settled {
    drop(state);
    if let Some(used) = read() { say(mark_line(used)); }
    state = control.state.lock().unwrap_or_else(|error| error.into_inner());
    if state.settled { return; }
    state = control.settled.wait_timeout_while(state, every, |state| !state.settled)
      .unwrap_or_else(|error| error.into_inner()).0;
  }
}

/// Start the sampler for an export whose memory watch has just been started. A thread that cannot be made prints no
/// marks, which is the same as no reading.
pub(super) fn start(control: &Arc<Control>, observer: Observer) -> Option<JoinHandle<()>> {
  let control = control.clone();
  std::thread::Builder::new().name("export-activity".into()).spawn(move || {
    let mut tally = Tally::default();
    run(&control, MARK_EVERY, || read_use(&control, &mut tally), |text| observer(ProcEvent::Stdout(text)));
  }).ok()
}

#[cfg(test)]
mod tests {
  use super::*;
  use super::super::{spawn_single, StartGuard, TrackedChild, WorkerRole};
  use std::io::{BufRead, BufReader, Read, Write};
  use std::path::Path;
  use std::process::{ChildStderr, ChildStdin, ChildStdout};
  use std::sync::atomic::{AtomicU64, Ordering};
  use std::sync::{mpsc, Mutex};
  use std::time::Instant;

  const CHILD: [&str; 4] = ["--exact", "jobs::stream::activity::tests::activity_child", "--ignored", "--nocapture"];

  fn deadline() -> u64 { super::super::super::now_ms() + 120_000 }

  /// Whether this platform can read a live export's use at all.
  fn readable() -> bool { cfg!(any(windows, target_os = "linux", target_os = "macos")) }

  fn spin_for(duration: Duration) {
    let end = Instant::now() + duration;
    let mut x = 1u64;
    while Instant::now() < end {
      for _ in 0..10_000 { x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407); }
      std::hint::black_box(x);
    }
  }

  // The worker the real-process tests start again and again: this test binary, named by the folder it runs in. In any
  // other folder it does nothing, so a plain run of the ignored tests is harmless.
  #[test]
  #[ignore = "worker child of the activity tests; started by them"]
  fn activity_child() {
    let dir = std::env::current_dir().unwrap();
    let name = dir.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let Some(role) = name.strip_prefix("artdaddy-activity-qa-").and_then(|rest| rest.split('-').next()).map(str::to_owned) else { return };
    println!("activity-child-ready");
    std::io::stdout().flush().unwrap();
    match role.as_str() {
      "spin" => spin_for(Duration::from_secs(30)),
      "burst" => spin_for(Duration::from_millis(1500)),
      "pause" => std::thread::sleep(Duration::from_millis(1200)),
      "sleep" => { let _ = std::io::stdin().read(&mut [0u8; 1]); }
      // Touches fresh memory page by page, as an encoder the PC is paging in and out does: every page is a fault.
      "touch" => {
        let end = Instant::now() + Duration::from_secs(30);
        while Instant::now() < end {
          let mut block = vec![0u8; 32 << 20];
          for page in block.chunks_mut(4096) { page[0] = 1; }
          std::hint::black_box(&block);
        }
      }
      "read" => {
        let end = Instant::now() + Duration::from_secs(30);
        let mut buffer = vec![0u8; 1 << 20];
        while Instant::now() < end {
          let mut file = std::fs::File::open("data.bin").unwrap();
          while file.read(&mut buffer).unwrap() != 0 {}
        }
      }
      _ => {}
    }
  }

  fn directory(role: &str) -> tempfile::TempDir {
    tempfile::Builder::new().prefix(&format!("artdaddy-activity-qa-{role}-")).tempdir().unwrap()
  }

  /// A worker started the way the engines start one, through the control, so it is in the control's job.
  struct Worker {
    tracked: TrackedChild,
    _input: ChildStdin,
    _errors: ChildStderr,
    _output: BufReader<ChildStdout>,
  }

  fn worker(control: &Arc<Control>, dir: &Path, role: WorkerRole) -> Worker {
    let args = CHILD.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    let guard: StartGuard = Arc::new(|| Ok(()));
    let tracked = control.spawn(&std::env::current_exe().unwrap(), &args, dir.to_str(), true, role, &guard).unwrap();
    let input = tracked.child().take_stdin().unwrap();
    let output = tracked.child().take_stdout().unwrap();
    let errors = tracked.child().take_stderr().unwrap();
    let mut output = BufReader::new(output);
    let mut line = String::new();
    loop {
      line.clear();
      assert_ne!(output.read_line(&mut line).unwrap(), 0, "the activity child exited before it was ready");
      if line.contains("activity-child-ready") { break; }
    }
    Worker { tracked, _input: input, _errors: errors, _output: output }
  }

  fn control() -> Arc<Control> { Arc::new(Control::new(Some(deadline()), None).unwrap()) }

  fn sample(control: &Control, tally: &mut Tally) -> Used {
    read_use(control, tally).expect("a live export's use can be read on this platform")
  }

  fn rose(after: u64, before: u64) -> u64 { after.checked_sub(before).expect("a counter went down") }

  /// Takes a look every 50 ms until `done` says what was wanted has happened, for at most 30 s; the last look and whether it
  /// happened. A PC under load may give a worker a small share of a core, so a test waits for the work to be done and does
  /// not wait for a time to pass.
  fn wait_for(control: &Control, tally: &mut Tally, done: impl Fn(Used) -> bool) -> (Used, bool) {
    let end = Instant::now() + Duration::from_secs(30);
    loop {
      let used = sample(control, tally);
      if done(used) { return (used, true); }
      if Instant::now() >= end { return (used, false); }
      std::thread::sleep(Duration::from_millis(50));
    }
  }

  fn parse(line: &str) -> Option<(u64, u64)> {
    parse_all(line).map(|used| (used.cpu_ms, used.read_bytes))
  }

  fn parse_all(line: &str) -> Option<Used> {
    let numbers = line.strip_prefix("artdaddy_cpu=")?.strip_suffix('\n')?.split(',')
      .map(|number| number.parse::<u64>().ok()).collect::<Option<Vec<_>>>()?;
    let [cpu_ms, read_bytes, faults, written] = numbers[..] else { return None };
    Some(Used { cpu_ms, read_bytes, faults, written })
  }

  /// Waits until `done` says yes, looking every 5 ms for at most `limit`; whether it did. A sampler on a busy PC looks
  /// later than it was told to, never less often per look, so a test counts the looks it needs instead of the time it
  /// takes to get them (5 looks in half a second at a 30 ms interval failed on a busy macOS runner).
  fn until(limit: Duration, done: impl Fn() -> bool) -> bool {
    let end = Instant::now() + limit;
    while !done() {
      if Instant::now() >= end { return false; }
      std::thread::sleep(Duration::from_millis(5));
    }
    true
  }

  fn xorshift(seed: &mut u64) -> u64 {
    *seed ^= *seed << 13;
    *seed ^= *seed >> 7;
    *seed ^= *seed << 17;
    *seed
  }

  #[test]
  fn the_mark_is_one_line_of_four_whole_numbers_and_never_passes_what_the_page_takes_as_real() {
    assert_eq!(mark_line(Used { cpu_ms: 1500, read_bytes: 42, faults: 7, written: 9000 }), "artdaddy_cpu=1500,42,7,9000\n");
    assert_eq!(mark_line(Used::default()), "artdaddy_cpu=0,0,0,0\n");
    assert_eq!(mark_line(Used { cpu_ms: u64::MAX, read_bytes: COUNTER_MAX + 1, faults: u64::MAX, written: COUNTER_MAX + 2 }),
      "artdaddy_cpu=9007199254740992,9007199254740992,9007199254740992,9007199254740992\n");
    let mut seed = 0x2545_F491_4F6C_DD1Du64;
    let wide = |seed: &mut u64| xorshift(seed) >> (xorshift(seed) % 64);
    for _ in 0..2000 {
      let used = Used { cpu_ms: wide(&mut seed), read_bytes: wide(&mut seed), faults: wide(&mut seed), written: wide(&mut seed) };
      let line = mark_line(used);
      assert_eq!(parse_all(&line), Some(Used { cpu_ms: used.cpu_ms.min(COUNTER_MAX), read_bytes: used.read_bytes.min(COUNTER_MAX),
        faults: used.faults.min(COUNTER_MAX), written: used.written.min(COUNTER_MAX) }), "{line:?}");
      assert_eq!(line.matches('\n').count(), 1, "one line: {line:?}");
    }
  }

  #[test]
  fn a_tally_counts_a_worker_it_first_sees_at_what_it_has_already_used_and_never_falls_whatever_the_workers_do() {
    let mut tally = Tally::default();
    assert_eq!(tally.fold(&[(7, Used { cpu_ms: 400, read_bytes: 9, ..Used::default() })]), Used { cpu_ms: 400, read_bytes: 9, ..Used::default() });
    assert_eq!(tally.fold(&[(7, Used { cpu_ms: 900, read_bytes: 9, ..Used::default() })]), Used { cpu_ms: 900, read_bytes: 9, ..Used::default() });
    // The worker is gone: what it used stays.
    assert_eq!(tally.fold(&[]), Used { cpu_ms: 900, read_bytes: 9, ..Used::default() });
    let mut seed = 0x9E37_79B9_7F4A_7C15u64;
    for _ in 0..400 {
      let mut tally = Tally::default();
      let mut total = Used::default();
      let mut live: Vec<(u32, Used)> = Vec::new();
      for _ in 0..60 {
        match xorshift(&mut seed) % 5 {
          0 if live.len() < 3 => {
            let id = (xorshift(&mut seed) % 6) as u32;
            if live.iter().all(|(other, _)| *other != id) {
              live.push((id, Used { cpu_ms: xorshift(&mut seed) % 50, read_bytes: xorshift(&mut seed) % 50, ..Used::default() }));
            }
          }
          1 if !live.is_empty() => { let index = xorshift(&mut seed) as usize % live.len(); live.remove(index); }
          // An id reused by a new process: its counters start again from a small number.
          2 if !live.is_empty() => {
            let index = xorshift(&mut seed) as usize % live.len();
            live[index].1 = Used { cpu_ms: xorshift(&mut seed) % 20, read_bytes: xorshift(&mut seed) % 20, ..Used::default() };
          }
          _ => for (_, used) in live.iter_mut() {
            used.cpu_ms += xorshift(&mut seed) % 100;
            used.read_bytes += xorshift(&mut seed) % 100;
          },
        }
        let now = tally.fold(&live);
        assert!(now.cpu_ms >= total.cpu_ms && now.read_bytes >= total.read_bytes, "the total fell from {total:?} to {now:?}");
        total = now;
      }
    }
  }

  #[test]
  fn proc_text_is_read_by_field_and_a_command_name_cannot_move_the_fields() {
    let stat = "4242 (a b) c) S 1 4242 4242 0 -1 4194304 1000 0 0 0 150 50 0 0 20 0 1 0 12345 123456 789 18446744073709551615";
    assert_eq!(parse_stat(stat), Some(2000));
    assert_eq!(parse_stat("1 (x) R 0 0 0 0 0 0 0 0 0 0 0 0 0 0"), Some(0));
    // Minor faults are field 10 and major ones field 12; the children's (11 and 13) are not this process's.
    assert_eq!(parse_faults("4242 (a b) c) S 1 4242 4242 0 -1 4194304 1000 77 25 99 150 50"), Some(1025));
    let io = "rchar: 1234\nwchar: 5\nsyscr: 1\nsyscw: 1\nread_bytes: 77\nwrite_bytes: 0\ncancelled_write_bytes: 0\n";
    assert_eq!(parse_io(io), Some(1234));
  }

  #[test]
  fn a_tally_counts_page_faults_like_processor_time_and_leaves_the_written_bytes_to_the_look() {
    let mut tally = Tally::default();
    let one = |faults| Used { cpu_ms: 1, read_bytes: 1, faults, written: 123 };
    assert_eq!(tally.fold(&[(7, one(500)), (8, one(20))]).faults, 520);
    // A worker that is gone keeps its faults in the total; one that reuses an id counts from zero again.
    assert_eq!(tally.fold(&[(8, one(30))]).faults, 530);
    assert_eq!(tally.fold(&[(8, one(5))]).faults, 535);
    assert_eq!(tally.fold(&[(8, one(5))]).written, 0, "the bytes written are the file's, not a sum over workers");
  }

  #[test]
  fn an_export_with_no_output_of_its_own_has_written_nothing() {
    assert_eq!(control().output_written(), 0);
  }

  #[test]
  fn text_that_is_not_proc_text_reads_as_nothing() {
    for text in ["", "no brackets here", "1 (x)", "1 (x) S 1 2", "1 (x) S 1 2 3 4 5 6 7 8 9 10 11 a b", "1 (x) S 1 2 3 4 5 6 7 8 9 10 11 -5 7"] {
      assert_eq!(parse_stat(text), None, "{text:?}");
    }
    for text in ["", "rchar:", "rchar: x", "rchar: -1", "wchar: 5\nread_bytes: 7\n", "rchar:99999999999999999999999"] {
      assert_eq!(parse_io(text), None, "{text:?}");
    }
  }

  #[test]
  fn the_sampler_prints_its_first_mark_at_once_and_stops_the_moment_the_export_settles() {
    let control = control();
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let kept = lines.clone();
    let reads = Arc::new(AtomicU64::new(0));
    let counted = reads.clone();
    let sampler = {
      let control = control.clone();
      std::thread::spawn(move || run(&control, Duration::from_secs(60),
        || { let n = counted.fetch_add(1, Ordering::SeqCst); Some(Used { cpu_ms: n, read_bytes: n, ..Used::default() }) },
        |text| kept.lock().unwrap().push(text)))
    };
    // The interval is a minute: a first mark that waited for it does not come within half of one.
    assert!(until(Duration::from_secs(30), || !lines.lock().unwrap().is_empty()), "the first mark is left waiting for the interval");
    assert_eq!(lines.lock().unwrap().clone(), vec!["artdaddy_cpu=0,0,0,0\n".to_owned()], "one mark, and the second look waits for the interval");
    let settled = Instant::now();
    control.settle().unwrap();
    sampler.join().unwrap();
    assert!(settled.elapsed() < Duration::from_secs(5), "a settled export waited out the interval before its sampler ended");
    assert_eq!(lines.lock().unwrap().len(), 1);
    assert_eq!(reads.load(Ordering::SeqCst), 1, "no look is taken after the export settled");
  }

  #[test]
  fn the_sampler_prints_one_mark_a_look_and_says_nothing_for_a_look_that_failed() {
    let control = control();
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let kept = lines.clone();
    let reads = Arc::new(AtomicU64::new(0));
    let counted = reads.clone();
    let looked = Arc::new(Mutex::new(Vec::<Instant>::new()));
    let when = looked.clone();
    let interval = Duration::from_millis(30);
    let sampler = {
      let control = control.clone();
      std::thread::spawn(move || run(&control, interval,
        || {
          when.lock().unwrap().push(Instant::now());
          let n = counted.fetch_add(1, Ordering::SeqCst);
          (n % 2 == 0).then_some(Used { cpu_ms: n * 10, read_bytes: n, ..Used::default() })
        },
        |text| kept.lock().unwrap().push(text)))
    };
    // Six looks take 150 ms at this interval. Ten seconds is far beyond any busy PC, and far short of the 25 s they would
    // take at the five-second interval the app uses, so a sampler that ignores the interval it is given still fails.
    let enough = until(Duration::from_secs(10), || reads.load(Ordering::SeqCst) >= 6);
    control.settle().unwrap();
    sampler.join().unwrap();
    let lines = lines.lock().unwrap().clone();
    let reads = reads.load(Ordering::SeqCst);
    assert!(enough, "the sampler looked only {reads} times in 10 s at a 30 ms interval");
    let looked = looked.lock().unwrap().clone();
    assert_eq!(looked.len() as u64, reads);
    assert!(looked.windows(2).all(|pair| pair[1] - pair[0] >= interval),
      "the sampler looked again before its interval had passed: {:?}", looked.windows(2).map(|pair| pair[1] - pair[0]).collect::<Vec<_>>());
    assert_eq!(lines.len() as u64, (reads + 1) / 2, "a failed look printed something, or a good one did not: {lines:?}");
    let numbers = lines.iter().map(|line| parse(line).unwrap_or_else(|| panic!("not a mark: {line:?}"))).collect::<Vec<_>>();
    assert!(numbers.windows(2).all(|pair| pair[0].0 <= pair[1].0 && pair[0].1 <= pair[1].1), "{numbers:?}");
  }

  #[test]
  fn a_spinning_worker_reads_as_busy_and_a_sleeping_one_as_idle() {
    if !readable() { return; }
    let spin_dir = directory("spin");
    let spinning = control();
    let _spinner = worker(&spinning, spin_dir.path(), WorkerRole::Single);
    let mut tally = Tally::default();
    let before = sample(&spinning, &mut tally);
    let (after, busy) = wait_for(&spinning, &mut tally, |used| used.cpu_ms >= before.cpu_ms + 200);
    assert!(busy, "a worker that spins never showed 200 ms of processor: {before:?} then {after:?}");
    spinning.stop();

    let sleep_dir = directory("sleep");
    let sleeping = control();
    let _sleeper = worker(&sleeping, sleep_dir.path(), WorkerRole::Single);
    let mut tally = Tally::default();
    let before = sample(&sleeping, &mut tally);
    std::thread::sleep(Duration::from_millis(1500));
    let after = sample(&sleeping, &mut tally);
    let cpu = rose(after.cpu_ms, before.cpu_ms);
    assert!(cpu <= 150, "a worker that slept for 1.5 s used {cpu} ms of processor");
    sleeping.stop();
  }

  #[test]
  fn a_worker_that_reads_a_file_is_counted_in_bytes() {
    // A Mac counts the bytes read from the disk itself, and this file, just written, is read back from memory.
    if !readable() || cfg!(target_os = "macos") { return; }
    let dir = directory("read");
    std::fs::write(dir.path().join("data.bin"), vec![7u8; 8 << 20]).unwrap();
    let control = control();
    let _worker = worker(&control, dir.path(), WorkerRole::Single);
    let mut tally = Tally::default();
    let before = sample(&control, &mut tally);
    let (after, read) = wait_for(&control, &mut tally, |used| used.read_bytes >= before.read_bytes + (8 << 20));
    assert!(read, "a worker that reads a file over and over never showed 8 MiB read: {before:?} then {after:?}");
    control.stop();
  }

  // The evidence that tells an export the PC is starving of memory from a hung one: it pages. A sleeping worker, the
  // hung one's stand-in, takes next to no faults over the same time.
  #[test]
  fn a_worker_that_touches_memory_is_counted_in_page_faults_and_a_sleeping_one_is_not() {
    if !readable() { return; }
    let dir = directory("touch");
    let touching = control();
    let _worker = worker(&touching, dir.path(), WorkerRole::Single);
    let mut tally = Tally::default();
    let before = sample(&touching, &mut tally);
    let (after, faulted) = wait_for(&touching, &mut tally, |used| used.faults >= before.faults + 1024);
    assert!(faulted, "a worker that touches 32 MiB of fresh memory again and again never showed 1024 faults (a Mac has 16 KiB pages and may hand a freed block back without faulting): {before:?} then {after:?}");
    touching.stop();

    let sleep_dir = directory("sleep");
    let sleeping = control();
    let _sleeper = worker(&sleeping, sleep_dir.path(), WorkerRole::Single);
    let mut tally = Tally::default();
    let before = sample(&sleeping, &mut tally);
    std::thread::sleep(Duration::from_millis(1500));
    let after = sample(&sleeping, &mut tally);
    let faults = rose(after.faults, before.faults);
    assert!(faults < 100, "a worker that slept for 1.5 s took {faults} page faults");
    sleeping.stop();
  }

  #[test]
  fn the_total_never_falls_when_a_worker_exits() {
    if !readable() { return; }
    let dir = directory("burst");
    let control = control();
    let worker = worker(&control, dir.path(), WorkerRole::PartitionProducer);
    let mut tally = Tally::default();
    let before = sample(&control, &mut tally);
    let Worker { tracked, .. } = worker;
    tracked.wait().unwrap();
    let after = sample(&control, &mut tally);
    assert!(after.cpu_ms >= before.cpu_ms && after.read_bytes >= before.read_bytes, "{before:?} then {after:?}");
    // The job object keeps the whole life of a worker that has gone, so the export has used something by now.
    if cfg!(windows) { assert!(after.cpu_ms > 0, "{before:?} then {after:?}"); }
  }

  // Each kind of worker the engines start (the single encoder, a partition producer, the continuous audio, the final
  // encoder) adds its own use to the export's total: one at a time, so that what rises is that worker's.
  #[test]
  fn a_worker_of_every_role_is_counted() {
    if !readable() { return; }
    let dir = directory("spin");
    let control = control();
    let mut tally = Tally::default();
    for role in [WorkerRole::Single, WorkerRole::PartitionProducer, WorkerRole::ContinuousAudio, WorkerRole::FinalEncoder] {
      let worker = worker(&control, dir.path(), role);
      let before = sample(&control, &mut tally);
      let (after, counted) = wait_for(&control, &mut tally, |used| used.cpu_ms >= before.cpu_ms + 100);
      assert!(counted, "a spinning {} worker never added 100 ms to the export: {before:?} then {after:?}",
        match role { WorkerRole::Single => "single", WorkerRole::PartitionProducer => "producer", WorkerRole::ContinuousAudio => "audio", WorkerRole::FinalEncoder => "final" });
      drop(worker);
    }
    control.stop();
  }

  // The reason the sampler is a thread of its own. Its reading never returns, as a hung query would leave it; the memory
  // guard still stops a worker that goes over its limit, and the export still settles.
  #[test]
  fn a_sampler_that_never_returns_cannot_hold_back_the_memory_guard() {
    let dir = tempfile::Builder::new().prefix("artdaddy-memory-qa-").tempdir().unwrap();
    let mut control = Control::new(Some(deadline()), None).unwrap();
    *control.resident_limit.get_mut() = 32 * 1024 * 1024;
    let control = Arc::new(control);
    let args = ["--exact", "jobs::stream::tests::resident_allocator_child", "--ignored", "--nocapture"].iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    let guard: StartGuard = Arc::new(|| Ok(()));
    let tracked = control.spawn(&std::env::current_exe().unwrap(), &args, dir.path().to_str(), true, WorkerRole::Single, &guard).unwrap();
    let _input = tracked.child().take_stdin().unwrap();
    let _output = tracked.child().take_stdout().unwrap();
    let _errors = tracked.child().take_stderr().unwrap();
    control.watch(Arc::new(|_| {}));
    let (release, held) = mpsc::channel::<()>();
    let sampler = {
      let control = control.clone();
      std::thread::spawn(move || run(&control, Duration::from_millis(10), move || { let _ = held.recv(); None }, |_| {}))
    };
    assert!(tracked.wait().is_err(), "the guard let a worker over its limit run on while the sampler was stuck");
    let settled = control.settle();
    assert!(settled.unwrap_err().contains("resident memory budget exceeded"));
    drop(release);
    sampler.join().unwrap();
  }

  #[test]
  fn an_export_prints_marks_unless_the_page_switched_them_off_and_nothing_else_does() {
    let with = |lane: &str, meta: serde_json::Value| {
      let spec = JobSpec { id: "a".into(), lane: lane.into(), program: "ffmpeg".into(), args: vec![], steps: vec![], cwd: None, meta };
      wanted(&spec)
    };
    assert!(with("export", serde_json::json!({})));
    assert!(with("export", serde_json::json!({ "activityMarks": true })));
    assert!(!with("export", serde_json::json!({ "activityMarks": false })));
    assert!(with("export", serde_json::json!({ "activityMarks": "no" })), "only a real false switches it off");
    assert!(with("export", serde_json::json!({ "activityMarks": 0 })), "only a real false switches it off");
    // A thumbnail or a waveform is also an ffmpeg job; its output is read by code that knows nothing of marks.
    assert!(!with("media", serde_json::json!({})));
    assert!(!with("", serde_json::json!({})));
  }

  // From the app's own entry, with this test binary standing in for the worker: the mark comes with the first look,
  // before any progress, and the page's switch removes it.
  #[test]
  fn a_single_export_job_prints_its_first_mark_at_once_and_the_pages_switch_removes_it() {
    if !readable() { return; }
    for (meta, marked) in [(serde_json::json!({}), true), (serde_json::json!({ "activityMarks": false }), false)] {
      let dir = directory("pause");
      let mut spec = JobSpec { id: "activity".into(), lane: "export".into(), program: "ffmpeg".into(),
        args: CHILD.iter().map(|arg| (*arg).to_owned()).collect(), steps: vec![],
        cwd: Some(dir.path().to_string_lossy().into_owned()), meta };
      spec.meta["_native_execution_deadline"] = serde_json::json!(deadline());
      let (sender, receiver) = mpsc::channel();
      let seen = Arc::new(Mutex::new(String::new()));
      let kept = seen.clone();
      let observer: Observer = Arc::new(move |event| match event {
        ProcEvent::Exit(code) => { let _ = sender.send(code.unwrap_or(-1)); }
        ProcEvent::Stdout(text) => kept.lock().unwrap().push_str(&text),
        ProcEvent::Stderr(_) => {}
      });
      spawn_single(&std::env::current_exe().unwrap(), &spec, observer, Arc::default(), super::super::super::Workspace::new(20_000_000_000)).unwrap();
      assert_eq!(receiver.recv_timeout(Duration::from_secs(60)).expect("the job settled"), 0);
      let text = seen.lock().unwrap().clone();
      let marks = text.lines().filter(|line| line.starts_with("artdaddy_cpu=")).count();
      assert_eq!(marks > 0, marked, "{text}");
      for line in text.lines().filter(|line| line.starts_with("artdaddy_cpu=")) {
        assert!(parse_all(&format!("{line}\n")).is_some(), "not a four-number mark the page can read: {line:?}");
      }
    }
  }

  // Both engines hold their export to the memory watch; both must start the sampler beside it. A new engine that copies
  // the watch and forgets the sampler would leave its exports silent, and the page would read silence as unknown.
  #[test]
  fn every_engine_starts_the_sampler_beside_its_memory_watch() {
    let source = include_str!("../stream.rs");
    let production = &source[..source.find("\nmod tests {").expect("the test module follows the engines")];
    let lines = production.lines().collect::<Vec<_>>();
    let mut watches = 0;
    for (index, line) in lines.iter().enumerate() {
      if !line.trim().starts_with("control.watch(") { continue; }
      watches += 1;
      let next = lines[index + 1..].iter().find(|line| !line.trim().is_empty()).copied().unwrap_or("");
      assert!(next.contains("activity::start("), "line {}: the memory watch is not followed by the sampler: {next:?}", index + 1);
    }
    assert_eq!(watches, 2, "the single engine and the streamed engine each start a watch");
  }

  // Since 2 Dec 2026 nothing stops an export for the time it has run (the owner: "No hard stop: ask at 4 hours"): the
  // supervisor gives an export no deadline (jobs.rs `start_step`), and a job with none runs to its end. Any other job it
  // starts keeps its deadline, and is still stopped there. The worker is this test binary, resting 1.2 s.
  #[test]
  fn an_export_runs_to_its_end_with_no_deadline_while_a_job_given_one_is_stopped_there() {
    let run = |limit_ms: Option<u64>| -> i32 {
      let dir = directory("pause");
      let mut spec = JobSpec { id: "no-deadline".into(), lane: "export".into(), program: "ffmpeg".into(),
        args: CHILD.iter().map(|arg| (*arg).to_owned()).collect(), steps: vec![],
        cwd: Some(dir.path().to_string_lossy().into_owned()), meta: serde_json::json!({}) };
      if let Some(limit) = limit_ms {
        spec.meta["_native_execution_deadline"] = serde_json::json!(super::super::super::now_ms() + limit);
      }
      let (sender, receiver) = mpsc::channel();
      let observer: Observer = Arc::new(move |event| if let ProcEvent::Exit(code) = event { let _ = sender.send(code.unwrap_or(-1)); });
      spawn_single(&std::env::current_exe().unwrap(), &spec, observer, Arc::default(), super::super::super::Workspace::new(20_000_000_000)).unwrap();
      receiver.recv_timeout(Duration::from_secs(60)).expect("the job settled")
    };
    assert_eq!(run(None), 0, "an export with no deadline is stopped before its end");
    assert_ne!(run(Some(500)), 0, "a job past its deadline was not stopped");
  }

  #[test]
  fn mach_time_is_brought_to_milliseconds_on_either_kind_of_mac() {
    // Intel counts nanoseconds (1/1); Apple silicon counts 24 MHz ticks (125/3 ns each).
    assert_eq!(mach_ms(2_500_000_000, 1, 1), Some(2_500));
    assert_eq!(mach_ms(24_000_000, 125, 3), Some(1_000));
    assert_eq!(mach_ms(u64::MAX, 125, 3), Some(768_614_336_404_564));
    assert_eq!(mach_ms(5, 0, 1), None);
    assert_eq!(mach_ms(5, 1, 0), None);
  }

  /// Writes into an export's output the way its producer does: through the app's own writer on Windows (an upload to its
  /// local FTP address, the last argument of the command), straight into the file elsewhere.
  struct OutputSink {
    #[cfg(windows)]
    _control: std::net::TcpStream,
    #[cfg(windows)]
    data: std::net::TcpStream,
    #[cfg(not(windows))]
    file: std::fs::File,
  }

  #[cfg(windows)]
  fn ftp(control: &mut std::net::TcpStream, replies: &mut BufReader<std::net::TcpStream>, command: &str, code: &str) -> String {
    if !command.is_empty() { control.write_all(format!("{command}\r\n").as_bytes()).unwrap(); }
    let mut line = String::new();
    replies.read_line(&mut line).unwrap();
    assert!(line.starts_with(code), "{command:?} was answered {line:?}");
    line
  }

  impl OutputSink {
    fn open(target: &str, stage: &Path) -> Self {
      #[cfg(windows)]
      {
        let _ = stage;
        let rest = target.strip_prefix("ftp://export:").expect("the command writes through the app's own writer");
        let (password, rest) = rest.split_once('@').unwrap();
        let address = rest.split_once('/').unwrap().0;
        let mut control = std::net::TcpStream::connect(address).unwrap();
        let mut replies = BufReader::new(control.try_clone().unwrap());
        ftp(&mut control, &mut replies, "", "220");
        ftp(&mut control, &mut replies, "USER export", "331");
        ftp(&mut control, &mut replies, &format!("PASS {password}"), "230");
        let passive = ftp(&mut control, &mut replies, "EPSV", "229");
        let port = passive.split("|||").nth(1).unwrap().split('|').next().unwrap().parse::<u16>().unwrap();
        let data = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        ftp(&mut control, &mut replies, "STOR /output.mp4", "150");
        OutputSink { _control: control, data }
      }
      #[cfg(not(windows))]
      {
        let _ = target;
        OutputSink { file: std::fs::OpenOptions::new().append(true).open(stage).unwrap() }
      }
    }

    fn write(&mut self, bytes: &[u8]) {
      #[cfg(windows)]
      self.data.write_all(bytes).unwrap();
      #[cfg(not(windows))]
      self.file.write_all(bytes).unwrap();
    }
  }

  // What the output owner has taken reaches the page in every mark, through the real sampler, while nothing else moves (no
  // worker, no frame): the reading that tells an export writing to a slow disk from a hung one. A sampler that printed 0
  // there would leave the page reading such an export as idle, and the 3-minute stop would end it.
  #[test]
  fn the_marks_carry_the_bytes_the_output_owner_has_taken_while_nothing_else_moves() {
    let dir = tempfile::tempdir().unwrap();
    let stage = dir.path().join("pending.mp4");
    std::fs::File::create(&stage).unwrap();
    let workspace = super::super::super::Workspace::new(64 << 20);
    let key = super::super::super::Supervisor::workspace_key(&stage);
    let _claim = workspace.claim_output(&key, &|| Ok(())).unwrap();
    let spec = JobSpec { id: "written".into(), lane: "export".into(), program: "ffmpeg".into(), args: vec![], steps: vec![],
      cwd: None, meta: serde_json::json!({ "_native_final_stage": stage.to_string_lossy(), "_native_execution_deadline": deadline() }) };
    let mut args = vec![stage.to_string_lossy().into_owned()];
    let output = super::super::FinalOutput::open(&spec, &mut args, workspace.clone()).unwrap().unwrap();
    let control = Arc::new(Control::new(Some(deadline()), Some(output)).unwrap());
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let kept = lines.clone();
    let sampler = {
      let control = control.clone();
      std::thread::spawn(move || {
        let mut tally = Tally::default();
        run(&control, Duration::from_millis(20), || read_use(&control, &mut tally), |text| kept.lock().unwrap().push(text));
      })
    };
    let written = || lines.lock().unwrap().iter().filter_map(|line| parse_all(line)).map(|used| used.written).collect::<Vec<_>>();
    assert!(until(Duration::from_secs(20), || !written().is_empty()), "the sampler printed no mark");
    let mut sink = OutputSink::open(args.last().unwrap(), &stage);
    for round in 1..=3u64 {
      sink.write(&[0x5a; 8192]);
      assert!(until(Duration::from_secs(20), || written().last().is_some_and(|bytes| *bytes >= 8192 * round)),
        "round {round}: the marks never showed what the output owner took: {:?}; the owner says {:?}", written(), control.state.lock().unwrap().final_output.as_ref().and_then(|output| output.output_limit.as_ref()).map(super::super::output::OutputLimit::diagnostics));
    }
    let seen = written();
    assert_eq!(seen.first(), Some(&0), "the first mark comes before anything is written: {seen:?}");
    assert!(seen.windows(2).all(|pair| pair[0] <= pair[1]), "the count went down: {seen:?}");
    let _ = control.settle();
    sampler.join().unwrap();
    drop(sink);
    let _ = control.finish_output(Err("the test is over".into()));
  }
}
