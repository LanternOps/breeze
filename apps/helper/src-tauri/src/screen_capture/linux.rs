//! The xdg-desktop-portal Screenshot request (#13495).
//!
//! The portal's own dialog (GNOME Shell's screenshot UI, KDE's, ...) takes
//! the screenshot where the person points: an area, a window or a screen.
//! Assist sees only the answer: a URI naming the file the desktop saved.
//!
//! - **Available** means the portal front end on the session bus exports
//!   the Screenshot interface at version 2 or later, the version where the
//!   `interactive` option is supported. A missing interface is reported by
//!   ashpd as "portal not found" (no backend implements it), and any other
//!   failure to read the version as version 1: both read as unavailable. The
//!   portal may be D-Bus activated on first use, so a probe that runs out of
//!   time is tried once more after a short pause (`probe_twice`).
//! - **Parent window.** The dialog is parented to the Assist window: its X11
//!   id, or on Wayland a handle exported through GTK's xdg-foreign support
//!   and un-exported when the request ends. GTK is reached through its C
//!   symbols, looked up at run time, so a GTK without Wayland support simply
//!   gives no parent.
//! - **Options.** `interactive` and `modal`; on version 3, the area and
//!   window targets the portal advertises.
//! - **Deadline.** A dialog left open past `CAPTURE_DEADLINE` is closed:
//!   `Request.Close` on this connection's open request objects, then the
//!   private connection is dropped, which the portal also treats as an end.

use std::ffi::{c_char, c_int, c_ulong, c_void, CStr};
use std::sync::Mutex;
use std::time::Duration;

use ashpd::desktop::screenshot::{AvailableTargets, Screenshot, ScreenshotProxy};
use ashpd::desktop::ResponseError;
use ashpd::zbus::Connection;
use ashpd::{PortalError, WindowIdentifier};
use tokio::sync::oneshot;

use super::{PortalEnd, CAPTURE_DEADLINE};

/// How long one probe may take: the picker waits on it to show the button.
const PROBE_DEADLINE: Duration = Duration::from_secs(3);
/// The pause before the one retry of a probe that ran out of time.
const PROBE_RETRY_PAUSE: Duration = Duration::from_secs(2);
/// Connecting and reading the portal's version before the dialog opens.
const SETUP_DEADLINE: Duration = Duration::from_secs(5);
/// Waiting for GTK to export the Wayland handle.
const EXPORT_DEADLINE: Duration = Duration::from_secs(2);

const PORTAL_DEST: &str = "org.freedesktop.portal.Desktop";

/// The Screenshot interface version, or `None` without a session bus.
async fn screenshot_version(conn: Connection) -> Option<u32> {
    ScreenshotProxy::with_connection(conn).await.ok().map(|p| p.version())
}

pub(super) async fn available() -> bool {
    super::probe_twice(
        || async {
            let Ok(conn) = Connection::session().await else { return false };
            screenshot_version(conn).await.is_some_and(|v| v >= 2)
        },
        PROBE_DEADLINE,
        PROBE_RETRY_PAUSE,
    )
    .await
}

/// How an ashpd error ends the request.
fn end_for_error(err: &ashpd::Error) -> PortalEnd {
    match err {
        ashpd::Error::Response(ResponseError::Cancelled) => PortalEnd::Cancelled,
        ashpd::Error::Portal(PortalError::Cancelled(_)) => PortalEnd::Cancelled,
        ashpd::Error::Response(ResponseError::Other) | ashpd::Error::Portal(_) => PortalEnd::Refused,
        ashpd::Error::RequiresVersion(..) | ashpd::Error::PortalNotFound(_) => PortalEnd::NoBackend,
        ashpd::Error::Zbus(ashpd::zbus::Error::MethodError(name, _, _)) => {
            match name.as_str() {
                "org.freedesktop.DBus.Error.ServiceUnknown"
                | "org.freedesktop.DBus.Error.UnknownMethod"
                | "org.freedesktop.DBus.Error.UnknownInterface"
                | "org.freedesktop.DBus.Error.UnknownObject" => PortalEnd::NoBackend,
                _ => PortalEnd::Broken,
            }
        }
        _ => PortalEnd::Broken,
    }
}

