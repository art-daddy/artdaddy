// Steps of one job that run at once (art-daddy/backlog#474, export phase 3, slice P3). The page asks for it with
// `renderParallel: {width, independent: [first, last]}` in the job's meta: steps `first` to `last` (the job's own step numbers,
// the ones `artdaddy_step=` prints: 0 is `args`, k is `steps[k - 1]`) do not read each other's output, so up to `width` of them
// run at once. Every step before `first` runs before them, one at a time; every step after `last` (the final one always) runs
// once all of them have ended. Without it, or with a width of 1, a job runs one step at a time exactly as it always did
// (`Supervisor::start_step`).
//
// Each step started here passes the admission of a step on its own (`Supervisor::admit_step`: the export's output claim, the
// stamp check of its sources and worker against what admission fingerprinted (#162), its clock and scratch, the contract of its
// output), and its process starts the way every render worker starts (#160), inside the one memory control the steps share
// (stream/group.rs). Starts are made one at a time (`starting`), so two admissions never interleave. A job ends only once every
// step it started has ended: Cancel kills them all, the first step that fails kills the others, and no step starts after
// either.
//
// While they run, the job's `step` is the first step not yet done, and its view's meta names every step done (`STEPS_DONE`): a
// slow step holds `step` while later ones end and are replaced, and a page that reloads reads both to count each step done.

use super::*;
use std::collections::{BTreeMap, BTreeSet};

/// The most steps of one job that run at once: the design's "two at once", well inside the three processes one memory
/// control admits.
pub(super) const PARALLEL_STEPS_MAX: u64 = 2;

/// The key of a job's view (`JobView.meta`, beside the page's own) that names, while its steps run at once, every step that has
/// ended well so far (`ParallelRun::steps_done`). `submit` refuses `_native_` keys from the page, so only this process writes it.
pub(super) const STEPS_DONE: &str = "_native_steps_done";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ParallelPlan {
  width: usize,
  first: usize,
  last: usize,
}

/// The steps that run at once that `spec` asks for, or None when its steps run one at a time (no `renderParallel`, a width of
/// 1, a range of one step). Refused when the supervisor cannot run them so: only an export's ffmpeg render sequence on the
/// file transport, at most `PARALLEL_STEPS_MAX` at once, and never its final step.
pub(super) fn parallel_plan(spec: &JobSpec) -> Result<Option<ParallelPlan>, String> {
  let Some(value) = spec.meta.get("renderParallel") else { return Ok(None) };
  let refused = || Err("unsupported native parallel render contract".to_string());
  let width = value.get("width").and_then(serde_json::Value::as_u64);
  let range = value.get("independent").and_then(serde_json::Value::as_array).filter(|range| range.len() == 2)
    .and_then(|range| Some((range[0].as_u64()?, range[1].as_u64()?)));
  let (Some(width), Some((first, last))) = (width, range) else { return refused() };
  if spec.lane != EXPORT_LANE || spec.program != "ffmpeg" || spec.steps.is_empty() || spec.meta.get("renderTransport").is_some() {
    return refused();
  }
  if width == 0 || width > PARALLEL_STEPS_MAX || first > last || last >= spec.steps.len() as u64 { return refused(); }
  if width == 1 || first == last { return Ok(None); }
  Ok(Some(ParallelPlan { width: width as usize, first: first as usize, last: last as usize }))
}

/// A job's steps that run at once, while they run.
pub(super) struct ParallelRun {
  plan: ParallelPlan,
  /// The next step to start.
  next: usize,
  /// The steps started and not yet ended, with their process once it is known.
  running: BTreeMap<usize, Option<u32>>,
  /// The steps started here that have ended well, in whatever order they ended.
  done: BTreeSet<usize>,
  /// The first step that failed: its number, its exit code and what went wrong.
  failure: Option<(usize, Option<i32>, Option<String>)>,
  /// The exit code of the step that ended last, for a job that ends cancelled.
  last_code: Option<i32>,
  /// A start is under way: another is made only after it (see the top of this file).
  starting: bool,
  /// The memory control the steps share; dropped when they have all ended.
  group: Option<StepGroup>,
}

