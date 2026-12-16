//! Hearing back while Assist is closed (#13240 W08 Task 35, spec §5.5, §7, §10).
//!
//! Rust, not the webview, asks `GET /api/v1/helper/requests/unread` with the
//! signed-in person's own credential, so the badge, the tray count and the
//! reply notice work with the window closed. The credential never leaves
//! Rust; the webview only hears `requests-unread-updated { count }`.
//!
//! **Triggers** ([`Trigger`]): the agent's `assist_requests_changed` hint, a
//! credential arriving, the main window gaining focus (at most one fetch per
//! [`WINDOW_SHOW_DEBOUNCE`]) and the Requests tab after it marks a thread read
//! (at most one fetch per [`AFTER_READ_FLOOR`]; one more waits for the floor).
//! The hint is never proof: it can repeat or be absent, so every decision is
//! made from the unread list itself. One fetch runs at a time; triggers that
//! arrive meanwhile schedule exactly one follow-up ([`Scheduler`]). Nothing
//! polls on a timer.
//!
//! **Outcomes** ([`Outcome`]): `200` updates the badge, the tray and the
//! high-water marks; `401` waits for the next credential, then fetches once;
//! `429` keeps the last badge until the next trigger; `403 requests_unavailable`
//! clears the badge and hides "My requests"; a network failure, a `3xx` (no
//! redirect is followed), a `5xx` or an answer over 1 MiB keeps the last badge
//! and the next trigger retries. Only a connect or timeout error rebuilds the
//! cached HTTP state. A panic in the driver is logged and it starts again.
//!
//! **Notices**: one OS notice per fetch in which at least one request's
//! activity sequence passed its stored mark, never while the main window is
//! showing and focused (the marks still advance). The marks live in
//! [`MARKS_FILE`] in the per-user app data directory, scoped to the install
//! and the OS account by a digest, written atomically under an advisory lock
//! with a per-request maximum merge, so two Assist processes of one person
//! raise a notice between them once. Newly started requests take precedence
//! over replies. A single such request stays the click target while still
//! unread and never read, until another notice replaces it.
//!
//! **Logs** carry counts and outcome classes only: never a request id, a
//! revision, an owner or account key, a subject or message text.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::ipc::token::{select_credential, CredentialKind, PrincipalStatus, PrincipalToken};
use crate::notify::Notice;

/// The unread route, relative to the configured API base. A personal route.
pub(crate) const UNREAD_PATH: &str = "/api/v1/helper/requests/unread";
/// The high-water marks, in the per-user app data directory.
pub(crate) const MARKS_FILE: &str = "requests-notified";
/// The advisory lock beside it.
pub(crate) const MARKS_LOCK_FILE: &str = "requests-notified.lock";
/// The most marks kept.
pub(crate) const MAX_MARKS: usize = 500;
/// A window shown again within this long does not fetch again.
pub(crate) const WINDOW_SHOW_DEBOUNCE: Duration = Duration::from_secs(5);
/// A thread read asks for at most one fetch per this long.
pub(crate) const AFTER_READ_FLOOR: Duration = Duration::from_secs(2);
/// How long the marks lock is waited for before merging without it.
const MARKS_LOCK_WAIT: Duration = Duration::from_secs(2);
/// A temp file of the marks older than this is a leftover and is removed.
const STALE_TEMP_AGE: Duration = Duration::from_secs(60);
/// The event the main window hears after each change.
pub(crate) const UNREAD_UPDATED_EVENT: &str = "requests-unread-updated";

const MARKS_VERSION: u64 = 1;
const MAX_MARKS_FILE_BYTES: u64 = 256 * 1024;
const MAX_BODY_BYTES: usize = 1024 * 1024;
const MAX_UNREAD_ENTRIES: usize = 200;
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

// ---- logging -------------------------------------------------------------

