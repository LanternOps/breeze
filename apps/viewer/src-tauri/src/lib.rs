use std::collections::HashMap;
#[cfg(any(target_os = "linux", test))]
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_updater::UpdaterExt;
use url::Url;

mod dev_build;
mod first_use_prompt;
mod known_servers;
#[cfg(any(target_os = "linux", test))]
mod linux_desktop_entry;
#[cfg(target_os = "linux")]
mod linux_fullscreen;
#[cfg(any(target_os = "linux", test))]
mod linux_webkit_env;
mod linux_webrtc;
mod screenshot;
mod session_end;
mod session_menu;
mod update_diagnostics;
mod window_front;
use update_diagnostics::{classify_update_error, UpdateFailStage, UpdateStep, UPDATER_LOG_FILE};
use window_front::bring_to_front;

const MAX_DEEP_LINK_BYTES: usize = 4096;
const MAX_SESSION_WINDOWS: usize = 16;
const MAX_ID_PARAM_BYTES: usize = 128;
const MAX_CODE_PARAM_BYTES: usize = 512;
const MAX_API_PARAM_BYTES: usize = 2048;

/// How long a launch waits before concluding no deep link is coming and showing
/// the idle card. See the comment at its use site in `setup()`.
const IDLE_CARD_DELAY: std::time::Duration = std::time::Duration::from_millis(800);

/// Register this app bundle with macOS Launch Services so the `breeze://`
/// URL scheme always resolves to the current install location (not a stale
/// DMG mount path). This is a no-op on non-macOS platforms.
#[cfg(target_os = "macos")]
fn register_url_scheme() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("cannot resolve own path: {e}"))?;
    // Walk up from .app/Contents/MacOS/binary → .app
    let app_bundle = exe
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .ok_or_else(|| format!("{} is not inside an .app bundle", exe.display()))?;

    let output = std::process::Command::new("/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister")
        .arg("-f")
        .arg(app_bundle)
        .output()
        .map_err(|e| format!("failed to run lsregister: {e}"))?;

    if !output.status.success() {
        return Err(format!("lsregister failed with status {}", output.status));
    }
    Ok(())
}

/// Set once the app has asked to exit, so the shutdown that follows — which
/// destroys every remaining window and re-enters the `Destroyed` handler — can't
/// call `exit(0)` a second time from inside Tauri's own teardown. The macOS
/// terminate sequence is already fragile enough to need the `RunEvent::Exit`
/// workaround at the bottom of `run()`; re-entering it is not worth finding out.
static EXIT_REQUESTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Set once the operator confirms Cmd+Q with sessions open (#8241).
static QUIT_CONFIRMED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Set by the session window when it has shown the quit confirmation. If it
/// never does (no listener, webview not ready), Cmd+Q falls back to quitting.
static QUIT_PROMPT_SHOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
const QUIT_PROMPT_ACK_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);

// ── Linux `breeze://` registration ───────────────────────────────────────
// The helpers below are compiled on Linux, and under `cfg(test)` everywhere so
// they stay unit-testable on any dev machine. Only the fs/subprocess half
// (`register_url_scheme`, `scheme_association_is_ours`, `run_best_effort`) is
// Linux-only, and CI's ubuntu `cargo check` is what compiles it.

/// Filename of the desktop entry this app owns under the XDG applications dir.
#[cfg(any(target_os = "linux", test))]
const LINUX_DESKTOP_ENTRY_NAME: &str = "breeze-viewer.desktop";

#[cfg(target_os = "linux")]
use linux_desktop_entry::BREEZE_SCHEME_MIME;

/// Resolve the launcher path to record in the Linux desktop entry.
///
/// Inside an AppImage, `current_exe()` points at the ephemeral squashfs mount
/// (`/tmp/.mount_XXXXXX/usr/bin/breeze-viewer`), which disappears the moment the
/// process exits — a desktop entry pointing there is dead on arrival. The
/// AppImage runtime sets `$APPIMAGE` to the real, persistent path of the
/// `.AppImage` file, so that always wins when present.
///
/// Without `$APPIMAGE` but running from an AppDir (an extracted AppImage), the
/// AppDir's `AppRun` is recorded instead of the binary (#12550): it sets the
/// working directory and library paths the bundled WebKitGTK needs to find its
/// helper processes. Anything else falls back to `current_exe()`.
///
/// Relative paths are rejected: `Exec=` is resolved against an unspecified
/// working directory, so anything non-absolute is a handler that fails later
/// instead of failing here.
#[cfg(any(target_os = "linux", test))]
fn resolve_launcher_path(
    appimage_env: Option<&str>,
    current_exe: Option<&Path>,
    is_file: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let candidate = match appimage_env.map(str::trim).filter(|s| !s.is_empty()) {
        Some(appimage) => PathBuf::from(appimage),
        None => {
            let exe = current_exe?;
            linux_desktop_entry::appdir_launcher(exe, is_file).unwrap_or_else(|| exe.to_path_buf())
        }
    };
    candidate.is_absolute().then_some(candidate)
}

/// Directory the desktop entry is written to, per the XDG base directory spec.
#[cfg(any(target_os = "linux", test))]
fn xdg_applications_dir(xdg_data_home: Option<&str>, home: Option<&str>) -> Option<PathBuf> {
    let base = match xdg_data_home.map(str::trim).filter(|s| !s.is_empty()) {
        Some(data_home) => PathBuf::from(data_home),
        None => Path::new(home.map(str::trim).filter(|s| !s.is_empty())?).join(".local/share"),
    };
    base.is_absolute().then(|| base.join("applications"))
}

/// Quote a path for the `Exec=` key of a desktop entry.
///
/// Always quotes rather than deciding whether quoting is needed — the
/// "does this character require quoting" branch is the bug-prone half, and an
/// unconditionally quoted argument is valid per the Desktop Entry spec.
///
/// Returns `None` rather than emitting something subtly wrong:
/// - **Control characters** — a newline would terminate the `Exec=` key and
///   corrupt every handler below it in the file. The rest are rejected on
///   principle, not because each one individually breaks parsing.
/// - **Literal backslashes** — these would have to survive two unescaping
///   passes (the `.desktop` value decoding, then `Exec=` argument parsing) and
///   the correct encoding differs between them. For a path shape that
///   essentially never occurs on Linux, declining to register and logging why
///   beats shipping an encoding that varies by desktop environment.
#[cfg(any(target_os = "linux", test))]
fn escape_desktop_exec(path: &str) -> Option<String> {
    if path.chars().any(|c| c.is_control() || c == '\\') {
        return None;
    }
    let mut out = String::with_capacity(path.len() + 2);
    out.push('"');
    for ch in path.chars() {
        match ch {
            // Reserved inside a quoted Exec argument.
            '"' | '`' | '$' => {
                out.push('\\');
                out.push(ch);
            }
            // `%` introduces a field code (`%u`, `%f`); a literal must be
            // doubled or the parser reads e.g. `%2` as an undefined code.
            '%' => out.push_str("%%"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    Some(out)
}

/// Body of the desktop entry that claims `breeze://` for this install.
///
/// `NoDisplay=true` because this entry exists only to register the URL scheme —
/// the viewer is launched by the Breeze console, not from an app menu, and a
/// visible entry would linger after the user deletes the AppImage.
#[cfg(any(target_os = "linux", test))]
fn desktop_entry_contents(exec_quoted: &str) -> String {
    format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name=Breeze Viewer\n\
         Comment=Breeze remote desktop viewer\n\
         Exec={exec_quoted} %u\n\
         Terminal=false\n\
         NoDisplay=true\n\
         StartupNotify=true\n\
         StartupWMClass=breeze-viewer\n\
         Categories=Network;RemoteAccess;\n\
         MimeType=x-scheme-handler/breeze;\n"
    )
}

/// Everything the Linux registration needs, derived purely from the process
/// environment. Split from the fs/subprocess work so the derivation is
/// unit-testable without a real `$HOME`: which env var feeds which slot, and
/// that the file we write is the same name we hand to `xdg-mime`. Wiring those
/// wrong compiles fine and fails silently — indistinguishable from no fix.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct LinuxRegistration {
    dir: PathBuf,
    entry_path: PathBuf,
    entry_name: &'static str,
    contents: String,
}

#[cfg(any(target_os = "linux", test))]
fn linux_registration_plan(
    appimage_env: Option<&str>,
    current_exe: Option<&Path>,
    xdg_data_home: Option<&str>,
    home: Option<&str>,
    is_file: &dyn Fn(&Path) -> bool,
) -> Result<LinuxRegistration, String> {
    let launcher = resolve_launcher_path(appimage_env, current_exe, is_file)
        .ok_or_else(|| "no absolute launcher path".to_string())?;
    let exec_quoted = escape_desktop_exec(&launcher.to_string_lossy()).ok_or_else(|| {
        format!(
            "launcher path cannot be represented in a desktop entry: {}",
            launcher.display()
        )
    })?;
    let dir = xdg_applications_dir(xdg_data_home, home)
        .ok_or_else(|| "cannot locate the XDG applications directory".to_string())?;
    Ok(LinuxRegistration {
        entry_path: dir.join(LINUX_DESKTOP_ENTRY_NAME),
        dir,
        entry_name: LINUX_DESKTOP_ENTRY_NAME,
        contents: desktop_entry_contents(&exec_quoted),
    })
}

/// Register this install as the `breeze://` handler on Linux.
///
/// Nothing else does this. An AppImage is a single self-contained file that is
/// never installed into the XDG applications directory, so no `.desktop` file
/// is ever seen by `update-desktop-database` and `x-scheme-handler/breeze`
/// stays unclaimed. The console's deep link is then a silent no-op, its session
/// poll times out, and the user is told to "Download for Linux" forever — even
/// with the viewer already downloaded and running (issue #2614).
///
/// Runs on every launch so the handler follows the AppImage if the user moves
/// it. The entry is rewritten only when `linux_desktop_entry::entry_action`
/// says so: never when it already matches, and never over a user's edit that
/// still works (#12550).
#[cfg(target_os = "linux")]
fn register_url_scheme() -> Result<(), String> {
    let plan = linux_registration_plan(
        std::env::var("APPIMAGE").ok().as_deref(),
        std::env::current_exe().ok().as_deref(),
        std::env::var("XDG_DATA_HOME").ok().as_deref(),
        std::env::var("HOME").ok().as_deref(),
        &is_executable_file,
    )?;

    let existing = linux_desktop_entry::existing_entry_text(
        std::fs::read(&plan.entry_path),
        &plan.entry_path,
    )?;
    let action = linux_desktop_entry::entry_action(
        existing.as_deref(),
        &plan.contents,
        &|launcher: &str| escape_desktop_exec(launcher).map(|q| desktop_entry_contents(&q)),
        &is_executable_file,
    );
    let entry_written = matches!(action, linux_desktop_entry::EntryAction::Write(_));
    match action {
        linux_desktop_entry::EntryAction::Write(reason) => {
            let why = reason.describe();
            std::fs::create_dir_all(&plan.dir)
                .map_err(|e| format!("could not create {}: {}", plan.dir.display(), e))?;
            std::fs::write(&plan.entry_path, &plan.contents).map_err(|e| {
                format!(
                    "could not write {} (rewriting it because {why}): {e}",
                    plan.entry_path.display()
                )
            })?;
            let previous = existing
                .as_deref()
                .and_then(linux_desktop_entry::exec_program)
                .map(|p| format!(" (Exec was {p})"))
                .unwrap_or_default();
            eprintln!(
                "wrote {} because {why}{previous}",
                plan.entry_path.display()
            );
        }
        linux_desktop_entry::EntryAction::UpToDate => {}
        linux_desktop_entry::EntryAction::KeepUserEdited { program } => eprintln!(
            "keeping the edited {} (Exec runs {program}); delete it to let the viewer \
             write its own",
            plan.entry_path.display()
        ),
    }

    // Checked on every launch, not only after a write: the entry on disk says
    // nothing about whether the association was ever written. If `xdg-mime`
    // failed the first time (xdg-utils absent, mimeapps.list unwritable,
    // association later clobbered by another installer), only a later launch can
    // repair it (#2614).
    if entry_written || !scheme_association_is_ours(plan.entry_name) {
        run_best_effort("update-desktop-database", &[plan.dir.as_os_str()]);
        run_best_effort(
            "xdg-mime",
            &[
                std::ffi::OsStr::new("default"),
                std::ffi::OsStr::new(plan.entry_name),
                std::ffi::OsStr::new(BREEZE_SCHEME_MIME),
            ],
        );
        // `xdg-mime` exits with 0 also when it could not write the file.
        if !scheme_association_is_ours(plan.entry_name) {
            eprintln!(
                "breeze:// links are not registered: no mimeapps.list names {} as the default",
                plan.entry_name
            );
        }
    }
    Ok(())
}

/// A regular file with an execute bit, following symlinks.
#[cfg(target_os = "linux")]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Whether the user's `mimeapps.list` already names our entry as the default.
///
/// Read from the files, not asked of `xdg-mime query default`: that also finds
/// an entry nobody registered, by searching the applications directory, so it
/// said yes right after the entry was first written (#15169).
#[cfg(target_os = "linux")]
fn scheme_association_is_ours(entry_name: &str) -> bool {
    let files = linux_desktop_entry::mimeapps_files(
        std::env::var("XDG_CONFIG_HOME").ok().as_deref(),
        std::env::var("HOME").ok().as_deref(),
        std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref(),
    );
    linux_desktop_entry::default_is_ours(files.iter().map(std::fs::read), entry_name)
}

/// Best-effort because minimal desktops genuinely ship neither tool, and a
/// missing cache refresh still leaves a valid entry for the next login. The
/// captured stderr is logged rather than discarded: `xdg-mime`'s own message
/// ("no method available for setting default applications", a mimeapps.list
/// permission error) is the only thing that makes a field report diagnosable —
/// an exit status alone is unactionable.
#[cfg(target_os = "linux")]
fn run_best_effort(program: &str, args: &[&std::ffi::OsStr]) {
    match std::process::Command::new(program).args(args).output() {
        Ok(output) if !output.status.success() => {
            eprintln!(
                "{} exited with {}: {}",
                program,
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        // Expected on minimal desktops — kept distinct from real failures so
        // the benign case doesn't train anyone to ignore this log line.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            eprintln!("{program} is not installed — breeze:// association not refreshed");
        }
        Err(err) => eprintln!("failed to run {program}: {err}"),
        Ok(_) => {}
    }
}

/// Windows (and every other non-macOS, non-Linux target) self-registers nothing
/// at runtime. The `breeze` scheme declared in `tauri.conf.json`
/// (`plugins.deep-link.desktop.schemes`) is baked into the WiX template
/// (`wix/main.wxs`), which writes `HKLM\Software\Classes\breeze` at MSI install
/// time with the long executable path (#12217).
/// The source of truth is that config array — not this file, and not
/// tauri-plugin-deep-link's unused HKCU `register()`.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn register_url_scheme() -> Result<(), String> {
    Ok(())
}

/// Register `breeze://` unless this is a development build (#8956).
///
/// macOS and Linux re-register on every launch, so the last-launched install
/// wins the scheme. A local dev build carries the `999.*` version marker and,
/// once launched, would keep every console deep link for itself. Windows has no
/// launch-time registration (the MSI writes it), so there is nothing to skip.
fn register_url_scheme_for(version: &str, major: u64) -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    dev_build::scheme_registration_allowed(
        version,
        major,
        &own_install_path(),
        std::env::var(dev_build::DEV_REGISTER_ENV).ok().as_deref(),
    )?;
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = (version, major);
    register_url_scheme()
}

