//! Films the app's own ffmpeg made, damaged in each way their bytes can go wrong between the encoder and the disk: none of them may
//! reach the person's folder, and every whole one must (art-daddy/backlog#545). ffmpeg is the judge: it says that a damaged film is
//! one, and that a saved one plays.
use super::*;
use std::process::{Command, Output};

/// How the refusal of a damaged film starts.
pub(super) const REFUSED: &str = "finished-file verification failed";
pub(super) const BEFORE: &[u8] = b"the file that was there before";
/// A second of noise, so that every picture is large, and a second of sound.
pub(super) const PICTURES: &[&str] = &["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1,noise=alls=30:allf=t+u"];
pub(super) const SOUND: &[&str] = &["-f", "lavfi", "-i", "sine=frequency=523:sample_rate=48000:duration=1"];
pub(super) const H264: &[&str] = &["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"];
pub(super) const AAC: &[&str] = &["-c:a", "aac", "-ac", "2"];
const LIST_FIRST: &[&str] = &["-movflags", "+faststart"];
/// What the app encodes with on a graphics chip, with its own arguments (src/timeline/exportEncoder.ts). A PC has at most those of
/// its own chip; every Mac has Apple's, if only in software.
const CHIPS: &[&[&str]] = if cfg!(target_os = "macos") {
  &[&["-c:v", "h264_videotoolbox", "-q:v", "63", "-g", "250", "-allow_sw", "1", "-pix_fmt", "nv12"]]
} else {
  &[&["-c:v", "h264_amf", "-usage", "transcoding", "-quality", "quality", "-rc", "cqp", "-qp_i", "24", "-qp_p", "24", "-qp_b", "24",
      "-pix_fmt", "yuv420p"],
    &["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "21", "-b:v", "0", "-pix_fmt", "yuv420p"],
    &["-c:v", "h264_qsv", "-global_quality", "21", "-pix_fmt", "nv12"]]
};

/// The app's own ffmpeg.
pub(in crate::jobs) fn bundled() -> PathBuf {
  let target = if cfg!(windows) { "x86_64-pc-windows-msvc.exe" } else if cfg!(target_os = "macos") { "aarch64-apple-darwin" }
    else { "x86_64-unknown-linux-gnu" };
  Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries").join(format!("artdaddy-ffmpeg-{target}"))
}

fn ffmpeg(dir: &Path, args: &[&str]) -> Output {
  Command::new(bundled()).current_dir(dir).args(["-y", "-nostdin", "-v", "error"]).args(args).output().expect("the app's own ffmpeg starts")
}

/// The file these arguments make, in the format the last one before its name says.
pub(in crate::jobs) fn made(dir: &Path, args: &[&[&str]]) -> Vec<u8> {
  let args = args.concat();
  let made = ffmpeg(dir, &args);
  assert!(made.status.success(), "{args:?}: {}", String::from_utf8_lossy(&made.stderr));
  std::fs::read(dir.join(args[args.len() - 1])).unwrap()
}

/// Every picture and piece of sound ffmpeg decodes from a film, or `None` when it stumbles anywhere in it.
pub(super) fn played(dir: &Path, film: &[u8]) -> Option<Vec<u8>> {
  std::fs::write(dir.join("played.mp4"), film).unwrap();
  let played = ffmpeg(dir, &["-xerror", "-err_detect", "explode", "-i", "played.mp4", "-map", "0:v", "-map", "0:a?", "-f", "framemd5", "-"]);
  (played.status.success() && played.stderr.is_empty()).then_some(played.stdout)
}

/// An export whose encoder ended with 0 and left exactly `film` behind. A file is already at its destination.
fn rendered(dir: &Path, film: &[u8]) -> (Supervisor, ExportDelivery) { rendered_as(dir, film, serde_json::json!({ "kind": "export" })) }

/// The same, with what the page wrote into its job.
pub(super) fn rendered_as(dir: &Path, film: &[u8], meta: serde_json::Value) -> (Supervisor, ExportDelivery) {
  struct Leaves(Vec<u8>);
  impl Spawner for Leaves {
    fn identity(&self, program: &str) -> Result<ArtifactIdentity, String> { NoSpawn.identity(program) }
    fn spawn(&self, spec: &JobSpec, notify: Arc<dyn Fn(ProcEvent) + Send + Sync>, _: Arc<Workspace>) -> Result<u32, String> {
      std::fs::write(spec.args.last().ok_or("no output is named")?, &self.0).map_err(|error| error.to_string())?;
      notify(ProcEvent::Exit(Some(0)));
      Ok(123)
    }
    fn kill(&self, _: &str, _: u32) {}
  }
  let jobs = owner(&dir.join("journal"));
  let delivery = intent(&jobs, dir, "film");
  let encoder = Supervisor { spawner: Arc::new(Leaves(film.to_vec())), ..jobs.clone() };
  encoder.submit(JobSpec { id: delivery.id.clone(), lane: "export".into(), program: "ffmpeg".into(),
    args: vec!["-f".into(), "mp4".into(), delivery.stage_path.clone()], steps: Vec::new(), cwd: None, meta }).unwrap();
  std::fs::write(&delivery.dest_path, BEFORE).unwrap();
  (jobs, delivery)
}

/// Where a box of the film starts, and how long it is.
pub(super) fn part(film: &[u8], kind: &[u8; 4]) -> (usize, usize) {
  let mut at = 0;
  loop {
    let size = u32::from_be_bytes(film[at..at + 4].try_into().unwrap()) as usize;
    if film[at + 4..at + 8] == kind[..] { return (at, size); }
    at += size;
  }
}

/// The film with one entry of its pictures' table changed by `by`. The entries of `table` begin `start` bytes behind its name.
fn relisted(film: &[u8], table: &[u8; 4], start: usize, entry: usize, by: i32) -> Vec<u8> {
  let (list, size) = part(film, b"moov");
  let named = film[list..list + size].windows(4).position(|four| four == table).expect("the list has the table");
  let at = list + named + 4 + start + 4 * entry;
  let mut film = film.to_vec();
  let value = u32::from_be_bytes(film[at..at + 4].try_into().unwrap()).wrapping_add_signed(by);
  film[at..at + 4].copy_from_slice(&value.to_be_bytes());
  film
}

/// The film damaged in each way, and whether a decoder must stumble over it too. The rest are wrong lists and bytes that belong to
/// nothing, which a decoder may put up with.
fn damages(film: &[u8], at: usize) -> Vec<(&'static str, Vec<u8>, bool)> {
  const BLOCK: usize = 64 * 1024;
  let (before, rest) = film.split_at(at);
  let (block, after) = rest.split_at(BLOCK);
  let ((list, list_size), (media, _)) = (part(film, b"moov"), part(film, b"mdat"));
  let mut unfinished = film.to_vec();
  unfinished[media..media + 4].fill(0);
  vec![
    ("a block twice", [before, block, rest].concat(), true),
    ("a block twice and the end lost", [before, block, &rest[..rest.len() - BLOCK]].concat(), true),
    ("a block missing", [before, after].concat(), true),
    ("cut", before.to_vec(), true),
    ("a block of zeros", [before, &vec![0; BLOCK], after].concat(), true),
    ("no list", [&film[..list], &film[list + list_size..]].concat(), true),
    ("the size of the pictures and sound never written", unfinished, media < list),
    ("nine bytes too many", [film, &film[at..at + 9]].concat(), false),
    ("a picture one byte too short in the list", relisted(film, b"stsz", 12, 5, -1), false),
    ("a picture one byte too long in the list", relisted(film, b"stsz", 12, 5, 1), false),
    ("a picture's place moved by one byte", relisted(film, b"stco", 8, 3, 1), false),
  ]
}

#[test]
fn a_damaged_film_is_never_saved() {
  let work = tempfile::tempdir().unwrap();
  let layouts: [&[&str]; 2] = [&[], LIST_FIRST];
  for layout in layouts {
    let good = made(work.path(), &[PICTURES, SOUND, H264, AAC, layout, &["-f", "mp4", "good.partial"]]);
    let frames = played(work.path(), &good).expect("the film plays before it is damaged");
    for at in [good.len() / 3, good.len() * 2 / 3] {
      for (how, bad, seen) in damages(&good, at) {
        let what = format!("{how}, at {at} of {} {layout:?}", good.len());
        if seen { assert!(played(work.path(), &bad).is_none_or(|shown| shown != frames), "a decoder sees nothing wrong with it: {what}"); }
        let dir = tempfile::tempdir().unwrap();
        let (jobs, delivery) = rendered(dir.path(), &bad);
        let said = jobs.verify_delivery(&delivery.id).err().unwrap_or_default();
        assert!(said.starts_with(REFUSED), "{what}: {said:?}");
        assert!(jobs.publish_delivery(&delivery.id).is_err(), "{what}");
        assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), BEFORE, "{what}");
        // The export ends there, and the next one can go to the same place.
        assert!(jobs.fail_delivery(&delivery.id).unwrap(), "{what}");
        std::fs::remove_file(&delivery.stage_path).unwrap();
        jobs.prepare_delivery("again".into(), "original-project".into(), dir.path().join("again.partial").to_string_lossy().into(),
          delivery.dest_path.clone(), DeliverySource::Render { paths: Vec::new() }).expect(&what);
      }
    }
  }
}