#[cfg(test)]
thread_local! {
    /// Each test thread sees only its own lines.
    static LOGGED: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// The one way this module logs. Callers pass counts and classes only.
fn log(line: &str) {
    #[cfg(test)]
    LOGGED.with(|l| l.borrow_mut().push(line.to_string()));
    eprintln!("{line}");
}

#[cfg(test)]
pub(crate) fn take_logged() -> Vec<String> {
    LOGGED.with(|l| std::mem::take(&mut *l.borrow_mut()))
}

// ---- shapes --------------------------------------------------------------

/// A revision is lowercase hex, 1 to 64 characters. Compared by equality only.
pub(crate) fn valid_revision(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A request id is a UUID.
fn valid_request_id(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// A decimal `u64` written as a string: digits only, no sign or exponent.
fn parse_seq(s: &str) -> Option<u64> {
    if s.is_empty() || s.len() > 20 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

/// The revision of an `assist_requests_changed` payload, when well formed.
pub(crate) fn hint_from_payload(payload: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(payload).ok()?;
    let revision = value.get("revision")?.as_str()?;
    if valid_revision(revision) {
        Some(revision.to_string())
    } else {
        log("[helper] requests unread: change notice with a malformed revision ignored");
        None
    }
}

/// `GET /helper/requests/unread`, checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Unread {
    /// Every unread request of this person (the badge).
    pub count: u64,
    /// Requests still open or waiting on the person (the tray item).
    pub open: u64,
    /// The owner's revision, when well formed.
    pub revision: Option<String>,
    /// Up to 200 unread requests: id and activity sequence.
    pub unread: Vec<(String, u64)>,
    /// Ids among `unread` a technician started and the person never read
    /// (`"started": true`; an older server never sends it).
    pub started: BTreeSet<String>,
}

/// Parse the unread summary. Entries whose id is not a request id or whose
/// sequence is not a decimal `u64` are skipped; a malformed revision is
/// dropped; anything else malformed refuses the whole answer.
pub(crate) fn parse_unread(body: &str) -> Option<Unread> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let count = value.get("count")?.as_u64()?;
    let open = value.get("open")?.as_u64()?;
    let revision = value
        .get("revision")
        .and_then(|r| r.as_str())
        .filter(|r| valid_revision(r))
        .map(str::to_string);
    let entries = value.get("unread")?.as_array()?;
    let mut skipped = 0usize;
    let mut unread = Vec::new();
    let mut started = BTreeSet::new();
    for entry in entries.iter().take(MAX_UNREAD_ENTRIES) {
        let id = entry
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|id| valid_request_id(id));
        let seq = entry
            .get("activitySeq")
            .and_then(|v| v.as_str())
            .and_then(parse_seq);
        match (id, seq) {
            (Some(id), Some(seq)) => {
                let id = id.to_ascii_lowercase();
                if entry.get("started").and_then(|v| v.as_bool()) == Some(true) {
                    started.insert(id.clone());
                }
                unread.push((id, seq));
            }
            _ => skipped += 1,
        }
    }
    if skipped > 0 {
        log(&format!(
            "[helper] requests unread: {skipped} malformed entries skipped"
        ));
    }
    Some(Unread {
        count,
        open,
        revision,
        unread,
        started,
    })
}

/// What one fetch came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Outcome {
    Fetched(Unread),
    /// `401`: the credential was refused.
    Unauthorized,
    /// `429`.
    RateLimited,
    /// `403 requests_unavailable`: requests are off for this person.
    Unavailable,
    /// Network failure, `5xx`, or an answer that does not parse.
    Failed,
    /// No per-person credential: nothing was sent.
    Skipped,
}

pub(crate) fn classify(status: u16, body: &str) -> Outcome {
    match status {
        200 => parse_unread(body)
            .map(Outcome::Fetched)
            .unwrap_or(Outcome::Failed),
        401 => Outcome::Unauthorized,
        429 => Outcome::RateLimited,
        403 => {
            let code = serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .and_then(|v| v.get("code").and_then(|c| c.as_str()).map(str::to_string));
            if code.as_deref() == Some("requests_unavailable") {
                Outcome::Unavailable
            } else {
                Outcome::Failed
            }
        }
        _ => Outcome::Failed,
    }
}

// ---- the trigger state machine -----------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Trigger {
    /// `assist_requests_changed { revision }` from the agent.
    Hint(String),
    /// A per-person credential arrived.
    Credential,
    /// The main window gained focus.
    WindowShown,
    /// The Requests tab marked a thread read.
    AfterRead,
}

