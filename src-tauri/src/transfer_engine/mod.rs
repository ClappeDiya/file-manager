//! Transfer engine with three-layer architecture:
//!
//! - Layer 1: Maximum Throughput (pipeline, worker pool, zero-copy stubs)
//! - Layer 2: Data Integrity Verification (xxHash3, SHA-256, Merkle tree)
//! - Layer 3: Crash Recovery (journal, chunk bitmap, atomic rename)
//!
//! Also provides backward-compatible `TransferManager` implementing `TransferOperations`.
//!
//! Preserved modules:
//! - conflict.rs: Conflict resolution engine (T-017)
//! - history.rs: Transfer history backed by SQLite (T-018)
//! - throttle.rs: Bandwidth throttling via token bucket

pub mod chunk;
pub mod conflict;
pub mod history;
pub mod journal;
pub mod location;
pub mod pipeline;
pub mod resume;
pub mod retention;
pub mod throttle;
pub mod verification;

use crate::core::error::AppError;
use crate::core::traits::{BoxFuture, TransferOperations};
use crate::core::types::{
    ChecksumAlgorithm, ConflictPolicy, RetryPolicy, ThrottleConfig, TransferConfig,
    TransferJob, TransferPriority, TransferProgress, TransferStatus, VerifyTier,
};
use crate::storage::pool::DbPool;
use crate::transfer_engine::history::TransferHistory;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{watch, Mutex, Notify, OwnedSemaphorePermit, RwLock, Semaphore};
use uuid::Uuid;

/// Cooperative pause/cancel signal for a running transfer job.
///
/// Workers check it at chunk boundaries; `Notify` wakes them on resume or
/// cancel. Created once per job (lazily via [`TransferManager::control`]) so
/// signalling a job that has not started yet still lands.
#[derive(Debug, Default)]
pub struct JobControl {
    cancelled: AtomicBool,
    paused: AtomicBool,
    notify: Notify,
}

