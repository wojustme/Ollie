//! Reserve a thread before the first await. The same lease spans preparation,
//! streaming, cancellation acknowledgement and the final snapshot.
use super::*;
use ollie_agents::CancellationToken;
use ollie_core::PerformanceMode;
use std::{collections::VecDeque, time::Duration};
use tokio::sync::Notify;

impl PerformancePolicy {
    pub fn for_mode(mode: PerformanceMode) -> Self {
        let (parallel, warm, ttl, fps) = match mode {
            PerformanceMode::Eco => (1, 0, 30, 15),
            PerformanceMode::Balanced => (2, 1, 120, 30),
            PerformanceMode::Performance => (4, 2, 600, 60),
        };
        Self {
            parallel,
            warm,
            ttl: Duration::from_secs(ttl),
            interval: Duration::from_micros(1_000_000 / fps),
        }
    }
}
#[derive(Clone, Copy)]
pub struct PerformancePolicy {
    pub parallel: usize,
    pub warm: usize,
    pub ttl: Duration,
    pub interval: Duration,
}

#[derive(Default)]
struct State {
    mode: PerformanceMode,
    battery: bool,
    backgrounded: bool,
    pending: VecDeque<String>,
    background: VecDeque<String>,
    active_review: Option<String>,
    interactive_streak: u8,
    reserved: HashMap<String, Reservation>,
    active: HashSet<String>,
    workspaces: HashSet<WorkspaceKey>,
    closed: bool,
    unsaved: HashSet<String>,
}

struct Reservation {
    // Exclusive filesystem operations are not user-cancellable agent jobs.
    task_id: Option<String>,
    auto_review: bool,
    cancel: CancellationToken,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTask {
    thread_id: String,
    task_id: String,
    waiting: bool,
    auto_review: bool,
    stopping: bool,
}

impl State {
    fn policy(&self) -> PerformancePolicy {
        let mut policy = PerformancePolicy::for_mode(
            if self.mode == PerformanceMode::Balanced && self.battery {
                PerformanceMode::Eco
            } else {
                self.mode
            },
        );
        // Slow only coalescible UI output. Never suspend the CLI, an approval
        // or a queued review just because the user switched apps.
        if self.backgrounded {
            policy.interval = Duration::from_millis(250);
        }
        policy
    }
}

#[derive(Default)]
pub struct TurnScheduler {
    state: Mutex<State>,
    changed: Notify,
    pub(super) foregrounded: Notify,
}
#[derive(Clone, Hash, PartialEq, Eq)]
enum WorkspaceKey {
    Local(PathBuf),
    Ssh(String, String),
}
pub struct Lease {
    owner: Arc<TurnScheduler>,
    thread: String,
    workspace: Vec<WorkspaceKey>,
    pub cancel: CancellationToken,
}
impl Drop for Lease {
    fn drop(&mut self) {
        let mut state = self.owner.state.lock();
        state.reserved.remove(&self.thread);
        state.pending.retain(|t| t != &self.thread);
        state.active.remove(&self.thread);
        state.background.retain(|id| id != &self.thread);
        if state.active_review.as_ref() == Some(&self.thread) {
            state.active_review = None;
        }
        for path in &self.workspace {
            state.workspaces.remove(path);
        }
        drop(state);
        self.owner.changed.notify_waiters();
    }
}
impl Lease {
    pub fn thread(&self) -> &str {
        &self.thread
    }
    pub fn lock_workspace(&mut self, path: &Path) -> OllieResult<()> {
        self.lock_key(WorkspaceKey::Local(path.canonicalize()?))
    }
    pub fn lock_remote(&mut self, identity: &str, path: &str) -> OllieResult<()> {
        self.lock_key(WorkspaceKey::Ssh(identity.to_owned(), path.to_owned()))
    }
    fn lock_key(&mut self, key: WorkspaceKey) -> OllieResult<()> {
        if !self.owner.state.lock().workspaces.insert(key.clone()) {
            return Err(OllieError::InvalidInput(
                "workspace already in use by another operation".into(),
            ));
        }
        self.workspace.push(key);
        Ok(())
    }
    /// Release the expensive slot while keeping the same cancellation token
    /// and thread reservation across the writer → reviewer transition.
    pub fn enqueue_review(&mut self) {
        let mut s = self.owner.state.lock();
        s.active.remove(&self.thread);
        // A delayed stop for the writer must never cancel its successor.
        if let Some(job) = s.reserved.get_mut(&self.thread) {
            job.task_id = Some(new_id("job"));
            job.auto_review = true;
        }
        for path in self.workspace.drain(..) {
            s.workspaces.remove(&path);
        }
        s.background.push_back(self.thread.clone());
        self.owner.changed.notify_waiters();
    }