/// Decides when to fetch. Pure: the driver feeds it triggers and outcomes.
#[derive(Debug, Default)]
pub(crate) struct Scheduler {
    in_flight: bool,
    /// A `401` came back: only the next credential fetches.
    awaiting_credential: bool,
    /// The revision the last successful fetch returned.
    last_revision: Option<String>,
    last_window_fetch: Option<Instant>,
    /// When a thread read last started a fetch.
    last_after_read: Option<Instant>,
    /// A thread read inside `AFTER_READ_FLOOR`: one fetch once it passes.
    deferred_after_read: bool,
    follow_credential: bool,
    follow_other: bool,
    follow_hint: Option<String>,
}

impl Scheduler {
    /// Note a trigger. True when a fetch should start now.
    pub(crate) fn trigger(&mut self, trigger: Trigger, now: Instant, has_credential: bool) -> bool {
        match &trigger {
            Trigger::Hint(revision) => {
                if !valid_revision(revision) {
                    return false;
                }
                if !self.in_flight && self.last_revision.as_deref() == Some(revision.as_str()) {
                    return false;
                }
            }
            Trigger::WindowShown => {
                if self
                    .last_window_fetch
                    .is_some_and(|at| now.saturating_duration_since(at) < WINDOW_SHOW_DEBOUNCE)
                {
                    return false;
                }
            }
            Trigger::Credential | Trigger::AfterRead => {}
        }
        if trigger == Trigger::Credential {
            self.awaiting_credential = false;
        } else if self.awaiting_credential {
            return false;
        }
        if !has_credential {
            return false;
        }
        if trigger == Trigger::WindowShown {
            self.last_window_fetch = Some(now);
        }
        if trigger == Trigger::AfterRead {
            if self.after_read_floor_holds(now) {
                self.deferred_after_read = true;
                return false;
            }
            self.last_after_read = Some(now);
        }
        if self.in_flight {
            match trigger {
                Trigger::Credential => self.follow_credential = true,
                Trigger::Hint(revision) => self.follow_hint = Some(revision),
                Trigger::WindowShown | Trigger::AfterRead => self.follow_other = true,
            }
            return false;
        }
        self.in_flight = true;
        true
    }

    /// Note how the fetch in flight ended. True when the one follow-up
    /// should start now.
    pub(crate) fn finish(
        &mut self,
        outcome: &Outcome,
        _now: Instant,
        has_credential: bool,
    ) -> bool {
        self.in_flight = false;
        let credential = std::mem::take(&mut self.follow_credential);
        let other = std::mem::take(&mut self.follow_other);
        let hint = self.follow_hint.take();
        match outcome {
            Outcome::Fetched(unread) => self.last_revision = unread.revision.clone(),
            Outcome::Unauthorized => self.awaiting_credential = true,
            // The server asked for a pause: the next trigger fetches.
            Outcome::RateLimited | Outcome::Unavailable => self.deferred_after_read = false,
            _ => {}
        }
        let start = if credential {
            self.awaiting_credential = false;
            true
        } else if self.awaiting_credential
            || matches!(outcome, Outcome::RateLimited | Outcome::Unavailable)
        {
            false
        } else {
            other
                || hint.is_some_and(|h| {
                    !matches!(outcome, Outcome::Fetched(_))
                        || self.last_revision.as_deref() != Some(h.as_str())
                })
        };
        let start = start && has_credential;
        self.in_flight = start;
        start
    }

    fn after_read_floor_holds(&self, now: Instant) -> bool {
        self.last_after_read
            .is_some_and(|at| now.saturating_duration_since(at) < AFTER_READ_FLOOR)
    }

    /// When the deferred thread-read fetch may run, if one is waiting.
    pub(crate) fn deadline(&self) -> Option<Instant> {
        if !self.deferred_after_read {
            return None;
        }
        Some(
            self.last_after_read
                .map_or(Instant::now(), |at| at + AFTER_READ_FLOOR),
        )
    }

