// Does a finished film play from its first picture to its last? (art-daddy/backlog#545)
//
// finished.rs holds a film against its own list. That costs an export nothing and does not look into a picture: a film whose pictures
// have the right sizes at the right places passes, even when no decoder can show one of them. While the app that made the film still runs,
// that is enough. After a crash, a power cut or a forced restart it is not, because what was written last may never have reached the disk.
// So a film of an earlier launch is played through by the bundled ffmpeg before it is saved, and what came out is held against the plan
// its export was started with. That takes as long as ffmpeg needs to decode the film, and writes nothing.
//
// A film that plays must pass. So ffmpeg's stricter reading (`-err_detect explode`) stays off, which also refuses oddities of a graphics
// chip's encoder that every player shows; and a decoder that ended with an error is started once more, with a single thread, because a PC
// that is short of memory for a moment must not cost anyone a film.
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use shared_child::SharedChild;

/// The decoders that run now. They end with the app, and none starts after that.
#[derive(Default)]
pub(super) struct Players(Mutex<Running>);

#[derive(Default)]
struct Running {
  closed: bool,
  decoders: Vec<Arc<SharedChild>>,
}

impl Players {
  fn running(&self) -> MutexGuard<'_, Running> { self.0.lock().unwrap_or_else(|error| error.into_inner()) }

  fn start(&self, command: &mut Command) -> Result<Decoder<'_>, String> {
    let mut running = self.running();
    if running.closed { return Err("the app is closing".into()); }
    #[cfg(windows)]
    let started = super::spawn_for_export(command);
    #[cfg(not(windows))]
    let started = SharedChild::spawn(command).map_err(|error| error.to_string());
    let process = Arc::new(started.map_err(|error| format!("could not start ffmpeg: {error}"))?);
    running.decoders.push(process.clone());
    Ok(Decoder { players: self, process })
  }

  pub(super) fn close(&self) {
    let mut running = self.running();
    running.closed = true;
    for decoder in &running.decoders { let _ = decoder.kill(); }
  }

  /// Whether the app is closing.
  pub(super) fn closed(&self) -> bool { self.running().closed }

  #[cfg(test)]
  pub(super) fn count(&self) -> usize { self.running().decoders.len() }
}

/// A decoder that ends when nobody waits for it any more.
struct Decoder<'a> {
  players: &'a Players,
  process: Arc<SharedChild>,
}

impl Decoder<'_> {
  fn end(&self) {
    let _ = self.process.kill();
    let _ = self.process.wait();
  }
}

impl Drop for Decoder<'_> {
  fn drop(&mut self) {
    self.end();
    self.players.running().decoders.retain(|other| !Arc::ptr_eq(other, &self.process));
  }
}

/// What a decoder told of its run.
#[derive(Clone, Copy, Debug, Default)]
struct Told {
  /// How it ended: 0 when nothing in the film stopped it.
  code: Option<i32>,
  /// A track the run asked for is not in the film.
  lacking: bool,
  pictures: u64,
  /// Where the last picture or piece of sound stands, in millionths of a second; `None` when there was none.
  last: Option<i64>,
}

impl Told {
  fn seconds(&self) -> f64 { self.last.unwrap_or(0) as f64 / 1e6 }
}

/// Reads what `-progress` writes, again and again until the end: the last word on each point counts.
fn told(out: Option<impl Read>) -> Told {
  let mut told = Told::default();
  let Some(out) = out else { return told };
  let mut lines = BufReader::new(out);
  let mut line = Vec::new();
  while lines.read_until(b'\n', &mut line).is_ok_and(|read| read > 0) {
    match String::from_utf8_lossy(&line).trim().split_once('=') {
      Some(("frame", count)) => told.pictures = count.trim().parse().unwrap_or(0),
      Some(("out_time_us", at)) => told.last = at.trim().parse().ok(),
      _ => {}
    }
    line.clear();
  }
  told
}

/// The first words of a decoder's complaints. The rest is read too, or it would wait for its reader for ever.
fn complaint(out: Option<impl Read>) -> String {
  let Some(mut out) = out else { return String::new() };
  let mut words = Vec::new();
  let _ = out.by_ref().take(2000).read_to_end(&mut words);
  let _ = std::io::copy(&mut out, &mut std::io::sink());
  String::from_utf8_lossy(&words).trim().to_string()
}