/// Human-readable location of the running install, for messages only: the
/// `.app` bundle on macOS, the `.AppImage` file on Linux, else the executable.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn own_install_path() -> String {
    #[cfg(target_os = "linux")]
    if let Some(appimage) = std::env::var("APPIMAGE")
        .ok()
        .filter(|s| !s.trim().is_empty())
    {
        return appimage;
    }
    let Ok(exe) = std::env::current_exe() else {
        return "an unknown location".to_string();
    };
    #[cfg(target_os = "macos")]
    if let Some(bundle) = exe
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .filter(|p| p.extension().is_some_and(|ext| ext == "app"))
    {
        return bundle.display().to_string();
    }
    exe.display().to_string()
}

/// Time since the running executable was written — for a local build, roughly
/// when it was built (a copy that resets mtime, or re-signing, restarts it).
/// `Err` says why the age is unknown: unreadable metadata, or a timestamp in the
/// future. [`dev_build::classify_build`] treats an unknown age as stale.
#[cfg_attr(debug_assertions, allow(dead_code))] // only `auto_update` (release builds) uses it
fn running_build_age() -> Result<std::time::Duration, String> {
    let exe = std::env::current_exe().map_err(|e| format!("cannot resolve own path: {e}"))?;
    let modified = std::fs::metadata(&exe)
        .and_then(|m| m.modified())
        .map_err(|e| format!("cannot read modification time of {}: {e}", exe.display()))?;
    std::time::SystemTime::now()
        .duration_since(modified)
        .map_err(|_| format!("modification time of {} is in the future", exe.display()))
}

/// Per-window pending deep link URLs. Key = window label, value = deep link URL.
struct DeepLinkState(Mutex<HashMap<String, String>>);

/// Metadata for an active remote desktop session.
#[derive(Clone, serde::Serialize)]
struct SessionEntry {
    window_label: String,
    hostname: Option<String>,
}

/// Maps session_id → SessionEntry for active sessions.
/// Used to detect duplicate deep links and focus the existing window.
struct SessionMap(Mutex<HashMap<String, SessionEntry>>);

/// Maps device_id → window_label for active sessions.
/// Used to focus an existing window when the same device is connected again.
struct DeviceMap(Mutex<HashMap<String, String>>);

/// Monotonic counter for unique window labels.
struct WindowCounter(Mutex<u32>);

/// A downloaded-but-not-yet-applied update, awaiting the user's choice in the
/// `Ready` prompt. The `Update` handle is retained because `install()` is a
/// method on it. Only populated when no remote session was active at download
/// time (an active session defers instead); a session may start afterwards
/// while a value is still staged, so `is_some()` does not imply "no session now".
struct PendingUpdate(Mutex<Option<(tauri_plugin_updater::Update, Vec<u8>)>>);

/// `None` once URL-scheme registration succeeded, `Some(reason)` when it did
/// not. The idle card reads this so it cannot tell the user the viewer is ready
/// when `breeze://` will never reach it — a card asserting a success nobody
/// checked is how this class of bug stays invisible.
struct SchemeRegistration(Mutex<Option<String>>);

#[tauri::command]
fn get_scheme_registration_error(state: tauri::State<SchemeRegistration>) -> Option<String> {
    lock_or_recover(&state.0, "scheme_registration").clone()
}

fn lock_or_recover<'a, T>(mutex: &'a Mutex<T>, name: &str) -> MutexGuard<'a, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            eprintln!("Recovering from poisoned mutex: {}", name);
            poisoned.into_inner()
        }
    }
}

fn validate_api_url(raw: &str) -> Result<known_servers::ServerOrigin, String> {
    if raw.is_empty() || raw.len() > MAX_API_PARAM_BYTES {
        return Err("api parameter is missing or too large".to_string());
    }
    known_servers::api_origin(raw)
}

fn require_param(parsed: &Url, name: &str, max_bytes: usize) -> Result<String, String> {
    let value = parsed
        .query_pairs()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
        .ok_or_else(|| format!("missing {name} parameter"))?;
    if value.is_empty() || value.len() > max_bytes {
        return Err(format!("{name} parameter is empty or too large"));
    }
    Ok(value)
}

fn parse_breeze_deep_link(url: &str) -> Result<Url, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_DEEP_LINK_BYTES {
        return Err("deep link is empty or too large".to_string());
    }

    let normalized = if let Some(rest) = trimmed.strip_prefix("breeze://") {
        format!("https://breeze/{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("breeze:") {
        format!("https://breeze/{rest}")
    } else {
        return Err("deep link must use the breeze scheme".to_string());
    };

    let parsed = Url::parse(&normalized).map_err(|_| "deep link is not a valid URL".to_string())?;
    if parsed.host_str() != Some("breeze") {
        return Err("deep link host is invalid".to_string());
    }
    Ok(parsed)
}

fn validate_deep_link(url: &str) -> Result<String, String> {
    validate_deep_link_with_origin(url).map(|(url, _)| url)
}

/// A valid link, trimmed, and the origin of the server it connects to.
fn validate_deep_link_with_origin(
    url: &str,
) -> Result<(String, known_servers::ServerOrigin), String> {
    let parsed = parse_breeze_deep_link(url)?;
    let path = parsed.path().trim_matches('/');

    let origin = match path {
        "" | "connect" => {
            require_param(&parsed, "session", MAX_ID_PARAM_BYTES)?;
            require_param(&parsed, "code", MAX_CODE_PARAM_BYTES)?;
            let api = require_param(&parsed, "api", MAX_API_PARAM_BYTES)?;
            validate_api_url(&api)?
        }
        "vnc" => {
            require_param(&parsed, "tunnel", MAX_ID_PARAM_BYTES)?;
            require_param(&parsed, "device", MAX_ID_PARAM_BYTES)?;
            require_param(&parsed, "code", MAX_CODE_PARAM_BYTES)?;
            let api = require_param(&parsed, "api", MAX_API_PARAM_BYTES)?;
            validate_api_url(&api)?
        }
        _ => return Err("deep link path is not supported".to_string()),
    };

    Ok((url.trim().to_string(), origin))
}

/// The servers this viewer may connect to, and the open first-connection
/// question if any (`known_servers`).
struct FirstUseState {
    servers: std::sync::Arc<known_servers::KnownServers>,
    gate: std::sync::Arc<known_servers::FirstUseGate>,
}

/// True while the user is being asked about a first connection.
fn first_use_question_open(app: &tauri::AppHandle) -> bool {
    app.try_state::<FirstUseState>()
        .is_some_and(|state| state.gate.is_asking())
}

/// Opens a session window for `url` if its server is known. For a server this
/// computer has not connected to before, the user is asked first, and nothing
/// is opened (so nothing is sent to that server) unless they allow it.
///
/// Returns whether something is on screen or about to be: a session window,
/// or the question.
fn open_session_window_if_allowed(app: &tauri::AppHandle, url: String) -> bool {
    let (url, origin) = match validate_deep_link_with_origin(&url) {
        Ok(checked) => checked,
        Err(err) => {
            eprintln!("Rejected invalid deep link: {}", err);
            return false;
        }
    };
    let Some(state) = app.try_state::<FirstUseState>() else {
        eprintln!("Known-server list unavailable; not opening the deep link");
        return false;
    };

    // A known server opens exactly as before, here and now.
    if state.servers.contains(&origin) {
        return create_session_window(app, url);
    }

    let proceed = {
        let app = app.clone();
        move || {
            let h = app.clone();
            let ran = app.run_on_main_thread(move || {
                if !create_session_window(&h, url) && active_session_window_count(&h) == 0 {
                    show_idle_window(&h);
                }
            });
            if let Err(err) = ran {
                eprintln!("Could not open the session window: {err}");
            }
        }
    };
    let declined = {
        let app = app.clone();
        move || {
            let h = app.clone();
            let _ = app.run_on_main_thread(move || {
                // Cancelled with nothing else open (a cold start): show the
                // idle card rather than run invisibly.
                if active_session_window_count(&h) == 0 {
                    show_idle_window(&h);
                }
            });
        }
    };

    match state.gate.admit(
        &state.servers,
        origin,
        |origin, answer| first_use_prompt::ask(app, &origin, answer),
        proceed,
        declined,
    ) {
        // Known (allowed a moment ago) or being asked: a window or the
        // question is coming.
        known_servers::Admission::Known | known_servers::Admission::AskingUser => true,
        known_servers::Admission::AlreadyAsking => {
            eprintln!("A first-connection question is already open; ignoring this deep link");
            true
        }
    }
}