    pub async fn wait_for_slot(&self) -> OllieResult<()> {
        loop {
            let changed = self.owner.changed.notified();
            {
                let mut s = self.owner.state.lock();
                self.check()?;
                let background = s.active_review.is_none()
                    && !s.background.is_empty()
                    && (s.pending.is_empty() || s.interactive_streak >= 3);
                let next = if background {
                    s.background.front()
                } else {
                    s.pending.front()
                };
                if next == Some(&self.thread) && s.active.len() < s.policy().parallel {
                    if background {
                        s.active_review = s.background.pop_front();
                        s.interactive_streak = 0;
                    } else {
                        s.pending.pop_front();
                        if !s.background.is_empty() {
                            s.interactive_streak = s.interactive_streak.saturating_add(1);
                        }
                    }
                    s.active.insert(self.thread.clone());
                    self.owner.changed.notify_waiters();
                    return Ok(());
                }
            }
            tokio::select! { _=changed=>(), _=self.cancel.cancelled()=>self.check()? }
        }
    }
    pub fn check(&self) -> OllieResult<()> {
        if self.cancel.is_cancelled() {
            Err(OllieError::Cancelled("task cancelled".into()))
        } else {
            Ok(())
        }
    }
}
impl TurnScheduler {
    pub(super) fn block_unsaved(&self, thread: &str) {
        self.state.lock().unsaved.insert(thread.to_owned());
    }
    pub(super) fn clear_unsaved(&self, thread: &str) {
        self.state.lock().unsaved.remove(thread);
    }
    pub(super) async fn wait_idle(&self) {
        loop {
            let changed = self.changed.notified();
            if self.state.lock().reserved.is_empty() {
                return;
            }
            changed.await;
        }
    }
    pub fn set_mode(&self, mode: PerformanceMode) {
        self.state.lock().mode = mode;
        self.changed.notify_waiters();
    }
    pub fn policy(&self) -> PerformancePolicy {
        self.state.lock().policy()
    }
    pub fn shutdown(&self) {
        let mut state = self.state.lock();
        state.closed = true;
        for job in state.reserved.values() {
            job.cancel.cancel();
        }
        self.changed.notify_waiters();
    }
    pub fn cancel(&self, id: &str) {
        if let Some(job) = self.state.lock().reserved.get(id) {
            job.cancel.cancel();
        }
    }

    fn tasks(&self) -> Vec<ScheduledTask> {
        let state = self.state.lock();
        state
            .reserved
            .iter()
            .filter_map(|(thread, job)| {
                Some(ScheduledTask {
                    thread_id: thread.clone(),
                    task_id: job.task_id.clone()?,
                    waiting: !state.active.contains(thread),
                    auto_review: job.auto_review,
                    stopping: job.cancel.is_cancelled(),
                })
            })
            .collect()
    }

    fn stop_task(&self, thread_id: &str, task_id: &str) -> bool {
        let state = self.state.lock();
        let Some(job) = state.reserved.get(thread_id) else {
            return false;
        };
        if job.task_id.as_deref() != Some(task_id) {
            return false;
        }
        // This token follows the lease into local and remote agents, pending
        // gates and computer control. Never issue a later thread-wide stop.
        job.cancel.cancel();
        true
    }
    fn register(self: &Arc<Self>, id: &str, queued: bool) -> OllieResult<Lease> {
        let mut s = self.state.lock();
        if s.unsaved.contains(id) {
            return Err(OllieError::Storage(
                "请先重试保存上一轮结果。 / Retry saving the previous turn before continuing.".into()
            ));
        }
        if s.closed || s.reserved.contains_key(id) {
            return Err(OllieError::InvalidInput(
                "thread is busy or shutting down".into(),
            ));
        }
        let cancel = CancellationToken::new();
        s.reserved.insert(
            id.into(),
            Reservation {
                task_id: queued.then(|| new_id("job")),
                auto_review: false,
                cancel: cancel.clone(),
            },
        );
        if queued {
            s.pending.push_back(id.into());
        }
        Ok(Lease {
            owner: self.clone(),
            thread: id.into(),
            cancel,
            workspace: Vec::new(),
        })
    }
    pub fn exclusive(self: &Arc<Self>, id: &str) -> OllieResult<Lease> {
        self.register(id, false)
    }
    pub async fn acquire(self: &Arc<Self>, id: &str) -> OllieResult<Lease> {
        let lease = self.register(id, true)?;
        lease.wait_for_slot().await?;
        Ok(lease)
    }
}

impl OllieEngine {
    pub fn scheduled_tasks(&self) -> Vec<ScheduledTask> {
        self.scheduler.tasks()
    }

