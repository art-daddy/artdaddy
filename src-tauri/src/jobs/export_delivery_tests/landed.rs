use super::*;

/// The film of these exports, as the app verified it.
const FILM: &[u8] = b"the checked film";

fn verified(jobs: &Supervisor, dir: &Path, id: &str) -> ExportDelivery {
  let delivery = intent(jobs, dir, id);
  render_bytes(jobs, &delivery, FILM);
  jobs.verify_delivery(id).unwrap()
}

/// An export asked for `name`, made (rendered, or copied from a library file) and checked.
fn made(jobs: &Supervisor, dir: &Path, name: &str, copy: bool) -> ExportDelivery {
  let source = dir.join("library.mp4");
  if copy { std::fs::write(&source, FILM).unwrap(); }
  let delivery = jobs.prepare_delivery("export".into(), "original-project".into(),
    dir.join(format!("{name}.partial")).to_string_lossy().into(), dir.join(name).to_string_lossy().into(),
    if copy { DeliverySource::Copy { path: source.to_string_lossy().into(), media_ref: "media_source".into() } }
    else { DeliverySource::Render { paths: Vec::new() } }).unwrap();
  if copy { jobs.copy_delivery(&delivery.id).unwrap(); } else { render_bytes(jobs, &delivery, FILM); }
  jobs.verify_delivery(&delivery.id).unwrap()
}

/// The record as an app leaves it that stopped at its move.
fn at_its_move(jobs: &Supervisor, id: &str) -> ExportDelivery {
  let mut entries = jobs.deliveries.lock().unwrap();
  let entry = entries.get_mut(id).unwrap();
  entry.state = "publishing".into();
  persist_delivery(jobs.journal().unwrap(), entry).unwrap();
  entry.clone()
}

/// What an app leaves that stopped at its move: the record says "publishing", and the partial holds the film.
fn stopped_at_its_move(root: &Path, dir: &Path, id: &str) -> ExportDelivery {
  let jobs = owner(root);
  verified(&jobs, dir, id);
  at_its_move(&jobs, id)
}

fn state(jobs: &Supervisor, id: &str) -> String {
  jobs.delivery_list().into_iter().find(|entry| entry.id == id).unwrap().state
}

#[test]
fn a_partial_that_is_gone_proves_no_save_and_its_destination_becomes_free() {
  // The last has the film's own length, so only its bytes tell the two apart.
  for there in [None, Some(&b"an older export"[..]), Some(&b"the chosen film!"[..])] {
    for stop in [false, true] {
      let dir = tempfile::tempdir().unwrap();
      let root = dir.path().join("journal");
      let delivery = stopped_at_its_move(&root, dir.path(), "never-moved");
      std::fs::remove_file(&delivery.stage_path).unwrap();
      if let Some(bytes) = there { std::fs::write(&delivery.dest_path, bytes).unwrap(); }

      let jobs = owner(&root);
      assert_eq!(jobs.recover_exports().len(), 1, "{there:?}");
      assert_eq!(state(&jobs, &delivery.id), "publishing", "{there:?}: not saved, and not ended either");
      let ended = if stop { jobs.cancel_delivery(&delivery.id) } else { jobs.fail_delivery(&delivery.id) };
      assert!(ended.unwrap(), "{there:?}");
      assert!(jobs.complete_delivery(&delivery.id).unwrap(), "{there:?}");
      assert_eq!(std::fs::read(&delivery.dest_path).ok().as_deref(), there, "the person's own file");

      let next = owner(&root);
      assert!(next.recover_exports().is_empty(), "{there:?}");
      next.prepare_delivery("again".into(), "original-project".into(), dir.path().join("again.partial").to_string_lossy().into(),
        delivery.dest_path.clone(), DeliverySource::Render { paths: Vec::new() }).unwrap();
    }
  }
}

