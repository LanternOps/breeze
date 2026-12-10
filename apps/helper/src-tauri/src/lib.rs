mod app_shell;
mod attachment_fetch;
mod navigation;
mod chrome;
mod ipc;
mod notify;
mod requests_unread;
mod screen_capture;
mod requirements;
mod single_instance;
mod this_computer;
mod timestamp;
mod tray_icon;
mod tray_menu;
mod ui_context;
mod workspace_open;

use crate::attachment_fetch::ATTACHMENT_MAX_BYTES;
use crate::ipc::token::HelperToken;
use crate::ipc::token::{
    credential_for_path, select_credential, CredentialKind, PrincipalState, PrincipalToken,
};
use futures_util::StreamExt;
use reqwest::{header::HeaderMap, Client, Identity, Method};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::{AppHandle, Emitter, Manager, TitleBarStyle};
use tauri_plugin_shell::open;
use tokio::sync::Mutex;

/// Tracks whether a chat session is currently active (set from frontend).
static CHAT_ACTIVE: AtomicBool = AtomicBool::new(false);

// ---------------------------------------------------------------------------
// Agent config types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct AgentConfig {
    pub api_url: String,
    pub agent_id: String,
    pub has_mtls: bool,
    pub os_username: String,
    pub helper_version: String,
}

/// Internal struct that also holds the raw PEM material (never sent to frontend).
#[derive(Debug, Clone)]
struct AgentConfigFull {
    api_url: String,
    /// Helper token the agent left on disk, if this user can read it:
    /// helper_token.yaml (macOS/Linux agents since v0.118.0, readable by the
    /// `breeze` group) or agent.yaml (Windows agents and older macOS/Linux
    /// agents). Only a fallback: the agent also delivers the token over IPC,
    /// and that token wins.
    file_token: Option<String>,
    agent_id: String,
    mtls_cert_pem: Option<String>,
    mtls_key_pem: Option<String>,
}

// ---------------------------------------------------------------------------
// Platform-specific config path
// ---------------------------------------------------------------------------

fn agent_config_path() -> PathBuf {
    // Debug builds honor BREEZE_AGENT_CONFIG so a dev rig can point the helper
    // at a seeded agent.yaml without touching the machine's real enrollment.
    #[cfg(debug_assertions)]
    if let Ok(p) = std::env::var("BREEZE_AGENT_CONFIG") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/Library/Application Support/Breeze/agent.yaml")
    }
    #[cfg(target_os = "windows")]
    {
        let program_data =
            std::env::var("ProgramData").unwrap_or_else(|_| "C:\\ProgramData".into());
        PathBuf::from(program_data)
            .join("Breeze")
            .join("agent.yaml")
    }
    #[cfg(target_os = "linux")]
    {
        PathBuf::from("/etc/breeze/agent.yaml")
    }
}

/// Log a message to the Breeze helper log file.
/// In SYSTEM service context, stderr is not connected to anything visible,
/// so we append to a log file in the Breeze data directory instead.
fn log_helper_error(msg: &str) {
    eprintln!("{}", msg); // still try stderr for non-service contexts
    let log_path = agent_config_path().with_file_name("helper.log");
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        let ts = timestamp::local_log_timestamp();
        let _ = writeln!(f, "[{}] {}", ts, msg);
    }
}

fn helper_token_from_config(
    yaml: &serde_norway::Value,
    secrets: Option<&serde_norway::Value>,
) -> Option<String> {
    secrets
        .and_then(|s| s.get("helper_auth_token"))
        .and_then(|v| v.as_str())
        .or_else(|| yaml.get("helper_auth_token").and_then(|v| v.as_str()))
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
}

/// Beside agent.yaml: where macOS/Linux agents since v0.118.0 keep the helper
/// token (root-owned, mode 0640, group `breeze`), instead of in agent.yaml.
const HELPER_TOKEN_FILE_NAME: &str = "helper_token.yaml";

/// Read and parse a YAML file. Missing, unreadable (e.g. secrets.yaml, which
/// only SYSTEM/root can read) or malformed files are simply absent.
fn read_yaml_file(path: &Path) -> Option<serde_norway::Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_norway::from_str(&s).ok())
}

/// Pick the on-disk helper token from the most authoritative source this user
/// can read: secrets.yaml (only when the Helper runs elevated), then
/// helper_token.yaml, then agent.yaml — helper_token.yaml over agent.yaml as in
/// the agent's own LoadHelperConfig. Empty values are skipped. Never falls
/// back to the full agent bearer token (`auth_token`).
fn file_helper_token(
    yaml: Option<&serde_norway::Value>,
    secrets: Option<&serde_norway::Value>,
    helper_token_file: Option<&serde_norway::Value>,
) -> Option<String> {
    [secrets, helper_token_file, yaml]
        .into_iter()
        .flatten()
        .find_map(|doc| helper_token_from_config(doc, None))
}

/// Re-read the helper token from disk. Quiet by design: every source is
/// optional, and this runs while waiting for the token to show up.
fn read_file_helper_token(agent_yaml: &Path) -> Option<String> {
    file_helper_token(
        read_yaml_file(agent_yaml).as_ref(),
        read_yaml_file(&agent_yaml.with_file_name("secrets.yaml")).as_ref(),
        read_yaml_file(&agent_yaml.with_file_name(HELPER_TOKEN_FILE_NAME)).as_ref(),
    )
}

/// The cached config keeps the on-disk token it found at load time. If it
/// found none, look again: the agent may have written one since (for example
/// once enrollment finished). A token already found is not re-read.
fn refresh_missing_file_token(config: &mut AgentConfigFull, agent_yaml: &Path) {
    if config.file_token.is_none() {
        config.file_token = read_file_helper_token(agent_yaml);
    }
}

/// Parse the agent YAML config from disk.
fn load_agent_config_full() -> Result<AgentConfigFull, String> {
    let path = agent_config_path();

    let contents = std::fs::read_to_string(&path).map_err(|e| {
        log_helper_error(&format!("agent config not found at {}: {}", path.display(), e));
        "Breeze Assist requires the Breeze agent. Ensure the Breeze agent is installed and running on this device.".to_string()
    })?;

    let yaml: serde_norway::Value = serde_norway::from_str(&contents).map_err(|e| {
        log_helper_error(&format!(
            "failed to parse agent config at {}: {}",
            path.display(),
            e
        ));
        "Agent configuration is corrupt. Reinstall the Breeze agent or contact your administrator."
            .to_string()
    })?;

    // secrets.yaml holds the mTLS material. It is readable only by
    // SYSTEM/Administrators (root on Unix), so for a Helper running as the
    // logged-in user this read normally fails and is simply skipped.
    let secrets = read_yaml_file(&path.with_file_name("secrets.yaml"));
    let helper_token_file = read_yaml_file(&path.with_file_name(HELPER_TOKEN_FILE_NAME));

    agent_config_from_yaml(&yaml, secrets.as_ref(), helper_token_file.as_ref())
}

/// Build the Helper's view of the agent config from the parsed agent.yaml,
/// plus secrets.yaml and helper_token.yaml when this user can read them.
/// `server_url` and `agent_id` are required. The helper token is optional:
/// macOS/Linux agents since v0.118.0 no longer write it to agent.yaml, and the
/// agent delivers it over IPC in any case.
fn agent_config_from_yaml(
    yaml: &serde_norway::Value,
    secrets: Option<&serde_norway::Value>,
    helper_token_file: Option<&serde_norway::Value>,
) -> Result<AgentConfigFull, String> {
    let api_url = yaml
        .get("server_url")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            log_helper_error("missing required field 'server_url' in agent config");
            "Agent configuration is incomplete. The agent may still be enrolling \u{2014} wait a moment and retry.".to_string()
        })?
        .to_string();

    let file_token = file_helper_token(Some(yaml), secrets, helper_token_file);

    let agent_id = yaml
        .get("agent_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            log_helper_error("missing required field 'agent_id' in agent config");
            "Agent configuration is incomplete. The agent may still be enrolling \u{2014} wait a moment and retry.".to_string()
        })?
        .to_string();

    let mtls_cert_pem = secrets
        .and_then(|s| s.get("mtls_cert_pem"))
        .and_then(|v| v.as_str())
        .or_else(|| yaml.get("mtls_cert_pem").and_then(|v| v.as_str()))
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty());

    let mtls_key_pem = secrets
        .and_then(|s| s.get("mtls_key_pem"))
        .and_then(|v| v.as_str())
        .or_else(|| yaml.get("mtls_key_pem").and_then(|v| v.as_str()))
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty());

    Ok(AgentConfigFull {
        api_url,
        file_token,
        agent_id,
        mtls_cert_pem,
        mtls_key_pem,
    })
}

/// Shown when the helper token is neither delivered over IPC nor readable on
/// disk. Keep in sync with HELPER_TOKEN_UNAVAILABLE_MESSAGE in
/// src/stores/chatStore.ts.
const HELPER_TOKEN_UNAVAILABLE: &str = "Breeze Assist has not received its credentials from the Breeze agent. Check that the Breeze agent is running, then retry. If this keeps happening, contact your administrator.";

/// Pick the bearer token for an API request: the IPC-delivered token, else the
/// on-disk token. Never returns an empty token — sending `Bearer ` would only
/// produce a confusing 401.
fn select_bearer_token(
    ipc_token: Option<String>,
    file_token: Option<String>,
) -> Result<String, String> {
    ipc_token
        .filter(|t| !t.is_empty())
        .or_else(|| file_token.filter(|t| !t.is_empty()))
        .ok_or_else(|| HELPER_TOKEN_UNAVAILABLE.to_string())
}

// ---------------------------------------------------------------------------
// Helper config (written by Go agent, read by Tauri)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
struct HelperConfig {
    #[serde(default = "default_true")]
    show_open_portal: bool,
    #[serde(default = "default_true")]
    show_device_info: bool,
    #[serde(default = "default_true")]
    show_request_support: bool,
    #[serde(default)]
    portal_url: Option<String>,
    #[serde(default)]
    device_name: Option<String>,
    #[serde(default)]
    device_status: Option<String>,
    #[serde(default)]
    last_checkin: Option<String>,
    /// UI locale of this user session (BRZ-7567). Reserved: the Agent does not
    /// write it yet, so today the OS UI language applies. Also absent in a
    /// config from an older Agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    locale: Option<String>,
    /// Runtime branding (BRZ-7567); absent = Breeze defaults. Validated on load.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    branding: Option<ui_context::HelperBranding>,
    /// Breeze Assist policy fields (#13240 W02), written by the agent
    /// (agent/internal/helper/manager.go `Config`). Absent keys keep today's
    /// behaviour: the assistant on, Home first, no notice, no links.
    /// `assistant_enabled: false` turns off the assistant inside Assist only.
    #[serde(default = "default_true")]
    assistant_enabled: bool,
    /// The tab the window opens on; anything Assist does not know reads as `home`.
    #[serde(default = "default_first_tab")]
    first_tab: String,
    #[serde(default)]
    first_run_notice: bool,
    #[serde(default)]
    custom_links: Vec<CustomLink>,
}

/// One extra tray link from the policy (https only; shown by #13240 W03).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CustomLink {
    label: String,
    url: String,
}

/// Tabs the window may open on (`packages/shared` `ASSIST_FIRST_TABS`).
const ASSIST_FIRST_TABS: [&str; 4] = ["home", "assistant", "requests", "computer"];
pub(crate) const MAX_CUSTOM_LINKS: usize = 8;
pub(crate) const MAX_CUSTOM_LINK_LABEL: usize = 40;
pub(crate) const MAX_CUSTOM_LINK_URL: usize = 500;

fn default_true() -> bool {
    true
}

fn default_first_tab() -> String {
    "home".to_string()
}

impl Default for HelperConfig {
    fn default() -> Self {
        Self {
            show_open_portal: true,
            show_device_info: true,
            show_request_support: true,
            portal_url: None,
            device_name: None,
            device_status: None,
            last_checkin: None,
            locale: None,
            branding: None,
            assistant_enabled: true,
            first_tab: default_first_tab(),
            first_run_notice: false,
            custom_links: Vec::new(),
        }
    }
}

impl HelperConfig {
    /// Re-validates what the Agent wrote (a field that fails is dropped).
    fn sanitized(mut self) -> Self {
        self.branding = self.branding.take().and_then(ui_context::HelperBranding::sanitized);
        self.locale = self.locale.take().map(|l| chrome::sanitize_locale_tag(&l)).filter(|l| !l.is_empty());
        if !ASSIST_FIRST_TABS.contains(&self.first_tab.as_str()) {
            self.first_tab = default_first_tab();
        }
        self.custom_links.retain(CustomLink::valid);
        self.custom_links.truncate(MAX_CUSTOM_LINKS);
        self
    }

    /// The session UI locale (configured, else OS), one of the eight shared locales.
    fn ui_locale(&self) -> &'static str {
        ui_context::resolve_locale(self.locale.as_deref(), chrome::os_ui_locale())
    }
}

/// A Helper catalog string in the current session's UI locale.
pub(crate) fn native_string(key: &str) -> String {
    ui_context::catalog_string(key, load_helper_config().ui_locale())
}

fn helper_config_path() -> PathBuf {
    agent_config_path().with_file_name("helper_config.yaml")
}

/// Extract the value of a `--config <path>` / `--config=<path>` flag from an
/// argv-style iterator.
///
/// The Go agent spawns the helper per user session with
/// `--config <…/sessions/<key>/helper_config.yaml>` so that per-session policy
/// values (tray item visibility, portal URL, device info) reach the helper
/// (`agent/internal/helper/manager.go:447`, `session_state.go:43-49`). The
/// helper must honor that flag; otherwise it falls back to the fixed path next
/// to `agent.yaml`, which holds no policy values, and the tray silently shows
/// the three `HelperConfig::default()` items regardless of policy (issue #1856).
fn config_path_from_args<I, S>(args: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let arg = arg.as_ref();
        if arg == "--config" {
            // `--config <path>` form — value is the next argument.
            if let Some(value) = iter.next() {
                let value = value.as_ref();
                if !value.is_empty() {
                    return Some(PathBuf::from(value));
                }
            }
        } else if let Some(value) = arg.strip_prefix("--config=") {
            // `--config=<path>` form.
            if !value.is_empty() {
                return Some(PathBuf::from(value));
            }
        }
    }
    None
}

#[cfg(test)]
static TEST_ARGS_OVERRIDE: std::sync::Mutex<Option<Vec<String>>> = std::sync::Mutex::new(None);

/// Resolve which helper config file to read: the per-session path supplied via
/// `--config`, or the legacy fixed path next to `agent.yaml` when no flag is
/// passed (preserves single-session behavior for older agents).
fn resolve_helper_config_path() -> PathBuf {
    #[cfg(test)]
    if let Ok(guard) = TEST_ARGS_OVERRIDE.lock() {
        if let Some(ref args) = *guard {
            return config_path_from_args(args.clone().into_iter()).unwrap_or_else(helper_config_path);
        }
    }
    config_path_from_args(std::env::args().skip(1)).unwrap_or_else(helper_config_path)
}

fn load_helper_config() -> HelperConfig {
    let path = resolve_helper_config_path();
    match std::fs::read_to_string(&path) {
        Ok(contents) => match serde_norway::from_str::<HelperConfig>(&contents) {
            Ok(cfg) => cfg.sanitized(),
            Err(e) => {
                // A corrupt/partial config silently reverts the tray to the
                // three default items — the exact #1856 symptom. Log the path
                // and error so a field verification can tell "fix didn't take"
                // apart from "config file is malformed".
                log_helper_error(&format!(
                    "[helper] failed to parse helper config at {}: {}; using defaults",
                    path.display(),
                    e
                ));
                HelperConfig::default()
            }
        },
        Err(e) => {
            // A missing/unreadable per-session config also reverts to defaults.
            // Logged so it is distinguishable from a successful policy that
            // simply enables all three items.
            log_helper_error(&format!(
                "[helper] could not read helper config at {}: {}; using defaults",
                path.display(),
                e
            ));
            HelperConfig::default()
        }
    }
}

fn load_agent_server_url() -> Result<String, String> {
    let path = agent_config_path();
    let contents = std::fs::read_to_string(&path).map_err(|e| {
        log_helper_error(&format!(
            "agent config not found at {}: {}",
            path.display(),
            e
        ));
        "Breeze agent configuration is unavailable.".to_string()
    })?;
    let yaml: serde_norway::Value = serde_norway::from_str(&contents).map_err(|e| {
        log_helper_error(&format!(
            "failed to parse agent config at {}: {}",
            path.display(),
            e
        ));
        "Agent configuration is corrupt.".to_string()
    })?;
    yaml.get("server_url")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            log_helper_error("missing required field 'server_url' in agent config");
            "Agent configuration is incomplete.".to_string()
        })
}

// ---------------------------------------------------------------------------
// Helper status file (read by Go agent for idle detection before updates)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
struct HelperStatus {
    version: String,
    chat_active: bool,
    last_activity: String, // ISO 8601
    pid: u32,
}

fn status_path_from_config_path(config_path: &std::path::Path) -> PathBuf {
    config_path.with_file_name("helper_status.yaml")
}

fn legacy_helper_status_path() -> PathBuf {
    agent_config_path().with_file_name("helper_status.yaml")
}

/// Delete root legacy helper_status.yaml if the helper is running in per-session
/// mode, so the Go agent does not fall back to stale root state when no session is active.
fn cleanup_legacy_status_file(current_status_path: &std::path::Path) {
    let legacy = legacy_helper_status_path();
    if current_status_path != legacy && legacy.exists() {
        let _ = std::fs::remove_file(&legacy);
    }
}

fn helper_status_path() -> PathBuf {
    status_path_from_config_path(&resolve_helper_config_path())
}

fn write_status_file(chat_active: bool) {
    let status = HelperStatus {
        version: env!("CARGO_PKG_VERSION").to_string(),
        chat_active,
        last_activity: timestamp::now_rfc3339(),
        pid: std::process::id(),
    };
    let path = helper_status_path();
    cleanup_legacy_status_file(&path);
    if let Ok(yaml) = serde_norway::to_string(&status) {
        // Atomic write: temp file + rename
        let tmp_path = path.with_extension("yaml.tmp");
        if std::fs::write(&tmp_path, &yaml).is_ok() {
            let _ = std::fs::rename(&tmp_path, &path);
        }
    }
}

// ---------------------------------------------------------------------------
// HTTP client state (cached per-app)
// ---------------------------------------------------------------------------

struct HttpClientState {
    client: Client,
    /// The client for the unread fetch (W08) and the screenshot routes (W06),
    /// which answer any 3xx as a failure.
    no_redirect_client: Client,
    config: AgentConfigFull,
}

/// Global singleton for the HTTP client + config.
/// We use OnceLock<Mutex<Option<...>>> so the first call to helper_fetch or
/// read_agent_config lazily initializes it, and it can be rebuilt if needed.
static HTTP_STATE: OnceLock<Mutex<Option<HttpClientState>>> = OnceLock::new();

fn get_http_state_lock() -> &'static Mutex<Option<HttpClientState>> {
    HTTP_STATE.get_or_init(|| Mutex::new(None))
}

/// Process-global helper auth token delivered over IPC from the Breeze agent.
/// Authoritative over the on-disk `HttpClientState::config.file_token`.
static HELPER_TOKEN: OnceLock<HelperToken> = OnceLock::new();

fn helper_token() -> &'static HelperToken {
    HELPER_TOKEN.get_or_init(HelperToken::new)
}

/// The signed-in person's own credential (W04 #13240). In memory only; read
/// only by `helper_fetch` through `select_credential`.
static PRINCIPAL_TOKEN: OnceLock<PrincipalToken> = OnceLock::new();

fn principal_token() -> &'static PrincipalToken {
    PRINCIPAL_TOKEN.get_or_init(PrincipalToken::new)
}

/// Admits at most one IPC client driver at a time. The driver exits for good
/// on a permanent broker reject (e.g. on Windows, Assist started outside the
/// active console session); the slot lets Retry start a fresh one without ever
/// running two side by side.
#[derive(Default)]
struct IpcDriverSlot(AtomicBool);

impl IpcDriverSlot {
    fn try_claim(&self) -> bool {
        !self.0.swap(true, Ordering::SeqCst)
    }

