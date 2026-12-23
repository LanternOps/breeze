//! Bringing the main Assist window to the front, and hiding it to the tray.

/// The window calls this module needs, so a test can record them without a real
/// window.
pub(crate) trait MainWindow {
    fn is_minimized(&self) -> tauri::Result<bool>;
    fn unminimize(&self) -> tauri::Result<()>;
    fn minimize(&self) -> tauri::Result<()>;
    fn show(&self) -> tauri::Result<()>;
    fn hide(&self) -> tauri::Result<()>;
    fn set_focus(&self) -> tauri::Result<()>;
}

impl MainWindow for tauri::WebviewWindow {
    fn is_minimized(&self) -> tauri::Result<bool> {
        tauri::WebviewWindow::is_minimized(self)
    }
    fn unminimize(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::unminimize(self)
    }
    fn minimize(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::minimize(self)
    }
    fn show(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::show(self)
    }
    fn hide(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::hide(self)
    }
    fn set_focus(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::set_focus(self)
    }
}

/// Restore the window if it is minimized, then show and focus it.
///
/// - `show()` and `set_focus()` leave a minimized window minimized, and tao
///   drops a focus request for one, so the restore is a step of its own.
/// - Only a minimized window is restored. A plain Windows restore
///   (`SW_RESTORE`) shrinks a maximized window. The locked tao skips that call
///   itself; the check here keeps the rule independent of its version.
/// - Restore before show. The window can be hidden and minimized at once
///   (minimized, then closed to the tray). On Windows tao's restore reads the
///   real minimized state first, while its show rewrites the window style from
///   a cached one.
///
/// Each step is best effort: a failure is logged and the next one still runs.
pub(crate) fn bring_to_front(window: &impl MainWindow) {
    match window.is_minimized() {
        Ok(true) => {
            if let Err(e) = window.unminimize() {
                eprintln!("[helper] Failed to unminimize window: {}", e);
            }
        }
        Ok(false) => {}
        Err(e) => eprintln!("[helper] Failed to read the minimized state: {}", e),
    }
    if let Err(e) = window.show() {
        eprintln!("[helper] Failed to show window: {}", e);
    }
    if let Err(e) = window.set_focus() {
        eprintln!("[helper] Failed to focus window: {}", e);
    }
}

/// Hide the window to the tray, so that [`bring_to_front`] can bring it back.
pub(crate) fn hide_to_tray(window: &impl MainWindow) {
    hide(window, cfg!(windows));
}

