//! Films an earlier launch of the app left behind: the next one plays each through with the app's own ffmpeg before it saves it, so one
//! that only looks whole is refused, and every whole one is saved (art-daddy/backlog#545).
use super::finished_file::{bundled, made, part, played, rendered_as, AAC, BEFORE, H264, PICTURES, REFUSED, SOUND};
use super::*;

/// The app's own ffmpeg, which plays films and encodes them. A cut off encode leaves half a film and never says that it ended.
struct Bundled { cut_off: bool }
impl Spawner for Bundled {
  fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> { NoSpawn.identity(program) }
  fn worker_file(&self, _: &str) -> Option<PathBuf> { Some(bundled()) }
  fn spawn(&self, spec: &JobSpec, notify: Arc<dyn Fn(ProcEvent) + Send + Sync>, _: Arc<Workspace>) -> Result<u32, String> {
    let made = std::process::Command::new(bundled()).args(&spec.args).output().map_err(|error| error.to_string())?;
    assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
    if self.cut_off {
      let film = std::fs::OpenOptions::new().write(true).open(spec.args.last().unwrap()).unwrap();
      film.set_len(film.metadata().unwrap().len() / 2).unwrap();
    } else { notify(ProcEvent::Exit(made.status.code())); }
    Ok(1)
  }
  fn kill(&self, _: &str, _: u32) {}
}

fn launch(dir: &Path) -> Supervisor { Supervisor { spawner: Arc::new(Bundled { cut_off: false }), ..owner(&dir.join("journal")) } }

/// What the page writes into the job of an export (`ExportJobPlan` in src/timeline/render.ts).
fn planned(seconds: f64, sound: bool) -> serde_json::Value {
  serde_json::json!({ "kind": "export", "plan": { "duration": seconds, "output": { "fps": 30 }, "sources": [], "audioExpected": sound,
    "audioMustSpanVideo": sound } })
}

/// The launch after one that verified `film` and ended before it saved it, with its record in this state.
fn left(dir: &Path, film: &[u8], meta: serde_json::Value, state: &str) -> (Supervisor, ExportDelivery) {
  let (jobs, delivery) = rendered_as(dir, film, meta);
  jobs.verify_delivery(&delivery.id).expect("the launch that made it sees nothing wrong with it");
  {
    let mut entries = jobs.deliveries.lock().unwrap();
    let entry = entries.get_mut(&delivery.id).unwrap();
    entry.state = state.into();
    persist_delivery(jobs.journal().unwrap(), entry).unwrap();
  }
  drop(jobs);
  let jobs = launch(dir);
  assert!(jobs.recover_exports().is_empty());
  assert_eq!(jobs.list()[0].code, Some(0), "the page finds a finished job");
  (jobs, delivery)
}

fn films(dir: &Path) -> Vec<String> {
  let mut films = std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
    .filter(|name| name.ends_with(".mp4")).collect::<Vec<_>>();
  films.sort();
  films
}

/// Pictures of the right sizes at the right places, none of which says any more that it is one.
fn unshowable(film: &[u8]) -> Vec<u8> {
  let mut film = film.to_vec();
  let (media, size) = part(&film, b"mdat");
  let mut at = media + 8;
  while at < media + size {
    if matches!(film[at + 4] & 31, 1 | 5) { film[at + 4] = 12; }
    at += 4 + u32::from_be_bytes(film[at..at + 4].try_into().unwrap()) as usize;
  }
  film
}

#[test]
fn a_film_that_only_looks_whole_is_not_saved_by_the_next_launch() {
  let work = tempfile::tempdir().unwrap();
  let film = |args: &[&[&str]]| made(work.path(), &[&args.concat(), &["-f", "mp4", "film.partial"]]);
  let short = ["-f", "lavfi", "-i", "sine=sample_rate=48000:duration=0.4"];
  for (how, film, sound) in [
    ("no picture can be shown", unshowable(&film(&[PICTURES, H264])), false),
    ("the last pictures are not there", film(&[PICTURES, SOUND, &["-t", "0.9"], H264, AAC]), true),
    ("there is no sound", film(&[PICTURES, H264]), true),
    ("the sound ends early", film(&[PICTURES, &short, H264, AAC]), true),
  ] {
    let dir = tempfile::tempdir().unwrap();
    let (jobs, delivery) = left(dir.path(), &film, planned(1.0, sound), "verified");
    assert!(jobs.publish_delivery(&delivery.id).is_err(), "{how}: saved before it was played through");
    let said = jobs.verify_delivery(&delivery.id).err().unwrap_or_default();
    assert!(said.starts_with(REFUSED), "{how}: {said:?}");
    assert!(jobs.publish_delivery(&delivery.id).is_err(), "{how}");
    assert_eq!(films(dir.path()), ["film.mp4"], "{how}");
    assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), BEFORE, "{how}");
    // The page ends it, and the launch after that has nothing left to do for it.
    assert!(jobs.fail_delivery(&delivery.id).unwrap(), "{how}");
    jobs.complete_delivery(&delivery.id).unwrap();
    assert!(!Path::new(&delivery.stage_path).exists(), "{how}");
    drop(jobs);
    let jobs = launch(dir.path());
    assert!(jobs.recover_exports().is_empty() && jobs.list().is_empty(), "{how}");
  }
}

