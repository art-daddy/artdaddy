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
