use std::sync::Arc;
use tokio::sync::RwLock;

/// In-memory, updatable helper token. Never persisted to disk.
/// Cloneable handle: all clones share the same underlying cell.
#[derive(Clone, Default)]
pub struct HelperToken {
    inner: Arc<RwLock<Option<String>>>,
}

impl std::fmt::Debug for HelperToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print the token value. A manual impl also makes a future
        // #[derive(Debug)] a compile error rather than a silent secret leak.
        f.write_str("HelperToken(***)")
    }
}

impl HelperToken {
    pub fn new() -> Self {
        Self::default()
    }

    /// Replace the stored token.
    pub async fn set(&self, token: String) {
        *self.inner.write().await = Some(token);
    }

    /// Return a copy of the current token, or None if not yet received.
    pub async fn get(&self) -> Option<String> {
        self.inner.read().await.clone()
    }
}

// ---------------------------------------------------------------------------
// Per-person credential (W04, #13240)
// ---------------------------------------------------------------------------

/// The error `helper_fetch` returns for a personal route when no per-person
/// credential is held. No request is sent.
pub const PRINCIPAL_UNAVAILABLE: &str = "principal_unavailable";

/// Which credential a request carries. Chosen from the URL path only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialKind {
    /// The device credential (`HelperToken` / the agent config file).
    Device,
    /// The signed-in person's own credential (`PrincipalToken`).
    Principal,
}

/// The personal route prefixes, relative to the configured API base: the
/// API's personal routes (`/chat/*`, `/screenshots`) and the requests routes
/// (W05). A path is personal when it equals a prefix or continues it with `/`.
const PERSONAL_ROUTE_PREFIXES: [&str; 3] = [
    "/api/v1/helper/chat",
    "/api/v1/helper/screenshots",
    "/api/v1/helper/requests",
];

/// Pick the credential for a request path (the path after the configured API
/// base, without the query). Personal routes carry the per-person credential
/// and nothing else; every other path carries the device credential.
///
/// The path is compared the way a server router may read it: percent-decoded,
/// lowercased, backslashes as slashes, repeated slashes collapsed. A path that
/// does not decode is treated as personal, so it never carries the device
/// credential.
pub fn credential_for_path(path: &str) -> CredentialKind {
    let Some(normalized) = normalize_route_path(path) else {
        return CredentialKind::Principal;
    };
    let personal = PERSONAL_ROUTE_PREFIXES.iter().any(|prefix| {
        normalized == *prefix
            || normalized
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/'))
    });
    if personal {
        CredentialKind::Principal
    } else {
        CredentialKind::Device
    }
}

fn normalize_route_path(path: &str) -> Option<String> {
    let bytes = path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            decoded.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    let decoded = String::from_utf8(decoded).ok()?;
    let mut out = String::with_capacity(decoded.len());
    for ch in decoded.chars() {
        let ch = if ch == '\\' { '/' } else { ch };
        if ch == '/' && out.ends_with('/') {
            continue;
        }
        out.extend(ch.to_lowercase());
    }
    Some(out)
}

/// What the main window may know about the per-person credential: whether
/// one is held, and the account name the agent resolved. Never the value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PrincipalStatus {
    Ready,
    Unavailable,
    NotSupported,
}

/// The `principal_state` command's answer and the `principal-updated` event.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct PrincipalState {
    pub status: PrincipalStatus,
    pub display_name: Option<String>,
}

/// The secret and what came with it. The value is zeroed when dropped.
struct HeldCredential {
    token: String,
    expires_at_ms: i64,
    display_name: String,
}

impl Drop for HeldCredential {
    fn drop(&mut self) {
        let mut bytes = std::mem::take(&mut self.token).into_bytes();
        bytes.fill(0);
        std::hint::black_box(&bytes);
    }
}

#[derive(Default)]
struct PrincipalInner {
    held: Option<HeldCredential>,
    /// The agent has sent a `helper_principal_token` frame in this run.
    delivered: bool,
    /// The server answered a personal route with `principal_required`.
    required: bool,
}

