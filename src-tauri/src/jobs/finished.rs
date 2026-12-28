//! Whether a finished MP4 is the file the encoder made (art-daddy/backlog#545).
//!
//! An MP4 tells the same film twice: once as the pictures and the sound themselves (its `mdat` box), once as a list of them (its
//! `moov` box) that says how many bytes each one has and where each run of them starts. ffmpeg writes that list last, from its own
//! memory, so bytes that were sent twice, lost, cut off or never written on their way to the disk make the two disagree, although
//! ffmpeg saw nothing wrong and ended with 0. `Walk` holds one against the other while the file is read for its checksum, so it costs
//! no read of its own:
//!   1. the boxes fill the file exactly;
//!   2. the runs the list names fill every `mdat` exactly;
//!   3. every H.264 picture is a chain of units, each behind its own length, that ends where the list says the picture ends, and
//!      neither a unit nor the sound has a hole of zero bytes in it.
//!
//! What it cannot see is a byte that changed inside a picture or inside the sound while every length stayed as it was.
//!
//! A file it refuses is deleted and its export fails, so it must never refuse a good one: a layout it does not know (a later
//! ffmpeg's, say) passes on its boxes alone, and the log says so.
use std::io::{Read, Seek, SeekFrom};

/// What every refusal starts with. The page files it under `verification_failed` (src/api/exportReason.ts) for the word
/// "verification" in it, so the words behind it must not be those of another reason.
pub(super) const DAMAGED: &str = "finished-file verification failed: the finished file is damaged";
/// The longest list that is read into memory. A film of a whole day has a shorter one.
const LIST_LIMIT: u64 = 512 * 1024 * 1024;
/// This many zero bytes in a row inside a unit or in the sound are a hole: what a disk or the system's file cache loses at once. No
/// encoder writes them: H.264 never has three zero bytes in a row inside a unit, and a stereo AAC packet has at most 1,536 bytes
/// and never ends in a zero one.
const HOLE: usize = 4096;

fn damaged(what: impl std::fmt::Display) -> String { format!("{DAMAGED} ({what})") }

/// A box of the file: its type, and where what is in it starts and ends.
struct Part { kind: [u8; 4], start: u64, end: u64 }

/// The boxes of a file of `total` bytes. They fill it exactly, or it is not the file that was written.
fn parts(file: &mut (impl Read + Seek), total: u64, refused: &dyn Fn(std::io::Error) -> String) -> Result<Vec<Part>, String> {
  let mut parts = Vec::new();
  let mut at = 0;
  while at < total {
    let mut head = [0u8; 16];
    let read = (total - at).min(16) as usize;
    file.seek(SeekFrom::Start(at)).map_err(refused)?;
    file.read_exact(&mut head[..read]).map_err(refused)?;
    // A size of 1 says that the real one follows the type, in 64 bits.
    let (header, size) = match word(&head, 0)? { 1 => (16, long(&head, 8)?), size => (8, u64::from(size)) };
    if size < header || size > total - at { return Err(damaged(format_args!("no part of it starts at byte {at} of {total}"))); }
    parts.push(Part { kind: [head[4], head[5], head[6], head[7]], start: at + header, end: at + size });
    at += size;
  }
  Ok(parts)
}

fn word(bytes: &[u8], at: usize) -> Result<u32, String> {
  bytes.get(at..at + 4).and_then(|four| four.try_into().ok()).map(u32::from_be_bytes)
    .ok_or_else(|| damaged("its list of pictures and sound is cut short"))
}
fn long(bytes: &[u8], at: usize) -> Result<u64, String> {
  Ok((u64::from(word(bytes, at)?) << 32) | u64::from(word(bytes, at + 4)?))
}
/// The first box in `bytes`: its type, what is in it, and what follows it.
fn first_box(bytes: &[u8]) -> Result<([u8; 4], &[u8], &[u8]), String> {
  let size = word(bytes, 0)? as usize;
  if size < 8 || size > bytes.len() { return Err(damaged("its list of pictures and sound does not hold together")); }
  let (this, rest) = bytes.split_at(size);
  Ok(([this[4], this[5], this[6], this[7]], &this[8..], rest))
}
fn child<'a>(mut bytes: &'a [u8], kind: &[u8; 4]) -> Result<Option<&'a [u8]>, String> {
  while !bytes.is_empty() {
    let (found, inside, rest) = first_box(bytes)?;
    if &found == kind { return Ok(Some(inside)); }
    bytes = rest;
  }
  Ok(None)
}
/// What is in the box at `path`, one name inside the other.
fn inner<'a>(mut bytes: &'a [u8], path: &[&[u8; 4]]) -> Result<&'a [u8], String> {
  for kind in path {
    bytes = child(bytes, kind)?.ok_or_else(|| damaged(format_args!("its list has no {}", String::from_utf8_lossy(&kind[..]))))?;
  }
  Ok(bytes)
}
/// The entries of a table, `width` bytes each. They begin at byte `start`, right behind their number.
fn entries(table: &[u8], start: usize, width: usize) -> Result<std::slice::ChunksExact<'_, u8>, String> {
  let count = word(table, start - 4)? as usize;
  let body = &table[start..];
  if count.checked_mul(width) != Some(body.len()) { return Err(damaged("a table of its list is not as long as it says")); }
  Ok(body.chunks_exact(width))
}