    fn release(&self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Releases the slot when the driver task ends, however it ends.
struct IpcDriverSlotGuard(&'static IpcDriverSlot);

impl Drop for IpcDriverSlotGuard {
    fn drop(&mut self) {
        self.0.release();
    }
}

/// What the IPC client driver needs to (re)start. Set once during setup.
struct IpcDriverCtx {
    stop: tokio::sync::watch::Receiver<bool>,
    desktop_ctx: crate::ipc::client::DesktopCtx,
}

static IPC_DRIVER_CTX: OnceLock<IpcDriverCtx> = OnceLock::new();
static IPC_DRIVER_SLOT: OnceLock<IpcDriverSlot> = OnceLock::new();

/// Start the IPC client driver unless one is already running. Returns true
/// when a new driver was started.
fn start_ipc_driver() -> bool {
    let Some(ctx) = IPC_DRIVER_CTX.get() else {
        return false;
    };
    let slot = IPC_DRIVER_SLOT.get_or_init(IpcDriverSlot::default);
    if !slot.try_claim() {
        return false;
    }
    let guard = IpcDriverSlotGuard(slot);
    let token = helper_token().clone();
    let stop = ctx.stop.clone();
    let desktop_ctx = ctx.desktop_ctx.clone();
    tauri::async_runtime::spawn(async move {
        let _guard = guard;
        crate::ipc::client::run(token, principal_token().clone(), stop, desktop_ctx).await;
    });
    true
}

/// Build a reqwest::Client, optionally with mTLS identity. Redirects are not
/// followed.
///
/// Trusts the bundled public roots plus the OS trust store (#7550). reqwest
/// fails the build if the OS store yields certificates but none parse; in that
/// case fall back to the bundled roots alone (the pre-#7550 behavior) rather
/// than taking Assist offline, and log why.
fn build_client(cfg: &AgentConfigFull) -> Result<Client, String> {
    build_client_with(cfg, reqwest::redirect::Policy::none)
}

/// [`build_client`] for the unread fetch (W08) and the screenshot routes
/// (W06), which also answer any 3xx as a failure and make no second request.
fn build_no_redirect_client(cfg: &AgentConfigFull) -> Result<Client, String> {
    build_client_with(cfg, reqwest::redirect::Policy::none)
}

fn build_client_with(
    cfg: &AgentConfigFull,
    redirect: fn() -> reqwest::redirect::Policy,
) -> Result<Client, String> {
    let identity = match (&cfg.mtls_cert_pem, &cfg.mtls_key_pem) {
        (Some(cert_pem), Some(key_pem)) => {
            // reqwest Identity expects PEM with both cert and key concatenated.
            let combined_pem = format!("{}\n{}", cert_pem, key_pem);
            Some(
                Identity::from_pem(combined_pem.as_bytes())
                    .map_err(|e| format!("Failed to build mTLS identity: {}", e))?,
            )
        }
        _ => None,
    };

    let builder = |native_roots: bool| {
        // Never follow redirects: every request is checked against the
        // configured API URL before the bearer header is attached, and a
        // followed redirect would carry that header to a URL nothing checked.
        // A 3xx is returned to the caller as-is.
        let mut b = Client::builder()
            .use_rustls_tls()
            .tls_built_in_native_certs(native_roots)
            .redirect(redirect());
        if let Some(identity) = identity.clone() {
            b = b.identity(identity);
        }
        b
    };

    match builder(true).build() {
        Ok(client) => Ok(client),
        Err(native_err) => {
            log_helper_error(&format!(
                "HTTP client build with OS trust store failed ({:?}); \
                 falling back to bundled public roots only",
                native_err
            ));
            builder(false)
                .build()
                .map_err(|e| format!("Failed to build HTTP client: {}", e))
        }
    }
}

const GENERIC_CONNECT_ERROR: &str =
    "Cannot connect to the Breeze server. Check your network connection.";
const CERTIFICATE_CONNECT_ERROR: &str =
    "Cannot connect to the Breeze server: its TLS certificate is not trusted on this computer. \
     If the server uses a private certificate authority, install that CA in the operating \
     system's trusted root certificate store.";
const CLIENT_CERTIFICATE_REJECTED_ERROR: &str =
    "Cannot connect to the Breeze server: the server rejected this computer's TLS client \
     certificate. The Breeze agent may need to be re-enrolled.";

/// User-facing message for a request that failed before a response arrived
/// (#7550). TLS failures surface as connect errors whose cause chain ends in a
/// rustls error; name the certificate problem instead of blaming the network.
/// The top-level error is skipped because its Display embeds the request URL.
/// The full chain is still logged by callers.
fn transport_error_message(err: &(dyn std::error::Error + 'static)) -> String {
    let mut current = err.source();
    while let Some(e) = current {
        let msg = e.to_string().to_ascii_lowercase();
        // We rejected the server's certificate (UnknownIssuer, expired, name
        // mismatch, ...).
        if msg.contains("invalid peer certificate") {
            return CERTIFICATE_CONNECT_ERROR.to_string();
        }
        // The server rejected ours (mTLS): BadCertificate, CertificateRequired,
        // CertificateExpired/Revoked, UnknownCA, ...
        if msg.contains("received fatal alert")
            && (msg.contains("certificate") || msg.contains("unknownca"))
        {
            return CLIENT_CERTIFICATE_REJECTED_ERROR.to_string();
        }
        current = e.source();
    }
    GENERIC_CONNECT_ERROR.to_string()
}

/// Ensure the HTTP state is initialized, returning a reference. Caller holds the mutex guard.
async fn ensure_http_state() -> Result<(), String> {
    let lock = get_http_state_lock();
    let mut guard = lock.lock().await;
    if guard.is_none() {
        *guard = Some(build_http_state(load_agent_config_full()?)?);
    }
    Ok(())
}

/// Both clients for `cfg`, and the config they were built from.
fn build_http_state(cfg: AgentConfigFull) -> Result<HttpClientState, String> {
    Ok(HttpClientState {
        client: build_client(&cfg)?,
        no_redirect_client: build_no_redirect_client(&cfg)?,
        config: cfg,
    })
}

/// The client a `helper_fetch` call is sent with: the shared one, or for the
/// screenshot routes the no-redirect one. Neither follows a redirect; for an
/// ordinary call a 3xx is handed back as its answer, for the screenshot
/// routes `refuse_redirect` turns it into a failure.
fn client_for(state: &HttpClientState, redirect_is_answer: bool) -> Client {
    if redirect_is_answer {
        state.client.clone()
    } else {
        state.no_redirect_client.clone()
    }
}

/// A screenshot-route call (`redirect_is_answer` false) takes a 3xx answer as
/// its failure.
fn refuse_redirect(redirect_is_answer: bool, status: u16) -> Result<(), String> {
    if !redirect_is_answer && (300..400).contains(&status) {
        return Err(attachment_fetch::ERR_REDIRECT.to_string());
    }
    Ok(())
}

/// Drop the cached HTTP client + agent config so the next request re-reads
/// agent.yaml (#2288). Called on transport-level failures: after a backup
/// server promotion the agent rewrites server_url, and re-reading is how the
/// helper follows the swap without a restart.
async fn invalidate_http_state() {
    let lock = get_http_state_lock();
    let mut guard = lock.lock().await;
    *guard = None;
}

// ---------------------------------------------------------------------------
// Window helpers (tray integration)
// ---------------------------------------------------------------------------

/// Whether this launch should put the main window on screen (#8138).
///
/// The agent always spawns the helper with `--config` (logon, updates,
/// watcher restarts) and those launches stay hidden in the tray. A launch
/// without `--config` is a person — Start menu, Dock, double-click — and
/// opens the window, as does an explicit `--show`. The value after
/// `--config` is a path and never counts as a flag.
fn launch_requests_window<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut has_config = false;
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let arg = arg.as_ref();
        if arg == "--show" {
            return true;
        }
        if arg == "--config" {
            has_config = true;
            iter.next();
        } else if arg.starts_with("--config=") {
            has_config = true;
        }
    }
    !has_config
}

/// Window-state flags restored on startup. VISIBLE is excluded so a window
/// that was open when the helper last exited does not reappear on the next
/// spawn (#8138); size, position and maximized state are still restored.
fn window_state_flags() -> tauri_plugin_window_state::StateFlags {
    tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE
}

/// Show the main window and bring it to focus.
fn show_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // macOS (#8399): with no Dock icon (Accessory policy) there is no
        // other way back for a minimized window; show() and set_focus() do
        // not deminiaturize it.
        #[cfg(target_os = "macos")]
        if let Err(e) = window.unminimize() {
            eprintln!("[helper] Failed to unminimize window: {}", e);
        }
        if let Err(e) = window.show() {
            eprintln!("[helper] Failed to show window: {}", e);
        }
        if let Err(e) = window.set_focus() {
            eprintln!("[helper] Failed to focus window: {}", e);
        }
    }
}

/// Hide the main window (back to tray-only mode).
#[tauri::command]
fn hide_window(app: tauri::AppHandle, window: tauri::WebviewWindow) {
    if crate::ipc::message::deny_message_window(window.label()).is_err() {
        return;
    }
    hide_main_window(&app);
}

/// The tray/menu path to hide the main window (not a Tauri command).
fn hide_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if let Err(e) = window.hide() {
            eprintln!("[helper] Failed to hide window: {}", e);
        }
    }
}

/// Minimize the main window.
#[tauri::command]
fn minimize_window(app: tauri::AppHandle, window: tauri::WebviewWindow) {
    if crate::ipc::message::deny_message_window(window.label()).is_err() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if let Err(e) = window.minimize() {
            eprintln!("[helper] Failed to minimize window: {}", e);
        }
    }
}

/// Submit the local user's answer to the remote-session consent prompt.
///
/// Invoked by the React consent window on Allow / Deny, and — for a v2 prompt
/// (`nonce` present) — when its countdown runs out (`decision` = `expired`).
/// The event goes to the live IPC session loop via the
/// [`ConsentBridge`](crate::ipc::desktop::ConsentBridge); the loop's
/// `ConsentTracker` turns it into the `consent_result` for the agent. Then we
/// close the consent window.
///
/// If no IPC session is live the answer is dropped; the agent then reports the
/// prompt as unanswered, which never starts a session on its own.
#[tauri::command]
fn submit_consent(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    session_id: String,
    decision: String,
    nonce: Option<String>,
) {
    if crate::ipc::message::deny_message_window(window.label()).is_err() {
        eprintln!("[helper] submit_consent refused: caller is a message window");
        return;
    }
    // Normalize to the values the tracker understands; anything unexpected
    // is treated as a deny (fail-closed).
    let decision = match decision.as_str() {
        "allow" => "allow",
        "expired" => "expired",
        _ => "deny",
    }
    .to_string();

    if let Some(bridge) = app.try_state::<std::sync::Arc<crate::ipc::desktop::ConsentBridge>>() {
        let submitted = bridge.submit(crate::ipc::desktop::UiEvent::Decision {
            session_id,
            nonce: nonce.filter(|n| !n.is_empty()),
            decision,
        });
        if !submitted {
            eprintln!("[helper] submit_consent: no live IPC session to deliver the answer");
        }
    } else {
        eprintln!("[helper] submit_consent: consent bridge not initialized");
    }

    crate::ipc::desktop::close_consent_window(&app);
}

/// The consent window has rendered the prompt for `nonce` and it is visible;
/// the agent starts the countdown from here (v2 presentation acknowledgement).
#[tauri::command]
fn consent_presented(app: tauri::AppHandle, window: tauri::WebviewWindow, nonce: String) {
    if crate::ipc::message::deny_message_window(window.label()).is_err() {
        return;
    }
    if nonce.is_empty() {
        return;
    }
    match app.try_state::<std::sync::Arc<crate::ipc::desktop::ConsentBridge>>() {
        Some(bridge) => {
            if !bridge.submit(crate::ipc::desktop::UiEvent::Presented { nonce }) {
                eprintln!("[helper] consent_presented: no live IPC session");
            }
        }
        None => eprintln!("[helper] consent_presented: consent bridge not initialized"),
    }
}

/// The request the consent window should display. The window pulls it on
/// mount, so a `consent-request` event emitted before its listener was ready
/// is never lost.
#[tauri::command]
fn get_consent_request(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Option<serde_json::Value> {
    if crate::ipc::message::deny_message_window(window.label()).is_err() {
        return None;
    }
    app.try_state::<std::sync::Arc<crate::ipc::desktop::ConsentBridge>>()
        .and_then(|bridge| bridge.current())
}

/// The label the session banner shows. The banner page pulls it on mount, so
/// a `banner-show` event emitted before its listener was ready is never lost
/// (#13047). Only the banner window may read it.
#[tauri::command]
fn get_banner_state(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Option<crate::ipc::desktop::BannerView> {
    if !crate::ipc::desktop::banner_window_allowed(window.label()) {
        return None;
    }
    app.try_state::<std::sync::Arc<crate::ipc::desktop::BannerState>>()
        .and_then(|state| crate::ipc::desktop::banner_view_for(window.label(), &state))
}

/// The pending caller-verification request for this window. Only the window
/// labelled `caller-verify-<verification_id>` may read it.
#[tauri::command]
fn get_caller_verify_request(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::caller_verify::CallerVerifyBridge>>,
    verification_id: String,
) -> Result<crate::ipc::caller_verify::View, String> {
    if !crate::ipc::caller_verify::label_matches(window.label(), &verification_id) {
        return Err("wrong window".into());
    }
    bridge
        .get(&verification_id)
        .ok_or_else(|| "request unavailable".into())
}

/// The MSP logo for the caller-verify card (#10190 W04): the logo bytes the
/// agent synced in `prompt_branding_sync`, only for the window of a live
/// request, and only when `sha256` (from `/helper/config` `branding.logo`) is
/// the synced logo's sha. `None` when it is not: the card then falls back to
/// the https `logoUrl`, or no logo. Hands out the logo and nothing else of
/// the identity (`get_prompt_identity` stays closed to caller-verify windows).
#[tauri::command]
fn get_caller_verify_logo(
    window: tauri::WebviewWindow,
    caller: tauri::State<'_, std::sync::Arc<crate::ipc::caller_verify::CallerVerifyBridge>>,
    prompts: tauri::State<'_, std::sync::Arc<crate::ipc::prompt::PromptBridge>>,
    verification_id: String,
    sha256: String,
) -> Result<Option<crate::ipc::prompt::CallerVerifyLogo>, String> {
    if !crate::ipc::caller_verify::label_matches(window.label(), &verification_id) {
        return Err("wrong window".into());
    }
    if caller.get(&verification_id).is_none() {
        return Err("request unavailable".into());
    }
    let logo = prompts.tracker().identity_logo_for(&sha256);
    Ok(logo)
}

/// What the message card in this window should render. Only the window
/// labelled `message-<message_id>` may read it.
#[tauri::command]
fn get_message_view(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::message::MessageBridge>>,
    message_id: String,
) -> Result<crate::ipc::message::MessageView, String> {
    if !crate::ipc::message::label_matches(window.label(), &message_id) {
        return Err("wrong window".into());
    }
    let mut view = bridge.view(&message_id).ok_or_else(|| String::from("message unavailable"))?;
    view.locale = Some(load_helper_config().ui_locale().to_string());
    Ok(view)
}

/// The user clicked Acknowledge. The tracker turns it into at most one
/// `message_ack`; the card then closes.
#[tauri::command]
fn message_ack(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::message::MessageBridge>>,
    message_id: String,
) -> Result<(), String> {
    if !crate::ipc::message::label_matches(window.label(), &message_id) {
        return Err("wrong window".into());
    }
    // No live session: keep the card open and surface the error so the user
    // can retry (closing would lose the acknowledgement silently).
    bridge.submit_ack(&message_id).inspect_err(|_| {
        eprintln!("[helper] message_ack: no live IPC session to deliver the acknowledgement");
    })?;
    let _ = window.close();
    Ok(())
}

/// The user closed the card without acknowledging (`message_dismissed`, user).
#[tauri::command]
fn message_close(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::message::MessageBridge>>,
    message_id: String,
) -> Result<(), String> {
    if !crate::ipc::message::label_matches(window.label(), &message_id) {
        return Err("wrong window".into());
    }
    bridge.submit(crate::ipc::message::MsgEvent::Closed(message_id));
    let _ = window.close();
    Ok(())
}

/// What the endpoint live chat window in this window should render. Only the
/// window labelled `chat-<conversation_id>` may read it (#8743).
#[tauri::command]
fn get_chat_view(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::chat::ChatBridge>>,
    conversation_id: String,
) -> Result<crate::ipc::chat::ChatView, String> {
    if !crate::ipc::chat::label_matches(window.label(), &conversation_id) {
        return Err("wrong window".into());
    }
    bridge.view(&conversation_id).ok_or_else(|| "chat unavailable".into())
}

/// The `chat_send_reply` result: the nonce the reply travels under.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatReplyAck {
    client_nonce: String,
}

/// The user sent a reply. Rust validates (conversation open, replies allowed,
/// trimmed 1..=2000 chars), generates a fresh nonce, records the reply as
/// pending and sends `chat_reply`; the status settles on `chat_reply_result`.
/// `client_nonce` re-sends a failed reply under its ORIGINAL nonce.
#[tauri::command]
fn chat_send_reply(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::chat::ChatBridge>>,
    conversation_id: String,
    body: String,
    client_nonce: Option<String>,
) -> Result<ChatReplyAck, String> {
    if !crate::ipc::chat::label_matches(window.label(), &conversation_id) {
        return Err("wrong window".into());
    }
    let nonce = bridge
        .send_reply(&conversation_id, &body, client_nonce.as_deref())
        .inspect_err(|e| eprintln!("[helper] chat_send_reply refused: {e}"))?;
    if let Some(view) = bridge.view(&conversation_id) {
        crate::ipc::desktop::emit_chat_update(&app, &view);
    }
    Ok(ChatReplyAck { client_nonce: nonce })
}

/// The chat window was looked at (focused / became visible): clear its unread
/// badge. Local only; nothing is sent to the agent.
#[tauri::command]
fn chat_mark_read(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::chat::ChatBridge>>,
    conversation_id: String,
) -> Result<(), String> {
    if !crate::ipc::chat::label_matches(window.label(), &conversation_id) {
        return Err("wrong window".into());
    }
    if bridge.tracker().mark_read(&conversation_id) {
        refresh_chat_tray(&app);
    }
    Ok(())
}

/// What the prompt card in this window should render (#10190). Only the window
/// labelled `prompt-<hash of prompt_id>` may read it.
#[tauri::command]
fn get_prompt_view(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::prompt::PromptBridge>>,
    prompt_id: String,
) -> Result<crate::ipc::prompt::PromptView, String> {
    if !crate::ipc::prompt::label_matches(window.label(), &prompt_id) {
        return Err("wrong window".into());
    }
    let now = crate::ipc::client::now_unix_ms();
    let view = bridge.tracker().view(&prompt_id, now);
    view.ok_or_else(|| "prompt unavailable".into())
}

/// The person chose an action on the card (click or keyboard). At most one
/// action is in flight per prompt; an Err (no live session, already sending)
/// is shown on the card, which stays up so the person can retry.
#[tauri::command]
fn prompt_card_action(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::prompt::PromptBridge>>,
    prompt_id: String,
    action_id: String,
    via: String,
) -> Result<(), String> {
    if !crate::ipc::prompt::label_matches(window.label(), &prompt_id) {
        return Err("wrong window".into());
    }
    // A card can only be clicked or keyed; "list" belongs to the main window.
    let via = match via.as_str() {
        "click" => crate::ipc::prompt::ActionVia::Click,
        "keyboard" => crate::ipc::prompt::ActionVia::Keyboard,
        _ => return Err("invalid via".into()),
    };
    let sent = bridge.act(crate::ipc::client::now_unix_ms(), &prompt_id, &action_id, via);
    crate::ipc::desktop::publish_prompt_state(&app, Some(&prompt_id));
    sent
}

/// Esc / the card's hide control: the safe action on a pending decision (the
/// card stays up), otherwise hide the card (`prompt_closed{hidden}`); the list
/// entry stays either way. Hiding is never a domain action. `via` is how the
/// person did it (`keyboard` for Esc, `click` otherwise).
#[tauri::command]
fn prompt_card_hide(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::prompt::PromptBridge>>,
    prompt_id: String,
    via: String,
) -> Result<(), String> {
    if !crate::ipc::prompt::label_matches(window.label(), &prompt_id) {
        return Err("wrong window".into());
    }
    let via = match via.as_str() {
        "click" => crate::ipc::prompt::ActionVia::Click,
        "keyboard" => crate::ipc::prompt::ActionVia::Keyboard,
        _ => return Err("invalid via".into()),
    };
    let effect = bridge.dismiss(crate::ipc::client::now_unix_ms(), &prompt_id, via);
    if let Ok(crate::ipc::prompt::DismissEffect::Hidden | crate::ipc::prompt::DismissEffect::Nothing) = effect {
        if let Err(e) = window.destroy() {
            eprintln!("[helper] prompt card could not be closed (promptId={prompt_id}): {e}");
            return Err("This notification could not be closed. Try again.".into());
        }
    }
    crate::ipc::desktop::publish_prompt_state(&app, Some(&prompt_id));
    effect.map(|_| ())
}

/// The remote-session pill (#10190 W06) asks its own window to grow (expanded)
/// or shrink (collapsed). Renderer-local (P7): nothing is sent to the agent.
/// Only the pill's own window, and only while the tracker holds it open.
#[tauri::command]
fn prompt_pill_expand(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::prompt::PromptBridge>>,
    prompt_id: String,
    expanded: bool,
) -> Result<(), String> {
    if !crate::ipc::prompt::label_matches(window.label(), &prompt_id) {
        return Err("wrong window".into());
    }
    if !bridge.tracker().indicator_open(&prompt_id) {
        return Err("not a session indicator".into());
    }
    crate::ipc::desktop::size_prompt_pill(&window, expanded)
}

/// The script that points the main window at Request Support for
/// `session_id` (#10190 W06, OD-6 (b)): it sets the hash AppShell reads
/// (`#request-support/<locale>/<id>`, `locale` = the session prompt's, for the
/// pre-filled draft) and nothing else. None unless the id is of the promptId
/// charset (`[A-Za-z0-9._:-]`, at most 200) and the locale is a prompt locale
/// tag, so nothing else can reach the script; it is also a JSON string
/// literal, never spliced code.
fn request_support_script(session_id: &str, locale: &str) -> Option<String> {
    let ok = !session_id.is_empty()
        && session_id.len() <= 200
        && session_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
        && crate::ipc::prompt::valid_locale(locale);
    if !ok {
        return None;
    }
    let hash = serde_json::to_string(&format!("#request-support/{locale}/{session_id}")).ok()?;
    Some(format!("window.location.hash = {hash};"))
}

/// Open the main window's Request Support flow pre-filled for the remote
/// session (#10190 W06, OD-6 (b)). The shell opens the send form with the
/// draft when requests are on, and the assistant when they are off
/// (#13240 W05). The ONE prompt path to the main window
/// besides the tray (#8138): called only from the IPC loop's
/// `prompt_action_result` handler, with what the tracker hands out once after
/// the agent `accepted` the person's own "Report a problem" click
/// (`PromptTracker::take_request_support`). Pinned by
/// `prompt_rs_never_shows_main_window`.
pub(crate) fn open_request_support(app: &tauri::AppHandle, req: &crate::ipc::prompt::RequestSupport) {
    let Some(script) = request_support_script(&req.session_id, &req.locale) else {
        eprintln!("[helper] Request Support not opened: unexpected session id or locale");
        return;
    };
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("[helper] Request Support not opened: the main window does not exist");
        return;
    };
    if let Err(e) = window.eval(script) {
        eprintln!("[helper] Request Support could not be opened: {e}");
        return;
    }
    show_window(app);
}

/// The MSP identity for the prompt header (#10190 W03): the main window
/// (Notifications tab locale) and prompt cards only.
#[tauri::command]
fn get_prompt_identity(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::prompt::PromptBridge>>,
) -> Result<crate::ipc::prompt::PromptIdentityView, String> {
    if !crate::ipc::desktop::identity_window_allowed(window.label()) {
        return Err("wrong window".into());
    }
    let view = bridge.tracker().identity_view();
    Ok(view)
}

/// The one notification list for the main window's Notifications tab
/// (#10190 W04): this session's prompt entries and endpoint message cards.
/// The main window only; the `prompt-list-updated` notice that prompts this
/// pull carries a version and nothing else.
#[tauri::command]
fn get_notification_list(
    window: tauri::WebviewWindow,
    prompts: tauri::State<'_, std::sync::Arc<crate::ipc::prompt::PromptBridge>>,
    messages: tauri::State<'_, std::sync::Arc<crate::ipc::message::MessageBridge>>,
) -> Result<crate::ipc::notifications::NotificationListView, String> {
    if !crate::ipc::desktop::list_window_allowed(window.label()) {
        return Err("wrong window".into());
    }
    let now = crate::ipc::client::now_unix_ms();
    Ok(crate::ipc::notifications::list_view(&prompts, &messages, now))
}

/// An action chosen from the Notifications tab (`via: list`). Main window only.
#[tauri::command]
fn prompt_list_action(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::prompt::PromptBridge>>,
    prompt_id: String,
    action_id: String,
) -> Result<(), String> {
    if !crate::ipc::desktop::list_window_allowed(window.label()) {
        return Err("wrong window".into());
    }
    let sent = bridge.act(
        crate::ipc::client::now_unix_ms(),
        &prompt_id,
        &action_id,
        crate::ipc::prompt::ActionVia::List,
    );
    crate::ipc::desktop::publish_prompt_state(&app, Some(&prompt_id));
    sent
}

/// Submit the local user's choice (`<one of the 3 numbers>` | `not_me` |
/// `timeout`). Single-use; the Rust side enforces the deadline. Closes the
/// window on success.
#[tauri::command]
fn submit_caller_verify(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, std::sync::Arc<crate::ipc::caller_verify::CallerVerifyBridge>>,
    verification_id: String,
    choice: String,
) -> Result<(), String> {
    if !crate::ipc::caller_verify::label_matches(window.label(), &verification_id) {
        return Err("wrong window".into());
    }
    bridge.submit(&verification_id, &choice)?;
    // The answer is already queued; a failed close must not look like a failed submit.
    let _ = window.close();
    Ok(())
}