    /// True when the deferred thread-read fetch should start now.
    pub(crate) fn due(&mut self, now: Instant, has_credential: bool) -> bool {
        if !self.deferred_after_read || self.in_flight || self.after_read_floor_holds(now) {
            return false;
        }
        self.deferred_after_read = false;
        if !has_credential || self.awaiting_credential {
            return false;
        }
        self.last_after_read = Some(now);
        self.in_flight = true;
        true
    }
}

// ---- which requests need a notice ---------------------------------------

/// The marks after a fetch and how many requests passed theirs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NoticePlan {
    pub passed: BTreeSet<String>,
    pub marks: BTreeMap<String, u64>,
}

/// With no stored marks (first run, another scope, an unreadable file) the
/// marks start from the current list and nothing is notified. Otherwise a
/// request whose sequence passed its mark (or that has none) counts, and
/// every mark moves to the maximum.
pub(crate) fn plan_notices(
    stored: Option<&BTreeMap<String, u64>>,
    unread: &[(String, u64)],
) -> NoticePlan {
    let mut marks = stored.cloned().unwrap_or_default();
    let mut passed = BTreeSet::new();
    for (id, seq) in unread {
        let prev = marks.get(id).copied();
        if prev.is_none_or(|p| *seq > p) {
            if stored.is_some() {
                passed.insert(id.clone());
            }
            marks.insert(id.clone(), *seq);
        }
    }
    bound_marks(&mut marks, unread);
    NoticePlan { passed, marks }
}

/// Keep at most `MAX_MARKS`: drop the requests no longer unread first,
/// lowest mark first, then the lowest marks of the rest.
fn bound_marks(marks: &mut BTreeMap<String, u64>, unread: &[(String, u64)]) {
    if marks.len() <= MAX_MARKS {
        return;
    }
    let current: BTreeSet<&str> = unread.iter().map(|(id, _)| id.as_str()).collect();
    let mut order: Vec<(bool, u64, String)> = marks
        .iter()
        .map(|(id, seq)| (current.contains(id.as_str()), *seq, id.clone()))
        .collect();
    order.sort();
    let excess = marks.len() - MAX_MARKS;
    for (_, _, id) in order.into_iter().take(excess) {
        marks.remove(&id);
    }
}

// ---- the marks file -----------------------------------------------------

/// The scope the marks belong to: a digest of the install (agent id) and the
/// OS account, so another person or a re-enrolled device starts clean and the
/// file names neither.
pub(crate) fn marks_scope(agent_id: &str, account: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"breeze-assist/requests-notified/v1\0");
    h.update(agent_id.as_bytes());
    h.update(b"\0");
    h.update(account.as_bytes());
    hex::encode(h.finalize())
}

