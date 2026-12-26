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
  intent(&owner(&journal), &base, "film");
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

/// Renders as the app's renderer does: into the output file that is there (stream/output/broker.rs makes none).
struct Writes(&'static [u8]);

impl Spawner for Writes {
  fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> { NoSpawn.identity(program) }
  fn spawn(&self, spec: &JobSpec, notify: Arc<dyn Fn(ProcEvent) + Send + Sync>, _: Arc<Workspace>) -> Result<u32, String> {
    let output = Path::new(spec.args.last().ok_or("no output")?).canonicalize().map_err(|error| error.to_string())?;
    std::fs::write(output, self.0).map_err(|error| error.to_string())?;
    notify(ProcEvent::Exit(Some(0)));
    Ok(1)
  }
  fn kill(&self, _: &str, _: u32) {}
}

/// An export `id` to `folder` whose render was admitted and then cut off.
fn cut_off_render(journal: &Path, folder: &Path, id: &str) -> ExportDelivery {
  let jobs = owner(journal);
  let delivery = intent(&jobs, folder, id);
  jobs.retain_render_job(&JobSpec { id: id.into(), lane: "export".into(), program: "ffmpeg".into(),
    args: vec![delivery.stage_path.clone()], steps: Vec::new(), cwd: None, meta: serde_json::json!({ "kind": "export" }) }).unwrap();
  delivery
}

/// That export of "film", and the app of the next start that renders it again.
fn crashed_render(folder: &Path) -> (ExportDelivery, Supervisor) {
  let journal = folder.join("journal");
  let delivery = cut_off_render(&journal, folder, "film");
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

#[test]
fn a_file_saved_at_the_chosen_name_during_a_recovery_is_kept() {
  // The chosen name is the destination, or the number beside it when a song is there already.
  for old in [false, true] {
    let (_dir, base) = temp();
    let (journal, stick) = (base.join("journal"), base.join("stick"));
    checked_copy(&journal, &stick, &base.join("source.wav"));
    let dest = stick.join("song.wav");
    if old { std::fs::write(&dest, b"the first song").unwrap(); }
    let chosen = if old { stick.join("song 2.wav") } else { dest.clone() };
    let mut jobs = open(&journal).unwrap();
    let at = chosen.clone();
    // Saved by another program after the recovery chose the name, before it moved its file there.
    jobs.move_hook = Some(Arc::new(move |to: &Path| {
      if export_path_key(to) == export_path_key(&at) && nothing_at(to) { std::fs::write(to, b"another song").unwrap(); }
    }));
    assert!(jobs.recover_exports().is_empty());
    assert_eq!(std::fs::read(&chosen).unwrap(), b"another song");
    if old { assert_eq!(std::fs::read(&dest).unwrap(), b"the first song"); }
    let landed = stick.join(if old { "song 3.wav" } else { "song 2.wav" });
    assert_eq!(std::fs::read(&landed).unwrap(), b"the whole song");
    let record = jobs.delivery_list().pop().unwrap();
    assert_eq!((record.state.as_str(), export_path_key(Path::new(&record.dest_path))), ("published", export_path_key(&landed)));
  }
}

/// The page removes a failed export's staging file: not a file native refused as none of the export's own.
#[test]
fn a_file_the_export_was_refused_for_is_not_removed() {
  for (restart, followed_up) in [(false, false), (true, false), (false, true), (true, true)] {
    let (_dir, base) = temp();
    let (delivery, mut jobs) = crashed_render(&base);
    let stage = PathBuf::from(&delivery.stage_path);
    std::fs::rename(&stage, base.join("kept.partial")).unwrap();
    std::fs::write(&stage, b"another file").unwrap();
    let failures = jobs.recover_exports();
    assert!(failures[0].1.contains("not the ones it made"), "{failures:?}");
    assert!(jobs.fail_delivery("film").unwrap());
    if followed_up { assert!(jobs.complete_delivery("film").unwrap()); }
    if restart { jobs = open(&base.join("journal")).unwrap(); }
    let removed = jobs.with_unleased_path(&stage, || std::fs::remove_file(&stage).map_err(|error| error.to_string()));
    assert_eq!(std::fs::read(&stage).unwrap(), b"another file", "restart={restart} followed_up={followed_up}");
    assert!(removed.is_err());
  }
}

#[test]
fn a_failed_export_removes_its_own_staging_file() {
  let (_dir, base) = temp();
  let (delivery, jobs) = crashed_render(&base);
  let stage = PathBuf::from(&delivery.stage_path);
  assert!(jobs.fail_delivery("film").unwrap());
  jobs.with_unleased_path(&stage, || std::fs::remove_file(&stage).map_err(|error| error.to_string())).unwrap();
  assert!(!stage.exists());
}

/// Another folder under the name, on the same disk, is not the export's own: nothing is written into it, and the export
/// waits for its own folder.
#[test]
fn another_folder_under_the_name_takes_no_export_back() {
  for restart in [false, true] {
    let (_dir, base) = temp();
    let (journal, films, own) = (base.join("journal"), base.join("films"), base.join("own-films"));
    std::fs::create_dir(&films).unwrap();
    let delivery = cut_off_render(&journal, &films, "film");
    let gone = Gone::new(&films, ERROR_NOT_READY);
    let renders = |jobs: Supervisor| Supervisor { spawner: Arc::new(Writes(b"rendered again")), ..jobs };
    let mut jobs = renders(open(&journal).unwrap());
    drop(gone);
    std::fs::rename(&films, &own).unwrap();
    std::fs::create_dir(&films).unwrap();
    if restart {
      jobs = renders(open(&journal).unwrap());
      assert!(jobs.recover_exports().is_empty());
    }
    assert_eq!(jobs.resume_set_aside(), 1, "restart={restart}");
    assert!(std::fs::read_dir(&films).unwrap().next().is_none(), "nothing is written into the other folder");
    std::fs::remove_dir(&films).unwrap();
    std::fs::rename(&own, &films).unwrap();
    assert_eq!(jobs.resume_set_aside(), 0);
    jobs.verify_delivery("film").unwrap();
    jobs.publish_delivery("film").unwrap();
    assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), b"rendered again");
  }
}

