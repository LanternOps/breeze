//! Where the main window may navigate (#13240 W06).
//!
//! The page owns drops, and the window loads only the app itself: the
//! bundled assets at the platform's app origin, or the dev server in a dev
//! build. Every other URL is refused.
//!
//! The main window loads only its own origin. The handler also sees frame
//! navigations on macOS and Linux, so an embedded frame added in future is
//! added to this rule deliberately, with its own origin and tests.

use reqwest::Url;

/// Where Tauri serves the bundled app (`tauri::protocol::origin`, without
/// the https scheme option, which the main window does not set).
#[cfg(windows)]
pub(crate) const APP_ORIGIN: &str = "http://tauri.localhost";
#[cfg(not(windows))]
pub(crate) const APP_ORIGIN: &str = "tauri://localhost";

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str().is_some()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// The main window loads the app's own origin, or the dev server
/// (`dev_url`, passed only in a dev build), and nothing else.
pub(crate) fn main_window_navigation_allowed(url: &Url, dev_url: Option<&Url>) -> bool {
    let app = Url::parse(APP_ORIGIN).expect("app origin");
    same_origin(url, &app) || dev_url.is_some_and(|dev| same_origin(url, dev))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn the_app_origin_is_the_platform_one() {
        #[cfg(windows)]
        assert_eq!(APP_ORIGIN, "http://tauri.localhost");
        #[cfg(not(windows))]
        assert_eq!(APP_ORIGIN, "tauri://localhost");
    }

    #[test]
    fn the_app_itself_may_load() {
        for path in ["/", "/index.html", "/index.html#requests", "/?x=1"] {
            assert!(
                main_window_navigation_allowed(&url(&format!("{APP_ORIGIN}{path}")), None),
                "{path}"
            );
        }
        let dev = url("http://localhost:5173");
        assert!(main_window_navigation_allowed(
            &url("http://localhost:5173/"),
            Some(&dev)
        ));
        assert!(main_window_navigation_allowed(
            &url("http://localhost:5173/src/main.tsx"),
            Some(&dev)
        ));
    }

    #[test]
    fn everything_else_is_refused() {
        let dev = url("http://localhost:5173");
        for s in [
            "file:///etc/passwd",
            "file:///C:/Users/dana/Desktop/shot.png",
            "https://elsewhere.example/",
            "data:text/html,<b>x</b>",
            "javascript:alert(1)",
            "about:blank",
            "http://localhost:5174/",
            "https://localhost:5173/",
            "http://tauri.localhost.evil.example/",
            "tauri://evil/",
            "https://tauri.localhost/",
            "blob:tauri://localhost/123",
        ] {
            assert!(!main_window_navigation_allowed(&url(s), Some(&dev)), "{s}");
        }
        // The dev server only when this is a dev build.
        assert!(!main_window_navigation_allowed(
            &url("http://localhost:5173/"),
            None
        ));
    }
}