/// The stored marks for `scope`, or `None` when there are none: no file,
/// another scope or version, or anything unreadable or malformed.
pub(crate) fn read_marks(dir: &Path, scope: &str) -> Option<BTreeMap<String, u64>> {
    let mut bytes = Vec::new();
    match std::fs::File::open(dir.join(MARKS_FILE)) {
        Ok(f) => {
            if f.take(MAX_MARKS_FILE_BYTES + 1)
                .read_to_end(&mut bytes)
                .is_err()
            {
                log("[helper] requests unread: marks file unreadable; starting over");
                return None;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => {
            log("[helper] requests unread: marks file unreadable; starting over");
            return None;
        }
    }
    let parsed = parse_marks(&bytes, scope);
    if parsed.is_none() {
        log(
            "[helper] requests unread: marks file not for this account or malformed; starting over",
        );
    }
    parsed.flatten()
}

/// `None`: malformed. `Some(None)`: well formed, another scope or version.
fn parse_marks(bytes: &[u8], scope: &str) -> Option<Option<BTreeMap<String, u64>>> {
    if bytes.len() as u64 > MAX_MARKS_FILE_BYTES {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    if value.get("v")?.as_u64()? != MARKS_VERSION || value.get("scope")?.as_str()? != scope {
        return Some(None);
    }
    let mut marks = BTreeMap::new();
    for (id, seq) in value.get("marks")?.as_object()? {
        if !valid_request_id(id) {
            return None;
        }
        marks.insert(id.clone(), parse_seq(seq.as_str()?)?);
    }
    Some(Some(marks))
}

/// Replace the marks file: a new temp file in the same directory, flushed to
/// disk, renamed over the old one. A reader sees the old file or the new one.
pub(crate) fn write_marks_atomically(
    dir: &Path,
    scope: &str,
    marks: &BTreeMap<String, u64>,
) -> std::io::Result<()> {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let marks: serde_json::Map<String, serde_json::Value> = marks
        .iter()
        .map(|(id, seq)| (id.clone(), serde_json::Value::String(seq.to_string())))
        .collect();
    let body =
        serde_json::json!({ "v": MARKS_VERSION, "scope": scope, "marks": marks }).to_string();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!(
        "{MARKS_FILE}.tmp-{}-{nanos}-{n}",
        std::process::id()
    ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let written = options.open(&tmp).and_then(|mut f| {
        f.write_all(body.as_bytes())?;
        f.sync_all()
    });
    let renamed = written.and_then(|()| std::fs::rename(&tmp, dir.join(MARKS_FILE)));
    if renamed.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    renamed?;
    // The rename itself reaches the disk with the directory.
    #[cfg(unix)]
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

/// Take `file`'s advisory lock, trying for up to `wait`; never blocks longer.
fn lock_within(file: &std::fs::File, wait: Duration) -> bool {
    let until = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return true,
            Err(std::fs::TryLockError::WouldBlock) if Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return false,
        }
    }
}

/// Remove this file's temp files older than `STALE_TEMP_AGE` (a writer that
/// stopped between create and rename). Called with the lock held.
fn remove_stale_temp_files(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let prefix = format!("{MARKS_FILE}.tmp-");
    for entry in entries.flatten() {
        let stale = entry
            .file_name()
            .to_str()
            .is_some_and(|n| n.starts_with(&prefix))
            && entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|at| at.elapsed().is_ok_and(|age| age > STALE_TEMP_AGE));
        if stale && std::fs::remove_file(entry.path()).is_err() {
            log("[helper] requests unread: an old temp file could not be removed");
        }
    }
}

/// Under the advisory lock: read the marks, decide, write the per-request
/// maximum back. Returns the ids that passed their marks; none when the
/// marks cannot be kept, so a broken file never raises a notice per fetch.
pub(crate) fn update_marks_file(
    dir: &Path,
    scope: &str,
    unread: &[(String, u64)],
) -> BTreeSet<String> {
    if std::fs::create_dir_all(dir).is_err() {
        log("[helper] requests unread: app data directory unavailable; no notice");
        return BTreeSet::new();
    }
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(MARKS_LOCK_FILE));
    let _lock = match lock {
        Ok(f) if lock_within(&f, MARKS_LOCK_WAIT) => {
            remove_stale_temp_files(dir);
            Some(f)
        }
        _ => {
            log("[helper] requests unread: marks lock unavailable; merging without it");
            None
        }
    };
    let stored = read_marks(dir, scope);
    let plan = plan_notices(stored.as_ref(), unread);
    match write_marks_atomically(dir, scope, &plan.marks) {
        Ok(()) => plan.passed,
        Err(_) => {
            log("[helper] requests unread: marks file not written; no notice");
            BTreeSet::new()
        }
    }
}

// ---- one fetch's effect -------------------------------------------------

/// What the badge and the tray show.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Shown {
    pub count: u64,
    pub open: u64,
    /// False after `403 requests_unavailable`: "My requests" is hidden.
    pub available: bool,
    /// The started request a notice click or the tray opens, if exactly one.
    /// Never logged.
    pub open_target: Option<String>,
}

impl Shown {
    pub(crate) fn badged(&self) -> bool {
        self.available && self.count > 0
    }

    pub(crate) fn tray_open_requests(&self) -> usize {
        if self.available {
            usize::try_from(self.open).unwrap_or(usize::MAX)
        } else {
            0
        }
    }
}

/// What the driver does after a fetch.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Effects {
    /// Update the badge, the tray and the webview.
    pub publish: bool,
    /// Raise at most one notice.
    pub notice: Option<Notice>,
}

