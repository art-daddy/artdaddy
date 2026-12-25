//! A saved record whose drive is not there now (a stick pulled out, an empty card reader, a network share that is gone) waits for
//! it and stops no other export. It used to make the whole journal refuse to load: no export worked, to any drive, until the
//! missing one was back. The export goes on when the drive returns, but only with the files it made itself.
use super::*;
use std::cell::RefCell;
use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_BAD_NETPATH, ERROR_BAD_NET_NAME, ERROR_INVALID_PARAMETER,
  ERROR_NETWORK_UNREACHABLE, ERROR_NOT_READY, ERROR_PATH_NOT_FOUND, FVE_E_LOCKED_VOLUME};

struct Answer { at: String, below: bool, code: i32, looks: usize }

thread_local! { static ANSWERS: RefCell<Vec<Answer>> = const { RefCell::new(Vec::new()) }; }

/// `export_path_key`, the same for a drive written with and without its last separator.
fn place_key(path: &Path) -> String { export_path_key(path).trim_end_matches('/').to_string() }

/// What this thread's `Gone` says of `path` in the disk's place.
pub(in crate::jobs) fn answer(path: &Path) -> Option<i32> {
  let key = place_key(path);
  ANSWERS.with_borrow_mut(|answers| {
    let answer = answers.iter_mut().find(|answer| key == answer.at || (answer.below && key.starts_with(&format!("{}/", answer.at))))?;
    answer.looks += 1;
    Some(answer.code)
  })
}

/// For as long as it lives, the disk answers with an error code at a place.
struct Gone(String);

impl Gone {
  /// At `path` and at everything below it.
  fn new(path: &Path, code: u32) -> Self { Self::says(path, true, code as i32) }

  /// At `path` alone.
  fn only(path: &Path, code: u32) -> Self { Self::says(path, false, code as i32) }

  fn says(path: &Path, below: bool, code: i32) -> Self {
    let at = place_key(path);
    ANSWERS.with_borrow_mut(|answers| answers.push(Answer { at: at.clone(), below, code, looks: 0 }));
    Self(at)
  }

  fn looks(&self) -> usize { ANSWERS.with_borrow(|answers| answers.iter().find(|answer| answer.at == self.0).unwrap().looks) }
}

impl Drop for Gone {
  fn drop(&mut self) { ANSWERS.with_borrow_mut(|answers| answers.retain(|answer| answer.at != self.0)); }
}

/// The root of a drive letter that nothing has on this machine.
fn free_drive() -> PathBuf {
  ('D'..='Z').rev().map(|letter| PathBuf::from(format!("\\\\?\\{letter}:\\")))
    .find(|root| root.canonicalize().is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)).expect("a free drive letter")
}

fn temp() -> (tempfile::TempDir, PathBuf) {
  let dir = tempfile::tempdir().unwrap();
  let path = dir.path().canonicalize().unwrap();
  (dir, path)
}

fn text(path: &Path) -> String { path.to_string_lossy().into_owned() }

fn open(journal: &Path) -> Result<Supervisor, String> {
  Supervisor::new(Arc::new(NoSpawn), Arc::new(|_| {})).with_export_root(journal.to_path_buf())
}

fn ids(jobs: &Supervisor) -> Vec<String> { jobs.delivery_list().into_iter().map(|record| record.id).collect() }

fn receipt(journal: &Path, id: &str) -> Vec<u8> { std::fs::read(journal.join(format!("{id}.json"))).unwrap() }

/// Leaves the record of an admitted export in `journal`, as `change` has it, with its files in `folder`, and gives its bytes.
fn leave(journal: &Path, folder: &Path, id: &str, change: impl FnOnce(&mut ExportDelivery)) -> Vec<u8> {
  let (_dir, first) = temp();
  let mut record = intent(&owner(&first.join("journal")), &first, id);
  record.stage_path = text(&folder.join(format!("{id}.partial")));
  record.dest_path = text(&folder.join(format!("{id}.mp4")));
  change(&mut record);
  std::fs::create_dir_all(journal).unwrap();
  std::fs::write(journal.join(format!("{id}.json")), serde_json::to_vec(&record).unwrap()).unwrap();
  receipt(journal, id)
}

fn finished(record: &mut ExportDelivery) {
  record.state = "published".into();
  record.followups_done = true;
}