impl ParallelRun {
  /// The processes of the steps running now.
  pub(super) fn pids(&self) -> Vec<u32> { self.running.values().flatten().copied().collect() }
  /// The first step not yet done: every step before it has ended successfully. What the job's `step` says while the steps
  /// run, so a page that reloads counts those as done, as it counts the steps before `step` today.
  fn frontier(&self) -> usize { self.running.keys().next().copied().unwrap_or(self.next) }
  /// Every step of the job that has ended well so far, in order: those before the steps that run at once, and those of them that
  /// have. A slow step holds `step` (the frontier) while later ones end and are replaced, so `step` alone would tell a page that
  /// reloads of none of those: the job's view names them all (`STEPS_DONE`).
  pub(super) fn steps_done(&self) -> Vec<usize> { (0..self.plan.first).chain(self.done.iter().copied()).collect() }
  /// Whether what step `step` says still belongs to the job: it runs, and no step has failed (after a failure the others are
  /// being killed, and what they say on their way out would bury the failure's own words).
  fn current(&self, step: usize) -> bool { self.running.contains_key(&step) && self.failure.is_none() }
}

enum Next {
  Start(usize),
  Complete,
  End { step: usize, code: Option<i32>, error: Option<String> },
}

impl Supervisor {
  /// Begin the steps that run at once, when the job has just reached the first of them: true when it has, and `start_step`
  /// has nothing more to do.
  pub(super) fn begin_parallel(&self, id: &str, step: usize) -> bool {
    let spec = {
      let mut st = self.lock();
      let Some(job) = st.jobs.get_mut(id) else { return false };
      let Some(plan) = job.parallel_plan.filter(|plan| plan.first == step) else { return false };
      if job.parallel.is_some() || job.state != JobState::Running || job.step != step { return false; }
      job.parallel = Some(ParallelRun { plan, next: plan.first, running: BTreeMap::new(), done: BTreeSet::new(), failure: None,
        last_code: None, starting: false, group: None });
      job.spec.clone()
    };
    let me = self.clone();
    let owner = id.to_string();
    let said: Arc<dyn Fn(ProcEvent) + Send + Sync> = Arc::new(move |event| me.on_group_event(&owner, event));
    let opened = self.spawner.open_group(&spec, said);
    if let Some(run) = self.lock().jobs.get_mut(id).and_then(|job| job.parallel.as_mut()) {
      match opened {
        Ok(group) => run.group = group,
        Err(error) => run.failure = Some((step, Some(-1), Some(format!("could not open the shared memory control of the steps: {error}")))),
      }
    }
    self.pump_parallel(id);
    true
  }

  /// Start what can start, or end the steps that run at once once they have all ended. Whoever finds no start under way makes
  /// the starts, one after another; a call made meanwhile (a step ending, even inside its own start) leaves them to it.
  fn pump_parallel(&self, id: &str) {
    loop {
      let (next, retired) = {
        let mut st = self.lock();
        let Some(job) = st.jobs.get_mut(id) else { return };
        if job.state != JobState::Running { return; }
        let stopping = job.kill_requested;
        let Some(run) = job.parallel.as_mut() else { return };
        if run.starting { return; }
        if stopping || run.failure.is_some() {
          if !run.running.is_empty() { return; }
          let mut run = job.parallel.take().expect("running steps");
          let next = match run.failure.take() {
            Some((step, code, error)) => { job.step = step; Next::End { step, code, error } }
            None => Next::End { step: job.step, code: run.last_code, error: None },
          };
          (next, run.group.take())
        } else if run.next <= run.plan.last && run.running.len() < run.plan.width {
          let step = run.next;
          run.next += 1;
          run.running.insert(step, None);
          run.starting = true;
          (Next::Start(step), None)
        } else if run.next > run.plan.last && run.running.is_empty() {
          let mut run = job.parallel.take().expect("running steps");
          job.step = run.plan.last + 1;
          job.pid = None;
          job.stdout.clear();
          (Next::Complete, run.group.take())
        } else { return; }
      };
      // The shared control ends with the last step that used it: no step of the group runs any more.
      drop(retired);
      match next {
        Next::Start(step) => {
          self.start_member(id, step);
          if let Some(run) = self.lock().jobs.get_mut(id).and_then(|job| job.parallel.as_mut()) { run.starting = false; }
        }
        Next::Complete => { self.start_step(id); return; }
        Next::End { step, code, error } => { self.finish(id, step, code, error); return; }
      }
    }
  }