/// Apply `outcome` to `shown` and the marks in `dir`.
pub(crate) fn apply_outcome(
    shown: &mut Shown,
    outcome: &Outcome,
    dir: &Path,
    scope: &str,
    window_showing: bool,
) -> Effects {
    apply_with(shown, outcome, window_showing, |unread| {
        update_marks_file(dir, scope, unread)
    })
}

fn apply_with(
    shown: &mut Shown,
    outcome: &Outcome,
    window_showing: bool,
    update_marks: impl FnOnce(&[(String, u64)]) -> BTreeSet<String>,
) -> Effects {
    match outcome {
        Outcome::Fetched(unread) => {
            let passed = update_marks(&unread.unread);
            let (notice, open_target) = if window_showing || passed.is_empty() {
                (
                    None,
                    shown
                        .open_target
                        .take()
                        .filter(|id| unread.started.contains(id)),
                )
            } else {
                let mut started = passed.intersection(&unread.started);
                match (started.next(), started.next()) {
                    (None, _) => (Some(Notice::RequestReply), None),
                    (Some(id), None) => (Some(Notice::RequestStarted), Some(id.clone())),
                    (Some(_), Some(_)) => (Some(Notice::RequestStarted), None),
                }
            };
            *shown = Shown {
                count: unread.count,
                open: unread.open,
                available: true,
                open_target,
            };
            log(&format!(
                "[helper] requests unread: fetched count={} open={} new_replies={}",
                unread.count,
                unread.open,
                passed.len()
            ));
            Effects {
                publish: true,
                notice,
            }
        }
        Outcome::Unavailable => {
            *shown = Shown {
                count: 0,
                open: 0,
                available: false,
                open_target: None,
            };
            log("[helper] requests unread: requests unavailable; badge cleared");
            Effects {
                publish: true,
                notice: None,
            }
        }
        Outcome::Unauthorized => {
            log("[helper] requests unread: credential refused; waiting for the next one");
            Effects::default()
        }
        Outcome::RateLimited => {
            log("[helper] requests unread: rate limited; keeping the last count");
            Effects::default()
        }
        Outcome::Failed => {
            log("[helper] requests unread: fetch failed; keeping the last count");
            Effects::default()
        }
        Outcome::Skipped => Effects::default(),
    }
}

// ---- the fetch ------------------------------------------------------------

/// `GET` the unread summary with the per-person credential only. Without one
/// nothing is sent ([`Outcome::Skipped`]): the device credential is never
/// used here.
#[cfg(test)]
pub(crate) async fn fetch_unread(
    client: &reqwest::Client,
    api_url: &str,
    principal: &PrincipalToken,
) -> Outcome {
    fetch_unread_reporting(client, api_url, principal).await.0
}

/// [`fetch_unread`], also telling whether it ended in a transport error
/// (connect or timeout), as apart from any HTTP answer. Redirects are
/// answered like any other non-200: the caller's client follows none.
pub(crate) async fn fetch_unread_reporting(
    client: &reqwest::Client,
    api_url: &str,
    principal: &PrincipalToken,
) -> (Outcome, bool) {
    let Ok(token) = select_credential(CredentialKind::Principal, principal, || Err(String::new()))
    else {
        return (Outcome::Skipped, false);
    };
    let url = format!("{}{UNREAD_PATH}", api_url.trim_end_matches('/'));
    let sent = client
        .get(url)
        .timeout(FETCH_TIMEOUT)
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await;
    drop(token);
    let response = match sent {
        Ok(r) => r,
        Err(e) => {
            log("[helper] requests unread: network error");
            return (Outcome::Failed, e.is_connect() || e.is_timeout());
        }
    };
    let status = response.status().as_u16();
    let body = match read_capped(response, MAX_BODY_BYTES).await {
        Ok(b) => String::from_utf8_lossy(&b).into_owned(),
        Err(transport) => {
            log(&format!(
                "[helper] requests unread: answer {status} unreadable or too large"
            ));
            return (Outcome::Failed, transport);
        }
    };
    if status != 200 {
        log(&format!("[helper] requests unread: answered {status}"));
    }
    (classify(status, &body), false)
}