#[derive(Clone, Copy, PartialEq)]
enum Media {
  /// H.264, each unit behind its length in this many bytes.
  Pictures(u64),
  /// AAC.
  Sound,
  /// Chapters, a timecode: held to the list, not looked into.
  Other,
}

/// What a track's descriptions say it holds. A track that is described in more than one way is held to the list only.
fn media(stsd: &[u8]) -> Result<Media, String> {
  let mut rest = stsd.get(8..).unwrap_or_default();
  let mut kinds = Vec::new();
  while !rest.is_empty() {
    let (kind, inside, after) = first_box(rest)?;
    rest = after;
    kinds.push(match &kind {
      b"avc1" | b"avc3" => {
        // The boxes of a picture's description come after 78 bytes of its own.
        let avcc = inner(inside.get(78..).unwrap_or_default(), &[b"avcC"])?;
        let lengths = avcc.get(4).ok_or_else(|| damaged("its pictures have no description"))?;
        Media::Pictures(u64::from(lengths & 3) + 1)
      }
      b"mp4a" => Media::Sound,
      _ => Media::Other,
    });
  }
  kinds.dedup();
  Ok(match kinds[..] { [only] => only, _ => Media::Other })
}

/// One track of the list, and how far the walk has come in it. A picture or a piece of sound is a sample; a chunk is a few samples
/// that lie together.
struct Track {
  media: Media,
  /// The size every sample has, or 0 when `sizes` says it for each.
  same: u32,
  sizes: Vec<u32>,
  /// From this chunk on (counted from 1), this many samples in each.
  runs: Vec<(u32, u32)>,
  /// Where each chunk starts in the file.
  chunks: Vec<u64>,
  chunk: usize,
  run: usize,
  sample: usize,
}

impl Track {
  fn read(stbl: &[u8]) -> Result<Self, String> {
    let stsz = inner(stbl, &[b"stsz"])?;
    let (same, samples) = (word(stsz, 4)?, u64::from(word(stsz, 8)?));
    let sizes = if same > 0 { Vec::new() } else {
      entries(stsz, 12, 4)?.map(|size| word(size, 0)).collect::<Result<Vec<_>, _>>()?
    };
    let runs = entries(inner(stbl, &[b"stsc"])?, 8, 12)?.map(|run| Ok((word(run, 0)?, word(run, 4)?)))
      .collect::<Result<Vec<_>, String>>()?;
    let chunks = match child(stbl, b"co64")? {
      Some(places) => entries(places, 8, 8)?.map(|place| long(place, 0)).collect::<Result<Vec<_>, _>>()?,
      None => entries(inner(stbl, &[b"stco"])?, 8, 4)?.map(|place| word(place, 0).map(u64::from)).collect::<Result<Vec<_>, _>>()?,
    };
    // Every chunk belongs to one run, in order, and together they hold every sample.
    let unequal = || damaged("its list of pictures and sound does not add up");
    let end = chunks.len() as u64 + 1;
    let mut held = 0;
    for (at, (first, each)) in runs.iter().enumerate() {
      let first = u64::from(*first);
      let next = runs.get(at + 1).map_or(end, |run| u64::from(run.0));
      if (at == 0 && first != 1) || next <= first || next > end { return Err(unequal()); }
      held += (next - first) * u64::from(*each);
    }
    if held != samples || runs.is_empty() != chunks.is_empty() { return Err(unequal()); }
    Ok(Self { media: media(inner(stbl, &[b"stsd"])?)?, same, sizes, runs, chunks, chunk: 0, run: 0, sample: 0 })
  }
  /// How many bytes the next chunk has, and how many samples.
  fn next_chunk(&self) -> (u64, usize) {
    let samples = self.runs[self.run].1 as usize;
    let bytes = if self.same > 0 { samples as u64 * u64::from(self.same) } else {
      self.sizes[self.sample..][..samples].iter().map(|size| u64::from(*size)).sum()
    };
    (bytes, samples)
  }
}