/// Update the helper status file when chat activity changes.
/// Called from the frontend when a chat session starts/ends or on message activity.
#[tauri::command]
fn update_chat_active(window: tauri::WebviewWindow, active: bool) {
    if crate::ipc::message::deny_message_window(window.label()).is_err() {
        return;
    }
    CHAT_ACTIVE.store(active, Ordering::Relaxed);
    write_status_file(active);
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
async fn read_agent_config(window: tauri::WebviewWindow) -> Result<AgentConfig, String> {
    crate::ipc::message::deny_message_window(window.label())?;
    // Also initializes the HTTP client as a side effect.
    ensure_http_state().await?;

    let lock = get_http_state_lock();
    let guard = lock.lock().await;
    let state = guard
        .as_ref()
        .ok_or_else(|| "HTTP state not initialized".to_string())?;

    Ok(AgentConfig {
        api_url: state.config.api_url.clone(),
        agent_id: state.config.agent_id.clone(),
        has_mtls: state.config.mtls_cert_pem.is_some() && state.config.mtls_key_pem.is_some(),
        os_username: os_username(),
        helper_version: env!("CARGO_PKG_VERSION").to_string(),
    })
}

#[tauri::command]
fn get_os_username(window: tauri::WebviewWindow) -> Result<String, String> {
    crate::ipc::message::deny_message_window(window.label())?;
    Ok(os_username())
}

fn os_username() -> String {
    // When running as SYSTEM (spawned by agent service), whoami returns "SYSTEM".
    // Fall back to the USERNAME environment variable which is set to the
    // logged-in user's name even for SYSTEM processes in user sessions.
    // whoami 2.x returns Result; fall back to env if it errors.
    let name = whoami::username().unwrap_or_default();
    if name.eq_ignore_ascii_case("system") || name.ends_with('$') {
        if let Ok(env_user) = std::env::var("USERNAME") {
            if !env_user.is_empty()
                && !env_user.eq_ignore_ascii_case("system")
                && !env_user.ends_with('$')
            {
                return env_user;
            }
        }
    }
    name
}

/// The signed-in OS account as Home and Welcome greet it (#13240 W01). Display
/// text only: nothing on the server is keyed on it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OsAccount {
    username: String,
    real_name: Option<String>,
}

/// Longest real name kept (code points); longer ones are dropped, not cut.
const MAX_REAL_NAME: usize = 120;

/// The account with its real name, or `None` when the name is empty, equals
/// the username, or is not plain single-line text.
fn os_account_from(username: String, real_name: Option<String>) -> OsAccount {
    let real_name = real_name
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty() && r.chars().count() <= MAX_REAL_NAME)
        .filter(|r| !r.eq_ignore_ascii_case(&username))
        .filter(|r| {
            !r.chars().any(|c| {
                c.is_control()
                    || matches!(c, '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}')
            })
        });
    OsAccount { username, real_name }
}

#[tauri::command]
fn get_os_account(window: tauri::WebviewWindow) -> Result<OsAccount, String> {
    crate::ipc::message::deny_message_window(window.label())?;
    Ok(current_os_account())
}

/// The signed-in account (shared by Home's greeting and This computer).
pub(crate) fn current_os_account() -> OsAccount {
    let username = os_username();
    // The real name is read only for the account whoami itself reports: when
    // Assist runs as SYSTEM and the name came from the environment, the
    // process's own real name is not that person's.
    let own = whoami::username().map(|u| u == username).unwrap_or(false);
    let real_name = if own { whoami::realname().ok() } else { None };
    os_account_from(username, real_name)
}

#[tauri::command]
fn get_helper_config(window: tauri::WebviewWindow) -> Result<HelperConfig, String> {
    crate::ipc::message::deny_message_window(window.label())?;
    Ok(load_helper_config())
}

/// The locale and validated runtime branding of this session, for the main,
/// consent, banner and caller-verify windows. Refused to the windows that
/// render technician or agent text (`deny_message_window`); the message card
/// gets its locale inside its own label-checked view instead.
#[tauri::command]
fn get_ui_context(window: tauri::WebviewWindow) -> Result<ui_context::UiContext, String> {
    crate::ipc::message::deny_message_window(window.label())?;
    let cfg = load_helper_config();
    Ok(ui_context::UiContext {
        locale: cfg.ui_locale().to_string(),
        branding: ui_context::BrandingView::from(cfg.branding.as_ref()),
    })
}

/// Restart the IPC client if it stopped (it gives up after a permanent broker
/// reject). Called by the frontend on init/Retry, so a Helper that was
/// rejected (e.g. on Windows, outside the console session) can recover once
/// it is eligible.
#[tauri::command]
fn restart_ipc_if_stopped(window: tauri::WebviewWindow) -> bool {
    if crate::ipc::message::deny_message_window(window.label()).is_err() {
        return false;
    }
    start_ipc_driver()
}

/// Report whether a helper token is available for API requests: delivered over
/// IPC, or readable on disk (see `AgentConfigFull::file_token`). The frontend
/// polls this on startup to show a transient "connecting to agent" state until
/// the token arrives, and an error with Retry if it never does.
#[tauri::command]
async fn helper_token_ready(window: tauri::WebviewWindow) -> bool {
    if crate::ipc::message::deny_message_window(window.label()).is_err() {
        return false;
    }
    if helper_token().get().await.is_some_and(|t| !t.is_empty()) {
        return true;
    }
    if ensure_http_state().await.is_err() {
        return false;
    }
    let lock = get_http_state_lock();
    let mut guard = lock.lock().await;
    guard.as_mut().is_some_and(|state| {
        refresh_missing_file_token(&mut state.config, &agent_config_path());
        state
            .config
            .file_token
            .as_deref()
            .is_some_and(|t| !t.is_empty())
    })
}

// -- helper_fetch types -----------------------------------------------------

#[derive(Debug, Deserialize)]
struct HelperFetchRequest {
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
    /// When true, the response body is streamed as Tauri events instead of
    /// being returned in the response. Each chunk is emitted under the event
    /// name `helper-fetch-stream` with a unique `stream_id`.
    stream: Option<bool>,
    /// Screenshot upload bytes, base64 (W06 #13240). Accepted only as
    /// `attachment_fetch` allows: `POST` to a request's attachments route,
    /// with `body_content_type` from the image allowlist and no `body`.
    #[serde(default)]
    body_base64: Option<String>,
    #[serde(default)]
    body_content_type: Option<String>,
    /// Return a success body as base64 in `body_base64` (W06): only for `GET`
    /// on a request attachment's download route.
    #[serde(default)]
    response_base64: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
struct HelperFetchResponse {
    status: u16,
    headers: HashMap<String, String>,
    body: String,
    /// A checked image body, base64, when `response_base64` was asked and the
    /// answer is a success; `body` is then empty.
    body_base64: Option<String>,
    /// Populated only when `stream: true` was requested. The frontend should
    /// listen for `helper-fetch-stream` events with this `stream_id`.
    stream_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct StreamChunkEvent {
    stream_id: String,
    /// Base-64-encoded chunk of bytes, or null if this is the terminal event.
    chunk: Option<String>,
    /// True when this is the final event for this stream.
    done: bool,
    /// Non-null when an error occurred while reading the stream.
    error: Option<String>,
}

fn request_url_allowed(api_url: &str, request_url: &str) -> Result<(), String> {
    let base = reqwest::Url::parse(api_url)
        .map_err(|e| format!("Configured API URL is invalid: {}", e))?;
    let requested =
        reqwest::Url::parse(request_url).map_err(|e| format!("Request URL is invalid: {}", e))?;

    if base.scheme() != "https" && base.scheme() != "http" {
        return Err("Configured API URL must use http or https".to_string());
    }

    if requested.username() != "" || requested.password().is_some() {
        return Err("Request URL must not contain credentials".to_string());
    }

    let same_origin = base.scheme() == requested.scheme()
        && base.host_str() == requested.host_str()
        && base.port_or_known_default() == requested.port_or_known_default();
    if !same_origin {
        return Err(format!(
            "Request URL must target the configured API origin ({})",
            base.origin().ascii_serialization()
        ));
    }

    let base_path = base.path();
    if base_path != "/" {
        let request_path = requested.path();
        if path_has_dot_segment(request_path) {
            return Err("Request URL path must not contain dot segments".to_string());
        }
        let in_base_path = if base_path.ends_with('/') {
            request_path.starts_with(base_path)
        } else {
            request_path == base_path || request_path.starts_with(&format!("{}/", base_path))
        };
        if !in_base_path {
            return Err(format!(
                "Request URL path must stay under the configured API base path ({})",
                base_path
            ));
        }
    }

    Ok(())
}

fn path_has_dot_segment(path: &str) -> bool {
    path.split('/').any(|segment| {
        let segment = segment.to_ascii_lowercase();
        matches!(
            segment.as_str(),
            "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e"
        )
    })
}

fn host_is_breeze_portal(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "breezermm.com"
        || host.ends_with(".breezermm.com")
        || host == "2breeze.app"
        || host.ends_with(".2breeze.app")
}

fn same_https_origin(left: &reqwest::Url, right: &reqwest::Url) -> bool {
    left.scheme() == "https"
        && right.scheme() == "https"
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
}

fn validate_portal_open_url(portal_url: &str, api_url: Option<&str>) -> Result<String, String> {
    let requested =
        reqwest::Url::parse(portal_url).map_err(|e| format!("Portal URL is invalid: {}", e))?;

    if requested.scheme() != "https" {
        return Err("Portal URL must use https".to_string());
    }
    if requested.username() != "" || requested.password().is_some() {
        return Err("Portal URL must not contain credentials".to_string());
    }

    let host = requested
        .host_str()
        .ok_or_else(|| "Portal URL must include a host".to_string())?;

    if host_is_breeze_portal(host) {
        return Ok(requested.to_string());
    }

    if let Some(api_url) = api_url {
        if let Ok(api) = reqwest::Url::parse(api_url) {
            if api.username() == ""
                && api.password().is_none()
                && same_https_origin(&requested, &api)
            {
                return Ok(requested.to_string());
            }
        }
    }

    Err("Portal URL must target an approved Breeze portal origin".to_string())
}

enum HelperSendError {
    Url(String),
    NoToken(String),
    Request { error: reqwest::Error, url: String },
}

/// Send one API request with the credential `kind` calls for (see
/// `select_credential`). When no credential may be used, nothing is sent.
#[allow(clippy::too_many_arguments)]
async fn send_helper_request(
    client: Client,
    method: Method,
    url: reqwest::Url,
    header_map: HeaderMap,
    body: Option<Vec<u8>>,
    timeout: Option<std::time::Duration>,
    kind: CredentialKind,
    principal: &PrincipalToken,
    device_token: impl FnOnce() -> Result<String, String>,
) -> Result<reqwest::Response, HelperSendError> {
    let request_url = url.to_string();
    let token = select_credential(kind, principal, device_token).map_err(HelperSendError::NoToken)?;

    let mut req_builder = client.request(method, url).headers(header_map);

    // Set Authorization header last so it cannot be overridden.
    req_builder = req_builder.header("Authorization", format!("Bearer {}", token));
    drop(token);

    if let Some(body) = body {
        req_builder = req_builder.body(body);
    }
    if let Some(timeout) = timeout {
        req_builder = req_builder.timeout(timeout);
    }

    req_builder
        .send()
        .await
        .map_err(|error| HelperSendError::Request {
            error,
            url: request_url,
        })
}

/// The server asked for the per-person credential on a personal route
/// (`401 { code: 'principal_required' }`).
fn is_principal_required(kind: CredentialKind, status: u16, body: &str) -> bool {
    kind == CredentialKind::Principal
        && status == 401
        && serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v.get("code").and_then(|c| c.as_str()).map(|c| c == "principal_required"))
            .unwrap_or(false)
}

/// The per-person credential's state for the main window: status and the
/// account name, never the value. Changes arrive as `principal-updated`.
#[tauri::command]
async fn principal_state(window: tauri::WebviewWindow) -> Result<PrincipalState, String> {
    crate::ipc::message::deny_message_window(window.label())?;
    Ok(principal_token().state())
}

/// A `helper_fetch` call checked against the configured API, before
/// anything is sent: the path after the configured base, the method, the
/// headers and the body to send, and whether the answer is returned as bytes.
#[derive(Debug)]
struct PreparedFetch {
    method: Method,
    relative_path: String,
    query: Option<String>,
    headers: HeaderMap,
    body: Option<Vec<u8>>,
    response_base64: bool,
    /// Set for a screenshot upload only (`attachment_fetch::UPLOAD_TIMEOUT`).
    timeout: Option<std::time::Duration>,
    /// True for an ordinary call: sent with the shared client, and a 3xx is
    /// returned to the caller as the answer. False for the screenshot routes:
    /// sent with the no-redirect client, and a 3xx is refused as a failure.
    /// No client follows a redirect either way.
    redirect_is_answer: bool,
}

/// After a transport error, `helper_fetch` re-reads the agent config and
/// sends once more: on a failed connect, or on a timeout of anything but an
/// upload (an upload that timed out is cancelled and left to the person).
fn retry_after_transport_error(connect: bool, timeout: bool, upload: bool) -> bool {
    connect || (timeout && !upload)
}

fn prepare_fetch(
    api_url: &str,
    request: &HelperFetchRequest,
    window_label: &str,
) -> Result<PreparedFetch, String> {
    // Validate that the request URL targets the configured API server.
    // This prevents SSRF and token leakage to arbitrary hosts.
    request_url_allowed(api_url, &request.url)?;

    let configured_url = reqwest::Url::parse(api_url)
        .map_err(|e| format!("Configured API URL is invalid: {}", e))?;
    let requested_url =
        reqwest::Url::parse(&request.url).map_err(|e| format!("Request URL is invalid: {}", e))?;
    let configured_path = configured_url.path().trim_end_matches('/');
    let relative_path = requested_url
        .path()
        .strip_prefix(configured_path)
        .unwrap_or(requested_url.path())
        .to_string();
    let query = requested_url.query().map(str::to_string);

    let method: Method = request
        .method
        .as_deref()
        .unwrap_or("GET")
        .parse()
        .map_err(|e| format!("Invalid HTTP method: {}", e))?;

    // Screenshot bytes (W06): only on the exact attachment routes.
    let binary = attachment_fetch::binary_plan(
        &method,
        &relative_path,
        query.as_deref(),
        &attachment_fetch::BinaryAsk {
            body: request.body.as_deref(),
            body_base64: request.body_base64.as_deref(),
            body_content_type: request.body_content_type.as_deref(),
            response_base64: request.response_base64.unwrap_or(false),
            stream: request.stream.unwrap_or(false),
        },
    )?;

    let binary_ask = binary.body.is_some() || binary.response_base64;
    if binary_ask && window_label != attachment_fetch::MAIN_WINDOW_LABEL {
        return Err(attachment_fetch::ERR_WINDOW.to_string());
    }
    let timeout = binary.body.is_some().then_some(attachment_fetch::UPLOAD_TIMEOUT);

    let mut headers = HeaderMap::new();
    if let Some(content_type) = binary.content_type {
        // An upload carries only its allowlisted type, never the caller's headers.
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            reqwest::header::HeaderValue::from_static(content_type),
        );
    } else if let Some(hdrs) = &request.headers {
        // Apply caller-specified headers (excluding Authorization which is always set by us)
        for (k, v) in hdrs {
            // Prevent overriding the Authorization header
            if k.eq_ignore_ascii_case("authorization") {
                continue;
            }
            let name = k
                .parse::<reqwest::header::HeaderName>()
                .map_err(|e| format!("Invalid header name '{}': {}", k, e))?;
            let val = v
                .parse::<reqwest::header::HeaderValue>()
                .map_err(|e| format!("Invalid header value for '{}': {}", k, e))?;
            headers.insert(name, val);
        }
    }

    let body = binary.body.or_else(|| request.body.clone().map(String::into_bytes));
    Ok(PreparedFetch {
        method,
        relative_path,
        query,
        headers,
        body,
        response_base64: binary.response_base64,
        timeout,
        redirect_is_answer: !binary_ask,
    })
}

/// The Requests tab marked a thread read: refresh the unread badge (W08).
/// Takes and returns nothing; the fetch stays in Rust.
#[tauri::command]
fn requests_unread_refresh(window: tauri::WebviewWindow) -> Result<(), String> {
    crate::ipc::message::deny_message_window(window.label())?;
    crate::requests_unread::trigger(crate::requests_unread::Trigger::AfterRead);
    Ok(())
}

#[tauri::command]
async fn helper_fetch(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request: HelperFetchRequest,
) -> Result<HelperFetchResponse, String> {
    crate::ipc::message::deny_message_window(window.label())?;
    ensure_http_state().await?;

    // Prefer the IPC-delivered token; fall back to the token the agent left
    // on disk (see select_bearer_token).
    let ipc_token = helper_token().get().await;
    // Every check on the call runs first, before anything is sent.
    let api_url = {
        let lock = get_http_state_lock();
        let guard = lock.lock().await;
        guard
            .as_ref()
            .ok_or_else(|| "HTTP state not initialized".to_string())?
            .config
            .api_url
            .clone()
    };
    let PreparedFetch {
        method,
        relative_path,
        query: request_query,
        headers: header_map,
        body: request_body,
        response_base64,
        timeout,
        redirect_is_answer,
    } = prepare_fetch(&api_url, &request, window.label())?;
    let is_upload = timeout.is_some();

    let (client, file_token, api_url) = {
        let lock = get_http_state_lock();
        let mut guard = lock.lock().await;
        let state = guard
            .as_mut()
            .ok_or_else(|| "HTTP state not initialized".to_string())?;
        if ipc_token.as_deref().is_none_or(str::is_empty) {
            refresh_missing_file_token(&mut state.config, &agent_config_path());
        }
        (
            client_for(state, redirect_is_answer),
            state.config.file_token.clone(),
            state.config.api_url.clone(),
        )
    };

    use HelperSendError as SendError;

    // The credential is chosen by the path alone (W04 #13240): personal
    // routes carry only the per-person credential, every other route only
    // the device credential. The retry below re-reads the per-person
    // credential, so one dropped in between is never sent.
    let credential_kind = credential_for_path(&relative_path);

    // Construct the URL and request from the supplied state snapshot on every
    // call. The retry supplies a snapshot loaded after invalidation, so both
    // the client and URL use the freshly re-read agent.yaml.
    let send_once = |client: Client, file_token: Option<String>, api_url: String| {
        let ipc_token = ipc_token.clone();
        let method = method.clone();
        let header_map = header_map.clone();
        let body = request_body.clone();
        let relative_path = relative_path.clone();
        let request_query = request_query.clone();

        async move {
            let mut url = reqwest::Url::parse(&api_url)
                .map_err(|e| SendError::Url(format!("Configured API URL is invalid: {}", e)))?;
            let base_path = url.path().trim_end_matches('/');
            url.set_path(&format!("{}{}", base_path, relative_path));
            url.set_query(request_query.as_deref());
            let request_url = url.to_string();
            request_url_allowed(&api_url, &request_url).map_err(SendError::Url)?;
            send_helper_request(
                client,
                method,
                url,
                header_map,
                body,
                timeout,
                credential_kind,
                principal_token(),
                || select_bearer_token(ipc_token, file_token),
            )
            .await
        }
    };

    let response = match send_once(client, file_token, api_url).await {
        Ok(response) => response,
        Err(SendError::Request { error, .. })
            if retry_after_transport_error(error.is_connect(), error.is_timeout(), is_upload) =>
        {
            // Transport failure — the agent may have swapped server_url.
            // Re-read agent.yaml and retry exactly once.
            invalidate_http_state().await;
            ensure_http_state().await?;

            let (fresh_client, fresh_file_token, fresh_api_url) = {
                let lock = get_http_state_lock();
                let guard = lock.lock().await;
                let state = guard
                    .as_ref()
                    .ok_or_else(|| "HTTP state not initialized".to_string())?;
                (
                    client_for(state, redirect_is_answer),
                    state.config.file_token.clone(),
                    state.config.api_url.clone(),
                )
            };

            match send_once(fresh_client, fresh_file_token, fresh_api_url).await {
                Ok(response) => response,
                Err(SendError::Url(message)) | Err(SendError::NoToken(message)) => {
                    return Err(message)
                }
                Err(SendError::Request { error, url }) => {
                    // Debug includes the source chain (hyper/io/rustls cause),
                    // which Display omits.
                    log_helper_error(&format!("HTTP request to {} failed: {:?}", url, error));
                    return Err(transport_error_message(&error));
                }
            }
        }
        Err(SendError::Url(message)) | Err(SendError::NoToken(message)) => return Err(message),
        Err(SendError::Request { error, url }) => {
            log_helper_error(&format!("HTTP request to {} failed: {:?}", url, error));
            return Err(transport_error_message(&error));
        }
    };

    let status = response.status().as_u16();
    refuse_redirect(redirect_is_answer, status)?;

    // Collect response headers
    let mut resp_headers = HashMap::new();
    for (name, value) in response.headers().iter() {
        if let Ok(v) = value.to_str() {
            resp_headers.insert(name.to_string(), v.to_string());
        }
    }

    let wants_stream = request.stream.unwrap_or(false);
    let is_success = status >= 200 && status < 300;

    if response_base64 && is_success {
        // A screenshot for the thread (W06): an image type, at most 10 MiB.
        let body_base64 = attachment_fetch::read_attachment_body(response, ATTACHMENT_MAX_BYTES).await?;
        return Ok(HelperFetchResponse {
            status,
            headers: resp_headers,
            body: String::new(),
            body_base64: Some(body_base64),
            stream_id: None,
        });
    }

    if wants_stream && is_success {
        // Stream mode: emit chunks via Tauri events.
        // Only stream on success; error responses are returned inline so
        // the frontend can inspect the body synchronously.
        let stream_id = format!("stream-{}", uuid_v4());

        let sid = stream_id.clone();
        let app_clone = app.clone();

        // Spawn a background task to read the body and emit events.
        // Small delay to ensure the frontend listener is registered before
        // we start emitting events (avoids race with IPC round-trip).
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            let mut byte_stream = response.bytes_stream();

            while let Some(chunk_result) = byte_stream.next().await {
                match chunk_result {
                    Ok(bytes) => {
                        // Send as UTF-8 text. SSE data is always text.
                        let text = String::from_utf8_lossy(&bytes).to_string();
                        let event = StreamChunkEvent {
                            stream_id: sid.clone(),
                            chunk: Some(text),
                            done: false,
                            error: None,
                        };
                        if let Err(e) = app_clone.emit("helper-fetch-stream", &event) {
                            eprintln!("[helper] Failed to emit stream chunk: {}", e);
                        }
                    }
                    Err(e) => {
                        let event = StreamChunkEvent {
                            stream_id: sid.clone(),
                            chunk: None,
                            done: true,
                            error: Some(format!("Stream read error: {}", e)),
                        };
                        if let Err(e) = app_clone.emit("helper-fetch-stream", &event) {
                            eprintln!("[helper] Failed to emit stream error event: {}", e);
                        }
                        return;
                    }
                }
            }

            // Terminal event
            let event = StreamChunkEvent {
                stream_id: sid.clone(),
                chunk: None,
                done: true,
                error: None,
            };
            if let Err(e) = app_clone.emit("helper-fetch-stream", &event) {
                eprintln!("[helper] Failed to emit stream done event: {}", e);
            }
        });

        Ok(HelperFetchResponse {
            status,
            headers: resp_headers,
            body: String::new(),
            body_base64: None,
            stream_id: Some(stream_id),
        })
    } else {
        // Non-stream mode: read full body
        let body = response
            .text()
            .await
            .map_err(|e| format!("Failed to read response body: {}", e))?;

        if is_principal_required(credential_kind, status, &body) {
            // From now on personal routes wait for the per-person credential.
            principal_token().note_principal_required();
            let _ = app.emit("principal-updated", principal_token().state());
        }

        Ok(HelperFetchResponse {
            status,
            headers: resp_headers,
            body,
            body_base64: None,
            stream_id: None,
        })
    }
}