/// Renders as `Writes` does, and quits the app as the worker is checked the `at`th time: a quit that comes while a recovery
/// is on its way to its render.
struct ClosesAt { at: usize, checks: std::sync::atomic::AtomicUsize, starts: std::sync::atomic::AtomicUsize,
  app: Mutex<Option<Supervisor>> }

impl Spawner for ClosesAt {
  fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> {
    if self.checks.fetch_add(1, Ordering::SeqCst) + 1 == self.at {
      let app = self.app.lock().unwrap().take();
      if let Some(app) = app { app.kill_all(); }
    }
    NoSpawn.identity(program)
  }
  fn spawn(&self, spec: &JobSpec, notify: Arc<dyn Fn(ProcEvent) + Send + Sync>, workspace: Arc<Workspace>) -> Result<u32, String> {
    self.starts.fetch_add(1, Ordering::SeqCst);
    Writes(b"rendered again").spawn(spec, notify, workspace)
  }
  fn kill(&self, _: &str, _: u32) {}
}

#[test]
fn quitting_before_a_recovery_renders_keeps_its_attempt() {
  // As the recovery binds its render, queues it, and admits its step.
  for at in 1..=3 {
    let (_dir, base) = temp();
    let (delivery, jobs) = crashed_render(&base);
    let quit = Arc::new(ClosesAt { at, checks: Default::default(), starts: Default::default(), app: Mutex::new(None) });
    let jobs = Supervisor { spawner: quit.clone(), ..jobs };
    *quit.app.lock().unwrap() = Some(jobs.clone());
    jobs.recover_exports();
    assert!(quit.app.lock().unwrap().is_none(), "the quit came, at={at}");
    assert_eq!(quit.starts.load(Ordering::SeqCst), 0, "at={at}");
    let left: ExportDelivery = serde_json::from_slice(&receipt(&base.join("journal"), "film")).unwrap();
    assert_eq!((left.state.as_str(), left.recovery_attempts), ("prepared", 0), "at={at}");
    let next = Supervisor { spawner: Arc::new(Writes(b"rendered again")), ..owner(&base.join("journal")) };
    assert!(next.recover_exports().is_empty(), "at={at}");
    next.verify_delivery("film").unwrap();
    next.publish_delivery("film").unwrap();
    assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), b"rendered again");
  }
}