    pub fn stop_scheduled_task(&self, thread_id: &str, task_id: &str) -> bool {
        self.scheduler.stop_task(thread_id, task_id)
    }

    pub fn chats_dir(&self) -> PathBuf {
        self.paths.chats_dir()
    }

    pub(super) fn refresh_power(&self) -> bool {
        let on_battery = platform::power::on_battery();
        let mut state = self.scheduler.state.lock();
        if state.battery != on_battery {
            state.battery = on_battery;
            drop(state);
            self.scheduler.changed.notify_waiters();
            self.emit(EngineEvent::PowerChanged { on_battery });
        }
        on_battery
    }

    pub fn set_window_focused(&self, focused: bool) {
        let mut state = self.scheduler.state.lock();
        if state.backgrounded == focused {
            state.backgrounded = !focused;
            if focused {
                self.scheduler.foregrounded.notify_waiters();
            }
        }
    }

    /// One weak maintenance task also covers agents started solely to discover models.
    pub async fn maintain_resources(engine: std::sync::Weak<Self>) {
        // Run storage/browser/worktree maintenance once ~60s after startup (tick 6),
        // then every 30 minutes (180 ticks * 10s), deferring when turns are actively running.
        const INITIAL_MAINTENANCE_TICK: u64 = 6;
        const MAINTENANCE_INTERVAL_TICKS: u64 = 180;
        let mut tick: u64 = 0;
        let mut maintenance_due = false;
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            let Some(engine) = engine.upgrade() else {
                break;
            };
            if engine.is_quitting() {
                break;
            }
            tick = tick.saturating_add(1);
            // Idle CLI processes (including probes) must also respond to a
            // switch to battery power between turns.
            engine.refresh_power();
            let policy = engine.scheduler.policy();
            engine.agents.trim_idle(policy.ttl, policy.warm).await;

            if tick == INITIAL_MAINTENANCE_TICK
                || (tick > INITIAL_MAINTENANCE_TICK
                    && (tick - INITIAL_MAINTENANCE_TICK).is_multiple_of(MAINTENANCE_INTERVAL_TICKS))
            {
                maintenance_due = true;
            }
            if maintenance_due && engine.running_turns.lock().is_empty() {
                maintenance_due = false;
                engine.run_background_maintenance().await;
            }
        }
    }

