//! Breeze servers this viewer may connect to, kept per OS user on this
//! computer.
//!
//! A `breeze://` link names the server it connects to (`api=`). The first time
//! a link names a server this computer has not connected to before, the viewer
//! asks the user before it opens a session window. Until the user agrees,
//! nothing is sent to that server: no window exists to send it.
//!
//! The list lives in the app-data folder as plain text with a fixed first line.
//! The store plugin the page can reach writes only JSON objects, so it cannot
//! produce a file this module reads; a file it overwrote reads as empty and the
//! user is asked again.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use url::Url;

/// File name inside the app-data folder.
pub const FILE_NAME: &str = "known-servers.txt";

/// First line of the file. A file without it holds no servers.
const HEADER: &str = "# Breeze Viewer known servers v1";

/// Entries read from one file at most; the rest are ignored.
const MAX_ENTRIES: usize = 1000;

/// The prompt shows the origin on lines of at most this many characters, so a
/// long name cannot run off the edge of a dialog that does not wrap it.
const ORIGIN_LINE_CHARS: usize = 48;

/// DNS limits: a name of at most 253 characters, labels of at most 63.
const MAX_HOST_CHARS: usize = 253;
const MAX_LABEL_CHARS: usize = 63;

/// A server origin (`scheme://host[:port]`), normalized: lower-case ASCII host
/// (international names in their `xn--` form), default port left out.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct ServerOrigin(String);

impl ServerOrigin {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

fn is_localhost(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "::1" | "[::1]"
    )
}

/// The origin of a link's `api=` value, or why it is refused.
///
/// `https` only, except `http` for localhost development servers. A URL that
/// carries a user name or password is refused.
pub fn api_origin(raw: &str) -> Result<ServerOrigin, String> {
    let api = Url::parse(raw).map_err(|_| "api parameter is not a valid URL".to_string())?;
    if !api.username().is_empty() || api.password().is_some() {
        return Err("api parameter must not carry a user name or password".to_string());
    }
    let host = api
        .host_str()
        .ok_or_else(|| "api parameter has no host".to_string())?;
    if let Some(domain) = api.domain() {
        let name = domain.strip_suffix('.').unwrap_or(domain);
        if name.len() > MAX_HOST_CHARS || name.split('.').any(|l| l.len() > MAX_LABEL_CHARS) {
            return Err("api parameter host name is too long".to_string());
        }
    }
    match api.scheme() {
        "https" => {}
        "http" if is_localhost(host) => {}
        _ => {
            return Err(
                "api parameter must use https, except localhost development URLs".to_string(),
            )
        }
    }
    match api.origin() {
        origin @ url::Origin::Tuple(..) => Ok(ServerOrigin(origin.ascii_serialization())),
        url::Origin::Opaque(_) => Err("api parameter has no origin".to_string()),
    }
}

/// Origins listed in a file's text. Lines that do not hold a normalized origin
/// are skipped; a text without the header line holds none.
pub fn parse_list(text: &str) -> BTreeSet<ServerOrigin> {
    let mut lines = text.lines();
    if lines.next() != Some(HEADER) {
        return BTreeSet::new();
    }
    lines
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .take(MAX_ENTRIES)
        // Only a line that is already a normalized origin counts.
        .filter_map(|line| api_origin(line).ok().filter(|o| o.as_str() == line))
        .collect()
}

/// The file text for `origins`.
pub fn render_list(origins: &BTreeSet<ServerOrigin>) -> String {
    let mut text = String::from(HEADER);
    text.push('\n');
    for origin in origins {
        text.push_str(origin.as_str());
        text.push('\n');
    }
    text
}

/// The prompt's title and message for a first connection to `origin`.
pub fn prompt_text(origin: &ServerOrigin) -> (String, String) {
    // ASCII by construction, so byte chunks are whole characters.
    let shown: Vec<String> = origin
        .as_str()
        .as_bytes()
        .chunks(ORIGIN_LINE_CHARS)
        .map(|chunk| format!("    {}", String::from_utf8_lossy(chunk)))
        .collect();
    (
        "Connect to a new Breeze server?".to_string(),
        format!(
            "This is the first connection from this computer to this server:\n\n\
             {}\n\n\
             Connect only if this is your Breeze address and you just started this \
             session from your Breeze console. Otherwise choose Cancel.",
            shown.join("\n")
        ),
    )
}