impl JobControl {
    /// Cancel the transfer. Also clears pause so parked workers wake up.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.paused.store(false, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    /// Hold the transfer at the next chunk boundary. Wakes [`Self::stopped`]
    /// waiters (a connection transfer stops its file; workers parked in
    /// [`Self::wait_if_paused`] re-check and keep waiting).
    pub fn pause(&self) {
        self.paused.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    /// Resume a paused transfer.
    pub fn unpause(&self) {
        self.paused.store(false, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    /// Clear both flags — required when a job is re-queued (retry), so flags
    /// from its previous run don't abort the new one.
    pub fn reset(&self) {
        self.paused.store(false, Ordering::SeqCst);
        self.cancelled.store(false, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    /// Resolve once the job is cancelled or paused (at once if it already
    /// is). Raced against work that cannot stop at chunk boundaries, such as
    /// a connector's upload or download, which is then dropped.
    pub async fn stopped(&self) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            // Register before checking, so a signal in between is not missed.
            notified.as_mut().enable();
            if self.is_cancelled() || self.is_paused() {
                return;
            }
            notified.await;
        }
    }

    /// Park until unpaused. Callers must check `is_cancelled` after this
    /// returns — cancel wakes paused workers too.
    pub async fn wait_if_paused(&self) {
        loop {
            if !self.paused.load(Ordering::SeqCst) {
                return;
            }
            let notified = self.notify.notified();
            tokio::pin!(notified);
            // Register the waiter before re-checking the flag so a pause→resume
            // flip between check and await can't be missed.
            notified.as_mut().enable();
            if !self.paused.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

/// Post-transfer completion actions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletionHooks {
    /// Run a shell command after transfer completes.
    pub run_command: Option<String>,
    /// Play a sound on completion.
    pub play_sound: bool,
    /// Open the destination folder.
    pub open_destination: bool,
    /// Show a desktop notification (default: true).
    pub show_notification: bool,
}

impl Default for CompletionHooks {
    fn default() -> Self {
        Self {
            run_command: None,
            play_sound: false,
            open_destination: false,
            show_notification: true,
        }
    }
}

use self::journal::TransferJournal;
use self::pipeline::WorkerPool;
use self::throttle::BandwidthThrottler;

/// Enhanced transfer manager with three-layer architecture.
///
/// Layer 1: Throughput (worker pool, pipeline, pre-allocation)
/// Layer 2: Integrity (xxHash3, SHA-256, Merkle tree, fsync)
/// Layer 3: Recovery (journal, chunk bitmap, atomic rename)
///
/// Remains Clone (all internals are Arc-wrapped).
#[derive(Clone)]
pub struct TransferManager {
    // ── Job tracking (backward compatible) ──
    jobs: Arc<RwLock<HashMap<Uuid, TransferJob>>>,

    // ── Progress broadcasting ──
    progress_tx: Arc<watch::Sender<Option<TransferProgress>>>,
    progress_rx: watch::Receiver<Option<TransferProgress>>,

    // ── Policies ──
    retry_policy: Arc<RwLock<RetryPolicy>>,
    conflict_policy: Arc<RwLock<ConflictPolicy>>,

    // ── Throttling ──
    throttler: Arc<BandwidthThrottler>,
    throttle_config: Arc<RwLock<ThrottleConfig>>,
    connection_throttles: Arc<RwLock<HashMap<Uuid, u64>>>,

    // ── Three-Layer Engine ──
    /// Transfer configuration (chunk sizing, verification tier, etc.)
    config: Arc<RwLock<TransferConfig>>,
    /// Global worker pool with semaphore (100 cap)
    worker_pool: Arc<WorkerPool>,
    /// Transfer journal for crash recovery (Option: set after DB init)
    journal: Arc<RwLock<Option<TransferJournal>>>,

    /// Cooperative pause/cancel signals, one per job.
    controls: Arc<RwLock<HashMap<Uuid, Arc<JobControl>>>>,

    /// Jobs with a live executor task — guards against double-runs when a
    /// mid-flight-paused job is resumed (which re-spawns a runner).
    executors: Arc<Mutex<HashSet<Uuid>>>,

    /// Transfer history sink (Option: set after DB init, same as the journal).
    /// Every job that reaches a terminal status gets recorded so the
    /// Transfer History panel reflects real executions — without this the
    /// panel could only ever render "No transfer history".
    history: Arc<RwLock<Option<TransferHistory>>>,

    /// Called for every job that completes or fails (desktop notifications);
    /// added at start-up.
    terminal_hooks: Arc<std::sync::RwLock<Vec<TerminalHook>>>,

    /// Signs in to saved connections for jobs to or from `conn://` pane
    /// locations; set once at start-up (both init paths).
    resolver: Arc<std::sync::RwLock<Option<Arc<dyn location::RemoteResolver>>>>,

    /// Pane moves in flight (saved with the queue at exit, see
    /// [`Self::snapshot_moves`], so a restored job still finishes its move).
    moves: Arc<Mutex<MoveBook>>,

    /// Transfer slots per saved connection for location jobs (see
    /// [`TransferConfig::max_location_jobs_per_connection`]), with the limit
    /// each semaphore was made for.
    location_slots: Arc<std::sync::Mutex<LocationSlots>>,
}

/// Per-connection transfer slots: the limit each semaphore was made for,
/// and the semaphore.
type LocationSlots = HashMap<Uuid, (u32, Arc<Semaphore>)>;

/// Move groups by id, and the group of each job.
#[derive(Default)]
struct MoveBook {
    groups: HashMap<Uuid, location::MoveGroup>,
    by_job: HashMap<Uuid, Uuid>,
}

/// Listener for jobs reaching a final Completed or Failed status.
pub type TerminalHook = Arc<dyn Fn(&crate::core::types::TransferJob) + Send + Sync>;

impl TransferManager {
    pub fn new() -> Self {
        let (progress_tx, progress_rx) = watch::channel(None);
        let config = TransferConfig::default();
        let worker_pool = WorkerPool::new(config.max_workers_global);

        Self {
            jobs: Arc::new(RwLock::new(HashMap::new())),
            progress_tx: Arc::new(progress_tx),
            progress_rx,
            retry_policy: Arc::new(RwLock::new(RetryPolicy::default())),
            conflict_policy: Arc::new(RwLock::new(ConflictPolicy::default())),
            throttler: Arc::new(BandwidthThrottler::global()),
            throttle_config: Arc::new(RwLock::new(ThrottleConfig::default())),
            connection_throttles: Arc::new(RwLock::new(HashMap::new())),
            config: Arc::new(RwLock::new(config)),
            worker_pool: Arc::new(worker_pool),
            journal: Arc::new(RwLock::new(None)),
            controls: Arc::new(RwLock::new(HashMap::new())),
            executors: Arc::new(Mutex::new(HashSet::new())),
            history: Arc::new(RwLock::new(None)),
            terminal_hooks: Arc::new(std::sync::RwLock::new(Vec::new())),
            resolver: Arc::new(std::sync::RwLock::new(None)),
            moves: Arc::new(Mutex::new(MoveBook::default())),
            location_slots: Arc::new(std::sync::Mutex::new(HashMap::new())),
        }
    }

    /// Let jobs reach saved connections (`conn://` locations).
    pub fn set_remote_resolver(&self, resolver: Arc<dyn location::RemoteResolver>) {
        *self.resolver.write().unwrap_or_else(|e| e.into_inner()) = Some(resolver);
    }

    pub fn remote_resolver(&self) -> Option<Arc<dyn location::RemoteResolver>> {
        self.resolver.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Queue a job between two pane locations (local path or `conn://`),
    /// tagged with the connection it uses, and start it.
    pub async fn enqueue_location_job(&self, source: &str, dest: &str, total_bytes: u64) -> Result<TransferJob, AppError> {
        let connection_id = location::Location::parse(dest)?.connection_id().or(location::Location::parse(source)?.connection_id());
        let job = self.enqueue(source, dest, total_bytes).await?;
        let job = {
            let mut map = self.jobs.write().await;
            match map.get_mut(&job.id) {
                Some(j) => {
                    j.connection_id = connection_id;
                    j.clone()
                }
                None => job,
            }
        };
        Ok(job)
    }

    /// Make `jobs` (job id, source it copies) one move: each source is
    /// deleted when its job completes, then `source_dirs` (deepest first)
    /// once all did.
    pub async fn register_move(&self, jobs: Vec<(Uuid, String)>, source_dirs: Vec<String>) {
        let group = Uuid::new_v4();
        let mut book = self.moves.lock().await;
        for (job, _) in &jobs {
            book.by_job.insert(*job, group);
        }
        book.groups.insert(group, location::MoveGroup { pending: jobs.into_iter().collect(), source_dirs, incomplete: false });
    }

    /// The moves not finished yet (saved with the queue at exit).
    pub async fn snapshot_moves(&self) -> Vec<location::MoveGroup> {
        self.moves.lock().await.groups.values().cloned().collect()
    }

    /// Moves saved by the last session (after [`Self::restore_jobs`]): each
    /// job still in the queue finishes its move. A job that is gone makes
    /// its move incomplete, so the originals are kept.
    pub async fn restore_moves(&self, groups: Vec<location::MoveGroup>) {
        let jobs = self.jobs.read().await;
        let mut book = self.moves.lock().await;
        for mut group in groups {
            let before = group.pending.len();
            group.pending.retain(|id, _| jobs.contains_key(id));
            if group.pending.len() < before {
                group.incomplete = true;
            }
            if group.pending.is_empty() {
                continue;
            }
            let gid = Uuid::new_v4();
            for job in group.pending.keys() {
                book.by_job.insert(*job, gid);
            }
            book.groups.insert(gid, group);
        }
    }

    /// After a location job ended: finish its part of a move.
    async fn settle_move(&self, job_id: Uuid, status: TransferStatus) {
        let resolver = self.remote_resolver().unwrap_or_else(|| Arc::new(location::LocalOnlyResolver));
        // A failed job with no retries left will not complete: release it
        // like a cancelled one (the move keeps its source folders), so the
        // group does not wait for it for the rest of the session.
        let given_up = status == TransferStatus::Cancelled || (status == TransferStatus::Failed && !self.can_still_retry(job_id).await);
        let (source, cleanup) = {
            let mut book = self.moves.lock().await;
            let Some(gid) = book.by_job.get(&job_id).copied() else { return };
            let Some(group) = book.groups.get_mut(&gid) else { return };
            let source = match status {
                TransferStatus::Completed => group.pending.remove(&job_id),
                _ if given_up => {
                    group.pending.remove(&job_id);
                    group.incomplete = true;
                    None
                }
                // A failed job with retries left stays pending: a retry
                // that succeeds still completes the move.
                _ => return,
            };
            if source.is_some() || given_up {
                book.by_job.remove(&job_id);
            }
            let done = book.groups.get(&gid).map(|g| g.pending.is_empty()).unwrap_or(false);
            let cleanup = if done { book.groups.remove(&gid).filter(|g| !g.incomplete).map(|g| g.source_dirs) } else { None };
            (source, cleanup)
        };
        if let Some(src) = source {
            match location::Location::parse(&src) {
                Ok(loc) => {
                    if let Err(e) = location::remove_source(&loc, resolver.as_ref()).await {
                        let _ = self.note_job(job_id, &format!("Copied; the original was kept: {e}")).await;
                    }
                }
                Err(e) => tracing::warn!("Move source {src}: {e}"),
            }
        }
        for dir in cleanup.unwrap_or_default() {
            if let Ok(loc) = location::Location::parse(&dir) {
                if let Err(e) = location::remove_empty_dir(&loc, resolver.as_ref()).await {
                    tracing::info!("Moved folder kept: {e}");
                }
            }
        }
    }

    /// Whether failed job `job_id` may still be retried (see
    /// [`Self::increment_retry`]).
    async fn can_still_retry(&self, job_id: Uuid) -> bool {
        let max = self.retry_policy.read().await.max_retries;
        self.jobs.read().await.get(&job_id).is_some_and(|j| j.retry_count < max)
    }

    /// Attach a note to a finished job (shown with it in the queue).
    async fn note_job(&self, job_id: Uuid, note: &str) -> Result<(), AppError> {
        if let Some(j) = self.jobs.write().await.get_mut(&job_id) {
            j.error_message = Some(note.to_string());
        }
        Ok(())
    }

    /// Listen for jobs that complete or fail.
    pub fn add_terminal_hook(&self, hook: TerminalHook) {
        self.terminal_hooks.write().unwrap_or_else(|e| e.into_inner()).push(hook);
    }

    /// Attach the history sink. Called once from app init, right after the
    /// journal — the DB pool exists by then in both init paths.
    pub async fn set_history(&self, history: TransferHistory) {
        *self.history.write().await = Some(history);
    }

    /// Get the pause/cancel control for a job, creating it if needed.
    pub async fn control(&self, job_id: Uuid) -> Arc<JobControl> {
        self.controls
            .write()
            .await
            .entry(job_id)
            .or_insert_with(|| Arc::new(JobControl::default()))
            .clone()
    }

    /// Spawn the executor task for a queued job unless one is already alive.
    /// Called by the enqueue command and by resume (a paused-before-start job
    /// has no executor left, so resume must start one).
    pub async fn spawn_runner(&self, job_id: Uuid) {
        {
            let mut set = self.executors.lock().await;
            if !set.insert(job_id) {
                return;
            }
        }
        let runner = self.clone();
        let remote = self
            .jobs
            .read()
            .await
            .get(&job_id)
            .map(|j| j.source_path.starts_with(location::CONN_SCHEME) || j.dest_path.starts_with(location::CONN_SCHEME))
            .unwrap_or(false);
        tokio::spawn(async move {
            if remote {
                runner.run_location_job(job_id).await;
            } else {
                runner.run_local_job(job_id).await;
            }
            runner.executors.lock().await.remove(&job_id);
        });
    }

    /// Execute a queued job to or from a saved connection (see
    /// [`location`]), record the outcome, and finish its part of a move.
    pub async fn run_location_job(&self, job_id: Uuid) {
        let started_at = Utc::now();
        let started = std::time::Instant::now();
        if let Err(message) = self.run_location_job_inner(job_id).await {
            if !self.control(job_id).await.is_cancelled() {
                let _ = self.fail_job(job_id, &message).await;
            }
        }
        self.record_history(job_id, started_at, started.elapsed()).await;
        let status = self.jobs.read().await.get(&job_id).map(|j| j.status);
        if let Some(status) = status {
            self.settle_move(job_id, status).await;
        }
    }

    /// Run a location job: it stays Queued until it has a transfer slot on
    /// every connection it uses, then transfers its file. Pausing or
    /// cancelling stops the file at once (what it had written is removed);
    /// a paused job waits here and starts its file over when resumed.
    async fn run_location_job_inner(&self, job_id: Uuid) -> Result<(), String> {
        let control = self.control(job_id).await;
        loop {
            control.wait_if_paused().await;
            let (source, dest, total) = {
                let map = self.jobs.read().await;
                let job = map.get(&job_id).ok_or_else(|| "Transfer job not found".to_string())?;
                if job.status != TransferStatus::Queued {
                    return Ok(());
                }
                (job.source_path.clone(), job.dest_path.clone(), job.total_bytes)
            };
            if control.is_cancelled() {
                return Ok(());
            }
            let src = location::Location::parse(&source).map_err(|e| e.to_string())?;
            let dst = location::Location::parse(&dest).map_err(|e| e.to_string())?;
            let connections: Vec<Uuid> = [src.connection_id(), dst.connection_id()].into_iter().flatten().collect();
            let _slots = tokio::select! {
                biased;
                _ = control.stopped() => continue,
                slots = self.location_slots(&connections) => slots?,
            };
            {
                let mut map = self.jobs.write().await;
                let job = map.get_mut(&job_id).ok_or_else(|| "Transfer job not found".to_string())?;
                if job.status != TransferStatus::Queued {
                    continue;
                }
                job.status = TransferStatus::Active;
                job.updated_at = Utc::now();
            }
            let resolver = self.remote_resolver().ok_or_else(|| "Connections are not available yet; try again in a moment.".to_string())?;
            let started = std::time::Instant::now();
            let Some(bytes) = location::transfer_file_until(job_id, &src, &dst, resolver.as_ref(), &control).await.map_err(|e| e.to_string())? else {
                // Paused (wait, then start over) or cancelled (status set).
                continue;
            };
            if control.is_cancelled() {
                return Ok(());
            }
            // A server-side copy reports no byte count: the listed size moved.
            let bytes = if bytes == 0 { total } else { bytes };
            {
                let mut map = self.jobs.write().await;
                if let Some(job) = map.get_mut(&job_id) {
                    job.total_bytes = bytes;
                }
            }
            let secs = started.elapsed().as_secs_f64();
            let speed = if secs > 0.0 { (bytes as f64 / secs) as u64 } else { 0 };
            let _ = self.update_progress(job_id, bytes, speed).await;
            return self.complete_job(job_id).await.map_err(|e| e.to_string());
        }
    }

    /// One transfer slot on each of `connections`, waiting (in queue order)
    /// for any that are all taken. Taken in id order, so two jobs relaying
    /// between the same connections never each hold one the other needs.
    async fn location_slots(&self, connections: &[Uuid]) -> Result<Vec<OwnedSemaphorePermit>, String> {
        let limit = self.config().await.max_location_jobs_per_connection.max(1);
        let mut ids = connections.to_vec();
        ids.sort();
        ids.dedup();
        let mut permits = Vec::with_capacity(ids.len());
        for id in ids {
            let semaphore = {
                let mut slots = self.location_slots.lock().unwrap_or_else(|e| e.into_inner());
                let entry = slots.entry(id).or_insert_with(|| (limit, Arc::new(Semaphore::new(limit as usize))));
                // A changed limit applies to jobs that start from now on.
                if entry.0 != limit {
                    *entry = (limit, Arc::new(Semaphore::new(limit as usize)));
                }
                entry.1.clone()
            };
            permits.push(semaphore.acquire_owned().await.map_err(|e| format!("Transfer slots unavailable: {e}"))?);
        }
        Ok(permits)
    }

    /// Execute a queued local-file job through the three-layer pipeline
    /// (chunked copy, checksum verification, journal) and record the outcome.
    ///
    /// Remote endpoints are not handled here; they go through the connector
    /// commands. Existing destinations are never overwritten: such jobs fail
    /// with an explanation instead.
    pub async fn run_local_job(&self, job_id: Uuid) {
        let started_at = Utc::now();
        let started = std::time::Instant::now();
        if let Err(message) = self.run_local_job_inner(job_id).await {
            // A cancelled job already has its final status — don't overwrite it.
            if !self.control(job_id).await.is_cancelled() {
                if let Some(journal) = self.try_journal().await {
                    let _ = journal.fail_job(&job_id.to_string(), &message).await;
                }
                let _ = self.fail_job(job_id, &message).await;
            }
        }
        let status = self.jobs.read().await.get(&job_id).map(|j| j.status);
        if let Some(status) = status {
            self.settle_move(job_id, status).await;
        }
        self.record_history(job_id, started_at, started.elapsed()).await;
    }

    /// Write a terminal-state job to transfer history. Completed, failed and
    /// cancelled executions all belong in the audit trail; anything still
    /// mid-flight (queued/active/paused — possible when a runner exits early
    /// on a job that was never really started) is skipped.
    async fn record_history(
        &self,
        job_id: Uuid,
        started_at: chrono::DateTime<Utc>,
        elapsed: std::time::Duration,
    ) {
        let Some(history) = self.history.read().await.clone() else {
            return;
        };
        let Some(job) = self.jobs.read().await.get(&job_id).cloned() else {
            return;
        };
        if !matches!(
            job.status,
            TransferStatus::Completed | TransferStatus::Failed | TransferStatus::Cancelled
        ) {
            return;
        }
        let checksum_match = match (&job.source_checksum, &job.dest_checksum) {
            (Some(src), Some(dst)) => Some(src == dst),
            _ => None,
        };
        let _ = history
            .record_transfer(
                &job,
                started_at,
                Some(elapsed.as_millis() as u64),
                job.verify_checksum,
                checksum_match,
                None,
            )
            .await;
    }

    async fn run_local_job_inner(&self, job_id: Uuid) -> Result<(), String> {
        let control = self.control(job_id).await;
        let (source, dest, retrying) = {
            let mut map = self.jobs.write().await;
            let job = map.get_mut(&job_id).ok_or_else(|| "Transfer job not found".to_string())?;
            if job.status != TransferStatus::Queued {
                return Ok(());
            }
            job.status = TransferStatus::Active;
            job.updated_at = Utc::now();
            (job.source_path.clone(), job.dest_path.clone(), job.retry_count > 0)
        };
        if control.is_cancelled() {
            return Ok(());
        }

        let meta = tokio::fs::metadata(&source)
            .await
            .map_err(|e| format!("Cannot read source {source}: {e}. For remote servers use the Connections panel."))?;
        if !meta.is_file() {
            return Err(format!("{source} is a folder; the queue transfers single files."));
        }
        // The queue runner is strictly local→local. A remote-looking
        // destination (sftp://, webdav://, …) used to fall through to
        // create_dir_all and would even materialise a literal "sftp:"
        // directory on disk. Remote transfers go through the connector
        // commands, so reject these up front.
        if dest.contains("://") {
            return Err(format!(
                "{dest} is a remote destination; the queue only transfers to local paths. Use the Connections panel."
            ));
        }
        let size = meta.len();

        // A destination that is (or ends like) a directory receives the source's file name.
        let dest_is_dir = dest.ends_with('/') || tokio::fs::metadata(&dest).await.map(|m| m.is_dir()).unwrap_or(false);
        let dest_file = if dest_is_dir {
            let name = std::path::Path::new(&source)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .ok_or_else(|| "Source has no file name".to_string())?;
            format!("{}/{}", dest.trim_end_matches('/'), name)
        } else {
            dest.clone()
        };
        if tokio::fs::metadata(&dest_file).await.is_ok() {
            return Err(format!("{dest_file} already exists; it was not overwritten."));
        }
        if let Some(parent) = std::path::Path::new(&dest_file).parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("Cannot create destination folder: {e}"))?;
        }

        {
            let mut map = self.jobs.write().await;
            if let Some(job) = map.get_mut(&job_id) {
                job.total_bytes = size;
                job.dest_path = dest_file.clone();
            }
        }

        let journal = self
            .try_journal()
            .await
            .ok_or_else(|| "Transfer journal is not ready yet; try again in a moment.".to_string())?;
        if retrying {
            // Retry starts this attempt from scratch; crash recovery has its
            // own resume path that retains the verified chunk bitmap.
            journal.delete_job(&job_id.to_string()).await.map_err(|e| e.to_string())?;
        }
        let config = self.config().await;
        let tier = config.default_verify_tier;
        // Consume progress in order. The UI must see bytes while chunks are
        // copied, and no late update may race with the terminal state.
        let (progress_tx, mut progress_rx) = tokio::sync::mpsc::unbounded_channel::<u64>();
        let progress_manager = self.clone();
        let progress_started = std::time::Instant::now();
        let progress_task = tokio::spawn(async move {
            while let Some(bytes) = progress_rx.recv().await {
                let elapsed = progress_started.elapsed().as_secs_f64();
                let speed = (bytes as f64 / elapsed.max(0.001)) as u64;
                let _ = progress_manager.update_progress(job_id, bytes, speed).await;
            }
        });
        let on_progress: pipeline::ProgressCallback = Box::new(move |_, bytes, _| {
            let _ = progress_tx.send(bytes);
        });
        let result = pipeline::execute_file_transfer(
            &source,
            &dest_file,
            size,
            tier,
            &config,
            &journal,
            self.worker_pool(),
            &job_id.to_string(),
            Some(&on_progress),
            Some(control),
        )
        .await;
        drop(on_progress);
        let _ = progress_task.await;
        let result = result.map_err(|e| e.to_string())?;

        let _ = self.update_progress(job_id, result.file_size, result.speed_bps).await;
        // Persist the pipeline's verified hashes on the job so history can
        // report whether source and destination actually matched.
        let _ = self
            .set_job_checksums(
                job_id,
                Some(result.source_hash),
                Some(result.dest_hash),
            )
            .await;
        self.complete_job(job_id).await.map_err(|e| e.to_string())
    }

    /// Show work another engine runs — a connector upload or download for a
    /// folder comparison — as an active job in the queue, so it has the same
    /// progress row and history entry as engine copies. The queue runner
    /// never executes it (remote endpoints are labelled `protocol://…`, which
    /// it refuses); the caller ends it with [`TransferManager::finish_external`].
    pub async fn track_external(&self, source: &str, dest: &str, total_bytes: u64, connection_id: Option<Uuid>) -> Result<TransferJob, AppError> {
        let job = self.enqueue(source, dest, total_bytes).await?;
        let mut map = self.jobs.write().await;
        let job = map.get_mut(&job.id).ok_or_else(|| AppError::internal("Tracked transfer vanished"))?;
        job.status = TransferStatus::Active;
        job.external = true;
        job.connection_id = connection_id;
        // Connectors verify their own uploads; the engine computed no checksums.
        job.verify_checksum = false;
        job.updated_at = Utc::now();
        Ok(job.clone())
    }

    /// End a job started with [`TransferManager::track_external`]: completed
    /// with the bytes moved, or failed with the error (a job cancelled from
    /// the queue stays cancelled). Recorded in history.
    pub async fn finish_external(&self, job_id: Uuid, outcome: Result<u64, String>, started_at: chrono::DateTime<Utc>, elapsed: std::time::Duration) {
        let cancelled = self.jobs.read().await.get(&job_id).is_some_and(|j| j.status == TransferStatus::Cancelled);
        let _ = match outcome {
            _ if cancelled => Ok(()),
            Ok(bytes) => {
                if let Some(job) = self.jobs.write().await.get_mut(&job_id) {
                    job.total_bytes = bytes.max(job.total_bytes);
                }
                self.complete_job(job_id).await
            }
            Err(e) => self.fail_job(job_id, &e).await,
        };
        self.record_history(job_id, started_at, elapsed).await;
    }

    /// Initialize the journal backend. Must be called after DB is available.
    pub async fn init_journal(&self, pool: DbPool) {
        let journal = TransferJournal::new(pool);
        let mut j = self.journal.write().await;
        *j = Some(journal);
    }

    /// Get the journal (panics if not initialized).
    pub async fn journal(&self) -> TransferJournal {
        self.journal
            .read()
            .await
            .clone()
            .expect("TransferJournal not initialized. Call init_journal() first.")
    }

    /// Try to get the journal (returns None if not initialized).
    pub async fn try_journal(&self) -> Option<TransferJournal> {
        self.journal.read().await.clone()
    }

    /// Get the worker pool.
    pub fn worker_pool(&self) -> &WorkerPool {
        &self.worker_pool
    }

    /// Get the transfer configuration.
    pub async fn config(&self) -> TransferConfig {
        self.config.read().await.clone()
    }

    /// Update the transfer configuration.
    pub async fn set_config(&self, config: TransferConfig) {
        let mut c = self.config.write().await;
        *c = config;
    }

    /// Set the default verification tier.
    pub async fn set_verify_tier(&self, tier: VerifyTier) {
        let mut c = self.config.write().await;
        c.default_verify_tier = tier;
    }

    /// Get the default verification tier.
    pub async fn verify_tier(&self) -> VerifyTier {
        self.config.read().await.default_verify_tier
    }

    // ── Crash Recovery ──

    /// Recover active transfers from the journal on startup.
    /// Returns the number of transfers queued for resume.
    pub async fn recover_from_journal(&self) -> Result<u32, AppError> {
        let journal = match self.try_journal().await {
            Some(j) => j,
            None => {
                tracing::debug!("No journal available, skipping recovery");
                return Ok(0);
            }
        };

        let recoverable = journal::recover_active_jobs(&journal).await?;
        let count = recoverable.len() as u32;

        for job in &recoverable {
            tracing::info!(
                "Found recoverable transfer: {} ({}/{} chunks done)",
                job.job.job_id,
                job.verified_count,
                job.total_chunks
            );
        }

        Ok(count)
    }

    // ── Backward-Compatible Job Management ──

    /// Restore jobs from persistent storage (called at startup).
    pub async fn restore_jobs(&self, jobs: Vec<TransferJob>) {
        let mut map = self.jobs.write().await;
        for job in jobs {
            map.insert(job.id, job);
        }
    }

    /// Drop failed jobs from memory (their stored rows were pruned).
    /// Anything that is not failed any more is left alone.
    pub async fn forget_failed(&self, ids: &[Uuid]) {
        let mut map = self.jobs.write().await;
        for id in ids {
            if map.get(id).is_some_and(|j| j.status == TransferStatus::Failed) {
                map.remove(id);
            }
        }
    }

    /// Get a snapshot of all jobs for persistence.
    pub async fn snapshot_jobs(&self) -> Vec<TransferJob> {
        let map = self.jobs.read().await;
        map.values().cloned().collect()
    }

    /// Subscribe to progress updates.
    pub fn subscribe_progress(&self) -> watch::Receiver<Option<TransferProgress>> {
        self.progress_rx.clone()
    }

    /// Update progress for a specific job and broadcast to subscribers.
    pub async fn update_progress(
        &self,
        job_id: Uuid,
        transferred_bytes: u64,
        speed_bps: u64,
    ) -> Result<(), AppError> {
        let mut map = self.jobs.write().await;
        let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
            message: format!("Transfer job {job_id} not found."),
            advice: "The transfer may have already completed or been removed.".to_string(),
        })?;

        job.transferred_bytes = transferred_bytes;
        job.speed_bps = speed_bps;
        job.updated_at = Utc::now();

        if speed_bps > 0 && job.total_bytes > transferred_bytes {
            let remaining = job.total_bytes - transferred_bytes;
            job.eta_seconds = Some(remaining / speed_bps);
        } else {
            job.eta_seconds = None;
        }

        let progress = TransferProgress {
            job_id,
            transferred_bytes,
            total_bytes: job.total_bytes,
            speed_bps,
            eta_seconds: job.eta_seconds,
            status: job.status,
            error_message: job.error_message.clone(),
        };
        let _ = self.progress_tx.send(Some(progress));
        Ok(())
    }

    /// Mark a job as completed.
    pub async fn complete_job(&self, job_id: Uuid) -> Result<(), AppError> {
        let mut map = self.jobs.write().await;
        let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
            message: format!("Transfer job {job_id} not found."),
            advice: "The transfer may have already completed or been removed.".to_string(),
        })?;
        job.status = TransferStatus::Completed;
        job.transferred_bytes = job.total_bytes;
        job.updated_at = Utc::now();
        job.speed_bps = 0;
        job.eta_seconds = None;

        let progress = TransferProgress {
            job_id,
            transferred_bytes: job.total_bytes,
            total_bytes: job.total_bytes,
            speed_bps: 0,
            eta_seconds: None,
            status: TransferStatus::Completed,
            error_message: None,
        };
        let _ = self.progress_tx.send(Some(progress));
        let done = job.clone();
        drop(map);
        self.announce(&done);
        Ok(())
    }