/// Decodes the streams of `film` that `streams` names, as fast as the PC can, until the end, the first error or a `stopped` that says why.
fn decode(ffmpeg: &Path, film: &Path, threads: &str, streams: &[&str], players: &Players, stopped: &dyn Fn() -> Result<(), String>)
  -> Result<Told, String> {
  let mut command = Command::new(ffmpeg);
  command.args(["-nostdin", "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1", "-xerror", "-threads", threads, "-i"])
    .arg(film).args(streams).args(["-f", "null", "-"])
    .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
  let decoder = players.start(&mut command)?;
  let (out, errors) = (decoder.process.take_stdout(), decoder.process.take_stderr());
  std::thread::scope(|scope| {
    let (told, complaint) = (scope.spawn(|| told(out)), scope.spawn(|| complaint(errors)));
    let ended = loop {
      match decoder.process.try_wait() {
        Ok(Some(status)) => break Ok(status),
        Ok(None) => {}
        Err(error) => break Err(error.to_string()),
      }
      if let Err(why) = stopped() { break Err(why); }
      std::thread::sleep(Duration::from_millis(100));
    };
    if ended.is_err() { decoder.end(); }
    let told = told.join().map_err(|_| "the report of ffmpeg could not be read")?;
    let complaint = complaint.join().unwrap_or_default();
    let code = ended?.code();
    // The log only: a path or a system's words in a refusal would be read as another cause (api/exportReason.ts).
    if code != Some(0) { log::warn!("ffmpeg stopped with {code:?} in a finished film, after {told:?}: {complaint}"); }
    Ok(Told { code, lacking: complaint.contains("matches no streams"), ..told })
  })
}

fn refused(why: std::fmt::Arguments<'_>) -> String {
  format!("finished-file verification failed: the finished file does not play as planned ({why})")
}

/// The ways ffmpeg ends that say something of the film: bytes it cannot read as a film (AVERROR_INVALIDDATA, of which Unix keeps the
/// low byte) and more wrong pictures than its limit. Any other end (a file it could not open, too little memory, a crash, a kill)
/// says nothing, unless ffmpeg read the film and found a track it was asked for missing (`Told::lacking`).
const BAD_DATA: [i32; 2] = [if cfg!(windows) { -1_094_995_529 } else { 183 }, 69];

/// What the page wrote into an export's job when it started it (`ExportJobPlan` in src/timeline/render.ts).
#[derive(Clone, Copy, Debug)]
struct Plan {
  duration: f64,
  rate: f64,
  sound: bool,
  sound_spans_pictures: bool,
}

impl Plan {
  /// `None` when the job says nothing usable, as one of an older version of the app may.
  fn of(meta: &serde_json::Value) -> Option<Self> {
    let plan = meta.get("plan")?;
    let above_zero = |value: &serde_json::Value| value.as_f64().filter(|number| *number > 0.0);
    let says = |what: &str| plan.get(what).and_then(serde_json::Value::as_bool) == Some(true);
    Some(Self {
      duration: above_zero(plan.get("duration")?)?,
      rate: above_zero(plan.get("output")?.get("fps")?)?,
      sound: says("audioExpected"),
      sound_spans_pictures: says("audioMustSpanVideo"),
    })
  }

  /// Every planned picture was made, and the last one stands where it belongs.
  fn fits_pictures(&self, told: Told) -> Result<(), String> {
    // As the page counts them (`framesOf` in src/timeline/finishedFileSample.ts).
    let pictures = (self.duration * self.rate - 1e-6).ceil() as u64;
    if told.pictures != pictures { return Err(refused(format_args!("{} of {pictures} pictures", told.pictures))); }
    let last = pictures.saturating_sub(1) as f64 / self.rate;
    if (told.seconds() - last).abs() > 1.0 / self.rate + 0.1 {
      return Err(refused(format_args!("the last picture at {:.1} s, not at {last:.1} s", told.seconds())));
    }
    Ok(())
  }

  /// There is sound, and it lasts as long as the pictures when it was planned to.
  fn fits_sound(&self, told: Told) -> Result<(), String> {
    if told.last.is_none() { return Err(refused(format_args!("no sound"))); }
    if self.sound_spans_pictures && (told.seconds() - self.duration).abs() > 0.3 {
      return Err(refused(format_args!("sound until {:.1} s, not until {:.1} s", told.seconds(), self.duration)));
    }
    Ok(())
  }
}

