//! Capture screen for a request (#13495).
//!
//! The release rule: the main webview receives only an image the person
//! chose, through a choice the operating system mediates BEFORE any pixel
//! reaches Assist's process; cancelling always returns the person to their
//! request.
//!
//! - **Linux** (this module's only capture today): the xdg-desktop-portal
//!   Screenshot request, interactive, with the Assist window as the dialog's
//!   parent. The desktop's own dialog takes the screenshot where the person
//!   points; Assist only reads the one file the portal names in its answer.
//! - **Windows and macOS** answer `unavailable`, so the webview shows no
//!   button. They follow with the system pickers in later pull requests.
//!
//! Two app commands, both refused to every window but exactly `main`:
//! `capture_available` (a cheap probe the picker uses to show or hide the
//! button) and `capture_screen` (the whole capture, one result: the accepted
//! PNG as base64, or `cancelled`, `unavailable`, `failed`, `busy`). The
//! webview sends no argument: no path, no option. One capture runs at a time;
//! a native deadline ends one the person leaves open.
//!
//! The window: Assist stays on screen as the portal dialog's parent (the
//! Wayland export of its handle needs a mapped window) and is never hidden or
//! minimized here, so there is nothing to restore on any outcome. The
//! person excludes Assist by choosing an area or a window in the dialog.
//!
//! Privacy: nothing here writes a log line, and no answer repeats a path.

// Off Linux only the commands' `unavailable` answers are compiled in; the
// reader and the mapping stay for their tests and the later platforms.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Serialize;

#[cfg(target_os = "linux")]
mod linux;

pub(crate) const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
/// The declared-size limits `imagePrep.ts` applies to every screenshot.
pub(crate) const MAX_SIDE: u32 = 16_384;
pub(crate) const MAX_PIXELS: u64 = 100_000_000;
/// Above this the portal's file is not read (`imagePrep.ts` MAX_INPUT_BYTES).
pub(crate) const CAPTURE_MAX_BYTES: u64 = 64 * 1024 * 1024;
/// How long the desktop dialog may stay open before Assist ends the request.
pub(crate) const CAPTURE_DEADLINE: Duration = Duration::from_secs(120);
/// How long reading the portal's file may take (open, fstat, read).
pub(crate) const READ_DEADLINE: Duration = Duration::from_secs(10);

/// What `capture_screen` answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub(crate) enum CaptureOutcome {
    #[serde(rename_all = "camelCase")]
    Image {
        data_base64: String,
        content_type: &'static str,
    },
    Cancelled,
    Unavailable,
    Failed,
    Busy,
}

/// Why the portal's file was not read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReadRefusal {
    Open,
    NotRegular,
    TooLarge,
    NotPng,
    BadHeader,
    DimensionsTooLarge,
    Io,
}

/// How a portal request ended, before the file (if any) is read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PortalEnd {
    /// The person chose; the portal names a file by URI.
    Picked(String),
    /// The person cancelled the dialog.
    Cancelled,
    /// The portal answered with an error response.
    Refused,
    /// No Screenshot portal with an interactive dialog on this desktop.
    NoBackend,
    /// The D-Bus exchange itself failed.
    Broken,
    /// Nothing arrived before `CAPTURE_DEADLINE`.
    TimedOut,
}

/// The capture commands answer the main window only: never a message card,
/// chat or prompt window (technician- or agent-authored text), the consent
/// dialog, the session banner or the caller-verify window.
pub(crate) fn capture_window_allowed(label: &str) -> bool {
    label == crate::attachment_fetch::MAIN_WINDOW_LABEL
}

/// One capture at a time: a second click while the dialog is open is `busy`.
pub(crate) struct CaptureGate {
    busy: AtomicBool,
}

/// Held while a capture runs; the gate opens again when it drops, including
/// on a panic or an early return.
pub(crate) struct CaptureTurn<'a>(&'a CaptureGate);

impl CaptureGate {
    pub(crate) const fn new() -> Self {
        CaptureGate { busy: AtomicBool::new(false) }
    }

    pub(crate) fn begin(&self) -> Option<CaptureTurn<'_>> {
        self.busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| CaptureTurn(self))
    }
}

impl Drop for CaptureTurn<'_> {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::Release);
    }
}

static GATE: CaptureGate = CaptureGate::new();

fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// The local absolute path a portal answer names, or `None`. Only
/// `file:///<absolute path>` is accepted: no host (not even `localhost`), no
/// query or fragment, valid percent escapes only, and no escape that changes
/// the path's shape (`%2F`, `%00`). The decoded path has no empty, `.` or `..`
/// segment, no control character and no backslash.
pub(crate) fn local_file_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file:///")?;
    if rest.is_empty() || rest.contains(['?', '#']) {
        return None;
    }
    let raw = rest.as_bytes();
    let mut decoded = Vec::with_capacity(raw.len() + 1);
    decoded.push(b'/');
    let mut i = 0;
    while i < raw.len() {
        let b = raw[i];
        if b == b'%' {
            let hi = hex(*raw.get(i + 1)?)?;
            let lo = hex(*raw.get(i + 2)?)?;
            let v = (hi << 4) | lo;
            if v == b'/' || v == 0 {
                return None;
            }
            decoded.push(v);
            i += 3;
        } else {
            decoded.push(b);
            i += 1;
        }
    }
    if decoded.iter().any(|&b| b < 0x20 || b == 0x7F || b == b'\\') {
        return None;
    }
    let segments: Vec<&[u8]> = decoded[1..].split(|&b| b == b'/').collect();
    if segments.iter().any(|s| s.is_empty() || *s == b"." || *s == b"..") {
        return None;
    }
    path_from_bytes(decoded)
}

#[cfg(unix)]
fn path_from_bytes(bytes: Vec<u8>) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    Some(PathBuf::from(std::ffi::OsString::from_vec(bytes)))
}

#[cfg(not(unix))]
fn path_from_bytes(bytes: Vec<u8>) -> Option<PathBuf> {
    String::from_utf8(bytes).ok().map(PathBuf::from)
}

/// The PNG signature, then IHDR (the first chunk, 13 bytes) with a size
/// within the limits every screenshot meets. Returns (width, height).
pub(crate) fn check_png_header(head: &[u8]) -> Result<(u32, u32), ReadRefusal> {
    if head.len() < PNG_SIGNATURE.len() || head[..8] != PNG_SIGNATURE {
        return Err(ReadRefusal::NotPng);
    }
    // signature(8) + length(4) + "IHDR"(4) + width(4) + height(4)
    if head.len() < 24 || head[8..12] != 13u32.to_be_bytes() || &head[12..16] != b"IHDR" {
        return Err(ReadRefusal::BadHeader);
    }
    let width = u32::from_be_bytes([head[16], head[17], head[18], head[19]]);
    let height = u32::from_be_bytes([head[20], head[21], head[22], head[23]]);
    if width == 0 || height == 0 {
        return Err(ReadRefusal::BadHeader);
    }
    if width > MAX_SIDE || height > MAX_SIDE || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(ReadRefusal::DimensionsTooLarge);
    }
    Ok((width, height))
}

/// Read at most `max + 1` bytes: more than `max` (a file that grew after its
/// size was checked) is `TooLarge`.
pub(crate) fn read_bounded<R: Read>(reader: R, max: u64) -> Result<Vec<u8>, ReadRefusal> {
    let mut out = Vec::new();
    reader
        .take(max.saturating_add(1))
        .read_to_end(&mut out)
        .map_err(|_| ReadRefusal::Io)?;
    if out.len() as u64 > max {
        return Err(ReadRefusal::TooLarge);
    }
    Ok(out)
}

/// Read the portal's file without trusting its name beyond the open: the
/// leaf is opened without following a symlink and without blocking (a FIFO
/// never stalls the read); the SAME descriptor is `fstat`ed for a regular
/// file within `max` bytes; the PNG header is checked before the bulk read;
/// and the read stops one byte past `max`. The file is never moved or
/// deleted: the portal (or the desktop) owns it.
#[cfg(unix)]
pub(crate) fn read_capture(path: &Path, max: u64) -> Result<Vec<u8>, ReadRefusal> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
        .map_err(|_| ReadRefusal::Open)?;
    let meta = file.metadata().map_err(|_| ReadRefusal::Io)?;
    if !meta.file_type().is_file() {
        return Err(ReadRefusal::NotRegular);
    }
    if meta.len() > max {
        return Err(ReadRefusal::TooLarge);
    }
    let mut head = Vec::with_capacity(24);
    (&mut file)
        .take(24)
        .read_to_end(&mut head)
        .map_err(|_| ReadRefusal::Io)?;
    check_png_header(&head)?;
    let rest = read_bounded(&mut file, max - head.len() as u64)?;
    head.extend_from_slice(&rest);
    Ok(head)
}

#[cfg(not(unix))]
pub(crate) fn read_capture(_path: &Path, _max: u64) -> Result<Vec<u8>, ReadRefusal> {
    Err(ReadRefusal::Open)
}

/// The webview's answer for how the portal request ended. Only a picked
/// local file is read (through `read`); everything else maps to one plain
/// outcome, and no detail reaches the webview.
pub(crate) fn outcome_for(
    end: PortalEnd,
    read: impl FnOnce(&Path) -> Result<Vec<u8>, ReadRefusal>,
) -> CaptureOutcome {
    match end {
        PortalEnd::Picked(uri) => {
            let Some(path) = local_file_path(&uri) else {
                return CaptureOutcome::Failed;
            };
            match read(&path) {
                Ok(bytes) => {
                    use base64::Engine as _;
                    CaptureOutcome::Image {
                        data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
                        content_type: "image/png",
                    }
                }
                Err(_) => CaptureOutcome::Failed,
            }
        }
        PortalEnd::Cancelled => CaptureOutcome::Cancelled,
        PortalEnd::NoBackend => CaptureOutcome::Unavailable,
        PortalEnd::Refused | PortalEnd::Broken | PortalEnd::TimedOut => CaptureOutcome::Failed,
    }
}