/// A whole export to `dest`: admitted, rendered, checked, put in place, finished.
fn export_to(jobs: &Supervisor, id: &str, dest: &Path) {
  let delivery = jobs.prepare_delivery(id.into(), "project".into(), text(&dest.with_extension(format!("{id}.partial"))), text(dest),
    DeliverySource::Render { paths: Vec::new() }).unwrap();
  render_bytes(jobs, &delivery, id.as_bytes());
  jobs.verify_delivery(id).unwrap();
  jobs.publish_delivery(id).unwrap();
  assert!(jobs.complete_delivery(id).unwrap());
  assert_eq!(std::fs::read(dest).unwrap(), id.as_bytes());
}

/// The app removes a file of its own, as it does all day.
fn remove(jobs: &Supervisor, file: &Path) {
  std::fs::write(file, b"old").unwrap();
  jobs.with_unleased_path(file, || std::fs::remove_file(file).map_err(|error| error.to_string())).unwrap();
  assert!(!file.exists());
}

/// Starts the app with the records of an unfinished and of a finished export to `folder`, then exports to a drive that is there.
fn start_and_export(folder: &Path) {
  let (_dir, base) = temp();
  let journal = base.join("journal");
  let waiting = leave(&journal, folder, "waiting", |_| {});
  let ended = leave(&journal, folder, "ended", finished);
  let jobs = open(&journal).unwrap();
  assert!(jobs.recover_exports().is_empty());
  assert!(jobs.list().is_empty());
  assert_eq!(ids(&jobs), ["ended"]);
  export_to(&jobs, "next", &base.join("next.mp4"));
  remove(&jobs, &base.join("old.tmp"));
  assert_eq!(receipt(&journal, "waiting"), waiting);
  assert_eq!(receipt(&journal, "ended"), ended);
}

#[test]
fn exports_go_on_at_a_start_without_the_drive_of_an_earlier_one() {
  start_and_export(&free_drive().join("Films"));
}