/// Simple v4 UUID generator (avoids pulling in the `uuid` crate).
fn uuid_v4() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    // Mix nanos with a counter for uniqueness within the same nanosecond
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let count = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let val = nanos ^ (count as u128);
    format!(
        "{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}",
        (val >> 96) as u32,
        (val >> 80) as u16 & 0xFFFF,
        (val >> 64) as u16 & 0x0FFF,
        ((val >> 48) as u16 & 0x3FFF) | 0x8000,
        val as u64 & 0xFFFF_FFFF_FFFF,
    )
}

// ---------------------------------------------------------------------------
// Tray menu builder
// ---------------------------------------------------------------------------

fn tray_reload_baseline(rendered: &HelperConfig) -> String {
    serde_norway::to_string(rendered).unwrap_or_default()
}

/// Native title of the main window: the branded product name, else the
/// localized Breeze name.
fn main_window_title() -> String {
    let cfg = load_helper_config();
    match cfg.branding.as_ref().and_then(|b| b.display_name.clone()) {
        Some(name) => name,
        None => ui_context::catalog_string("native.main.title", cfg.ui_locale()),
    }
}

/// The tray's endpoint-chat entry (#8743): present while a conversation is
/// open or unread; "(N)" is the unread count. This and the tooltip are the
/// badge -- an incoming technician message after the first never raises a window.
fn chat_menu_label(summary: &crate::ipc::chat::TraySummary) -> Option<String> {
    summary.target.as_ref()?;
    Some(if summary.total_unread > 0 {
        format!("Open chat ({})", summary.total_unread)
    } else {
        "Open chat".to_string()
    })
}

fn chat_summary(app: &AppHandle) -> crate::ipc::chat::TraySummary {
    app.try_state::<std::sync::Arc<crate::ipc::chat::ChatBridge>>()
        .map(|b| b.tracker().summary())
        .unwrap_or_default()
}

/// Re-render the tray tooltip and menu from the chat state. Called whenever
/// unread changes; never shows a window.
pub(crate) fn refresh_chat_tray(app: &AppHandle) {
    let summary = chat_summary(app);
    let Some(tray) = app.tray_by_id("main") else { return };
    let tooltip = tray_menu::tray_tooltip(&load_helper_config(), summary.total_unread);
    let _ = tray.set_tooltip(Some(&tooltip));
    refresh_tray_menu(app);
}

/// The tray's language: the last branding sync's locale, else the OS UI
/// language negotiated onto the eight prompt locales, else en.
fn tray_locale_from(synced: Option<&str>, os_tag: &str) -> &'static str {
    chrome::negotiate(synced.unwrap_or(os_tag))
}

fn tray_locale_for(bridge: Option<&crate::ipc::prompt::PromptBridge>) -> &'static str {
    let synced = bridge.and_then(|b| b.tracker().chrome_locale().map(str::to_string));
    tray_locale_from(synced.as_deref(), chrome::os_ui_locale())
}

fn tray_locale(app: &AppHandle) -> &'static str {
    let bridge = app.try_state::<std::sync::Arc<crate::ipc::prompt::PromptBridge>>();
    tray_locale_for(bridge.as_deref().map(|b| b.as_ref()))
}

/// Entries in the one notification list (prompts and message cards, W04).
fn notification_list_len(app: &AppHandle) -> usize {
    let now = crate::ipc::client::now_unix_ms();
    let prompts = app.try_state::<std::sync::Arc<crate::ipc::prompt::PromptBridge>>();
    let messages = app.try_state::<std::sync::Arc<crate::ipc::message::MessageBridge>>();
    crate::ipc::notifications::list_len(
        prompts.as_deref().map(|b| b.as_ref()),
        messages.as_deref().map(|b| b.as_ref()),
        now,
    )
}

/// Re-render the tray menu (the Notifications entry follows the prompt list).
/// Never shows a window.
pub(crate) fn refresh_tray_menu(app: &AppHandle) {
    let Some(tray) = app.tray_by_id("main") else { return };
    match build_tray_menu(app, &load_helper_config()) {
        Ok(menu) => {
            if let Err(e) = tray.set_menu(Some(menu)) {
                eprintln!("[helper] Failed to update tray menu: {}", e);
            }
        }
        Err(e) => eprintln!("[helper] Failed to rebuild tray menu: {}", e),
    }
}

/// Tray "Open chat": the user's own action, so it may raise the window.
fn open_chat_from_tray(app: &AppHandle) {
    let Some(bridge) = app.try_state::<std::sync::Arc<crate::ipc::chat::ChatBridge>>() else {
        return;
    };
    let target = bridge.tracker().summary().target;
    if let Some(id) = target {
        if let Err(e) = crate::ipc::desktop::show_chat_window(app, &id, true) {
            eprintln!("[helper] chat window could not be opened: {}", e);
        }
    }
}

/// What the tray shows beside the config: the chat entry (#8743), the
/// notification list (#10190; hidden while empty, "(N)" entries; Windows 11
/// hides most tray icons in the overflow, so the on-screen card is what
/// people rely on) and the open request count (W08 Task 35,
/// `requests_unread`; hidden while none is open or requests are unavailable).
fn tray_extras(app: &AppHandle) -> tray_menu::TrayExtras {
    tray_menu::TrayExtras {
        chat_label: chat_menu_label(&chat_summary(app)),
        notifications: notification_list_len(app),
        open_requests: crate::requests_unread::tray_open_requests(),
        notifications_locale: tray_locale(app),
    }
}

/// The custom links of the tray menu as it was last built, so a click opens
/// the link its item was labelled with (`tray_menu::custom_link_target`).
#[derive(Default)]
struct TrayLinks(std::sync::Mutex<Vec<tray_menu::LinkSnapshot>>);

fn build_tray_menu(
    app: &AppHandle,
    config: &HelperConfig,
) -> Result<tauri::menu::Menu<tauri::Wry>, tauri::Error> {
    let mut builder = MenuBuilder::new(app);
    for (id, label) in tray_menu::tray_menu_entries(config, &tray_extras(app)) {
        let item = MenuItemBuilder::with_id(id, tray_menu::menu_label(&label)).build(app)?;
        builder = builder.item(&item);
    }
    let menu = builder.build()?;
    if app.try_state::<TrayLinks>().is_none() {
        app.manage(TrayLinks::default());
    }
    if let Some(links) = app.try_state::<TrayLinks>() {
        *links.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = tray_menu::custom_link_snapshot(config);
    }
    Ok(menu)
}

/// A custom tray link (#9849): the user's own click. It opens only when the
/// link its item was labelled with is still a valid link of the config as it
/// is now (the agent may have rewritten it since the menu was built), and
/// only through the shell `open` call. Otherwise nothing opens and the menu
/// is rebuilt from the current config.
fn open_custom_link(app: &AppHandle, id: &str) {
    let snapshot = app
        .try_state::<TrayLinks>()
        .map(|links| links.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone())
        .unwrap_or_default();
    match tray_menu::custom_link_target(&snapshot, &load_helper_config(), id) {
        Some(url) => {
            if let Err(e) = tauri_plugin_shell::ShellExt::shell(app).open(&url, None::<open::Program>) {
                log_helper_error(&format!("[helper] Custom link could not be opened: {}", e));
            }
        }
        None => {
            log_helper_error(&format!("[helper] Custom link {} is not in the current config; menu rebuilt", id));
            refresh_tray_menu(app);
        }
    }
}