    /// Tell the terminal hooks (desktop notifications) a job ended.
    fn announce(&self, job: &TransferJob) {
        for hook in self.terminal_hooks.read().unwrap_or_else(|e| e.into_inner()).iter() {
            hook(job);
        }
    }

    /// Mark a job as failed.
    pub async fn fail_job(&self, job_id: Uuid, error: &str) -> Result<(), AppError> {
        let mut map = self.jobs.write().await;
        let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
            message: format!("Transfer job {job_id} not found."),
            advice: "The transfer may have already completed or been removed.".to_string(),
        })?;
        job.status = TransferStatus::Failed;
        job.error_message = Some(error.to_string());
        job.updated_at = Utc::now();
        job.speed_bps = 0;
        job.eta_seconds = None;

        let progress = TransferProgress {
            job_id,
            transferred_bytes: job.transferred_bytes,
            total_bytes: job.total_bytes,
            speed_bps: 0,
            eta_seconds: None,
            status: TransferStatus::Failed,
            error_message: Some(error.to_string()),
        };
        let _ = self.progress_tx.send(Some(progress));
        let done = job.clone();
        drop(map);
        self.announce(&done);
        Ok(())
    }

    /// Set priority of a transfer job.
    pub async fn set_priority(
        &self,
        job_id: Uuid,
        priority: TransferPriority,
    ) -> Result<(), AppError> {
        let mut map = self.jobs.write().await;
        let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
            message: format!("Transfer job {job_id} not found."),
            advice: "The transfer may have already completed or been removed.".to_string(),
        })?;
        job.priority = priority;
        job.updated_at = Utc::now();
        Ok(())
    }

    /// Reorder a job in the queue.
    pub async fn reorder_job(&self, job_id: Uuid, new_sort_order: i32) -> Result<(), AppError> {
        let mut map = self.jobs.write().await;
        let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
            message: format!("Transfer job {job_id} not found."),
            advice: "The transfer may have already completed or been removed.".to_string(),
        })?;
        job.sort_order = new_sort_order;
        job.updated_at = Utc::now();
        Ok(())
    }

    // ── Throttling ──

    pub async fn set_global_throttle(&self, bytes_per_sec: u64) {
        let mut config = self.throttle_config.write().await;
        config.global_limit_bps = bytes_per_sec;
        self.throttler.set_limit(bytes_per_sec);
    }

    pub async fn set_connection_throttle(&self, connection_id: Uuid, bytes_per_sec: u64) {
        let mut throttles = self.connection_throttles.write().await;
        if bytes_per_sec == 0 {
            throttles.remove(&connection_id);
        } else {
            throttles.insert(connection_id, bytes_per_sec);
        }
        let mut config = self.throttle_config.write().await;
        config.per_connection_limit_bps = bytes_per_sec;
    }

    pub fn throttler(&self) -> &BandwidthThrottler {
        &self.throttler
    }

    pub async fn effective_throttle(&self, connection_id: Option<Uuid>) -> u64 {
        let config = self.throttle_config.read().await;
        let global = config.global_limit_bps;
        let per_conn = if let Some(conn_id) = connection_id {
            let throttles = self.connection_throttles.read().await;
            throttles.get(&conn_id).copied().unwrap_or(0)
        } else {
            0
        };
        match (global, per_conn) {
            (0, 0) => 0,
            (0, c) => c,
            (g, 0) => g,
            (g, c) => g.min(c),
        }
    }

    // ── Retry Policy ──

    pub async fn set_retry_policy(&self, policy: RetryPolicy) {
        let mut p = self.retry_policy.write().await;
        *p = policy;
    }

    pub async fn retry_policy(&self) -> RetryPolicy {
        self.retry_policy.read().await.clone()
    }

    pub async fn set_conflict_policy(&self, policy: ConflictPolicy) {
        let mut p = self.conflict_policy.write().await;
        *p = policy;
    }

    pub async fn conflict_policy(&self) -> ConflictPolicy {
        *self.conflict_policy.read().await
    }

    // Both retry paths hold the jobs write lock for the entire transition.
    fn requeue_failed(job: &mut TransferJob, max_retries: u32) -> bool {
        if job.external || job.status != TransferStatus::Failed || job.retry_count >= max_retries {
            return false;
        }
        job.retry_count += 1;
        job.status = TransferStatus::Queued;
        job.error_message = None;
        job.transferred_bytes = 0;
        job.speed_bps = 0;
        job.eta_seconds = None;
        job.source_checksum = None;
        job.dest_checksum = None;
        job.updated_at = Utc::now();
        true
    }

    pub async fn increment_retry(&self, job_id: Uuid) -> Result<bool, AppError> {
        let policy = self.retry_policy.read().await.clone();
        let mut map = self.jobs.write().await;
        let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
            message: format!("Transfer job {job_id} not found."),
            advice: "The transfer may have already completed or been removed.".to_string(),
        })?;
        if job.external {
            return Err(external_only("retried"));
        }
        if job.status != TransferStatus::Failed {
            return Err(AppError::Transfer {
                message: "This transfer is no longer failed.".into(),
                advice: "Check the latest status in the transfer queue.".into(),
            });
        }
        let can_retry = Self::requeue_failed(job, policy.max_retries);
        drop(map);
        if can_retry {
            // A cancelled/failed job's control may still carry stale flags.
            self.control(job_id).await.reset();
        }
        Ok(can_retry)
    }

    pub async fn get_backoff_duration(&self, job_id: Uuid) -> Result<std::time::Duration, AppError> {
        let policy = self.retry_policy.read().await.clone();
        let map = self.jobs.read().await;
        let job = map.get(&job_id).ok_or_else(|| AppError::Transfer {
            message: format!("Transfer job {job_id} not found."),
            advice: "The transfer may have already completed or been removed.".to_string(),
        })?;
        let idx = (job.retry_count as usize).saturating_sub(1);
        let secs = policy
            .backoff_seconds
            .get(idx)
            .copied()
            .unwrap_or(*policy.backoff_seconds.last().unwrap_or(&30));
        Ok(std::time::Duration::from_secs(secs))
    }

    /// Re-queue every failed job that still has retries left. Returns the
    /// re-queued job ids so the caller can spawn runners for them.
    pub async fn retry_all_failed(&self) -> Result<Vec<Uuid>, AppError> {
        let policy = self.retry_policy.read().await.clone();
        let mut map = self.jobs.write().await;
        let mut requeued = Vec::new();
        for job in map.values_mut() {
            if Self::requeue_failed(job, policy.max_retries) {
                requeued.push(job.id);
            }
        }
        drop(map);
        for id in &requeued {
            self.control(*id).await.reset();
        }
        Ok(requeued)
    }

    pub async fn list_failed_jobs(&self) -> Result<Vec<TransferJob>, AppError> {
        let map = self.jobs.read().await;
        let failed: Vec<TransferJob> = map
            .values()
            .filter(|j| j.status == TransferStatus::Failed)
            .cloned()
            .collect();
        Ok(failed)
    }

    pub async fn set_job_conflict_policy(
        &self,
        job_id: Uuid,
        policy: ConflictPolicy,
    ) -> Result<(), AppError> {
        let mut map = self.jobs.write().await;
        let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
            message: format!("Transfer job {job_id} not found."),
            advice: "The transfer may have already completed or been removed.".to_string(),
        })?;
        job.conflict_policy = Some(policy);
        job.updated_at = Utc::now();
        Ok(())
    }

    pub async fn set_job_checksums(
        &self,
        job_id: Uuid,
        source_checksum: Option<String>,
        dest_checksum: Option<String>,
    ) -> Result<(), AppError> {
        let mut map = self.jobs.write().await;
        let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
            message: format!("Transfer job {job_id} not found."),
            advice: "The transfer may have already completed or been removed.".to_string(),
        })?;
        job.source_checksum = source_checksum;
        job.dest_checksum = dest_checksum;
        job.updated_at = Utc::now();
        Ok(())
    }

    pub async fn throttle_config(&self) -> ThrottleConfig {
        self.throttle_config.read().await.clone()
    }

    // ── Legacy checksum settings (backward compat) ──

    pub async fn set_verify_checksums(&self, _verify: bool) {
        // In the new architecture, verification is always on.
        // The verify_tier controls the level.
        // This method is kept for backward compatibility.
    }

    pub async fn set_checksum_algorithm(&self, _algorithm: ChecksumAlgorithm) {
        // In the new architecture, xxHash3 and SHA-256 are used based on tier.
        // This method is kept for backward compatibility.
    }
}