pub(super) async fn capture(window: &tauri::WebviewWindow) -> PortalEnd {
    // A private connection: its request objects are only ours, and dropping
    // it ends anything still open.
    let conn = match super::with_deadline(Connection::session(), SETUP_DEADLINE).await {
        Some(Ok(conn)) => conn,
        _ => return PortalEnd::NoBackend,
    };
    let proxy = match super::with_deadline(ScreenshotProxy::with_connection(conn.clone()), SETUP_DEADLINE).await {
        Some(Ok(proxy)) => proxy,
        _ => return PortalEnd::NoBackend,
    };
    if proxy.version() < 2 {
        return PortalEnd::NoBackend;
    }
    let targets = if proxy.version() >= 3 {
        match super::with_deadline(proxy.available_targets(), SETUP_DEADLINE).await {
            Some(Ok(t)) => super::wanted_targets(t.bits()).map(AvailableTargets::from_bits_truncate),
            _ => None,
        }
    } else {
        None
    };
    drop(proxy);

    let mut parent = Parent::export(window).await;
    let request = Screenshot::request()
        .identifier(parent.identifier.take())
        .interactive(true)
        .modal(true)
        .target(targets)
        .connection(Some(conn.clone()));
    let answer = super::with_deadline(
        async move { request.send().await.and_then(|r| r.response()) },
        CAPTURE_DEADLINE,
    )
    .await;
    let end = match answer {
        Some(Ok(shot)) => PortalEnd::Picked(shot.uri().as_str().to_owned()),
        Some(Err(err)) => end_for_error(&err),
        None => {
            close_open_requests(&conn).await;
            PortalEnd::TimedOut
        }
    };
    drop(parent);
    end
}

/// Close every request object the portal holds for this connection. Best
/// effort: the connection is dropped right after, which ends them too.
async fn close_open_requests(conn: &Connection) {
    let Some(parent) = conn.unique_name().and_then(|n| super::request_parent_path(n.as_str())) else {
        return;
    };
    let introspected = super::with_deadline(
        conn.call_method(
            Some(PORTAL_DEST),
            parent.as_str(),
            Some("org.freedesktop.DBus.Introspectable"),
            "Introspect",
            &(),
        ),
        SETUP_DEADLINE,
    )
    .await;
    let Some(Ok(message)) = introspected else { return };
    let Ok(xml) = message.body().deserialize::<String>() else { return };
    for child in super::child_nodes(&xml) {
        let path = format!("{parent}/{child}");
        let _ = super::with_deadline(
            conn.call_method(
                Some(PORTAL_DEST),
                path.as_str(),
                Some("org.freedesktop.portal.Request"),
                "Close",
                &(),
            ),
            SETUP_DEADLINE,
        )
        .await;
    }
}

// ── The dialog's parent window ──────────────────────────────────────────

type ExportedFn = unsafe extern "C" fn(*mut c_void, *const c_char, *mut c_void);
type DestroyFn = unsafe extern "C" fn(*mut c_void);
type ExportHandleFn = unsafe extern "C" fn(*mut c_void, ExportedFn, *mut c_void, DestroyFn) -> c_int;
type UnexportHandleFn = unsafe extern "C" fn(*mut c_void);
type GetXidFn = unsafe extern "C" fn(*mut c_void) -> c_ulong;

/// Where GTK delivers the exported handle; freed by GTK's destroy notify,
/// or by us when the export is refused.
type HandleSlot = Mutex<Option<oneshot::Sender<String>>>;

/// A GDK 3 function by name, looked up in the process (GTK is already
/// loaded by Tauri). `None` when this GTK build lacks it.
fn gdk_symbol(name: &CStr) -> Option<*mut c_void> {
    // SAFETY: dlsym with RTLD_DEFAULT and a NUL-terminated name only reads.
    let p = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
    (!p.is_null()).then_some(p)
}

unsafe extern "C" fn on_exported(_window: *mut c_void, handle: *const c_char, data: *mut c_void) {
    if data.is_null() || handle.is_null() {
        return;
    }
    // SAFETY: `data` is the HandleSlot we leaked for this export; GTK keeps
    // it alive until it calls `free_slot`. `handle` is a NUL-terminated
    // string GTK owns for the duration of the call.
    let slot = unsafe { &*(data as *const HandleSlot) };
    let handle = unsafe { CStr::from_ptr(handle) }.to_string_lossy().into_owned();
    if let Some(tx) = slot.lock().ok().and_then(|mut s| s.take()) {
        let _ = tx.send(handle);
    }
}

unsafe extern "C" fn free_slot(data: *mut c_void) {
    if !data.is_null() {
        // SAFETY: `data` came from Box::into_raw in `start_export` and GTK
        // calls this destroy notify once.
        drop(unsafe { Box::from_raw(data as *mut HandleSlot) });
    }
}

enum Started {
    X11(c_ulong),
    Wayland(oneshot::Receiver<String>),
    None,
}