/// Starts and never ends.
struct Hangs;

impl Spawner for Hangs {
  fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> { NoSpawn.identity(program) }
  fn spawn(&self, _: &JobSpec, _: Arc<dyn Fn(ProcEvent) + Send + Sync>, _: Arc<Workspace>) -> Result<u32, String> { Ok(1) }
  fn kill(&self, _: &str, _: u32) {}
}

#[test]
fn quitting_keeps_the_attempt_of_a_recovery_still_queued() {
  let (_dir, base) = temp();
  let journal = base.join("journal");
  for id in ["film", "song"] { cut_off_render(&journal, &base, id); }
  let jobs = Supervisor { spawner: Arc::new(Hangs), ..owner(&journal) };
  assert!(jobs.recover_exports().is_empty());
  let queued = jobs.list().into_iter().find(|job| job.state == JobState::Queued).expect("one waits").id;
  jobs.kill_all();
  let next = Supervisor { spawner: Arc::new(Writes(b"rendered again")), ..owner(&journal) };
  next.recover_exports();
  let waited = next.list().into_iter().find(|job| job.id == queued).unwrap();
  assert_eq!(waited.code, Some(0), "{}{}", waited.stderr_head, waited.stderr_tail);
}

#[test]
fn a_quit_before_a_copys_recovery_keeps_its_attempt() {
  let (_dir, base) = temp();
  let (journal, source, dest) = (base.join("journal"), base.join("source.wav"), base.join("song.wav"));
  std::fs::write(&source, b"the whole song").unwrap();
  owner(&journal).prepare_delivery("song".into(), "project".into(), text(&base.join("song.partial")), text(&dest),
    DeliverySource::Copy { path: text(&source), media_ref: "media_song".into() }).unwrap();
  let jobs = open(&journal).unwrap();
  jobs.kill_all();
  jobs.recover_exports();
  let left: ExportDelivery = serde_json::from_slice(&receipt(&journal, "song")).unwrap();
  assert_eq!((left.state.as_str(), left.recovery_attempts, dest.exists()), ("prepared", 0, false));
  assert!(open(&journal).unwrap().recover_exports().is_empty());
  assert_eq!(std::fs::read(&dest).unwrap(), b"the whole song");
}