#[test]
fn whatever_a_missing_drive_answers_exports_go_on() {
  for drive in [free_drive(), PathBuf::from(r"\\?\UNC\nas\media\")] {
    for code in [ERROR_PATH_NOT_FOUND, ERROR_NOT_READY, ERROR_BAD_NETPATH, ERROR_BAD_NET_NAME, ERROR_NETWORK_UNREACHABLE,
      ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, FVE_E_LOCKED_VOLUME as u32] {
      println!("{} answers {code}", drive.display());
      let _gone = Gone::new(&drive, code);
      start_and_export(&drive.join("Films"));
    }
  }
}

/// A network share can refuse a look at its top folder and still give the one below it. Nothing is missing then.
#[test]
fn a_share_that_hides_only_its_top_folder_is_there() {
  let (_dir, base) = temp();
  let journal = base.join("journal");
  leave(&journal, &base, "film", |_| {});
  let _top = Gone::only(base.ancestors().last().unwrap(), ERROR_ACCESS_DENIED);
  assert_eq!(ids(&open(&journal).unwrap()), ["film"]);
}

#[test]
fn a_drive_that_goes_while_the_app_runs_stops_no_other_export() {
  let (_dir, base) = temp();
  let stick = base.join("stick");
  std::fs::create_dir(&stick).unwrap();
  let music = stick.join("music.wav");
  std::fs::write(&music, b"music").unwrap();
  let jobs = owner(&base.join("journal"));
  intent(&jobs, &stick, "to-the-stick");
  jobs.prepare_delivery("from-the-stick".into(), "project".into(), text(&base.join("from.partial")), text(&base.join("from.mp4")),
    DeliverySource::Render { paths: vec![text(&music)] }).unwrap();
  let _gone = Gone::new(&stick, ERROR_NOT_READY);
  export_to(&jobs, "next", &base.join("next.mp4"));
  remove(&jobs, &base.join("old.tmp"));
}

#[test]
fn an_export_set_aside_keeps_its_place_and_lands_at_the_start_that_finds_its_drive() {
  for taken in [false, true] {
    let (_dir, base) = temp();
    let (journal, stick, source) = (base.join("journal"), base.join("stick"), base.join("source.wav"));
    let (stage, dest) = (stick.join("song.partial"), stick.join("song.wav"));
    std::fs::create_dir(&stick).unwrap();
    std::fs::write(&source, b"the whole song").unwrap();
    {
      let jobs = owner(&journal);
      jobs.prepare_delivery("song".into(), "project".into(), text(&stage), text(&dest),
        DeliverySource::Copy { path: text(&source), media_ref: "media_song".into() }).unwrap();
      jobs.copy_delivery("song").unwrap();
      jobs.verify_delivery("song").unwrap();
    }
    leave(&journal, &stick, "ended", finished);
    let waiting = receipt(&journal, "song");
    let gone = Gone::new(&stick, ERROR_NOT_READY);
    let jobs = open(&journal).unwrap();
    assert!(jobs.recover_exports().is_empty());
    // The stick is back while the app runs.
    drop(gone);
    let refusal = |id: &str, name: &str| jobs.prepare_delivery(id.into(), "project".into(), text(&stick.join(format!("{id}.partial"))),
      text(&stick.join(name)), DeliverySource::Render { paths: Vec::new() }).unwrap_err();
    assert_eq!(refusal("other", "song.wav"), "export destination is already reserved");
    assert_eq!(refusal("song", "other.mp4"), "export intent already exists");
    for held in [&stage, &dest, &stick] {
      assert_eq!(jobs.with_unleased_path(held, || Ok(())).unwrap_err(), "path is leased by an active export");
    }
    export_to(&jobs, "other", &stick.join("other.mp4"));
    export_to(&jobs, "again", &stick.join("ended.mp4"));
    assert_eq!(receipt(&journal, "song"), waiting);
    assert!(!dest.exists());
    drop(jobs);
    if taken { std::fs::write(&dest, b"another song").unwrap(); }
    let jobs = open(&journal).unwrap();
    assert!(jobs.recover_exports().is_empty());
    let landed = if taken { stick.join("song 2.wav") } else { dest.clone() };
    assert_eq!(std::fs::read(landed).unwrap(), b"the whole song");
    if taken { assert_eq!(std::fs::read(&dest).unwrap(), b"another song"); }
  }
}

#[test]
fn a_wrong_record_is_refused_although_its_drive_is_missing() {
  let films = free_drive().join("Films");
  let refusal = |change: &dyn Fn(&Path, &mut ExportDelivery)| {
    let (_dir, base) = temp();
    let journal = base.join("journal");
    leave(&journal, &films, "film", |record| change(&journal, record));
    let _private = Gone::new(&journal.join("private"), ERROR_ACCESS_DENIED);
    open(&journal).err().expect("the record is refused")
  };
  let private = refusal(&|journal, record| record.dest_path = text(&journal.join("private").join("film.mp4")));
  assert!(private.contains("private export infrastructure"), "{private}");
  let unowned = refusal(&|_, record| record.stage_ownership = None);
  assert!(unowned.contains("ownership evidence"), "{unowned}");
}

/// A record that names a file no disk could have is left out alone, its receipt as it was; the other exports go on.
#[test]
fn a_record_no_disk_could_have_is_left_out_alone() {
  let (_dir, base) = temp();
  let journal = base.join("journal");
  let relative = leave(&journal, &base, "film", |record| record.dest_path = "film.mp4".into());
  let nul = leave(&journal, &base, "song", |record| record.dest_path = text(&base.join("a\0song.mp4")));
  leave(&journal, &base, "ended", finished);
  let jobs = open(&journal).unwrap();
  assert!(jobs.recover_exports().is_empty());
  assert_eq!(ids(&jobs), ["ended"]);
  export_to(&jobs, "next", &base.join("next.mp4"));
  remove(&jobs, &base.join("old.tmp"));
  let again = jobs.prepare_delivery("film".into(), "project".into(), text(&base.join("other.partial")), text(&base.join("other.mp4")),
    DeliverySource::Render { paths: Vec::new() }).unwrap_err();
  assert_eq!(again, "export intent already exists");
  assert_eq!((receipt(&journal, "film"), receipt(&journal, "song")), (relative, nul));
}

/// Rewrites a saved record's JSON and gives its bytes.
fn edit(journal: &Path, id: &str, change: impl FnOnce(&mut serde_json::Value)) -> Vec<u8> {
  let mut record: serde_json::Value = serde_json::from_slice(&receipt(journal, id)).unwrap();
  change(&mut record);
  std::fs::write(journal.join(format!("{id}.json")), serde_json::to_vec(&record).unwrap()).unwrap();
  receipt(journal, id)
}

/// A library file's export to `stick`, copied and checked but not yet in place, as a closing app leaves it.
fn checked_copy(journal: &Path, stick: &Path, source: &Path) {
  std::fs::create_dir(stick).unwrap();
  std::fs::write(source, b"the whole song").unwrap();
  let jobs = owner(journal);
  jobs.prepare_delivery("song".into(), "project".into(), text(&stick.join("song.partial")), text(&stick.join("song.wav")),
    DeliverySource::Copy { path: text(source), media_ref: "media_song".into() }).unwrap();
  jobs.copy_delivery("song").unwrap();
  jobs.verify_delivery("song").unwrap();
}

#[test]
fn a_drive_that_returns_while_the_app_runs_takes_its_export_back() {
  let (_dir, base) = temp();
  let (journal, stick) = (base.join("journal"), base.join("stick"));
  checked_copy(&journal, &stick, &base.join("source.wav"));
  let gone = Gone::new(&stick, ERROR_NOT_READY);
  let jobs = open(&journal).unwrap();
  assert!(jobs.recover_exports().is_empty());
  jobs.resume_set_aside();
  assert!(jobs.list().is_empty(), "nothing is taken back while the stick is out");
  drop(gone);
  let (sent, resumed) = std::sync::mpsc::channel();
  jobs.watch_set_aside(move || { let _ = sent.send(()); });
  let _ = resumed.recv_timeout(HANG);
  assert_eq!(std::fs::read(stick.join("song.wav")).unwrap(), b"the whole song");
  assert_eq!(jobs.delivery_list().iter().map(|record| (record.id.as_str(), record.state.as_str())).collect::<Vec<_>>(),
    [("song", "published")]);
  assert_eq!(jobs.list().iter().map(|job| (job.id.as_str(), job.code)).collect::<Vec<_>>(), [("song", Some(0))]);
}

/// The stick is out and another disk is at its letter. Nothing of the waiting exports is on it: they keep no place there, and
/// nothing on it is theirs to remove.
#[test]
fn another_disk_at_the_letter_keeps_its_files() {
  let (_dir, base) = temp();
  let (journal, stick) = (base.join("journal"), base.join("stick"));
  std::fs::create_dir(&stick).unwrap();
  let theirs = stick.join("film.partial");
  std::fs::write(&theirs, b"another disk's file").unwrap();
  leave(&journal, &stick, "film", |record| record.state = "cancelled".into());
  leave(&journal, &stick, "song", |record| record.state = "verified".into());
  // Both made their files on a disk with another serial number.
  let other = |record: &mut serde_json::Value| record["stage_file"] = serde_json::json!({ "volume": 0x5EED, "index": 1 });
  let (film, song) = (edit(&journal, "film", other), edit(&journal, "song", other));
  let jobs = open(&journal).unwrap();
  assert!(jobs.recover_exports().is_empty());
  let waiting = jobs.resume_set_aside();
  assert_eq!(std::fs::read(&theirs).unwrap(), b"another disk's file");
  assert_eq!((receipt(&journal, "film"), receipt(&journal, "song")), (film, song));
  assert_eq!(waiting, 2);
  export_to(&jobs, "next", &stick.join("song.mp4"));
}

#[test]
fn a_file_that_took_the_staging_name_is_not_deleted() {
  let (_dir, base) = temp();
  let (journal, stick, source) = (base.join("journal"), base.join("stick"), base.join("source.wav"));
  std::fs::create_dir(&stick).unwrap();
  std::fs::write(&source, b"the whole song").unwrap();
  {
    let jobs = owner(&journal);
    jobs.prepare_delivery("own".into(), "project".into(), text(&stick.join("own.partial")), text(&stick.join("own.wav")),
      DeliverySource::Copy { path: text(&source), media_ref: "media_song".into() }).unwrap();
    jobs.copy_delivery("own").unwrap();
    jobs.cancel_delivery("own").unwrap();
  }
  let theirs = stick.join("film.partial");
  std::fs::write(&theirs, b"another file").unwrap();
  leave(&journal, &stick, "film", |record| record.state = "cancelled".into());
  edit(&journal, "film", |record| record["stage_file"]["index"] = 1.into());
  let jobs = open(&journal).unwrap();
  assert!(jobs.recover_exports().is_empty());
  assert_eq!(std::fs::read(&theirs).unwrap(), b"another file");
  assert!(!stick.join("own.partial").exists(), "the export's own file is removed");
  assert!(jobs.delivery_list().iter().all(|record| record.followups_done));
}

/// Renders by writing its bytes to the command's output.
struct Writes(&'static [u8]);

impl Spawner for Writes {
  fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> { NoSpawn.identity(program) }
  fn spawn(&self, spec: &JobSpec, notify: Arc<dyn Fn(ProcEvent) + Send + Sync>, _: Arc<Workspace>) -> Result<u32, String> {
    std::fs::write(spec.args.last().ok_or("no output")?, self.0).map_err(|error| error.to_string())?;
    notify(ProcEvent::Exit(Some(0)));
    Ok(1)
  }
  fn kill(&self, _: &str, _: u32) {}
}

/// An export whose render was admitted and then cut off, and the app of the next start that renders it again.
fn crashed_render(folder: &Path) -> (ExportDelivery, Supervisor) {
  let journal = folder.join("journal");
  let jobs = owner(&journal);
  let delivery = intent(&jobs, folder, "film");
  jobs.retain_render_job(&JobSpec { id: "film".into(), lane: "export".into(), program: "ffmpeg".into(),
    args: vec![delivery.stage_path.clone()], steps: Vec::new(), cwd: None, meta: serde_json::json!({ "kind": "export" }) }).unwrap();
  (delivery, Supervisor { spawner: Arc::new(Writes(b"rendered again")), ..owner(&journal) })
}

/// A cut-off render's unfinished file can be gone (stream.rs removes it), so the next render makes it anew.
#[test]
fn an_export_rendered_again_after_a_crash_is_published() {
  let (_dir, base) = temp();
  let (delivery, jobs) = crashed_render(&base);
  std::fs::remove_file(&delivery.stage_path).unwrap();
  assert!(jobs.recover_exports().is_empty());
  jobs.verify_delivery("film").unwrap();
  jobs.publish_delivery("film").unwrap();
  assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), b"rendered again");
}