/// The tracks of the list, or `None` when it is written in a way the walk does not know: in fragments, or with its sizes packed
/// closer.
fn tracks(moov: &[u8]) -> Result<Option<Vec<Track>>, String> {
  let (mut tracks, mut rest) = (Vec::new(), moov);
  while !rest.is_empty() {
    let (kind, inside, after) = first_box(rest)?;
    rest = after;
    match &kind {
      b"mvex" => return Ok(None),
      b"trak" => {
        let stbl = inner(inside, &[b"mdia", b"minf", b"stbl"])?;
        if child(stbl, b"stz2")?.is_some() { return Ok(None); }
        tracks.push(Track::read(stbl)?);
      }
      _ => {}
    }
  }
  if tracks.is_empty() { return Err(damaged("its list names no picture and no sound")); }
  Ok(Some(tracks))
}

/// What the bytes up to `Walk::until` are.
enum Inside { Skipped, Sound, Length, Unit }

/// A file held against its own list, from its first byte to its last.
pub(super) struct Walk {
  tracks: Vec<Track>,
  /// Where the bytes of each `mdat` still to come start and end, the last one first.
  media: Vec<(u64, u64)>,
  /// Where those of the one the walk is in end.
  media_end: u64,
  at: u64,
  until: u64,
  inside: Inside,
  /// The track whose pictures are being read, how many are left in the chunk, and where the one being read ends.
  track: usize,
  left: usize,
  sample_end: u64,
  /// How many bytes a unit's length has, and the length as far as it is read.
  length_bytes: u64,
  length: u64,
  /// The next byte is a unit's first.
  first: bool,
  /// How many zero bytes there were in a row up to here.
  zeros: usize,
}

impl Walk {
  /// Hold the boxes of `file` against its length and read its list. `None` when the walk does not know how the list is written: its
  /// boxes were then all there was to check. The file is left at its start. What the system refuses is about the drive, not the film:
  /// `refused` puts it into the caller's words.
  pub(super) fn open(file: &mut (impl Read + Seek), total: u64, refused: &dyn Fn(std::io::Error) -> String)
    -> Result<Option<Self>, String> {
    let parts = parts(file, total, refused)?;
    if parts.first().map(|part| &part.kind) != Some(b"ftyp") { return Err(damaged("it does not start as an MP4 does")); }
    let lists = parts.iter().filter(|part| &part.kind == b"moov").collect::<Vec<_>>();
    let media = parts.iter().rev().filter(|part| &part.kind == b"mdat").map(|part| (part.start, part.end)).collect::<Vec<_>>();
    let ([list], false) = (&lists[..], media.is_empty()) else {
      return Err(damaged("its pictures and sound, or the list of them, are not in it"));
    };
    let size = list.end - list.start;
    let known = size <= LIST_LIMIT && !parts.iter().any(|part| &part.kind == b"moof");
    let tracks = if known {
      let mut moov = vec![0u8; size as usize];
      file.seek(SeekFrom::Start(list.start)).map_err(refused)?;
      file.read_exact(&mut moov).map_err(refused)?;
      tracks(&moov)?
    } else { None };
    file.rewind().map_err(refused)?;
    let Some(tracks) = tracks else {
      log::warn!("export: the list in the finished file is written in a way this version does not know; only its boxes were checked");
      return Ok(None);
    };
    Ok(Some(Self { tracks, media, media_end: 0, at: 0, until: 0, inside: Inside::Skipped, track: 0, left: 0, sample_end: 0,
      length_bytes: 0, length: 0, first: false, zeros: 0 }))
  }

  /// The next bytes of the file, from its start on, in pieces of any size.
  pub(super) fn feed(&mut self, mut bytes: &[u8]) -> Result<(), String> {
    while !bytes.is_empty() {
      while self.at == self.until { self.turn()?; }
      let (here, rest) = bytes.split_at((self.until - self.at).min(bytes.len() as u64) as usize);
      match self.inside {
        Inside::Skipped => {}
        Inside::Length => self.length = here.iter().fold(self.length, |length, byte| (length << 8) | u64::from(*byte)),
        Inside::Unit | Inside::Sound => {
          // A unit's first byte starts with a bit that is always 0 and ends with the unit's kind: 1 to 23 in H.264.
          if self.first && (here[0] & 0x80 != 0 || !(1..=23).contains(&(here[0] & 0x1f))) {
            return Err(damaged(format_args!("no unit of a picture starts at byte {}", self.at)));
          }
          self.first = false;
          // Zero bytes up to a unit's end pass: ffmpeg keeps what an encoder pads with in the unit.
          if hole(&mut self.zeros, here) || (self.zeros >= HOLE && matches!(self.inside, Inside::Sound)) {
            return Err(damaged(format_args!("a hole of zero bytes before byte {}", self.at + here.len() as u64)));
          }
        }
      }
      self.at += here.len() as u64;
      bytes = rest;
    }
    Ok(())
  }

  /// The whole file has been fed.
  pub(super) fn finish(mut self) -> Result<(), String> {
    while self.at == self.until { self.turn()?; }
    if self.until != u64::MAX { return Err(damaged("it ends before its pictures and sound do")); }
    Ok(())
  }