#[test]
fn a_waiting_export_is_taken_back_only_once_its_source_is_there_too() {
  // Whether the stick is out at the start too, whether it returns before the source, and whether only the source file is
  // missing, its folder there.
  for (stick_out, stick_first, file_only) in [(true, true, false), (true, false, false), (false, true, false), (true, true, true)] {
    let case = format!("stick_out={stick_out} stick_first={stick_first} file_only={file_only}");
    let (_dir, base) = temp();
    let (journal, stick, card) = (base.join("journal"), base.join("stick"), base.join("card"));
    std::fs::create_dir(&stick).unwrap();
    std::fs::create_dir(&card).unwrap();
    let source = card.join("source.wav");
    std::fs::write(&source, b"the whole song").unwrap();
    owner(&journal).prepare_delivery("song".into(), "project".into(), text(&stick.join("song.partial")),
      text(&stick.join("song.wav")), DeliverySource::Copy { path: text(&source), media_ref: "media_song".into() }).unwrap();
    let (there, away) = if file_only { (source.clone(), base.join("away.wav")) } else { (card.clone(), base.join("away")) };
    std::fs::rename(&there, &away).unwrap();
    let mut card_gone = (!file_only).then(|| Gone::new(&card, ERROR_NOT_READY));
    let mut stick_gone = stick_out.then(|| Gone::new(&stick, ERROR_NOT_READY));
    let jobs = open(&journal).unwrap();
    assert!(jobs.recover_exports().is_empty(), "{case}");
    let mut back = |the_stick: bool| {
      if the_stick { stick_gone = None; return; }
      std::fs::rename(&away, &there).unwrap();
      card_gone = None;
    };
    back(stick_first);
    assert_eq!(jobs.resume_set_aside(), 1, "{case}");
    assert!(jobs.list().is_empty(), "{case}");
    back(!stick_first);
    assert_eq!(jobs.resume_set_aside(), 0, "{case}");
    assert_eq!(std::fs::read(stick.join("song.wav")).unwrap(), b"the whole song", "{case}");
  }
}