/// The body, at most `cap` bytes: an answer announced larger is refused
/// before reading, and reading stops as soon as the total passes the cap.
/// `Err(true)` is a timeout while reading.
async fn read_capped(mut response: reqwest::Response, cap: usize) -> Result<Vec<u8>, bool> {
    if response.content_length().is_some_and(|n| n > cap as u64) {
        return Err(false);
    }
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(piece)) => {
                if body.len() + piece.len() > cap {
                    return Err(false);
                }
                body.extend_from_slice(&piece);
            }
            Ok(None) => return Ok(body),
            Err(e) => return Err(e.is_timeout()),
        }
    }
}

// ---- the driver -----------------------------------------------------------

static SENDER: OnceLock<tokio::sync::mpsc::UnboundedSender<Trigger>> = OnceLock::new();
static SHOWN: Mutex<Shown> = Mutex::new(Shown {
    count: 0,
    open: 0,
    available: true,
    open_target: None,
});

fn shown() -> std::sync::MutexGuard<'static, Shown> {
    SHOWN.lock().unwrap_or_else(|p| p.into_inner())
}

/// The current click target ([`Shown::open_target`]).
pub(crate) fn open_target() -> Option<String> {
    shown().open_target.clone()
}

/// Hand a trigger to the driver (dropped before it starts).
pub(crate) fn trigger(trigger: Trigger) {
    static REPORTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if let Some(tx) = SENDER.get() {
        deliver(tx, trigger, &REPORTED);
    }
}

/// Send `trigger`; the first one that cannot be delivered is logged.
fn deliver(
    tx: &tokio::sync::mpsc::UnboundedSender<Trigger>,
    trigger: Trigger,
    reported: &std::sync::atomic::AtomicBool,
) {
    if tx.send(trigger).is_err() && !reported.swap(true, std::sync::atomic::Ordering::Relaxed) {
        log("[helper] requests unread: a refresh request was not delivered");
    }
}

/// The tray's "My requests ({open})" count; zero hides the item.
pub(crate) fn tray_open_requests() -> usize {
    shown().tray_open_requests()
}

/// Start the driver once, at app setup.
pub(crate) fn start(app: &AppHandle) {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    if SENDER.set(tx).is_err() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(supervise(rx, has_credential, fetch_once, move |outcome| {
        publish(app.clone(), outcome)
    }));
}

fn has_credential() -> bool {
    crate::principal_token().state().status == PrincipalStatus::Ready
}

/// Run the driver until the trigger channel closes. A panic inside it is
/// logged as an outcome class and the driver starts again with a clean
/// scheduler, so the next trigger fetches.
pub(crate) async fn supervise<H, F, FFut, P, PFut>(
    mut rx: tokio::sync::mpsc::UnboundedReceiver<Trigger>,
    has_credential: H,
    mut fetch: F,
    mut publish: P,
) where
    H: Fn() -> bool,
    F: FnMut() -> FFut,
    FFut: std::future::Future<Output = Outcome>,
    P: FnMut(Outcome) -> PFut,
    PFut: std::future::Future<Output = ()>,
{
    use futures_util::FutureExt;
    loop {
        let run =
            std::panic::AssertUnwindSafe(drive(&mut rx, &has_credential, &mut fetch, &mut publish))
                .catch_unwind()
                .await;
        match run {
            Ok(()) => return,
            Err(_) => {
                log("[helper] requests unread: the refresh loop stopped unexpectedly and restarted")
            }
        }
    }
}

/// One fetch at a time; triggers during a fetch go to the scheduler, which
/// decides the one follow-up. A deferred thread-read fetch waits for its
/// deadline. Ends when the channel closes.
async fn drive<H, F, FFut, P, PFut>(
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<Trigger>,
    has_credential: &H,
    fetch: &mut F,
    publish: &mut P,
) where
    H: Fn() -> bool,
    F: FnMut() -> FFut,
    FFut: std::future::Future<Output = Outcome>,
    P: FnMut(Outcome) -> PFut,
    PFut: std::future::Future<Output = ()>,
{
    let mut scheduler = Scheduler::default();
    loop {
        let mut go = match scheduler.deadline() {
            Some(at) => tokio::select! {
                t = rx.recv() => match t {
                    Some(t) => scheduler.trigger(t, Instant::now(), has_credential()),
                    None => return,
                },
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(at)) => {
                    scheduler.due(Instant::now(), has_credential())
                }
            },
            None => match rx.recv().await {
                Some(t) => scheduler.trigger(t, Instant::now(), has_credential()),
                None => return,
            },
        };
        while go {
            let pending = fetch();
            tokio::pin!(pending);
            let outcome = loop {
                tokio::select! {
                    outcome = &mut pending => break outcome,
                    Some(t) = rx.recv() => {
                        scheduler.trigger(t, Instant::now(), has_credential());
                    }
                }
            };
            publish(outcome.clone()).await;
            go = scheduler.finish(&outcome, Instant::now(), has_credential())
                || scheduler.due(Instant::now(), has_credential());
        }
    }
}

