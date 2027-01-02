//! OS notifications Assist raises itself (#13240 W03, spec §2 and §10).
//!
//! Text comes only from the shared catalog (`notify.*` in `common.json`),
//! with typed parameters; no server text is ever shown. A notification
//! never opens a window by itself: only the person's click on it may, which
//! shows Welcome, Requests for a reply, or a targeted started request
//! (`register_notice_click`).
//!
//! The first-run notice is raised once per OS account, when the policy turns
//! it on (`first_run_notice` in `helper_config.yaml`). A marker file in the
//! per-user app data directory records that it was raised.

use std::io::ErrorKind;
use std::path::Path;

use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::{chrome, ui_context};

/// The marker file name in the per-user app data directory.
pub(crate) const FIRST_RUN_MARKER: &str = "first-run-notice";

/// How long the first-run notice waits for the MSP's name to arrive from
/// the agent before it is raised with the generic title.
pub(crate) const FIRST_RUN_IDENTITY_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// A notice Assist may raise. A variant carries no data: the only free text
/// a notice shows is the partner name (`notice_text`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Notice {
    FirstRun,
    /// A technician replied to one of the person's requests (W08 Task 35).
    RequestReply,
    /// A technician started a request the person has never read.
    RequestStarted,
}

/// The id a notice is raised with, reported back on a click.
pub(crate) fn notice_id(notice: Notice) -> i32 {
    match notice {
        Notice::FirstRun => 1,
        Notice::RequestReply => 2,
        Notice::RequestStarted => 3,
    }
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
            title: named_title("notify.firstRun", locale, partner_name),
            body: chrome::chrome_string("notify.firstRun.body", locale, &[]),
        },
        Notice::RequestStarted => NoticeText {
            title: chrome::chrome_string("notify.requestStarted.title", locale, &[]),
            body: chrome::chrome_string("notify.requestStarted.body", locale, &[]),
        },
        Notice::RequestReply => NoticeText {
            title: named_title("notify.requestReply", locale, partner_name),
            body: chrome::chrome_string("notify.requestReply.body", locale, &[]),
        },
    }
}

/// `<prefix>.title` naming a usable partner, else `<prefix>.titleGeneric`.
fn named_title(prefix: &str, locale: &str, partner_name: Option<&str>) -> String {
    match partner_name.map(str::trim).filter(|n| usable_partner_name(n)) {
        Some(name) => chrome::chrome_string(&format!("{prefix}.title"), locale, &[("name", name)]),
        None => chrome::chrome_string(&format!("{prefix}.titleGeneric"), locale, &[]),
    }
}

/// The longest partner name the notice title shows (the agent's limit).
pub(crate) const MAX_NOTICE_PARTNER_NAME: usize = 120;

/// A partner name the title may show: 1-`MAX_NOTICE_PARTNER_NAME` characters
/// with none of the characters display names refuse (`ui_context::forbidden_char`).
/// Anything else falls back to the generic title.
fn usable_partner_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= MAX_NOTICE_PARTNER_NAME
        && !name.chars().any(ui_context::forbidden_char)
}

/// Whether the reload loop should raise the first-run notice: the setting
/// went from off to on while Assist runs. The marker keeps it once per account.
pub(crate) fn first_run_notice_turned_on(was: bool, now: bool) -> bool {
    !was && now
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
    let builder = app.notification().builder().id(notice_id(notice));
    if let Err(e) = builder.title(&text.title).body(&text.body).show() {
        eprintln!("[helper] notification not shown: {e}");
    }
}

/// The first-run notice, from app setup or when the setting turns on: waits off the main thread for the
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
pub(crate) fn partner_name(app: &AppHandle) -> Option<String> {
    let bridge = app.try_state::<std::sync::Arc<crate::ipc::prompt::PromptBridge>>()?;
    let name = bridge.tracker().identity()?.partner_name.clone();
    name
}

// ---- A click on a notice ----
// Everything above raises notices and never touches a window (pinned by
// `notices_never_open_a_window`). Only this section may show one, and only
// for the person's click (`the_tap_arm_is_the_only_path_that_shows_the_window`).