#[test]
fn a_publish_that_cannot_be_done_says_why_and_keeps_the_film_for_another_try() {
  let dir = tempfile::tempdir().unwrap();
  let jobs = owner(&dir.path().join("journal"));
  let refused = verified(&jobs, dir.path(), "refused");
  std::fs::create_dir(&refused.dest_path).unwrap();
  let said = jobs.publish_delivery(&refused.id).unwrap_err();
  assert!(said.starts_with(SAVE_FAILED), "{said}");
  assert_eq!(state(&jobs, &refused.id), "verified");
  assert_eq!(std::fs::read(&refused.stage_path).unwrap(), FILM);

  let gone = verified(&jobs, dir.path(), "gone");
  std::fs::remove_file(&gone.stage_path).unwrap();
  assert_eq!(jobs.publish_delivery(&gone.id).unwrap_err(), NOT_AT_DESTINATION);

  let videos = dir.path().join("videos");
  std::fs::create_dir(&videos).unwrap();
  let away = verified(&jobs, &videos, "away");
  std::fs::rename(&videos, dir.path().join("away")).unwrap();
  let said = jobs.publish_delivery(&away.id).unwrap_err();
  assert!(said.starts_with(DESTINATION_UNREAD), "{said}");
  assert_eq!(state(&jobs, &away.id), "verified");
}

/// Another program holding a file, as a virus scanner or a sync client does: nothing of it can be read meanwhile.
#[cfg(windows)]
fn held(path: &str) -> std::fs::File {
  use std::os::windows::fs::OpenOptionsExt;
  std::fs::OpenOptions::new().read(true).share_mode(0).open(path).unwrap()
}

#[cfg(windows)]
#[test]
fn a_file_that_cannot_be_read_is_named_as_the_one_it_is_and_saved_once_it_can() {
  let dir = tempfile::tempdir().unwrap();
  let root = dir.path().join("journal");
  let jobs = owner(&root);
  let delivery = intent(&jobs, dir.path(), "held");
  render_bytes(&jobs, &delivery, FILM);
  let partial = format!("{STAGED_UNREADABLE} [windows 32]");
  let holder = held(&delivery.stage_path);
  let said = jobs.verify_delivery(&delivery.id).map(|_| ()).unwrap_err();
  assert!(said.starts_with(&partial), "{said}");
  drop(holder);
  jobs.verify_delivery(&delivery.id).unwrap();
  let holder = held(&delivery.stage_path);
  let said = jobs.publish_delivery(&delivery.id).map(|_| ()).unwrap_err();
  assert!(said.starts_with(&partial), "{said}");
  drop(holder);

  // The retry after the move: the film is at its destination, which cannot be read yet.
  let moved = stopped_at_its_move(&root.with_file_name("moved"), dir.path(), "moved");
  std::fs::rename(&moved.stage_path, &moved.dest_path).unwrap();
  let jobs = owner(&root.with_file_name("moved"));
  let destination = format!("{DESTINATION_UNREAD} [windows 32]");
  let holder = held(&moved.dest_path);
  let said = jobs.publish_delivery(&moved.id).map(|_| ()).unwrap_err();
  assert!(said.starts_with(&destination), "{said}");
  assert_eq!(state(&jobs, &moved.id), "publishing", "neither saved nor ended");
  drop(holder);
  assert_eq!(jobs.publish_delivery(&moved.id).unwrap().state, "published");
  // A saved export whose file cannot be read now says the same, not that the file is gone.
  let holder = held(&moved.dest_path);
  let said = jobs.publish_delivery(&moved.id).map(|_| ()).unwrap_err();
  assert!(said.starts_with(&destination), "{said}");
  drop(holder);
  std::fs::write(&moved.dest_path, b"an unrelated one").unwrap();
  assert_eq!(jobs.publish_delivery(&moved.id).unwrap_err(), NOT_AT_DESTINATION);
}

#[cfg(windows)]
#[test]
fn a_finished_film_another_program_holds_is_kept_until_it_can_be_checked() {
  let dir = tempfile::tempdir().unwrap();
  let root = dir.path().join("journal");
  let staged = stopped_at_its_move(&root, dir.path(), "staged");
  let jobs = owner(&root);
  let holder = held(&staged.stage_path);
  assert!(!jobs.fail_delivery(&staged.id).unwrap(), "a film that cannot be opened is not found wrong");
  drop(holder);
  assert_eq!(std::fs::read(&staged.stage_path).unwrap(), FILM);
  jobs.verify_delivery(&staged.id).unwrap();
  assert_eq!(jobs.publish_delivery(&staged.id).unwrap().state, "published");

  let moved = stopped_at_its_move(&root.with_file_name("moved"), dir.path(), "moved");
  std::fs::rename(&moved.stage_path, &moved.dest_path).unwrap();
  let jobs = owner(&root.with_file_name("moved"));
  let holder = held(&moved.dest_path);
  assert!(jobs.publish_delivery(&moved.id).is_err());
  assert!(!jobs.fail_delivery(&moved.id).unwrap(), "the saved film is not marked failed");
  drop(holder);
  assert_eq!(jobs.publish_delivery(&moved.id).unwrap().state, "published");

  // The last check of this one could not be made; the page's own, made later, found it wrong.
  let jobs = owner(&root.with_file_name("wrong"));
  let wrong = intent(&jobs, dir.path(), "wrong");
  render_bytes(&jobs, &wrong, FILM);
  let holder = held(&wrong.stage_path);
  assert!(jobs.verify_delivery(&wrong.id).is_err());
  drop(holder);
  assert!(!jobs.fail_delivery(&wrong.id).unwrap(), "nobody has looked at it yet");
  assert!(jobs.fail_checked(&wrong.id, Some(false)).unwrap());
}