  /// Start step `step` beside the others: the admission of a step on its own, then its process inside the shared control.
  fn start_member(&self, id: &str, step: usize) {
    let spec = self.lock().jobs.get(id).filter(|job| job.state == JobState::Running).map(|job| job.spec.clone());
    let Some(mut spec) = spec else { return self.member_ended(id, step, None, None) };
    let dependency_spec = spec.clone();
    (self.notify)(Notice::Stdout { id: id.to_string(), chunk: format!("artdaddy_step={step}\n") });
    if step > 0 { spec.args = spec.steps[step - 1].clone(); }
    spec.steps.clear();
    let stopped = self.lock().jobs.get(id).is_none_or(|job| job.kill_requested || job.state != JobState::Running ||
      job.parallel.as_ref().is_none_or(|run| run.failure.is_some() || !run.running.contains_key(&step)));
    if stopped { return self.member_ended(id, step, None, None); }
    let mut output_claim = None;
    if let Err(error) = self.admit_step(&mut spec, &dependency_spec, step, &mut output_claim) {
      return self.member_ended(id, step, Some(-1), Some(error));
    }
    let spent = match self.may_start(id) {
      Ok(Some(spent)) => spent,
      Ok(None) => return self.member_ended(id, step, None, None),
      Err(error) => return self.member_ended(id, step, Some(-1), Some(error)),
    };
    let group = self.lock().jobs.get(id).and_then(|job| job.parallel.as_ref()).and_then(|run| run.group.clone());
    let me = self.clone();
    let owner = id.to_string();
    let on_event: Arc<dyn Fn(ProcEvent) + Send + Sync> = Arc::new(move |event| me.on_member_event(&owner, step, event));
    if let Some(output_claim) = output_claim { output_claim.retain(); }
    match self.spawner.spawn_member(&spec, step, on_event, self.workspace.clone(), group.as_ref()) {
      Ok(pid) => {
        let kill_now = {
          let mut st = self.lock();
          match st.jobs.get_mut(id) {
            Some(job) => {
              let cancelled = job.kill_requested;
              match job.parallel.as_mut() {
                Some(run) if run.running.contains_key(&step) => {
                  run.running.insert(step, Some(pid));
                  cancelled || run.failure.is_some()
                }
                _ => false, // it already ended
              }
            }
            None => false,
          }
        };
        if kill_now { self.spawner.kill(id, pid); }
      }
      Err(error) => {
        if spent { self.refund_recovery(id); }
        self.member_ended(id, step, None, Some(format!("could not start {}: {error}", spec.program)));
      }
    }
  }

  fn on_member_event(&self, id: &str, step: usize, event: ProcEvent) {
    match event {
      ProcEvent::Stdout(chunk) => {
        let current = {
          let mut st = self.lock();
          match st.jobs.get_mut(id) {
            Some(job) if job.state == JobState::Running && job.parallel.as_ref().is_some_and(|run| run.current(step)) => {
              push_tail(&mut job.stdout, &chunk);
              true
            }
            _ => false,
          }
        };
        if current { (self.notify)(Notice::Stdout { id: id.to_string(), chunk }); }
      }
      ProcEvent::Stderr(chunk) => {
        if let Some(job) = self.lock().jobs.get_mut(id) {
          if job.state == JobState::Running && job.parallel.as_ref().is_some_and(|run| run.current(step)) {
            push_step_stderr(job, step, &chunk);
          }
        }
      }
      ProcEvent::Exit(code) => self.member_ended(id, step, code, None),
    }
  }

  /// What the shared control itself says (its activity marks), while the steps run.
  fn on_group_event(&self, id: &str, event: ProcEvent) {
    match event {
      ProcEvent::Stdout(chunk) => {
        let current = {
          let mut st = self.lock();
          match st.jobs.get_mut(id) {
            Some(job) if job.state == JobState::Running && job.parallel.is_some() => { push_tail(&mut job.stdout, &chunk); true }
            _ => false,
          }
        };
        if current { (self.notify)(Notice::Stdout { id: id.to_string(), chunk }); }
      }
      ProcEvent::Stderr(chunk) => {
        if let Some(job) = self.lock().jobs.get_mut(id) {
          if job.state == JobState::Running && job.parallel.is_some() { push_stderr(job, &chunk); }
        }
      }
      ProcEvent::Exit(_) => {}
    }
  }

  /// Step `step` has ended (its process exited, or it never started). The first failure kills the others; then whatever can
  /// start starts, or the steps end.
  fn member_ended(&self, id: &str, step: usize, code: Option<i32>, error: Option<String>) {
    let others = {
      let mut st = self.lock();
      let Some(job) = st.jobs.get_mut(id) else { return };
      let cancelled = job.kill_requested;
      let Some(run) = job.parallel.as_mut() else { return };
      if run.running.remove(&step).is_none() { return; }
      run.last_code = code;
      let succeeded = code == Some(0) && error.is_none();
      if succeeded {
        run.done.insert(step);
        job.told.remove(&step);
      }
      if cancelled || run.failure.is_some() { Vec::new() }
      else if succeeded {
        let first_not_done = run.frontier();
        job.step = first_not_done;
        Vec::new()
      }
      else {
        run.failure = Some((step, code, error));
        run.pids()
      }
    };
    for pid in others { self.spawner.kill(id, pid); }
    self.pump_parallel(id);
  }
}