/// `sync_minimized` is for Windows only. tao hides a window by rewriting its
/// style from a cached minimized state, which misses a minimize that did not
/// come through the title bar, the taskbar or tao itself. The window would then
/// lose its minimized mark but keep its place outside the screen, and
/// [`bring_to_front`] would not restore it. Minimizing a window that is already
/// minimized only corrects that cache.
fn hide(window: &impl MainWindow, sync_minimized: bool) {
    if sync_minimized {
        match window.is_minimized() {
            Ok(true) => {
                if let Err(e) = window.minimize() {
                    eprintln!("[helper] Failed to keep the minimized state: {}", e);
                }
            }
            Ok(false) => {}
            Err(e) => eprintln!("[helper] Failed to read the minimized state: {}", e),
        }
    }
    if let Err(e) = window.hide() {
        eprintln!("[helper] Failed to hide window: {}", e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    /// Records the calls. Its restore is the plain Windows one: on a window
    /// that is not minimized it undoes maximized.
    #[derive(Default)]
    struct FakeWindow {
        minimized: Cell<bool>,
        maximized: Cell<bool>,
        is_minimized_fails: bool,
        unminimize_fails: bool,
        minimize_fails: bool,
        show_fails: bool,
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

    impl MainWindow for FakeWindow {
        fn is_minimized(&self) -> tauri::Result<bool> {
            self.record("is_minimized", self.is_minimized_fails)?;
            Ok(self.minimized.get())
        }
        fn unminimize(&self) -> tauri::Result<()> {
            self.record("unminimize", self.unminimize_fails)?;
            if !self.minimized.replace(false) {
                self.maximized.set(false);
            }
            Ok(())
        }
        fn minimize(&self) -> tauri::Result<()> {
            self.record("minimize", self.minimize_fails)
        }
        fn show(&self) -> tauri::Result<()> {
            self.record("show", self.show_fails)
        }
        fn hide(&self) -> tauri::Result<()> {
            self.record("hide", false)
        }
        fn set_focus(&self) -> tauri::Result<()> {
            self.record("set_focus", false)
        }
    }

    fn calls_for(window: &FakeWindow) -> Vec<&'static str> {
        bring_to_front(window);
        window.calls.borrow().clone()
    }

    #[test]
    fn a_minimized_window_is_restored_then_shown_then_focused() {
        let window = FakeWindow {
            minimized: Cell::new(true),
            ..Default::default()
        };
        assert_eq!(
            calls_for(&window),
            ["is_minimized", "unminimize", "show", "set_focus"]
        );
        assert!(!window.minimized.get());
    }

    #[test]
    fn a_window_that_is_not_minimized_is_only_shown_and_focused() {
        let window = FakeWindow::default();
        assert_eq!(calls_for(&window), ["is_minimized", "show", "set_focus"]);
    }

    #[test]
    fn a_maximized_window_stays_maximized() {
        let window = FakeWindow {
            maximized: Cell::new(true),
            ..Default::default()
        };
        assert_eq!(calls_for(&window), ["is_minimized", "show", "set_focus"]);
        assert!(window.maximized.get());
    }

    #[test]
    fn an_unknown_minimized_state_still_shows_and_focuses() {
        let window = FakeWindow {
            minimized: Cell::new(true),
            is_minimized_fails: true,
            ..Default::default()
        };
        assert_eq!(calls_for(&window), ["is_minimized", "show", "set_focus"]);
    }

    #[test]
    fn a_failed_restore_still_shows_and_focuses() {
        let window = FakeWindow {
            minimized: Cell::new(true),
            unminimize_fails: true,
            ..Default::default()
        };
        assert_eq!(
            calls_for(&window),
            ["is_minimized", "unminimize", "show", "set_focus"]
        );
    }

    #[test]
    fn a_failed_show_still_focuses() {
        let window = FakeWindow {
            show_fails: true,
            ..Default::default()
        };
        assert_eq!(calls_for(&window), ["is_minimized", "show", "set_focus"]);
    }

    fn hide_calls_for(window: &FakeWindow) -> Vec<&'static str> {
        hide(window, true);
        window.calls.borrow().clone()
    }

    #[test]
    fn hiding_a_minimized_window_keeps_it_known_as_minimized() {
        let window = FakeWindow {
            minimized: Cell::new(true),
            ..Default::default()
        };
        assert_eq!(
            hide_calls_for(&window),
            ["is_minimized", "minimize", "hide"]
        );
    }

    #[test]
    fn hiding_a_window_that_is_not_minimized_never_minimizes_it() {
        let window = FakeWindow::default();
        assert_eq!(hide_calls_for(&window), ["is_minimized", "hide"]);
    }

    #[test]
    fn an_unknown_minimized_state_still_hides() {
        let window = FakeWindow {
            is_minimized_fails: true,
            ..Default::default()
        };
        assert_eq!(hide_calls_for(&window), ["is_minimized", "hide"]);
    }

    #[test]
    fn a_failed_minimize_still_hides() {
        let window = FakeWindow {
            minimized: Cell::new(true),
            minimize_fails: true,
            ..Default::default()
        };
        assert_eq!(
            hide_calls_for(&window),
            ["is_minimized", "minimize", "hide"]
        );
    }

    #[test]
    fn hiding_elsewhere_than_on_windows_only_hides() {
        let window = FakeWindow {
            minimized: Cell::new(true),
            ..Default::default()
        };
        hide(&window, false);
        assert_eq!(*window.calls.borrow(), ["hide"]);
        let prod = include_str!("main_window.rs")
            .split("\nmod tests {")
            .next()
            .unwrap();
        assert!(prod.contains("hide(window, cfg!(windows));"));
    }

    /// The close button and the hide command both hide through `hide_to_tray`.
    #[test]
    fn every_way_to_hide_the_main_window_goes_through_hide_to_tray() {
        let lib = include_str!("lib.rs")
            .split("\nmod tests {")
            .next()
            .unwrap();
        assert!(!lib.contains(".hide()"), "a direct hide in lib.rs");
        for (start, end) in [
            ("\nfn hide_main_window(", "\n}\n"),
            (
                "tauri::WindowEvent::CloseRequested { api, .. } => {",
                "Focused(true)",
            ),
        ] {
            assert_eq!(lib.matches(start).count(), 1, "{start}");
            let body = &lib[lib.find(start).unwrap()..];
            let body = &body[..body.find(end).expect(end)];
            assert!(body.contains("main_window::hide_to_tray(&"), "{body}");
        }
    }

    /// Every way to the main window goes through `show_window`, and it takes
    /// the same path on every system.
    #[test]
    fn show_window_brings_the_main_window_to_the_front_on_every_system() {
        let lib = include_str!("lib.rs");
        let start = lib.find("\nfn show_window(").expect("show_window");
        let body = &lib[start..];
        let body = &body[..body.find("\n}\n").expect("end of show_window")];
        assert!(body.contains("get_webview_window(\"main\")"), "{body}");
        assert!(
            body.contains("main_window::bring_to_front(&window);"),
            "{body}"
        );
        assert!(!body.contains("cfg"), "one path for every system: {body}");
    }
}