#[test]
fn a_film_kept_for_another_try_replaces_nothing() {
  let dir = tempfile::tempdir().unwrap();
  let jobs = owner(&dir.path().join("journal"));
  let delivery = verified(&jobs, dir.path(), "kept");
  assert!(!jobs.fail_checked(&delivery.id, Some(true)).unwrap(), "the page could not check it");
  std::fs::write(&delivery.dest_path, b"a newer film").unwrap();
  let saved = jobs.publish_delivery(&delivery.id).unwrap();
  assert_ne!(saved.dest_path, delivery.dest_path);
  assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), b"a newer film");
  assert_eq!(std::fs::read(&saved.dest_path).unwrap(), FILM);
}

/// A film kept for another try holds its name against no new export (art-daddy/backlog#545), and neither of the two is lost,
/// whichever of them is saved first: the new one takes the name, the kept one goes beside it.
#[test]
fn a_film_kept_for_another_try_leaves_its_name_to_a_new_export() {
  for (kept_first, replace) in [(false, false), (true, false), (false, true), (true, true)] {
    let case = format!("kept first {kept_first}, replace {replace}");
    let dir = tempfile::tempdir().unwrap();
    let jobs = owner(&dir.path().join("journal"));
    let kept = verified(&jobs, dir.path(), "reel");
    assert!(!jobs.fail_checked(&kept.id, Some(true)).unwrap(), "{case}: it could not be checked");
    let next = jobs.prepare_delivery_replacing("next".into(), "original-project".into(),
      dir.path().join("next.partial").to_string_lossy().into(), kept.dest_path.clone(),
      DeliverySource::Render { paths: Vec::new() }, replace).unwrap_or_else(|error| panic!("{case}: {error}"));
    render_bytes(&jobs, &next, b"the new film");
    jobs.verify_delivery(&next.id).unwrap();
    let order = if kept_first { [&kept, &next] } else { [&next, &kept] };
    for delivery in order {
      jobs.publish_delivery_replacing(&delivery.id, delivery.id == next.id && replace)
        .unwrap_or_else(|error| panic!("{case}: {}: {error}", delivery.id));
    }
    assert_eq!(std::fs::read(&kept.dest_path).unwrap(), b"the new film", "{case}");
    assert_eq!(std::fs::read(dir.path().join("reel 2.mp4")).unwrap(), FILM, "{case}");
  }
}

/// A kept film that may already be at its name keeps it: one at its move, or one whose partial is gone.
#[test]
fn a_kept_film_that_may_be_at_its_name_still_holds_it() {
  for at_move in [false, true] {
    let dir = tempfile::tempdir().unwrap();
    let jobs = owner(&dir.path().join("journal"));
    let kept = verified(&jobs, dir.path(), "reel");
    assert!(!jobs.fail_checked(&kept.id, Some(true)).unwrap());
    if at_move { at_its_move(&jobs, &kept.id); } else { std::fs::remove_file(&kept.stage_path).unwrap(); }
    let next = jobs.prepare_delivery("next".into(), "original-project".into(),
      dir.path().join("next.partial").to_string_lossy().into(), kept.dest_path.clone(), DeliverySource::Render { paths: Vec::new() });
    assert!(next.is_err(), "at move {at_move}");
  }
}