/// On the GTK main thread: the X11 id, or start the Wayland export.
fn start_export(window: &tauri::WebviewWindow) -> Started {
    use gtk::glib::prelude::*;
    use gtk::prelude::*;
    let Ok(gtk_window) = window.gtk_window() else { return Started::None };
    let Some(gdk_window) = gtk_window.window() else { return Started::None };
    let ptr = gdk_window.as_ptr() as *mut c_void;
    match gdk_window.type_().name() {
        "GdkX11Window" => {
            let Some(f) = gdk_symbol(c"gdk_x11_window_get_xid") else { return Started::None };
            // SAFETY: the symbol is GDK's `Window gdk_x11_window_get_xid(GdkWindow *)`,
            // called on the main thread with a live X11 GdkWindow.
            let get_xid: GetXidFn = unsafe { std::mem::transmute::<*mut c_void, GetXidFn>(f) };
            match unsafe { get_xid(ptr) } {
                0 => Started::None,
                xid => Started::X11(xid),
            }
        }
        "GdkWaylandWindow" => {
            let Some(f) = gdk_symbol(c"gdk_wayland_window_export_handle") else { return Started::None };
            // SAFETY: GDK's `gboolean gdk_wayland_window_export_handle(GdkWindow *,
            // GdkWaylandWindowExported, gpointer, GDestroyNotify)` (GTK 3.22+).
            let export: ExportHandleFn = unsafe { std::mem::transmute::<*mut c_void, ExportHandleFn>(f) };
            let (tx, rx) = oneshot::channel();
            let slot: *mut HandleSlot = Box::into_raw(Box::new(Mutex::new(Some(tx))));
            // SAFETY: main thread, live Wayland GdkWindow; `slot` stays valid
            // until GTK calls `free_slot`.
            let ok = unsafe { export(ptr, on_exported, slot as *mut c_void, free_slot) };
            if ok == 0 {
                // Refused before GTK kept the slot: free it here.
                // SAFETY: GTK did not take ownership of `slot`.
                unsafe { free_slot(slot as *mut c_void) };
                return Started::None;
            }
            Started::Wayland(rx)
        }
        _ => Started::None,
    }
}

/// On the GTK main thread: drop the Wayland export started above.
fn unexport(window: &tauri::WebviewWindow) {
    use gtk::glib::prelude::*;
    use gtk::prelude::*;
    let Ok(gtk_window) = window.gtk_window() else { return };
    let Some(gdk_window) = gtk_window.window() else { return };
    if gdk_window.type_().name() != "GdkWaylandWindow" {
        return;
    }
    let Some(f) = gdk_symbol(c"gdk_wayland_window_unexport_handle") else { return };
    // SAFETY: GDK's `void gdk_wayland_window_unexport_handle(GdkWindow *)`,
    // main thread, the window whose handle was exported.
    let unexport: UnexportHandleFn = unsafe { std::mem::transmute::<*mut c_void, UnexportHandleFn>(f) };
    unsafe { unexport(gdk_window.as_ptr() as *mut c_void) };
}

/// The Assist window as the dialog's parent, for as long as the request runs.
struct Parent {
    identifier: Option<WindowIdentifier>,
    /// Set when a Wayland export was started and must be undone.
    exported: Option<tauri::WebviewWindow>,
}

impl Parent {
    async fn export(window: &tauri::WebviewWindow) -> Parent {
        let none = Parent { identifier: None, exported: None };
        let (tx, rx) = oneshot::channel();
        let w = window.clone();
        if window
            .run_on_main_thread(move || {
                // If the waiter below already gave up, nobody will undo a
                // Wayland export: undo it here, at once.
                super::deliver_or_undo(
                    start_export(&w),
                    tx,
                    |started| matches!(started, Started::Wayland(_)),
                    || unexport(&w),
                );
            })
            .is_err()
        {
            return none;
        }
        match super::with_deadline(rx, EXPORT_DEADLINE).await {
            Some(Ok(Started::X11(xid))) => Parent { identifier: Some(WindowIdentifier::from_xid(xid)), exported: None },
            Some(Ok(Started::Wayland(handle))) => {
                let exported = Some(window.clone());
                match super::with_deadline(handle, EXPORT_DEADLINE).await {
                    Some(Ok(h)) if !h.is_empty() => Parent {
                        identifier: Some(WindowIdentifier::from_xdg_foreign_exported(h)),
                        exported,
                    },
                    // No handle in time: no parent, but the export is undone.
                    _ => Parent { identifier: None, exported },
                }
            }
            _ => none,
        }
    }
}

impl Drop for Parent {
    fn drop(&mut self) {
        if let Some(w) = self.exported.take() {
            let target = w.clone();
            let _ = w.run_on_main_thread(move || unexport(&target));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_map_to_how_the_request_ended() {
        assert_eq!(end_for_error(&ashpd::Error::Response(ResponseError::Cancelled)), PortalEnd::Cancelled);
        assert_eq!(
            end_for_error(&ashpd::Error::Portal(PortalError::Cancelled("x".into()))),
            PortalEnd::Cancelled
        );
        assert_eq!(end_for_error(&ashpd::Error::Response(ResponseError::Other)), PortalEnd::Refused);
        assert_eq!(
            end_for_error(&ashpd::Error::Portal(PortalError::NotAllowed("x".into()))),
            PortalEnd::Refused
        );
        assert_eq!(end_for_error(&ashpd::Error::RequiresVersion(3, 1)), PortalEnd::NoBackend);
        assert_eq!(end_for_error(&ashpd::Error::NoResponse), PortalEnd::Broken);
    }
}