/// A published export needs no source for its follow-ups: it is offered while its source's share is gone.
#[test]
fn a_published_export_is_offered_while_its_source_share_is_gone() {
  let (_dir, base) = temp();
  let journal = base.join("journal");
  let share = PathBuf::from(r"\\?\UNC\nas\media\");
  leave(&journal, &base, "film", |record| {
    record.state = "published".into();
    record.source = DeliverySource::Copy { path: text(&share.join("music.wav")), media_ref: "media_music".into() };
  });
  let _gone = Gone::new(&share, ERROR_BAD_NETPATH);
  let jobs = open(&journal).unwrap();
  assert!(jobs.recover_exports().is_empty());
  assert_eq!(jobs.list().iter().map(|job| (job.id.as_str(), job.code)).collect::<Vec<_>>(), [("film", Some(0))]);
}

/// The app's removal of `file` is refused and leaves it.
fn keeps(jobs: &Supervisor, file: &Path) {
  let removed = jobs.with_unleased_path(file, || std::fs::remove_file(file).map_err(|error| error.to_string()));
  assert_eq!(std::fs::read(file).ok().as_deref(), Some(&b"another file"[..]));
  assert!(removed.is_err());
}

/// The second review of #321: a file that takes the staging name of an export that is over is not the app's to remove.
#[test]
fn a_file_at_an_ended_exports_staging_name_is_not_removed() {
  let (_dir, base) = temp();
  let journal = base.join("journal");
  let jobs = owner(&journal);
  let film = intent(&jobs, &base, "film");
  render_bytes(&jobs, &film, b"the film");
  jobs.verify_delivery("film").unwrap();
  jobs.publish_delivery("film").unwrap();
  let song = intent(&jobs, &base, "song");
  jobs.cancel_delivery("song").unwrap();
  std::fs::remove_file(&song.stage_path).unwrap();
  let (film, song) = (PathBuf::from(film.stage_path), PathBuf::from(song.stage_path));
  for stage in [&film, &song] { std::fs::write(stage, b"another file").unwrap(); keeps(&jobs, stage); }
  let jobs = open(&journal).unwrap();
  for stage in [&film, &song] { keeps(&jobs, stage); }
  jobs.complete_delivery("film").unwrap();
  keeps(&jobs, &film);
  // Nor once finished receipts are pruned.
  for number in 0..50 { leave(&journal, &base, &format!("later-{number:02}"), finished); }
  let jobs = open(&journal).unwrap();
  jobs.complete_delivery("later-00").unwrap();
  keeps(&jobs, &film);
}

/// Swaps the folder for another as the worker is checked, after the export's files were: a folder that changes while a
/// recovery reads its sources.
struct SwapsAt { films: PathBuf, own: PathBuf, armed: std::sync::atomic::AtomicBool }

impl SwapsAt {
  fn swap(&self) {
    if self.armed.swap(false, Ordering::SeqCst) {
      std::fs::rename(&self.films, &self.own).unwrap();
      std::fs::create_dir(&self.films).unwrap();
    }
  }
}

impl Spawner for SwapsAt {
  fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> {
    self.swap();
    NoSpawn.identity(program)
  }
  fn spawn(&self, spec: &JobSpec, notify: Arc<dyn Fn(ProcEvent) + Send + Sync>, workspace: Arc<Workspace>) -> Result<u32, String> {
    Writes(b"rendered again").spawn(spec, notify, workspace)
  }
  fn kill(&self, _: &str, _: u32) {}
}

/// Swaps the folder for another as a copy's source is read.
struct SwapsAsRead(SwapsAt);

impl Spawner for SwapsAsRead {
  fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> { NoSpawn.identity(program) }
  fn dependency_identity(&self, path: &Path, check: &dyn Fn() -> Result<(), String>) -> Result<ArtifactIdentity, String> {
    self.0.swap();
    NoSpawn.dependency_identity(path, check)
  }
  fn spawn(&self, spec: &JobSpec, notify: Arc<dyn Fn(ProcEvent) + Send + Sync>, workspace: Arc<Workspace>) -> Result<u32, String> {
    NoSpawn.spawn(spec, notify, workspace)
  }
  fn kill(&self, _: &str, _: u32) {}
}

/// The second review of #321: a folder that only has the export's folder's name gets no new staging file, whether it took
/// the name while the app was closed (an older record knows no folder) or while the recovery read the sources.
#[test]
fn a_folder_that_only_has_the_name_gets_no_staging_file() {
  for older in [true, false] {
    let (_dir, base) = temp();
    let (journal, films, own) = (base.join("journal"), base.join("films"), base.join("own-films"));
    std::fs::create_dir(&films).unwrap();
    let delivery = cut_off_render(&journal, &films, "film");
    let swap = Arc::new(SwapsAt { films: films.clone(), own: own.clone(), armed: (!older).into() });
    if older {
      edit(&journal, "film", |record| {
        let record = record.as_object_mut().unwrap();
        for made in ["stage_file", "copy_file", "stage_dir"] { record.remove(made); }
      });
      std::fs::rename(&films, &own).unwrap();
      std::fs::create_dir(&films).unwrap();
    } else {
      std::fs::remove_file(&delivery.stage_path).unwrap();
    }
    let jobs = Supervisor { spawner: swap, ..open(&journal).unwrap() };
    assert!(jobs.recover_exports().is_empty(), "older={older}");
    assert!(std::fs::read_dir(&films).unwrap().next().is_none(), "nothing is written into the other folder, older={older}");
    assert!(jobs.list().is_empty(), "older={older}");
    assert_eq!(jobs.resume_set_aside(), 1, "older={older}");
    std::fs::remove_dir(&films).unwrap();
    std::fs::rename(&own, &films).unwrap();
    assert_eq!(jobs.resume_set_aside(), 0, "older={older}");
    jobs.verify_delivery("film").unwrap();
    jobs.publish_delivery("film").unwrap();
    assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), b"rendered again", "older={older}");
  }
}

