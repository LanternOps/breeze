//! The tray (#13240 W03, spec §7): menu ids and their order, labels, the
//! tooltip and the MSP's custom links. Pure functions over the config;
//! `lib.rs` builds the native menu from them and handles the clicks.
//!
//! Every entry is something the person asked for, so a click may show the
//! main window. Nothing here shows it by itself.

use crate::{chrome, ui_context, CustomLink, HelperConfig};

/// Every tray id, in display order. `my_requests` is registered here and
/// shown only while the person has open requests (W08 gives it a count).
/// There is deliberately no Exit: the agent's session watcher respawns an
/// exited Assist within ~30s, so Exit only made the window return.
/// `tray_menu_entries` emits its entries in this order (pinned by a test).
#[cfg(test)]
pub(crate) const TRAY_MENU_ORDER: [&str; 15] = [
    "open_assist",
    "send_request",
    "my_requests",
    "this_computer",
    "open_portal",
    "link_0",
    "link_1",
    "link_2",
    "link_3",
    "link_4",
    "link_5",
    "link_6",
    "link_7",
    "notifications",
    "open_chat",
];

/// The custom link ids, one per slot (`MAX_CUSTOM_LINKS`).
const LINK_IDS: [&str; crate::MAX_CUSTOM_LINKS] =
    ["link_0", "link_1", "link_2", "link_3", "link_4", "link_5", "link_6", "link_7"];

/// The fallback tooltip and product name when no display name is set.
pub(crate) const PRODUCT_NAME: &str = "Breeze Assist";

/// Tray state that does not come from the config.
#[derive(Debug, Default, Clone)]
pub(crate) struct TrayExtras {
    /// The endpoint-chat entry (#8743), when a conversation is open or unread.
    pub chat_label: Option<String>,
    /// Entries in the notification list (#10190).
    pub notifications: usize,
    /// The person's open requests. Zero until W08 counts them.
    pub open_requests: usize,
    /// Locale of the notification entry (the last branding sync's, else the OS).
    pub notifications_locale: &'static str,
}

/// The tray entries as `(id, label)`, in `TRAY_MENU_ORDER`.
pub(crate) fn tray_menu_entries(config: &HelperConfig, extras: &TrayExtras) -> Vec<(&'static str, String)> {
    let locale = config.ui_locale();
    let branding = config.branding.as_ref();
    let assist = |key: &str| ui_context::catalog_string(key, locale);
    let shared = |key: &str, params: &[(&str, &str)]| chrome::chrome_string(key, locale, params);
    let mut out: Vec<(&'static str, String)> = Vec::new();

    // Always present: on Linux (appindicator) a left click does not fire, so
    // this entry is the only way back to a window that starts hidden (#8138).
    let open = match branding.and_then(|b| b.display_name.as_deref()) {
        Some(name) => assist("tray.openAssistNamed").replace("{name}", name),
        None => assist("tray.openAssist"),
    };
    out.push(("open_assist", open));
    if config.show_request_support {
        let label = branding
            .and_then(|b| b.support_label.clone())
            .unwrap_or_else(|| shared("tray.sendRequest", &[]));
        out.push(("send_request", label));
    }
    if extras.open_requests > 0 {
        out.push(("my_requests", shared("tray.myRequests", &[("count", &extras.open_requests.to_string())])));
    }
    if config.show_device_info {
        out.push(("this_computer", shared("tray.thisComputer", &[])));
    }
    if config.show_open_portal {
        let label = branding
            .and_then(|b| b.portal_label.clone())
            .unwrap_or_else(|| assist("tray.openPortal"));
        out.push(("open_portal", label));
    }
    for (id, link) in LINK_IDS.iter().zip(config.custom_links.iter().filter(|l| l.valid())) {
        out.push((id, link.label.trim().to_string()));
    }
    if extras.notifications > 0 {
        let label = chrome::chrome_string(
            "chrome.notificationsCount",
            extras.notifications_locale,
            &[("count", &extras.notifications.to_string())],
        );
        out.push(("notifications", label));
    }
    if let Some(label) = &extras.chat_label {
        out.push(("open_chat", label.clone()));
    }
    out
}

/// The tooltip: "{display name} Support", else "Breeze Assist"; unread chat
/// messages (#8743) add a suffix.
pub(crate) fn tray_tooltip(config: &HelperConfig, unread_chat: u32) -> String {
    let base = match config.branding.as_ref().and_then(|b| b.display_name.as_deref()) {
        Some(name) => chrome::chrome_string("tray.tooltipNamed", config.ui_locale(), &[("name", name)]),
        None => PRODUCT_NAME.to_string(),
    };
    match unread_chat {
        0 => base,
        1 => format!("{base} - 1 unread chat message"),
        n => format!("{base} - {n} unread chat messages"),
    }
}

/// A custom link item as the menu was built with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LinkSnapshot {
    pub id: &'static str,
    pub label: String,
    pub url: String,
}