/// A name that was free when the export was admitted can hold a file by the time the film is moved there, so the move itself
/// refuses to replace one: the film goes to the next free name beside it, and the record says where.
#[test]
fn a_file_saved_at_the_destination_while_an_export_is_made_is_left_as_it_is() {
  for (asked, there, saved) in [
    ("reel.mp4", &["reel.mp4"][..], "reel 2.mp4"),
    ("reel.mp4", &["reel.mp4", "reel 2.mp4"][..], "reel 3.mp4"),
    ("reel 2.mp4", &["reel 2.mp4"][..], "reel 2 2.mp4"),
  ] {
    for (copy, restart) in [(false, false), (true, false), (false, true), (true, true)] {
      let case = format!("{asked}, copy {copy}, restart {restart}");
      let dir = tempfile::tempdir().unwrap();
      let root = dir.path().join("journal");
      let mut jobs = owner(&root);
      let delivery = made(&jobs, dir.path(), asked, copy);
      for name in there { std::fs::write(dir.path().join(name), b"another film").unwrap(); }
      if restart {
        jobs = owner(&root);
        jobs.recover_exports();
      }
      let published = jobs.publish_delivery(&delivery.id).unwrap();
      for name in there { assert_eq!(std::fs::read(dir.path().join(name)).unwrap(), b"another film", "{case}: {name}"); }
      assert_eq!(Path::new(&published.dest_path).file_name().unwrap(), saved, "{case}");
      assert_eq!(std::fs::read(&published.dest_path).unwrap(), FILM, "{case}");
      assert!(!Path::new(&delivery.stage_path).exists(), "{case}");
      let record = owner(&root).delivery_list().remove(0);
      assert_eq!((record.state.as_str(), record.dest_path.as_str()), ("published", published.dest_path.as_str()), "{case}");
    }
  }
}

/// The move itself refuses to replace: a file saved at the name after the last look at it is kept too, and a name that is
/// taken before every move ends the try with the film still in its partial.
#[test]
fn a_file_saved_at_the_destination_just_before_the_move_is_left_as_it_is() {
  for every_name in [false, true] {
    let dir = tempfile::tempdir().unwrap();
    let mut jobs = owner(&dir.path().join("journal"));
    let delivery = verified(&jobs, dir.path(), "late");
    let moves = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = moves.clone();
    jobs.move_hook = Some(Arc::new(move |to: &Path| {
      if counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 || every_name {
        std::fs::write(to, b"saved a moment ago").unwrap();
      }
    }));
    let published = jobs.publish_delivery(&delivery.id);
    assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), b"saved a moment ago", "every name {every_name}");
    if every_name {
      let said = published.unwrap_err();
      assert!(said.starts_with(SAVE_FAILED), "{said}");
      assert!(moves.load(std::sync::atomic::Ordering::SeqCst) < 20, "it gives up");
      assert_eq!(state(&jobs, &delivery.id), "verified");
      assert_eq!(std::fs::read(&delivery.stage_path).unwrap(), FILM);
    } else {
      let published = published.unwrap();
      assert_ne!(published.dest_path, delivery.dest_path);
      assert_eq!(std::fs::read(&published.dest_path).unwrap(), FILM);
    }
  }
}

/// What the person chose with Save As is replaced, by the launch that admitted the export and was asked to, and by no other:
/// not after a restart, not for a film kept for another try, not for a publication or an admission that does not say so.
#[test]
fn only_a_fresh_save_as_replaces_what_is_at_its_destination() {
  for (admitted, asked, kept, restart, replaced) in [
    (true, true, false, false, true),
    (false, true, false, false, false),
    (true, false, false, false, false),
    (true, true, true, false, false),
    (true, true, false, true, false),
  ] {
    let case = format!("admitted {admitted}, asked {asked}, kept {kept}, restart {restart}");
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("journal");
    let mut jobs = owner(&root);
    let delivery = jobs.prepare_delivery_replacing("chosen".into(), "original-project".into(),
      dir.path().join("chosen.partial").to_string_lossy().into(), dir.path().join("chosen.mp4").to_string_lossy().into(),
      DeliverySource::Render { paths: Vec::new() }, admitted).unwrap();
    render_bytes(&jobs, &delivery, FILM);
    jobs.verify_delivery(&delivery.id).unwrap();
    std::fs::write(&delivery.dest_path, b"the older export").unwrap();
    if kept { assert!(!jobs.fail_checked(&delivery.id, Some(true)).unwrap()); }
    if restart { jobs = owner(&root); }
    let published = jobs.publish_delivery_replacing(&delivery.id, asked).unwrap();
    assert_eq!(published.dest_path == delivery.dest_path, replaced, "{case}");
    assert_eq!(std::fs::read(&published.dest_path).unwrap(), FILM, "{case}");
    if !replaced { assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), b"the older export", "{case}"); }
  }
}

