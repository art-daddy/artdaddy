use super::*;

/// The film of these exports, as the app verified it.
const FILM: &[u8] = b"the checked film";

fn verified(jobs: &Supervisor, dir: &Path, id: &str) -> ExportDelivery {
  let delivery = intent(jobs, dir, id);
  render_bytes(jobs, &delivery, FILM);
  jobs.verify_delivery(id).unwrap()
}

/// What an app leaves that stopped at its move: the record says "publishing", and the partial holds the film.
fn stopped_at_its_move(root: &Path, dir: &Path, id: &str) -> ExportDelivery {
  let jobs = owner(root);
  verified(&jobs, dir, id);
  let mut entries = jobs.deliveries.lock().unwrap();
  let entry = entries.get_mut(id).unwrap();
  entry.state = "publishing".into();
  persist_delivery(jobs.journal().unwrap(), entry).unwrap();
  entry.clone()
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
