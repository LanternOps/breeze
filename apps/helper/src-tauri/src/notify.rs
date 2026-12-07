//! OS notifications Assist raises itself (#13240 W03, spec §2 and §10).
//!
//! Text comes only from the shared catalog (`notify.*` in `common.json`),
//! with typed parameters; no server text is ever shown. A notification
//! never opens a window by itself: only the person's click on it may.
//!
//! The first-run notice is raised once per OS account, when the policy turns
//! it on (`first_run_notice` in `helper_config.yaml`). A marker file in the
//! per-user app data directory records that it was raised.

use std::io::ErrorKind;
use std::path::Path;

use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::chrome;

/// The marker file name in the per-user app data directory.
pub(crate) const FIRST_RUN_MARKER: &str = "first-run-notice";

/// How long the first-run notice waits for the MSP's name to arrive from
/// the agent before it is raised with the generic title.
pub(crate) const FIRST_RUN_IDENTITY_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// A notice Assist may raise. Request replies join with W08 (Task 35).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Notice {
    FirstRun,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NoticeText {
    pub title: String,
    pub body: String,
}

/// The catalog text of `notice` in `locale`, naming the MSP when known.
pub(crate) fn notice_text(notice: Notice, locale: &str, partner_name: Option<&str>) -> NoticeText {
    match notice {
        Notice::FirstRun => NoticeText {
            title: match partner_name.map(str::trim).filter(|n| !n.is_empty()) {
                Some(name) => chrome::chrome_string("notify.firstRun.title", locale, &[("name", name)]),
                None => chrome::chrome_string("notify.firstRun.titleGeneric", locale, &[]),
            },
            body: chrome::chrome_string("notify.firstRun.body", locale, &[]),
        },
    }
}

/// Whether to raise the first-run notice now, recording it in `dir` so it is
/// raised once per account. Off means silent and records nothing, so turning
/// the setting on later still shows it once. A marker that cannot be written
/// means no notice: never one on every start.
pub(crate) fn claim_first_run(dir: &Path, enabled: bool) -> bool {
    if !enabled {
        return false;
    }
    if let Err(e) = std::fs::create_dir_all(dir) {
        eprintln!("[helper] first-run notice: app data directory unavailable: {e}");
        return false;
    }
    match std::fs::OpenOptions::new().write(true).create_new(true).open(dir.join(FIRST_RUN_MARKER)) {
        Ok(_) => true,
        Err(e) if e.kind() == ErrorKind::AlreadyExists => false,
        Err(e) => {
            eprintln!("[helper] first-run notice: marker not written: {e}");
            false
        }
    }
}

/// Raise `notice` as an OS notification. Never shows or focuses a window.
pub fn show_notice(app: &AppHandle, notice: Notice, partner_name: Option<&str>) {
    let text = notice_text(notice, crate::load_helper_config().ui_locale(), partner_name);
    if let Err(e) = app.notification().builder().title(&text.title).body(&text.body).show() {
        eprintln!("[helper] notification not shown: {e}");
    }
}

/// The first-run notice, from app setup: waits off the main thread for the
/// MSP's name (or `FIRST_RUN_IDENTITY_WAIT`), then raises it once.
pub(crate) fn spawn_first_run_notice(app: &AppHandle, enabled: bool) {
    if !enabled {
        return;
    }
    let Ok(dir) = app.path().app_local_data_dir() else {
        eprintln!("[helper] first-run notice: no app data directory");
        return;
    };
    if dir.join(FIRST_RUN_MARKER).exists() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let started = std::time::Instant::now();
        let partner = loop {
            let name = partner_name(&app);
            if name.is_some() || started.elapsed() >= FIRST_RUN_IDENTITY_WAIT {
                break name;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        };
        // Re-read the setting: the policy may have changed while waiting.
        if claim_first_run(&dir, crate::load_helper_config().first_run_notice) {
            show_notice(&app, Notice::FirstRun, partner.as_deref());
        }
    });
}