fn lock<'a, T>(mutex: &'a Mutex<T>) -> MutexGuard<'a, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The known-server list: the file, plus servers allowed during this run (so an
/// allowed connection still goes ahead when the file cannot be written).
pub struct KnownServers {
    path: Option<PathBuf>,
    this_run: Mutex<BTreeSet<ServerOrigin>>,
}

impl KnownServers {
    /// `path` is `None` when the app-data folder is unknown: nothing is read or
    /// written, and every server is asked about once per run.
    pub fn new(path: Option<PathBuf>) -> Self {
        Self {
            path,
            this_run: Mutex::new(BTreeSet::new()),
        }
    }

    pub fn contains(&self, origin: &ServerOrigin) -> bool {
        let this_run = lock(&self.this_run);
        this_run.contains(origin) || self.read_file().contains(origin)
    }

    /// Adds `origin` for this run, then to the file. `Err` only says the file
    /// was not written; the origin is known for this run either way.
    pub fn remember(&self, origin: &ServerOrigin) -> Result<(), String> {
        let mut this_run = lock(&self.this_run);
        this_run.insert(origin.clone());
        let Some(path) = &self.path else {
            return Err("no app-data folder to keep the server list in".to_string());
        };
        let mut all = self.read_file();
        all.insert(origin.clone());
        write_private(path, &render_list(&all))
    }

    fn read_file(&self) -> BTreeSet<ServerOrigin> {
        match &self.path {
            Some(path) => std::fs::read_to_string(path)
                .map(|text| parse_list(&text))
                .unwrap_or_default(),
            None => BTreeSet::new(),
        }
    }
}

/// Replaces `path` with `text` through a temporary file, readable by the
/// owner only on Unix (the app-data folder is already per user on Windows).
fn write_private(path: &std::path::Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    let dir = path
        .parent()
        .ok_or_else(|| format!("{} has no parent folder", path.display()))?;
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let tmp = path.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options
        .open(&tmp)
        .and_then(|mut file| {
            file.write_all(text.as_bytes())?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&tmp, path));
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("cannot write {}: {e}", path.display()));
    }
    Ok(())
}

/// What [`FirstUseGate::admit`] did with a link.
#[derive(Debug, PartialEq, Eq)]
pub enum Admission {
    /// The server is known; `proceed` has run.
    Known,
    /// The user is being asked; `proceed` runs only if they allow it.
    AskingUser,
    /// Another first-connection question is open; the link was dropped.
    AlreadyAsking,
}

/// The user's answer to a first-connection question. `give(true)` only for an
/// explicit Allow. Dropped without an answer, it counts as Cancel, so a prompt
/// that fails or panics never leaves the gate stuck or the link connected.
pub struct Answer {
    inner: Option<Box<dyn FnOnce(bool) + Send>>,
}

impl Answer {
    fn new(f: impl FnOnce(bool) + Send + 'static) -> Self {
        Self {
            inner: Some(Box::new(f)),
        }
    }

    pub fn give(mut self, allowed: bool) {
        if let Some(f) = self.inner.take() {
            f(allowed);
        }
    }
}

impl Drop for Answer {
    fn drop(&mut self) {
        if let Some(f) = self.inner.take() {
            f(false);
        }
    }
}

/// Holds at most one first-connection question open at a time.
#[derive(Default)]
pub struct FirstUseGate {
    asking: Mutex<bool>,
}

impl FirstUseGate {
    /// Runs `proceed` now for a known server. For an unknown one, hands `ask`
    /// the origin and an [`Answer`]; Allow remembers the server and then runs
    /// `proceed`, anything else runs `declined` and stores nothing.
    pub fn admit<Ask, Proceed, Declined>(
        self: &Arc<Self>,
        servers: &Arc<KnownServers>,
        origin: ServerOrigin,
        ask: Ask,
        proceed: Proceed,
        declined: Declined,
    ) -> Admission
    where
        Ask: FnOnce(ServerOrigin, Answer),
        Proceed: FnOnce() + Send + 'static,
        Declined: FnOnce() + Send + 'static,
    {
        if servers.contains(&origin) {
            proceed();
            return Admission::Known;
        }
        {
            let mut asking = lock(&self.asking);
            if *asking {
                return Admission::AlreadyAsking;
            }
            *asking = true;
        }
        let gate = Arc::clone(self);
        let servers = Arc::clone(servers);
        let asked_for = origin.clone();
        let answer = Answer::new(move |allowed| {
            *lock(&gate.asking) = false;
            if !allowed {
                declined();
                return;
            }
            if let Err(err) = servers.remember(&asked_for) {
                // The user allowed this connection; it goes ahead, and they
                // are asked again next run.
                eprintln!("Could not save the known-server list: {err}");
            }
            proceed();
        });
        ask(origin, answer);
        Admission::AskingUser
    }