#[test]
fn a_whole_film_an_earlier_launch_left_is_saved_beside_what_is_there() {
  let work = tempfile::tempdir().unwrap();
  let blip = ["-f", "lavfi", "-i", "sine=sample_rate=48000:duration=0.01", "-frames:v", "1"];
  let films_and_plans: [(&str, &[&[&str]], serde_json::Value); 5] = [
    ("pictures and sound", &[PICTURES, SOUND, H264, AAC], planned(1.0, true)),
    ("pictures alone", &[PICTURES, H264], planned(1.0, false)),
    ("one picture and less than a packet of sound", &[PICTURES, &blip, H264, AAC], planned(1.0 / 30.0, true)),
    ("a length that ends inside a picture", &[PICTURES, SOUND, &["-t", "0.99"], H264, AAC], planned(0.99, true)),
    ("a job without a plan", &[PICTURES, SOUND, H264, AAC], serde_json::json!({ "kind": "export" })),
  ];
  for (how, args, meta) in films_and_plans {
    let film = made(work.path(), &[&args.concat(), &["-f", "mp4", "film.partial"]]);
    for state in ["verified", "publishing"] {
      let dir = tempfile::tempdir().unwrap();
      let (jobs, delivery) = left(dir.path(), &film, meta.clone(), state);
      jobs.verify_delivery(&delivery.id).unwrap_or_else(|said| panic!("{how}, {state}: {said}"));
      let saved = jobs.publish_delivery(&delivery.id).unwrap_or_else(|said| panic!("{how}, {state}: {said}"));
      assert_eq!(films(dir.path()), ["film 2.mp4", "film.mp4"], "{how}, {state}");
      assert!(std::fs::read(&saved.dest_path).unwrap() == film, "{how}, {state}: other bytes were saved");
      assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), BEFORE, "{how}, {state}");
      assert_eq!(jobs.players.count(), 0);
    }
  }
}

#[test]
fn a_film_that_reached_its_place_before_the_app_ended_is_saved_without_the_page() {
  let work = tempfile::tempdir().unwrap();
  let film = made(work.path(), &[PICTURES, H264, &["-f", "mp4", "film.partial"]]);
  let dir = tempfile::tempdir().unwrap();
  let (jobs, delivery) = left(dir.path(), &film, planned(1.0, false), "publishing");
  drop(jobs);
  std::fs::rename(&delivery.stage_path, &delivery.dest_path).unwrap();
  let jobs = launch(dir.path());
  assert!(jobs.recover_exports().is_empty());
  assert_eq!(jobs.delivery_list()[0].state, "published");
  assert_eq!(films(dir.path()), ["film.mp4"]);
}

#[test]
fn footage_changed_after_the_film_was_verified_does_not_cost_the_film() {
  let work = tempfile::tempdir().unwrap();
  let film = made(work.path(), &[PICTURES, H264, &["-f", "mp4", "film.partial"]]);
  for state in ["verified", "prepared"] {
    let dir = tempfile::tempdir().unwrap();
    let footage = dir.path().join("footage.mov");
    std::fs::write(&footage, b"what was filmed").unwrap();
    let mut meta = planned(1.0, false);
    meta["plan"]["sources"] = serde_json::json!([{ "path": footage }]);
    let (jobs, delivery) = left(dir.path(), &film, meta, state);
    std::fs::write(&footage, b"what was edited").unwrap();
    let said = jobs.verify_delivery(&delivery.id).map(|_| ());
    // Without a finished check nobody can say whether the change came during the encode.
    assert_eq!(said.is_ok(), state == "verified", "{state}: {said:?}");
    assert_eq!(jobs.publish_delivery(&delivery.id).is_ok(), state == "verified", "{state}");
  }
}

#[test]
fn a_stop_and_the_end_of_the_app_end_the_playing_at_once() {
  let work = tempfile::tempdir().unwrap();
  made(work.path(), &[PICTURES, H264, &["-f", "mp4", "second.mp4"]]);
  let film = made(work.path(), &[&["-stream_loop", "59", "-i", "second.mp4", "-c", "copy", "-f", "mp4", "minute.partial"]]);
  for quit in [false, true] {
    let dir = tempfile::tempdir().unwrap();
    let (jobs, delivery) = left(dir.path(), &film, planned(60.0, false), "verified");
    let said = std::thread::scope(|scope| {
      let checking = scope.spawn(|| jobs.verify_delivery(&delivery.id).map(|_| ()));
      while jobs.players.count() == 0 {
        assert!(!checking.is_finished(), "it ended without a decoder");
        std::thread::sleep(std::time::Duration::from_millis(1));
      }
      if quit { jobs.kill_all(); } else { assert!(jobs.cancel_delivery(&delivery.id).unwrap()); }
      checking.join().unwrap()
    });
    let said = said.expect_err("it was played to the end");
    assert!(!said.starts_with(REFUSED), "the film is not at fault: {said}");
    assert_eq!(jobs.players.count(), 0);
    assert_eq!(films(dir.path()), ["film.mp4"]);
    if !quit {
      assert_eq!(jobs.delivery_list()[0].state, "cancelled");
      assert!(jobs.verify_delivery(&delivery.id).is_err());
      continue;
    }
    // The page's word that it failed, while the app closes, does not give the film up.
    assert!(!jobs.fail_delivery(&delivery.id).unwrap());
    drop(jobs);
    let jobs = launch(dir.path());
    assert!(jobs.recover_exports().is_empty());
    jobs.verify_delivery(&delivery.id).unwrap();
    jobs.publish_delivery(&delivery.id).unwrap();
    assert_eq!(films(dir.path()), ["film 2.mp4", "film.mp4"]);
  }
}