/// The same for a copy: the folder changes while its recovery reads the source, and the copy waits for its own folder.
#[test]
fn a_folder_swapped_while_a_copy_is_read_gets_nothing() {
  for older in [true, false] {
    let (_dir, base) = temp();
    let (journal, films, own, source) = (base.join("journal"), base.join("films"), base.join("own-films"), base.join("source.wav"));
    std::fs::create_dir(&films).unwrap();
    std::fs::write(&source, b"the whole song").unwrap();
    owner(&journal).prepare_delivery("song".into(), "project".into(), text(&films.join("song.partial")),
      text(&films.join("song.wav")), DeliverySource::Copy { path: text(&source), media_ref: "media_song".into() }).unwrap();
    if older {
      edit(&journal, "song", |record| {
        let record = record.as_object_mut().unwrap();
        for made in ["stage_file", "copy_file", "stage_dir"] { record.remove(made); }
      });
    }
    let swap = Arc::new(SwapsAsRead(SwapsAt { films: films.clone(), own: own.clone(), armed: true.into() }));
    let jobs = Supervisor { spawner: swap, ..open(&journal).unwrap() };
    assert!(jobs.recover_exports().is_empty(), "older={older}");
    assert!(std::fs::read_dir(&films).unwrap().next().is_none(), "nothing is written into the other folder, older={older}");
    assert!(jobs.list().is_empty(), "older={older}");
    std::fs::remove_dir(&films).unwrap();
    std::fs::rename(&own, &films).unwrap();
    assert_eq!(jobs.resume_set_aside(), 0, "older={older}");
    assert_eq!(std::fs::read(films.join("song.wav")).unwrap(), b"the whole song", "older={older}");
  }
}

/// And once the copy is announced, before it writes: nothing is written into the other folder, and the copy fails as any
/// export that lost its folder while it ran.
#[test]
fn a_folder_swapped_as_a_copy_starts_to_write_gets_nothing() {
  for older in [true, false] {
    let (_dir, base) = temp();
    let (journal, films, own, source) = (base.join("journal"), base.join("films"), base.join("own-films"), base.join("source.wav"));
    std::fs::create_dir(&films).unwrap();
    std::fs::write(&source, b"the whole song").unwrap();
    owner(&journal).prepare_delivery("song".into(), "project".into(), text(&films.join("song.partial")),
      text(&films.join("song.wav")), DeliverySource::Copy { path: text(&source), media_ref: "media_song".into() }).unwrap();
    if older {
      edit(&journal, "song", |record| {
        let record = record.as_object_mut().unwrap();
        for made in ["stage_file", "copy_file", "stage_dir"] { record.remove(made); }
      });
    }
    let (folder, aside, armed) = (films.clone(), own.clone(), std::sync::atomic::AtomicBool::new(true));
    let jobs = Supervisor { notify: Arc::new(move |notice| {
      if matches!(notice, Notice::Changed(view) if view.state == JobState::Running) && armed.swap(false, Ordering::SeqCst) {
        std::fs::rename(&folder, &aside).unwrap();
        std::fs::create_dir(&folder).unwrap();
      }
    }), ..open(&journal).unwrap() };
    assert_eq!(jobs.recover_exports().len(), 1, "older={older}");
    assert!(std::fs::read_dir(&films).unwrap().next().is_none(), "nothing is written into the other folder, older={older}");
  }
}

/// An older record knows no folder, so its cut-off render cannot be made again once its staging file is gone: it waits, and
/// its name is free for another export meanwhile.
#[test]
fn an_older_export_without_its_staging_file_waits_and_keeps_no_name() {
  let (_dir, base) = temp();
  let journal = base.join("journal");
  let delivery = cut_off_render(&journal, &base, "film");
  edit(&journal, "film", |record| {
    let record = record.as_object_mut().unwrap();
    for made in ["stage_file", "copy_file", "stage_dir"] { record.remove(made); }
  });
  std::fs::remove_file(&delivery.stage_path).unwrap();
  let waiting = receipt(&journal, "film");
  let jobs = open(&journal).unwrap();
  assert!(jobs.recover_exports().is_empty());
  assert_eq!(jobs.resume_set_aside(), 1);
  export_to(&jobs, "next", Path::new(&delivery.dest_path));
  assert_eq!(receipt(&journal, "film"), waiting);
}