/// Plays a finished film through and refuses one that a decoder cannot read through, or that is not what its export was started to
/// make. A decoder that ended for any other reason did not check the film: that is said as such (`STAGED_UNREADABLE`), so the film
/// stays for the next look. `stopped` is asked all the while: what it says ends the decoder at once, and is the answer.
pub(super) fn plays(ffmpeg: &Path, film: &Path, meta: &serde_json::Value, players: &Players, stopped: &dyn Fn() -> Result<(), String>)
  -> Result<(), String> {
  let play = |streams: &[&str]| -> Result<Told, String> {
    let first = decode(ffmpeg, film, "0", streams, players, stopped)?;
    let told = if first.code == Some(0) { first } else { decode(ffmpeg, film, "1", streams, players, stopped)? };
    if told.code == Some(0) { return Ok(told); }
    if told.lacking { return Err(refused(format_args!("a track is not in it"))); }
    let end = format!("ffmpeg stopped with {} after {} pictures and {:.1} s", told.code.unwrap_or(-1), told.pictures, told.seconds());
    if told.code.is_some_and(|code| BAD_DATA.contains(&code)) { return Err(refused(format_args!("{end}"))); }
    Err(format!("{}: {end}", super::STAGED_UNREADABLE))
  };
  // Every picture as it is, none doubled or left out for the clock.
  const PICTURES: [&str; 4] = ["-map", "0:v:0", "-fps_mode", "passthrough"];
  let Some(plan) = Plan::of(meta) else {
    let told = play(&[&PICTURES[..], &["-map", "0:a?"]].concat())?;
    return if told.pictures > 0 { Ok(()) } else { Err(refused(format_args!("no pictures"))) };
  };
  // Two runs, because ffmpeg tells one time for all it decodes: the earlier end of the two. The one for the sound takes no time.
  plan.fits_pictures(play(&PICTURES)?)?;
  if plan.sound { plan.fits_sound(play(&["-map", "0:a:0"])?)?; }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn plan(duration: f64, rate: f64) -> Plan {
    Plan::of(&serde_json::json!({ "plan": { "duration": duration, "output": { "fps": rate }, "audioExpected": true,
      "audioMustSpanVideo": true } })).unwrap()
  }

  #[test]
  fn a_film_is_held_to_its_plan_by_every_picture_and_by_both_ends() {
    let made = |pictures: u64, seconds: f64| Told { code: Some(0), pictures, last: Some((seconds * 1e6) as i64), ..Default::default() };
    // A length that no whole number of pictures fills ends on the picture that begins inside it.
    for (duration, rate, pictures) in [(1.0, 30.0, 30), (1.01, 30.0, 31), (0.02, 30.0, 1), (10.01, 30000.0 / 1001.0, 300), (600.0, 60.0, 36_000)] {
      let plan = plan(duration, rate);
      let last = (pictures - 1) as f64 / rate;
      plan.fits_pictures(made(pictures, last)).unwrap();
      // ffmpeg may tell where the last picture ends instead of where it begins.
      plan.fits_pictures(made(pictures, last + 1.0 / rate)).unwrap();
      for wrong in [made(pictures - 1, last), made(pictures + 1, last), made(pictures, last + 1.0), made(0, 0.0)] {
        assert!(plan.fits_pictures(wrong).is_err(), "{wrong:?} for {pictures} pictures");
      }
    }
    let plan = plan(10.0, 30.0);
    for seconds in [9.98, 10.02] { plan.fits_sound(made(0, seconds)).unwrap(); }
    for seconds in [0.0, 9.0, 11.0] { assert!(plan.fits_sound(made(0, seconds)).is_err(), "{seconds}"); }
    let sometimes = Plan { sound_spans_pictures: false, ..plan };
    sometimes.fits_sound(made(0, 0.0)).unwrap();
    assert!(sometimes.fits_sound(Told { last: None, ..made(0, 0.0) }).is_err(), "no sound at all");
  }

  #[test]
  fn the_last_report_of_a_decoder_counts() {
    let report = "frame=12\nout_time_us=N/A\nprogress=continue\nframe=30\r\nfps=0.0\nout_time_us=966667\nout_time=00:00:00.966667\nprogress=end\n";
    let read = told(Some(report.as_bytes()));
    assert_eq!((read.pictures, read.last), (30, Some(966_667)));
    assert_eq!(told(Some("out_time_us=N/A\nprogress=end\n".as_bytes())).last, None);
  }
}