#[test]
fn a_whole_film_is_saved_however_it_was_made() {
  let work = tempfile::tempdir().unwrap();
  std::fs::write(work.path().join("chapters.txt"), ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=400\ntitle=One\n\
    [CHAPTER]\nTIMEBASE=1/1000\nSTART=400\nEND=1000\ntitle=Two\n").unwrap();
  for part in ["one.nut", "two.nut"] { made(work.path(), &[PICTURES, H264, &["-f", "nut", part]]); }
  std::fs::write(work.path().join("parts.txt"), "file one.nut\nfile two.nut\n").unwrap();
  let films: [(&str, &[&[&str]]); 9] = [
    ("pictures and sound", &[PICTURES, SOUND, H264, AAC]),
    ("pictures alone", &[PICTURES, H264]),
    ("one picture", &[PICTURES, &["-frames:v", "1"], H264]),
    ("one picture and less than a packet of sound", &[PICTURES, &["-f", "lavfi", "-i", "sine=sample_rate=48000:duration=0.01",
      "-frames:v", "1"], H264, AAC]),
    ("pictures at uneven times", &[PICTURES, SOUND, &["-vf", "select='lt(mod(n,7),3)'", "-fps_mode", "vfr"], H264, AAC]),
    ("sound that goes on behind the pictures and ends inside a packet", &[PICTURES, &["-f", "lavfi", "-i",
      "sine=sample_rate=48000:duration=1.2345"], H264, AAC]),
    ("the list in front", &[PICTURES, SOUND, H264, AAC, LIST_FIRST]),
    ("chapters and a timecode", &[PICTURES, SOUND, &["-i", "chapters.txt", "-map", "0:v", "-map", "1:a", "-map_chapters", "2",
      "-metadata", "timecode=01:00:00:00"], H264, AAC]),
    ("parts joined", &[&["-f", "concat", "-i", "parts.txt"], SOUND, &["-map", "0:v", "-map", "1:a", "-c:v", "copy"], AAC]),
  ];
  // Without one of these chips ffmpeg cannot open its encoder.
  let chips = CHIPS.iter().filter(|chip| cfg!(target_os = "macos")
    || ffmpeg(work.path(), &[PICTURES, **chip, &["-f", "null", "-"][..]].concat()).status.success())
    .map(|chip| (chip[1], vec![PICTURES, SOUND, *chip, AAC])).collect::<Vec<_>>();
  for (how, args) in films.into_iter().chain(chips.iter().map(|(how, args)| (*how, &args[..]))) {
    let film = made(work.path(), &[&args.concat(), &["-f", "mp4", "film.partial"]]);
    let dir = tempfile::tempdir().unwrap();
    let (jobs, delivery) = rendered(dir.path(), &film);
    jobs.verify_delivery(&delivery.id).unwrap_or_else(|said| panic!("{how}: {said}"));
    let published = jobs.publish_delivery(&delivery.id).unwrap_or_else(|said| panic!("{how}: {said}"));
    assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), BEFORE, "{how}: the file already there was touched");
    let saved = std::fs::read(&published.dest_path).unwrap();
    assert!(saved == film, "{how}: other bytes were saved");
    assert!(played(work.path(), &saved).is_some(), "{how}: what was saved does not play");

    // The same film with a hole in it is refused: the check did look into a film made this way.
    let mut holed = film;
    let (from, to) = (holed.len() / 4, holed.len() * 3 / 4);
    holed[from..to].fill(0);
    let dir = tempfile::tempdir().unwrap();
    let (jobs, delivery) = rendered(dir.path(), &holed);
    let said = jobs.verify_delivery(&delivery.id).err().unwrap_or_default();
    assert!(said.starts_with(REFUSED), "{how}, with a hole: {said:?}");
    println!("saved whole, refused with a hole: {how}");
  }
}