impl Default for TransferManager {
    fn default() -> Self {
        Self::new()
    }
}

impl TransferOperations for TransferManager {
    fn enqueue(
        &self,
        source: &str,
        dest: &str,
        total_bytes: u64,
    ) -> BoxFuture<'_, Result<TransferJob, AppError>> {
        let source = source.to_string();
        let dest = dest.to_string();
        Box::pin(async move {
            let now = Utc::now();
            let map_read = self.jobs.read().await;
            let max_order = map_read
                .values()
                .map(|j| j.sort_order)
                .max()
                .unwrap_or(-1);
            drop(map_read);

            let config = self.config.read().await;

            let job = TransferJob {
                id: Uuid::new_v4(),
                source_path: source,
                dest_path: dest,
                total_bytes,
                transferred_bytes: 0,
                status: TransferStatus::Queued,
                priority: TransferPriority::Normal,
                sort_order: max_order + 1,
                created_at: now,
                updated_at: now,
                error_message: None,
                retry_count: 0,
                partial_checksum: None,
                conflict_policy: None,
                connection_id: None,
                verify_checksum: true, // Always verify in new architecture
                checksum_algorithm: Some(ChecksumAlgorithm::XxHash3),
                source_checksum: None,
                dest_checksum: None,
                speed_bps: 0,
                eta_seconds: None,
                external: false,
            };
            drop(config);

            let mut map = self.jobs.write().await;
            map.insert(job.id, job.clone());
            drop(map);
            // Create its control eagerly so pause/cancel before the executor
            // starts still land.
            let _ = self.control(job.id).await;
            tracing::info!("Transfer enqueued: {}", job.id);
            Ok(job)
        })
    }

    fn pause(&self, job_id: Uuid) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async move {
            let mut map = self.jobs.write().await;
            let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
                message: format!("Transfer job {job_id} not found."),
                advice: "The transfer may have already completed or been removed.".to_string(),
            })?;
            if job.external {
                return Err(external_only("paused"));
            }
            // Pausing a finished job must not corrupt its status.
            if !matches!(
                job.status,
                TransferStatus::Queued | TransferStatus::Active
            ) {
                return Ok(());
            }
            job.status = TransferStatus::Paused;
            job.updated_at = Utc::now();
            job.speed_bps = 0;
            job.eta_seconds = None;

            let progress = TransferProgress {
                job_id,
                transferred_bytes: job.transferred_bytes,
                total_bytes: job.total_bytes,
                speed_bps: 0,
                eta_seconds: None,
                status: TransferStatus::Paused,
                error_message: None,
            };
            drop(map);
            let _ = self.progress_tx.send(Some(progress));
            self.control(job_id).await.pause();
            Ok(())
        })
    }

    fn resume(&self, job_id: Uuid) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async move {
            {
                let mut map = self.jobs.write().await;
                let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
                    message: format!("Transfer job {job_id} not found."),
                    advice: "The transfer may have already completed or been removed.".to_string(),
                })?;
                if job.status != TransferStatus::Paused {
                    return Ok(());
                }
                job.status = TransferStatus::Queued;
                job.updated_at = Utc::now();
            }
            self.control(job_id).await.unpause();
            // A job paused before its executor started has no live runner, so
            // resume must spawn one. Mid-flight pauses keep theirs; the
            // executor-slot guard makes this a no-op then.
            self.spawn_runner(job_id).await;
            Ok(())
        })
    }

    fn cancel(&self, job_id: Uuid) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async move {
            let mut map = self.jobs.write().await;
            let job = map.get_mut(&job_id).ok_or_else(|| AppError::Transfer {
                message: format!("Transfer job {job_id} not found."),
                advice: "The transfer may have already completed or been removed.".to_string(),
            })?;
            // Cancelling a finished job must not corrupt its status.
            if matches!(
                job.status,
                TransferStatus::Completed | TransferStatus::Failed | TransferStatus::Cancelled
            ) {
                return Ok(());
            }
            job.status = TransferStatus::Cancelled;
            job.updated_at = Utc::now();
            job.speed_bps = 0;
            job.eta_seconds = None;

            let progress = TransferProgress {
                job_id,
                transferred_bytes: job.transferred_bytes,
                total_bytes: job.total_bytes,
                speed_bps: 0,
                eta_seconds: None,
                status: TransferStatus::Cancelled,
                error_message: None,
            };
            drop(map);
            let _ = self.progress_tx.send(Some(progress));
            // Signal the running executor: parked workers wake, in-flight
            // chunks stop at the next boundary.
            self.control(job_id).await.cancel();
            Ok(())
        })
    }

    fn list_jobs(&self) -> BoxFuture<'_, Result<Vec<TransferJob>, AppError>> {
        Box::pin(async move {
            let map = self.jobs.read().await;
            let mut jobs: Vec<TransferJob> = map.values().cloned().collect();
            jobs.sort_by(|a, b| {
                b.priority
                    .cmp(&a.priority)
                    .then_with(|| a.sort_order.cmp(&b.sort_order))
                    .then_with(|| a.created_at.cmp(&b.created_at))
            });
            Ok(jobs)
        })
    }

    fn get_job(&self, job_id: Uuid) -> BoxFuture<'_, Result<Option<TransferJob>, AppError>> {
        Box::pin(async move {
            let map = self.jobs.read().await;
            Ok(map.get(&job_id).cloned())
        })
    }
}