/// A library copy is as finished as a rendered film: while its partial or its destination cannot be read, nothing about it
/// is found wrong, and it is kept for a later finish.
#[cfg(windows)]
#[test]
fn a_finished_export_is_not_marked_failed_while_a_file_of_it_cannot_be_read() {
  for (copy, moved) in [(false, false), (true, false), (false, true), (true, true)] {
    let case = format!("copy {copy}, moved {moved}");
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("journal");
    let delivery = {
      let jobs = owner(&root);
      let delivery = made(&jobs, dir.path(), "reel.mp4", copy);
      at_its_move(&jobs, &delivery.id)
    };
    if moved { std::fs::rename(&delivery.stage_path, &delivery.dest_path).unwrap(); }
    let jobs = owner(&root);
    let holder = held(if moved { &delivery.dest_path } else { &delivery.stage_path });
    assert!(jobs.publish_delivery(&delivery.id).is_err(), "{case}");
    assert!(!jobs.fail_delivery(&delivery.id).unwrap(), "{case}: not marked failed");
    assert!(!jobs.fail_checked(&delivery.id, Some(false)).unwrap(), "{case}: nor on the page's word");
    drop(holder);
    assert_eq!(jobs.publish_delivery(&delivery.id).unwrap().state, "published", "{case}");
    assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), FILM, "{case}");
  }
}

#[test]
fn a_finished_film_is_given_up_only_when_nothing_is_left_of_it() {
  // Its folder was deleted on a drive that answers: the film is gone, and the export ends.
  let dir = tempfile::tempdir().unwrap();
  let jobs = owner(&dir.path().join("journal"));
  let videos = dir.path().join("videos");
  std::fs::create_dir(&videos).unwrap();
  let delivery = verified(&jobs, &videos, "deleted");
  std::fs::remove_dir_all(&videos).unwrap();
  assert!(jobs.fail_delivery(&delivery.id).unwrap());

  // What a drive that does not answer looks like.
  let partial = dir.path().join("film.partial");
  assert!(!out_of_reach(&partial), "nothing of that name on a drive that answers");
  assert!(!out_of_reach(&videos.join("film.partial")), "nor in a folder that was deleted");
  std::fs::write(&partial, FILM).unwrap();
  assert!(!out_of_reach(&partial));
  let unplugged = if cfg!(windows) {
    let drive = ('D'..='Z').rev().map(|letter| format!("{letter}:\\")).find(|drive| !Path::new(drive).is_dir()).unwrap();
    format!("{drive}videos\\film.partial")
  } else if cfg!(target_os = "macos") {
    "/Volumes/artdaddy-not-mounted/film.partial".to_string()
  } else {
    return;
  };
  assert!(out_of_reach(Path::new(&unplugged)), "{unplugged}");
}

#[test]
fn a_folder_that_is_away_proves_neither_a_save_nor_a_failure() {
  let dir = tempfile::tempdir().unwrap();
  let root = dir.path().join("journal");
  let (videos, away) = (dir.path().join("videos"), dir.path().join("away"));
  std::fs::create_dir(&videos).unwrap();
  let delivery = stopped_at_its_move(&root, &videos, "unplugged");
  std::fs::rename(&delivery.stage_path, &delivery.dest_path).unwrap();
  std::fs::rename(&videos, &away).unwrap();
  let jobs = owner(&root);
  assert_eq!(jobs.recover_exports().len(), 1);
  assert_eq!(state(&jobs, &delivery.id), "publishing");

  std::fs::rename(&away, &videos).unwrap();
  let jobs = owner(&root);
  assert!(jobs.recover_exports().is_empty());
  assert_eq!(state(&jobs, &delivery.id), "published");
  assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), FILM);
}