/// A record from before folder identities whose file is already in place finishes; its staging file is gone for good.
#[test]
fn an_older_export_caught_publishing_finishes() {
  for state in ["publishing", "verified"] {
    let (_dir, base) = temp();
    let (journal, stick) = (base.join("journal"), base.join("stick"));
    checked_copy(&journal, &stick, &base.join("source.wav"));
    std::fs::rename(stick.join("song.partial"), stick.join("song.wav")).unwrap();
    edit(&journal, "song", |record| {
      record["state"] = state.into();
      let record = record.as_object_mut().unwrap();
      for made in ["stage_file", "copy_file", "stage_dir"] { record.remove(made); }
    });
    let jobs = open(&journal).unwrap();
    assert!(jobs.recover_exports().is_empty(), "{state}");
    assert_eq!(jobs.delivery_list()[0].state, "published", "{state}");
  }
}

/// The second review of #321: at a start without the folder or the source of an export it waits, start after start: it does
/// not fail, its partial stays, its attempt is not spent and its name is free meanwhile.
#[test]
fn a_start_without_the_folder_or_source_of_an_export_leaves_it_waiting() {
  for missing in ["folder", "source", "folder at the source"] {
    let (_dir, base) = temp();
    let (journal, stick, source) = (base.join("journal"), base.join("stick"), base.join("source.wav"));
    std::fs::create_dir(&stick).unwrap();
    std::fs::write(&source, b"the whole song").unwrap();
    owner(&journal).prepare_delivery("song".into(), "project".into(), text(&stick.join("song.partial")),
      text(&stick.join("song.wav")), DeliverySource::Copy { path: text(&source), media_ref: "media_song".into() }).unwrap();
    let there = if missing == "folder" { stick.clone() } else { source.clone() };
    let away = base.join("away");
    std::fs::rename(&there, &away).unwrap();
    if missing == "folder at the source" { std::fs::create_dir(&source).unwrap(); }
    for start in 0..2 {
      let jobs = open(&journal).unwrap();
      assert!(jobs.recover_exports().is_empty(), "{missing}, start {start}");
      assert_eq!(jobs.resume_set_aside(), 1, "{missing}, start {start}");
      assert!(jobs.list().is_empty(), "{missing}, start {start}");
    }
    let left: ExportDelivery = serde_json::from_slice(&receipt(&journal, "song")).unwrap();
    assert_eq!((left.state.as_str(), left.recovery_attempts), ("prepared", 0), "{missing}");
    let jobs = open(&journal).unwrap();
    if missing != "folder" {
      assert!(stick.join("song.partial").exists(), "{missing}");
      export_to(&jobs, "next", &stick.join("song.wav"));
    }
    if missing == "folder at the source" { std::fs::remove_dir(&source).unwrap(); }
    std::fs::rename(&away, &there).unwrap();
    assert_eq!(jobs.resume_set_aside(), 0, "{missing}");
    let recovered = stick.join(if missing == "folder" { "song.wav" } else { "song 2.wav" });
    assert_eq!(std::fs::read(recovered).unwrap(), b"the whole song", "{missing}");
  }
}

/// Renders into the last output of its command, as the renderer does, or refuses to start, as the system does when the
/// renderer is not there.
struct Launcher(bool);

impl Launcher {
  fn start(&self, spec: &JobSpec, command: &[String], notify: Arc<dyn Fn(ProcEvent) + Send + Sync>) -> Result<u32, String> {
    if !self.0 { return Err("The system cannot find the file specified. (os error 2)".into()); }
    let output = PathBuf::from(command.last().ok_or("no output")?);
    let output = match &spec.cwd { Some(cwd) if output.is_relative() => Path::new(cwd).join(output), _ => output };
    std::fs::write(output, b"rendered again").map_err(|error| error.to_string())?;
    notify(ProcEvent::Exit(Some(0)));
    Ok(1)
  }
}