  fn begin(&mut self, inside: Inside, bytes: u64) {
    self.inside = inside;
    self.until = self.at + bytes;
  }

  /// What starts where the last piece ended.
  fn turn(&mut self) -> Result<(), String> {
    match self.inside {
      Inside::Length => {
        let left = self.sample_end - self.at;
        if self.length == 0 || self.length > left {
          return Err(damaged(format_args!("a unit of {} bytes at byte {}, where its picture has {left} left", self.length, self.at)));
        }
        (self.first, self.zeros) = (true, 0);
        self.begin(Inside::Unit, self.length);
        Ok(())
      }
      Inside::Unit if self.at < self.sample_end => self.unit(),
      _ if self.left > 0 => self.picture(),
      _ => self.chunk(),
    }
  }

  fn unit(&mut self) -> Result<(), String> {
    if self.sample_end - self.at < self.length_bytes {
      return Err(damaged(format_args!("a picture ends at byte {}, inside a unit's length", self.sample_end)));
    }
    self.length = 0;
    self.begin(Inside::Length, self.length_bytes);
    Ok(())
  }

  fn picture(&mut self) -> Result<(), String> {
    let track = &mut self.tracks[self.track];
    let size = if track.same > 0 { track.same } else { track.sizes[track.sample] };
    track.sample += 1;
    self.left -= 1;
    self.sample_end = self.at + u64::from(size);
    if size == 0 {
      self.begin(Inside::Skipped, 0);
      return Ok(());
    }
    self.unit()
  }

  /// The chunk of whichever track has one here. The smallest first: an empty one starts where the one behind it does.
  fn chunk(&mut self) -> Result<(), String> {
    let here = self.tracks.iter().enumerate().filter(|(_, track)| track.chunks.get(track.chunk) == Some(&self.at))
      .map(|(index, track)| (track.next_chunk(), index)).min();
    let Some(((bytes, samples), index)) = here else { return self.between() };
    let track = &mut self.tracks[index];
    track.chunk += 1;
    if track.runs.get(track.run + 1).is_some_and(|run| run.0 as usize == track.chunk + 1) { track.run += 1; }
    if let Media::Pictures(length_bytes) = track.media {
      (self.track, self.left, self.length_bytes) = (index, samples, length_bytes);
      self.begin(Inside::Skipped, 0);
    } else {
      track.sample += samples;
      let inside = if track.media == Media::Sound { Inside::Sound } else { Inside::Skipped };
      // A chunk of sound right behind another goes on with it.
      if !matches!(self.inside, Inside::Sound) { self.zeros = 0; }
      self.begin(inside, bytes);
    }
    Ok(())
  }

  /// No chunk starts here. That is right only where an `mdat` ends (or before the first), and behind the last only when none is left.
  fn between(&mut self) -> Result<(), String> {
    if self.at != self.media_end {
      return Err(damaged(format_args!("its list and its pictures and sound part ways at byte {}", self.at)));
    }
    self.inside = Inside::Skipped;
    if let Some((start, end)) = self.media.pop() {
      (self.until, self.media_end) = (start, end);
      return Ok(());
    }
    if self.tracks.iter().any(|track| track.chunk < track.chunks.len()) {
      return Err(damaged("pictures or sound its list names are not in it"));
    }
    self.until = u64::MAX;
    Ok(())
  }
}