/// The custom link items of a menu built from `config`, in slot order; the
/// labels match `tray_menu_entries`.
pub(crate) fn custom_link_snapshot(config: &HelperConfig) -> Vec<LinkSnapshot> {
    LINK_IDS
        .iter()
        .zip(config.custom_links.iter().filter(|l| l.valid()))
        .map(|(id, link)| LinkSnapshot { id, label: link.label.trim().to_string(), url: link.url.clone() })
        .collect()
}

/// The URL to open for a `link_N` click: the link the item was labelled with
/// when the menu was built (`snapshot`), and only while that exact label and
/// URL are still a valid link of the config as it is now. `None` for an id
/// the menu did not have, or a link that was changed or removed since.
pub(crate) fn custom_link_target(snapshot: &[LinkSnapshot], config: &HelperConfig, id: &str) -> Option<String> {
    let item = snapshot.iter().find(|s| s.id == id)?;
    let current = config
        .custom_links
        .iter()
        .any(|l| l.valid() && l.label.trim() == item.label && l.url == item.url);
    if !current || !validate_custom_link_url(&item.url) {
        return None;
    }
    serialized_link_target(&item.url)
}

/// A label as the native menu shows it as written. The menu library reads
/// `&` as a mnemonic marker on every platform (Windows underlines the next
/// letter, macOS drops the `&`, GTK turns it into `_`); `&&` is a literal `&`.
pub(crate) fn menu_label(label: &str) -> String {
    label.replace('&', "&&")
}

/// The WHATWG serialization of `url`, which is what the OS opener receives,
/// checked again after serialization: https, a host, no credentials, and
/// only printable ASCII outside the characters `validate_custom_link_url`
/// refuses.
pub(crate) fn serialized_link_target(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let out = parsed.as_str();
    let reparsed = reqwest::Url::parse(out).ok()?;
    let ok = out.starts_with("https://")
        && reparsed.scheme() == "https"
        && reparsed.username().is_empty()
        && reparsed.password().is_none()
        && reparsed.host_str().is_some_and(|h| !h.is_empty())
        && out.chars().all(|c| c.is_ascii_graphic() && !URL_REFUSED.contains(&c));
    ok.then(|| out.to_string())
}

/// Characters a custom link URL may not hold besides whitespace, control and
/// format characters: the backslash and the characters a browser would
/// percent-encode.
const URL_REFUSED: [char; 9] = ['\\', '"', '<', '>', '`', '{', '}', '|', '^'];

/// Whether every `%` in `url` starts a two-hex-digit escape.
fn percent_escapes_are_whole(url: &str) -> bool {
    let b = url.as_bytes();
    b.iter().enumerate().all(|(i, &c)| {
        c != b'%' || (b.len() > i + 2 && b[i + 1].is_ascii_hexdigit() && b[i + 2].is_ascii_hexdigit())
    })
}

/// A custom link opens only when it is `https://`, names a host, carries no
/// credentials (no `@` before the host), fits the length limit (characters),
/// holds no whitespace, control or format character (BOM, bidi, zero-width)
/// nor any of `URL_REFUSED`, writes every `%` as a two-hex-digit escape and
/// parses as a URL. The console applies the same rule (`packages/shared`
/// `isAssistCustomLinkUrl`).
pub(crate) fn validate_custom_link_url(url: &str) -> bool {
    const PREFIX: &str = "https://";
    if url.chars().count() > crate::MAX_CUSTOM_LINK_URL
        || !url.starts_with(PREFIX)
        || url.chars().any(|c| {
            c.is_control() || c.is_whitespace() || ui_context::is_format_char(c) || URL_REFUSED.contains(&c)
        })
        || !percent_escapes_are_whole(url)
    {
        return false;
    }
    let authority = url[PREFIX.len()..].split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let Ok(parsed) = reqwest::Url::parse(url) else { return false };
    parsed.scheme() == "https"
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.host_str().is_some_and(|h| !h.is_empty())
}