#[test]
fn a_recovery_writes_nothing_over_a_file_the_export_did_not_make() {
  let (_dir, base) = temp();
  let (delivery, jobs) = crashed_render(&base);
  std::fs::remove_file(&delivery.stage_path).unwrap();
  std::fs::write(&delivery.stage_path, b"another file").unwrap();
  let failures = jobs.recover_exports();
  assert_eq!(std::fs::read(&delivery.stage_path).unwrap(), b"another file");
  assert!(failures[0].1.contains("not the ones it made"), "{failures:?}");
}

/// A hard link is the same file under another name: writing it would write the waiting export's staged file.
#[test]
fn a_hard_link_to_a_waiting_export_is_not_written() {
  let (_dir, base) = temp();
  let (journal, stick) = (base.join("journal"), base.join("stick"));
  checked_copy(&journal, &stick, &base.join("source.wav"));
  let gone = Gone::new(&stick, ERROR_NOT_READY);
  let jobs = open(&journal).unwrap();
  drop(gone);
  let (stage, alias) = (stick.join("song.partial"), stick.join("alias.wav"));
  std::fs::hard_link(&stage, &alias).unwrap();
  let over = jobs.with_unleased_path(&alias, || std::fs::write(&alias, b"over it").map_err(|error| error.to_string()));
  assert_eq!(std::fs::read(&stage).unwrap(), b"the whole song");
  assert!(over.is_err());
  remove(&jobs, &stick.join("old.tmp"));
}