/// `fut`, or `None` once `limit` has passed.
pub(crate) async fn with_deadline<F: std::future::Future>(fut: F, limit: Duration) -> Option<F::Output> {
    tokio::time::timeout(limit, fut).await.ok()
}

/// Hand `value` to its waiter. When the waiter has gone (it gave up at its
/// deadline) and `value` holds something to undo (a Wayland export nobody
/// will un-export), `undo` runs at once.
pub(crate) fn deliver_or_undo<T>(
    value: T,
    tx: tokio::sync::oneshot::Sender<T>,
    needs_undo: impl FnOnce(&T) -> bool,
    undo: impl FnOnce(),
) {
    if let Err(value) = tx.send(value) {
        if needs_undo(&value) {
            undo();
        }
    }
}

/// One capture: take the turn (or answer `busy`), wait for the portal, then
/// read the file on a blocking thread for at most `read_limit`. A read past
/// its deadline is `failed`; its late result is dropped with the task's
/// handle. The turn is released when this returns, on every path.
pub(crate) async fn capture_with<P, R>(
    gate: &CaptureGate,
    portal: P,
    read: R,
    read_limit: Duration,
) -> CaptureOutcome
where
    P: std::future::Future<Output = PortalEnd>,
    R: FnOnce(&Path) -> Result<Vec<u8>, ReadRefusal> + Send + 'static,
{
    let Some(_turn) = gate.begin() else {
        return CaptureOutcome::Busy;
    };
    let end = portal.await;
    let task = tokio::task::spawn_blocking(move || outcome_for(end, read));
    match with_deadline(task, read_limit).await {
        Some(Ok(outcome)) => outcome,
        _ => CaptureOutcome::Failed,
    }
}

/// Ask `attempt` within `limit`; if it timed out (a portal still starting on
/// first use), wait `pause` and ask once more. A plain answer is final.
pub(crate) async fn probe_twice<F, Fut>(mut attempt: F, limit: Duration, pause: Duration) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    if let Some(answer) = with_deadline(attempt(), limit).await {
        return answer;
    }
    tokio::time::sleep(pause).await;
    with_deadline(attempt(), limit).await.unwrap_or(false)
}

/// The portal's AvailableTargets bits (1 screen, 2 window, 4 area, 8 active
/// window): ask for the area and window choices the portal offers, or leave
/// the choice to the dialog when it offers neither.
pub(crate) fn wanted_targets(available: u32) -> Option<u32> {
    let wanted = available & (2 | 4);
    (wanted != 0).then_some(wanted)
}

/// The object path under which the portal creates this connection's request
/// objects: the unique name without `:`, with `.` as `_`.
pub(crate) fn request_parent_path(unique_name: &str) -> Option<String> {
    let name = unique_name.strip_prefix(':')?;
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-') {
        return None;
    }
    Some(format!("/org/freedesktop/portal/desktop/request/{}", name.replace('.', "_")))
}

/// The child object names in an Introspect answer, keeping only names that
/// are one valid path element.
pub(crate) fn child_nodes(xml: &str) -> Vec<String> {
    let marker = "<node name=\"";
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(at) = rest.find(marker) {
        rest = &rest[at + marker.len()..];
        let Some(end) = rest.find('"') else { break };
        let name = &rest[..end];
        if !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            out.push(name.to_string());
        }
        rest = &rest[end..];
    }
    out
}

/// Can this computer capture the screen from Assist? The picker shows the
/// Capture screen button only on `true`, and asks again after a failure.
#[tauri::command]
pub(crate) async fn capture_available(window: tauri::WebviewWindow) -> bool {
    if crate::ipc::message::deny_message_window(window.label()).is_err()
        || !capture_window_allowed(window.label())
    {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        linux::available().await
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Open the desktop's own capture dialog and wait for the person's choice.
/// Answers the accepted PNG, or one plain outcome.
#[tauri::command]
pub(crate) async fn capture_screen(window: tauri::WebviewWindow) -> CaptureOutcome {
    if crate::ipc::message::deny_message_window(window.label()).is_err()
        || !capture_window_allowed(window.label())
    {
        return CaptureOutcome::Unavailable;
    }
    #[cfg(target_os = "linux")]
    {
        // The file is read off the async runtime (blocking I/O), bounded by
        // READ_DEADLINE.
        capture_with(
            &GATE,
            linux::capture(&window),
            |path| read_capture(path, CAPTURE_MAX_BYTES),
            READ_DEADLINE,
        )
        .await
    }
    #[cfg(not(target_os = "linux"))]
    {
        CaptureOutcome::Unavailable
    }
}

#[cfg(test)]
mod tests;