/// Pick the first `breeze:`-scheme argument out of a process argv.
///
/// Used by the single-instance handler: when a second viewer launch forwards its
/// argv to the running instance, this locates the deep link (if any). Returns an
/// owned copy so the caller can move it across the thread hop that defers window
/// creation off the (possibly main-thread) single-instance callback (issue #1409).
fn first_deep_link_arg(argv: &[String]) -> Option<String> {
    argv.iter().find(|arg| arg.starts_with("breeze:")).cloned()
}

fn active_session_window_count(app: &tauri::AppHandle) -> usize {
    let counter = app.state::<WindowCounter>();
    let n = *lock_or_recover(&counter.0, "window_counter");
    (1..=n)
        .filter(|i| {
            let label = format!("session-{}", i);
            app.get_webview_window(&label).is_some()
        })
        .count()
}

/// Extract the `session=` query parameter from a breeze:// deep link URL.
fn extract_session_id(url: &str) -> Option<String> {
    let query_start = match url.find('?') {
        Some(i) => i,
        None => {
            eprintln!("Deep link missing query string");
            return None;
        }
    };
    let query = &url[query_start + 1..];
    for pair in query.split('&') {
        if let Some(value) = pair.strip_prefix("session=") {
            let end = value.find('&').unwrap_or(value.len());
            let id = &value[..end];
            if !id.is_empty() {
                return Some(id.to_string());
            }
            eprintln!("Deep link has empty session parameter");
            return None;
        }
    }
    eprintln!("Deep link missing session parameter");
    None
}

/// Extract the `device=` query parameter from a breeze:// deep link URL.
fn extract_device_id(url: &str) -> Option<String> {
    let query_start = url.find('?')?;
    let query = &url[query_start + 1..];
    for pair in query.split('&') {
        if let Some(value) = pair.strip_prefix("device=") {
            let end = value.find('&').unwrap_or(value.len());
            let id = &value[..end];
            if !id.is_empty() {
                return Some(id.to_string());
            }
            return None;
        }
    }
    None
}

/// Non-empty value of `key` in a deep link's query string. Quiet on a miss,
/// unlike [`extract_session_id`]: callers here probe links that legitimately
/// lack the key (VNC links carry no `session=`).
fn query_param<'a>(url: &'a str, key: &str) -> Option<&'a str> {
    let (_, query) = url.split_once('?')?;
    query
        .split('&')
        .find_map(|pair| {
            pair.split_once('=')
                .filter(|(k, _)| *k == key)
                .map(|(_, v)| v)
        })
        .filter(|v| !v.is_empty())
}

/// Label of a session window that was created for the same target as `url`
/// but has not loaded far enough to register in `DeviceMap` / `SessionMap`.
///
/// A window is "pending" from `create_session_window` until its frontend
/// applies the link (`clear_pending_deep_link`). Without this check two links
/// for one device routed back to back both find empty maps and each build a
/// window (#11753). Matches the same URL, the same device, or the same
/// session — the same targets the registered-window dedupe uses.
fn pending_window_for(url: &str, pending: &HashMap<String, String>) -> Option<String> {
    let same = |key: &str, other: &str| match (query_param(url, key), query_param(other, key)) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    };
    pending
        .iter()
        .filter(|(_, other)| {
            other.as_str() == url || same("device", other) || same("session", other)
        })
        .map(|(label, _)| label.clone())
        // HashMap order is arbitrary; pick deterministically.
        .min()
}