#[test]
fn a_stop_and_the_move_have_one_outcome_in_either_order_even_when_the_save_cannot_be_recorded() {
  let dir = tempfile::tempdir().unwrap();
  let root = dir.path().join("journal");
  let mut jobs = owner(&root);

  // The move first, and a stop that arrives between it and its record.
  let delivery = verified(&jobs, dir.path(), "move-first");
  let (told, answer) = std::sync::mpsc::channel();
  let stopping = jobs.clone();
  jobs.published_hook = Some(Arc::new(move || {
    let (stopping, told) = (stopping.clone(), told.clone());
    std::thread::spawn(move || told.send(stopping.cancel_delivery("move-first")).unwrap());
    Err("the disk is full".into())
  }));
  assert_eq!(jobs.publish_delivery(&delivery.id).unwrap().state, "published");
  assert!(!answer.recv_timeout(HANG).unwrap().unwrap(), "the film was saved: there is nothing to stop");
  assert!(!jobs.fail_delivery(&delivery.id).unwrap());
  assert_eq!(std::fs::read(&delivery.dest_path).unwrap(), FILM);
  assert_eq!(state(&owner(&root), &delivery.id), "publishing", "the record on the disk is the one that could not be written");
  assert!(jobs.complete_delivery(&delivery.id).unwrap());
  assert_eq!(state(&owner(&root), &delivery.id), "published", "the follow-ups write it again");

  // The stop first: nothing is moved any more.
  let delivery = verified(&jobs, dir.path(), "stop-first");
  assert!(jobs.cancel_delivery(&delivery.id).unwrap());
  assert!(jobs.publish_delivery(&delivery.id).is_err());
  assert!(!Path::new(&delivery.dest_path).exists());
}

/// A finished render of `bytes` to `name`.
fn finished(jobs: &Supervisor, dir: &Path, id: &str, name: &str, bytes: &[u8]) -> ExportDelivery {
  let delivery = jobs.prepare_delivery(id.into(), "original-project".into(), dir.join(format!("{id}.partial")).to_string_lossy().into(),
    dir.join(name).to_string_lossy().into(), DeliverySource::Render { paths: Vec::new() }).unwrap();
  render_bytes(jobs, &delivery, bytes);
  jobs.verify_delivery(id).unwrap()
}

/// Of the exports of one name, the newest one gets it and an older waiting film goes beside it, whichever is saved first and
/// after a restart too, which forgets which film was kept (art-daddy/backlog#545). The restart is only the next owner of the
/// journal: it leaves an mp4 waiting to be played through, and `recover_exports` would save these fixtures, which are none.
#[test]
fn the_newest_export_of_a_name_gets_it_whichever_is_saved_first() {
  for (newer_kept, restart, older_first) in [false, true].into_iter()
    .flat_map(|kept| [false, true].into_iter().flat_map(move |restart| [false, true].map(move |older| (kept, restart, older)))) {
    let case = format!("newer kept {newer_kept}, restart {restart}, older first {older_first}");
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("journal");
    let mut jobs = owner(&root);
    let older = finished(&jobs, dir.path(), "older", "reel.mp4", b"the older film");
    assert!(!jobs.fail_checked(&older.id, Some(true)).unwrap(), "{case}: it could not be checked");
    let newer = finished(&jobs, dir.path(), "newer", "reel.mp4", b"the newer film");
    if newer_kept { assert!(!jobs.fail_checked(&newer.id, Some(true)).unwrap(), "{case}: nor could this"); }
    if restart { jobs = owner(&root); }
    let order = if older_first { [&older, &newer] } else { [&newer, &older] };
    for delivery in order { jobs.publish_delivery(&delivery.id).unwrap_or_else(|error| panic!("{case}: {error}")); }
    assert_eq!(std::fs::read(&newer.dest_path).unwrap(), b"the newer film", "{case}");
    assert_eq!(std::fs::read(dir.path().join("reel 2.mp4")).unwrap(), b"the older film", "{case}");
  }
}