#[test]
fn a_film_that_cannot_be_checked_is_kept_and_saved_by_a_later_check() {
  let work = tempfile::tempdir().unwrap();
  let film = made(work.path(), &[PICTURES, H264, &["-f", "mp4", "film.partial"]]);
  let dir = tempfile::tempdir().unwrap();
  let (jobs, delivery) = left(dir.path(), &film, planned(1.0, false), "verified");
  drop(jobs);
  // A launch whose ffmpeg cannot be started.
  let jobs = owner(&dir.path().join("journal"));
  assert!(jobs.recover_exports().is_empty());
  let said = jobs.verify_delivery(&delivery.id).map(|_| ()).unwrap_err();
  assert!(said.starts_with("could not start ffmpeg"), "{said}");
  assert!(!jobs.fail_delivery(&delivery.id).unwrap(), "a film nobody checked is not given up");
  assert_eq!(std::fs::read(&delivery.stage_path).unwrap(), film);
  drop(jobs);
  let jobs = launch(dir.path());
  assert!(jobs.recover_exports().is_empty());
  jobs.verify_delivery(&delivery.id).unwrap();
  jobs.publish_delivery(&delivery.id).unwrap();
  assert_eq!(films(dir.path()), ["film 2.mp4", "film.mp4"]);
}

#[cfg(windows)]
#[test]
fn a_decoder_that_cannot_open_the_film_does_not_refuse_it() {
  use std::os::windows::fs::OpenOptionsExt;
  let work = tempfile::tempdir().unwrap();
  made(work.path(), &[PICTURES, H264, &["-f", "mp4", "film.partial"]]);
  let film = work.path().join("film.partial");
  let _held = std::fs::OpenOptions::new().read(true).share_mode(0).open(&film).unwrap();
  let said = crate::jobs::decoded::plays(&bundled(), &film, &planned(1.0, false), &Default::default(), &|| Ok(())).unwrap_err();
  assert!(said.starts_with(STAGED_UNREADABLE), "{said}");
}

#[test]
fn an_export_the_app_was_cut_off_in_ends_as_the_same_film() {
  let work = tempfile::tempdir().unwrap();
  made(work.path(), &[PICTURES, SOUND, H264, AAC, &["-f", "mp4", "footage.mp4"]]);
  let footage = work.path().join("footage.mp4").to_string_lossy().into_owned();
  let export = |cut_off: bool| {
    let dir = tempfile::tempdir().unwrap();
    let jobs = Supervisor { spawner: Arc::new(Bundled { cut_off }), ..owner(&dir.path().join("journal")) };
    let delivery = intent(&jobs, dir.path(), "film");
    let mut meta = planned(1.0, true);
    meta["plan"]["sources"] = serde_json::json!([{ "path": footage }]);
    let args = [&["-y", "-nostdin", "-v", "error", "-i", &footage, "-vf", "hue=h=90"], H264, AAC, &["-f", "mp4", &delivery.stage_path]].concat();
    jobs.submit(JobSpec { id: delivery.id.clone(), lane: "export".into(), program: "ffmpeg".into(),
      args: args.into_iter().map(String::from).collect(), steps: Vec::new(), cwd: None, meta }).unwrap();
    let jobs = if cut_off {
      assert!(played(work.path(), &std::fs::read(&delivery.stage_path).unwrap()).is_none(), "half a film plays");
      drop(jobs);
      let next = launch(dir.path());
      assert!(next.recover_exports().is_empty());
      next
    } else { jobs };
    assert_eq!(jobs.list()[0].code, Some(0));
    jobs.verify_delivery(&delivery.id).unwrap();
    let saved = jobs.publish_delivery(&delivery.id).unwrap();
    assert_eq!(films(dir.path()), ["film.mp4"]);
    played(work.path(), &std::fs::read(&saved.dest_path).unwrap()).expect("the saved film plays")
  };
  let (whole, recovered) = (export(false), export(true));
  // Every picture and every piece of sound, with its time and length.
  assert_eq!(String::from_utf8_lossy(&recovered), String::from_utf8_lossy(&whole));
}