/// Percent-decoded value of `name` in a breeze:// link's query string.
fn link_param(url: &str, name: &str) -> Option<String> {
    parse_breeze_deep_link(url)
        .ok()?
        .query_pairs()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

/// #12217: the session a discarded connect link created, unless the existing
/// window already shows it (`shown`): that is the same link clicked again.
/// Only when the link names the API the window registered (`window_api`): the
/// requests go there, never to a host the link alone chose.
fn unopened_session(
    url: &str,
    shown: &[String],
    window_api: Option<&str>,
) -> Option<session_end::UnopenedSession> {
    let path = parse_breeze_deep_link(url)
        .ok()?
        .path()
        .trim_matches('/')
        .to_string();
    if !matches!(path.as_str(), "" | "connect") {
        return None;
    }
    let window_api = window_api?;
    let link_origin = known_servers::api_origin(&link_param(url, "api")?).ok()?;
    if known_servers::api_origin(window_api).ok()? != link_origin {
        return None;
    }
    let session_id = link_param(url, "session").filter(|id| !shown.contains(id))?;
    Some(session_end::UnopenedSession {
        api_url: window_api.to_string(),
        session_id,
        code: link_param(url, "code")?,
    })
}

/// A link for a device that `label` already shows only focuses that window.
/// End the session the console created for the link, so it does not sit
/// `pending` until it times out (#12217).
fn end_discarded_session(app: &tauri::AppHandle, url: &str, label: &str) {
    let mut shown: Vec<String> = app
        .try_state::<SessionMap>()
        .map(|sessions| {
            lock_or_recover(&sessions.0, "session_map")
                .iter()
                .filter(|(_, entry)| entry.window_label == label)
                .map(|(id, _)| id.clone())
                .collect()
        })
        .unwrap_or_default();
    if let Some(state) = app.try_state::<DeepLinkState>() {
        let links = lock_or_recover(&state.0, "deep_link_state");
        shown.extend(
            links
                .get(label)
                .and_then(|pending| link_param(pending, "session")),
        );
    }
    let window_api = app
        .try_state::<session_end::SessionEndState>()
        .and_then(|state| state.armed_api_url(label));
    if let Some(session) = unopened_session(url, &shown, window_api.as_deref()) {
        tauri::async_runtime::spawn(async move {
            session_end::end_unopened(&session).await;
        });
    }
}

/// Called by the frontend to poll for a pending deep link URL.
/// Returns the URL for the calling window without consuming it (retries safe).
#[tauri::command]
fn get_pending_deep_link(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DeepLinkState>,
) -> Option<String> {
    let map = lock_or_recover(&state.0, "deep_link_state");
    map.get(window.label()).cloned()
}

/// Called by the frontend to clear the pending URL after it has been applied.
#[tauri::command]
fn clear_pending_deep_link(window: tauri::WebviewWindow, state: tauri::State<'_, DeepLinkState>) {
    let mut map = lock_or_recover(&state.0, "deep_link_state");
    map.remove(window.label());
}

/// Called by the frontend when a DesktopViewer connects (session active).
/// `session_id` is the remote session UUID so we can detect duplicate deep links.
#[tauri::command]
fn register_session(
    window: tauri::WebviewWindow,
    session_id: String,
    state: tauri::State<'_, SessionMap>,
) {
    let mut map = lock_or_recover(&state.0, "session_map");
    map.insert(
        session_id,
        SessionEntry {
            window_label: window.label().to_string(),
            hostname: None,
        },
    );
}

/// Called by the frontend on disconnect (session no longer active).
#[tauri::command]
fn unregister_session(
    window: tauri::WebviewWindow,
    sessions: tauri::State<'_, SessionMap>,
    devices: tauri::State<'_, DeviceMap>,
) {
    let mut session_map = lock_or_recover(&sessions.0, "session_map");
    session_map.retain(|_, entry| entry.window_label != window.label());
    let mut device_map = lock_or_recover(&devices.0, "device_map");
    device_map.retain(|_, label| label != window.label());
}

/// #12129: the session window is showing this desktop session. Closing the
/// window sends End for it natively (`session_end`), so the hang-up is
/// recorded even when the page is hung. Called again on a transport switch
/// that mints a new session, which replaces the old one.
#[tauri::command]
fn arm_session_end(
    window: tauri::WebviewWindow,
    api_url: String,
    access_token: String,
    session_id: String,
    state: tauri::State<'_, session_end::SessionEndState>,
) -> Result<(), String> {
    let label = window.label();
    let checked = if !label.starts_with("session-") {
        Err("only a session window has a session to end".to_string())
    } else if access_token.is_empty() {
        Err("empty access token".to_string())
    } else {
        session_end::end_url(&api_url, &session_id).map(|_| ())
    };
    if let Err(err) = checked {
        // Never the token. Closing this window will end the session as a
        // dropped connection.
        eprintln!("Not arming the native session end for {label}: {err}");
        return Err(err);
    }
    let armed = state.arm(
        label,
        session_end::EndTarget {
            api_url,
            access_token,
            session_id,
        },
    );
    if !armed {
        eprintln!("Not arming the native session end for {label}: the window is closing");
    }
    Ok(())
}

/// #12129: the page has sent End for `session_id` itself, or no longer shows
/// it. A newer session armed in the same window is left alone.
#[tauri::command]
fn disarm_session_end(
    window: tauri::WebviewWindow,
    session_id: String,
    state: tauri::State<'_, session_end::SessionEndState>,
) {
    state.disarm(window.label(), &session_id);
}

/// #12129: a close request for a session window showing a live session is held
/// until End has been sent (bounded by `session_end::END_TIMEOUT`), then the
/// window is destroyed whatever the outcome.
fn hold_close_to_end_session(app: &tauri::AppHandle, label: &str, api: &tauri::CloseRequestApi) {
    let Some(state) = app.try_state::<session_end::SessionEndState>() else {
        return;
    };
    match state.on_close_requested(label) {
        session_end::CloseDecision::Proceed => {}
        session_end::CloseDecision::AlreadyClosing => api.prevent_close(),
        session_end::CloseDecision::EndFirst(target) => {
            api.prevent_close();
            // Lets a responsive page stop reconnecting while End is in flight.
            // Best effort: a hung page simply never handles it.
            let _ = app.emit_to(label, "session-window-closing", ());
            let app = app.clone();
            let label = label.to_string();
            tauri::async_runtime::spawn(async move {
                // Destroys the window when dropped, so even a panic while
                // sending End cannot leave the close held forever.
                let _destroy = DestroyWindowOnDrop { app, label };
                session_end::send_end(&target).await;
            });
        }
    }
}

/// #12129: finishes a held close by destroying the window. If that fails, the
/// next close request goes ahead instead of being held again.
struct DestroyWindowOnDrop {
    app: tauri::AppHandle,
    label: String,
}

impl Drop for DestroyWindowOnDrop {
    fn drop(&mut self) {
        let destroyed = match self.app.get_webview_window(&self.label) {
            Some(window) => window.destroy().map_err(|e| e.to_string()),
            None => Ok(()),
        };
        if let Err(err) = destroyed {
            eprintln!(
                "Failed to close session window {} after ending its session: {err}",
                self.label
            );
            if let Some(state) = self.app.try_state::<session_end::SessionEndState>() {
                state.close_failed(&self.label);
            }
        }
    }
}

/// Called by DesktopViewer when the device id is known.
/// Maps device_id → calling window so duplicate connects to the same device focus it.
#[tauri::command]
fn register_device(
    window: tauri::WebviewWindow,
    device_id: String,
    state: tauri::State<'_, DeviceMap>,
) {
    let mut map = lock_or_recover(&state.0, "device_map");
    map.insert(device_id, window.label().to_string());
}

/// Called by DesktopViewer when the remote hostname is learned.
/// Updates the SessionMap entry and sets the native window title.
#[tauri::command]
fn update_session_hostname(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    hostname: String,
    state: tauri::State<'_, SessionMap>,
) {
    // Update the window title from Rust (more reliable than JS setTitle)
    if let Some(win) = app.get_webview_window(window.label()) {
        let title = format!("{} — Breeze Viewer", hostname);
        if let Err(err) = win.set_title(&title) {
            eprintln!("Failed to set window title to '{}': {}", title, err);
        }
    }
    let mut map = lock_or_recover(&state.0, "session_map");
    for entry in map.values_mut() {
        if entry.window_label == window.label() {
            entry.hostname = Some(hostname);
            return;
        }
    }
}

/// "Restart & update": apply the stashed update now. On macOS/Linux this swaps
/// the binary and restarts; on Windows `install()` launches the installer and
/// the process exits. Returns `Err` if nothing is staged (e.g. invoked after
/// the slot was already taken) or if the install fails, so the caller's promise
/// rejects instead of silently resolving and stranding the prompt's buttons.
#[tauri::command]
fn apply_pending_update(
    app: tauri::AppHandle,
    pending: tauri::State<'_, PendingUpdate>,
) -> Result<(), String> {
    let taken = {
        let mut slot = lock_or_recover(&pending.0, "pending_update");
        slot.take()
    };
    let Some((update, bytes)) = taken else {
        return Err("no pending update to apply".to_string());
    };
    let version = update.version.clone();
    log_update(
        &app,
        &format!("Applying update {version} (user chose Restart & update)"),
    );

    // On Windows install() launches the installer and terminates the process,
    // so emit a labelled "Installing" first — the exit is then a known step,
    // not a silent crash. (macOS/Linux swap in place and emit "Restarting" below.)
    #[cfg(target_os = "windows")]
    emit_update_status(
        &app,
        UpdateStatus::Installing {
            version: version.clone(),
        },
    );

    if let Err(e) = update.install(bytes) {
        let stage = classify_update_error(UpdateStep::Install, &e);
        report_update_failure(&app, &version, stage, e.to_string());
        return Err(e.to_string());
    }

    // macOS/Linux: the binary was swapped on disk but the running process still
    // holds the old version — restart to apply. (On Windows the line above
    // already exited the process on success.)
    #[cfg(not(target_os = "windows"))]
    {
        emit_update_status(&app, UpdateStatus::Restarting { version });
        app.restart()
    }
    #[cfg(target_os = "windows")]
    Ok(())
}

/// "Remind me later": discard the prompt. On macOS/Linux swap the binary on
/// disk so the next launch is updated; on Windows drop the download (re-checks
/// next launch). Idempotent — `Ok` even when nothing is staged. The disk-swap
/// is best-effort: a failure is logged but not surfaced, since the next launch
/// re-checks regardless.
#[tauri::command]
fn dismiss_pending_update(
    app: tauri::AppHandle,
    pending: tauri::State<'_, PendingUpdate>,
) -> Result<(), String> {
    let taken = {
        let mut slot = lock_or_recover(&pending.0, "pending_update");
        slot.take()
    };
    let Some((update, bytes)) = taken else {
        return Ok(());
    };
    log_update(
        &app,
        &format!(
            "Update {} postponed (user chose Remind me later)",
            update.version
        ),
    );

    #[cfg(not(target_os = "windows"))]
    if let Err(e) = update.install(bytes) {
        let stage = classify_update_error(UpdateStep::Install, &e);
        log_update(
            &app,
            &format!(
                "Deferred update {} disk-swap failed at the {} stage: {e}",
                update.version,
                stage.as_str()
            ),
        );
    }
    #[cfg(target_os = "windows")]
    drop((update, bytes));

    Ok(())
}

/// Focus the highest-numbered session window, or do nothing if none exist.
fn focus_any_session_window(app: &tauri::AppHandle) {
    let counter = app.state::<WindowCounter>();
    let n = *lock_or_recover(&counter.0, "window_counter");
    for i in (1..=n).rev() {
        let label = format!("session-{}", i);
        if let Some(window) = app.get_webview_window(&label) {
            let _ = bring_to_front(&window);
            return;
        }
    }
}

/// Route an incoming deep link URL to the appropriate window.
///
/// - If the session is already active in a window, focus that window.
/// - If the device is, focus its window and end the link's unused session.
/// - Otherwise, create a new session window for it.
fn route_deep_link(app: &tauri::AppHandle, url: String) {
    let url = match validate_deep_link(&url) {
        Ok(url) => url,
        Err(err) => {
            eprintln!("Rejected invalid deep link: {}", err);
            focus_any_session_window(app);
            return;
        }
    };

    // Check device-id dedup first: if a window is already viewing this device,
    // focus it and discard the new deep link entirely.
    // Clone the label and drop the lock BEFORE calling bring_to_front(); on macOS
    // its set_focus pumps the AppKit run loop and can re-enter Tauri command
    // handlers that also need this lock.
    if let Some(device_id) = extract_device_id(&url) {
        let existing_label = {
            let devices = app.state::<DeviceMap>();
            let map = lock_or_recover(&devices.0, "device_map");
            map.get(&device_id).cloned()
        }; // lock released here
        if let Some(label) = existing_label {
            if let Some(window) = app.get_webview_window(&label) {
                if let Err(err) = bring_to_front(&window) {
                    eprintln!("Failed to focus existing device window {}: {}", label, err);
                }
                end_discarded_session(app, &url, &label);
                return;
            }
        }
    }

    // A window created for this device/session moments ago has not registered
    // yet, so the maps above miss it. Focus it rather than build a second
    // window for one connect (#11753).
    let pending_label = app.try_state::<DeepLinkState>().and_then(|state| {
        let links = lock_or_recover(&state.0, "deep_link_state");
        pending_window_for(&url, &links)
    }); // lock released here
    if let Some(label) = pending_label {
        if let Some(window) = app.get_webview_window(&label) {
            if let Err(err) = bring_to_front(&window) {
                eprintln!("Failed to focus pending session window {}: {}", label, err);
            }
            end_discarded_session(app, &url, &label);
            return;
        }
    }

    // Fallback: dedup by session id (covers older web builds and edge cases).
    if let Some(session_id) = extract_session_id(&url) {
        let existing_label = {
            let sessions = app.state::<SessionMap>();
            let map = lock_or_recover(&sessions.0, "session_map");
            map.get(&session_id).map(|e| e.window_label.clone())
        }; // lock released here
        if let Some(label) = existing_label {
            if let Some(window) = app.get_webview_window(&label) {
                if let Err(err) = bring_to_front(&window) {
                    eprintln!("Failed to focus existing session window {}: {}", label, err);
                }
            }
            return;
        }
    }

    // No existing window matched — open a new session window, asking the
    // user first if this computer has not connected to that server before.
    open_session_window_if_allowed(app, url);
}

/// Emit a deep-link-received event to a window with retry delays.
/// Spawns a background thread that emits at +500ms and +2000ms (cumulative)
/// to cover slow webview startup. Stops early if the target window is
/// destroyed, or once the window has applied the link — the frontend calls
/// `clear_pending_deep_link` when it does, so a missing (or different)
/// pending entry means there is nothing left to deliver (#8947).
fn emit_with_retry(app: &tauri::AppHandle, label: &str, url: String) {
    let handle = app.clone();
    let label = label.to_string();
    std::thread::spawn(move || {
        for delay_ms in [500, 1500] {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            // Stop if the target window no longer exists
            if handle.get_webview_window(&label).is_none() {
                eprintln!("Window {} gone — stopping deep link emission", label);
                return;
            }
            if !deep_link_still_pending(&handle, &label, &url) {
                return;
            }
            if let Err(err) = handle.emit_to(&label, "deep-link-received", url.clone()) {
                eprintln!("Failed to emit deep-link-received to {}: {}", label, err);
            }
        }
    });
}

/// True while `url` is still the pending deep link for `label`, i.e. the
/// window has not yet applied it.
fn deep_link_still_pending(app: &tauri::AppHandle, label: &str, url: &str) -> bool {
    match app.try_state::<DeepLinkState>() {
        Some(state) => {
            let links = lock_or_recover(&state.0, "deep_link_state");
            links.get(label).map(String::as_str) == Some(url)
        }
        // No state to consult: keep the previous behaviour and deliver.
        None => true,
    }
}

/// Create a new WebviewWindow for an independent remote desktop session.
///
/// Returns whether a session window is on screen afterwards. The caller at
/// startup needs to know: if the deep link that launched us produces no window
/// and nothing else is showing, the process would sit alive and invisible —
/// the invisible-process symptom this change exists to remove.
fn create_session_window(app: &tauri::AppHandle, url: String) -> bool {
    let (url, origin) = match validate_deep_link_with_origin(&url) {
        Ok(checked) => checked,
        Err(err) => {
            eprintln!("Rejected invalid deep link before window creation: {}", err);
            return false;
        }
    };

    // Only `open_session_window_if_allowed` gets here, and only for a known
    // server or one the user just allowed. Checked again so no other caller
    // can open a window for a server the user never agreed to.
    let known = app
        .try_state::<FirstUseState>()
        .is_some_and(|state| state.servers.contains(&origin));
    if !known {
        eprintln!("Not opening a session window for a server that is not known");
        return false;
    }

    if active_session_window_count(app) >= MAX_SESSION_WINDOWS {
        eprintln!(
            "Rejected deep link because session window limit ({}) is reached",
            MAX_SESSION_WINDOWS
        );
        focus_any_session_window(app);
        // The limit is only reachable when windows already exist, so something
        // is on screen — just not a new one.
        return true;
    }

    let n = {
        let counter = app.state::<WindowCounter>();
        let mut c = lock_or_recover(&counter.0, "window_counter");
        *c += 1;
        *c
    };
    let label = format!("session-{}", n);

    // Store pending deep link for the new window
    if let Some(state) = app.try_state::<DeepLinkState>() {
        let mut links = lock_or_recover(&state.0, "deep_link_state");
        links.insert(label.clone(), url.clone());
    }

    match WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("Connecting...")
        .inner_size(1280.0, 800.0)
        // The toolbar wraps down to this width, and the cards fit in this height.
        .min_inner_size(640.0, 400.0)
        .build()
    {
        Ok(_window) => {
            // WebKitGTK ships with WebRTC switched off, and a service-mode
            // agent accepts nothing else (#9557).
            #[cfg(target_os = "linux")]
            linux_webrtc::enable(&_window);
            #[cfg(target_os = "linux")]
            linux_fullscreen::watch(&_window);

            // A real session took over — retire the anchor window. Hidden, not
            // closed: it is still the process anchor. Failure is cosmetic (the
            // idle card lingers beside the session) and cannot strand the exit
            // path, so log and carry on.
            if let Some(main) = app.get_webview_window("main") {
                if let Err(err) = main.hide() {
                    eprintln!("Failed to hide the idle window: {}", err);
                }
            }
            emit_with_retry(app, &label, url);
            true
        }
        Err(e) => {
            eprintln!("Failed to create session window: {}", e);
            // Clean up orphaned deep link state
            if let Some(state) = app.try_state::<DeepLinkState>() {
                let mut links = lock_or_recover(&state.0, "deep_link_state");
                links.remove(&label);
            }
            false
        }
    }
}

/// Put the anchor window on screen, or exit rather than run invisibly.
///
/// A viewer process with no window and no output is indistinguishable from a
/// crash — exactly the state that was reported. If we cannot show anything,
/// quitting at least gives the user a result they can act on.
fn show_idle_window(app: &tauri::AppHandle) {
    match app.get_webview_window("main") {
        Some(main) => {
            if let Err(err) = main.show() {
                eprintln!("Could not show the idle window ({err}) — exiting rather than running invisibly");
                request_exit(app, 1);
                return;
            }
            // Window managers routinely refuse focus steals; purely cosmetic.
            let _ = bring_to_front(&main);
        }
        None => {
            eprintln!("No 'main' window to show — exiting rather than running invisibly");
            request_exit(app, 1);
        }
    }
}

/// Exit once. Tauri's shutdown destroys every remaining window, which re-enters
/// the `Destroyed` handler — without this latch that handler would call `exit`
/// a second time from inside the teardown it was triggered by.
fn request_exit(app: &tauri::AppHandle, code: i32) {
    if !EXIT_REQUESTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        app.exit(code);
    }
}

/// Cmd+Q (macOS menu, #8241). With remote sessions open, ask in the focused
/// session window first (it renders the confirmation and calls `confirm_quit`);
/// otherwise quit straight away.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn request_quit(app: &tauri::AppHandle) {
    let sessions = active_session_window_count(app);
    let confirmed = QUIT_CONFIRMED.load(std::sync::atomic::Ordering::SeqCst);
    if !session_menu::should_confirm_quit(sessions, confirmed) {
        request_exit(app, 0);
        return;
    }
    let counter = app.state::<WindowCounter>();
    let n = *lock_or_recover(&counter.0, "window_counter");
    let windows: Vec<_> = (1..=n)
        .rev()
        .filter_map(|i| app.get_webview_window(&format!("session-{}", i)))
        .collect();
    let target = windows
        .iter()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| windows.first());
    match target {
        Some(window) => {
            let _ = window.show();
            let _ = bring_to_front(window);
            QUIT_PROMPT_SHOWN.store(false, std::sync::atomic::Ordering::SeqCst);
            if let Err(err) = app.emit_to(window.label(), "quit-requested", sessions) {
                // Nobody can answer the prompt; do what Cmd+Q always did.
                eprintln!("Failed to ask for quit confirmation: {err}");
                request_exit(app, 0);
                return;
            }
            // An emit reaches no one if the window is not listening; never let
            // Cmd+Q silently do nothing.
            let handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(QUIT_PROMPT_ACK_TIMEOUT);
                if !QUIT_PROMPT_SHOWN.load(std::sync::atomic::Ordering::SeqCst) {
                    eprintln!("Quit confirmation was not shown; quitting");
                    let h = handle.clone();
                    let _ = handle.run_on_main_thread(move || request_exit(&h, 0));
                }
            });
        }
        None => request_exit(app, 0),
    }
}