/// An older version of the app verified a file by reading it, not by looking into it.
#[test]
fn a_damaged_film_an_older_version_passed_is_refused_at_the_next_launch_and_can_be_ended() {
  let work = tempfile::tempdir().unwrap();
  let mut bad = made(work.path(), &[PICTURES, SOUND, H264, AAC, &["-f", "mp4", "good.partial"]]);
  let middle = bad.len() / 2;
  bad[middle..middle + 64 * 1024].fill(0);
  for state in ["verified", "publishing"] {
    let dir = tempfile::tempdir().unwrap();
    let (jobs, delivery) = rendered(dir.path(), &bad);
    {
      let mut entries = jobs.deliveries.lock().unwrap();
      let entry = entries.get_mut(&delivery.id).unwrap();
      entry.state = state.into();
      entry.identity = Some(artifact_identity(Path::new(&delivery.stage_path)).unwrap());
      persist_delivery(jobs.journal().unwrap(), entry).unwrap();
    }
    drop(jobs);
    let reopened = owner(&dir.path().join("journal"));
    assert!(reopened.recover_exports().is_empty(), "{state}");
    assert!(reopened.publish_delivery(&delivery.id).is_err(), "{state}");
    let said = reopened.verify_delivery(&delivery.id).err().unwrap_or_default();
    assert!(said.starts_with(REFUSED), "{state}: {said:?}");
    let films = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().file_name())
      .filter(|name| name.to_string_lossy().ends_with(".mp4")).collect::<Vec<_>>();
    assert_eq!(films, ["film.mp4"], "{state}");
    assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), BEFORE, "{state}");
    // The page ends it, and the launch after that has nothing left to do for it.
    assert!(reopened.fail_delivery(&delivery.id).unwrap(), "{state}");
    drop(reopened);
    assert!(owner(&dir.path().join("journal")).recover_exports().is_empty(), "{state}");
  }
}