/// An older version's journal records no `supersedes`: the export admitted later is still the newer choice of the name.
#[test]
fn without_a_record_of_the_choice_the_export_admitted_later_gets_the_name() {
  for older_first in [false, true] {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("journal");
    let mut jobs = owner(&root);
    let older = finished(&jobs, dir.path(), "older", "reel.mp4", b"the older film");
    assert!(!jobs.fail_checked(&older.id, Some(true)).unwrap());
    std::thread::sleep(std::time::Duration::from_millis(2));
    let newer = finished(&jobs, dir.path(), "newer", "reel.mp4", b"the newer film");
    let receipt = root.join("newer.json");
    let mut stored: serde_json::Value = serde_json::from_slice(&std::fs::read(&receipt).unwrap()).unwrap();
    assert!(stored.as_object_mut().unwrap().remove("supersedes").is_some());
    std::fs::write(&receipt, serde_json::to_vec(&stored).unwrap()).unwrap();
    jobs = owner(&root);
    let order = if older_first { [&older, &newer] } else { [&newer, &older] };
    for delivery in order { jobs.publish_delivery(&delivery.id).unwrap(); }
    assert_eq!(std::fs::read(&newer.dest_path).unwrap(), b"the newer film", "older first {older_first}");
    assert_eq!(std::fs::read(dir.path().join("reel 2.mp4")).unwrap(), b"the older film", "older first {older_first}");
  }
}

/// A finished film an earlier launch could not save waits for its name, so a new export may choose it.
#[test]
fn a_finished_film_of_an_earlier_launch_leaves_its_name_to_a_new_export() {
  let dir = tempfile::tempdir().unwrap();
  let root = dir.path().join("journal");
  let mut jobs = owner(&root);
  let older = finished(&jobs, dir.path(), "older", "reel.mp4", b"the older film");
  jobs = owner(&root);
  let newer = finished(&jobs, dir.path(), "newer", "reel.mp4", b"the newer film");
  jobs.publish_delivery(&older.id).unwrap();
  assert_eq!(jobs.publish_delivery(&newer.id).unwrap().dest_path, older.dest_path);
  assert_eq!(std::fs::read(dir.path().join("reel 2.mp4")).unwrap(), b"the older film");
}

/// A film whose partial is gone does not strand the newer export that was admitted while it waited.
#[test]
fn a_film_whose_partial_is_gone_strands_no_newer_export() {
  let dir = tempfile::tempdir().unwrap();
  let jobs = owner(&dir.path().join("journal"));
  let older = verified(&jobs, dir.path(), "reel");
  assert!(!jobs.fail_checked(&older.id, Some(true)).unwrap());
  let newer = jobs.prepare_delivery("newer".into(), "original-project".into(),
    dir.path().join("newer.partial").to_string_lossy().into(), older.dest_path.clone(), DeliverySource::Render { paths: Vec::new() }).unwrap();
  std::fs::remove_file(&older.stage_path).unwrap();
  render_bytes(&jobs, &newer, FILM);
  jobs.verify_delivery(&newer.id).unwrap();
  assert_eq!(jobs.publish_delivery(&newer.id).unwrap().dest_path, older.dest_path);
}

#[test]
fn a_waiting_film_goes_beside_a_name_claimed_with_save_as_and_takes_it_once_released() {
  let dir = tempfile::tempdir().unwrap();
  let jobs = owner(&dir.path().join("journal"));
  let kept = |id: &str, name: &str| {
    let film = finished(&jobs, dir.path(), id, name, FILM);
    assert!(!jobs.fail_checked(&film.id, Some(true)).unwrap());
    film
  };
  let first = kept("first", "reel.mp4");
  jobs.claim_export_name("claim-reel".into(), first.dest_path.clone()).unwrap();
  jobs.claim_export_name("claim-beside".into(), dir.path().join("reel 2.mp4").to_string_lossy().into()).unwrap();
  let saved = jobs.publish_delivery(&first.id).unwrap();
  assert!(saved.dest_path.ends_with("reel 3.mp4"), "{}", saved.dest_path);
  let second = kept("second", "clip.mp4");
  jobs.claim_export_name("claim-clip".into(), second.dest_path.clone()).unwrap();
  jobs.release_export_name("claim-clip");
  assert_eq!(jobs.publish_delivery(&second.id).unwrap().dest_path, second.dest_path);
}

/// The page learns from the list which finished films hold their names against no new export.
#[test]
fn the_list_says_which_finished_films_hold_their_names() {
  let dir = tempfile::tempdir().unwrap();
  let root = dir.path().join("journal");
  let jobs = owner(&root);
  finished(&jobs, dir.path(), "older", "reel.mp4", b"the older film");
  assert_eq!(jobs.delivery_list()[0].set_aside, Some(false), "a new export holds its name");
  assert_eq!(owner(&root).delivery_list()[0].set_aside, Some(true), "an earlier launch's film holds none");
}