impl Spawner for Launcher {
  fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> { NoSpawn.identity(program) }
  fn spawn(&self, spec: &JobSpec, notify: Arc<dyn Fn(ProcEvent) + Send + Sync>, _: Arc<Workspace>) -> Result<u32, String> {
    self.start(spec, &spec.args, notify)
  }
  fn spawn_stream(&self, spec: &JobSpec, notify: Arc<dyn Fn(ProcEvent) + Send + Sync>,
    guard: Arc<dyn Fn() -> Result<(), String> + Send + Sync>, _: Arc<Workspace>) -> Result<u32, String> {
    guard()?;
    self.start(spec, spec.steps.last().ok_or("no steps")?, notify)
  }
  fn kill(&self, _: &str, _: u32) {}
}

/// The second review of #321: a recovery's one attempt is spent only by a render that started, one pass at a time, steps at
/// once or streamed.
#[test]
fn a_recovery_the_system_refuses_to_start_keeps_its_attempt() {
  for way in ["one pass", "steps at once", "streamed"] {
    let (_dir, base) = temp();
    let (journal, work) = (base.join("journal"), base.join("work"));
    let app = |spawner: Arc<dyn Spawner>| Supervisor::new(spawner, Arc::new(|_| {})).with_export_work_root(work.clone())
      .unwrap().with_export_root(journal.clone()).unwrap();
    let delivery = {
      let jobs = app(Arc::new(NoSpawn));
      let delivery = intent(&jobs, &base, "film");
      let mut spec = JobSpec { id: "film".into(), lane: "export".into(), program: "ffmpeg".into(),
        args: vec![delivery.stage_path.clone()], steps: Vec::new(), cwd: None, meta: serde_json::json!({ "kind": "export" }) };
      if way != "one pass" {
        let part = |name: &str| vec!["-f".into(), "nut".into(), name.to_string()];
        spec.cwd = Some(jobs.stage_render_scratch("film", vec![], vec![]).unwrap());
        spec.args = part("part0.nut");
        spec.steps = vec![part("part1.nut"), vec![delivery.stage_path.clone()]];
        if way == "streamed" { spec.meta["renderTransport"] = "partition-pipes-v1".into(); }
        else { spec.meta["renderParallel"] = serde_json::json!({ "width": 2, "independent": [0, 1] }); }
      }
      jobs.retain_render_job(&spec).unwrap();
      delivery
    };
    let spent = || serde_json::from_slice::<ExportDelivery>(&receipt(&journal, "film")).unwrap().recovery_attempts;
    assert!(app(Arc::new(Launcher(false))).recover_exports().is_empty(), "{way}");
    assert_eq!(spent(), 0, "{way}");
    assert!(app(Arc::new(Launcher(true))).recover_exports().is_empty(), "{way}");
    assert_eq!(std::fs::read(&delivery.stage_path).unwrap(), b"rendered again", "{way}");
    assert_eq!(spent(), 1, "{way}");
  }
}

#[test]
fn a_copy_recovery_that_never_writes_keeps_its_attempt() {
  let (_dir, base) = temp();
  let (journal, source, dest) = (base.join("journal"), base.join("source.wav"), base.join("song.wav"));
  std::fs::write(&source, b"the whole song").unwrap();
  let delivery = owner(&journal).prepare_delivery("song".into(), "project".into(), text(&base.join("song.partial")),
    text(&dest), DeliverySource::Copy { path: text(&source), media_ref: "media_song".into() }).unwrap();
  // Its temporary's name is taken, so the copy cannot start writing.
  let taken = Path::new(&delivery.stage_path).with_file_name(format!("{}pending", delivery.copy_scratch_prefix()));
  std::fs::write(&taken, b"another file").unwrap();
  assert_eq!(open(&journal).unwrap().recover_exports().len(), 1);
  let left: ExportDelivery = serde_json::from_slice(&receipt(&journal, "song")).unwrap();
  assert_eq!((left.state.as_str(), left.recovery_attempts), ("prepared", 0));
  std::fs::remove_file(&taken).unwrap();
  assert!(open(&journal).unwrap().recover_exports().is_empty());
  assert_eq!(std::fs::read(&dest).unwrap(), b"the whole song");
}