#[tauri::command]
fn quit_prompt_shown() {
    QUIT_PROMPT_SHOWN.store(true, std::sync::atomic::Ordering::SeqCst);
}

#[tauri::command]
fn confirm_quit(app: tauri::AppHandle) {
    QUIT_CONFIRMED.store(true, std::sync::atomic::Ordering::SeqCst);
    request_exit(&app, 0);
}

/// Saves a session screenshot (PNG bytes as the raw invoke body) into the
/// user's Pictures folder, falling back to Downloads. The folder and file name
/// are chosen here, never by the page. Returns the saved path for display.
#[tauri::command]
fn save_screenshot(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw PNG bytes".into());
    };
    let dir = app
        .path()
        .picture_dir()
        .or_else(|_| app.path().download_dir())
        .map_err(|e| format!("no folder to save into: {e}"))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    screenshot::write_screenshot(&dir, bytes, now).map(|p| p.display().to_string())
}

/// Whether the app should quit now that `label` was destroyed.
///
/// Session windows are the app's reason to exist; `main` is only on screen
/// after a manual launch. Either kind closing with no sessions left means
/// nothing is on screen. Pure so this branch is testable without a Tauri
/// runtime — getting it wrong either strands an invisible process or kills a
/// live session out from under the user.
fn should_exit_on_window_destroyed(label: &str, remaining_session_labels: &[String]) -> bool {
    (label == "main" || label.starts_with("session-")) && remaining_session_labels.is_empty()
}

/// Update lifecycle status broadcast to all windows on the `update-status`
/// event so the frontend can show an indicator (see
/// `src/components/UpdateIndicator.tsx`). Without it, the window vanishing
/// (Windows installer) or restarting (macOS/Linux) reads as a crash.
///
/// `#[serde(tag = "phase")]` produces `{ "phase": "downloading", ... }`, which
/// the TS `UpdateStatus` union in `src/lib/updateStatus.ts` mirrors.
#[derive(Clone, serde::Serialize)]
#[serde(tag = "phase", rename_all = "lowercase")]
enum UpdateStatus {
    Available {
        version: String,
    },
    Downloading {
        version: String,
        downloaded: u64,
        total: Option<u64>,
    },
    Installing {
        version: String,
    },
    Restarting {
        version: String,
    },
    Deferred {
        version: String,
    },
    /// `stage` and `error` say where and why it failed (#7681); `logPath` is
    /// the updater log holding the full sequence, `null` when it is unavailable.
    Failed {
        version: String,
        stage: UpdateFailStage,
        error: String,
        #[serde(rename = "logPath")]
        log_path: Option<String>,
    },
    /// Downloaded and waiting for the user to choose Restart & update or
    /// Remind me later. Only emitted when no remote session is active.
    Ready {
        version: String,
    },
}

/// Best-effort broadcast of update status. Emit failures are non-fatal — the
/// update proceeds regardless of whether the UI is listening.
fn emit_update_status(app: &tauri::AppHandle, status: UpdateStatus) {
    if let Err(e) = app.emit("update-status", status) {
        eprintln!("Failed to emit update-status: {}", e);
    }
}

/// `<app log dir>/updater.log`, or `None` when the platform has no log dir.
fn updater_log_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_log_dir()
        .ok()
        .map(|dir| dir.join(UPDATER_LOG_FILE))
}

/// Record an updater event on stderr and in the updater log, returning the
/// log path when the line reached it. The release Windows build has no
/// console, so the log file is the only durable trace (#7681). Best-effort: a
/// log write failure never affects the update.
fn log_update(app: &tauri::AppHandle, message: &str) -> Option<std::path::PathBuf> {
    eprintln!("{message}");
    let path = updater_log_path(app)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    match update_diagnostics::append_log_line(&path, now, message) {
        Ok(()) => Some(path),
        Err(e) => {
            eprintln!("Failed to write {}: {e}", path.display());
            None
        }
    }
}

/// Log a failed update with its stage and cause, and tell the UI the same, so
/// the banner says why instead of only "failed".
fn report_update_failure(
    app: &tauri::AppHandle,
    version: &str,
    stage: UpdateFailStage,
    error: String,
) {
    // Only point the user at the log if this failure actually reached it.
    let logged = log_update(
        app,
        &format!(
            "Update {version} failed at the {} stage: {error}",
            stage.as_str()
        ),
    );
    emit_update_status(
        app,
        UpdateStatus::Failed {
            version: version.to_string(),
            stage,
            error,
            log_path: logged.map(|p| p.display().to_string()),
        },
    );
}

/// Whole-percent download progress, used to throttle UI events to one event
/// per percent. Returns `-1` as a sentinel when the total is unknown or zero
/// (no Content-Length) so the first such call matches the caller's initial
/// `-1` and no spurious `downloading` event is emitted — the banner stays on
/// its indeterminate state instead.
fn download_percent(downloaded: u64, total: Option<u64>) -> i64 {
    match total {
        Some(total) if total > 0 => ((downloaded * 100) / total) as i64,
        _ => -1,
    }
}

