//! The real full screen state of a session window on Linux (#15168).
//!
//! The page makes its window full screen with Tauri's `setFullscreen`. Reading
//! it back that way does not work here: tao keeps what the app last asked for
//! and does not follow the window manager, whose own full screen key would
//! leave the viewer's button and shortcut the wrong way round. GDK has the
//! state the window manager reports.

use gtk::gdk::WindowState;
use gtk::prelude::*;
use tauri::{Emitter, WebviewWindow};

/// Sent to a window after its full screen state changed.
const CHANGED_EVENT: &str = "window-fullscreen-changed";

/// Tell the page of `window` about every change, whoever made it.
pub(crate) fn watch(window: &WebviewWindow) {
    let watched = window.clone();
    // GTK objects may only be touched on the main thread.
    let result = window.run_on_main_thread(move || {
        let gtk_window = match watched.gtk_window() {
            Ok(gtk_window) => gtk_window,
            Err(err) => {
                eprintln!("Cannot watch full screen of {}: {err}", watched.label());
                return;
            }
        };
        gtk_window.connect_window_state_event(move |_, event| {
            if event.changed_mask().contains(WindowState::FULLSCREEN) {
                if let Err(err) = watched.emit_to(watched.label(), CHANGED_EVENT, ()) {
                    eprintln!("Cannot report full screen of {}: {err}", watched.label());
                }
            }
            gtk::glib::Propagation::Proceed
        });
    });
    if let Err(err) = result {
        eprintln!("Cannot watch full screen of {}: {err}", window.label());
    }
}

/// Whether the calling window is in full screen now. Not async, so that Tauri
/// runs it on the main thread.
#[tauri::command]
pub(crate) fn is_window_fullscreen(window: WebviewWindow) -> Result<bool, String> {
    let gtk_window = window.gtk_window().map_err(|err| err.to_string())?;
    // No GDK window yet means it was never shown.
    Ok(gtk_window
        .window()
        .is_some_and(|gdk| gdk.state().contains(WindowState::FULLSCREEN)))
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    /// Only session windows, only on Linux, may change full screen from the page.
    #[test]
    fn full_screen_is_allowed_for_linux_session_windows_only() {
        let own: Value =
            serde_json::from_str(include_str!("../capabilities/linux-fullscreen.json")).unwrap();
        assert_eq!(own["platforms"], json!(["linux"]));
        assert_eq!(own["windows"], json!(["session-*"]));
        assert_eq!(
            own["permissions"],
            json!(["core:window:allow-set-fullscreen"])
        );
        let default = include_str!("../capabilities/default.json");
        assert!(!default.contains("fullscreen"), "{default}");
    }
}