/// The event that puts the main window on Welcome (`AppShell`).
pub(crate) const SHOW_WELCOME_EVENT: &str = "show-welcome";

/// The event that puts the main window on the Requests tab (`AppShell`).
pub(crate) const SHOW_REQUESTS_EVENT: &str = "show-requests";

pub(crate) const OPEN_REQUEST_EVENT: &str = "open-request";

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenRequest {
    request_id: String,
}

pub(crate) fn emit_open_request(app: &AppHandle, request_id: String) {
    // The error names the window or the transport, never the payload.
    if let Err(e) = app.emit_to("main", OPEN_REQUEST_EVENT, OpenRequest { request_id }) {
        eprintln!("[helper] Failed to emit {OPEN_REQUEST_EVENT}: {e}");
    }
}

#[derive(Debug, PartialEq, Eq)]
enum NoticeClick {
    Welcome,
    Requests,
    Request(String),
}

/// Which view a click opens. Only a started notice uses the current target.
/// Unknown or missing notice ids still open Welcome.
fn notice_click(id: Option<i32>, target: Option<String>) -> NoticeClick {
    if id == Some(notice_id(Notice::RequestStarted)) {
        target.map_or(NoticeClick::Requests, NoticeClick::Request)
    } else if id == Some(notice_id(Notice::RequestReply)) {
        NoticeClick::Requests
    } else {
        NoticeClick::Welcome
    }
}

/// Whether a notice action is the person's click on the notice itself. The
/// plugin reports that click as `tap` on Windows (while the toast is on
/// screen), macOS and Linux (the D-Bus `default` action).
pub(crate) fn notice_action_opens_window(action_id: &str) -> bool {
    action_id == "tap"
}

