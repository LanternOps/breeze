//! Bringing an open viewer window back to the front.

/// The window calls [`bring_to_front`] needs, so a test can record them without
/// a real window.
pub(crate) trait FrontWindow {
    fn is_minimized(&self) -> tauri::Result<bool>;
    fn unminimize(&self) -> tauri::Result<()>;
    fn set_focus(&self) -> tauri::Result<()>;
}

impl FrontWindow for tauri::WebviewWindow {
    fn is_minimized(&self) -> tauri::Result<bool> {
        tauri::WebviewWindow::is_minimized(self)
    }
    fn unminimize(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::unminimize(self)
    }
    fn set_focus(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::set_focus(self)
    }
}

/// Restore the window if it is minimized, then focus it.
///
/// A focus request alone leaves a minimized window minimized. A window that is
/// not minimized is never restored, so a maximized or full screen session keeps
/// its state.
///
/// A failed restore is logged and the focus is still asked for. The result is
/// that of the request, for the caller to report. `Ok` does not promise the
/// focus: tao or the window system can still leave it out.
///
/// Call it on the main thread and with no state lock held: like `set_focus()`,
/// a restore can re-enter Tauri command handlers that need those locks.
pub(crate) fn bring_to_front(window: &impl FrontWindow) -> tauri::Result<()> {
    match window.is_minimized() {
        Ok(true) => {
            if let Err(err) = window.unminimize() {
                eprintln!("Failed to restore a minimized window: {err}");
            }
        }
        Ok(false) => {}
        Err(err) => eprintln!("Failed to read the minimized state of a window: {err}"),
    }
    window.set_focus()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    /// Records the calls. Its restore is the plain Windows one: on a window
    /// that is not minimized it undoes maximized or full screen.
    #[derive(Default)]
    struct FakeWindow {
        minimized: bool,
        /// Maximized or full screen.
        large: Cell<bool>,
        is_minimized_fails: bool,
        unminimize_fails: bool,
        set_focus_fails: bool,
        calls: RefCell<Vec<&'static str>>,
    }

    impl FakeWindow {
        fn record(&self, call: &'static str, fails: bool) -> tauri::Result<()> {
            self.calls.borrow_mut().push(call);
            if fails {
                return Err(tauri::Error::WindowNotFound);
            }
            Ok(())
        }
    }

    impl FrontWindow for FakeWindow {
        fn is_minimized(&self) -> tauri::Result<bool> {
            self.record("is_minimized", self.is_minimized_fails)?;
            Ok(self.minimized)
        }
        fn unminimize(&self) -> tauri::Result<()> {
            self.record("unminimize", self.unminimize_fails)?;
            if !self.minimized {
                self.large.set(false);
            }
            Ok(())
        }
        fn set_focus(&self) -> tauri::Result<()> {
            self.record("set_focus", self.set_focus_fails)
        }
    }

    #[test]
    fn a_minimized_window_is_restored_then_focused() {
        let window = FakeWindow {
            minimized: true,
            ..Default::default()
        };
        assert!(bring_to_front(&window).is_ok());
        assert_eq!(
            *window.calls.borrow(),
            ["is_minimized", "unminimize", "set_focus"]
        );
    }

    #[test]
    fn a_maximized_or_full_screen_window_keeps_its_state() {
        let window = FakeWindow {
            large: Cell::new(true),
            ..Default::default()
        };
        assert!(bring_to_front(&window).is_ok());
        assert_eq!(*window.calls.borrow(), ["is_minimized", "set_focus"]);
        assert!(window.large.get());
    }

    #[test]
    fn an_unknown_minimized_state_still_focuses() {
        let window = FakeWindow {
            minimized: true,
            is_minimized_fails: true,
            ..Default::default()
        };
        assert!(bring_to_front(&window).is_ok());
        assert_eq!(*window.calls.borrow(), ["is_minimized", "set_focus"]);
    }

    #[test]
    fn a_failed_restore_still_focuses() {
        let window = FakeWindow {
            minimized: true,
            unminimize_fails: true,
            ..Default::default()
        };
        assert!(bring_to_front(&window).is_ok());
        assert_eq!(
            *window.calls.borrow(),
            ["is_minimized", "unminimize", "set_focus"]
        );
    }

    #[test]
    fn a_failed_focus_is_reported_to_the_caller() {
        let window = FakeWindow {
            set_focus_fails: true,
            ..Default::default()
        };
        assert!(bring_to_front(&window).is_err());
    }

    /// No place in lib.rs focuses a window without restoring it first.
    #[test]
    fn every_focus_in_lib_goes_through_bring_to_front() {
        let lib = include_str!("lib.rs")
            .split("\nmod tests {")
            .next()
            .unwrap();
        assert!(!lib.contains(".set_focus()"), "a direct focus in lib.rs");
        for (function, places) in [
            ("focus_any_session_window", 1),
            ("route_deep_link", 3),
            ("show_idle_window", 1),
            ("request_quit", 1),
        ] {
            let start = lib.find(&format!("\nfn {function}(")).expect(function);
            let body = &lib[start..];
            let body = &body[..body.find("\n}\n").expect(function)];
            assert_eq!(
                body.matches("= bring_to_front(").count(),
                places,
                "{function}"
            );
        }
    }
}