    async fn run_background_maintenance(&self) {
        let store = Arc::clone(&self.store);
        let blobs_dir = self.paths.blobs_dir();
        let screenshots_dir = self.paths.browser_screenshots_dir();
        let local_gc_targets = tokio::task::spawn_blocking(move || {
            if let Err(err) = store.run_maintenance() {
                warn!(error = %err, "periodic SQLite maintenance failed");
            }
            match store.gc_orphaned_attachments(&blobs_dir, Duration::from_secs(24 * 60 * 60)) {
                Ok(removed) if removed > 0 => {
                    tracing::debug!(removed, "pruned orphaned attachment blobs");
                }
                Ok(_) => {}
                Err(err) => warn!(error = %err, "periodic attachment GC failed"),
            }
            let pruned_shots = ollie_browser::prune_browser_screenshots(
                &screenshots_dir,
                ollie_browser::DEFAULT_SCREENSHOT_MAX_COUNT,
                ollie_browser::DEFAULT_SCREENSHOT_MAX_AGE,
            );
            if pruned_shots > 0 {
                tracing::debug!(pruned_shots, "pruned old browser screenshots");
            }

            let mut targets: Vec<(PathBuf, Vec<PathBuf>)> = Vec::new();
            match store.list_projects() {
                Ok(projects) => {
                    for project in projects {
                        if !project.is_git_repo || project.ssh.is_some() {
                            continue;
                        }
                        if let Ok(threads) = store.list_threads(Some(&project.project_id), true) {
                            let active_paths = threads
                                .into_iter()
                                .filter_map(|t| t.worktree_path.map(PathBuf::from))
                                .collect();
                            targets.push((PathBuf::from(project.repo_root_path), active_paths));
                        }
                    }
                }
                Err(err) => warn!(error = %err, "failed to list projects for worktree GC"),
            }
            targets
        })
        .await;

        let Ok(targets) = local_gc_targets else {
            return;
        };

        for (repo_root, active_paths) in targets {
            if self.is_quitting() || !self.running_turns.lock().is_empty() {
                break;
            }
            match ollie_workspace::WorktreeEngine::gc_orphaned_worktrees(&repo_root, &active_paths)
                .await
            {
                Ok(report)
                    if !report.removed_worktrees.is_empty()
                        || !report.deleted_branches.is_empty() =>
                {
                    tracing::debug!(
                        repo = %repo_root.display(),
                        removed_worktrees = report.removed_worktrees.len(),
                        deleted_branches = report.deleted_branches.len(),
                        "pruned orphaned Ollie worktrees"
                    );
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::debug!(
                        repo = %repo_root.display(),
                        error = %err,
                        "skipped periodic worktree GC for project"
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn global_tasks_stop_only_the_listed_reservation_and_review_phase() {
        let scheduler = Arc::new(TurnScheduler::default());
        let _exclusive = scheduler.exclusive("revert").unwrap();
        let mut author = scheduler.acquire("a").await.unwrap();
        let writing = scheduler.tasks().pop().unwrap();
        assert!(!writing.waiting && !writing.auto_review && !writing.stopping);
        assert!(!scheduler.stop_task("revert", &writing.task_id));
        author.enqueue_review();
        let review = scheduler.tasks().pop().unwrap();
        assert!(review.waiting && review.auto_review);
        assert!(!scheduler.stop_task("a", &writing.task_id));
        author.wait_for_slot().await.unwrap();
        let current = scheduler.tasks();
        assert_eq!(current.len(), 1);
        assert!(current[0].auto_review && !current[0].waiting);
        assert!(scheduler.stop_task("a", &review.task_id));
        assert!(author.check().is_err());
        assert!(scheduler.tasks()[0].stopping);
        drop(author);
        let next = scheduler.acquire("a").await.unwrap();
        assert!(!scheduler.stop_task("a", &review.task_id));
        next.check().unwrap();
        drop(next);
        assert!(scheduler.tasks().is_empty());
    }

    #[test]
    fn background_only_limits_streaming_and_preserves_power_policy() {
        for mode in [
            PerformanceMode::Eco,
            PerformanceMode::Balanced,
            PerformanceMode::Performance,
        ] {
            let mut state = State {
                mode,
                ..State::default()
            };
            let normal = state.policy();
            state.backgrounded = true;
            let hidden = state.policy();
            assert_eq!(hidden.interval, Duration::from_millis(250));
            assert_eq!(hidden.parallel, normal.parallel);
            assert_eq!(hidden.warm, normal.warm);
            state.battery = true;
            state.backgrounded = false;
            let restored = state.policy();
            let expected = if mode == PerformanceMode::Balanced {
                PerformancePolicy::for_mode(PerformanceMode::Eco)
            } else {
                normal
            };
            assert_eq!(restored.interval, expected.interval);
            assert_eq!(restored.warm, expected.warm);
        }
    }

    #[tokio::test]
    async fn queue_cancels_and_releases_reservations() {
        let scheduler = Arc::new(TurnScheduler::default());
        scheduler.set_mode(PerformanceMode::Eco);
        let first = scheduler.acquire("first").await.unwrap();
        assert!(scheduler.exclusive("first").is_err());
        let other = scheduler.clone();
        let wait = tokio::spawn(async move { other.acquire("second").await });
        tokio::task::yield_now().await;
        assert!(!wait.is_finished());
        scheduler.cancel("second");
        assert!(matches!(wait.await.unwrap(), Err(OllieError::Cancelled(_))));
        scheduler.set_mode(PerformanceMode::Balanced);
        let second = scheduler.acquire("second").await.unwrap();
        drop((first, second));
        assert!(scheduler.exclusive("first").is_ok());
    }

    #[tokio::test]
    async fn review_yields_to_interactive_work_and_stays_cancellable() {
        let s = Arc::new(TurnScheduler::default());
        s.set_mode(PerformanceMode::Eco);
        let mut first = s.acquire("a").await.unwrap();
        let other = s.register("b", true).unwrap();
        first.enqueue_review();
        assert!(s.exclusive("a").is_err());
        tokio::time::timeout(Duration::from_secs(1), other.wait_for_slot())
            .await
            .unwrap()
            .unwrap();
        s.cancel("a");
        assert!(matches!(
            first.wait_for_slot().await,
            Err(OllieError::Cancelled(_))
        ));
        drop((other, first));
        assert!(s.acquire("a").await.is_ok());
    }

    #[tokio::test]
    async fn only_one_automatic_review_runs_at_once() {
        let s = Arc::new(TurnScheduler::default());
        let mut first = s.acquire("a").await.unwrap();
        let mut second = s.acquire("b").await.unwrap();
        first.enqueue_review();
        second.enqueue_review();
        first.wait_for_slot().await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(10), second.wait_for_slot())
                .await
                .is_err()
        );
        let user = s.acquire("user").await.unwrap();
        drop(first);
        second.wait_for_slot().await.unwrap();
        drop(user);
    }
}