/// A click shows the main window on the view chosen by `notice_click`. Register
/// once, before any notice is raised: the plugin reports nothing for a
/// notification shown before a handler existed. The handler runs on a
/// background thread, so the window work hops to the main thread.
pub(crate) fn register_notice_click(app: &AppHandle) {
    static REGISTERED: std::sync::Once = std::sync::Once::new();
    REGISTERED.call_once(|| {
        let handle = app.clone();
        let registered = app.notification().on_action(move |action| {
            if !notice_action_opens_window(action.action_id()) {
                return;
            }
            let target = notice_click(
                action.notification().map(|n| n.id()),
                crate::requests_unread::open_target(),
            );
            let main = handle.clone();
            let shown = handle.run_on_main_thread(move || {
                match target {
                    NoticeClick::Welcome => {
                        if let Err(e) = main.emit(SHOW_WELCOME_EVENT, ()) {
                            eprintln!("[helper] Failed to emit {SHOW_WELCOME_EVENT}: {e}");
                        }
                    }
                    NoticeClick::Requests => {
                        if let Err(e) = main.emit(SHOW_REQUESTS_EVENT, ()) {
                            eprintln!("[helper] Failed to emit {SHOW_REQUESTS_EVENT}: {e}");
                        }
                    }
                    NoticeClick::Request(id) => emit_open_request(&main, id),
                }
                crate::show_window(&main);
            });
            if let Err(e) = shown {
                eprintln!("[helper] notice click not handled: {e}");
            }
        });
        if let Err(e) = registered {
            eprintln!("[helper] notice click handler not registered: {e}");
        }
    });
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

    #[test]
    fn reply_notice_text_comes_from_the_catalog_with_the_partner_name() {
        let t = notice_text(Notice::RequestReply, "en", Some("Northwind IT"));
        assert_eq!(t.title, "Northwind IT replied to your request.");
        assert_eq!(t.body, "Open your requests from the tray to read the reply.");
        let generic = notice_text(Notice::RequestReply, "en", None);
        assert_eq!(generic.title, "Your IT support team replied to your request.");
        assert_eq!(notice_text(Notice::RequestReply, "en", Some(" ")).title, generic.title);
        assert_eq!(notice_text(Notice::RequestReply, "en", Some("a\u{202E}b")).title, generic.title);
        let de = notice_text(Notice::RequestReply, "de-DE", Some("Northwind IT"));
        assert_eq!(de.title, "Northwind IT hat auf Ihre Anfrage geantwortet.");
        assert_eq!(notice_text(Notice::RequestReply, "en", Some("{name}")).title, "{name} replied to your request.");
    }

    #[test]
    fn started_notice_text_comes_from_the_catalog() {
        for locale in ["en", "de-DE"] {
            let text = notice_text(Notice::RequestStarted, locale, Some("Northwind IT"));
            assert_eq!(text.title, chrome::chrome_string("notify.requestStarted.title", locale, &[]));
            assert_eq!(text.body, chrome::chrome_string("notify.requestStarted.body", locale, &[]));
            assert!(!text.title.contains("Northwind IT") && !text.body.contains("Northwind IT"));
            assert_eq!(text, notice_text(Notice::RequestStarted, locale, None));
        }
    }

    #[test]
    fn a_click_on_the_started_notice_opens_that_request() {
        let id = "0b9f3c1e-1111-4aaa-8aaa-aaaaaaaaaaaa";
        assert_eq!(notice_id(Notice::RequestStarted), 3);
        assert_eq!(notice_click(Some(3), Some(id.into())), NoticeClick::Request(id.into()));
        assert_eq!(notice_click(Some(3), None), NoticeClick::Requests);
        assert_eq!(notice_click(Some(2), Some(id.into())), NoticeClick::Requests);
        assert_eq!(notice_click(None, Some(id.into())), NoticeClick::Welcome);
        let (_, click) = sections();
        assert!(click.contains("crate::requests_unread::open_target()"));
        assert!(click.contains("emit_open_request(&main, id)"));
        assert!(click.contains(r#"app.emit_to("main", OPEN_REQUEST_EVENT,"#));
        assert!(click.contains("main.emit(SHOW_REQUESTS_EVENT, ())"));
        assert!(click.contains("main.emit(SHOW_WELCOME_EVENT, ())"));
        assert_eq!(OPEN_REQUEST_EVENT, "open-request");
        let payload = serde_json::to_value(OpenRequest { request_id: id.into() }).unwrap();
        assert_eq!(payload, serde_json::json!({ "requestId": id }));
    }

    // No subject or message text can reach the OS: a notice is a variant
    // with no data, and the builder's only free text is the partner name.
    #[test]
    fn reply_notice_text_has_no_request_content() {
        let _builder: fn(Notice, &str, Option<&str>) -> NoticeText = notice_text;
        let _raise: fn(&AppHandle, Notice, Option<&str>) = show_notice;
        assert_eq!(std::mem::size_of::<Notice>(), 1, "Notice carries no payload");
        let src = include_str!("notify.rs").split("\n#[cfg(test)]").next().unwrap();
        let start = src.find("pub enum Notice {").unwrap();
        let body = &src[start..start + src[start..].find('}').unwrap()];
        assert!(body.lines().any(|line| line.trim() == "RequestStarted,"));
        for line in body.lines().skip(1).map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("//")) {
            assert!(line.ends_with(',') && !line.contains('(') && !line.contains('{'), "a notice is a bare variant: {line}");
        }
    }

    #[test]
    fn a_click_on_the_reply_notice_opens_requests_and_others_open_welcome() {
        assert_eq!(notice_click(Some(notice_id(Notice::RequestReply)), None), NoticeClick::Requests);
        assert_eq!(notice_click(Some(notice_id(Notice::FirstRun)), None), NoticeClick::Welcome);
        assert_eq!(notice_click(None, None), NoticeClick::Welcome);
        assert_eq!(notice_click(Some(12345), None), NoticeClick::Welcome);
        assert_ne!(notice_id(Notice::RequestReply), notice_id(Notice::FirstRun));
        let src = include_str!("notify.rs").split("\n#[cfg(test)]").next().unwrap();
        assert!(src.contains(".id(notice_id(notice))"), "every notice carries its id");
    }

    #[test]
    fn notice_title_drops_an_unusable_partner_name() {
        let generic = notice_text(Notice::FirstRun, "en", None).title;
        for bad in ["\u{202E}Northwind", "North\u{200B}wind", "a\nb", "North\u{0890}wind"] {
            assert_eq!(notice_text(Notice::FirstRun, "en", Some(bad)).title, generic, "{bad:?}");
        }
        let long = "x".repeat(MAX_NOTICE_PARTNER_NAME + 1);
        assert_eq!(notice_text(Notice::FirstRun, "en", Some(&long)).title, generic);
        let max = "x".repeat(MAX_NOTICE_PARTNER_NAME);
        assert_eq!(notice_text(Notice::FirstRun, "en", Some(&max)).title, format!("{max} Support is on this computer"));
        // ZWJ stays allowed, as in display names.
        assert_ne!(notice_text(Notice::FirstRun, "en", Some("A\u{200D}B")).title, generic);
    }

    #[test]
    fn the_notice_is_raised_when_the_setting_turns_on() {
        assert!(first_run_notice_turned_on(false, true));
        assert!(!first_run_notice_turned_on(true, true));
        assert!(!first_run_notice_turned_on(true, false));
        assert!(!first_run_notice_turned_on(false, false));
    }

    #[test]
    fn only_a_tap_opens_the_window() {
        assert!(notice_action_opens_window("tap"));
        for other in ["", "default", "dismiss", "Tap", "tap ", "open"] {
            assert!(!notice_action_opens_window(other), "{other:?}");
        }
    }

    /// The source of notify.rs without its tests, split at the click section.
    fn sections() -> (&'static str, &'static str) {
        let src = include_str!("notify.rs").split("\n#[cfg(test)]").next().unwrap();
        let at = src.find(CLICK_SECTION).expect("notify.rs has a click section");
        (&src[..at], &src[at..])
    }

    const CLICK_SECTION: &str = "// ---- A click on a notice ----";

    // Spec §2: Assist never opens itself. Raising a notice touches no window.
    #[test]
    fn notices_never_open_a_window() {
        let (raise, _) = sections();
        assert!(raise.contains("pub fn show_notice"), "the raise path is in the scanned section");
        for forbidden in ["show_window(", "get_webview_window", "set_focus", "unminimize", "WebviewWindowBuilder", ".emit("] {
            assert!(!raise.contains(forbidden), "the raise path must not call {forbidden}");
        }
    }

    #[test]
    fn setup_registers_the_click_before_raising_and_the_reload_loop_follows_the_setting() {
        let lib = include_str!("lib.rs");
        let register = lib.find("notify::register_notice_click(").expect("setup registers the click");
        let raise = lib.find("notify::spawn_first_run_notice(app.handle()").expect("setup raises the notice");
        assert!(register < raise, "the click handler exists before the notice is raised");
        assert!(lib.contains("notify::first_run_notice_turned_on("), "the reload loop follows the setting");
    }

    // The person's click is the only notice path that may show the window.
    #[test]
    fn the_tap_arm_is_the_only_path_that_shows_the_window() {
        let (_, click) = sections();
        assert_eq!(click.matches("show_window(").count(), 1, "one call, in the tap arm");
        let gate = click.find("if !notice_action_opens_window(action.action_id())").expect("the handler checks the action");
        let call = click.find("crate::show_window(").expect("the tap arm shows the window");
        let emit = click.find("emit_open_request(&main, id)").expect("the tap emits the target");
        assert!(gate < emit && emit < call);
        assert!(gate < call, "the window is shown only after the tap check");
        assert!(click.contains("on_action("), "the click handler is registered");
        assert!(click.contains("run_on_main_thread("), "the window is shown on the main thread");
        for forbidden in ["get_webview_window", "WebviewWindowBuilder"] {
            assert!(!click.contains(forbidden), "the click path must not call {forbidden}");
        }
    }
}