/// Why the queue refuses to pause or retry a job another engine runs.
fn external_only(what: &str) -> AppError {
    AppError::Transfer {
        message: format!("This transfer runs through a connection and cannot be {what} from the queue."),
        advice: "Cancel it here, or run the action again from where it started (for example the compare window).".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_enqueue_and_list() {
        let mgr = TransferManager::new();
        let job = mgr.enqueue("/src/file.txt", "/dst/file.txt", 1024).await.unwrap();
        assert_eq!(job.status, TransferStatus::Queued);
        assert_eq!(job.total_bytes, 1024);
        assert_eq!(job.priority, TransferPriority::Normal);
        assert_eq!(job.retry_count, 0);
        assert!(job.verify_checksum); // Always true in new arch

        let jobs = mgr.list_jobs().await.unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].id, job.id);
    }

    #[tokio::test]
    async fn test_pause_resume_cancel() {
        let mgr = TransferManager::new();
        let job = mgr.enqueue("/a", "/b", 100).await.unwrap();

        mgr.pause(job.id).await.unwrap();
        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Paused);

        mgr.resume(job.id).await.unwrap();
        // Resume now actually re-runs the job: it must have left Paused, and
        // may already be Active or Failed ("/a" does not exist).
        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert!(matches!(
            j.status,
            TransferStatus::Queued | TransferStatus::Active | TransferStatus::Failed
        ));

        // Cancel a job with no live executor — deterministic end state.
        let job2 = mgr.enqueue("/c", "/d", 10).await.unwrap();
        mgr.cancel(job2.id).await.unwrap();
        let j = mgr.get_job(job2.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Cancelled);
    }

    #[tokio::test]
    async fn test_pause_nonexistent() {
        let mgr = TransferManager::new();
        let result = mgr.pause(Uuid::new_v4()).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_restore_and_snapshot() {
        let mgr = TransferManager::new();
        let job = TransferJob {
            id: Uuid::new_v4(),
            source_path: "/a".to_string(),
            dest_path: "/b".to_string(),
            total_bytes: 500,
            transferred_bytes: 250,
            status: TransferStatus::Paused,
            priority: TransferPriority::Normal,
            sort_order: 0,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            error_message: None,
            retry_count: 0,
            partial_checksum: None,
            conflict_policy: None,
            connection_id: None,
            verify_checksum: false,
            checksum_algorithm: None,
            source_checksum: None,
            dest_checksum: None,
            speed_bps: 0,
            eta_seconds: None,
            external: false,
        };
        mgr.restore_jobs(vec![job.clone()]).await;

        let snapshot = mgr.snapshot_jobs().await;
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].id, job.id);
        assert_eq!(snapshot[0].transferred_bytes, 250);
    }

    #[tokio::test]
    async fn test_priority_ordering() {
        let mgr = TransferManager::new();
        let low = mgr.enqueue("/low", "/dst", 100).await.unwrap();
        let normal = mgr.enqueue("/normal", "/dst", 100).await.unwrap();
        let high = mgr.enqueue("/high", "/dst", 100).await.unwrap();

        mgr.set_priority(low.id, TransferPriority::Low).await.unwrap();
        mgr.set_priority(high.id, TransferPriority::High).await.unwrap();

        let jobs = mgr.list_jobs().await.unwrap();
        assert_eq!(jobs[0].id, high.id);
        assert_eq!(jobs[1].id, normal.id);
        assert_eq!(jobs[2].id, low.id);
    }

    #[tokio::test]
    async fn test_reorder_job() {
        let mgr = TransferManager::new();
        let _j1 = mgr.enqueue("/a", "/dst", 100).await.unwrap();
        let _j2 = mgr.enqueue("/b", "/dst", 100).await.unwrap();
        let j3 = mgr.enqueue("/c", "/dst", 100).await.unwrap();

        mgr.reorder_job(j3.id, -1).await.unwrap();

        let jobs = mgr.list_jobs().await.unwrap();
        assert_eq!(jobs[0].id, j3.id);
    }

    #[tokio::test]
    async fn test_progress_update() {
        let mgr = TransferManager::new();
        let job = mgr.enqueue("/src", "/dst", 1000).await.unwrap();

        mgr.update_progress(job.id, 500, 100).await.unwrap();

        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.transferred_bytes, 500);
        assert_eq!(j.speed_bps, 100);
        assert_eq!(j.eta_seconds, Some(5));
    }

    #[tokio::test]
    async fn test_complete_and_fail() {
        let mgr = TransferManager::new();
        let j1 = mgr.enqueue("/a", "/dst", 100).await.unwrap();
        let j2 = mgr.enqueue("/b", "/dst", 100).await.unwrap();

        mgr.complete_job(j1.id).await.unwrap();
        let j = mgr.get_job(j1.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Completed);
        assert_eq!(j.transferred_bytes, 100);

        mgr.fail_job(j2.id, "Network error").await.unwrap();
        let j = mgr.get_job(j2.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Failed);
        assert_eq!(j.error_message.as_deref(), Some("Network error"));
    }

    #[tokio::test]
    async fn transfer_review_stale_retry_preserves_job_and_budget() {
        let mgr = TransferManager::new();
        let job = mgr.enqueue("/src", "/dst", 1000).await.unwrap();
        mgr.fail_job(job.id, "error").await.unwrap();
        assert!(mgr.increment_retry(job.id).await.unwrap());
        assert!(mgr.increment_retry(job.id).await.is_err());
        mgr.complete_job(job.id).await.unwrap();
        assert!(mgr.increment_retry(job.id).await.is_err());
        let done = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(done.status, TransferStatus::Completed);
        assert_eq!(done.retry_count, 1);
    }

    #[tokio::test]
    async fn test_retry_with_backoff() {
        let mgr = TransferManager::new();
        let job = mgr.enqueue("/src", "/dst", 1000).await.unwrap();
        mgr.fail_job(job.id, "error").await.unwrap();

        let can_retry = mgr.increment_retry(job.id).await.unwrap();
        assert!(can_retry);
        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Queued);
        assert_eq!(j.retry_count, 1);

        let backoff = mgr.get_backoff_duration(job.id).await.unwrap();
        assert_eq!(backoff, std::time::Duration::from_secs(1));

        mgr.fail_job(job.id, "error2").await.unwrap();
        let can_retry = mgr.increment_retry(job.id).await.unwrap();
        assert!(can_retry);
        let backoff = mgr.get_backoff_duration(job.id).await.unwrap();
        assert_eq!(backoff, std::time::Duration::from_secs(5));

        mgr.fail_job(job.id, "error3").await.unwrap();
        let can_retry = mgr.increment_retry(job.id).await.unwrap();
        assert!(can_retry);
        let backoff = mgr.get_backoff_duration(job.id).await.unwrap();
        assert_eq!(backoff, std::time::Duration::from_secs(30));

        mgr.fail_job(job.id, "error4").await.unwrap();
        let can_retry = mgr.increment_retry(job.id).await.unwrap();
        assert!(!can_retry);
        assert_eq!(mgr.get_job(job.id).await.unwrap().unwrap().retry_count, 3);
    }

    #[tokio::test]
    async fn test_retry_all_failed() {
        let mgr = TransferManager::new();
        let j1 = mgr.enqueue("/a", "/dst", 100).await.unwrap();
        let j2 = mgr.enqueue("/b", "/dst", 100).await.unwrap();
        let _j3 = mgr.enqueue("/c", "/dst", 100).await.unwrap();

        mgr.fail_job(j1.id, "err").await.unwrap();
        mgr.fail_job(j2.id, "err").await.unwrap();

        let requeued = mgr.retry_all_failed().await.unwrap();
        assert_eq!(requeued.len(), 2);

        let failed = mgr.list_failed_jobs().await.unwrap();
        assert!(failed.is_empty());
    }

    #[tokio::test]
    async fn test_bandwidth_throttle() {
        let _rates = throttle::global_rates_test_lock().await;
        let mgr = TransferManager::new();
        let conn_id = Uuid::new_v4();

        assert_eq!(mgr.effective_throttle(None).await, 0);

        mgr.set_global_throttle(1_000_000).await;
        assert_eq!(mgr.effective_throttle(None).await, 1_000_000);

        mgr.set_global_throttle(0).await;
        mgr.set_connection_throttle(conn_id, 500_000).await;
        assert_eq!(mgr.effective_throttle(Some(conn_id)).await, 500_000);

        mgr.set_global_throttle(1_000_000).await;
        assert_eq!(mgr.effective_throttle(Some(conn_id)).await, 500_000);
        mgr.set_global_throttle(0).await;
    }

    #[tokio::test]
    async fn test_conflict_policy() {
        let mgr = TransferManager::new();
        let job = mgr.enqueue("/a", "/b", 100).await.unwrap();

        mgr.set_job_conflict_policy(job.id, ConflictPolicy::OverwriteAlways)
            .await
            .unwrap();

        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.conflict_policy, Some(ConflictPolicy::OverwriteAlways));
    }

    #[tokio::test]
    async fn test_concurrent_100_items() {
        let mgr = TransferManager::new();
        let mut handles = Vec::new();

        for i in 0..100 {
            let mgr_clone = mgr.clone();
            handles.push(tokio::spawn(async move {
                mgr_clone
                    .enqueue(&format!("/src/{i}"), &format!("/dst/{i}"), 1024)
                    .await
                    .unwrap()
            }));
        }

        for handle in handles {
            handle.await.unwrap();
        }

        let jobs = mgr.list_jobs().await.unwrap();
        assert_eq!(jobs.len(), 100);
    }

    #[tokio::test]
    async fn test_progress_subscription() {
        let mgr = TransferManager::new();
        let mut rx = mgr.subscribe_progress();
        let job = mgr.enqueue("/src", "/dst", 1000).await.unwrap();

        mgr.update_progress(job.id, 500, 100).await.unwrap();

        rx.changed().await.unwrap();
        let progress = rx.borrow().clone().unwrap();
        assert_eq!(progress.job_id, job.id);
        assert_eq!(progress.transferred_bytes, 500);
    }

    #[tokio::test]
    async fn test_config_management() {
        let mgr = TransferManager::new();

        let config = mgr.config().await;
        assert_eq!(config.default_verify_tier, VerifyTier::Fast);

        mgr.set_verify_tier(VerifyTier::Verified).await;
        let tier = mgr.verify_tier().await;
        assert_eq!(tier, VerifyTier::Verified);
    }

    #[tokio::test]
    async fn test_journal_initialization() {
        let mgr = TransferManager::new();

        // Before init, try_journal returns None
        assert!(mgr.try_journal().await.is_none());

        // Init with in-memory DB
        let pool = crate::storage::pool::DbPool::open_in_memory().unwrap();
        pool.execute(|conn| {
            crate::storage::migrations::run_migrations(conn)?;
            Ok(())
        })
        .await
        .unwrap();

        mgr.init_journal(pool).await;
        assert!(mgr.try_journal().await.is_some());
    }

    #[tokio::test]
    async fn test_recover_from_empty_journal() {
        let mgr = TransferManager::new();
        let pool = crate::storage::pool::DbPool::open_in_memory().unwrap();
        pool.execute(|conn| {
            crate::storage::migrations::run_migrations(conn)?;
            Ok(())
        })
        .await
        .unwrap();

        mgr.init_journal(pool).await;
        let count = mgr.recover_from_journal().await.unwrap();
        assert_eq!(count, 0);
    }

    async fn mgr_with_journal() -> TransferManager {
        let mgr = TransferManager::new();
        let pool = crate::storage::pool::DbPool::open_in_memory().unwrap();
        pool.execute(|conn| {
            crate::storage::migrations::run_migrations(conn)?;
            Ok(())
        })
        .await
        .unwrap();
        mgr.init_journal(pool).await;
        mgr
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_runner_reports_partial_bytes_before_completion() {
        let mgr = mgr_with_journal().await;
        let mut config = mgr.config().await;
        config.chunk_threshold = 1;
        config.chunk_size_override = Some(64 * 1024);
        mgr.set_config(config).await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("source.bin");
        let dst = dir.path().join("destination.bin");
        let data = vec![37; 8 * 1024 * 1024];
        std::fs::write(&src, &data).unwrap();
        let job = mgr
            .enqueue(
                src.to_str().unwrap(),
                dst.to_str().unwrap(),
                data.len() as u64,
            )
            .await
            .unwrap();
        let mut progress = mgr.subscribe_progress();
        mgr.spawn_runner(job.id).await;
        tokio::time::timeout(std::time::Duration::from_secs(20), async {
            loop {
                progress.changed().await.unwrap();
                let p = progress.borrow_and_update().clone().unwrap();
                if p.transferred_bytes > 0 && p.transferred_bytes < data.len() as u64 {
                    break;
                }
                assert_ne!(
                    p.status,
                    TransferStatus::Completed,
                    "No partial progress was published"
                );
            }
        })
        .await
        .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(20), async {
            while mgr.get_job(job.id).await.unwrap().unwrap().status != TransferStatus::Completed {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(std::fs::read(dst).unwrap(), data);
    }
    #[tokio::test]
    async fn default_single_chunk_copy_reports_live_bytes() {
        let mgr = mgr_with_journal().await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("source.bin");
        let dst = dir.path().join("destination.bin");
        let data = vec![19; 2 * 1024 * 1024];
        std::fs::write(&src, &data).unwrap();
        let job = mgr
            .enqueue(
                src.to_str().unwrap(),
                dst.to_str().unwrap(),
                data.len() as u64,
            )
            .await
            .unwrap();
        let mut progress = mgr.subscribe_progress();
        let rate = Arc::new(ufop_core::throttle::SharedRate::new());
        rate.set(2 * 1024 * 1024);
        let copy = throttle::TEST_TRANSFER_RATE.scope(rate, mgr.run_local_job(job.id));
        let observe = async {
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    progress.changed().await.unwrap();
                    let p = progress.borrow_and_update().clone().unwrap();
                    if p.transferred_bytes > 0 && p.transferred_bytes < data.len() as u64 {
                        break;
                    }
                    assert_ne!(
                        p.status,
                        TransferStatus::Completed,
                        "A single-chunk copy never published partial bytes"
                    );
                }
            })
            .await
            .unwrap();
        };
        tokio::join!(copy, observe);
        assert_eq!(
            mgr.get_job(job.id).await.unwrap().unwrap().status,
            TransferStatus::Completed
        );
        assert_eq!(std::fs::read(dst).unwrap(), data);
    }
    #[tokio::test]
    async fn cancellation_interrupts_a_throttled_block_wait() {
        let mgr = mgr_with_journal().await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("source.bin");
        let dst = dir.path().join("destination.bin");
        let data = vec![23; 1024 * 1024];
        std::fs::write(&src, &data).unwrap();
        let job = mgr
            .enqueue(
                src.to_str().unwrap(),
                dst.to_str().unwrap(),
                data.len() as u64,
            )
            .await
            .unwrap();
        let rate = Arc::new(ufop_core::throttle::SharedRate::new());
        rate.set(1); // Waiting for a whole block must not hold cancellation.
        let copy = throttle::TEST_TRANSFER_RATE.scope(rate, mgr.run_local_job(job.id));
        let cancel = async {
            let temp = chunk::temp_path_for(dst.to_str().unwrap());
            wait_until(|| std::path::Path::new(&temp).exists(), "temporary file").await;
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            mgr.cancel(job.id).await.unwrap();
        };
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(copy, cancel);
        })
        .await
        .expect("Cancellation waited for the bandwidth allocation");
        assert_eq!(
            mgr.get_job(job.id).await.unwrap().unwrap().status,
            TransferStatus::Cancelled
        );
        assert!(!dst.exists());
        assert!(!std::path::Path::new(&chunk::temp_path_for(dst.to_str().unwrap())).exists());
        assert_eq!(std::fs::read(src).unwrap(), data);
    }
    /// Regression: enqueue used to only record a Queued job that never ran.
    /// run_local_job must actually copy the bytes and mark the job Completed.
    #[tokio::test]
    async fn test_run_local_job_copies_file() {
        let mgr = mgr_with_journal().await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("payload.bin");
        let dst = dir.path().join("out").join("payload.bin");
        let bytes: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&src, &bytes).unwrap();

        let job = mgr
            .enqueue(src.to_str().unwrap(), dst.to_str().unwrap(), bytes.len() as u64)
            .await
            .unwrap();
        mgr.run_local_job(job.id).await;

        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Completed);
        assert_eq!(j.transferred_bytes, bytes.len() as u64);
        assert_eq!(std::fs::read(&dst).unwrap(), bytes);
    }

    /// Regression: `record_transfer` existed but had no callers, so the
    /// Transfer History panel could only ever render "No transfer history".
    /// A finished job must leave a history row, including the checksum
    /// verdict the pipeline already computed.
    #[tokio::test]
    async fn test_run_local_job_records_history() {
        let mgr = TransferManager::new();
        let pool = crate::storage::pool::DbPool::open_in_memory().unwrap();
        pool.execute(|conn| {
            crate::storage::migrations::run_migrations(conn)?;
            Ok(())
        })
        .await
        .unwrap();
        mgr.init_journal(pool.clone()).await;
        let history = TransferHistory::new(pool);
        mgr.set_history(history.clone()).await;

        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("a.bin");
        let dst = dir.path().join("b.bin");
        std::fs::write(&src, b"history me").unwrap();

        let job = mgr
            .enqueue(src.to_str().unwrap(), dst.to_str().unwrap(), 10)
            .await
            .unwrap();
        mgr.run_local_job(job.id).await;

        let records = history
            .search(crate::core::types::TransferHistoryFilter::default())
            .await
            .unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, job.id);
        assert_eq!(records[0].status, TransferStatus::Completed);
        assert_eq!(records[0].transferred_bytes, 10);
        assert_eq!(records[0].checksum_match, Some(true));
    }

    /// Regression: remote destinations must fail fast. Previously a
    /// `sftp://…` dest fell through to `create_dir_all`, materialising a
    /// literal `sftp:` directory on local disk and "succeeding" into a
    /// junk path.
    #[tokio::test]
    async fn test_run_local_job_rejects_remote_dest() {
        let mgr = mgr_with_journal().await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("a.bin");
        std::fs::write(&src, b"data").unwrap();

        let job = mgr
            .enqueue(src.to_str().unwrap(), "sftp://example.com/dir/a.bin", 4)
            .await
            .unwrap();
        mgr.run_local_job(job.id).await;

        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Failed);
        assert!(j
            .error_message
            .unwrap_or_default()
            .contains("remote destination"));
        assert!(!std::path::Path::new("sftp:").exists());
    }

    #[tokio::test]
    async fn test_run_local_job_directory_destination() {
        let mgr = mgr_with_journal().await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("report.txt");
        let dstdir = dir.path().join("inbox");
        std::fs::create_dir_all(&dstdir).unwrap();
        std::fs::write(&src, b"hello queue").unwrap();

        let job = mgr
            .enqueue(src.to_str().unwrap(), dstdir.to_str().unwrap(), 11)
            .await
            .unwrap();
        mgr.run_local_job(job.id).await;

        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Completed);
        assert_eq!(
            std::fs::read(dstdir.join("report.txt")).unwrap(),
            b"hello queue"
        );
    }

    #[tokio::test]
    async fn failed_local_writes_retry_with_a_fresh_journal_and_real_bytes() {
        for retry_all in [false, true] {
            use crate::core::traits::StorageOperations;
            let repo = crate::storage::Repository::open_in_memory().await.unwrap();
            let mgr = TransferManager::new();
            mgr.init_journal(repo.pool().clone()).await;
            retention::persist_terminal_states(&mgr, repo.clone());
            let dir = tempfile::tempdir().unwrap();
            let src = dir.path().join("source.bin");
            let dst = dir.path().join("destination.bin");
            let bytes = vec![71; 65_536];
            std::fs::write(&src, &bytes).unwrap();
            let partial = chunk::temp_path_for(dst.to_str().unwrap());
            // The journal is created before pre-allocation fails on this directory.
            std::fs::create_dir(&partial).unwrap();
            let job = mgr.enqueue(src.to_str().unwrap(), dst.to_str().unwrap(), bytes.len() as u64).await.unwrap();
            mgr.run_local_job(job.id).await;
            assert_eq!(mgr.get_job(job.id).await.unwrap().unwrap().status, TransferStatus::Failed);
            assert!(!dst.exists());
            // Observe the old failure on disk before retrying: this is the row
            // that used to survive a successful retry and resurrect on restart.
            for _ in 0..200 {
                if !StorageOperations::load_transfer_queue(&repo).await.unwrap().is_empty() { break; }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            assert_eq!(StorageOperations::load_transfer_queue(&repo).await.unwrap()[0].status, TransferStatus::Failed);

            std::fs::remove_dir(&partial).unwrap();
            if retry_all {
                assert_eq!(mgr.retry_all_failed().await.unwrap(), vec![job.id]);
            } else {
                assert!(mgr.increment_retry(job.id).await.unwrap());
            }
            mgr.run_local_job(job.id).await;
            let done = mgr.get_job(job.id).await.unwrap().unwrap();
            assert_eq!(done.status, TransferStatus::Completed, "{:?}", done.error_message);
            assert_eq!(done.source_checksum, done.dest_checksum);
            assert!(done.source_checksum.is_some());
            assert_eq!(std::fs::read(&dst).unwrap(), bytes);
            assert_eq!(std::fs::read(&src).unwrap(), bytes);
            let mut saved = None;
            for _ in 0..200 {
                let id = job.id.to_string();
                saved = repo.pool().execute(move |conn| {
                    Ok(conn.query_row("SELECT status, source_checksum, dest_checksum, error_message FROM transfer_history WHERE id = ?1", [&id], |r| Ok((r.get::<_, String>(0)?,r.get::<_, Option<String>>(1)?,r.get::<_, Option<String>>(2)?,r.get::<_, Option<String>>(3)?))).ok())
                }).await.unwrap();
                if saved.as_ref().is_some_and(|s| s.0 == "completed") { break; }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            let saved = saved.expect("terminal state persisted before shutdown");
            assert_eq!(saved.0, "completed");
            assert_eq!(saved.1, done.source_checksum);
            assert_eq!(saved.2, done.dest_checksum);
            assert_eq!(saved.3, None);
            let restarted = TransferManager::new();
            restarted.restore_jobs(StorageOperations::load_transfer_queue(&repo).await.unwrap()).await;
            assert!(restarted.get_job(job.id).await.unwrap().is_none(), "a completed retry must not return as a failed queued job");

        }
    }

    #[tokio::test]
    async fn test_run_local_job_never_overwrites() {
        let mgr = mgr_with_journal().await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("new.bin");
        let dst = dir.path().join("existing.bin");
        std::fs::write(&src, b"new data").unwrap();
        std::fs::write(&dst, b"original").unwrap();

        let job = mgr
            .enqueue(src.to_str().unwrap(), dst.to_str().unwrap(), 8)
            .await
            .unwrap();
        mgr.run_local_job(job.id).await;

        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Failed);
        assert!(j.error_message.unwrap().contains("already exists"));
        assert_eq!(std::fs::read(&dst).unwrap(), b"original");
    }

    #[tokio::test]
    async fn test_run_local_job_missing_source_fails() {
        let mgr = mgr_with_journal().await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("nope.bin");
        let dst = dir.path().join("out.bin");

        let job = mgr
            .enqueue(src.to_str().unwrap(), dst.to_str().unwrap(), 0)
            .await
            .unwrap();
        mgr.run_local_job(job.id).await;

        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Failed);
        assert!(j.error_message.unwrap().contains("Cannot read source"));
        assert!(!dst.exists());
    }

    async fn wait_until(mut f: impl FnMut() -> bool, what: &str) {
        for _ in 0..500 {
            if f() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {what}");
    }

    /// Pause must actually hold a running transfer at a chunk boundary, and
    /// resume must let the same executor finish — not strand the job.
    #[tokio::test]
    async fn test_run_local_job_pause_resume() {
        let mgr = mgr_with_journal().await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("paused.bin");
        let dst = dir.path().join("paused-out.bin");
        let bytes: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&src, &bytes).unwrap();

        let job = mgr
            .enqueue(src.to_str().unwrap(), dst.to_str().unwrap(), bytes.len() as u64)
            .await
            .unwrap();

        // Arm the flag before the executor starts so it parks deterministically
        // inside the pipeline (wait_if_paused at the chunk boundary).
        let control = mgr.control(job.id).await;
        control.pause();
        mgr.spawn_runner(job.id).await;

        let dst_str = dst.to_str().unwrap().to_string();
        let tmp = chunk::temp_path_for(&dst_str);
        // Wait until the transfer is genuinely in-flight (temp preallocated).
        wait_until(|| std::path::Path::new(&tmp).exists(), "temp file to appear").await;

        mgr.pause(job.id).await.unwrap();
        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Paused);

        mgr.resume(job.id).await.unwrap();

        // Wait for the state transition, allowing contention with the
        // full native suite's other filesystem and crypto work.
        tokio::time::timeout(std::time::Duration::from_secs(20), async {
            loop {
                let j = mgr.get_job(job.id).await.unwrap().unwrap();
                if j.status == TransferStatus::Completed {
                    assert_eq!(std::fs::read(&dst).unwrap(), bytes);
                    break;
                }
                assert_ne!(j.status, TransferStatus::Failed, "job failed: {:?}", j.error_message);
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        }).await.expect("job did not complete after resume");
    }

    /// Cancel must stop a running transfer, remove the partial temp file, and
    /// leave the destination untouched.
    #[tokio::test]
    async fn test_run_local_job_cancel_cleans_up() {
        let mgr = mgr_with_journal().await;
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("victim.bin");
        let dst = dir.path().join("victim-out.bin");
        std::fs::write(&src, vec![7u8; 2_000_000]).unwrap();

        let job = mgr
            .enqueue(src.to_str().unwrap(), dst.to_str().unwrap(), 2_000_000)
            .await
            .unwrap();

        // Park the executor mid-flight so cancel lands while temp exists.
        let control = mgr.control(job.id).await;
        control.pause();
        mgr.spawn_runner(job.id).await;

        let dst_str = dst.to_str().unwrap().to_string();
        let tmp = chunk::temp_path_for(&dst_str);
        wait_until(|| std::path::Path::new(&tmp).exists(), "temp file to appear").await;

        mgr.cancel(job.id).await.unwrap();

        // The executor wakes, aborts, removes the temp file and exits.
        wait_until(|| !std::path::Path::new(&tmp).exists(), "temp file to be removed").await;
        wait_until(
            || {
                let set = mgr.executors.try_lock().ok();
                set.map(|s| !s.contains(&job.id)).unwrap_or(false)
            },
            "executor to exit",
        )
        .await;

        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Cancelled);
        assert!(!dst.exists());
    }

    /// Regression: connector transfers shown in the queue offered Pause and
    /// Retry that did nothing, and a cancelled one turned "completed" once
    /// the connector finished.
    #[tokio::test]
    async fn tracked_external_jobs_refuse_pause_and_retry_and_stay_cancelled() {
        let mgr = TransferManager::new();
        let job = mgr.track_external("sftp://Server/a.txt", "/tmp/a.txt", 10, None).await.unwrap();
        assert!(job.external);
        assert!(mgr.pause(job.id).await.is_err(), "pausing a connector transfer is refused");
        assert_eq!(mgr.get_job(job.id).await.unwrap().unwrap().status, TransferStatus::Active);
        mgr.cancel(job.id).await.unwrap();
        mgr.finish_external(job.id, Ok(10), Utc::now(), std::time::Duration::ZERO).await;
        assert_eq!(mgr.get_job(job.id).await.unwrap().unwrap().status, TransferStatus::Cancelled);

        let failed = mgr.track_external("sftp://Server/b.txt", "/tmp/b.txt", 10, None).await.unwrap();
        mgr.finish_external(failed.id, Err("boom".into()), Utc::now(), std::time::Duration::ZERO).await;
        assert!(mgr.increment_retry(failed.id).await.is_err(), "the queue cannot re-run a connector transfer");
        assert!(mgr.retry_all_failed().await.unwrap().is_empty());
        assert_eq!(mgr.get_job(failed.id).await.unwrap().unwrap().status, TransferStatus::Failed);
    }

    /// Pane transfers to and from connections run through the queue: a move
    /// deletes each source once its copy completed, then the emptied folder.
    #[tokio::test]
    async fn location_jobs_copy_and_move_through_the_queue() {
        use location::tests::{MemConnector, MemResolver};
        let id = Uuid::new_v4();
        let conn = Arc::new(MemConnector::with(&[("/src/a.txt", "aaa")], &["/src", "/dst"]));
        let mgr = TransferManager::new();
        mgr.set_remote_resolver(Arc::new(MemResolver(HashMap::from([(id, conn.clone())]))));
        let local = tempfile::tempdir().unwrap();
        let up = local.path().join("up.txt");
        std::fs::write(&up, "local").unwrap();

        // Copy up: completed, connection recorded, the local file stays.
        let job = mgr.enqueue_location_job(up.to_str().unwrap(), &format!("conn://{id}/dst/up.txt"), 5).await.unwrap();
        assert_eq!(job.connection_id, Some(id));
        mgr.spawn_runner(job.id).await;
        wait_until(|| mgr.jobs.try_read().map(|m| m[&job.id].status == TransferStatus::Completed).unwrap_or(false), "upload").await;
        assert_eq!(conn.file("/dst/up.txt").as_deref(), Some("local"));
        assert!(up.exists());

        // Move down: the remote source and its emptied folder are removed.
        let down = local.path().join("a.txt");
        let job = mgr.enqueue_location_job(&format!("conn://{id}/src/a.txt"), down.to_str().unwrap(), 3).await.unwrap();
        mgr.register_move(vec![(job.id, format!("conn://{id}/src/a.txt"))], vec![format!("conn://{id}/src")]).await;
        mgr.spawn_runner(job.id).await;
        wait_until(|| conn.file("/src/a.txt").is_none() && !conn.dirs.lock().unwrap().contains("/src"), "move cleanup").await;
        assert_eq!(std::fs::read_to_string(&down).unwrap(), "aaa");

        // A failed job keeps the move's source (and reports why).
        let failing = Arc::new(MemConnector { fail_upload: true, ..MemConnector::default() });
        let id2 = Uuid::new_v4();
        mgr.set_remote_resolver(Arc::new(MemResolver(HashMap::from([(id2, failing)]))));
        let job = mgr.enqueue_location_job(down.to_str().unwrap(), &format!("conn://{id2}/x.txt"), 3).await.unwrap();
        mgr.register_move(vec![(job.id, down.to_string_lossy().to_string())], vec![]).await;
        mgr.spawn_runner(job.id).await;
        wait_until(|| mgr.jobs.try_read().map(|m| m[&job.id].status == TransferStatus::Failed).unwrap_or(false), "failure").await;
        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert!(j.error_message.unwrap_or_default().contains("upload refused"));
        assert!(down.exists(), "the source of a failed move is kept");
    }

    /// Regression (WS-Z2): moves were kept in memory only, so a move
    /// interrupted by quitting came back after the restart as a copy: the
    /// restored job completed and the original stayed. The move groups now
    /// go with the saved queue and come back with it.
    #[tokio::test]
    async fn an_interrupted_move_is_still_a_move_after_a_restart() {
        use location::tests::{MemConnector, MemResolver};
        let id = Uuid::new_v4();
        let conn = Arc::new(MemConnector::with(&[("/src/a.txt", "aaa")], &["/src"]));
        let local = tempfile::tempdir().unwrap();
        let down = local.path().join("a.txt");

        // First session: the move is queued, then the app quits.
        let before = TransferManager::new();
        let job = before.enqueue_location_job(&format!("conn://{id}/src/a.txt"), down.to_str().unwrap(), 3).await.unwrap();
        before.register_move(vec![(job.id, format!("conn://{id}/src/a.txt"))], vec![format!("conn://{id}/src")]).await;
        let saved_jobs = before.snapshot_jobs().await;
        let saved_moves = serde_json::to_string(&before.snapshot_moves().await).unwrap();

        // Next session: the queue and its moves come back.
        let after = TransferManager::new();
        after.set_remote_resolver(Arc::new(MemResolver(HashMap::from([(id, conn.clone())]))));
        after.restore_jobs(saved_jobs).await;
        after.restore_moves(serde_json::from_str(&saved_moves).unwrap()).await;
        after.spawn_runner(job.id).await;
        wait_until(|| conn.file("/src/a.txt").is_none(), "the original removed").await;
        assert_eq!(std::fs::read_to_string(&down).unwrap(), "aaa");
        assert!(after.snapshot_moves().await.is_empty(), "the finished move is forgotten");
    }

    /// A restored move whose job is no longer in the queue keeps its originals.
    #[tokio::test]
    async fn a_restored_move_without_its_jobs_keeps_the_originals() {
        let mgr = TransferManager::new();
        let gone = Uuid::new_v4();
        mgr.restore_moves(vec![location::MoveGroup { pending: HashMap::from([(gone, "/x/a.txt".to_string())]), source_dirs: vec!["/x".into()], incomplete: false }]).await;
        assert!(mgr.snapshot_moves().await.is_empty());
    }

    /// Regression: a failed job of a move stayed pending in its move group
    /// for the rest of the session unless it was retried, so the group (and
    /// its source-folder list) was never released. A failed job with retries
    /// left still waits; once they are used up it is released, and the move
    /// keeps every original.
    #[tokio::test]
    async fn a_move_releases_failed_jobs_once_their_retries_are_used_up() {
        use location::tests::{MemConnector, MemResolver};
        let id = Uuid::new_v4();
        let failing = Arc::new(MemConnector { fail_upload: true, ..MemConnector::default() });
        let mgr = TransferManager::new();
        mgr.set_remote_resolver(Arc::new(MemResolver(HashMap::from([(id, failing)]))));
        mgr.set_retry_policy(RetryPolicy { max_retries: 1, backoff_seconds: vec![1] }).await;
        let local = tempfile::tempdir().unwrap();
        let (a, b) = (local.path().join("a.txt"), local.path().join("b.txt"));
        std::fs::write(&a, "a").unwrap();
        std::fs::write(&b, "b").unwrap();
        let ja = mgr.enqueue_location_job(a.to_str().unwrap(), &format!("conn://{id}/a.txt"), 1).await.unwrap();
        let jb = mgr.enqueue_location_job(b.to_str().unwrap(), &format!("conn://{id}/b.txt"), 1).await.unwrap();
        mgr.register_move(vec![(ja.id, a.to_string_lossy().to_string()), (jb.id, b.to_string_lossy().to_string())], vec![local.path().to_string_lossy().to_string()]).await;

        for j in [ja.id, jb.id] {
            mgr.run_location_job(j).await;
            assert_eq!(status_of(&mgr, j), Some(TransferStatus::Failed));
        }
        assert_eq!(mgr.moves.lock().await.by_job.len(), 2, "with retries left, both still belong to the move");

        for j in [ja.id, jb.id] {
            assert!(mgr.increment_retry(j).await.unwrap());
            mgr.run_location_job(j).await;
            assert_eq!(status_of(&mgr, j), Some(TransferStatus::Failed));
        }
        let book = mgr.moves.lock().await;
        assert!(book.by_job.is_empty() && book.groups.is_empty(), "the move is released");
        assert!(a.exists() && b.exists() && local.path().exists(), "every original is kept");
    }

    /// Without connections (no resolver yet) a location job fails with a
    /// reason instead of hanging or copying anything.
    #[tokio::test]
    async fn location_job_without_connections_fails() {
        let mgr = TransferManager::new();
        let job = mgr.enqueue("/no/such/file", "/tmp/x", 1).await.unwrap();
        mgr.run_location_job(job.id).await;
        let j = mgr.get_job(job.id).await.unwrap().unwrap();
        assert_eq!(j.status, TransferStatus::Failed);
    }

    fn status_of(mgr: &TransferManager, id: Uuid) -> Option<TransferStatus> {
        mgr.jobs.try_read().ok().and_then(|m| m.get(&id).map(|j| j.status))
    }

    /// Regression: every file of a pane transfer started at once (thousands
    /// of uploads for a big folder: rate limits, sockets, relay temp files).
    /// Jobs on one connection now take one of its slots; the rest wait
    /// Queued.
    #[tokio::test(flavor = "multi_thread")]
    async fn location_jobs_run_a_few_at_a_time_per_connection() {
        use location::tests::{MemConnector, MemResolver};
        use std::sync::atomic::Ordering::SeqCst;
        let id = Uuid::new_v4();
        let conn = Arc::new(MemConnector::with(&[], &["/dst"]));
        conn.upload_delay_ms.store(40, SeqCst);
        let mgr = TransferManager::new();
        mgr.set_config(TransferConfig { max_location_jobs_per_connection: 3, ..TransferConfig::default() }).await;
        mgr.set_remote_resolver(Arc::new(MemResolver(HashMap::from([(id, conn.clone())]))));
        let local = tempfile::tempdir().unwrap();
        let mut jobs = Vec::new();
        for i in 0..10 {
            let f = local.path().join(format!("{i}.txt"));
            std::fs::write(&f, "x").unwrap();
            jobs.push(mgr.enqueue_location_job(f.to_str().unwrap(), &format!("conn://{id}/dst/{i}.txt"), 1).await.unwrap().id);
        }
        for j in &jobs {
            mgr.spawn_runner(*j).await;
        }
        wait_until(|| conn.active_uploads.load(SeqCst) == 3, "three uploads running").await;
        let queued = jobs.iter().filter(|j| status_of(&mgr, **j) == Some(TransferStatus::Queued)).count();
        assert!(queued >= 6, "the others wait in the queue ({queued} queued)");
        wait_until(|| jobs.iter().all(|j| status_of(&mgr, *j) == Some(TransferStatus::Completed)), "all uploads").await;
        assert_eq!(conn.peak_uploads.load(SeqCst), 3, "never more than the limit at once");
        assert_eq!(TransferConfig::default().max_location_jobs_per_connection, 4);
    }

    /// Regression: cancelling or pausing a running pane transfer only
    /// changed its status; the upload ran on and wrote the destination.
    /// Now the file stops at once and what it wrote is removed; a paused
    /// file starts over when resumed.
    #[tokio::test(flavor = "multi_thread")]
    async fn cancel_and_pause_stop_a_running_location_job() {
        use location::tests::{MemConnector, MemResolver};
        use std::sync::atomic::Ordering::SeqCst;
        let id = Uuid::new_v4();
        let conn = Arc::new(MemConnector::with(&[], &["/dst"]));
        conn.upload_delay_ms.store(60_000, SeqCst);
        let mgr = TransferManager::new();
        mgr.set_remote_resolver(Arc::new(MemResolver(HashMap::from([(id, conn.clone())]))));
        let local = tempfile::tempdir().unwrap();
        let f = local.path().join("f.txt");
        std::fs::write(&f, "full").unwrap();

        let job = mgr.enqueue_location_job(f.to_str().unwrap(), &format!("conn://{id}/dst/c.txt"), 4).await.unwrap().id;
        mgr.spawn_runner(job).await;
        wait_until(|| conn.file("/dst/c.txt").as_deref() == Some("part"), "the upload to start").await;
        mgr.cancel(job).await.unwrap();
        wait_until(|| conn.file("/dst/c.txt").is_none() && conn.active_uploads.load(SeqCst) == 0, "the cancelled upload to stop").await;
        assert_eq!(status_of(&mgr, job), Some(TransferStatus::Cancelled));

        let job = mgr.enqueue_location_job(f.to_str().unwrap(), &format!("conn://{id}/dst/p.txt"), 4).await.unwrap().id;
        mgr.spawn_runner(job).await;
        wait_until(|| conn.file("/dst/p.txt").as_deref() == Some("part"), "the upload to start").await;
        mgr.pause(job).await.unwrap();
        wait_until(|| conn.file("/dst/p.txt").is_none() && conn.active_uploads.load(SeqCst) == 0, "the paused upload to stop").await;
        assert_eq!(status_of(&mgr, job), Some(TransferStatus::Paused));
        conn.upload_delay_ms.store(0, SeqCst);
        mgr.resume(job).await.unwrap();
        wait_until(|| status_of(&mgr, job) == Some(TransferStatus::Completed), "the resumed upload").await;
        assert_eq!(conn.file("/dst/p.txt").as_deref(), Some("full"));
    }
}