/// The per-person Assist credential, in memory only: never persisted, never
/// logged, never returned to the webview. Cloneable handle: all clones share
/// the same cell.
#[derive(Clone, Default)]
pub struct PrincipalToken {
    inner: Arc<std::sync::Mutex<PrincipalInner>>,
}

impl std::fmt::Debug for PrincipalToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print the value (see HelperToken).
        f.write_str("PrincipalToken(***)")
    }
}

fn unix_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl PrincipalToken {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, PrincipalInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Apply a `helper_principal_token` frame. An empty token, or an expiry
    /// (agent local clock, RFC 3339) that does not parse or has passed,
    /// leaves nothing held.
    pub fn set(&self, token: String, expires_at: &str, display_name: String) {
        let expires_at_ms = crate::timestamp::parse_rfc3339_millis(expires_at);
        let held = match expires_at_ms {
            Some(ms) if !token.is_empty() && ms > unix_now_ms() => Some(HeldCredential {
                token,
                expires_at_ms: ms,
                display_name,
            }),
            _ => {
                let _ = HeldCredential { token, expires_at_ms: 0, display_name };
                None
            }
        };
        let previous = {
            let mut inner = self.lock();
            inner.delivered = true;
            std::mem::replace(&mut inner.held, held)
        };
        drop(previous);
    }

    /// Drop the held credential (IPC disconnect, exit).
    pub fn clear(&self) {
        let previous = self.lock().held.take();
        drop(previous);
    }

    /// The server refused a device credential on a personal route: from now
    /// on personal routes send nothing until the agent delivers a credential.
    pub fn note_principal_required(&self) {
        let previous = {
            let mut inner = self.lock();
            inner.required = true;
            inner.held.take()
        };
        drop(previous);
    }

    // Test probes. Production code reads the value only through
    // `select_credential`.
    #[cfg(test)]
    fn get(&self) -> Option<String> {
        self.get_at(unix_now_ms())
    }

    #[cfg(test)]
    fn get_at(&self, now_ms: i64) -> Option<String> {
        let mut inner = self.lock();
        match &inner.held {
            Some(held) if held.expires_at_ms > now_ms => Some(held.token.clone()),
            Some(_) => {
                inner.held = None;
                None
            }
            None => None,
        }
    }

    pub fn state(&self) -> PrincipalState {
        self.state_at(unix_now_ms())
    }

    fn state_at(&self, now_ms: i64) -> PrincipalState {
        let mut inner = self.lock();
        if inner.held.as_ref().is_some_and(|h| h.expires_at_ms <= now_ms) {
            inner.held = None;
        }
        if let Some(held) = &inner.held {
            return PrincipalState {
                status: PrincipalStatus::Ready,
                display_name: Some(held.display_name.clone()).filter(|n| !n.is_empty()),
            };
        }
        PrincipalState {
            status: if inner.delivered || inner.required {
                PrincipalStatus::Unavailable
            } else {
                PrincipalStatus::NotSupported
            },
            display_name: None,
        }
    }
}