/// A share that is gone answers only after many seconds, so nothing asks it at a start: what is on it waits for the watcher.
#[test]
fn a_network_share_is_not_asked_at_start() {
  let (_dir, base) = temp();
  let journal = base.join("journal");
  let share = PathBuf::from(r"\\?\UNC\nas\media\");
  leave(&journal, &share.join("Films"), "to-the-share", |_| {});
  leave(&journal, &base, "from-the-share", |record| record.source =
    DeliverySource::Copy { path: text(&share.join("music.wav")), media_ref: "media_music".into() });
  let gone = Gone::new(&share, ERROR_BAD_NETPATH);
  let jobs = open(&journal).unwrap();
  assert!(ids(&jobs).is_empty(), "both wait");
  assert!(jobs.recover_exports().is_empty());
  export_to(&jobs, "next", &base.join("next.mp4"));
  remove(&jobs, &base.join("old.tmp"));
  assert_eq!(gone.looks(), 0);
}

/// Exports waiting for a drive take no room of the journal's budget: the others go on.
#[test]
fn exports_waiting_for_a_drive_leave_the_journal_room_for_others() {
  let (_dir, base) = temp();
  let (journal, drive) = (base.join("journal"), free_drive());
  let plan: Vec<String> = (0..30_000).map(|index| text(&drive.join(format!("{index:0>220}.mov")))).collect();
  let waiting: usize = (0..10).map(|index| leave(&journal, &drive.join("Films"), &format!("film{index}"),
    |record| record.source = DeliverySource::Render { paths: plan.clone() }).len()).sum();
  assert!(waiting as u64 > EXPORT_JOURNAL_LIMIT_BYTES);
  let jobs = open(&journal).unwrap();
  assert!(ids(&jobs).is_empty());
  export_to(&jobs, "next", &base.join("next.mp4"));
}

/// A network drive that is gone answers only after seconds.
#[test]
fn a_missing_drive_is_asked_once() {
  let (_dir, base) = temp();
  let (journal, drive) = (base.join("journal"), free_drive());
  for id in ["one", "two", "three"] { leave(&journal, &drive.join("Films"), id, |_| {}); }
  let gone = Gone::new(&drive, ERROR_BAD_NETPATH);
  let jobs = open(&journal).unwrap();
  assert_eq!(gone.looks(), 1, "at the start");
  intent(&jobs, &base, "film");
  jobs.deliveries.lock().unwrap().get_mut("film").unwrap().source =
    DeliverySource::Render { paths: (0..20).map(|index| text(&drive.join(format!("{index}.mov")))).collect() };
  let before = gone.looks();
  remove(&jobs, &base.join("old.tmp"));
  assert_eq!(gone.looks() - before, 1, "at one file the app removes");
}

#[test]
fn what_an_export_set_aside_left_takes_no_space_from_the_others() {
  let (_dir, base) = temp();
  let (journal, work, stick) = (base.join("journal"), base.join("work"), base.join("stick"));
  std::fs::create_dir(&stick).unwrap();
  let left = {
    let jobs = owner_with_work(&journal, work.clone());
    intent(&jobs, &stick, "film");
    let scratch = jobs.stage_render_scratch("film", vec![RenderScratchFile { name: "graph.ffgraph".into(), content: "graph".into() }],
      vec![]).unwrap();
    Path::new(&scratch).join("picture.nut")
  };
  std::fs::write(&left, vec![0u8; 1 << 20]).unwrap();
  let space = |journal: &Path, work: &Path| owner_with_work(journal, work.to_path_buf()).workspace.available_bytes();
  let whole = space(&base.join("other-journal"), &base.join("other-work"));
  assert!(space(&journal, &work) < whole);
  let _gone = Gone::new(&stick, ERROR_NOT_READY);
  assert_eq!(space(&journal, &work), whole);
  assert!(left.exists());
}

#[test]
fn a_source_another_program_keeps_to_itself_stops_no_other_change() {
  use std::os::windows::fs::OpenOptionsExt;
  let (_dir, base) = temp();
  let source = base.join("music.wav");
  std::fs::write(&source, b"music").unwrap();
  let jobs = owner(&base.join("journal"));
  jobs.prepare_delivery("film".into(), "project".into(), text(&base.join("film.partial")), text(&base.join("film.mp4")),
    DeliverySource::Render { paths: vec![text(&source)] }).unwrap();
  let kept = std::fs::OpenOptions::new().read(true).share_mode(0).open(&source).unwrap();
  remove(&jobs, &base.join("old.tmp"));
  drop(kept);
  assert!(jobs.with_unleased_path(&source, || Ok(())).unwrap_err().contains("leased by an active export"));
}