/// Check for updates and silently download + install if available.
///
/// Platform behavior after install:
/// - **macOS/Linux**: replaces the app binary on disk while the running process
///   continues in memory. The new version takes effect on next launch.
/// - **Windows**: launches the MSI/NSIS installer and terminates the process.
///   Active remote desktop sessions will be interrupted.
///
/// The 3-second startup delay plus download time means the install typically
/// fires during early session setup, minimising disruption on Windows.
async fn auto_update(app: tauri::AppHandle) {
    // Delay so the initial session connection isn't competing for network
    // bandwidth with the update download. 3s is a rough heuristic to let
    // the WebRTC handshake complete on typical connections.
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;

    // Check-time failures (no network, bad endpoint) go to the log only: no
    // banner is showing yet, and a launch with no reachable update server is
    // not something to interrupt the user about.
    let current = app.package_info().version.to_string();
    // A dev-marker build past its grace period accepts any real release, so a
    // forgotten local build stops outranking every published version (#8956).
    // Release builds get exactly the plugin's default "remote is newer" rule.
    let build_age = running_build_age();
    let build_kind =
        dev_build::classify_build(app.package_info().version.major, build_age.clone().ok());
    if build_kind == dev_build::BuildKind::DevStale {
        let age = match &build_age {
            Ok(age) => format!("built {} days ago", age.as_secs() / 86_400),
            Err(why) => format!("age unknown: {why}"),
        };
        log_update(
            &app,
            &format!(
                "Running development build {current} ({age}; grace {} days): any published release will replace it",
                dev_build::DEV_BUILD_UPDATE_GRACE.as_secs() / 86_400
            ),
        );
    }
    // Setting a comparator replaces the plugin's default rule entirely,
    // including `plugins.updater.allowDowngrades` (unset for the viewer). Add
    // any downgrade policy to `release_supersedes`, not to the config.
    let updater = match app
        .updater_builder()
        .version_comparator(move |current, release| {
            dev_build::release_supersedes(
                build_kind,
                release.version.major,
                release.version > current,
            )
        })
        .build()
    {
        Ok(u) => u,
        Err(e) => {
            log_update(
                &app,
                &format!("Failed to create updater (running {current}): {e}"),
            );
            return;
        }
    };

    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => {
            log_update(&app, &format!("Update check: {current} is up to date"));
            return;
        }
        Err(e) => {
            log_update(
                &app,
                &format!("Update check failed (running {current}): {e}"),
            );
            return;
        }
    };

    log_update(
        &app,
        &format!(
            "Update {} available (running {current}), downloading {}",
            update.version, update.download_url
        ),
    );

    let version = update.version.clone();
    emit_update_status(
        &app,
        UpdateStatus::Available {
            version: version.clone(),
        },
    );

    let progress_app = app.clone();
    let progress_version = version.clone();
    let mut downloaded: u64 = 0;
    // Throttle UI events to whole-percent changes so a fast download doesn't
    // emit thousands of events; stderr logging stays per-chunk for forensics.
    let mut last_emitted_pct: i64 = -1;
    let bytes = match update
        .download(
            move |chunk_len, content_len| {
                downloaded += chunk_len as u64;
                if let Some(total) = content_len {
                    eprintln!("Update download: {downloaded}/{total} bytes");
                }
                let pct = download_percent(downloaded, content_len);
                if pct != last_emitted_pct {
                    last_emitted_pct = pct;
                    emit_update_status(
                        &progress_app,
                        UpdateStatus::Downloading {
                            version: progress_version.clone(),
                            downloaded,
                            total: content_len,
                        },
                    );
                }
            },
            || {
                eprintln!("Update download finished");
            },
        )
        .await
    {
        Ok(bytes) => bytes,
        Err(e) => {
            // Surface the failure so a banner already showing "Downloading…"
            // doesn't stay pinned forever, reintroducing the silent-crash look.
            let stage = classify_update_error(UpdateStep::Download, &e);
            report_update_failure(&app, &version, stage, e.to_string());
            return;
        }
    };

    // `download()` only returns Ok once the signature verified.
    log_update(
        &app,
        &format!(
            "Update {} downloaded and signature verified ({} bytes)",
            update.version,
            bytes.len()
        ),
    );

    // Decide what to do with the download based on whether a remote session is
    // live. Restarting/installing mid-session would kill it, so an active
    // session always defers; otherwise we hand the choice to the user.
    let has_active_sessions = app
        .try_state::<SessionMap>()
        .map(|s| {
            let map = lock_or_recover(&s.0, "session_map");
            !map.is_empty()
        })
        .unwrap_or(false);

    if has_active_sessions {
        // Don't interrupt a live session. macOS/Linux can swap the binary on
        // disk now (takes effect next launch); Windows can't install without
        // exiting, so drop the download and re-check on next launch.
        #[cfg(not(target_os = "windows"))]
        {
            if let Err(e) = update.install(bytes) {
                // Nothing was staged, so "applies when this session ends"
                // would be false — report the failure instead.
                let stage = classify_update_error(UpdateStep::Install, &e);
                report_update_failure(&app, &version, stage, e.to_string());
                return;
            }
        }
        #[cfg(target_os = "windows")]
        {
            drop((update, bytes));
        }
        log_update(
            &app,
            &format!("Update {version}: active remote session, deferring to next launch"),
        );
        emit_update_status(&app, UpdateStatus::Deferred { version });
        return;
    }

    // No active session — stash the download and let the user choose via the
    // Ready prompt (apply_pending_update / dismiss_pending_update).
    if let Some(pending) = app.try_state::<PendingUpdate>() {
        *lock_or_recover(&pending.0, "pending_update") = Some((update, bytes));
        log_update(
            &app,
            &format!("Update {version} ready, awaiting user choice"),
        );
        emit_update_status(&app, UpdateStatus::Ready { version });
    } else {
        // Defensive: clear the banner so a (theoretically impossible) missing
        // state doesn't leave it pinned on "Downloading…" — the silent-look
        // this feature exists to remove.
        report_update_failure(
            &app,
            &version,
            UpdateFailStage::Install,
            "internal error: pending-update state missing; cannot present the update prompt"
                .to_string(),
        );
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Linux: WebKitGTK picks its renderer when the first webview is set up,
    // so this must run before the builder below — and first, while the
    // process is still single-threaded (#8764).
    #[cfg(target_os = "linux")]
    linux_webkit_env::apply();

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Per-device viewer preferences (#8241), kept on this machine only.
        .plugin(tauri_plugin_store::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            get_pending_deep_link,
            clear_pending_deep_link,
            register_session,
            unregister_session,
            arm_session_end,
            disarm_session_end,
            register_device,
            update_session_hostname,
            apply_pending_update,
            dismiss_pending_update,
            get_scheme_registration_error,
            save_screenshot,
            quit_prompt_shown,
            confirm_quit,
            #[cfg(target_os = "linux")]
            linux_fullscreen::is_window_fullscreen,
        ]);

    // macOS: an app menu without the Cmd+W/H/M key equivalents, so those
    // reach the remote; Cmd+Q confirms while sessions are open (K9, #8241).
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .menu(|app| session_menu::build(app))
            .on_menu_event(|app, event| match event.id().as_ref() {
                session_menu::MENU_QUIT => request_quit(app),
                id => session_menu::handle_window_item(app, id),
            });
    }

    // Single instance plugin (desktop only) — ensures deep links open in existing
    // process. A second remote session is launched by the OS handing the running
    // viewer a fresh `breeze://` argv, which this callback receives.
    //
    // IMPORTANT: window operations (set_focus, WebviewWindowBuilder::build) MUST be
    // queued to a LATER event-loop tick, never run inside this callback. As of
    // tauri-plugin-single-instance 2.4.2, the Windows path signals via a synchronous
    // SendMessageW(WM_COPYDATA) to the running viewer's main-thread-owned window, so
    // this callback runs INLINE on the main/event-loop thread (see that crate's
    // windows.rs). build() pumps the wry event loop and needs it to return the new
    // window — doing that re-entrantly from inside the WM_COPYDATA dispatch deadlocks
    // the single thread that drives every window, hanging the whole app ("Not
    // Responding" on a second concurrent session — issue #1409).
    //
    // run_on_main_thread does NOT save us here: as of tauri-runtime-wry 2.11.3 it runs
    // the closure INLINE/synchronously when invoked while already on the main thread
    // (it only queues via proxy.send_event when called from another thread). So calling
    // it directly in this callback still re-enters build() synchronously. We must
    // hop off the main thread FIRST — spawning a thread forces run_on_main_thread
    // down its cross-thread (async-queued) path, deferring build() to a clean tick.
    // This mirrors the macOS on_open_url handler (search `on_open_url`, in the
    // .setup() closure below), which already does this.
    //
    // This callback is the ONLY route for a link reaching a running viewer on
    // Windows/Linux. The plugin is built without its `deep-link` feature, which
    // would also forward the argv to on_open_url and route each link twice —
    // two windows per click (#11753; see Cargo.toml).
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let handle = app.clone();
            let url = first_deep_link_arg(&argv);
            std::thread::spawn(move || {
                let h = handle.clone();
                let _ = handle.run_on_main_thread(move || match url {
                    Some(url) => route_deep_link(&h, url),
                    // No deep link — just activate. Focus most recent session window if any.
                    None => focus_any_session_window(&h),
                });
            });
        }));
    }

    let app = builder
        .setup(|app| {
            // Kept so the idle card can say registration failed instead of
            // claiming the viewer is ready when `breeze://` will not resolve.
            let version = &app.package_info().version;
            let scheme_registration = register_url_scheme_for(&version.to_string(), version.major);
            if let Err(ref err) = scheme_registration {
                eprintln!("breeze:// registration failed: {err}");
            }
            app.manage(SchemeRegistration(Mutex::new(scheme_registration.err())));

            let initial_url = app
                .deep_link()
                .get_current()
                .ok()
                .flatten()
                .and_then(|urls| urls.first().map(|u| u.to_string()));

            let initial_url =
                initial_url.or_else(|| std::env::args().find(|arg| arg.starts_with("breeze:")));

            app.manage(DeepLinkState(Mutex::new(HashMap::new())));
            app.manage(SessionMap(Mutex::new(HashMap::new())));
            app.manage(DeviceMap(Mutex::new(HashMap::new())));
            app.manage(session_end::SessionEndState::default());
            app.manage(WindowCounter(Mutex::new(0)));
            app.manage(PendingUpdate(Mutex::new(None)));

            // Per OS user, in the app-data folder. Without one, nothing is
            // saved and each server is asked about once per run.
            let known_servers_path = match app.path().app_data_dir() {
                Ok(dir) => Some(dir.join(known_servers::FILE_NAME)),
                Err(err) => {
                    eprintln!("No app-data folder for the known-server list: {err}");
                    None
                }
            };
            app.manage(FirstUseState {
                servers: std::sync::Arc::new(known_servers::KnownServers::new(known_servers_path)),
                gate: std::sync::Arc::new(known_servers::FirstUseGate::default()),
            });

            // If launched with a deep link, defer session window creation to
            // the first event loop tick (setup runs before the loop starts).
            if let Some(url) = initial_url {
                let handle = app.handle().clone();
                let _ = app.handle().run_on_main_thread(move || {
                    // A rejected URL or a failed build would otherwise leave the
                    // process alive with no window at all — the same invisible
                    // state the `else` branch below exists to prevent, reached
                    // by a different road.
                    if !open_session_window_if_allowed(&handle, url) {
                        show_idle_window(&handle);
                    }
                });
            } else {
                // Launched with no deep link — which on Linux is the required
                // first run, since the AppImage has to be executed once to
                // register itself as the `breeze://` handler. The anchor window
                // is `visible: false` in tauri.conf.json, so without this the
                // process starts, registers, and then sits in the process list
                // with no window and no output: indistinguishable from a crash
                // Show it so the launch has a visible result.
                //
                // Deferred rather than immediate because "no deep link at
                // setup() time" is not the same as "no deep link": on a macOS
                // cold start via `breeze://`, LaunchServices can deliver the URL
                // to on_open_url *after* setup() returns. Showing the card
                // straight away would flash it on screen before the session
                // window replaces it. Waiting a beat and re-checking means the
                // card usually does not appear in that case — IDLE_CARD_DELAY is
                // a heuristic, not a guarantee, and a slower delivery will still
                // flash the card before the session window replaces it.
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(IDLE_CARD_DELAY);
                    let h = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        // A first-connection question shows the card itself
                        // if the user cancels.
                        if active_session_window_count(&h) > 0 || first_use_question_open(&h) {
                            return;
                        }
                        show_idle_window(&h);
                    });
                });
            }

            let app_handle = app.handle().clone();
            // Listen for deep link events when the app is already running.
            // macOS only in practice: LaunchServices hands a running app the
            // URL as an Apple event. On Windows/Linux a link arrives as a second
            // launch, handled by the single-instance callback above (#11753).
            // IMPORTANT: on macOS, on_open_url fires on the main thread.
            // run_on_main_thread may execute synchronously when already on
            // the main thread, which means route_deep_link → build() would
            // run while the deep-link plugin still holds its internal lock.
            // build() pumps the AppKit run loop → re-entry → deadlock.
            // Fix: spawn a thread so the closure is always queued async.
            app.deep_link().on_open_url(move |event| {
                if let Some(url) = event.urls().first() {
                    let url = url.to_string();
                    let h = app_handle.clone();
                    std::thread::spawn(move || {
                        let h2 = h.clone();
                        let _ = h.run_on_main_thread(move || {
                            route_deep_link(&h2, url);
                        });
                    });
                }
            });

            // Fire-and-forget: update failures must never block the app.
            // Errors are logged inside auto_update(); panics are absorbed by the runtime.
            // Skipped in debug builds so `pnpm tauri dev` can't get clobbered by
            // latest.json pointing at an older stable release.
            #[cfg(not(debug_assertions))]
            {
                let update_handle = app.handle().clone();
                let _update_task = tauri::async_runtime::spawn(auto_update(update_handle));
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Breeze Viewer");

    app.run(|app_handle, event| {
        match event {
            tauri::RunEvent::WindowEvent { label, event, .. } => {
                if let WindowEvent::CloseRequested { api, .. } = &event {
                    hold_close_to_end_session(app_handle, &label, api);
                }
                if let WindowEvent::Destroyed = event {
                    if let Some(state) = app_handle.try_state::<session_end::SessionEndState>() {
                        state.forget(&label);
                    }
                    if let Some(sessions) = app_handle.try_state::<SessionMap>() {
                        let mut map = lock_or_recover(&sessions.0, "session_map");
                        map.retain(|_, entry| entry.window_label != label);
                    }
                    if let Some(devices) = app_handle.try_state::<DeviceMap>() {
                        let mut map = lock_or_recover(&devices.0, "device_map");
                        map.retain(|_, l| l != &label);
                    }
                    if let Some(links) = app_handle.try_state::<DeepLinkState>() {
                        let mut map = lock_or_recover(&links.0, "deep_link_state");
                        map.remove(&label);
                    }

                    // When the last on-screen window closes, exit cleanly rather
                    // than leave an invisible process behind. See
                    // `should_exit_on_window_destroyed` for the rule.
                    let remaining_sessions: Vec<String> = {
                        let counter = app_handle.state::<WindowCounter>();
                        let n = *lock_or_recover(&counter.0, "window_counter");
                        (1..=n)
                            .map(|i| format!("session-{}", i))
                            .filter(|l| l != &label && app_handle.get_webview_window(l).is_some())
                            .collect()
                    };
                    if should_exit_on_window_destroyed(&label, &remaining_sessions) {
                        request_exit(app_handle, 0);
                    }
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                focus_any_session_window(app_handle);
            }
            // Force a clean exit code on macOS. Without this, the
            // NSApplication terminate sequence can conflict with Rust
            // runtime cleanup (tokio, threads, mutexes) and trigger
            // SIGABRT, which macOS interprets as a crash.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Exit => {
                std::process::exit(0);
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_files(_: &Path) -> bool {
        false
    }

    /// #12550: an extracted AppImage (no `$APPIMAGE`) must register its
    /// `AppRun`, not the raw `usr/bin` binary. Launched directly, the binary
    /// runs from whatever directory the desktop picks and WebKit cannot find
    /// its helper processes.
    #[test]
    fn resolve_launcher_path_uses_apprun_for_an_extracted_appimage() {
        let exe = PathBuf::from("/home/u/squashfs-root/usr/bin/breeze-viewer");
        let has_apprun = |p: &Path| p == Path::new("/home/u/squashfs-root/AppRun");
        assert_eq!(
            resolve_launcher_path(None, Some(&exe), &has_apprun),
            Some(PathBuf::from("/home/u/squashfs-root/AppRun"))
        );
        // A mounted AppImage has an AppRun too, but that mount is ephemeral:
        // `$APPIMAGE` still wins.
        let mounted = PathBuf::from("/tmp/.mount_abc/usr/bin/breeze-viewer");
        let mount_apprun = |p: &Path| p == Path::new("/tmp/.mount_abc/AppRun");
        assert_eq!(
            resolve_launcher_path(Some("/home/u/b.AppImage"), Some(&mounted), &mount_apprun),
            Some(PathBuf::from("/home/u/b.AppImage"))
        );
        // Not an AppDir: the executable itself, as before.
        assert_eq!(
            resolve_launcher_path(None, Some(&exe), &no_files),
            Some(exe.clone())
        );
    }

    /// The shipped entry, byte for byte. `entry_action` recognises its own
    /// entries by regenerating them, so any change to this template makes every
    /// entry already on a user's disk look hand-edited: they would then be kept
    /// instead of repointed. Change it only together with a way to recognise
    /// the old text.
    #[test]
    fn desktop_entry_template_is_pinned() {
        assert_eq!(
            desktop_entry_contents("\"/x\""),
            "[Desktop Entry]\nType=Application\nName=Breeze Viewer\n\
             Comment=Breeze remote desktop viewer\nExec=\"/x\" %u\nTerminal=false\n\
             NoDisplay=true\nStartupNotify=true\nStartupWMClass=breeze-viewer\n\
             Categories=Network;RemoteAccess;\nMimeType=x-scheme-handler/breeze;\n"
        );
    }

    /// The real generator and the real decision, together: the entry 0.130.0
    /// wrote for an extracted AppImage is repointed at AppRun, and the entry
    /// this install writes is then left alone.
    #[test]
    fn real_entries_heal_then_settle() {
        let regenerate =
            |launcher: &str| escape_desktop_exec(launcher).map(|q| desktop_entry_contents(&q));
        let exe = Path::new("/home/u/My Apps/squashfs-root/usr/bin/breeze-viewer");
        let apprun = Path::new("/home/u/My Apps/squashfs-root/AppRun");
        let executable = |p: &Path| p == exe || p == apprun;
        let plan = linux_registration_plan(None, Some(exe), None, Some("/home/u"), &executable)
            .expect("plan");
        let old = regenerate(&exe.to_string_lossy()).unwrap();
        assert_eq!(
            linux_desktop_entry::entry_action(Some(&old), &plan.contents, &regenerate, &executable),
            linux_desktop_entry::EntryAction::Write(
                linux_desktop_entry::WriteReason::OursForAnotherLauncher
            )
        );
        assert_eq!(
            linux_desktop_entry::entry_action(
                Some(&plan.contents),
                &plan.contents,
                &regenerate,
                &executable
            ),
            linux_desktop_entry::EntryAction::UpToDate
        );
        // The plan forwards the probe: Exec= is the AppRun, not the binary.
        assert!(
            plan.contents
                .contains("Exec=\"/home/u/My Apps/squashfs-root/AppRun\" %u\n"),
            "{}",
            plan.contents
        );
    }

    /// The ownership rule in `linux_desktop_entry::entry_action` regenerates an
    /// entry from the program its `Exec=` names and compares. That only works
    /// if parsing undoes `escape_desktop_exec` exactly, for every path shape the
    /// generator accepts.
    #[test]
    fn generated_entries_round_trip_through_exec_program() {
        for path in [
            "/home/u/squashfs-root/usr/bin/breeze-viewer",
            "/home/u/My Apps/breeze.AppImage",
            "/home/u/Téléchargements/breeze.AppImage",
            "/home/u/a$b`c\"d",
            "/home/u/breeze%20viewer.AppImage",
        ] {
            let contents = desktop_entry_contents(&escape_desktop_exec(path).unwrap());
            assert_eq!(
                linux_desktop_entry::exec_program(&contents).as_deref(),
                Some(path),
                "{contents}"
            );
            assert!(
                linux_desktop_entry::claims_breeze_scheme(&contents),
                "{contents}"
            );
        }
    }

    /// `$APPIMAGE` must win over `current_exe()`. Inside an AppImage the latter
    /// is the ephemeral squashfs mount, so registering it produces a handler
    /// that breaks the moment the process exits.
    #[test]
    fn resolve_launcher_path_prefers_appimage_over_current_exe() {
        let exe = PathBuf::from("/tmp/.mount_abc123/usr/bin/breeze-viewer");
        assert_eq!(
            resolve_launcher_path(
                Some("/home/u/breeze-viewer-linux.AppImage"),
                Some(&exe),
                &no_files
            ),
            Some(PathBuf::from("/home/u/breeze-viewer-linux.AppImage"))
        );
    }

    #[test]
    fn resolve_launcher_path_falls_back_and_rejects_non_absolute() {
        let exe = PathBuf::from("/opt/breeze/breeze-viewer");
        // Unset, empty, and whitespace-only $APPIMAGE all fall back to the exe.
        for env in [None, Some(""), Some("   ")] {
            assert_eq!(
                resolve_launcher_path(env, Some(&exe), &no_files),
                Some(exe.clone()),
                "APPIMAGE={env:?}"
            );
        }
        // Relative paths are useless in Exec= — reject rather than half-register.
        assert_eq!(
            resolve_launcher_path(Some("./breeze.AppImage"), Some(&exe), &no_files),
            None
        );
        assert_eq!(
            resolve_launcher_path(None, Some(Path::new("breeze-viewer")), &no_files),
            None
        );
        assert_eq!(resolve_launcher_path(None, None, &no_files), None);
        // A valid $APPIMAGE stands alone — current_exe() is never consulted.
        assert_eq!(
            resolve_launcher_path(Some("/opt/breeze.AppImage"), None, &no_files),
            Some(PathBuf::from("/opt/breeze.AppImage"))
        );
    }

    #[test]
    fn xdg_applications_dir_cases() {
        assert_eq!(
            xdg_applications_dir(Some("/home/u/.xdgdata"), Some("/home/u")),
            Some(PathBuf::from("/home/u/.xdgdata/applications"))
        );
        assert_eq!(
            xdg_applications_dir(None, Some("/home/u")),
            Some(PathBuf::from("/home/u/.local/share/applications"))
        );
        // Empty XDG_DATA_HOME is "unset" per the spec, not an empty base path.
        assert_eq!(
            xdg_applications_dir(Some(""), Some("/home/u")),
            Some(PathBuf::from("/home/u/.local/share/applications"))
        );
        // Nothing usable, and a relative base, both yield no directory.
        assert_eq!(xdg_applications_dir(None, None), None);
        assert_eq!(
            xdg_applications_dir(Some("relative/data"), Some("/home/u")),
            None
        );
    }

    #[test]
    fn escape_desktop_exec_quotes_and_escapes() {
        assert_eq!(
            escape_desktop_exec("/home/u/breeze-viewer-linux.AppImage").as_deref(),
            Some("\"/home/u/breeze-viewer-linux.AppImage\"")
        );
        // Spaces are the realistic case (~/Downloads on a localized desktop).
        assert_eq!(
            escape_desktop_exec("/home/u/My Apps/breeze.AppImage").as_deref(),
            Some("\"/home/u/My Apps/breeze.AppImage\"")
        );
        // Non-ASCII survives untouched — ~/Téléchargements on a localized desktop.
        assert_eq!(
            escape_desktop_exec("/home/u/Téléchargements/breeze.AppImage").as_deref(),
            Some("\"/home/u/Téléchargements/breeze.AppImage\"")
        );
        // Shell-significant characters are backslash-escaped inside the quotes.
        assert_eq!(
            escape_desktop_exec("/home/u/a$b`c\"d").as_deref(),
            Some("\"/home/u/a\\$b\\`c\\\"d\"")
        );
        // `%` starts a field code: a literal one must be doubled, or a path like
        // breeze%20viewer.AppImage feeds the parser an undefined `%2` code.
        assert_eq!(
            escape_desktop_exec("/home/u/breeze%20viewer.AppImage").as_deref(),
            Some("\"/home/u/breeze%%20viewer.AppImage\"")
        );
        // A newline would terminate the Exec= key and corrupt the whole file.
        assert_eq!(escape_desktop_exec("/home/u/a\nb"), None);
        assert_eq!(escape_desktop_exec("/home/u/a\tb"), None);
        // Backslash needs a different encoding at each of the two unescaping
        // layers; we decline rather than emit something DE-dependent.
        assert_eq!(escape_desktop_exec("/home/u/a\\b"), None);
    }

    /// The planner is where the env wiring lives — passing HOME where
    /// XDG_DATA_HOME belongs still compiles and still passes every helper test.
    #[test]
    fn linux_registration_plan_wires_env_to_paths() {
        let exe = PathBuf::from("/tmp/.mount_abc/usr/bin/breeze-viewer");
        let plan = linux_registration_plan(
            Some("/home/u/Apps/breeze-viewer-linux.AppImage"),
            Some(&exe),
            None,
            Some("/home/u"),
            &no_files,
        )
        .expect("plan");

        assert_eq!(plan.dir, PathBuf::from("/home/u/.local/share/applications"));
        assert_eq!(
            plan.entry_path,
            PathBuf::from("/home/u/.local/share/applications/breeze-viewer.desktop")
        );
        // The AppImage path wins over the ephemeral mount, and reaches Exec=.
        assert!(
            plan.contents
                .contains("Exec=\"/home/u/Apps/breeze-viewer-linux.AppImage\" %u\n"),
            "{}",
            plan.contents
        );
        // The file we write must be the name we hand to `xdg-mime default`;
        // a desync here is silent non-registration.
        assert_eq!(
            plan.entry_path.file_name().unwrap().to_str().unwrap(),
            plan.entry_name
        );
        // XDG_DATA_HOME takes precedence when set.
        let via_xdg = linux_registration_plan(
            Some("/opt/b.AppImage"),
            None,
            Some("/xdg"),
            Some("/home/u"),
            &no_files,
        )
        .expect("plan");
        assert_eq!(via_xdg.dir, PathBuf::from("/xdg/applications"));
    }

    #[test]
    fn linux_registration_plan_reports_why_it_gave_up() {
        // Relative launcher, unrepresentable launcher, and no home directory —
        // each aborts with a reason the idle card can show the user.
        assert!(linux_registration_plan(
            Some("./rel.AppImage"),
            None,
            None,
            Some("/home/u"),
            &no_files
        )
        .unwrap_err()
        .contains("launcher path"));
        assert!(linux_registration_plan(
            Some("/home/u/a\nb"),
            None,
            None,
            Some("/home/u"),
            &no_files
        )
        .unwrap_err()
        .contains("desktop entry"));
        assert!(
            linux_registration_plan(Some("/opt/b.AppImage"), None, None, None, &no_files)
                .unwrap_err()
                .contains("XDG")
        );
    }

    /// The riskiest new branch: closing the idle card must not kill a live
    /// session, and closing the last session must not strand a ghost process.
    #[test]
    fn exit_only_when_nothing_is_left_on_screen() {
        let one = vec!["session-1".to_string()];
        assert!(
            !should_exit_on_window_destroyed("main", &one),
            "closing the idle card with a live session must not exit"
        );
        assert!(
            !should_exit_on_window_destroyed("session-2", &one),
            "closing one of two sessions must not exit"
        );
        assert!(should_exit_on_window_destroyed("session-1", &[]));
        assert!(should_exit_on_window_destroyed("main", &[]));
        // Windows we don't own shouldn't drive the lifecycle either way.
        assert!(!should_exit_on_window_destroyed("devtools", &[]));
    }

    /// The entry is worthless unless it claims the scheme and forwards the URL,
    /// so lock both: a missing `%u` launches the viewer with no deep link, and
    /// a missing MimeType leaves `breeze://` unclaimed — the exact bug.
    #[test]
    fn desktop_entry_declares_scheme_handler_and_forwards_url() {
        let entry = desktop_entry_contents("\"/home/u/breeze.AppImage\"");
        assert!(entry.starts_with("[Desktop Entry]\n"), "{entry}");
        assert!(
            entry.contains("Exec=\"/home/u/breeze.AppImage\" %u\n"),
            "{entry}"
        );
        assert!(
            entry.contains("MimeType=x-scheme-handler/breeze;\n"),
            "{entry}"
        );
        assert!(entry.contains("Type=Application\n"), "{entry}");
        // NoDisplay is deliberate: without it a deleted AppImage leaves a
        // dead entry in the application menu.
        assert!(entry.contains("NoDisplay=true\n"), "{entry}");
        assert!(entry.ends_with('\n'), "{entry}");
    }

    #[test]
    fn download_percent_cases() {
        let cases = [
            // (downloaded, total, expected)
            (0, Some(200), 0),
            (50, Some(200), 25),
            (1, Some(3), 33), // integer floor, matches the throttle's intent
            (2, Some(3), 66), // floor, not rounded — display rounds separately
            (200, Some(200), 100),
            (210, Some(200), 105), // overshoot is not clamped here; the TS display clamps
            (0, Some(0), -1),      // zero total → sentinel, no divide-by-zero
            (50, None, -1),        // unknown total → sentinel
        ];
        for (downloaded, total, expected) in cases {
            assert_eq!(
                download_percent(downloaded, total),
                expected,
                "download_percent({downloaded}, {total:?})"
            );
        }
    }

    /// Locks the wire shape the TS `UpdateStatus` union in
    /// `src/lib/updateStatus.ts` depends on. If a variant is renamed or a field
    /// changes, this fails — forcing the TS mirror to be updated in lockstep.
    #[test]
    fn update_status_serializes_to_expected_shape() {
        use serde_json::json;
        let v = "1.2.3".to_string();
        let cases = [
            (
                UpdateStatus::Available { version: v.clone() },
                json!({ "phase": "available", "version": "1.2.3" }),
            ),
            (
                UpdateStatus::Downloading {
                    version: v.clone(),
                    downloaded: 50,
                    total: Some(200),
                },
                json!({ "phase": "downloading", "version": "1.2.3", "downloaded": 50, "total": 200 }),
            ),
            (
                UpdateStatus::Downloading {
                    version: v.clone(),
                    downloaded: 50,
                    total: None,
                },
                json!({ "phase": "downloading", "version": "1.2.3", "downloaded": 50, "total": null }),
            ),
            (
                UpdateStatus::Installing { version: v.clone() },
                json!({ "phase": "installing", "version": "1.2.3" }),
            ),
            (
                UpdateStatus::Restarting { version: v.clone() },
                json!({ "phase": "restarting", "version": "1.2.3" }),
            ),
            (
                UpdateStatus::Deferred { version: v.clone() },
                json!({ "phase": "deferred", "version": "1.2.3" }),
            ),
            (
                UpdateStatus::Failed {
                    version: v.clone(),
                    stage: UpdateFailStage::Extract,
                    error: "unsupported Zip archive: Compression method not supported".into(),
                    log_path: Some("C:\\logs\\updater.log".into()),
                },
                json!({
                    "phase": "failed",
                    "version": "1.2.3",
                    "stage": "extract",
                    "error": "unsupported Zip archive: Compression method not supported",
                    "logPath": "C:\\logs\\updater.log",
                }),
            ),
            (
                UpdateStatus::Failed {
                    version: v.clone(),
                    stage: UpdateFailStage::Download,
                    error: "timed out".into(),
                    log_path: None,
                },
                json!({
                    "phase": "failed",
                    "version": "1.2.3",
                    "stage": "download",
                    "error": "timed out",
                    "logPath": null,
                }),
            ),
            (
                UpdateStatus::Ready { version: v.clone() },
                json!({ "phase": "ready", "version": "1.2.3" }),
            ),
        ];
        for (status, expected) in cases {
            assert_eq!(serde_json::to_value(&status).unwrap(), expected);
        }
    }

    #[test]
    fn first_deep_link_arg_cases() {
        // Typical second-instance launch: argv[0] is the exe path, the deep link follows.
        assert_eq!(
            first_deep_link_arg(&[
                "/Applications/Breeze Viewer.app".to_string(),
                "breeze://connect?session=s&code=c".to_string(),
            ])
            .as_deref(),
            Some("breeze://connect?session=s&code=c")
        );
        // `breeze:` (no slashes) is also a valid scheme prefix.
        assert_eq!(
            first_deep_link_arg(&["breeze:vnc?tunnel=t".to_string()]).as_deref(),
            Some("breeze:vnc?tunnel=t")
        );
        // First match wins when (improbably) more than one is present.
        assert_eq!(
            first_deep_link_arg(&["breeze://a".to_string(), "breeze://b".to_string()]).as_deref(),
            Some("breeze://a")
        );
        // No deep link → None (handler falls back to focusing an existing window).
        assert_eq!(first_deep_link_arg(&["exe".to_string()]), None);
        assert_eq!(first_deep_link_arg(&[]), None);
        // A non-breeze arg that merely contains the substring must not match.
        assert_eq!(first_deep_link_arg(&["--url=breeze://x".to_string()]), None);
        // The colon is part of the prefix: a token starting with "breeze" but
        // not "breeze:" (e.g. the helper binary name) must not match.
        assert_eq!(first_deep_link_arg(&["breeze-helper".to_string()]), None);
        assert_eq!(first_deep_link_arg(&["breezed".to_string()]), None);
        // Scheme match is case-sensitive, intentionally kept in sync with the
        // downstream parser (parse_breeze_deep_link strips "breeze:" case-sensitively).
        // The registered scheme is lowercase, so an upcased variant must not match.
        assert_eq!(first_deep_link_arg(&["BREEZE://a".to_string()]), None);
    }

    #[test]
    fn extract_device_id_cases() {
        let cases = [
            ("breeze://connect?session=s&device=d1", Some("d1")),
            ("breeze://connect?device=d1&session=s", Some("d1")),
            ("breeze://connect?session=s&device=", None),
            ("breeze://connect?session=s", None),
            ("breeze://connect", None),
            ("breeze://connect?session=s&xdevice=d1", None),
        ];
        for (url, expected) in cases {
            assert_eq!(
                extract_device_id(url).as_deref(),
                expected,
                "extract_device_id({url:?})"
            );
        }
    }

    #[test]
    fn validate_deep_link_accepts_supported_desktop_and_vnc_links() {
        assert!(validate_deep_link(
            "breeze://connect?session=s&code=c&api=https%3A%2F%2Fapi.example.com"
        )
        .is_ok());
        assert!(validate_deep_link(
            "breeze:connect?session=s&code=c&api=http%3A%2F%2Flocalhost%3A3000"
        )
        .is_ok());
        assert!(validate_deep_link(
            "breeze://vnc?tunnel=t&device=d&code=c&api=https%3A%2F%2Fapi.example.com"
        )
        .is_ok());
    }

    #[test]
    fn validate_deep_link_rejects_malformed_or_incomplete_links() {
        for url in [
            "https://example.com/connect?session=s&code=c",
            "breeze://settings?session=s&code=c&api=https%3A%2F%2Fapi.example.com",
            "breeze://connect?session=s&api=https%3A%2F%2Fapi.example.com",
            "breeze://vnc?tunnel=t&device=d&api=https%3A%2F%2Fapi.example.com",
            "breeze://connect?session=s&code=c&api=javascript%3Aalert(1)",
            "breeze://connect?session=s&code=c&api=http%3A%2F%2F10.0.0.5",
        ] {
            assert!(
                validate_deep_link(url).is_err(),
                "validate_deep_link({url:?}) should reject"
            );
        }
    }

    #[test]
    fn deep_link_names_the_server_origin_it_connects_to() {
        for (url, origin) in [
            (
                "breeze://connect?session=s&code=c&api=https%3A%2F%2FAPI.Example.com%3A443%2Fv1",
                "https://api.example.com",
            ),
            (
                "breeze:connect?session=s&code=c&api=https%3A%2F%2Fapi.example.com%3A8443",
                "https://api.example.com:8443",
            ),
            (
                "breeze://vnc?tunnel=t&device=d&code=c&api=https%3A%2F%2Fapi.example.com",
                "https://api.example.com",
            ),
            (
                "breeze://connect?session=s&code=c&api=http%3A%2F%2Flocalhost%3A3001",
                "http://localhost:3001",
            ),
            // The first api= is the one used, here and in the page.
            (
                "breeze://connect?session=s&code=c&api=https%3A%2F%2Fa.example&api=https%3A%2F%2Fb.example",
                "https://a.example",
            ),
        ] {
            let (_, got) = validate_deep_link_with_origin(url).unwrap();
            assert_eq!(got.as_str(), origin, "{url}");
        }
    }

    #[test]
    fn deep_link_with_credentials_in_api_is_rejected() {
        for url in [
            "breeze://connect?session=s&code=c&api=https%3A%2F%2Fu%40api.example.com",
            "breeze://vnc?tunnel=t&device=d&code=c&api=https%3A%2F%2Fu%3Ap%40api.example.com",
        ] {
            assert!(validate_deep_link(url).is_err(), "{url}");
        }
    }

    #[test]
    fn validate_deep_link_rejects_oversized_parameters() {
        let huge_code = "a".repeat(MAX_CODE_PARAM_BYTES + 1);
        let url = format!(
            "breeze://connect?session=s&code={huge_code}&api=https%3A%2F%2Fapi.example.com"
        );
        assert!(validate_deep_link(&url).is_err());
    }

    /// #11753: with single-instance's `deep-link` feature on, a second launch's
    /// argv is forwarded to the deep-link plugin (→ `on_open_url` →
    /// `route_deep_link`) on Windows/Linux *and* passed to our callback, which
    /// routes it again — one click, two windows. The callback is the one path
    /// for a running instance, so the feature must stay off.
    #[test]
    fn single_instance_does_not_forward_to_deep_link_plugin() {
        let manifest = include_str!("../Cargo.toml");
        let dep = manifest
            .lines()
            .find(|l| l.trim_start().starts_with("tauri-plugin-single-instance"))
            .expect("tauri-plugin-single-instance dependency line");
        assert!(
            !dep.contains("deep-link"),
            "single-instance must not enable `deep-link` (routes every link twice): {dep}"
        );
    }

    fn pending(entries: &[(&str, &str)]) -> HashMap<String, String> {
        entries
            .iter()
            .map(|(label, url)| (label.to_string(), url.to_string()))
            .collect()
    }

    #[test]
    fn pending_window_for_matches_a_window_still_loading_the_same_target() {
        let map = pending(&[
            ("session-1", "breeze://connect?session=s1&code=c1&device=d1"),
            ("session-2", "breeze://vnc?tunnel=t2&device=d2&code=c2"),
        ]);
        // The same link delivered twice (the #11753 double route).
        assert_eq!(
            pending_window_for("breeze://connect?session=s1&code=c1&device=d1", &map).as_deref(),
            Some("session-1")
        );
        // A second session minted for the same device (a double click).
        assert_eq!(
            pending_window_for("breeze://connect?session=s9&code=c9&device=d1", &map).as_deref(),
            Some("session-1")
        );
        // Same session, no device param (older web builds).
        assert_eq!(
            pending_window_for("breeze://connect?session=s1&code=other", &map).as_deref(),
            Some("session-1")
        );
        // Same device via the VNC path.
        assert_eq!(
            pending_window_for("breeze://vnc?tunnel=t3&device=d2&code=c3", &map).as_deref(),
            Some("session-2")
        );
    }

    const WINDOW_API: Option<&str> = Some("https://api.example.com/");

    #[test]
    fn unopened_session_is_a_new_connect_link_the_window_does_not_show() {
        let url =
            "breeze://connect?session=s2&code=c%2B2&api=https%3A%2F%2Fapi.example.com&device=d1";
        let found =
            unopened_session(url, &["s1".to_string()], WINDOW_API).expect("a session to end");
        assert_eq!(found.api_url, "https://api.example.com/");
        assert_eq!(found.session_id, "s2");
        assert_eq!(found.code, "c+2");
    }

    #[test]
    fn unopened_session_spares_the_window_own_session_and_vnc_links() {
        // The window's own link clicked again: ending it would kill that window.
        let own = "breeze://connect?session=s1&code=c1&api=https%3A%2F%2Fapi.example.com&device=d1";
        assert_eq!(unopened_session(own, &["s1".to_string()], WINDOW_API), None);
        // Percent-encoded the same as the window's decoded id.
        let encoded = "breeze://connect?session=s%2D1&code=c1&api=https%3A%2F%2Fapi.example.com";
        assert_eq!(
            unopened_session(encoded, &["s-1".to_string()], WINDOW_API),
            None
        );
        // VNC links carry no desktop session.
        let vnc = "breeze://vnc?tunnel=t1&device=d1&code=c1&api=https%3A%2F%2Fapi.example.com";
        assert_eq!(unopened_session(vnc, &[], WINDOW_API), None);
    }

    #[test]
    fn unopened_session_sends_nothing_to_a_host_the_window_did_not_register() {
        let link = |api: &str| format!("breeze://connect?session=s2&code=c2&api={api}&device=d1");
        for api in [
            "https%3A%2F%2Fevil.example.com",
            "https%3A%2F%2Fapi.example.com%3A8443",
            "http%3A%2F%2Flocalhost%3A3000",
            "not-a-url",
        ] {
            assert_eq!(
                unopened_session(&link(api), &[], WINDOW_API),
                None,
                "api={api}"
            );
        }
        // No registered API yet (the window has not armed its session).
        let same = link("https%3A%2F%2Fapi.example.com");
        assert_eq!(unopened_session(&same, &[], None), None);
    }

    #[test]
    fn pending_window_for_ignores_other_targets() {
        let map = pending(&[("session-1", "breeze://connect?session=s1&code=c1&device=d1")]);
        assert_eq!(
            pending_window_for("breeze://connect?session=s2&code=c2&device=d2", &map),
            None
        );
        assert_eq!(
            pending_window_for("breeze://connect?session=s2&code=c2", &map),
            None
        );
        assert_eq!(
            pending_window_for("breeze://connect?session=s1&code=c1", &pending(&[])),
            None
        );
    }
}