/// The bearer a request carries, picked by [`credential_for_path`].
///
/// - Device route: the device credential only.
/// - Personal route with a held per-person credential: that credential only.
/// - Personal route without one, once this run speaks the per-person exchange
///   (the agent delivered a credential or the server asked for one):
///   `Err(PRINCIPAL_UNAVAILABLE)`; the caller sends nothing.
/// - Personal route on a run that never spoke it (an older agent or server):
///   the device credential.
pub fn select_credential(
    kind: CredentialKind,
    principal: &PrincipalToken,
    device: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    if kind == CredentialKind::Device {
        return device();
    }
    // One lock for the whole decision, so a frame arriving in between
    // cannot turn "no credential" into "use the device credential".
    let decision = {
        let now_ms = unix_now_ms();
        let mut inner = principal.lock();
        match &inner.held {
            Some(held) if held.expires_at_ms > now_ms => Ok(Some(held.token.clone())),
            _ => {
                inner.held = None;
                if inner.delivered || inner.required {
                    Err(PRINCIPAL_UNAVAILABLE.to_string())
                } else {
                    Ok(None)
                }
            }
        }
    };
    match decision? {
        Some(token) => Ok(token),
        None => device(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // --- per-person credential (W04) ---

    fn future_rfc3339() -> String {
        "2999-01-01T00:00:00Z".to_string()
    }

    #[test]
    fn credential_for_path_table() {
        use CredentialKind::*;
        for (path, want) in [
            ("/api/v1/helper/chat/sessions", Principal),
            ("/api/v1/helper/chat/sessions/abc/messages", Principal),
            ("/api/v1/helper/chat", Principal),
            ("/api/v1/helper/screenshots", Principal),
            ("/api/v1/helper/requests", Principal),
            ("/api/v1/helper/requests/r1/replies", Principal),
            ("/api/v1/helper/config", Device),
            ("/api/v1/helper/device-info", Device),
            ("/api/v1/workspace/helper/search", Device),
            ("/api/v1/helper/chatter", Device),
            ("/api/v1/helper/screenshotsx", Device),
            // Spellings a router may read as a personal route.
            ("/api/v1/helper/%63hat/sessions", Principal),
            ("/api/v1/helper/CHAT/sessions", Principal),
            ("/api/v1//helper//chat/sessions", Principal),
            ("/api/v1/helper/chat/", Principal),
            ("/api/v1/helper/Screenshots", Principal),
            // Undecodable paths never carry the device credential.
            ("/api/v1/helper/%zz", Principal),
            ("/api/v1/helper/%c3", Principal),
        ] {
            assert_eq!(credential_for_path(path), want, "{path}");
        }
    }

    #[test]
    fn principal_starts_not_supported_and_empty() {
        let p = PrincipalToken::new();
        assert_eq!(p.get(), None);
        assert_eq!(p.state().status, PrincipalStatus::NotSupported);
    }

    #[test]
    fn principal_set_get_and_display_name() {
        let p = PrincipalToken::new();
        p.set("brz_p_one".into(), &future_rfc3339(), "Dana".into());
        assert_eq!(p.get().as_deref(), Some("brz_p_one"));
        assert_eq!(
            p.state(),
            PrincipalState { status: PrincipalStatus::Ready, display_name: Some("Dana".into()) }
        );
    }

    #[test]
    fn empty_token_frame_clears_the_credential() {
        let p = PrincipalToken::new();
        p.set("brz_p_one".into(), &future_rfc3339(), "Dana".into());
        p.set(String::new(), "", String::new());
        assert_eq!(p.get(), None);
        assert_eq!(p.state().status, PrincipalStatus::Unavailable);
    }

    #[test]
    fn principal_clear_drops_and_stays_unavailable() {
        let p = PrincipalToken::new();
        p.set("brz_p_one".into(), &future_rfc3339(), "Dana".into());
        p.clear();
        assert_eq!(p.get(), None);
        assert_eq!(p.state().status, PrincipalStatus::Unavailable);
    }

    #[test]
    fn expired_principal_token_is_not_sent() {
        let p = PrincipalToken::new();
        p.set("brz_p_old".into(), "2000-01-01T00:00:00Z", "Dana".into());
        assert_eq!(p.get(), None, "an already-expired credential is never held");
        p.set("brz_p_one".into(), "2030-01-01T00:00:00Z", "Dana".into());
        let expiry = crate::timestamp::parse_rfc3339_millis("2030-01-01T00:00:00Z").unwrap();
        assert_eq!(p.get_at(expiry - 1).as_deref(), Some("brz_p_one"));
        assert_eq!(p.get_at(expiry), None);
        assert_eq!(p.state_at(expiry).status, PrincipalStatus::Unavailable);
        let dev = select_credential(CredentialKind::Principal, &p, || Ok("brz_device".into()));
        assert_eq!(dev, Err(PRINCIPAL_UNAVAILABLE.to_string()));
    }

    #[test]
    fn unparseable_expiry_holds_nothing() {
        let p = PrincipalToken::new();
        p.set("brz_p_one".into(), "tomorrow", "Dana".into());
        assert_eq!(p.get(), None);
        assert_eq!(p.state().status, PrincipalStatus::Unavailable);
    }

    #[test]
    fn select_credential_never_mixes_credentials() {
        let device = || Ok::<_, String>("brz_device".to_string());
        let p = PrincipalToken::new();
        // A run that never spoke the exchange keeps today's behaviour.
        assert_eq!(select_credential(CredentialKind::Principal, &p, device).as_deref(), Ok("brz_device"));
        assert_eq!(select_credential(CredentialKind::Device, &p, device).as_deref(), Ok("brz_device"));
        p.set("brz_p_one".into(), &future_rfc3339(), "Dana".into());
        assert_eq!(select_credential(CredentialKind::Principal, &p, device).as_deref(), Ok("brz_p_one"));
        // A device route never carries the per-person credential.
        assert_eq!(select_credential(CredentialKind::Device, &p, device).as_deref(), Ok("brz_device"));
        p.clear();
        let mut asked = false;
        let r = select_credential(CredentialKind::Principal, &p, || {
            asked = true;
            Ok("brz_device".into())
        });
        assert_eq!(r, Err(PRINCIPAL_UNAVAILABLE.to_string()));
        assert!(!asked, "the device credential must not even be read for a personal route");
    }

    #[test]
    fn principal_required_switches_personal_routes_off_the_device_credential() {
        let p = PrincipalToken::new();
        p.note_principal_required();
        assert_eq!(p.state().status, PrincipalStatus::Unavailable);
        let r = select_credential(CredentialKind::Principal, &p, || Ok("brz_device".into()));
        assert_eq!(r, Err(PRINCIPAL_UNAVAILABLE.to_string()));
    }

    #[test]
    fn principal_debug_and_state_never_carry_the_value() {
        let p = PrincipalToken::new();
        p.set("brz_p_super_secret".into(), &future_rfc3339(), "Dana".into());
        assert!(!format!("{:?}", p).contains("brz_p_super_secret"));
        let json = serde_json::to_string(&p.state()).unwrap();
        assert!(!json.contains("brz_p_super_secret"), "{json}");
        assert_eq!(json, r#"{"status":"ready","display_name":"Dana"}"#);
    }

    #[test]
    fn principal_token_is_never_written_to_disk() {
        // Source scan: this module holds the per-person credential. It must
        // not touch the filesystem, print, or make the cell (de)serializable.
        let src = include_str!("token.rs");
        let code = &src[..src.find("#[cfg(test)]").expect("test module")];
        for banned in [
            "std::fs", "fs::", "File::", "OpenOptions", "println!", "eprintln!", "print!",
            "log::", "tracing::", "Deserialize",
        ] {
            assert!(!code.contains(banned), "token.rs must not use {banned:?}");
        }
        let cell = &code[code.find("pub struct PrincipalToken").expect("cell")
            .saturating_sub(80)..code.find("pub struct PrincipalToken").unwrap()];
        assert!(!cell.contains("Serialize"), "PrincipalToken must not be Serialize");
    }

    #[tokio::test]
    async fn set_and_get() {
        let cell = HelperToken::new();
        assert_eq!(cell.get().await, None);
        cell.set("brz_a".into()).await;
        assert_eq!(cell.get().await.as_deref(), Some("brz_a"));
        cell.set("brz_b".into()).await;
        assert_eq!(cell.get().await.as_deref(), Some("brz_b"));
    }

    #[tokio::test]
    async fn debug_redacts_token_value() {
        let cell = HelperToken::new();
        cell.set("brz_super_secret".into()).await;
        let dbg = format!("{:?}", cell);
        assert!(dbg.contains("***"), "expected redaction marker, got {dbg}");
        assert!(
            !dbg.contains("brz_super_secret"),
            "Debug leaked the token value: {dbg}"
        );
    }
}