/// Whether `part`, which follows `zeros` zero bytes, ends a run of at least `HOLE` of them. It counts on from one part to the next,
/// and looks at about one byte in `HOLE`: a longer run always has a zero byte that far from any other byte before it.
fn hole(zeros: &mut usize, part: &[u8]) -> bool {
  let mut from = 0;
  loop {
    let run = part[from..].iter().take_while(|byte| **byte == 0).count();
    *zeros += run;
    from += run;
    if from == part.len() { return false; }
    if *zeros >= HOLE { return true; }
    *zeros = 0;
    let end = (from + HOLE).min(part.len() - 1);
    from = end + 1 - part[from..=end].iter().rev().take_while(|byte| **byte == 0).count();
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::io::Cursor;

  /// Numbers that look random and are the same in every run.
  struct Dice(u64);
  impl Dice {
    fn roll(&mut self, below: usize) -> usize {
      self.0 ^= self.0 << 13;
      self.0 ^= self.0 >> 7;
      self.0 ^= self.0 << 17;
      (self.0 % below as u64) as usize
    }
    fn bytes(&mut self, count: usize) -> Vec<u8> { (0..count).map(|_| self.roll(256) as u8).collect() }
  }

  fn boxed(kind: &[u8; 4], inside: &[u8]) -> Vec<u8> { [&(inside.len() as u32 + 8).to_be_bytes()[..], &kind[..], inside].concat() }
  fn words(values: &[u32]) -> Vec<u8> { values.iter().flat_map(|value| value.to_be_bytes()).collect() }

  /// How a list describes H.264 whose units have their length in `length_bytes` bytes, AAC, and the names of chapters.
  fn pictures(length_bytes: u8) -> Vec<u8> {
    let avcc = boxed(b"avcC", &[1, 100, 0, 31, 0xfc | (length_bytes - 1), 0xe1, 0, 0, 0]);
    boxed(b"avc1", &[&[0; 78][..], &avcc[..]].concat())
  }
  fn sound() -> Vec<u8> { boxed(b"mp4a", &[0; 28]) }
  fn chapters() -> Vec<u8> { boxed(b"text", &[0; 51]) }

  /// One picture: up to three units of up to `largest` random bytes, without the three zero bytes in a row that H.264 never has.
  fn picture(dice: &mut Dice, length_bytes: u8, largest: usize) -> Vec<u8> {
    let mut picture = Vec::new();
    for _ in 0..=dice.roll(3) {
      let mut unit = vec![0x60 | (1 + dice.roll(12)) as u8];
      let length = dice.roll(largest);
      for byte in dice.bytes(length) {
        if byte <= 3 && unit.ends_with(&[0, 0]) { unit.push(3); }
        unit.push(byte);
      }
      picture.extend_from_slice(&(unit.len() as u32).to_be_bytes()[4 - usize::from(length_bytes)..]);
      picture.append(&mut unit);
    }
    picture
  }

  struct Film {
    /// What each track is described as, and its samples.
    tracks: Vec<(Vec<u8>, Vec<Vec<u8>>)>,
    /// The chunks in the order they lie in the file: whose, and how many samples.
    chunks: Vec<(usize, usize)>,
    list_first: bool,
    /// Sizes and places in 64 bits, as for a film over 4 GiB.
    wide: bool,
    /// How many bytes a test puts between the first box and the rest: every place in the list is that much further on.
    moved: u64,
  }

  /// Forty pictures and sixty pieces of sound in turns, a few at a time, the way ffmpeg lays an export out.
  fn film(dice: &mut Dice, length_bytes: u8, largest: usize) -> Film {
    let shown = (0..40).map(|_| picture(dice, length_bytes, largest)).collect();
    let heard = (0..60).map(|_| { let length = 6 + dice.roll(400); dice.bytes(length) }).collect();
    let mut left = [40, 60];
    let mut chunks = Vec::new();
    while left != [0, 0] {
      for (track, left) in left.iter_mut().enumerate().filter(|(_, left)| **left > 0) {
        let count = (1 + dice.roll(4)).min(*left);
        *left -= count;
        chunks.push((track, count));
      }
    }
    Film { tracks: vec![(pictures(length_bytes), shown), (sound(), heard)], chunks, list_first: false, wide: false, moved: 0 }
  }

  impl Film {
    fn list(&self, places: &[Vec<u64>], base: u64) -> Vec<u8> {
      let mut list = boxed(b"mvhd", &[0; 100]);
      for (index, (description, samples)) in self.tracks.iter().enumerate() {
        let mut runs: Vec<[u32; 3]> = Vec::new();
        for (chunk, (_, count)) in self.chunks.iter().filter(|(track, _)| *track == index).enumerate() {
          if runs.last().is_none_or(|run| run[1] != *count as u32) { runs.push([chunk as u32 + 1, *count as u32, 1]); }
        }
        let sizes = samples.iter().map(|sample| sample.len() as u32).collect::<Vec<_>>();
        let sizes = match sizes[..] {
          [first, ..] if first > 0 && sizes.iter().all(|size| *size == first) => words(&[0, first, sizes.len() as u32]),
          _ => [words(&[0, 0, sizes.len() as u32]), words(&sizes)].concat(),
        };
        let count = words(&[0, places[index].len() as u32]);
        let places = places[index].iter().map(|place| place + base);
        let places = if self.wide { boxed(b"co64", &[count, places.flat_map(u64::to_be_bytes).collect()].concat()) } else {
          boxed(b"stco", &[count, places.flat_map(|place| (place as u32).to_be_bytes()).collect()].concat())
        };
        let table = [boxed(b"stsd", &[words(&[0, 1]), description.clone()].concat()),
          boxed(b"stsc", &[words(&[0, runs.len() as u32]), words(&runs.concat())].concat()), boxed(b"stsz", &sizes), places].concat();
        list.append(&mut boxed(b"trak", &boxed(b"mdia", &boxed(b"minf", &boxed(b"stbl", &table)))));
      }
      boxed(b"moov", &list)
    }
    fn file(&self) -> Vec<u8> {
      let mut next = vec![0; self.tracks.len()];
      let (mut media, mut places) = (Vec::new(), vec![Vec::new(); self.tracks.len()]);
      for (track, count) in &self.chunks {
        places[*track].push(media.len() as u64);
        for sample in &self.tracks[*track].1[next[*track]..][..*count] { media.extend_from_slice(sample); }
        next[*track] += count;
      }
      let first = boxed(b"ftyp", b"isom\0\0\x02\0isomiso2avc1mp41");
      // A film's own list is as long as the one with every place still 0.
      let before = first.len() + 16 + if self.list_first { self.list(&places, 0).len() } else { 0 };
      let list = self.list(&places, self.moved + before as u64);
      let head = if self.wide { [&words(&[1])[..], b"mdat", &(media.len() as u64 + 16).to_be_bytes()].concat() } else {
        [&boxed(b"free", b"")[..], &words(&[media.len() as u32 + 8]), b"mdat"].concat()
      };
      if self.list_first { [first, list, head, media].concat() } else { [first, head, media, list].concat() }
    }
  }

  /// Walk a file the way it is read for its checksum, `piece` bytes at a time. `false`: there was no more to check than its boxes.
  fn walked(mut file: impl Read + Seek, piece: usize) -> Result<bool, String> {
    let total = file.seek(SeekFrom::End(0)).unwrap();
    let Some(mut walk) = Walk::open(&mut file, total, &|error| error.to_string())? else { return Ok(false) };
    let mut buffer = vec![0; piece];
    loop {
      let count = file.read(&mut buffer).unwrap();
      if count == 0 { break; }
      walk.feed(&buffer[..count])?;
    }
    walk.finish().map(|()| true)
  }
  #[track_caller]
  fn refused(file: &[u8], what: &str) {
    let said = walked(Cursor::new(file), 1 << 20);
    assert!(said.as_ref().is_err_and(|said| said.starts_with(DAMAGED)), "{what}: {said:?}");
  }
  fn list_at(file: &[u8]) -> usize {
    let parts = parts(&mut Cursor::new(file), file.len() as u64, &|error| error.to_string()).unwrap();
    parts.iter().find(|part| &part.kind == b"moov").unwrap().start as usize
  }

  #[test]
  fn a_whole_film_passes_in_pieces_of_any_size() {
    let mut dice = Dice(545);
    let mut uniform = film(&mut dice, 4, 3000);
    for (_, samples) in &mut uniform.tracks { let first = samples[0].clone(); samples.fill(first); }
    let mut silent = film(&mut dice, 4, 3000);
    silent.tracks.truncate(1);
    silent.chunks.retain(|(track, _)| *track == 0);
    let mut named = film(&mut dice, 4, 3000);
    named.tracks.push((chapters(), vec![b"\0\x05Intro".to_vec(), vec![0; 5000]]));
    named.chunks.insert(0, (2, 2));
    // Samples of no bytes at all, alone in their chunk: it starts where the one behind it does.
    let mut empty = film(&mut dice, 4, 3000);
    for (_, samples) in &mut empty.tracks { samples[0].clear(); samples[9].clear(); samples.last_mut().unwrap().clear(); }
    empty.chunks = (0..60).flat_map(|at| [(0, at < 40), (1, true)]).filter(|(_, there)| *there).map(|(track, _)| (track, 1)).collect();
    // Zero bytes an encoder put behind a unit: ffmpeg keeps them in it. Eight pictures in a row, so that one of them has sound behind it.
    let mut padded = film(&mut dice, 4, 3000);
    padded.tracks[0].1[4..12].fill([&words(&[5004])[..], b"\x65abc", &[0; 5000], &words(&[2]), b"\x41a", &words(&[5001]), b"\x41", &[0; 5000]].concat());
    // HEVC's units start with bytes that no H.264 unit starts with: such a film is held to its list alone.
    let mut hevc = film(&mut dice, 4, 3000);
    hevc.tracks[0].0 = boxed(b"hvc1", &[0; 100]);
    for picture in &mut hevc.tracks[0].1 { picture[4] = 0x40; }
    for (what, film) in [
      ("as exported", film(&mut dice, 4, 3000)),
      ("list in front", Film { list_first: true, ..film(&mut dice, 4, 3000) }),
      ("places in 64 bits", Film { wide: true, ..film(&mut dice, 4, 3000) }),
      ("lengths of one byte", film(&mut dice, 1, 200)),
      ("lengths of two bytes", film(&mut dice, 2, 3000)),
      ("samples of one size", uniform), ("no sound", silent), ("chapters", named), ("empty samples", empty), ("padding", padded),
      ("HEVC", hevc),
    ] {
      let file = film.file();
      for piece in [1, 7, 4096, 1 << 20] { assert_eq!(walked(Cursor::new(&file), piece), Ok(true), "{what}, {piece} bytes at a time"); }
    }
  }

  #[test]
  fn a_film_with_a_block_twice_or_lost_or_empty_is_refused_wherever_it_is() {
    let mut dice = Dice(223);
    for round in 0..40 {
      // No unit with 4,096 bytes of sound behind it is as long as the smallest block, and the last picture lies behind the damage: a
      // loss at the very end of the pictures and sound can leave every length right.
      let mut film = film(&mut dice, 4, 12_000);
      film.tracks[0].1.push(picture(&mut dice, 4, 12_000));
      film.chunks.push((0, 1));
      film.list_first = round % 2 == 1;
      let file = film.file();
      assert_eq!(walked(Cursor::new(&file), 1 << 20), Ok(true));
      let end = if film.list_first { file.len() } else { list_at(&file) - 8 };
      let block = 16 * 1024 + dice.roll(48 * 1024);
      let at = 32 + dice.roll(end - film.tracks[0].1[40].len() - block - 32);
      let (before, rest) = file.split_at(at);
      for (how, bad) in [
        ("twice", [before, &rest[..block], rest].concat()),
        ("twice, and the end lost", [before, &rest[..block], &rest[..rest.len() - block]].concat()),
        ("missing", [before, &rest[block..]].concat()),
        ("of zeros", [before, &vec![0; block][..], &rest[block..]].concat()),
        ("the last thing there is", file[..at + block].to_vec()),
      ] { refused(&bad, &format!("round {round}: {block} bytes at {at} of {} {how}", file.len())); }
      refused(&file[..file.len() - 1 - dice.roll(block)], &format!("round {round}: cut"));
    }
  }

  #[test]
  fn a_list_with_one_wrong_bit_never_stops_the_app_and_is_refused_where_it_counts() {
    let mut dice = Dice(8);
    for wide in [false, true] {
      // With a sample of no bytes behind the last chunk, which only its place in the list says is there.
      let mut film = Film { wide, ..film(&mut dice, 4, 300) };
      film.tracks.push((chapters(), vec![Vec::new()]));
      film.chunks.push((2, 1));
      let file = film.file();
      let list = list_at(&file);
      // The bytes that say how large a sample is, where a chunk starts and how many samples it has.
      let mut counts = vec![false; file.len()];
      for at in list..file.len() - 4 {
        let (start, width, read) = match &file[at..at + 4] { b"stsz" => (12, 4, 4), b"stco" => (8, 4, 4), b"co64" => (8, 8, 8),
          b"stsc" => (8, 12, 8), _ => continue };
        let end = at - 4 + word(&file, at - 4).unwrap() as usize;
        for entry in (at + 4 + start..end).step_by(width) { counts[entry..entry + read].fill(true); }
      }
      assert!(counts.iter().filter(|counts| **counts).count() > 400);
      for at in list..file.len() {
        let mut bad = file.clone();
        bad[at] ^= 1 << dice.roll(8);
        if counts[at] { refused(&bad, &format!("byte {at}")); } else { let _ = walked(Cursor::new(&bad), 1 << 20); }
      }
    }
  }

  #[test]
  fn zero_bytes_inside_a_unit_or_the_sound_are_refused_from_4096_on() {
    for (zeros, whole) in [(HOLE - 1, true), (HOLE, false), (20 * HOLE, false)] {
      let shown = |first: &[u8]| {
        let unit = [first, &vec![0; zeros][..], b"d"].concat();
        vec![[&words(&[unit.len() as u32])[..], &unit[..]].concat()]
      };
      let heard = vec![b"\x21\x10".to_vec(), vec![0; zeros], b"\x04".to_vec()];
      for (tracks, chunks, whole) in [
        (vec![(pictures(4), shown(b"\x65abc"))], vec![(0, 1)], whole),
        // No unit starts with a zero byte, however few follow it.
        (vec![(pictures(4), shown(b""))], vec![(0, 1)], false),
        (vec![(sound(), heard.clone())], vec![(0, 3)], whole),
        (vec![(sound(), heard[..2].to_vec())], vec![(0, 2)], whole),
        (vec![(sound(), heard)], vec![(0, 1), (0, 1), (0, 1)], whole),
      ] {
        let what = format!("{zeros} zero bytes, chunks {chunks:?}");
        let file = Film { tracks, chunks, list_first: false, wide: false, moved: 0 }.file();
        for piece in [1, 1000, 1 << 20] { assert_eq!(walked(Cursor::new(&file), piece).is_ok(), whole, "{what}, by {piece}"); }
      }
    }
  }

  #[test]
  fn a_hole_is_found_wherever_it_lies_and_however_the_bytes_arrive() {
    let mut dice = Dice(4096);
    for _ in 0..400 {
      let mut bytes = Vec::new();
      for _ in 0..=dice.roll(4) {
        let some = dice.roll(2 * HOLE);
        bytes.append(&mut dice.bytes(some));
        bytes.resize(bytes.len() + [0, 1, HOLE - 1, HOLE, HOLE + 1, 2 * HOLE][dice.roll(6)], 0);
      }
      if dice.roll(2) == 0 { bytes.push(7); }
      let (mut run, mut there) = (0, false);
      for byte in &bytes { if *byte == 0 { run += 1; } else { there |= run >= HOLE; run = 0; } }
      let (mut zeros, mut found, mut rest) = (0, false, &bytes[..]);
      while !rest.is_empty() {
        let (part, after) = rest.split_at((1 + dice.roll(3 * HOLE)).min(rest.len()));
        found |= hole(&mut zeros, part);
        rest = after;
      }
      assert_eq!(found, there);
    }
  }

  /// A file with `gap` zero bytes behind its first ones, which are never held in memory all at once.
  struct Far { first: Vec<u8>, gap: u64, rest: Vec<u8>, at: u64 }
  impl Read for Far {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
      let (gap, rest) = (self.first.len() as u64, self.first.len() as u64 + self.gap);
      let count = if self.at >= gap && self.at < rest {
        let count = (rest - self.at).min(into.len() as u64) as usize;
        into[..count].fill(0);
        count
      } else {
        let mut from = if self.at < gap { &self.first[self.at as usize..] } else { &self.rest[(self.at - rest) as usize..] };
        from.read(into)?
      };
      self.at += count as u64;
      Ok(count)
    }
  }
  impl Seek for Far {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
      self.at = match to {
        SeekFrom::Start(at) => at,
        SeekFrom::End(0) => self.first.len() as u64 + self.gap + self.rest.len() as u64,
        _ => unimplemented!("the walk does not seek like this"),
      };
      Ok(self.at)
    }
  }
  #[test]
  fn a_film_past_four_gigabytes_is_walked_to_its_end() {
    let moved = (5 << 30) + 123;
    let file = Film { wide: true, moved, ..film(&mut Dice(4), 4, 3000) }.file();
    // The bytes in between are a box of their own, with its length in 64 bits.
    let far = |rest: &[u8]| Far { first: [&file[..32], &words(&[1]), b"free", &moved.to_be_bytes()].concat(), gap: moved - 16,
      rest: rest.to_vec(), at: 0 };
    assert_eq!(walked(far(&file[32..]), 1 << 20), Ok(true));
    let mut bad = file[32..].to_vec();
    *bad.last_mut().unwrap() ^= 1;
    assert!(walked(far(&bad), 1 << 20).is_err_and(|said| said.starts_with(DAMAGED)), "the place of its last sound is wrong");
  }

  #[test]
  fn a_file_its_boxes_do_not_fill_is_refused() {
    let mut dice = Dice(9);
    let file = film(&mut dice, 4, 300).file();
    let list = list_at(&file) - 8;
    for more in [1, 7, 8, 9, 100] { refused(&[&file[..], &dice.bytes(more)[..]].concat(), &format!("{more} bytes behind its end")); }
    refused(&file[..list], "no list");
    refused(&[&file[..32], &file[list..]].concat(), "no pictures and no sound");
    refused(&[&file[..list], &boxed(b"moov", &boxed(b"mvhd", &[0; 100]))[..]].concat(), "a list of nothing");
    refused(&[&file[..40], &[0; 4], &file[44..]].concat(), "the size of the pictures and sound never written");
    refused(&file[32..], "the first box lost");
    refused(&[], "nothing");
  }

  /// A drive that stops answering says nothing about the film on it.
  #[test]
  fn a_file_that_cannot_be_read_is_not_called_damaged() {
    struct Failing { file: Cursor<Vec<u8>>, reads: u32 }
    impl Read for Failing {
      fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        self.reads = self.reads.checked_sub(1).ok_or_else(|| std::io::Error::other("the device is not ready"))?;
        self.file.read(into)
      }
    }
    impl Seek for Failing { fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> { self.file.seek(to) } }
    let file = film(&mut Dice(11), 4, 300).file();
    // The heads of its four boxes, then its list.
    for reads in 0..5 {
      let mut failing = Failing { file: Cursor::new(file.clone()), reads };
      let said = Walk::open(&mut failing, file.len() as u64, &|error| format!("unread: {error}")).err();
      assert_eq!(said.as_deref(), Some("unread: the device is not ready"), "after {reads} reads");
    }
  }

  #[test]
  fn a_list_written_in_a_way_it_does_not_know_passes_on_its_boxes_alone() {
    let file = film(&mut Dice(7), 4, 300).file();
    let list = list_at(&file) - 8;
    let packed = file[list..].windows(4).position(|four| four == b"stsz").unwrap() + list;
    for unknown in [
      [&file[..], &boxed(b"moof", b"")].concat(),
      [&file[..list], &boxed(b"moov", &[&file[list + 8..], &boxed(b"mvex", b"")].concat())].concat(),
      [&file[..packed], b"stz2", &file[packed + 4..]].concat(),
    ] {
      assert_eq!(walked(Cursor::new(&unknown), 4096), Ok(false));
      refused(&unknown[..unknown.len() - 1], "cut");
    }
  }
}