// ---------------------------------------------------------------------------
// App entry point
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // One helper per login session (#6251). Taken before any UI, tray or IPC
    // work so a duplicate exits without ever showing a second tray icon or
    // connecting to the agent. The guard lives until the process exits.
    let wants_window = launch_requests_window(std::env::args().skip(1));
    let _instance_guard = match single_instance::acquire() {
        single_instance::Acquire::Acquired(guard) => guard,
        single_instance::Acquire::AlreadyRunning => {
            // A manual launch while Assist already runs hidden in the tray
            // (#8138): ask the running instance to show its window instead of
            // exiting silently. Agent-driven duplicates never signal.
            if wants_window {
                single_instance::signal_show();
            }
            eprintln!("[helper] another Breeze Helper is already running in this session; exiting");
            return;
        }
    };

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        // The first-run notice (#13240 W03), raised from Rust only: the
        // capabilities grant the webviews no notification permission.
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_state_flags())
                .build(),
        );

    // macOS (#8399): replace Tauri's default app menu, whose Quit item
    // (Cmd+Q) terminates Assist with no chance to cancel. See app_shell.rs.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(app_shell::build_macos_app_menu);

    builder
        .invoke_handler(tauri::generate_handler![
            read_agent_config,
            helper_fetch,
            principal_state,
            requests_unread_refresh,
            hide_window,
            minimize_window,
            get_os_username,
            get_os_account,
            this_computer::get_this_computer,
            get_helper_config,
            get_ui_context,
            update_chat_active,
            helper_token_ready,
            restart_ipc_if_stopped,
            submit_consent,
            consent_presented,
            get_consent_request,
            get_banner_state,
            get_caller_verify_request,
            get_caller_verify_logo,
            submit_caller_verify,
            get_message_view,
            message_ack,
            message_close,
            get_chat_view,
            chat_send_reply,
            chat_mark_read,
            get_prompt_view,
            prompt_card_action,
            prompt_card_hide,
            prompt_pill_expand,
            get_prompt_identity,
            get_notification_list,
            prompt_list_action,
            workspace_open::open_workspace_path,
            screen_capture::capture_available,
            screen_capture::capture_screen,
        ])
        .setup(move |app| {
            // macOS (#8399): menu-bar only. Accessory removes the Dock icon,
            // the Dock's Quit entry and the menu bar; Assist is reached from
            // the tray icon. Set before the event loop starts, so there is no
            // Dock icon at launch.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // Create main window manually (not from config) so we can set
            // a custom WebView2 data directory if the profile resolves to
            // SYSTEM's (systemprofile\AppData\Local). The agent now spawns
            // Assist with the signed-in user's token only, never SYSTEM
            // (#10379: AcquireInteractiveUserToken + CreateProcessAsUser in
            // agent/internal/helper/install_windows.go); the guard below stays
            // for a process started some other way.
            let dev_url = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };
            let wb = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title(main_window_title())
            .inner_size(920.0, 640.0)
            .min_inner_size(360.0, 520.0)
            .resizable(true)
            // The window loads the app itself and nothing else; a drop or a
            // link never takes it anywhere.
            .on_navigation(move |url| navigation::main_window_navigation_allowed(url, dev_url.as_ref()))
            // Screenshots dropped on a request (W06) arrive as page drop
            // events; the native file-drop handler would take them first.
            .disable_drag_drop_handler()
            .center()
            // #8138: start in the tray. The agent spawns the helper on logon,
            // agent/helper updates and watcher restarts; a visible-by-default
            // window popped up on screen every time. The tray icon (left
            // click / menu) is how the user opens it.
            .visible(false);

            // macOS: native traffic light buttons with overlay titlebar, hidden native title
            #[cfg(target_os = "macos")]
            let wb = wb
                .decorations(true)
                .title_bar_style(TitleBarStyle::Overlay)
                .hidden_title(true);

            // Windows/Linux: frameless with custom HTML buttons
            #[cfg(not(target_os = "macos"))]
            let mut wb = wb.decorations(false);

            #[cfg(target_os = "windows")]
            {
                let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
                if local.to_lowercase().contains("systemprofile") || local.is_empty() {
                    let pd =
                        std::env::var("ProgramData").unwrap_or_else(|_| "C:\\ProgramData".into());
                    let data_dir = PathBuf::from(pd).join("Breeze").join("helper-webview");
                    if let Err(e) = std::fs::create_dir_all(&data_dir) {
                        let msg = format!(
                            "[helper] Failed to create WebView2 data dir {}: {}",
                            data_dir.display(),
                            e
                        );
                        log_helper_error(&msg);
                        return Err(msg.into());
                    }
                    log_helper_error(&format!(
                        "[helper] SYSTEM context detected, WebView2 data dir: {}",
                        data_dir.display()
                    ));
                    wb = wb.data_directory(data_dir);
                }
            }

            let window = wb.build().map_err(|e| {
                let msg = format!("[helper] Failed to create main window: {}", e);
                log_helper_error(&msg);
                e
            })?;

            // Intercept window close to hide instead of destroy.
            // Preserves React state and allows re-showing from tray.
            let close_window = window.clone();
            window.on_window_event(move |event| match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    if let Err(e) = close_window.hide() {
                        eprintln!("[helper] Failed to hide window on close: {}", e);
                    }
                }
                // Shown or brought forward: refresh the unread badge (W08,
                // debounced in `requests_unread`).
                tauri::WindowEvent::Focused(true) => {
                    crate::requests_unread::trigger(crate::requests_unread::Trigger::WindowShown)
                }
                _ => {}
            });

            let handle = app.handle().clone();

            if wants_window {
                show_window(&handle);
            }
            let show_handle = handle.clone();
            single_instance::listen_for_show(move || show_window(&show_handle));

            // Load initial config and build tray context menu
            let config = load_helper_config();
            if let Some(tray) = app.tray_by_id("main") {
                // "{display name} Support", else "Breeze Assist" (spec §7).
                let _ = tray.set_tooltip(Some(&tray_menu::tray_tooltip(&config, 0)));

                // Build and set the context menu (shown on right-click)
                match build_tray_menu(&handle, &config) {
                    Ok(menu) => {
                        if let Err(e) = tray.set_menu(Some(menu)) {
                            eprintln!("[helper] Failed to set tray menu: {}", e);
                        }
                    }
                    Err(e) => eprintln!("[helper] Failed to build tray menu: {}", e),
                }

                // Handle left-click only: show chat window
                // Matching all Click variants (including right-click) would steal
                // focus from the context menu on Windows, causing it to close instantly.
                let click_handle = handle.clone();
                tray.on_tray_icon_event(move |_tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_window(&click_handle);
                    }
                });
            }

            // Write initial status file (not chatting)
            write_status_file(false);

            // Handle menu item clicks
            let menu_handle = handle.clone();
            app.on_menu_event(move |app_handle, event| match event.id().as_ref() {
                "open_assist" => {
                    show_window(&menu_handle);
                }
                // "My requests ({open})" (#13240 W08): the Requests tab.
                "my_requests" => {
                    if let Err(e) = menu_handle.emit(notify::SHOW_REQUESTS_EVENT, ()) {
                        eprintln!("[helper] Failed to emit {}: {}", notify::SHOW_REQUESTS_EVENT, e);
                    }
                    show_window(&menu_handle);
                }
                // "Send a request" (#13240 W05): the shell opens the send
                // form, or the assistant when requests are off.
                "send_request" => {
                    if let Err(e) = menu_handle.emit("show-send-request", ()) {
                        eprintln!("[helper] Failed to emit show-send-request: {}", e);
                    }
                    show_window(&menu_handle);
                }
                // Endpoint live chat (#8743): the user asked for the chat window.
                "open_chat" => open_chat_from_tray(&menu_handle),
                // Prompt host (#10190): the user asked for the notification list.
                "notifications" => {
                    if let Err(e) = menu_handle.emit("show-notifications", ()) {
                        eprintln!("[helper] Failed to emit show-notifications: {}", e);
                    }
                    show_window(&menu_handle);
                }
                // macOS app menu Cmd+Q (#8399): hide, never quit.
                #[cfg(target_os = "macos")]
                app_shell::HIDE_WINDOW_MENU_ID => {
                    hide_main_window(&menu_handle);
                }
                "open_portal" => {
                    let config = load_helper_config();
                    let agent_api_url = load_agent_server_url().ok();
                    let url = config
                        .portal_url
                        .filter(|u| !u.is_empty())
                        .or_else(|| agent_api_url.clone());
                    if let Some(url) = url {
                        match validate_portal_open_url(&url, agent_api_url.as_deref()) {
                            Ok(safe_url) => {
                                let _ = tauri_plugin_shell::ShellExt::shell(app_handle)
                                    .open(&safe_url, None::<open::Program>);
                            }
                            Err(e) => {
                                log_helper_error(&format!(
                                    "[helper] Refusing to open unsafe portal URL: {}",
                                    e
                                ));
                            }
                        }
                    }
                }
                "this_computer" => {
                    if let Err(e) = menu_handle.emit("show-device-info", ()) {
                        eprintln!("[helper] Failed to emit show-device-info: {}", e);
                    }
                    show_window(&menu_handle);
                }
                id if id.starts_with("link_") => open_custom_link(app_handle, id),
                _ => {}
            });

            // Periodic config reload — rebuild tray menu every 60s on config change
            let reload_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                // Start from the snapshot used to build the menu above.
                let mut last_config = tray_reload_baseline(&config);
                let mut last_first_run_notice = config.first_run_notice;
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                    // The partner's tray icon gives way to the Breeze icon once
                    // the agent connection has been away for five minutes.
                    if let Some(prompts) = reload_handle.try_state::<std::sync::Arc<crate::ipc::prompt::PromptBridge>>() {
                        prompts.lapse_tray_icon(std::time::Instant::now());
                    }
                    let new_config = load_helper_config();
                    // The first-run notice follows the setting: turned on while
                    // Assist runs, it is raised now (still once per account).
                    if notify::first_run_notice_turned_on(last_first_run_notice, new_config.first_run_notice) {
                        notify::spawn_first_run_notice(&reload_handle, true);
                    }
                    last_first_run_notice = new_config.first_run_notice;
                    let new_yaml = serde_norway::to_string(&new_config).unwrap_or_default();
                    if new_yaml != last_config {
                        eprintln!("[helper] Config changed, rebuilding tray menu");
                        if let Some(tray) = reload_handle.tray_by_id("main") {
                            let unread = chat_summary(&reload_handle).total_unread;
                            let _ = tray.set_tooltip(Some(&tray_menu::tray_tooltip(&new_config, unread)));
                            match build_tray_menu(&reload_handle, &new_config) {
                                Ok(menu) => {
                                    if let Err(e) = tray.set_menu(Some(menu)) {
                                        eprintln!("[helper] Failed to update tray menu: {}", e);
                                    }
                                }
                                Err(e) => eprintln!("[helper] Failed to rebuild tray menu: {}", e),
                            }
                        }
                        last_config = new_yaml;
                    }

                    // Refresh status file timestamp (shows helper is alive even when idle)
                    write_status_file(CHAT_ACTIVE.load(Ordering::Relaxed));
                }
            });

            // Deliver the helper auth token over IPC from the Breeze agent.
            // Keep the stop sender in managed state so the watch channel stays open
            // for the app's lifetime; on app exit the state is dropped, the channel
            // closes, and the client task exits. (The task also exits on a permanent
            // broker reject; restart_ipc_if_stopped lets Retry start a new one.)
            let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
            app.manage(stop_tx);

            // Consent bridge: shared between the IPC session loop (which writes
            // the consent_result back to the agent) and the `submit_consent`
            // Tauri command (which the React consent window invokes).
            let bridge = std::sync::Arc::new(crate::ipc::desktop::ConsentBridge::default());
            app.manage(bridge.clone());
            // Session banner (#13047): the label on screen, for a banner page
            // that mounts after its `banner-show` event.
            app.manage(std::sync::Arc::new(crate::ipc::desktop::BannerState::default()));
            // Caller verification (W02): pending prompts for the
            // `caller-verify-<id>` windows, shared with the IPC loop.
            let caller_verify =
                std::sync::Arc::new(crate::ipc::caller_verify::CallerVerifyBridge::default());
            app.manage(caller_verify.clone());
            // Endpoint messages (#8293): cards live in their own windows;
            // the tracker is process memory only.
            let messages =
                std::sync::Arc::new(crate::ipc::message::MessageBridge::default());
            app.manage(messages.clone());
            // Endpoint live chat (#8743): conversations in process memory; each
            // lives in its own `chat-<id>` window, never the main one.
            let chat = std::sync::Arc::new(crate::ipc::chat::ChatBridge::default());
            app.manage(chat.clone());
            // Prompt host (#10190): prompts in process memory only; each card
            // is its own `prompt-<hash>` window, never the main one.
            let prompts = std::sync::Arc::new(crate::ipc::prompt::PromptBridge::default());
            // A branding sync or session end tells the identity windows and
            // relabels the tray (#10190 W03).
            let identity_app = app.handle().clone();
            prompts.set_identity_notifier(move || crate::ipc::desktop::publish_prompt_identity(&identity_app));
            // Every applied branding sync sets the tray icon: the partner's,
            // or the Breeze icon (#13240 W03). Assist keeps no branding across
            // a restart, so the tray starts on the Breeze icon from
            // tauri.conf.json until the agent's first sync of the session.
            let tray_icon_app = app.handle().clone();
            prompts.set_tray_icon_notifier(move |png| tray_icon::apply_tray_icon(&tray_icon_app, png));
            app.manage(prompts.clone());
            // A click on a notice shows the main window on Welcome. Registered
            // before any notice is raised, or the click is not reported.
            notify::register_notice_click(app.handle());
            // The unread badge, tray count and reply notice (W08 Task 35).
            crate::requests_unread::start(app.handle());
            // Once per OS account, when the policy turns it on; it waits for
            // the MSP's name and never opens a window (#13240 W03).
            notify::spawn_first_run_notice(app.handle(), load_helper_config().first_run_notice);
            let desktop_ctx = crate::ipc::client::DesktopCtx {
                app: app.handle().clone(),
                bridge,
                caller_verify,
                messages,
                chat,
                prompts,
            };
            let _ = IPC_DRIVER_CTX.set(IpcDriverCtx {
                stop: stop_rx,
                desktop_ctx,
            });
            start_ipc_driver();

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            // The per-person credential is dropped (and zeroed) on exit.
            if matches!(_event, tauri::RunEvent::Exit) {
                principal_token().clear();
            }
            #[cfg(target_os = "macos")]
            match _event {
                // Re-opening the app from Finder while it runs hidden in the
                // tray must bring the window back (#8138).
                tauri::RunEvent::Reopen { .. } => show_window(_app),
                // #8399 safety net: keep running on a user-initiated exit
                // request; programmatic `app.exit(code)` always goes through.
                // This does NOT see Cmd+Q, which ends the loop via
                // `terminate:` -> `RunEvent::Exit`; the app menu handles that.
                tauri::RunEvent::ExitRequested { code, api, .. }
                    if app_shell::should_prevent_exit(code) =>
                {
                    api.prevent_exit();
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tray entry's label from the menu builder's pure half.
    fn tray_label(id: &str, cfg: &HelperConfig) -> String {
        tray_menu::tray_menu_entries(cfg, &tray_menu::TrayExtras::default())
            .into_iter()
            .find(|(i, _)| *i == id)
            .map(|(_, l)| l)
            .unwrap_or_default()
    }

    fn tray_ids(cfg: &HelperConfig) -> Vec<&'static str> {
        tray_menu::tray_menu_entries(cfg, &tray_menu::TrayExtras::default())
            .into_iter()
            .map(|(id, _)| id)
            .collect()
    }

    fn notifications_label(count: usize, locale: &'static str) -> Option<String> {
        let extras = tray_menu::TrayExtras { notifications: count, notifications_locale: locale, ..Default::default() };
        tray_menu::tray_menu_entries(&HelperConfig::default(), &extras)
            .into_iter()
            .find(|(id, _)| *id == "notifications")
            .map(|(_, l)| l)
    }

    // --- W04 (#13240): the per-person credential in helper_fetch ---

    /// A one-request-per-connection HTTP server that records each request's
    /// Authorization header and answers `status` with `body`.
    async fn fake_server(
        status: u16,
        body: &'static str,
    ) -> (std::net::SocketAddr, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 1024];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match sock.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let head = String::from_utf8_lossy(&buf).to_string();
                let auth = head
                    .lines()
                    .find_map(|l| l.strip_prefix("authorization: ").or_else(|| l.strip_prefix("Authorization: ")))
                    .unwrap_or("")
                    .to_string();
                log.lock().unwrap().push(auth);
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(reply.as_bytes()).await;
            }
        });
        (addr, seen)
    }

    async fn fetch(
        addr: std::net::SocketAddr,
        path: &str,
        principal: &PrincipalToken,
    ) -> Result<reqwest::Response, String> {
        let url = reqwest::Url::parse(&format!("http://{addr}{path}")).unwrap();
        send_helper_request(
            Client::new(),
            Method::GET,
            url,
            HeaderMap::new(),
            None,
            None,
            credential_for_path(path),
            principal,
            || Ok("brz_device".to_string()),
        )
        .await
        .map_err(|e| match e {
            HelperSendError::Url(m) | HelperSendError::NoToken(m) => m,
            HelperSendError::Request { error, .. } => error.to_string(),
        })
    }

    const PERSONAL: [&str; 3] = [
        "/api/v1/helper/chat/sessions",
        "/api/v1/helper/chat/sessions/s1/messages",
        "/api/v1/helper/screenshots",
    ];

    #[tokio::test]
    async fn personal_route_without_principal_token_sends_no_request() {
        let (addr, seen) = fake_server(200, "{}").await;
        // Delivered then cleared (clear frame / disconnect), and refused by
        // the server: neither may fall back to the device credential.
        let cleared = PrincipalToken::new();
        cleared.set("brz_p_x".into(), "2999-01-01T00:00:00Z", "Dana".into());
        cleared.clear();
        let required = PrincipalToken::new();
        required.note_principal_required();
        let expired = PrincipalToken::new();
        expired.set("brz_p_x".into(), "2001-01-01T00:00:00Z", "Dana".into());
        for principal in [&cleared, &required, &expired] {
            for path in PERSONAL {
                let r = fetch(addr, path, principal).await;
                assert_eq!(r.err().as_deref(), Some(crate::ipc::token::PRINCIPAL_UNAVAILABLE), "{path}");
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(seen.lock().unwrap().is_empty(), "requests reached the server: {:?}", seen.lock().unwrap());
    }

    #[tokio::test]
    async fn each_route_carries_only_its_own_credential() {
        let (addr, seen) = fake_server(200, "{}").await;
        let principal = PrincipalToken::new();
        principal.set("brz_p_live".into(), "2999-01-01T00:00:00Z", "Dana".into());
        for path in PERSONAL {
            fetch(addr, path, &principal).await.unwrap();
        }
        for path in ["/api/v1/helper/config", "/api/v1/helper/device-info"] {
            fetch(addr, path, &principal).await.unwrap();
        }
        let got = seen.lock().unwrap().clone();
        assert_eq!(
            got,
            vec![
                "Bearer brz_p_live", "Bearer brz_p_live", "Bearer brz_p_live",
                "Bearer brz_device", "Bearer brz_device",
            ]
        );
    }

    #[tokio::test]
    async fn not_supported_keeps_the_device_credential_on_personal_routes() {
        let (addr, seen) = fake_server(200, "{}").await;
        let principal = PrincipalToken::new();
        fetch(addr, "/api/v1/helper/chat/sessions", &principal).await.unwrap();
        assert_eq!(seen.lock().unwrap().clone(), vec!["Bearer brz_device"]);
    }

    #[test]
    fn principal_required_is_read_only_from_a_401_on_a_personal_route() {
        let body = r#"{"code":"principal_required"}"#;
        assert!(is_principal_required(CredentialKind::Principal, 401, body));
        assert!(!is_principal_required(CredentialKind::Principal, 403, body));
        assert!(!is_principal_required(CredentialKind::Device, 401, body));
        assert!(!is_principal_required(CredentialKind::Principal, 401, r#"{"error":"Invalid agent credentials"}"#));
        assert!(!is_principal_required(CredentialKind::Principal, 401, "not json"));
    }

    /// The per-person credential is read in exactly one place, and no command
    /// or event can carry it: the value is never handed to the webview.
    #[test]
    fn principal_value_is_read_only_by_send_helper_request() {
        let lib = include_str!("lib.rs");
        let prod = &lib[..lib.find("\nmod tests {").expect("tests")];
        assert_eq!(prod.matches("select_credential(").count(), 1, "one reader");
        let send = &prod[prod.find("async fn send_helper_request").expect("send fn")..];
        let send = &send[..send.find("\n}\n").unwrap()];
        assert!(send.contains("select_credential("), "the reader is send_helper_request");
        // principal_state returns status and name only.
        let cmd = &prod[prod.find("async fn principal_state").expect("command")..];
        let cmd = &cmd[..cmd.find("\n}\n").unwrap()];
        assert!(cmd.contains("-> Result<PrincipalState, String>"), "{cmd}");
        // Dropped on exit.
        let run = &prod[prod.find(".run(|_app, _event|").expect("run loop")..];
        let exit = run.find("RunEvent::Exit)").expect("exit arm");
        assert!(run[exit..exit + 120].contains("principal_token().clear()"), "the exit path clears the credential");
    }

    // #7550: Assist must trust the OS certificate store (self-hosted servers
    // on a private CA installed in LocalMachine\Root / keychain / system
    // bundle) IN ADDITION TO the bundled public roots. reqwest unions the two
    // root sources only when both features are compiled in, so pin both.
    #[test]
    fn reqwest_trusts_os_store_and_bundled_public_roots() {
        let line = include_str!("../Cargo.toml")
            .lines()
            .find(|l| l.trim_start().starts_with("reqwest ="))
            .expect("reqwest dependency line in Cargo.toml");
        let features: Vec<String> = line
            .split("features")
            .nth(1)
            .and_then(|rest| rest.split('[').nth(1))
            .and_then(|rest| rest.split(']').next())
            .unwrap_or("")
            .split(',')
            .map(|f| f.trim().trim_matches('"').to_string())
            .filter(|f| !f.is_empty())
            .collect();
        assert!(
            features.iter().any(|f| f == "rustls-tls-native-roots"),
            "reqwest must enable rustls-tls-native-roots (OS trust store); got {:?}",
            features
        );
        assert!(
            features.iter().any(|f| f == "rustls-tls"),
            "reqwest must keep rustls-tls (bundled public roots); got {:?}",
            features
        );
    }

    #[test]
    fn build_client_loads_native_roots_without_error() {
        let cfg = AgentConfigFull {
            api_url: "https://breeze.example.com".to_string(),
            file_token: None,
            agent_id: "agent".to_string(),
            mtls_cert_pem: None,
            mtls_key_pem: None,
        };
        build_client(&cfg).expect("client with OS + bundled roots builds");
    }

    /// The client returns a redirect to the caller instead of following it, so
    /// the bearer header set for the configured API URL never travels to the
    /// redirect target.
    #[tokio::test]
    async fn build_client_does_not_follow_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let mut requests: Vec<String> = Vec::new();
            loop {
                let accepted =
                    tokio::time::timeout(std::time::Duration::from_millis(500), listener.accept())
                        .await;
                let Ok(Ok((mut sock, _))) = accepted else {
                    break;
                };
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let response = if req.starts_with("GET /first") {
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/second\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        port
                    )
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                };
                requests.push(req);
                let _ = sock.write_all(response.as_bytes()).await;
            }
            requests
        });

        let cfg = AgentConfigFull {
            api_url: format!("http://127.0.0.1:{}", port),
            file_token: None,
            agent_id: "agent".to_string(),
            mtls_cert_pem: None,
            mtls_key_pem: None,
        };
        let client = build_client(&cfg).expect("client builds");
        let response = client
            .get(format!("http://127.0.0.1:{}/first", port))
            .header("Authorization", "Bearer helper-test-token")
            .send()
            .await
            .expect("request completes");

        assert_eq!(response.status().as_u16(), 302);
        let requests = server.await.unwrap();
        assert!(
            !requests.iter().any(|r| r.starts_with("GET /second")),
            "redirect target must not be requested; saw {:?}",
            requests
        );
    }

    #[derive(Debug)]
    struct ChainErr {
        msg: &'static str,
        source: Option<Box<ChainErr>>,
    }
    impl std::fmt::Display for ChainErr {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(self.msg)
        }
    }
    impl std::error::Error for ChainErr {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            self.source
                .as_deref()
                .map(|e| e as &(dyn std::error::Error + 'static))
        }
    }

    #[test]
    fn transport_error_names_certificate_problem() {
        // Shape of a reqwest -> hyper -> io -> rustls chain on an untrusted CA.
        let err = ChainErr {
            msg: "error sending request for url (https://breeze.local/api/v1/x)",
            source: Some(Box::new(ChainErr {
                msg: "client error (Connect)",
                source: Some(Box::new(ChainErr {
                    msg: "invalid peer certificate: UnknownIssuer",
                    source: None,
                })),
            })),
        };
        let message = transport_error_message(&err);
        assert!(
            message.to_lowercase().contains("certificate"),
            "expected a certificate-specific message, got: {message}"
        );
    }

    // Review finding: the top-level reqwest error embeds the request URL, so a
    // path like /certificates must not turn a network failure into a cert one.
    #[test]
    fn transport_error_ignores_certificate_word_in_request_url() {
        let err = ChainErr {
            msg: "error sending request for url (https://breeze.local/api/v1/certificates)",
            source: Some(Box::new(ChainErr {
                msg: "tcp connect error: Connection refused (os error 61)",
                source: None,
            })),
        };
        assert_eq!(transport_error_message(&err), GENERIC_CONNECT_ERROR);
    }

    // A fatal alert means the SERVER rejected our (mTLS) client certificate —
    // telling the user to install a CA would send them to the wrong fix.
    #[test]
    fn transport_error_distinguishes_rejected_client_certificate() {
        for alert in [
            "received fatal alert: BadCertificate",
            "received fatal alert: CertificateRequired",
            "received fatal alert: UnknownCA",
        ] {
            let err = ChainErr {
                msg: "error sending request for url (https://breeze.local/api/v1/x)",
                source: Some(Box::new(ChainErr {
                    msg: alert,
                    source: None,
                })),
            };
            assert_eq!(
                transport_error_message(&err),
                CLIENT_CERTIFICATE_REJECTED_ERROR,
                "alert: {alert}"
            );
        }
    }

    #[test]
    fn transport_error_keeps_generic_message_for_network_failures() {
        let err = ChainErr {
            msg: "error sending request",
            source: Some(Box::new(ChainErr {
                msg: "tcp connect error: Connection refused (os error 61)",
                source: None,
            })),
        };
        assert_eq!(
            transport_error_message(&err),
            "Cannot connect to the Breeze server. Check your network connection."
        );
    }

    // #8138: the tray icon is no longer optional. A config written by an older
    // agent still carries `show_tray_icon`; it must parse and be ignored.
    #[test]
    fn helper_config_ignores_legacy_show_tray_icon_key() {
        let cfg: HelperConfig = serde_norway::from_str("show_tray_icon: false\n")
            .expect("parse helper config written by a pre-#8138 agent");
        assert!(cfg.show_open_portal);
        assert!(cfg.show_request_support);
    }

    // #13240 W02: the Assist policy fields the agent writes
    // (agent/internal/helper/manager.go `Config`). A config without them
    // (an older agent or server) keeps today's behaviour.
    #[test]
    fn helper_config_defaults_new_fields() {
        let cfg: HelperConfig = serde_norway::from_str::<HelperConfig>("portal_url: https://p.example\n")
            .expect("parse a config without the Assist fields")
            .sanitized();
        assert!(cfg.assistant_enabled, "the assistant is on by default");
        assert_eq!(cfg.first_tab, "home");
        assert!(!cfg.first_run_notice, "the first-run notice is off by default");
        assert!(cfg.custom_links.is_empty());
        assert_eq!(HelperConfig::default().first_tab, "home");
        assert!(HelperConfig::default().assistant_enabled);

        let yaml = "assistant_enabled: false\nfirst_tab: computer\nfirst_run_notice: true\ncustom_links:\n  - label: Portal\n    url: https://portal.example.test\n";
        let cfg: HelperConfig = serde_norway::from_str::<HelperConfig>(yaml).unwrap().sanitized();
        assert!(!cfg.assistant_enabled);
        assert_eq!(cfg.first_tab, "computer");
        assert!(cfg.first_run_notice);
        assert_eq!(cfg.custom_links.len(), 1);
        assert_eq!(cfg.custom_links[0].label, "Portal");

        // A value Assist does not know falls back to its default; a bad link is dropped.
        let yaml = "first_tab: files\ncustom_links:\n  - label: Bad\n    url: http://plain.example.test\n  - label: ''\n    url: https://x.example.test\n";
        let cfg: HelperConfig = serde_norway::from_str::<HelperConfig>(yaml).unwrap().sanitized();
        assert_eq!(cfg.first_tab, "home");
        assert!(cfg.custom_links.is_empty());

        // The webview reads these keys from get_helper_config.
        let json = serde_json::to_value(HelperConfig::default()).unwrap();
        assert_eq!(json["assistant_enabled"], true);
        assert_eq!(json["first_tab"], "home");
    }

    #[test]
    fn tray_reload_uses_the_config_rendered_at_startup() {
        let mut rendered = HelperConfig {
            show_device_info: false,
            portal_url: Some("https://before.example.test".into()),
            ..HelperConfig::default()
        };
        let baseline = tray_reload_baseline(&rendered);
        let snapshot: HelperConfig = serde_norway::from_str(&baseline).unwrap();
        assert!(!snapshot.show_device_info);
        assert_eq!(snapshot.portal_url, rendered.portal_url);

        rendered.portal_url = Some("https://after.example.test".into());
        assert_ne!(tray_reload_baseline(&rendered), baseline);
    }

    // #8487: the YAML crate was swapped (serde_yaml -> serde_norway). Pin the
    // on-disk format the helper writes (status file) and the config it
    // re-serialises for change detection, so a future swap can't silently
    // change what the Go agent / the reload loop sees.
    #[test]
    fn yaml_round_trip_status_and_config() {
        let status = HelperStatus {
            version: "1.2.3".to_string(),
            chat_active: true,
            last_activity: "2026-10-12T00:00:00+00:00".to_string(),
            pid: 4242,
        };
        let out = serde_norway::to_string(&status).expect("serialise status");
        assert_eq!(
            out,
            "version: 1.2.3\nchat_active: true\nlast_activity: 2026-10-12T00:00:00+00:00\npid: 4242\n"
        );
        let v: serde_norway::Value = serde_norway::from_str(&out).expect("re-parse status");
        assert_eq!(v["pid"].as_u64(), Some(4242));
        assert_eq!(v["chat_active"].as_bool(), Some(true));

        let cfg: HelperConfig =
            serde_norway::from_str("portal_url: https://p.example\nshow_device_info: false\n")
                .expect("parse config");
        let again = serde_norway::to_string(&cfg).expect("serialise config");
        let cfg2: HelperConfig = serde_norway::from_str(&again).expect("re-parse config");
        assert_eq!(serde_norway::to_string(&cfg2).unwrap(), again);
        assert!(!cfg2.show_device_info);
        assert_eq!(cfg2.portal_url.as_deref(), Some("https://p.example"));
    }

    // BRZ-7567 W3: locale + branding in helper_config.yaml, in the exact keys
    // agent/internal/helper writes (`branding:` inline section, snake_case).
    const BRANDED_YAML: &str = "show_open_portal: true\nlocale: pt-BR\nbranding:\n  scope_id: org-1\n  display_name: Example Assist\n  company_name: Example IT\n  welcome_title: Bem-vindo\n  support_label: Get help\n  primary_color: '#336699'\n  accent_color: '#AABBCC'\n";

    #[test]
    fn helper_config_round_trips_locale_and_branding() {
        let cfg: HelperConfig = serde_norway::from_str(BRANDED_YAML).expect("parse branded config");
        assert_eq!(cfg.locale.as_deref(), Some("pt-BR"));
        let b = cfg.branding.as_ref().expect("branding");
        assert_eq!(b.display_name.as_deref(), Some("Example Assist"));
        assert_eq!(b.primary_color.as_deref(), Some("#336699"));
        let again = serde_norway::to_string(&cfg).expect("serialise");
        let cfg2: HelperConfig = serde_norway::from_str(&again).expect("re-parse");
        assert_eq!(serde_norway::to_string(&cfg2).unwrap(), again);
        assert_eq!(cfg2.branding, cfg.branding);
    }

    #[test]
    fn legacy_helper_config_has_no_locale_or_branding() {
        let cfg: HelperConfig =
            serde_norway::from_str("portal_url: https://p.example\nshow_device_info: false\n").expect("legacy");
        assert!(cfg.locale.is_none() && cfg.branding.is_none());
        let out = serde_norway::to_string(&cfg).unwrap();
        assert!(!out.contains("locale") && !out.contains("branding"), "unset fields are not written: {out}");
        // An unbranded session is Breeze: default title and tray labels.
        let cfg = cfg.sanitized();
        let cfg = HelperConfig { locale: Some("en".into()), ..cfg };
        assert_eq!(tray_label("send_request", &cfg), "Send a request");
        assert_eq!(tray_label("open_portal", &cfg), "Open Breeze Portal");
        assert_eq!(tray_label("open_assist", &cfg), "Open Breeze Assist");
    }

    #[test]
    fn unknown_branding_keys_and_bad_values_are_tolerated_and_dropped() {
        let yaml = "branding:\n  display_name: Ok\n  logo_url: https://evil.example/x.png\n  primary_color: red\n  company_name: \"a\\nb\"\nlocale: \"en US;<x>\"\n";
        let cfg = serde_norway::from_str::<HelperConfig>(yaml).expect("unknown keys are ignored").sanitized();
        let b = cfg.branding.expect("display_name survives");
        assert_eq!(b.display_name.as_deref(), Some("Ok"));
        assert_eq!(b.primary_color, None);
        assert_eq!(b.company_name, None);
        assert_eq!(cfg.locale, None, "an unsafe locale tag is dropped");
    }

    #[test]
    fn branding_fills_only_identity_slots_in_the_tray() {
        let cfg: HelperConfig = serde_norway::from_str(BRANDED_YAML).unwrap();
        let cfg = cfg.sanitized();
        assert_eq!(tray_label("send_request", &cfg), "Get help");
        assert_eq!(tray_label("open_assist", &cfg), "Abrir Example Assist");
        // No portal_label set: localized default, not the Breeze English one.
        assert_eq!(tray_label("open_portal", &cfg), "Abrir o portal do Breeze");
        assert_eq!(tray_label("this_computer", &cfg), "Este computador");
    }

    #[test]
    fn os_account_drops_real_name_equal_to_username() {
        let a = os_account_from("dana".into(), Some("Dana".into()));
        assert_eq!(a.username, "dana");
        assert_eq!(a.real_name, None, "case-insensitive match is the same name");
        let b = os_account_from("dlopez".into(), Some("  Dana Lopez ".into()));
        assert_eq!(b.real_name.as_deref(), Some("Dana Lopez"));
        assert_eq!(os_account_from("dana".into(), Some("   ".into())).real_name, None);
        assert_eq!(os_account_from("dana".into(), None).real_name, None);
    }

    #[test]
    fn os_account_drops_a_real_name_that_is_not_plain_text() {
        for bad in ["Dana\nLopez", "Dana\u{202E}Lopez", "Dana\u{0}", "Dana\u{061C}Lopez", "Dana\u{00AD}", "Dana\u{180E}", &"x".repeat(121)] {
            assert_eq!(os_account_from("dana".into(), Some(bad.into())).real_name, None, "{bad:?}");
        }
        let json = serde_json::to_value(os_account_from("dlopez".into(), Some("Dana Lopez".into()))).unwrap();
        assert_eq!(json, serde_json::json!({ "username": "dlopez", "realName": "Dana Lopez" }));
    }

    #[test]
    fn get_ui_context_is_refused_to_card_windows() {
        let prod = include_str!("lib.rs").split("\nmod tests {").next().unwrap();
        let start = prod.find("fn get_ui_context").unwrap();
        let body = &prod[start..start + 300];
        assert!(body.contains("deny_message_window(window.label())"), "{body}");
        // ...and it must not hand the webview the Agent's opaque scope marker.
        assert!(!body.contains("scope_id"));
    }

    // #8138: the agent (re)spawns the helper on logon, updates and watcher
    // restarts, always with --config. Those must start in the tray. A launch
    // without --config is a person (Start menu, Dock, double-click) and must
    // open the window, as must an explicit --show.
    #[test]
    fn only_manual_launches_request_the_window() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // Agent-driven spawns stay hidden.
        assert!(!launch_requests_window(args(&[
            "--config",
            "C:\\ProgramData\\Breeze\\sessions\\1\\helper_config.yaml",
        ])));
        assert!(!launch_requests_window(args(&["--config=/tmp/helper_config.yaml"])));
        // A path that merely looks like the flag is not the flag.
        assert!(!launch_requests_window(args(&["--config", "--show"])));
        // Manual launches open it.
        assert!(launch_requests_window(Vec::<String>::new()));
        assert!(launch_requests_window(args(&["--show"])));
        assert!(launch_requests_window(args(&[
            "--config",
            "/tmp/helper_config.yaml",
            "--show",
        ])));
    }

    // #8138 + caller verification (W02): the caller-verify prompt is a
    // separate window that surfaces only for an active request. Launch, the
    // tray and the main-window show path must never build or show it, and the
    // main window stays `.visible(false)` at build time. (The request-arm-only
    // call-site proof lives in ipc::caller_verify's tests.)
    #[test]
    fn launch_and_tray_paths_never_surface_the_caller_verify_window() {
        let src = include_str!("lib.rs");
        let prod = src.split("\nmod tests {").next().unwrap();
        assert!(!prod.contains("show_prompt_window"));
        assert!(!prod.contains("caller_verify::window_url"));
        assert!(!include_str!("app_shell.rs").contains("caller-verify"));
        assert!(!include_str!("app_shell.rs").contains("caller_verify"));
        // Main window still built hidden.
        assert!(prod.contains(".visible(false);"));
    }

    // #8138 + endpoint messaging (#8293): a `message_show` renders in its own
    // `message-<id>` card window and never shows the main Assist window. The
    // card windows are built only by the IPC loop's `message_show` arm; the
    // Tauri commands the card calls never touch `main`.
    #[test]
    fn message_show_never_shows_main_window() {
        let prod_of = |s: &'static str| s.split("\nmod tests {").next().unwrap();
        let lib = prod_of(include_str!("lib.rs"));
        let client = prod_of(include_str!("ipc/client.rs"));
        let shell = include_str!("app_shell.rs");

        // The card is built from exactly one call site: the message_show arm.
        assert_eq!(client.matches("desktop::show_message_window").count(), 1);
        assert!(!lib.contains("show_message_window"));
        assert!(!shell.contains("show_message_window"));

        // The only callers of the main-window show path are the user-driven
        // ones (manual launch signal, tray, menu, macOS reopen); none of the
        // message commands or the IPC loop is among them.
        assert!(!client.contains("show_window("));
        for cmd in ["fn get_message_view", "fn message_ack", "fn message_close"] {
            let start = lib.find(cmd).expect(cmd);
            let end = lib[start..].find("\n}\n").map(|i| i + start).unwrap();
            let body = &lib[start..end];
            assert!(!body.contains("show_window"), "{cmd} shows a window");
            assert!(!body.contains("\"main\""), "{cmd} touches main");
        }
        // The message module and the card builder never name the main window.
        assert!(!prod_of(include_str!("ipc/message.rs")).contains("\"main\""));
        let desktop = prod_of(include_str!("ipc/desktop.rs"));
        let card = &desktop[desktop.find("pub fn show_message_window").unwrap()..];
        assert!(!card.contains("\"main\""));
    }

    // #8138 + prompt host (#10190): a prompt renders in its own `prompt-<hash>`
    // card window or only in the notification list. Nothing in prompt.rs can
    // reach the main window; the card is built from exactly one call site (the
    // `prompt_show` handler); the prompt arms, their handlers, the window
    // helpers and the card/list commands never show, focus or name `main`.
    // The only main-window paths are the user's own tray click and (W06) the
    // agent's `accepted` answer to the user's "Report a problem" click.
    #[test]
    fn prompt_rs_never_shows_main_window() {
        let prod_of = |s: &'static str| s.split("\nmod tests {").next().unwrap();
        let body_of = |src: &'static str, sig: &str| -> &'static str {
            let start = src.find(sig).unwrap_or_else(|| panic!("{sig} not found"));
            let end = src[start..].find("\n}\n").map(|i| i + start).unwrap();
            &src[start..end]
        };
        const NO_SURFACING: &[&str] =
            &["\"main\"", "show_window(", ".show()", "set_focus", "unminimize", "show_chat_window", "show_message_window"];

        let prompt = prod_of(include_str!("ipc/prompt.rs"));
        for forbidden in NO_SURFACING.iter().chain(&["WebviewWindowBuilder", "get_webview_window", "AppHandle"]) {
            assert!(!prompt.contains(forbidden), "prompt.rs contains {forbidden}");
        }

        let client = prod_of(include_str!("ipc/client.rs"));
        assert_eq!(client.matches("desktop::show_prompt_window").count(), 1);
        let show = body_of(client, "fn handle_prompt_show(");
        assert!(show.contains("desktop::show_prompt_window"), "the card is built only by the prompt_show handler");
        let arms_start = client.find("\"prompt_show\" =>").expect("prompt_show arm");
        let arms_end = client[arms_start..].find("\"ping\" =>").map(|i| i + arms_start).expect("ping arm");
        let arms = &client[arms_start..arms_end];
        for sig in [
            "fn handle_prompt_show(",
            "fn handle_prompt_update(",
            "fn handle_prompt_close(",
            "fn handle_prompt_action_result(",
            "fn handle_prompt_branding_sync(",
            "fn handle_prompt_unknown(",
            "fn drop_prompt(",
        ] {
            let body = body_of(client, sig);
            for forbidden in NO_SURFACING {
                assert!(!body.contains(forbidden), "{sig} contains {forbidden}");
                assert!(!arms.contains(forbidden), "the prompt arms contain {forbidden}");
            }
        }

        let desktop = prod_of(include_str!("ipc/desktop.rs"));
        for sig in [
            "pub fn show_prompt_window(",
            "pub fn close_prompt_window(",
            "pub fn emit_prompt_view_notice(",
            "pub fn publish_prompt_state(",
            "pub fn emit_notification_list_notice(",
            "pub fn publish_notification_list(",
            "pub fn publish_prompt_identity(",
            "fn emit_version_notice(",
            "pub fn size_prompt_pill(",
        ] {
            let body = body_of(desktop, sig);
            for forbidden in NO_SURFACING {
                if sig == "pub fn emit_notification_list_notice(" && *forbidden == "\"main\"" {
                    // A version notice to the Notifications tab, never a show.
                    assert!(body.contains("emit_version_notice(app, \"main\""));
                    continue;
                }
                assert!(!body.contains(forbidden), "{sig} contains {forbidden}");
            }
        }
        assert!(body_of(desktop, "pub fn show_prompt_window(").contains("WebviewWindowBuilder::new"));

        let lib = prod_of(include_str!("lib.rs"));
        for sig in [
            "fn get_prompt_view(",
            "fn prompt_card_action(",
            "fn prompt_card_hide(",
            "fn prompt_pill_expand(",
            "fn get_notification_list(",
            "fn prompt_list_action(",
            "fn get_caller_verify_logo(",
            "pub(crate) fn refresh_tray_menu(",
        ] {
            // `tray_by_id("main")` is the tray icon's id, not the window.
            let body = body_of(lib, sig).replace("tray_by_id(\"main\")", "");
            for forbidden in NO_SURFACING {
                assert!(!body.contains(forbidden), "{sig} contains {forbidden}");
            }
        }
        // The tray's Notifications item is the user's own click...
        assert_eq!(lib.matches("\"notifications\" =>").count(), 1);
        // ...and the one other prompt path (#10190 W06, OD-6 (b)) is the
        // person's own "Report a problem" click on the session pill, opened
        // only on the agent's `accepted` answer to it: the tracker hands the
        // session id out once (`take_request_support`, prompt.rs tests), the
        // bridge's `action_result` is the only taker and returns it as
        // `ResultEffect::OpenSupport`, and the action-result handler is the
        // only caller of the lib.rs opener.
        assert_eq!(client.matches("crate::open_request_support(").count(), 1);
        let result = body_of(client, "fn handle_prompt_action_result(");
        let apply = result.find("prompts.action_result(").expect("gated on the tested bridge call");
        let open = result.find("crate::open_request_support(").expect("opened from the result handler");
        assert!(apply < open, "the result is applied before the opener runs");
        assert!(
            result.contains("if let prompt::ResultEffect::OpenSupport(req) = &effect"),
            "opened only for the one-shot the bridge handed out"
        );
        // W05: an accepted Postpone or OK collapses the restart card, so the
        // handler takes its window down (no handler test has a desktop).
        let collapsed = result.find("effect == prompt::ResultEffect::Collapsed").expect("collapse handled");
        let close = result.find("desktop::close_prompt_window(&ctx.app, &result.prompt_id)").expect("collapsed card closed");
        assert!(collapsed < close, "the window is closed only on Collapsed");
        assert!(!client.contains("take_request_support"), "only the bridge takes the one-shot");
        // The bridge (behaviour-tested in prompt.rs and client.rs) takes it
        // only after the result released the person's own action, under the
        // same lock.
        let bridge_start = prompt.find("pub fn action_result(").expect("bridge action_result");
        let bridge_end = prompt[bridge_start..].find("\n    }\n").map(|i| i + bridge_start).unwrap();
        let bridge = &prompt[bridge_start..bridge_end];
        let applied = bridge.find(".on_action_result(").unwrap();
        let take = bridge.find(".take_request_support()").unwrap();
        assert!(applied < take);
        assert_eq!(prompt.matches(".take_request_support()").count(), 1);
        assert_eq!(lib.matches("open_request_support(").count(), 1, "lib.rs defines the opener and never calls it");
        for (name, src) in [
            ("prompt.rs", prompt),
            ("desktop.rs", desktop),
            ("app_shell.rs", include_str!("app_shell.rs")),
            ("message.rs", prod_of(include_str!("ipc/message.rs"))),
            ("chat.rs", prod_of(include_str!("ipc/chat.rs"))),
        ] {
            assert!(!src.contains("open_request_support"), "{name} opens Request Support");
        }
        let opener = body_of(lib, "pub(crate) fn open_request_support(");
        assert!(
            opener.contains("request_support_script(&req.session_id, &req.locale)"),
            "the hash is built by the tested helper"
        );
        assert!(opener.contains("show_window(app)"));
        // Main window still built hidden, and lib.rs builds no card.
        assert!(lib.contains(".visible(false);"));
        assert!(!lib.contains("show_prompt_window"));
    }

    // #10190 review: the hide command reports how the person dismissed the
    // card and never swallows a failed close; the close box is a click.
    #[test]
    fn prompt_hide_paths_report_via_and_failures() {
        let prod_of = |s: &'static str| s.split("\nmod tests {").next().unwrap();
        let lib = prod_of(include_str!("lib.rs"));
        let start = lib.find("fn prompt_card_hide(").expect("prompt_card_hide");
        let end = lib[start..].find("\n}\n").map(|i| i + start).unwrap();
        let hide = &lib[start..end];
        assert!(hide.contains("via: String"), "hide takes the caller's via");
        assert!(hide.contains("&prompt_id, via)"), "dismiss gets the caller's via, not a hard-coded one");
        assert!(hide.contains("window.destroy()") && !hide.contains("let _ = window.destroy()"));
        let desktop = prod_of(include_str!("ipc/desktop.rs"));
        let start = desktop.find("pub fn show_prompt_window(").unwrap();
        let end = desktop[start..].find("\n}\n").map(|i| i + start).unwrap();
        let card = &desktop[start..end];
        assert!(card.contains("ActionVia::Click") && !card.contains("ActionVia::Keyboard"));
        assert!(card.contains("eprintln!"), "a refused close box is logged");
        // W06 review: the session indicator's close box keeps its window.
        assert!(card.contains("Ok(DismissEffect::Kept) => api.prevent_close()"), "the pill survives its close box");
        let start = lib.find("fn prompt_card_hide(").unwrap();
        let hide = &lib[start..start + lib[start..].find("\n}\n").unwrap()];
        assert!(!hide.contains("DismissEffect::Kept"), "a kept pill is never destroyed by the hide command");
    }

    // #10190 W06 (OD-6 (b)): Request Support is opened by setting the main
    // window's hash (AppShell reads `#request-support/<sessionId>`). Only a
    // session id of the prompt-id charset gets a script, and the script only
    // sets the hash: the id is a JSON string literal, never spliced code.
    // #13240 W05 Task 26: the tray's "Send a request" asks the shell for the
    // send form (the shell opens the assistant instead when requests are
    // off), and shows the window as the person's own click.
    #[test]
    fn send_request_menu_emits_show_send_request() {
        let lib = include_str!("lib.rs").split("\nmod tests {").next().unwrap();
        let start = lib.find("\"send_request\" => {").expect("the send_request menu arm");
        let arm = &lib[start..];
        let arm = &arm[..arm.find("\n                }").expect("end of the arm")];
        assert!(arm.contains("menu_handle.emit(\"show-send-request\", ())"), "{arm}");
        assert!(arm.contains("show_window(&menu_handle)"), "{arm}");
        assert!(!arm.contains("show-assistant"), "{arm}");
        let shell = include_str!("../../src/components/shell/AppShell.tsx");
        assert!(shell.contains("listen('show-send-request'"), "the shell listens for it");
    }

    #[test]
    fn request_support_script_sets_only_a_validated_hash() {
        let id = "8d1f6c2e-0b5a-4f7e-9a3c-2e4b6d8f0a1c";
        // The prompt's locale rides along so the draft is in the user's language.
        assert_eq!(
            request_support_script(id, "de-DE").as_deref(),
            Some("window.location.hash = \"#request-support/de-DE/8d1f6c2e-0b5a-4f7e-9a3c-2e4b6d8f0a1c\";")
        );
        for bad in ["", "a\"b", "a'b", "a;alert(1)", "a b", "a/b", "a<b", "a\\b", &"x".repeat(201)] {
            assert_eq!(request_support_script(bad, "en"), None, "{bad:?}");
        }
        for bad_locale in ["", "EN", "e", "en/x", "en\"", "en-", "de-DE;x", &"a".repeat(36)] {
            assert_eq!(request_support_script(id, bad_locale), None, "{bad_locale:?}");
        }
        // The same charset the agent's promptId suffix may carry.
        assert!(request_support_script("abc.DEF_1:2-3", "pt-BR").is_some());
    }

    // #10190 W06: the session pill grows and shrinks in place (same width, so
    // it stays centred at the top of the screen) and only for its own window
    // while the tracker holds it as an open pill.
    #[test]
    fn prompt_pill_expand_is_label_checked_and_pill_only() {
        let prod_of = |s: &'static str| s.split("\nmod tests {").next().unwrap();
        let lib = prod_of(include_str!("lib.rs"));
        let start = lib.find("fn prompt_pill_expand(").expect("prompt_pill_expand");
        let body = &lib[start..start + lib[start..].find("\n}\n").unwrap()];
        let label = body.find("label_matches(window.label(), &prompt_id)").unwrap();
        let open = body.find(".indicator_open(&prompt_id)").expect("pill only");
        let size = body.find("size_prompt_pill(").expect("resizes through desktop.rs");
        assert!(label < open && open < size);
        assert!(!body.contains(".act(") && !body.contains("dismiss("), "expanding is never a wire action");
        use crate::ipc::desktop::{PROMPT_PILL, PROMPT_PILL_EXPANDED};
        assert_eq!(PROMPT_PILL.width, PROMPT_PILL_EXPANDED.width);
        assert!(PROMPT_PILL.height < PROMPT_PILL_EXPANDED.height);
    }

    // #10190: the card capability grants only listening for its own
    // `prompt-updated` event; the card calls only its label-checked commands.
    #[test]
    fn prompt_card_capability_is_minimal() {
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/prompt-card.json")).unwrap();
        assert_eq!(cap["identifier"], "prompt-card");
        assert_eq!(cap["windows"], serde_json::json!(["prompt-*"]));
        let perms: Vec<&str> = cap["permissions"].as_array().unwrap().iter().map(|p| p.as_str().unwrap()).collect();
        assert_eq!(perms, vec!["core:event:allow-listen", "core:event:allow-unlisten"]);
        let description = cap["description"].as_str().unwrap();
        assert!(description.len() > 40, "justify the permissions");
        // The text matches the W04 pull model: version notices, label-checked pulls.
        for word in ["get_prompt_view", "get_prompt_identity", "prompt-updated", "only a version"] {
            assert!(description.contains(word), "capability description lacks {word}");
        }
        assert_eq!(
            include_str!("../gen/schemas/capabilities.json").contains(description),
            true,
            "gen/schemas/capabilities.json carries the same description"
        );
        let default: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        for w in default["windows"].as_array().unwrap() {
            assert!(!w.as_str().unwrap().starts_with("prompt"), "default capability covers {w}");
        }
        let gen: serde_json::Value =
            serde_json::from_str(include_str!("../gen/schemas/capabilities.json")).unwrap();
        assert_eq!(gen["prompt-card"]["windows"], cap["windows"]);
        assert_eq!(gen["prompt-card"]["permissions"], cap["permissions"]);
        // The window label the capability covers is the one the tracker builds.
        assert!(crate::ipc::prompt::window_label("restart:42").starts_with("prompt-"));
    }

    #[test]
    fn tray_notifications_entry_hidden_while_the_list_is_empty() {
        assert_eq!(notifications_label(0, "en"), None);
        assert_eq!(notifications_label(1, "en").as_deref(), Some("Notifications (1)"));
        assert_eq!(notifications_label(12, "en").as_deref(), Some("Notifications (12)"));
        assert!(!tray_ids(&HelperConfig::default()).contains(&"notifications"));
        let lib = include_str!("lib.rs").split("\nmod tests {").next().unwrap();
        let start = lib.find("fn tray_extras(").unwrap();
        let end = lib[start..].find("\n}\n").map(|i| i + start).unwrap();
        assert!(lib[start..end].contains("notifications: notification_list_len(app)"));
        assert!(lib[start..end].contains("notifications_locale: tray_locale(app)"));
        // W04: the count is the one list, prompts and message cards together.
        let start = lib.find("fn notification_list_len(").unwrap();
        let end = lib[start..].find("\n}\n").map(|i| i + start).unwrap();
        assert!(lib[start..end].contains("notifications::list_len("));
    }

    // #10190 W04 (event exposure fix): a JS `listen()` without a target
    // registers `Any`, which Tauri 2.12 delivers to on EVERY emit (`emit`,
    // `emit_to` and `emit_filter` alike), so a payload on a prompt event would
    // reach chat, consent, caller-verify and message windows too. Every prompt
    // event is therefore a version notice, emitted from one helper whose payload
    // type is `VersionNotice`; views, the list and the identity are pulled
    // through label-checked commands.
    #[test]
    fn prompt_events_carry_only_version_notices() {
        let prod_of = |s: &'static str| s.split("\nmod tests {").next().unwrap();
        let sources: &[(&str, &str)] = &[
            ("lib.rs", prod_of(include_str!("lib.rs"))),
            ("main.rs", prod_of(include_str!("main.rs"))),
            ("app_shell.rs", prod_of(include_str!("app_shell.rs"))),
            ("attachment_fetch.rs", prod_of(include_str!("attachment_fetch.rs"))),
            ("navigation.rs", prod_of(include_str!("navigation.rs"))),
            ("chrome.rs", prod_of(include_str!("chrome.rs"))),
            ("requirements.rs", prod_of(include_str!("requirements.rs"))),
            ("single_instance.rs", prod_of(include_str!("single_instance.rs"))),
            ("this_computer.rs", prod_of(include_str!("this_computer.rs"))),
            ("timestamp.rs", prod_of(include_str!("timestamp.rs"))),
            ("tray_icon.rs", prod_of(include_str!("tray_icon.rs"))),
            ("tray_menu.rs", prod_of(include_str!("tray_menu.rs"))),
            ("workspace_open.rs", prod_of(include_str!("workspace_open.rs"))),
            ("ui_context.rs", prod_of(include_str!("ui_context.rs"))),
            ("notify.rs", prod_of(include_str!("notify.rs"))),
            ("requests_unread.rs", prod_of(include_str!("requests_unread.rs"))),
            ("requests_unread_tests.rs", prod_of(include_str!("requests_unread_tests.rs"))),
            ("ipc/mod.rs", prod_of(include_str!("ipc/mod.rs"))),
            ("ipc/caller_verify.rs", prod_of(include_str!("ipc/caller_verify.rs"))),
            ("ipc/chat.rs", prod_of(include_str!("ipc/chat.rs"))),
            ("ipc/client.rs", prod_of(include_str!("ipc/client.rs"))),
            ("ipc/connection_loss.rs", prod_of(include_str!("ipc/connection_loss.rs"))),
            ("ipc/consent.rs", prod_of(include_str!("ipc/consent.rs"))),
            ("ipc/desktop.rs", prod_of(include_str!("ipc/desktop.rs"))),
            ("ipc/envelope.rs", prod_of(include_str!("ipc/envelope.rs"))),
            ("ipc/message.rs", prod_of(include_str!("ipc/message.rs"))),
            ("ipc/notifications.rs", prod_of(include_str!("ipc/notifications.rs"))),
            ("ipc/prompt.rs", prod_of(include_str!("ipc/prompt.rs"))),
            ("ipc/server_identity_unix.rs", prod_of(include_str!("ipc/server_identity_unix.rs"))),
            ("ipc/token.rs", prod_of(include_str!("ipc/token.rs"))),
            ("ipc/transport.rs", prod_of(include_str!("ipc/transport.rs"))),
        ];
        // The scan covers every Rust source file (a new one must be added above).
        let src_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut on_disk = Vec::new();
        for dir in [src_dir.clone(), src_dir.join("ipc")] {
            for e in std::fs::read_dir(&dir).unwrap() {
                let p = e.unwrap().path();
                if p.extension().is_some_and(|x| x == "rs") {
                    on_disk.push(p.strip_prefix(&src_dir).unwrap().to_string_lossy().replace('\\', "/"));
                }
            }
        }
        on_disk.sort();
        let mut scanned: Vec<String> = sources.iter().map(|(n, _)| n.to_string()).collect();
        scanned.sort();
        assert_eq!(scanned, on_disk, "scan every source file");

        // Every emit call, with its balanced argument list.
        let emits_in = |src: &str| -> Vec<(usize, String)> {
            let mut out = Vec::new();
            let mut from = 0;
            while let Some(i) = src[from..].find(".emit") {
                let at = from + i;
                let open = at + src[at..].find('(').unwrap();
                let (mut depth, mut end) = (0i32, open);
                for (j, c) in src[open..].char_indices() {
                    match c {
                        '(' => depth += 1,
                        ')' => {
                            depth -= 1;
                            if depth == 0 {
                                end = open + j;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                out.push((at, src[at..=end].to_string()));
                from = end + 1;
            }
            out
        };
        let desktop = prod_of(include_str!("ipc/desktop.rs"));
        let helper_start = desktop.find("fn emit_version_notice(").expect("emit_version_notice");
        let helper_end = helper_start + desktop[helper_start..].find("\n}\n").unwrap();
        let mut prompt_emits = 0;
        for (name, src) in sources {
            for (at, call) in emits_in(src) {
                let prompt_event = call.contains("PROMPT_") || call.contains("prompt-") || call.contains("event,");
                if !prompt_event {
                    continue;
                }
                prompt_emits += 1;
                assert!(
                    *name == "ipc/desktop.rs" && (helper_start..helper_end).contains(&at),
                    "{name}: a prompt event emitted outside emit_version_notice: {call}"
                );
            }
        }
        assert_eq!(prompt_emits, 1, "emit_version_notice is the only prompt emit");
        // ...and its payload is the version-only notice, by type.
        let helper = &desktop[helper_start..helper_end];
        assert!(helper.contains("notice: super::prompt::VersionNotice)"), "{helper}");
        assert!(helper.contains(", event, notice)"), "{helper}");
        // The event names exist once each (their const), so no other emit can
        // name them; the payload struct has the one field.
        let all: String = sources.iter().map(|(_, s)| *s).collect();
        for ev in ["\"prompt-updated\"", "\"prompt-list-updated\"", "\"prompt-identity-updated\""] {
            assert_eq!(all.matches(ev).count(), 1, "{ev}");
        }
        let prompt = prod_of(include_str!("ipc/prompt.rs"));
        let s = prompt.find("pub struct VersionNotice {").unwrap();
        let body = &prompt[s..s + prompt[s..].find('}').unwrap()];
        assert_eq!(body.matches("pub ").count(), 2, "VersionNotice has exactly one field: {body}");
        assert!(body.contains("pub version: u64,"));
        assert_eq!(
            serde_json::to_value(crate::ipc::prompt::VersionNotice { version: 9 }).unwrap(),
            serde_json::json!({ "version": 9 })
        );
        // Every caller hands it a notice built by a tracker, never a view.
        for (at, _) in desktop.match_indices("emit_version_notice(") {
            if at == helper_start + "fn ".len() {
                continue;
            }
            let line = &desktop[at..at + desktop[at..].find(')').unwrap()];
            assert!(line.ends_with("notice"), "emit_version_notice called with: {line}");
        }

        // The webviews listen with notice types only.
        for (file, ts) in [
            ("PromptCardWindow.tsx", include_str!("../../src/prompt/PromptCardWindow.tsx")),
            ("NotificationsTab.tsx", include_str!("../../src/prompt/NotificationsTab.tsx")),
            ("identity.ts", include_str!("../../src/prompt/identity.ts")),
        ] {
            let mut n = 0;
            for (at, _) in ts.match_indices("listen<") {
                let ty = &ts[at + "listen<".len()..at + ts[at..].find('>').unwrap()];
                assert!(ty.ends_with("Notice"), "{file}: listen<{ty}>");
                n += 1;
            }
            assert_eq!(n, 1, "{file} listens once");
        }
    }

    // #10190 W04: the pull commands behind the notices check the caller's
    // label before they read anything, and the list is the main window's only.
    #[test]
    fn prompt_pull_commands_check_the_callers_label_first() {
        let lib = include_str!("lib.rs").split("\nmod tests {").next().unwrap();
        for (cmd, check) in [
            ("fn get_prompt_view(", "crate::ipc::prompt::label_matches(window.label(), &prompt_id)"),
            ("fn prompt_pill_expand(", "crate::ipc::prompt::label_matches(window.label(), &prompt_id)"),
            ("fn get_notification_list(", "crate::ipc::desktop::list_window_allowed(window.label())"),
            ("fn prompt_list_action(", "crate::ipc::desktop::list_window_allowed(window.label())"),
            ("fn get_prompt_identity(", "crate::ipc::desktop::identity_window_allowed(window.label())"),
            ("fn get_caller_verify_logo(", "crate::ipc::caller_verify::label_matches(window.label(), &verification_id)"),
        ] {
            let start = lib.find(cmd).expect(cmd);
            let end = lib[start..].find("\n}\n").map(|i| i + start).unwrap();
            let body = &lib[start..end];
            let at = body.find(check).unwrap_or_else(|| panic!("{cmd} lacks {check}"));
            assert!(body[at..].contains("return Err(\"wrong window\".into())"), "{cmd} refuses");
            for state in ["bridge.", "prompts.", "messages.", "caller.", "tracker()", "notifications::list_view("] {
                if let Some(use_at) = body.find(state) {
                    assert!(at < use_at, "{cmd} reads {state} before its label check");
                }
            }
        }
        // The logo goes only to the window of a LIVE request: the request
        // gate comes after the label check and before the identity is read.
        let start = lib.find("fn get_caller_verify_logo(").unwrap();
        let logo = &lib[start..start + lib[start..].find("\n}\n").unwrap()];
        let label = logo.find("caller_verify::label_matches(").unwrap();
        let live = logo
            .find("if caller.get(&verification_id).is_none() {\n        return Err(\"request unavailable\".into());")
            .expect("get_caller_verify_logo refuses a window with no live request");
        let read = logo.find("prompts.tracker().identity_logo_for(&sha256)").expect("reads the logo by sha");
        assert!(label < live && live < read, "label, then live request, then the logo");

        use crate::ipc::desktop::list_window_allowed;
        assert!(list_window_allowed("main"));
        for other in ["mainx", "prompt-0123abcd", "message-1", "chat-1", "consent", "session-banner", "caller-verify-1", ""] {
            assert!(!list_window_allowed(other), "{other}");
        }
        // The caller-verify logo is NOT a widening of the identity read.
        assert!(!crate::ipc::desktop::identity_window_allowed("caller-verify-1"));
        // The removed W02 pull is gone (one list command, main only).
        assert!(!lib.contains("fn get_prompt_list("));
    }

    // #10190 W03: the tray label comes from the shared catalog, in the locale
    // of the last branding sync, else the OS UI language, else en.
    #[test]
    fn tray_notifications_label_is_localized() {
        assert_eq!(notifications_label(3, "de-DE").as_deref(), Some("Benachrichtigungen (3)"));
        assert_eq!(notifications_label(2, "pt-BR").as_deref(), Some("Notificações (2)"));
        assert_eq!(notifications_label(1, "en").as_deref(), Some("Notifications (1)"));
        assert_eq!(notifications_label(0, "de-DE"), None);
        // A synced locale wins; without one the OS language is negotiated.
        assert_eq!(tray_locale_from(Some("tr-TR"), "de-AT"), "tr-TR");
        assert_eq!(tray_locale_from(None, "de-AT"), "de-DE");
        assert_eq!(tray_locale_from(None, ""), "en");
    }

    // #10190 W03 review: the tray follows the bridge's synced locale.
    #[test]
    fn tray_locale_reads_the_bridge() {
        let bridge = crate::ipc::prompt::PromptBridge::default();
        assert_eq!(tray_locale_for(Some(&bridge)), chrome::negotiate(chrome::os_ui_locale()));
        assert_eq!(tray_locale_for(None), chrome::negotiate(chrome::os_ui_locale()));
        let mut sync: crate::ipc::prompt::PromptBrandingSync = serde_json::from_str(include_str!(
            "../../../../packages/shared/src/fixtures/prompt-host/branding_sync.cleared.json"
        ))
        .unwrap();
        // A locale the OS of a CI runner is unlikely to report.
        sync.locale = "tr-TR".into();
        assert!(bridge.branding_sync(sync));
        assert_eq!(tray_locale_for(Some(&bridge)), "tr-TR");
        let lib = include_str!("lib.rs").split("\nmod tests {").next().unwrap();
        let start = lib.find("fn tray_locale(app").unwrap();
        let body = &lib[start..start + lib[start..].find("\n}\n").unwrap()];
        assert!(body.contains("tray_locale_for("), "tray_locale goes through the tested seam");
    }

    // #10190 W03 review: a JS `listen()` without a target registers `Any`,
    // which Tauri delivers to on every emit (emit_filter and emit_to alike,
    // `match_any_or_filter`). So the identity event carries only a version
    // notice, sent to the allowed labels; the identity itself is read through
    // the label-checked `get_prompt_identity` command.
    #[test]
    fn prompt_identity_event_is_a_targeted_notice_without_the_identity() {
        let prod_of = |s: &'static str| s.split("\nmod tests {").next().unwrap();
        let desktop = prod_of(include_str!("ipc/desktop.rs"));
        let start = desktop.find("pub fn publish_prompt_identity(").unwrap();
        let body = &desktop[start..start + desktop[start..].find("\n}\n").unwrap()];
        assert!(!body.contains("emit_filter"), "emit_filter reaches Any listeners in every window");
        assert!(!body.contains("identity_view()"), "the event must not carry the identity");
        assert!(body.contains("identity_notice()"));
        assert!(body.contains("webview_windows()") && body.contains("identity_window_allowed("));
        assert!(body.contains("emit_version_notice("));
        // The bridge's notifier is wired to it at setup.
        let lib = prod_of(include_str!("lib.rs"));
        let setup = &lib[lib.find("let prompts = std::sync::Arc::new(crate::ipc::prompt::PromptBridge::default());").unwrap()..];
        let setup = &setup[..setup.find("app.manage(prompts.clone());").unwrap()];
        // Code only: a name in a comment does not count as wiring.
        let setup: String = setup.lines().map(|l| l.split("//").next().unwrap()).collect::<Vec<_>>().join("\n");
        assert!(setup.contains("set_identity_notifier(") && setup.contains("publish_prompt_identity("));
        // ... and its tray-icon notifier to the tray (#13240 W03).
        assert!(setup.contains("set_tray_icon_notifier(") && setup.contains("tray_icon::apply_tray_icon("));
        // The card capability text names the identity command and notice.
        let cap = include_str!("../capabilities/prompt-card.json");
        assert!(cap.contains("get_prompt_identity") && cap.contains("prompt-identity-updated"));
    }

    // #10190 W03: the identity is readable by the main window and prompt
    // cards only, and high contrast always beats the brand accent.
    #[test]
    fn prompt_identity_windows_and_high_contrast() {
        use crate::ipc::desktop::identity_window_allowed;
        assert!(identity_window_allowed("main"));
        assert!(identity_window_allowed(&crate::ipc::prompt::window_label("restart:42")));
        for other in ["message-1", "chat-1", "consent", "banner", "caller-verify-1", "mainx", ""] {
            assert!(!identity_window_allowed(other), "{other}");
        }
        let css = include_str!("../../src/prompt/prompt.css");
        let forced = &css[css.find("@media (forced-colors: active)").expect("forced-colors block")..];
        assert!(forced.contains(".prompt-identity") && forced.contains("--prompt-brand-accent: CanvasText"));
        // W04: "more contrast" also never shows the brand colour.
        let more = &css[css.find("@media (prefers-contrast: more)").expect("prefers-contrast block")..];
        let more = &more[..more.find("\n}\n").unwrap()];
        assert!(more.contains(".prompt-identity") && more.contains("color: var(--accent)"));
        // The caller-verify window may read the synced logo only through its
        // own label-checked command, never through the identity read.
        let id = "11111111-1111-4111-8111-111111111111";
        assert!(crate::ipc::caller_verify::label_matches(&crate::ipc::caller_verify::window_label(id), id));
        for other in ["main", "prompt-0123abcd", "message-1", "chat-1", "consent", "caller-verify-22222222-2222-4222-8222-222222222222"] {
            assert!(!crate::ipc::caller_verify::label_matches(other, id), "{other}");
        }
        // The header and the CSP agree: logos are local blob: URLs only.
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        let img = csp.split(';').map(str::trim).find(|d| d.starts_with("img-src")).unwrap();
        assert!(img.split_whitespace().any(|t| t == "blob:"), "{img}");
        assert!(img.contains("'self'") && img.contains("https:"), "existing sources kept: {img}");
    }

    // #10190 W04 review: the brand accent is checked against the card surface
    // the card really paints (`.prompt-card` = --bg-secondary = --ws-surface),
    // not only the canvas. theme.ts holds those surfaces as hex; they must be
    // the --ws-surface values of tokens.css in each theme.
    #[test]
    fn card_surface_constants_match_tokens_css() {
        fn hsl_hex(h: f64, s: f64, l: f64) -> String {
            let (s, l) = (s / 100.0, l / 100.0);
            let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
            let x = c * (1.0 - ((h / 60.0) % 2.0 - 1.0).abs());
            let m = l - c / 2.0;
            let (r, g, b) = match h {
                h if h < 60.0 => (c, x, 0.0),
                h if h < 120.0 => (x, c, 0.0),
                h if h < 180.0 => (0.0, c, x),
                h if h < 240.0 => (0.0, x, c),
                h if h < 300.0 => (x, 0.0, c),
                _ => (c, 0.0, x),
            };
            let to = |v: f64| ((v + m) * 255.0).round() as u8;
            format!("#{:02X}{:02X}{:02X}", to(r), to(g), to(b))
        }
        fn surface(block: &str) -> String {
            let at = block.find("--ws-surface: hsl(").expect("--ws-surface") + "--ws-surface: hsl(".len();
            let args = &block[at..at + block[at..].find(')').unwrap()];
            let n: Vec<f64> = args.split_whitespace().map(|p| p.trim_end_matches('%').parse().unwrap()).collect();
            hsl_hex(n[0], n[1], n[2])
        }
        let tokens = include_str!("../../src/styles/tokens.css");
        let dark = tokens.find(":root[data-theme='dark']").unwrap();
        let theme = include_str!("../../src/prompt/theme.ts");
        let constant = |name: &str| -> String {
            let at = theme.find(&format!("export const {name} = '")).unwrap_or_else(|| panic!("{name}")) + name.len() + 17;
            theme[at..at + 7].to_string()
        };
        assert_eq!(constant("CARD_SURFACE_LIGHT"), surface(&tokens[..dark]));
        assert_eq!(constant("CARD_SURFACE_DARK"), surface(&tokens[dark..]));
        // ...and the card does paint that surface.
        let css = include_str!("../../src/prompt/prompt.css");
        let card = &css[css.find(".prompt-card {").unwrap()..];
        assert!(card[..card.find('}').unwrap()].contains("background: var(--bg-secondary)"));
        assert!(include_str!("../../src/styles.css").contains("--bg-secondary: var(--ws-surface);"));
    }

    // #8741: build.rs declares no app-command ACL, so Tauri does not gate app
    // commands per window -- a `message-*` card window (technician-authored
    // content) could otherwise invoke every registered command. The test reads
    // the `generate_handler![ ... ]` list from source, so a command added there
    // without the shared `deny_message_window` guard fails here by name unless
    // it is in the explicit allowlist below.
    #[test]
    fn privileged_commands_refuse_message_card_windows() {
        let prod_of = |s: &'static str| s.split("\nmod tests {").next().unwrap();
        let lib = prod_of(include_str!("lib.rs"));

        // Commands a card window (or the other self-labelled windows) must be
        // able to call. Each does its own exact-label check instead of the
        // blanket guard; the loop below enforces that.
        //  - get_message_view / message_ack / message_close: the card itself
        //    (src/components/MessageCard.tsx), valid only for `message-<id>`.
        //  - get_caller_verify_request / submit_caller_verify: the caller-verify
        //    window, valid only for `caller-verify-<id>`, so a card (label
        //    `message-*`) can never match.
        let label_checked: &[(&str, &str)] = &[
            ("get_message_view", "crate::ipc::message::label_matches(window.label()"),
            ("message_ack", "crate::ipc::message::label_matches(window.label()"),
            ("message_close", "crate::ipc::message::label_matches(window.label()"),
            //  - get_chat_view / chat_send_reply / chat_mark_read: the endpoint
            //    live chat window (src/components/EndpointChat.tsx), valid only
            //    for `chat-<conversationId>`; a card or any other window never matches.
            ("get_chat_view", "crate::ipc::chat::label_matches(window.label()"),
            ("chat_send_reply", "crate::ipc::chat::label_matches(window.label()"),
            ("chat_mark_read", "crate::ipc::chat::label_matches(window.label()"),
            //  - get_prompt_view / prompt_card_action / prompt_card_hide: the
            //    prompt card (src/prompt/PromptCardWindow.tsx), valid only for
            //    `prompt-<hash of promptId>` (#10190).
            ("get_prompt_view", "crate::ipc::prompt::label_matches(window.label()"),
            ("prompt_card_action", "crate::ipc::prompt::label_matches(window.label()"),
            ("prompt_card_hide", "crate::ipc::prompt::label_matches(window.label()"),
            //  - prompt_pill_expand: the remote-session pill (#10190 W06) asks
            //    its own window to grow or shrink; nothing goes to the agent.
            ("prompt_pill_expand", "crate::ipc::prompt::label_matches(window.label()"),
            //  - get_prompt_identity: the identity header (#10190 W03), read by
            //    the main window and prompt cards only.
            ("get_prompt_identity", "crate::ipc::desktop::identity_window_allowed(window.label())"),
            //  - get_notification_list / prompt_list_action: the one notification
            //    list (#10190 W04), the main window only.
            ("get_notification_list", "crate::ipc::desktop::list_window_allowed(window.label())"),
            ("prompt_list_action", "crate::ipc::desktop::list_window_allowed(window.label())"),
            //  - get_banner_state: the session banner's label (#13047), the
            //    `session-banner` window only.
            ("get_banner_state", "crate::ipc::desktop::banner_window_allowed(window.label())"),
            //  - get_caller_verify_logo: the synced logo bytes for the caller-verify
            //    window of a live request only (#10190 W04).
            (
                "get_caller_verify_logo",
                "crate::ipc::caller_verify::label_matches(window.label()",
            ),
            (
                "get_caller_verify_request",
                "crate::ipc::caller_verify::label_matches(window.label()",
            ),
            (
                "submit_caller_verify",
                "crate::ipc::caller_verify::label_matches(window.label()",
            ),
        ];

        // Parse the registered command list out of the macro invocation.
        let marker = "tauri::generate_handler![";
        let start = lib.find(marker).expect("generate_handler! not found") + marker.len();
        let end = start + lib[start..].find(']').expect("generate_handler! not closed");
        let registered: Vec<&str> = lib[start..end]
            .lines()
            .map(|l| l.split("//").next().unwrap().trim())
            .flat_map(|l| l.split(','))
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .collect();
        assert!(
            registered.len() >= 10,
            "parsed too few commands from generate_handler!: {registered:?}"
        );
        // Every allowlisted command must really be registered (guards a stale allowlist).
        for (name, _) in label_checked {
            assert!(registered.contains(name), "allowlisted {name} is not registered");
        }

        for cmd in &registered {
            // `module::command` lives in that module's file; bare names in lib.rs.
            let (src, name) = match cmd.split_once("::") {
                None => (lib, *cmd),
                Some(("workspace_open", name)) => {
                    (prod_of(include_str!("workspace_open.rs")), name)
                }
                Some(("this_computer", name)) => (prod_of(include_str!("this_computer.rs")), name),
                Some(("screen_capture", name)) => (
                    include_str!("screen_capture/mod.rs")
                        .split("\n#[cfg(test)]\nmod tests;")
                        .next()
                        .unwrap(),
                    name,
                ),
                Some((module, _)) => panic!(
                    "{cmd}: command module `{module}` is unknown to this test; add its source here"
                ),
            };
            let sig = format!("fn {name}(");
            let fn_start = src
                .find(&sig)
                .unwrap_or_else(|| panic!("{cmd}: {sig} not found"));
            let fn_end = src[fn_start..].find("\n}\n").map(|i| i + fn_start).unwrap();
            let body = &src[fn_start..fn_end];
            match label_checked.iter().find(|(n, _)| *n == name) {
                Some((_, check)) => assert!(
                    body.contains(check),
                    "{cmd} is allowlisted for card/self-labelled windows but lacks its label check `{check}`"
                ),
                None => assert!(
                    body.contains("deny_message_window(window.label())"),
                    "{cmd} does not refuse message-* windows (call deny_message_window or allowlist it with its own label check)"
                ),
            }
        }
    }

    // BRZ-7567 W3: localizing the card must not widen it -- one harmless read.
    #[test]
    fn message_card_capability_stays_exactly_one_read() {
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/message-card.json")).unwrap();
        assert_eq!(cap["permissions"], serde_json::json!(["core:app:allow-version"]));
        assert_eq!(cap["windows"], serde_json::json!(["message-*"]));
    }

    // #8741: the card capability carries no tray/menu/window/event permission
    // -- the card only calls its own label-checked app commands.
    #[test]
    fn message_card_capability_is_minimal() {
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/message-card.json")).unwrap();
        let perms: Vec<&str> = cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap())
            .collect();
        for p in &perms {
            assert!(
                !(p.starts_with("core:default")
                    || p.starts_with("core:tray")
                    || p.starts_with("core:menu")
                    || p.starts_with("core:window")
                    || p.starts_with("core:webview")
                    || p.starts_with("core:event")),
                "message-card capability grants {p}"
            );
        }
        assert_eq!(cap["windows"], serde_json::json!(["message-*"]));
    }

    // #8743: the shared guard must itself refuse chat-* callers, so every
    // command that calls it (all but the label-checked allowlist above, which
    // `privileged_commands_refuse_message_card_windows` enforces) is closed to
    // chat windows too -- including commands added later.
    #[test]
    fn shared_privileged_guard_also_refuses_chat_windows() {
        let msg = include_str!("ipc/message.rs").split("\nmod tests {").next().unwrap();
        let start = msg.find("pub fn deny_message_window").expect("guard");
        let end = msg[start..].find("\n}\n").map(|i| i + start).unwrap();
        assert!(msg[start..end].contains("deny_chat_window"));
        // Prompt cards (#10190) render agent and operator text too.
        assert!(msg[start..end].contains("deny_prompt_window"));
        assert!(crate::ipc::message::deny_message_window("prompt-0123abcd").is_err());
        assert!(crate::ipc::message::deny_message_window("chat-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").is_err());
        assert!(crate::ipc::message::deny_message_window("message-x").is_err());
        assert!(crate::ipc::message::deny_message_window("main").is_ok());
    }

    // #8743: each chat command checks the caller's label before it touches
    // any state, and only for its own conversation's window.
    #[test]
    fn chat_commands_check_the_label_before_touching_state() {
        let lib = include_str!("lib.rs").split("\nmod tests {").next().unwrap();
        for cmd in ["fn get_chat_view(", "fn chat_send_reply(", "fn chat_mark_read("] {
            let start = lib.find(cmd).expect(cmd);
            let end = lib[start..].find("\n}\n").map(|i| i + start).unwrap();
            let body = &lib[start..end];
            let check = body.find("crate::ipc::chat::label_matches(window.label(), &conversation_id)").expect(cmd);
            let first_use = body.find("bridge.").expect(cmd);
            assert!(check < first_use, "{cmd} uses the bridge before checking the label");
            assert!(!body.contains("show_window"), "{cmd} shows a window");
            assert!(!body.contains("\"main\""), "{cmd} touches main");
        }
    }

    // #8743: the chat window gets the least it truly needs: listening for
    // its own `chat-updated` event. No window, webview, tray, menu, shell or
    // emit permission, and not core:default (which would add all of those).
    #[test]
    fn endpoint_chat_capability_is_minimal() {
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/endpoint-chat.json")).unwrap();
        assert_eq!(cap["identifier"], "endpoint-chat");
        assert_eq!(cap["windows"], serde_json::json!(["chat-*"]));
        let perms: Vec<&str> = cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap())
            .collect();
        assert_eq!(perms, vec!["core:event:allow-listen", "core:event:allow-unlisten"]);
        // And the default (main/consent/banner) capability never covers chat windows.
        let default: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        for w in default["windows"].as_array().unwrap() {
            assert!(!w.as_str().unwrap().starts_with("chat"), "default capability covers {w}");
        }
        assert!(cap["description"].as_str().unwrap().len() > 40, "justify the permissions");
        // The regenerated schema agrees with the source capability.
        let gen: serde_json::Value =
            serde_json::from_str(include_str!("../gen/schemas/capabilities.json")).unwrap();
        assert_eq!(gen["endpoint-chat"]["windows"], cap["windows"]);
        assert_eq!(gen["endpoint-chat"]["permissions"], cap["permissions"]);
    }

    #[test]
    fn tray_chat_entry_shows_only_with_a_conversation_and_carries_the_unread_count() {
        use crate::ipc::chat::TraySummary;
        assert_eq!(chat_menu_label(&TraySummary::default()), None);
        let one = TraySummary { total_unread: 0, target: Some("a".into()), has_open: true };
        assert_eq!(chat_menu_label(&one).as_deref(), Some("Open chat"));
        let three = TraySummary { total_unread: 3, target: Some("a".into()), has_open: true };
        assert_eq!(chat_menu_label(&three).as_deref(), Some("Open chat (3)"));
        let cfg = HelperConfig::default();
        assert!(tray_menu::tray_tooltip(&cfg, three.total_unread).contains("3 unread chat messages"));
        assert!(tray_menu::tray_tooltip(&cfg, 1).contains("1 unread chat message"));
        assert!(!tray_menu::tray_tooltip(&cfg, 0).contains("unread"));
        // #11718: the tooltip names the product "Breeze Assist" (install identity stays "Breeze Helper").
        assert_eq!(tray_menu::tray_tooltip(&cfg, 0), "Breeze Assist");
        assert!(!tray_ids(&cfg).contains(&"open_chat"));
    }

    // #8743: a chat never raises the main Assist window, and the only chat
    // window builder call in lib.rs is the user-initiated tray item.
    #[test]
    fn chat_paths_in_lib_never_touch_main_or_auto_show() {
        let lib = include_str!("lib.rs").split("\nmod tests {").next().unwrap();
        let start = lib.find("fn open_chat_from_tray").expect("open_chat_from_tray");
        let end = lib[start..].find("\n}\n").map(|i| i + start).unwrap();
        let body = &lib[start..end];
        assert!(!body.contains("show_window("));
        assert!(!body.contains("\"main\""));
        let start = lib.find("pub(crate) fn refresh_chat_tray").expect("refresh_chat_tray");
        let end = lib[start..].find("\n}\n").map(|i| i + start).unwrap();
        let body = &lib[start..end];
        assert!(!body.contains("show_window(") && !body.contains("set_focus") && !body.contains("show_chat_window"));
        // Only the user's own menu click opens a chat window.
        assert_eq!(lib.matches("\"open_chat\" =>").count(), 1);
    }

    // #8138: a plain agent-driven start (`--config`, nothing pending) builds
    // and shows no window other than the hidden main one -- in particular no
    // message card, and nothing replayed from disk because the helper stores
    // nothing about messages.
    #[test]
    fn plain_start_with_nothing_pending_shows_no_window() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(!launch_requests_window(args(&["--config", "/tmp/helper_config.yaml"])));

        let lib = include_str!("lib.rs").split("\nmod tests {").next().unwrap();
        // Setup builds exactly one window (main), hidden.
        assert_eq!(lib.matches("WebviewWindowBuilder::new").count(), 1);
        assert!(lib.contains(".visible(false);"));
        // Setup never builds a card; no message state is read from disk.
        let message_src = include_str!("ipc/message.rs").split("\nmod tests {").next().unwrap();
        assert!(!message_src.contains("std::fs"));
        assert!(!message_src.contains("File::"));

        // A fresh bridge has nothing on screen, so nothing could be built.
        let bridge = crate::ipc::message::MessageBridge::default();
        assert!(bridge.tracker().clear().is_empty());
    }

    // #8138: window-state must not restore VISIBLE, or a window that was open
    // when the helper last exited pops back up on the next spawn.
    #[test]
    fn window_state_restore_never_includes_visibility() {
        let flags = window_state_flags();
        assert!(!flags.contains(tauri_plugin_window_state::StateFlags::VISIBLE));
        assert!(flags.contains(tauri_plugin_window_state::StateFlags::SIZE));
        assert!(flags.contains(tauri_plugin_window_state::StateFlags::POSITION));
    }

    // #8138: the agent's watcher respawns an exited helper within ~30s, so a
    // tray "Exit" item only made the window reappear. Assist is always running.
    #[test]
    fn tray_menu_has_no_exit_item() {
        let all_on = HelperConfig::default();
        let ids = tray_ids(&all_on);
        assert_eq!(ids, vec!["open_assist", "send_request", "this_computer", "open_portal"]);

        let all_off = HelperConfig {
            show_open_portal: false,
            show_device_info: false,
            show_request_support: false,
            ..HelperConfig::default()
        };
        // The window starts hidden, and on Linux (appindicator) the menu is the
        // only way in — so "Open" survives even with every policy item off.
        assert_eq!(tray_ids(&all_off), vec!["open_assist"]);
    }

    #[test]
    fn serialized_agent_config_omits_bearer_token() {
        let config = AgentConfig {
            api_url: "https://api.example.test".to_string(),
            agent_id: "agent-1".to_string(),
            has_mtls: true,
            os_username: "alice".to_string(),
            helper_version: "test".to_string(),
        };

        let value = serde_json::to_value(config).expect("serialize agent config");
        assert!(value.get("token").is_none());
        assert_eq!(value["api_url"], "https://api.example.test");
        assert_eq!(value["agent_id"], "agent-1");
    }

    #[test]
    fn config_path_from_args_parses_space_separated_flag() {
        let args = vec![
            "breeze-helper",
            "--config",
            "/var/lib/breeze/sessions/s-1/helper_config.yaml",
        ];
        assert_eq!(
            config_path_from_args(args.into_iter().skip(1)),
            Some(PathBuf::from(
                "/var/lib/breeze/sessions/s-1/helper_config.yaml"
            ))
        );
    }

    #[test]
    fn config_path_from_args_parses_equals_form() {
        let args = vec!["--config=/etc/breeze/sessions/s-2/helper_config.yaml"];
        assert_eq!(
            config_path_from_args(args.into_iter()),
            Some(PathBuf::from(
                "/etc/breeze/sessions/s-2/helper_config.yaml"
            ))
        );
    }

    #[test]
    fn config_path_from_args_returns_none_when_flag_absent() {
        let args = vec!["breeze-helper", "--other", "value"];
        assert_eq!(config_path_from_args(args.into_iter().skip(1)), None);
    }

    #[test]
    fn config_path_from_args_ignores_empty_value() {
        // `--config` with no following value, and `--config=` with an empty
        // value, must both fall through to the fixed-path fallback (None here).
        assert_eq!(config_path_from_args(vec!["--config"].into_iter()), None);
        assert_eq!(config_path_from_args(vec!["--config="].into_iter()), None);
    }

    #[test]
    fn config_path_from_args_takes_first_occurrence() {
        let args = vec!["--config", "/first.yaml", "--config", "/second.yaml"];
        assert_eq!(
            config_path_from_args(args.into_iter()),
            Some(PathBuf::from("/first.yaml"))
        );
    }

    /// Serialises the tests that install `TEST_ARGS_OVERRIDE`. It cannot be the
    /// override mutex itself: `resolve_helper_config_path` locks that one from
    /// inside `f`, and `std::sync::Mutex` is not reentrant.
    static TEST_ARGS_SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn with_test_args<F, R>(args: Vec<&str>, f: F) -> R
    where
        F: FnOnce() -> R,
    {
        // Held for the whole of `f` so parallel tests cannot overwrite each
        // other's args. A panic inside `f` poisons it, so recover the inner
        // value rather than failing every later test.
        let _serial = TEST_ARGS_SERIAL
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        set_test_args(Some(args.into_iter().map(|s| s.to_string()).collect()));
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
        set_test_args(None);
        match result {
            Ok(res) => res,
            Err(err) => std::panic::resume_unwind(err),
        }
    }

    fn set_test_args(args: Option<Vec<String>>) {
        let mut guard = TEST_ARGS_OVERRIDE
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        *guard = args;
    }

    #[test]
    fn helper_status_path_under_config_arg_derives_from_session_config() {
        with_test_args(
            vec!["--config", "/var/lib/breeze/sessions/s-1/helper_config.yaml"],
            || {
                assert_eq!(
                    helper_status_path(),
                    PathBuf::from("/var/lib/breeze/sessions/s-1/helper_status.yaml")
                );
            },
        );
    }

    #[test]
    fn helper_status_path_under_config_equals_form_derives_from_session_config() {
        with_test_args(
            vec!["--config=/etc/breeze/sessions/s-2/helper_config.yaml"],
            || {
                assert_eq!(
                    helper_status_path(),
                    PathBuf::from("/etc/breeze/sessions/s-2/helper_status.yaml")
                );
            },
        );
    }

    #[test]
    fn helper_status_path_without_config_arg_falls_back_to_legacy() {
        with_test_args(vec!["--other", "val"], || {
            assert_eq!(
                helper_status_path(),
                helper_config_path().with_file_name("helper_status.yaml")
            );
        });
    }

    #[test]
    fn status_path_from_config_path_derives_correct_filename() {
        let session_config = PathBuf::from("/var/lib/breeze/sessions/s-1/helper_config.yaml");
        assert_eq!(
            status_path_from_config_path(&session_config),
            PathBuf::from("/var/lib/breeze/sessions/s-1/helper_status.yaml")
        );

        // Backslashes are only path separators on Windows; on Unix the whole
        // string is a single component, so `with_file_name` would replace it
        // outright. Assert the Windows form only where it means anything.
        #[cfg(windows)]
        {
            let legacy_config = PathBuf::from("C:\\ProgramData\\Breeze\\helper_config.yaml");
            assert_eq!(
                status_path_from_config_path(&legacy_config),
                PathBuf::from("C:\\ProgramData\\Breeze\\helper_status.yaml")
            );
        }

        // Forward-slash form of the same path works on every platform.
        let legacy_config = PathBuf::from("C:/ProgramData/Breeze/helper_config.yaml");
        assert_eq!(
            status_path_from_config_path(&legacy_config),
            PathBuf::from("C:/ProgramData/Breeze/helper_status.yaml")
        );
    }

    #[test]
    fn helper_token_does_not_fallback_to_full_agent_token() {
        let yaml: serde_norway::Value = serde_norway::from_str(
            r#"
server_url: https://api.example.test
agent_id: agent-1
auth_token: brz_full_agent
"#,
        )
        .expect("parse yaml");

        assert_eq!(helper_token_from_config(&yaml, None), None);
    }

    // Since v0.118.0, macOS/Linux agents no longer write the helper token to
    // agent.yaml; the agent delivers it over IPC. A config without it must
    // still load: an on-disk token is a fallback, not a requirement.
    #[test]
    fn agent_config_loads_without_file_helper_token() {
        let yaml: serde_norway::Value = serde_norway::from_str(
            r#"
server_url: https://api.example.test
agent_id: agent-1
"#,
        )
        .expect("parse yaml");

        let cfg = agent_config_from_yaml(&yaml, None, None).expect("config without a file token loads");
        assert_eq!(cfg.api_url, "https://api.example.test");
        assert_eq!(cfg.agent_id, "agent-1");
        assert_eq!(cfg.file_token, None);
    }

    #[test]
    fn agent_config_keeps_legacy_file_helper_token() {
        let yaml: serde_norway::Value = serde_norway::from_str(
            r#"
server_url: https://api.example.test
agent_id: agent-1
helper_auth_token: brz_helper_agent_yaml
"#,
        )
        .expect("parse yaml");

        let cfg = agent_config_from_yaml(&yaml, None, None).expect("legacy config loads");
        assert_eq!(cfg.file_token.as_deref(), Some("brz_helper_agent_yaml"));
    }

    #[test]
    fn agent_config_still_requires_server_url_and_agent_id() {
        for doc in [
            "agent_id: agent-1\n",
            "server_url: https://api.example.test\n",
        ] {
            let yaml: serde_norway::Value = serde_norway::from_str(doc).expect("parse yaml");
            assert!(
                agent_config_from_yaml(&yaml, None, None).is_err(),
                "incomplete config must not load: {doc}"
            );
        }
    }

    // macOS/Linux agents since v0.118.0 keep the helper token in
    // helper_token.yaml (readable by the breeze group) instead of agent.yaml.
    // It takes precedence over agent.yaml, as in the agent's own
    // LoadHelperConfig; an empty value there falls back to agent.yaml.
    #[test]
    fn agent_config_reads_helper_token_file() {
        let yaml = |doc: &str| -> serde_norway::Value { serde_norway::from_str(doc).expect("parse yaml") };
        let base = "server_url: https://api.example.test\nagent_id: agent-1\n";
        let with_agent_yaml_token = format!("{base}helper_auth_token: brz_helper_agent_yaml\n");
        let helper_file = yaml("helper_auth_token: brz_helper_file\n");
        let empty_helper_file = yaml("helper_auth_token: \"\"\n");

        let cases: [(&str, String, Option<&serde_norway::Value>, Option<&str>); 4] = [
            ("helper file only", base.to_string(), Some(&helper_file), Some("brz_helper_file")),
            (
                "helper file wins over agent.yaml",
                with_agent_yaml_token.clone(),
                Some(&helper_file),
                Some("brz_helper_file"),
            ),
            (
                "empty helper file falls back to agent.yaml",
                with_agent_yaml_token.clone(),
                Some(&empty_helper_file),
                Some("brz_helper_agent_yaml"),
            ),
            ("empty helper file and no agent.yaml token", base.to_string(), Some(&empty_helper_file), None),
        ];
        for (name, agent_yaml, helper_token_file, want) in cases {
            let cfg = agent_config_from_yaml(&yaml(&agent_yaml), None, helper_token_file)
                .unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!(cfg.file_token.as_deref(), want, "{name}");
        }

        // An elevated Helper that can read secrets.yaml uses the agent's own copy.
        let secrets = yaml("helper_auth_token: brz_helper_secret\n");
        let cfg = agent_config_from_yaml(&yaml(&with_agent_yaml_token), Some(&secrets), Some(&helper_file))
            .expect("config loads");
        assert_eq!(cfg.file_token.as_deref(), Some("brz_helper_secret"), "secrets.yaml wins");
    }

    /// A fresh directory for tests that read the agent's config files from disk.
    fn test_config_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "breeze-helper-test-{}-{}",
            std::process::id(),
            name
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test config dir");
        dir
    }

    #[test]
    fn read_file_helper_token_reads_both_on_disk_locations() {
        let dir = test_config_dir("read-file-helper-token");
        let agent_yaml = dir.join("agent.yaml");
        let helper_file = dir.join("helper_token.yaml");

        std::fs::write(&agent_yaml, "server_url: https://api.example.test\nagent_id: agent-1\n")
            .unwrap();
        assert_eq!(read_file_helper_token(&agent_yaml), None, "no token anywhere");

        std::fs::write(&helper_file, "helper_auth_token: brz_helper_file\n").unwrap();
        assert_eq!(
            read_file_helper_token(&agent_yaml).as_deref(),
            Some("brz_helper_file"),
            "helper_token.yaml beside agent.yaml"
        );

        // A Helper whose user is not in the breeze group cannot read the file;
        // that is not an error, just no token from this source.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&helper_file, std::fs::Permissions::from_mode(0o000)).unwrap();
            if std::fs::read(&helper_file).is_err() {
                assert_eq!(read_file_helper_token(&agent_yaml), None, "unreadable helper file");
            }
            std::fs::set_permissions(&helper_file, std::fs::Permissions::from_mode(0o600)).unwrap();
        }

        std::fs::remove_file(&helper_file).unwrap();
        std::fs::write(
            &agent_yaml,
            "server_url: https://api.example.test\nagent_id: agent-1\nhelper_auth_token: brz_helper_agent_yaml\n",
        )
        .unwrap();
        assert_eq!(
            read_file_helper_token(&agent_yaml).as_deref(),
            Some("brz_helper_agent_yaml"),
            "agent.yaml token from an agent that still writes it there"
        );

        // The group-readable file alone is enough, even if agent.yaml is gone.
        std::fs::remove_file(&agent_yaml).unwrap();
        std::fs::write(&helper_file, "helper_auth_token: brz_helper_file\n").unwrap();
        assert_eq!(read_file_helper_token(&agent_yaml).as_deref(), Some("brz_helper_file"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    // The cached config keeps the on-disk token it found at load time. When it
    // found none, a token written afterwards (e.g. once enrollment completes)
    // must still be picked up without restarting the Helper — but a token it
    // already has is not re-read on every request.
    #[test]
    fn refresh_missing_file_token_rereads_only_when_none_was_found() {
        let dir = test_config_dir("refresh-missing-file-token");
        let agent_yaml = dir.join("agent.yaml");
        std::fs::write(&agent_yaml, "server_url: https://api.example.test\nagent_id: agent-1\n")
            .unwrap();
        let yaml: serde_norway::Value =
            serde_norway::from_str(&std::fs::read_to_string(&agent_yaml).unwrap()).unwrap();
        let mut cfg = agent_config_from_yaml(&yaml, None, None).expect("config loads");
        assert_eq!(cfg.file_token, None);

        refresh_missing_file_token(&mut cfg, &agent_yaml);
        assert_eq!(cfg.file_token, None, "still nothing on disk");

        std::fs::write(dir.join("helper_token.yaml"), "helper_auth_token: brz_late\n").unwrap();
        refresh_missing_file_token(&mut cfg, &agent_yaml);
        assert_eq!(cfg.file_token.as_deref(), Some("brz_late"), "late token picked up");

        std::fs::write(dir.join("helper_token.yaml"), "helper_auth_token: brz_newer\n").unwrap();
        refresh_missing_file_token(&mut cfg, &agent_yaml);
        assert_eq!(cfg.file_token.as_deref(), Some("brz_late"), "a found token is kept");

        let _ = std::fs::remove_dir_all(&dir);
    }

    // A permanently rejected IPC client (e.g. on Windows, Assist started
    // outside the active console session) stops its driver. Retry must be able to start
    // exactly one new driver, never a second one alongside a live driver.
    #[test]
    fn ipc_driver_slot_admits_one_driver_at_a_time() {
        let slot = IpcDriverSlot::default();
        assert!(slot.try_claim(), "idle slot must admit a driver");
        assert!(!slot.try_claim(), "a running driver must not be duplicated");
        slot.release();
        assert!(slot.try_claim(), "a stopped driver can be restarted");
    }

    #[test]
    fn bearer_token_selection() {
        let ipc = || Some("brz_ipc".to_string());
        let file = || Some("brz_file".to_string());
        let cases: [(&str, Option<String>, Option<String>, Option<&str>); 6] = [
            ("ipc wins over file", ipc(), file(), Some("brz_ipc")),
            ("ipc only", ipc(), None, Some("brz_ipc")),
            (
                "on-disk fallback",
                None,
                file(),
                Some("brz_file"),
            ),
            ("neither", None, None, None),
            (
                "empty ipc falls back",
                Some(String::new()),
                file(),
                Some("brz_file"),
            ),
            (
                "empty everywhere",
                Some(String::new()),
                Some(String::new()),
                None,
            ),
        ];
        for (name, ipc_token, file_token, want) in cases {
            let got = select_bearer_token(ipc_token, file_token);
            match want {
                Some(w) => assert_eq!(got.as_deref(), Ok(w), "{name}"),
                None => {
                    let err = got.expect_err(name);
                    assert!(
                        !err.is_empty(),
                        "{name}: error message must explain the wait"
                    );
                }
            }
        }
    }

    #[test]
    fn helper_token_prefers_helper_scoped_secret() {
        let yaml: serde_norway::Value = serde_norway::from_str(
            r#"
server_url: https://api.example.test
agent_id: agent-1
helper_auth_token: brz_helper_agent_yaml
"#,
        )
        .expect("parse yaml");
        let secrets: serde_norway::Value = serde_norway::from_str(
            r#"
auth_token: brz_full_agent
helper_auth_token: brz_helper_secret
"#,
        )
        .expect("parse secrets");

        assert_eq!(
            helper_token_from_config(&yaml, Some(&secrets)).as_deref(),
            Some("brz_helper_secret")
        );
    }

    #[test]
    fn request_url_allows_same_origin_and_base_path() {
        assert!(request_url_allowed(
            "https://api.example.test/rmm",
            "https://api.example.test/rmm/api/v1/helper/chat"
        )
        .is_ok());

        assert!(request_url_allowed(
            "https://api.example.test:8443/",
            "https://api.example.test:8443/api/v1/helper/chat"
        )
        .is_ok());

        assert!(request_url_allowed(
            "http://localhost:3001/",
            "http://localhost:3001/api/v1/helper/chat"
        )
        .is_ok());

        assert!(request_url_allowed(
            "https://API.example.test/",
            "https://api.EXAMPLE.test/api/v1/helper/chat"
        )
        .is_ok());
    }

    #[test]
    fn request_url_rejects_sibling_domains_and_scheme_mismatch() {
        assert!(request_url_allowed(
            "https://api.example.test",
            "https://api.example.test.evil.invalid/api/v1/helper/chat"
        )
        .is_err());

        assert!(request_url_allowed(
            "https://api.example.test",
            "http://api.example.test/api/v1/helper/chat"
        )
        .is_err());

        assert!(request_url_allowed(
            "https://api.example.test:8443",
            "https://api.example.test/api/v1/helper/chat"
        )
        .is_err());
    }

    #[test]
    fn request_url_rejects_userinfo_and_base_path_escape() {
        assert!(request_url_allowed(
            "https://api.example.test",
            "https://user:pass@api.example.test/api/v1/helper/chat"
        )
        .is_err());

        assert!(request_url_allowed(
            "https://api.example.test/rmm",
            "https://api.example.test/rmmx/api/v1/helper/chat"
        )
        .is_err());

        assert!(request_url_allowed(
            "https://api.example.test/rmm/",
            "https://api.example.test/rmmx/api/v1/helper/chat"
        )
        .is_err());

        assert!(request_url_allowed(
            "https://api.example.test/rmm",
            "https://api.example.test/rmm/%2e%2e/api/v1/helper/chat"
        )
        .is_err());
    }

    #[test]
    fn request_url_rejects_unsupported_base_scheme() {
        assert!(request_url_allowed(
            "file:///tmp/breeze.sock",
            "file:///tmp/breeze.sock/api/v1/helper/chat"
        )
        .is_err());
    }

    #[test]
    fn portal_url_allows_breeze_and_same_https_api_origin() {
        assert_eq!(
            validate_portal_open_url("https://app.breezermm.com/devices", None).as_deref(),
            Ok("https://app.breezermm.com/devices")
        );

        assert_eq!(
            validate_portal_open_url(
                "https://console.example.test/devices",
                Some("https://console.example.test/api")
            )
            .as_deref(),
            Ok("https://console.example.test/devices")
        );

        assert!(validate_portal_open_url("https://tenant.2breeze.app", None).is_ok());
    }

    #[test]
    fn portal_url_rejects_unapproved_schemes_hosts_and_userinfo() {
        assert!(validate_portal_open_url("http://app.breezermm.com", None).is_err());
        assert!(validate_portal_open_url("javascript:alert(1)", None).is_err());
        assert!(validate_portal_open_url("https://breezermm.com.evil.test", None).is_err());
        assert!(validate_portal_open_url("https://user:pass@app.breezermm.com", None).is_err());
        assert!(validate_portal_open_url(
            "https://evil.example.test",
            Some("https://console.example.test")
        )
        .is_err());
        assert!(validate_portal_open_url(
            "https://console.example.test",
            Some("http://console.example.test")
        )
        .is_err());
    }
}