    /// True while a first-connection question is open.
    pub fn is_asking(&self) -> bool {
        *lock(&self.asking)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn origin(raw: &str) -> ServerOrigin {
        api_origin(raw).unwrap_or_else(|e| panic!("{raw:?} refused: {e}"))
    }

    fn temp_file() -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        static N: AtomicUsize = AtomicUsize::new(0);
        let n = N.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir()
            .join(format!("breeze-viewer-known-{}-{nanos}-{n}", std::process::id()))
            .join(FILE_NAME)
    }

    #[test]
    fn api_origin_matches_the_shared_cases() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../src/lib/apiOriginCases.json")).unwrap();
        let cases = fixture["cases"].as_array().unwrap();
        assert!(cases.len() >= 20);
        for case in cases {
            let api = case["api"].as_str().unwrap();
            match case["origin"].as_str() {
                Some(expected) => assert_eq!(
                    api_origin(api).map(|o| o.0),
                    Ok(expected.to_string()),
                    "api={api:?}"
                ),
                None => assert!(api_origin(api).is_err(), "api={api:?} should be refused"),
            }
        }
    }

    #[test]
    fn host_case_and_default_port_do_not_make_a_new_server() {
        assert_eq!(
            origin("https://Breeze.Example.com:443/api"),
            origin("https://breeze.example.com")
        );
        assert_ne!(
            origin("https://breeze.example.com:8443"),
            origin("https://breeze.example.com")
        );
    }

    #[test]
    fn a_longer_host_is_not_the_same_server() {
        let known = origin("https://example.com");
        for other in [
            "https://example.com.evil.test",
            "https://evil-example.com",
            "https://sub.example.com",
            "https://example.co",
        ] {
            assert_ne!(origin(other), known, "{other}");
        }
    }

    #[test]
    fn user_names_and_passwords_are_refused() {
        for raw in [
            "https://user@breeze.example.com",
            "https://user:pass@breeze.example.com",
            "https://breeze.example.com@other.example",
        ] {
            assert!(api_origin(raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn plain_http_is_for_localhost_only() {
        assert!(api_origin("http://localhost:3001").is_ok());
        assert!(api_origin("http://127.0.0.1").is_ok());
        assert!(api_origin("http://breeze.example.com").is_err());
        assert!(api_origin("http://192.168.1.10").is_err());
    }

    #[test]
    fn international_names_are_shown_in_ascii() {
        let o = origin("https://bücher.example");
        assert_eq!(o.as_str(), "https://xn--bcher-kva.example");
        let (_, message) = prompt_text(&o);
        assert!(message.contains("https://xn--bcher-kva.example"));
        assert!(message.is_ascii());
    }

    #[test]
    fn hosts_longer_than_dns_allows_are_refused() {
        assert!(api_origin(&format!("https://{}.example", "a".repeat(63))).is_ok());
        assert!(api_origin(&format!("https://{}.example", "a".repeat(64))).is_err());
        let too_long = format!("https://{}.example", vec!["b".repeat(60); 5].join("."));
        assert!(api_origin(&too_long).is_err());
    }

    #[test]
    fn a_long_origin_is_shown_on_short_lines() {
        let host = format!("breeze.example.com-{}.test", "x".repeat(40));
        let host = format!("{host}.{}", "y".repeat(60));
        let o = origin(&format!("https://{host}"));
        let (_, message) = prompt_text(&o);
        let shown_lines: Vec<&str> =
            message.lines().filter(|line| line.starts_with("    ")).collect();
        assert!(shown_lines.len() > 1, "{message}");
        assert!(shown_lines.iter().all(|line| line.len() <= 4 + ORIGIN_LINE_CHARS));
        let shown: String = shown_lines.iter().map(|line| line.trim()).collect();
        assert_eq!(shown, o.as_str());
    }

    #[test]
    fn prompt_names_the_full_origin_and_says_it_is_the_first_connection() {
        let o = origin("https://breeze.example.com:8443/api/v1");
        let (title, message) = prompt_text(&o);
        assert!(!title.is_empty());
        assert!(message.contains("https://breeze.example.com:8443"));
        assert!(message.to_lowercase().contains("first"));
        assert!(message.contains("this computer"));
    }

    #[test]
    fn list_round_trips_and_skips_junk() {
        let mut set = BTreeSet::new();
        set.insert(origin("https://a.example"));
        set.insert(origin("http://localhost:3001"));
        let text = render_list(&set);
        assert!(text.starts_with(HEADER));
        assert_eq!(parse_list(&text), set);

        let junk = format!(
            "{HEADER}\nhttps://a.example\nHTTPS://B.EXAMPLE\nhttps://c.example/path\nhttps://u@d.example\nhttp://e.example\nnot a url\n\n# note\n"
        );
        let parsed: Vec<String> = parse_list(&junk).into_iter().map(|o| o.0).collect();
        assert_eq!(parsed, vec!["https://a.example".to_string()]);
    }

    #[test]
    fn text_without_the_header_holds_no_servers() {
        assert!(parse_list("").is_empty());
        assert!(parse_list("https://a.example\n").is_empty());
        // What the store plugin would write.
        assert!(parse_list("{\n  \"https://a.example\": true\n}").is_empty());
        assert!(parse_list(&format!(" {HEADER}\nhttps://a.example\n")).is_empty());
    }

    #[test]
    fn remembered_servers_persist_across_instances() {
        let path = temp_file();
        let first = KnownServers::new(Some(path.clone()));
        let o = origin("https://breeze.example.com");
        assert!(!first.contains(&o));
        first.remember(&o).unwrap();
        assert!(first.contains(&o));

        let second = KnownServers::new(Some(path.clone()));
        assert!(second.contains(&o));
        assert!(!second.contains(&origin("https://breeze.example.com.evil.test")));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn list_file_is_private_to_the_user() {
        use std::os::unix::fs::PermissionsExt;
        let path = temp_file();
        KnownServers::new(Some(path.clone()))
            .remember(&origin("https://breeze.example.com"))
            .unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "mode {mode:o}");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn unwritable_file_still_allows_this_run() {
        let o = origin("https://breeze.example.com");
        let nowhere = KnownServers::new(None);
        assert!(!nowhere.contains(&o));
        let _ = nowhere.remember(&o);
        assert!(nowhere.contains(&o));
    }

    struct Probe {
        asked: AtomicUsize,
        proceeded: Arc<AtomicUsize>,
        declined: Arc<AtomicUsize>,
    }

    impl Probe {
        fn new() -> Self {
            Self {
                asked: AtomicUsize::new(0),
                proceeded: Arc::new(AtomicUsize::new(0)),
                declined: Arc::new(AtomicUsize::new(0)),
            }
        }
        fn proceed(&self) -> impl FnOnce() + Send + 'static {
            let n = self.proceeded.clone();
            move || {
                n.fetch_add(1, Ordering::SeqCst);
            }
        }
        fn decline(&self) -> impl FnOnce() + Send + 'static {
            let n = self.declined.clone();
            move || {
                n.fetch_add(1, Ordering::SeqCst);
            }
        }
        fn counts(&self) -> (usize, usize, usize) {
            (
                self.asked.load(Ordering::SeqCst),
                self.proceeded.load(Ordering::SeqCst),
                self.declined.load(Ordering::SeqCst),
            )
        }
    }

    #[test]
    fn known_server_connects_without_asking() {
        let path = temp_file();
        let servers = Arc::new(KnownServers::new(Some(path.clone())));
        let o = origin("https://breeze.example.com");
        servers.remember(&o).unwrap();
        let gate = Arc::new(FirstUseGate::default());
        let probe = Probe::new();
        let result = gate.admit(
            &servers,
            o,
            |_, _| {
                probe.asked.fetch_add(1, Ordering::SeqCst);
            },
            probe.proceed(),
            probe.decline(),
        );
        assert_eq!(result, Admission::Known);
        assert_eq!(probe.counts(), (1 - 1, 1, 0));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// `proceed` stands for opening the session window, the only thing that
    /// talks to the server. It must not run before the user answers.
    #[test]
    fn unknown_server_does_nothing_until_the_user_answers() {
        let path = temp_file();
        let servers = Arc::new(KnownServers::new(Some(path.clone())));
        let gate = Arc::new(FirstUseGate::default());
        let probe = Probe::new();
        let held: Mutex<Option<(ServerOrigin, Answer)>> = Mutex::new(None);
        let result = gate.admit(
            &servers,
            origin("https://breeze.example.com"),
            |o, answer| {
                probe.asked.fetch_add(1, Ordering::SeqCst);
                *held.lock().unwrap() = Some((o, answer));
            },
            probe.proceed(),
            probe.decline(),
        );
        assert_eq!(result, Admission::AskingUser);
        assert_eq!(probe.counts(), (1, 0, 0));
        assert!(!path.exists());
        let (asked_for, answer) = held.lock().unwrap().take().unwrap();
        assert_eq!(asked_for.as_str(), "https://breeze.example.com");

        answer.give(true);
        assert_eq!(probe.counts(), (1, 1, 0));
        assert!(servers.contains(&asked_for));
        assert!(KnownServers::new(Some(path.clone())).contains(&asked_for));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn cancel_stores_nothing_and_does_not_connect() {
        let path = temp_file();
        let servers = Arc::new(KnownServers::new(Some(path.clone())));
        let gate = Arc::new(FirstUseGate::default());
        let probe = Probe::new();
        let o = origin("https://breeze.example.com");
        gate.admit(
            &servers,
            o.clone(),
            |_, answer| {
                probe.asked.fetch_add(1, Ordering::SeqCst);
                answer.give(false);
            },
            probe.proceed(),
            probe.decline(),
        );
        assert_eq!(probe.counts(), (1, 0, 1));
        assert!(!servers.contains(&o));
        assert!(!path.exists());

        // Asked again next time, not remembered as refused either.
        let again = Probe::new();
        let result = gate.admit(
            &servers,
            o,
            |_, answer| {
                again.asked.fetch_add(1, Ordering::SeqCst);
                answer.give(false);
            },
            again.proceed(),
            again.decline(),
        );
        assert_eq!(result, Admission::AskingUser);
        assert_eq!(again.counts(), (1, 0, 1));
    }

    #[test]
    fn only_one_question_is_open_at_a_time() {
        let servers = Arc::new(KnownServers::new(None));
        let gate = Arc::new(FirstUseGate::default());
        let first = Probe::new();
        let held: Mutex<Option<Answer>> = Mutex::new(None);
        gate.admit(
            &servers,
            origin("https://a.example"),
            |_, answer| *held.lock().unwrap() = Some(answer),
            first.proceed(),
            first.decline(),
        );

        let second = Probe::new();
        let result = gate.admit(
            &servers,
            origin("https://b.example"),
            |_, _| {
                second.asked.fetch_add(1, Ordering::SeqCst);
            },
            second.proceed(),
            second.decline(),
        );
        assert_eq!(result, Admission::AlreadyAsking);
        assert_eq!(second.counts(), (0, 0, 0));
        assert!(!servers.contains(&origin("https://b.example")));

        // Once answered, the next unknown server is asked about.
        held.lock().unwrap().take().unwrap().give(false);
        let third = Probe::new();
        let result = gate.admit(
            &servers,
            origin("https://b.example"),
            |_, answer| {
                third.asked.fetch_add(1, Ordering::SeqCst);
                answer.give(false);
            },
            third.proceed(),
            third.decline(),
        );
        assert_eq!(result, Admission::AskingUser);
        assert_eq!(third.counts(), (1, 0, 1));
    }

    #[test]
    fn a_known_server_connects_while_another_question_is_open() {
        let servers = Arc::new(KnownServers::new(None));
        let known = origin("https://known.example");
        let _ = servers.remember(&known);
        let gate = Arc::new(FirstUseGate::default());
        let held: Mutex<Option<Answer>> = Mutex::new(None);
        let first = Probe::new();
        gate.admit(
            &servers,
            origin("https://new.example"),
            |_, answer| *held.lock().unwrap() = Some(answer),
            first.proceed(),
            first.decline(),
        );
        let probe = Probe::new();
        assert_eq!(
            gate.admit(&servers, known, |_, _| {}, probe.proceed(), probe.decline()),
            Admission::Known
        );
        assert_eq!(probe.counts(), (0, 1, 0));
    }

    #[test]
    fn an_answer_dropped_unanswered_counts_as_cancel() {
        let servers = Arc::new(KnownServers::new(None));
        let gate = Arc::new(FirstUseGate::default());
        let probe = Probe::new();
        let o = origin("https://a.example");
        gate.admit(&servers, o.clone(), |_, answer| drop(answer), probe.proceed(), probe.decline());
        assert_eq!(probe.counts(), (0, 0, 1));
        assert!(!servers.contains(&o));
        // And the gate is free again.
        let next = Probe::new();
        assert_eq!(
            gate.admit(&servers, o, |_, a| a.give(false), next.proceed(), next.decline()),
            Admission::AskingUser
        );
    }
}