/// A custom link's label: 1-40 characters after trimming, with no control,
/// format (bidi overrides, zero-width), separator or private-use character.
pub(crate) fn valid_custom_link_label(label: &str) -> bool {
    let label = label.trim();
    !label.is_empty()
        && label.chars().count() <= crate::MAX_CUSTOM_LINK_LABEL
        && !label.chars().any(|c| ui_context::forbidden_char(c) || matches!(c, '\u{200C}' | '\u{200D}'))
}

impl CustomLink {
    pub(crate) fn valid(&self) -> bool {
        valid_custom_link_label(&self.label) && validate_custom_link_url(&self.url)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui_context::HelperBranding;

    fn link(label: &str, url: &str) -> CustomLink {
        CustomLink { label: label.into(), url: url.into() }
    }

    fn open_target(cfg: &HelperConfig, id: &str) -> Option<String> {
        custom_link_target(&custom_link_snapshot(cfg), cfg, id)
    }

    fn en() -> HelperConfig {
        HelperConfig { locale: Some("en".into()), ..HelperConfig::default() }
    }

    fn all_extras() -> TrayExtras {
        TrayExtras {
            chat_label: Some("Open chat".into()),
            notifications: 2,
            open_requests: 3,
            notifications_locale: "en",
        }
    }

    #[test]
    fn tray_menu_ids_are_in_the_specified_order() {
        let mut cfg = en();
        cfg.custom_links = (0..8).map(|i| link(&format!("L{i}"), &format!("https://l{i}.example"))).collect();
        let ids: Vec<&str> = tray_menu_entries(&cfg, &all_extras()).into_iter().map(|(id, _)| id).collect();
        assert_eq!(ids, TRAY_MENU_ORDER.to_vec());
        assert!(!ids.iter().any(|id| id.contains("exit") || id.contains("quit")));
    }

    #[test]
    fn my_requests_is_hidden_until_there_are_open_requests() {
        let entries = tray_menu_entries(&en(), &TrayExtras { notifications_locale: "en", ..TrayExtras::default() });
        let ids: Vec<&str> = entries.iter().map(|(id, _)| *id).collect();
        assert_eq!(ids, ["open_assist", "send_request", "this_computer", "open_portal"]);
        let with = tray_menu_entries(&en(), &all_extras());
        let label = &with.iter().find(|(id, _)| *id == "my_requests").unwrap().1;
        assert_eq!(label, "My requests (3)");
    }

    #[test]
    fn switches_hide_their_entries() {
        let cfg = HelperConfig {
            show_request_support: false,
            show_device_info: false,
            show_open_portal: false,
            ..en()
        };
        let ids: Vec<&str> = tray_menu_entries(&cfg, &TrayExtras::default()).into_iter().map(|(id, _)| id).collect();
        assert_eq!(ids, ["open_assist"]);
    }

    #[test]
    fn labels_come_from_the_catalogs_and_branding_names_slots() {
        let entries = tray_menu_entries(&en(), &TrayExtras::default());
        let label = |id: &str| entries.iter().find(|(i, _)| *i == id).unwrap().1.clone();
        assert_eq!(label("open_assist"), "Open Breeze Assist");
        assert_eq!(label("send_request"), "Send a request");
        assert_eq!(label("this_computer"), "This computer");
        assert_eq!(label("open_portal"), "Open Breeze Portal");

        let mut cfg = HelperConfig { locale: Some("de-DE".into()), ..HelperConfig::default() };
        cfg.branding = Some(HelperBranding {
            display_name: Some("Northwind IT".into()),
            support_label: Some("Get help".into()),
            ..HelperBranding::default()
        });
        let entries = tray_menu_entries(&cfg, &TrayExtras::default());
        let label = |id: &str| entries.iter().find(|(i, _)| *i == id).unwrap().1.clone();
        assert_eq!(label("send_request"), "Get help");
        assert_eq!(label("this_computer"), chrome::chrome_string("tray.thisComputer", "de-DE", &[]));
        assert_ne!(label("this_computer"), "This computer");
    }

    #[test]
    fn custom_links_render_at_most_eight() {
        let mut cfg = en();
        cfg.custom_links = (0..12).map(|i| link(&format!("L{i}"), &format!("https://l{i}.example"))).collect();
        let links: Vec<(&str, String)> = tray_menu_entries(&cfg, &TrayExtras::default())
            .into_iter()
            .filter(|(id, _)| id.starts_with("link_"))
            .collect();
        assert_eq!(links.len(), 8);
        assert_eq!(links[0], ("link_0", "L0".to_string()));
        assert_eq!(links[7], ("link_7", "L7".to_string()));
    }

    #[test]
    fn invalid_links_take_no_slot() {
        let mut cfg = en();
        cfg.custom_links = vec![
            link("Bad", "http://a.example"),
            link("Status", "https://status.example.com/x"),
        ];
        let links: Vec<(&str, String)> = tray_menu_entries(&cfg, &TrayExtras::default())
            .into_iter()
            .filter(|(id, _)| id.starts_with("link_"))
            .collect();
        assert_eq!(links, vec![("link_0", "Status".to_string())]);
        assert_eq!(open_target(&cfg, "link_0").as_deref(), Some("https://status.example.com/x"));
        assert_eq!(open_target(&cfg, "link_1"), None);
        assert_eq!(open_target(&cfg, "link_9"), None);
        assert_eq!(open_target(&cfg, "open_portal"), None);
    }

    #[test]
    fn custom_link_rejects_http_file_and_credentials() {
        for bad in [
            "http://a.example",
            "file:///etc/passwd",
            "https://u:p@a.example",
            "https://x@a.example",
            "https://@a.example",
            "https://a.example@b.example/",
            "HTTPS://a.example",
            "https://",
            "https:///path",
            "https://a.example/ x",
            "https://a.example/\u{0007}",
            "https:\\\\a.example",
            "javascript:alert(1)",
            "smb://server/share",
        ] {
            assert!(!validate_custom_link_url(bad), "{bad} must be refused");
        }
        let long = format!("https://a.example/{}", "x".repeat(crate::MAX_CUSTOM_LINK_URL));
        assert!(!validate_custom_link_url(&long));
        // The limit counts characters, as the console and the agent do.
        let localized = format!("https://example.test/{}", "é".repeat(479));
        assert!(validate_custom_link_url(&localized));
        assert!(!validate_custom_link_url(&format!("{localized}a")));
        for good in ["https://status.example.com/x", "https://a.example", "https://a.example:8443/p?q=1#f"] {
            assert!(validate_custom_link_url(good), "{good} must be accepted");
        }
    }

    #[test]
    fn custom_link_refuses_characters_a_browser_would_encode() {
        for bad in [
            "https://a.example/x\"&y",
            "https://a.example/<x>",
            "https://a.example/`x",
            "https://a.example/{x}",
            "https://a.example/x|y",
            "https://a.example/x^y",
            "https://a.example/100%",
            "https://a.example/%zz",
            "https://a.example/%4",
            "https://a.example\\x",
        ] {
            assert!(!validate_custom_link_url(bad), "{bad} must be refused");
        }
        assert!(validate_custom_link_url("https://a.example/a%20b%2Fc"));
    }

    #[test]
    fn custom_link_refuses_what_the_url_parser_rejects() {
        for bad in ["https://a.example:99999", "https://[::1"] {
            assert!(!validate_custom_link_url(bad), "{bad} must be refused");
        }
    }

    #[test]
    fn custom_link_refuses_bom_bidi_and_zero_width_anywhere() {
        for bad in [
            "https://a.example/\u{FEFF}x",
            "https://a.example/\u{202E}x",
            "https://a.example/x\u{200B}y",
            "https://a.example/x\u{200D}y",
            "https://a.example/?q=\u{2066}x",
            "https://a.example/#\u{0890}",
        ] {
            assert!(!validate_custom_link_url(bad), "{bad:?} must be refused");
        }
    }

    #[test]
    fn custom_link_target_is_the_serialized_url() {
        let mut cfg = en();
        cfg.custom_links = vec![link("Docs", "https://a.example/caf\u{e9}?q=\u{e9}#\u{e9}")];
        let target = open_target(&cfg, "link_0").unwrap();
        assert_eq!(target, "https://a.example/caf%C3%A9?q=%C3%A9#%C3%A9");
        let mut idn = en();
        idn.custom_links = vec![link("Docs", "https://B\u{FC}cher.example/x")];
        assert_eq!(open_target(&idn, "link_0").as_deref(), Some("https://xn--bcher-kva.example/x"));
        // What reaches the opener is never the author's raw string.
        let mut quoted = en();
        quoted.custom_links = vec![link("Docs", "https://a.example/x\"&y")];
        assert_eq!(open_target(&quoted, "link_0"), None);
    }

    #[test]
    fn serialized_target_is_checked_again() {
        assert_eq!(serialized_link_target("https://a.example/x").as_deref(), Some("https://a.example/x"));
        assert_eq!(serialized_link_target("https://u:p@a.example/"), None);
        assert_eq!(serialized_link_target("http://a.example/"), None);
        assert_eq!(serialized_link_target("https://a.example/x\"y").as_deref(), Some("https://a.example/x%22y"));
    }

    #[test]
    fn custom_link_label_refuses_control_bidi_and_zero_width() {
        assert!(valid_custom_link_label("Status page"));
        assert!(valid_custom_link_label(&"x".repeat(40)));
        assert!(!valid_custom_link_label(&"x".repeat(41)));
        assert!(!valid_custom_link_label("   "));
        for bad in ["a\u{0007}b", "a\nb", "\u{202E}gnp.exe", "a\u{2066}b", "a\u{200B}b", "a\u{200D}b", "a\u{FEFF}b", "a\u{2028}b"] {
            assert!(!valid_custom_link_label(bad), "{bad:?} must be refused");
        }
    }

    #[test]
    fn a_menu_item_opens_only_the_link_it_was_labelled_with() {
        let mut built = en();
        built.custom_links = vec![
            link("Bad", "http://bad.example"),
            link(" Status ", "https://status.example/s"),
            link("Docs", "https://docs.example/d"),
        ];
        let snap = custom_link_snapshot(&built);
        assert_eq!(
            snap,
            vec![
                LinkSnapshot { id: "link_0", label: "Status".into(), url: "https://status.example/s".into() },
                LinkSnapshot { id: "link_1", label: "Docs".into(), url: "https://docs.example/d".into() },
            ]
        );
        // Unchanged config: each item opens its own link.
        assert_eq!(custom_link_target(&snap, &built, "link_0").as_deref(), Some("https://status.example/s"));
        // Status removed after the menu was built: "Status" opens nothing
        // (not Docs, now the first link), and "Docs" still opens Docs.
        let mut removed = en();
        removed.custom_links = vec![link("Docs", "https://docs.example/d")];
        assert_eq!(custom_link_target(&snap, &removed, "link_0"), None);
        assert_eq!(custom_link_target(&snap, &removed, "link_1").as_deref(), Some("https://docs.example/d"));
        // Reordered: still the labelled link.
        let mut reordered = en();
        reordered.custom_links = vec![link("Docs", "https://docs.example/d"), link("Status", "https://status.example/s")];
        assert_eq!(custom_link_target(&snap, &reordered, "link_0").as_deref(), Some("https://status.example/s"));
        // Same label, new address; same address, new label: nothing opens.
        let mut moved = en();
        moved.custom_links = vec![link("Status", "https://other.example/s"), link("Help", "https://docs.example/d")];
        assert_eq!(custom_link_target(&snap, &moved, "link_0"), None);
        assert_eq!(custom_link_target(&snap, &moved, "link_1"), None);
        // An id the menu never had.
        assert_eq!(custom_link_target(&snap, &built, "link_2"), None);
        assert_eq!(custom_link_target(&[], &built, "link_0"), None);
    }

    #[test]
    fn ampersands_in_menu_labels_show_as_written() {
        assert_eq!(menu_label("R&D"), "R&&D");
        assert_eq!(menu_label("A && B"), "A &&&& B");
        assert_eq!(menu_label("Status page"), "Status page");
        let lib = include_str!("lib.rs");
        let build = &lib[lib.find("fn build_tray_menu(").unwrap()..];
        let build = &build[..build.find("\n}\n").unwrap()];
        assert!(build.contains("tray_menu::menu_label("), "every native tray label is escaped");
    }

    #[test]
    fn tooltip_uses_display_name_then_falls_back() {
        assert_eq!(tray_tooltip(&en(), 0), "Breeze Assist");
        let mut cfg = en();
        cfg.branding = Some(HelperBranding { display_name: Some("Northwind IT".into()), ..HelperBranding::default() });
        assert_eq!(tray_tooltip(&cfg, 0), "Northwind IT Support");
        assert_eq!(tray_tooltip(&cfg, 1), "Northwind IT Support - 1 unread chat message");
        assert_eq!(tray_tooltip(&en(), 3), "Breeze Assist - 3 unread chat messages");
    }
}