async fn fetch_once() -> Outcome {
    if crate::ensure_http_state().await.is_err() {
        log("[helper] requests unread: no server configuration");
        return Outcome::Failed;
    }
    let (client, api_url) = {
        let lock = crate::get_http_state_lock();
        let guard = lock.lock().await;
        match guard.as_ref() {
            Some(state) => (state.no_redirect_client.clone(), state.config.api_url.clone()),
            None => return Outcome::Failed,
        }
    };
    let (outcome, transport) =
        fetch_unread_reporting(&client, &api_url, crate::principal_token()).await;
    if transport {
        // The agent may have moved the server: re-read agent.yaml next time.
        crate::invalidate_http_state().await;
    }
    outcome
}

/// The install and OS account the marks belong to.
async fn current_scope() -> Option<String> {
    let agent_id = {
        let lock = crate::get_http_state_lock();
        let guard = lock.lock().await;
        guard.as_ref()?.config.agent_id.clone()
    };
    let identity = crate::ipc::transport::current_identity().ok()?;
    let account = if identity.sid.is_empty() {
        format!("uid:{}", identity.uid)
    } else {
        identity.sid
    };
    Some(marks_scope(&agent_id, &account))
}

/// The main window is in front of the person: visible, not minimized, focused.
fn main_window_showing(app: &AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|w| {
        w.is_visible().unwrap_or(false)
            && !w.is_minimized().unwrap_or(true)
            && w.is_focused().unwrap_or(false)
    })
}

#[derive(Clone, serde::Serialize)]
struct UnreadUpdated {
    count: u64,
}

async fn publish(app: AppHandle, outcome: Outcome) {
    let dir = app.path().app_local_data_dir().ok();
    let scope = current_scope().await;
    let showing = main_window_showing(&app);
    // `SHOWN` is written only here (one fetch at a time) and is never held
    // across the marks file, whose lock another Assist process may hold: the
    // tray reads `SHOWN` on the main thread. The file work runs off the
    // async workers.
    let mut next = shown().clone();
    let work = outcome.clone();
    let applied = tauri::async_runtime::spawn_blocking(move || {
        let effects = match (&dir, &scope) {
            (Some(dir), Some(scope)) => apply_outcome(&mut next, &work, dir, scope, showing),
            _ => apply_with(&mut next, &work, showing, |_| {
                log("[helper] requests unread: no place to keep marks; no notice");
                BTreeSet::new()
            }),
        };
        (effects, next)
    })
    .await;
    let Ok((effects, now)) = applied else {
        log("[helper] requests unread: update did not complete");
        return;
    };
    *shown() = now.clone();
    if effects.publish {
        if let Err(e) = app.emit(UNREAD_UPDATED_EVENT, UnreadUpdated { count: now.count }) {
            log(&format!(
                "[helper] requests unread: update not delivered to the window: {e}"
            ));
        }
        crate::tray_icon::set_tray_badge(&app, now.badged());
        let tray = app.clone();
        if app
            .run_on_main_thread(move || crate::refresh_tray_menu(&tray))
            .is_err()
        {
            log("[helper] requests unread: tray menu not refreshed");
        }
    }
    if let Some(notice) = effects.notice {
        let partner = (notice == Notice::RequestReply)
            .then(|| crate::notify::partner_name(&app))
            .flatten();
        crate::notify::show_notice(&app, notice, partner.as_deref());
    }
}

#[cfg(test)]
#[path = "requests_unread_tests.rs"]
mod tests;