/// The partner name from the agent's branding sync, when one has arrived.
fn partner_name(app: &AppHandle) -> Option<String> {
    let bridge = app.try_state::<std::sync::Arc<crate::ipc::prompt::PromptBridge>>()?;
    let name = bridge.tracker().identity()?.partner_name.clone();
    name
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("breeze-assist-notify-{tag}-{}-{nanos}", std::process::id()))
    }

    #[test]
    fn first_run_notice_fires_once_per_account() {
        let account_a = scratch("a");
        let account_b = scratch("b");
        assert!(claim_first_run(&account_a, true), "first start raises it");
        assert!(!claim_first_run(&account_a, true), "second start is silent");
        assert!(!claim_first_run(&account_a, true));
        assert!(claim_first_run(&account_b, true), "another account gets its own notice");
        assert!(account_a.join(FIRST_RUN_MARKER).exists());
        let _ = std::fs::remove_dir_all(account_a);
        let _ = std::fs::remove_dir_all(account_b);
    }

    #[test]
    fn first_run_notice_is_silent_when_the_setting_is_off() {
        let dir = scratch("off");
        assert!(!claim_first_run(&dir, false));
        assert!(!dir.join(FIRST_RUN_MARKER).exists(), "off records nothing");
        assert!(claim_first_run(&dir, true), "turned on later, it shows once");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn first_run_notice_is_silent_when_the_marker_cannot_be_written() {
        let dir = scratch("blocked");
        std::fs::write(&dir, b"a file where the directory should be").unwrap();
        assert!(!claim_first_run(&dir, true));
        assert!(!claim_first_run(&dir, true));
        let _ = std::fs::remove_file(dir);
    }

    #[test]
    fn notice_text_comes_from_the_catalog_with_the_partner_name() {
        let t = notice_text(Notice::FirstRun, "en", Some("Northwind IT"));
        assert_eq!(t.title, "Northwind IT Support is on this computer");
        assert_eq!(t.body, "Open it from the tray when you need help.");
        let generic = notice_text(Notice::FirstRun, "en", None);
        assert_eq!(generic.title, "Breeze Assist is on this computer");
        assert_eq!(notice_text(Notice::FirstRun, "en", Some("  ")).title, generic.title);
        let de = notice_text(Notice::FirstRun, "de-DE", Some("Northwind IT"));
        assert_eq!(de.title, chrome::chrome_string("notify.firstRun.title", "de-DE", &[("name", "Northwind IT")]));
        assert_ne!(de.body, t.body);
        // A name is a value, never re-read as a placeholder.
        assert_eq!(notice_text(Notice::FirstRun, "en", Some("{name}")).title, "{name} Support is on this computer");
    }

    // The notice is raised from Rust; no webview may raise one.
    #[test]
    fn no_capability_grants_a_notification_permission() {
        for (name, cap) in [
            ("default.json", include_str!("../capabilities/default.json")),
            ("endpoint-chat.json", include_str!("../capabilities/endpoint-chat.json")),
            ("message-card.json", include_str!("../capabilities/message-card.json")),
            ("prompt-card.json", include_str!("../capabilities/prompt-card.json")),
        ] {
            let v: serde_json::Value = serde_json::from_str(cap).unwrap();
            for p in v["permissions"].as_array().unwrap() {
                let id = p.as_str().or_else(|| p["identifier"].as_str()).unwrap_or_default();
                assert!(!id.starts_with("notification:"), "{name} grants {id}");
            }
        }
    }

    // Spec §2: Assist never opens itself. Raising a notice touches no window.
    #[test]
    fn notices_never_open_a_window() {
        let src = include_str!("notify.rs").split("\n#[cfg(test)]").next().unwrap();
        for forbidden in ["show_window(", "get_webview_window", "set_focus", "unminimize", "WebviewWindowBuilder"] {
            assert!(!src.contains(forbidden), "notify.rs must not call {forbidden}");
        }
    }
}
