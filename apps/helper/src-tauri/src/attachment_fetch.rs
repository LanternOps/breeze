//! Screenshot bytes through `helper_fetch` (#13240 W06).
//!
//! The webview's fetch gateway carries text bodies. Two narrow exceptions
//! carry bytes, both on the person's own request routes:
//!
//! - **Upload.** `body_base64` is accepted only for `POST` to
//!   `/api/v1/helper/requests/<uuid>/attachments` (exact path, no query), with
//!   no text `body` and no stream. It must decode as standard base64 to between
//!   1 byte and 10 MiB. The `Content-Type` is one of PNG, JPEG or WebP, taken
//!   from `body_content_type` and checked against an allowlist; the caller's
//!   own headers are not sent on this route.
//! - **Download.** `response_base64` is accepted only for `GET` on
//!   `/api/v1/helper/requests/<uuid>/attachments/<uuid>` (exact path, no
//!   query), with no body and no stream. A success answer is handed to the
//!   webview as base64 only when its `Content-Type` is one of the same three
//!   types and its body is at most 10 MiB.
//!
//! Every refusal happens before anything is sent. No function here writes a
//! log line, and no refusal message repeats the body.

use base64::Engine as _;
use futures_util::StreamExt;
use reqwest::header::CONTENT_TYPE;
use reqwest::Method;

/// The API's limit for one screenshot (`ASSIST_SCREENSHOT_BODY_LIMIT`).
pub(crate) const ATTACHMENT_MAX_BYTES: usize = 10 * 1024 * 1024;

/// The image types a requester may send and Assist will show.
pub(crate) const ATTACHMENT_CONTENT_TYPES: [&str; 3] = ["image/png", "image/jpeg", "image/webp"];

const REQUESTS_PREFIX: &str = "/api/v1/helper/requests/";

/// Standard base64 of `ATTACHMENT_MAX_BYTES` bytes, with padding.
const ATTACHMENT_MAX_ENCODED: usize = ATTACHMENT_MAX_BYTES.div_ceil(3) * 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AttachmentRoute {
    /// `/api/v1/helper/requests/<uuid>/attachments`
    Upload,
    /// `/api/v1/helper/requests/<uuid>/attachments/<uuid>`
    Download,
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// Which attachment route `relative_path` names (the URL-parsed path after
/// the configured API base). The match is exact: no decoding, no case
/// folding, no trailing slash.
pub(crate) fn attachment_route(relative_path: &str) -> Option<AttachmentRoute> {
    let rest = relative_path.strip_prefix(REQUESTS_PREFIX)?;
    let mut parts = rest.split('/');
    let request_id = parts.next()?;
    if !is_uuid(request_id) || parts.next()? != "attachments" {
        return None;
    }
    match (parts.next(), parts.next()) {
        (None, _) => Some(AttachmentRoute::Upload),
        (Some(attachment_id), None) if is_uuid(attachment_id) => Some(AttachmentRoute::Download),
        _ => None,
    }
}

/// The byte-carrying parts of a `helper_fetch` call, as the webview sent them.
#[derive(Debug, Default)]
pub(crate) struct BinaryAsk<'a> {
    pub body: Option<&'a str>,
    pub body_base64: Option<&'a str>,
    pub body_content_type: Option<&'a str>,
    pub response_base64: bool,
    pub stream: bool,
}

/// What `helper_fetch` sends and returns for a byte-carrying call.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct BinaryPlan {
    /// Decoded upload bytes (upload route only).
    pub body: Option<Vec<u8>>,
    /// The allowlisted upload type, sent as the only request header.
    pub content_type: Option<&'static str>,
    /// Return a success body as base64 (download route only).
    pub response_base64: bool,
}

/// The one window that may send or receive screenshot bytes.
pub(crate) const MAIN_WINDOW_LABEL: &str = "main";

/// The whole-request deadline for one screenshot upload. When it passes the
/// request is cancelled and not sent again.
pub(crate) const UPLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

pub(crate) const ERR_REDIRECT: &str =
    "Screenshots are sent to and fetched from the configured server address only";
pub(crate) const ERR_WINDOW: &str = "Screenshots are sent and shown in the main window only";
pub(crate) const ERR_UPLOAD_ROUTE: &str =
    "Binary request bodies are accepted only for a screenshot upload";
pub(crate) const ERR_BOTH_BODIES: &str = "A request carries body or body_base64, not both";
pub(crate) const ERR_BASE64: &str = "The screenshot is not valid base64";
pub(crate) const ERR_TOO_LARGE: &str = "The screenshot is larger than 10 MiB";
pub(crate) const ERR_EMPTY: &str = "The screenshot is empty";
pub(crate) const ERR_UPLOAD_TYPE: &str =
    "The screenshot must be image/png, image/jpeg or image/webp";
pub(crate) const ERR_DOWNLOAD_ROUTE: &str =
    "Binary responses are accepted only for a screenshot download";
pub(crate) const ERR_DOWNLOAD_TYPE: &str = "The attachment is not a PNG, JPEG or WebP image";
pub(crate) const ERR_DOWNLOAD_SIZE: &str = "The attachment is larger than 10 MiB";
pub(crate) const ERR_DOWNLOAD_READ: &str = "The attachment could not be read";

/// Check the byte-carrying parts of a call against its method and path.
/// A call that asks for neither binary body nor binary response passes
/// through unchanged (`BinaryPlan` all empty).
pub(crate) fn binary_plan(
    method: &Method,
    relative_path: &str,
    query: Option<&str>,
    ask: &BinaryAsk<'_>,
) -> Result<BinaryPlan, String> {
    let route = if query.is_some() {
        None
    } else {
        attachment_route(relative_path)
    };

    if ask.body_base64.is_some() || ask.body_content_type.is_some() {
        if *method != Method::POST
            || route != Some(AttachmentRoute::Upload)
            || ask.stream
            || ask.response_base64
        {
            return Err(ERR_UPLOAD_ROUTE.to_string());
        }
        if ask.body.is_some() {
            return Err(ERR_BOTH_BODIES.to_string());
        }
        let content_type = ask
            .body_content_type
            .and_then(|asked| {
                ATTACHMENT_CONTENT_TYPES
                    .iter()
                    .copied()
                    .find(|t| *t == asked)
            })
            .ok_or_else(|| ERR_UPLOAD_TYPE.to_string())?;
        let encoded = ask.body_base64.ok_or_else(|| ERR_EMPTY.to_string())?;
        if encoded.len() > ATTACHMENT_MAX_ENCODED {
            return Err(ERR_TOO_LARGE.to_string());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| ERR_BASE64.to_string())?;
        if bytes.is_empty() {
            return Err(ERR_EMPTY.to_string());
        }
        if bytes.len() > ATTACHMENT_MAX_BYTES {
            return Err(ERR_TOO_LARGE.to_string());
        }
        return Ok(BinaryPlan {
            body: Some(bytes),
            content_type: Some(content_type),
            response_base64: false,
        });
    }

    if ask.response_base64 {
        if *method != Method::GET
            || route != Some(AttachmentRoute::Download)
            || ask.stream
            || ask.body.is_some()
        {
            return Err(ERR_DOWNLOAD_ROUTE.to_string());
        }
        return Ok(BinaryPlan {
            body: None,
            content_type: None,
            response_base64: true,
        });
    }

    Ok(BinaryPlan {
        body: None,
        content_type: None,
        response_base64: false,
    })
}

/// The media type of a `Content-Type` value: before any parameter, trimmed,
/// lowercased.
fn media_type(value: &str) -> String {
    value
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

/// Read a success answer from the download route as base64: refused unless
/// its type is one of the three image types and its body fits in `cap`.
pub(crate) async fn read_attachment_body(
    response: reqwest::Response,
    cap: usize,
) -> Result<String, String> {
    let allowed = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(media_type)
        .is_some_and(|t| ATTACHMENT_CONTENT_TYPES.contains(&t.as_str()));
    if !allowed {
        return Err(ERR_DOWNLOAD_TYPE.to_string());
    }
    if response
        .content_length()
        .is_some_and(|len| len > cap as u64)
    {
        return Err(ERR_DOWNLOAD_SIZE.to_string());
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| ERR_DOWNLOAD_READ.to_string())?;
        if bytes.len() + chunk.len() > cap {
            return Err(ERR_DOWNLOAD_SIZE.to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::token::{credential_for_path, CredentialKind, PrincipalToken};
    use base64::engine::general_purpose::STANDARD;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    const R: &str = "11111111-1111-4111-8111-111111111111";
    const A: &str = "22222222-2222-4222-8222-222222222222";

    fn upload_path() -> String {
        format!("/api/v1/helper/requests/{R}/attachments")
    }
    fn download_path() -> String {
        format!("/api/v1/helper/requests/{R}/attachments/{A}")
    }

    fn upload_ask(encoded: &str) -> BinaryAsk<'_> {
        BinaryAsk {
            body_base64: Some(encoded),
            body_content_type: Some("image/png"),
            ..Default::default()
        }
    }

    #[test]
    fn attachment_route_matches_exact_paths_only() {
        assert_eq!(
            attachment_route(&upload_path()),
            Some(AttachmentRoute::Upload)
        );
        assert_eq!(
            attachment_route(&download_path()),
            Some(AttachmentRoute::Download)
        );
        for path in [
            format!("/api/v1/helper/requests/{R}/attachments/"),
            format!("/api/v1/helper/requests/{R}/Attachments"),
            format!("/api/v1/helper/requests/{R}/attachments/{A}/"),
            format!("/api/v1/helper/requests/{R}/attachments/{A}/x"),
            format!("/api/v1/helper/requests/{R}/attachments/not-a-uuid"),
            format!("/api/v1/helper/requests/{R}/replies"),
            format!("/api/v1/helper/requests/{R}"),
            format!("/api/v1/helper/requests//{R}/attachments"),
            format!("/api/v1/helper/requests/%31{}/attachments", &R[1..]),
            "/api/v1/helper/requests/not-a-uuid/attachments".to_string(),
            format!("/api/v1/helper/chat/{R}/attachments"),
            format!("/api/v1/helper/screenshots/{R}/attachments"),
            format!("/x/api/v1/helper/requests/{R}/attachments"),
        ] {
            assert_eq!(attachment_route(&path), None, "{path}");
        }
    }

    #[test]
    fn body_base64_is_decoded_to_bytes_for_the_upload_route() {
        let bytes = vec![0x89, b'P', b'N', b'G', 0, 1, 2, 255];
        let encoded = STANDARD.encode(&bytes);
        let plan = binary_plan(&Method::POST, &upload_path(), None, &upload_ask(&encoded)).unwrap();
        assert_eq!(
            plan,
            BinaryPlan {
                body: Some(bytes),
                content_type: Some("image/png"),
                response_base64: false
            }
        );
    }

    #[test]
    fn body_base64_is_refused_on_any_other_method_or_path() {
        let encoded = STANDARD.encode([1u8, 2, 3]);
        let ask = upload_ask(&encoded);
        for method in [Method::GET, Method::PUT, Method::PATCH, Method::DELETE] {
            assert_eq!(
                binary_plan(&method, &upload_path(), None, &ask).unwrap_err(),
                ERR_UPLOAD_ROUTE,
                "{method}"
            );
        }
        for path in [
            download_path(),
            format!("/api/v1/helper/requests/{R}/replies"),
            "/api/v1/helper/requests".to_string(),
            "/api/v1/helper/chat/sessions".to_string(),
            "/api/v1/helper/screenshots".to_string(),
            format!("/api/v1/helper/requests/{R}/attachments/"),
        ] {
            assert_eq!(
                binary_plan(&Method::POST, &path, None, &ask).unwrap_err(),
                ERR_UPLOAD_ROUTE,
                "{path}"
            );
        }
        // A query string is not the exact route.
        assert_eq!(
            binary_plan(&Method::POST, &upload_path(), Some("a=1"), &ask).unwrap_err(),
            ERR_UPLOAD_ROUTE
        );
        assert_eq!(
            binary_plan(&Method::POST, &upload_path(), Some(""), &ask).unwrap_err(),
            ERR_UPLOAD_ROUTE
        );
        // Nor with a stream or a binary response.
        let streamed = BinaryAsk {
            stream: true,
            ..upload_ask(&encoded)
        };
        assert_eq!(
            binary_plan(&Method::POST, &upload_path(), None, &streamed).unwrap_err(),
            ERR_UPLOAD_ROUTE
        );
        let both = BinaryAsk {
            response_base64: true,
            ..upload_ask(&encoded)
        };
        assert_eq!(
            binary_plan(&Method::POST, &upload_path(), None, &both).unwrap_err(),
            ERR_UPLOAD_ROUTE
        );
        // A content type alone is a binary ask too.
        let type_only = BinaryAsk {
            body_content_type: Some("image/png"),
            ..Default::default()
        };
        assert_eq!(
            binary_plan(&Method::POST, "/api/v1/helper/config", None, &type_only).unwrap_err(),
            ERR_UPLOAD_ROUTE
        );
    }

    #[test]
    fn body_and_body_base64_together_are_refused() {
        let encoded = STANDARD.encode([1u8]);
        let ask = BinaryAsk {
            body: Some("{}"),
            ..upload_ask(&encoded)
        };
        assert_eq!(
            binary_plan(&Method::POST, &upload_path(), None, &ask).unwrap_err(),
            ERR_BOTH_BODIES
        );
    }

    #[test]
    fn invalid_base64_is_refused_without_repeating_it() {
        for bad in ["not base64!", "AAA", "QUJD\nREVG", "secret-text-AAAA===="] {
            let err =
                binary_plan(&Method::POST, &upload_path(), None, &upload_ask(bad)).unwrap_err();
            assert_eq!(err, ERR_BASE64, "{bad}");
            assert!(!err.contains(bad));
        }
        let missing = BinaryAsk {
            body_content_type: Some("image/png"),
            ..Default::default()
        };
        assert_eq!(
            binary_plan(&Method::POST, &upload_path(), None, &missing).unwrap_err(),
            ERR_EMPTY
        );
        assert_eq!(
            binary_plan(&Method::POST, &upload_path(), None, &upload_ask("")).unwrap_err(),
            ERR_EMPTY
        );
    }

    #[test]
    fn the_decoded_size_is_capped_at_10_mib() {
        let at_cap = STANDARD.encode(vec![7u8; ATTACHMENT_MAX_BYTES]);
        let plan = binary_plan(&Method::POST, &upload_path(), None, &upload_ask(&at_cap)).unwrap();
        assert_eq!(plan.body.map(|b| b.len()), Some(ATTACHMENT_MAX_BYTES));
        let over = STANDARD.encode(vec![7u8; ATTACHMENT_MAX_BYTES + 1]);
        assert_eq!(
            binary_plan(&Method::POST, &upload_path(), None, &upload_ask(&over)).unwrap_err(),
            ERR_TOO_LARGE
        );
        // Far over the cap is refused from its length, before decoding.
        let huge = "A".repeat(ATTACHMENT_MAX_ENCODED + 4);
        assert_eq!(
            binary_plan(&Method::POST, &upload_path(), None, &upload_ask(&huge)).unwrap_err(),
            ERR_TOO_LARGE
        );
    }

    #[test]
    fn the_upload_type_comes_from_the_allowlist() {
        let encoded = STANDARD.encode([1u8]);
        for t in ATTACHMENT_CONTENT_TYPES {
            let ask = BinaryAsk {
                body_content_type: Some(t),
                ..upload_ask(&encoded)
            };
            assert_eq!(
                binary_plan(&Method::POST, &upload_path(), None, &ask)
                    .unwrap()
                    .content_type,
                Some(t)
            );
        }
        for t in [
            None,
            Some("image/svg+xml"),
            Some("text/html"),
            Some("IMAGE/PNG"),
            Some("image/png; x=1"),
            Some(""),
        ] {
            let ask = BinaryAsk {
                body_content_type: t,
                ..upload_ask(&encoded)
            };
            assert_eq!(
                binary_plan(&Method::POST, &upload_path(), None, &ask).unwrap_err(),
                ERR_UPLOAD_TYPE,
                "{t:?}"
            );
        }
    }

    #[test]
    fn response_base64_is_accepted_only_for_get_on_the_download_route() {
        let ask = BinaryAsk {
            response_base64: true,
            ..Default::default()
        };
        let plan = binary_plan(&Method::GET, &download_path(), None, &ask).unwrap();
        assert_eq!(
            plan,
            BinaryPlan {
                body: None,
                content_type: None,
                response_base64: true
            }
        );
        assert_eq!(
            binary_plan(&Method::POST, &download_path(), None, &ask).unwrap_err(),
            ERR_DOWNLOAD_ROUTE
        );
        for path in [
            upload_path(),
            format!("/api/v1/helper/requests/{R}"),
            "/api/v1/helper/config".to_string(),
        ] {
            assert_eq!(
                binary_plan(&Method::GET, &path, None, &ask).unwrap_err(),
                ERR_DOWNLOAD_ROUTE,
                "{path}"
            );
        }
        assert_eq!(
            binary_plan(&Method::GET, &download_path(), Some("x=1"), &ask).unwrap_err(),
            ERR_DOWNLOAD_ROUTE
        );
        let streamed = BinaryAsk {
            stream: true,
            ..BinaryAsk {
                response_base64: true,
                ..Default::default()
            }
        };
        assert_eq!(
            binary_plan(&Method::GET, &download_path(), None, &streamed).unwrap_err(),
            ERR_DOWNLOAD_ROUTE
        );
        let with_body = BinaryAsk {
            body: Some("x"),
            response_base64: true,
            ..Default::default()
        };
        assert_eq!(
            binary_plan(&Method::GET, &download_path(), None, &with_body).unwrap_err(),
            ERR_DOWNLOAD_ROUTE
        );
    }

    #[test]
    fn a_text_call_passes_through_unchanged() {
        let ask = BinaryAsk {
            body: Some("{}"),
            ..Default::default()
        };
        let plan = binary_plan(
            &Method::POST,
            &format!("/api/v1/helper/requests/{R}/replies"),
            None,
            &ask,
        )
        .unwrap();
        assert_eq!(
            plan,
            BinaryPlan {
                body: None,
                content_type: None,
                response_base64: false
            }
        );
    }

    #[test]
    fn attachment_routes_carry_the_per_person_credential() {
        assert_eq!(
            credential_for_path(&upload_path()),
            CredentialKind::Principal
        );
        assert_eq!(
            credential_for_path(&download_path()),
            CredentialKind::Principal
        );
    }

    // --- through prepare_fetch and send_helper_request ---

    type Seen = Arc<Mutex<Vec<(String, Vec<u8>)>>>;

    /// One request per connection: records the request head (lowercased) and
    /// body, and answers with `content_type` and `body` (chunked when asked).
    async fn capture_server(
        status: u16,
        content_type: &'static str,
        body: Vec<u8>,
        chunked: bool,
    ) -> (std::net::SocketAddr, Seen) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen: Seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = Vec::new();
                let mut chunk = vec![0u8; 64 * 1024];
                let head_end = loop {
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                    match sock.read(&mut chunk).await {
                        Ok(0) | Err(_) => break buf.len(),
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_ascii_lowercase();
                let len = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length: "))
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                while buf.len() < head_end + len {
                    match sock.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                log.lock().unwrap().push((head, buf[head_end..].to_vec()));
                let mut reply = if chunked {
                    format!("HTTP/1.1 {status} X\r\nContent-Type: {content_type}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").into_bytes()
                } else {
                    format!("HTTP/1.1 {status} X\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes()
                };
                if chunked {
                    for part in body.chunks(1 << 20) {
                        reply.extend_from_slice(format!("{:x}\r\n", part.len()).as_bytes());
                        reply.extend_from_slice(part);
                        reply.extend_from_slice(b"\r\n");
                    }
                    reply.extend_from_slice(b"0\r\n\r\n");
                } else {
                    reply.extend_from_slice(&body);
                }
                let _ = sock.write_all(&reply).await;
            }
        });
        (addr, seen)
    }

    fn fetch_request(
        url: String,
        method: &str,
        headers: &[(&str, &str)],
    ) -> crate::HelperFetchRequest {
        crate::HelperFetchRequest {
            url,
            method: Some(method.to_string()),
            headers: Some(
                headers
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect::<HashMap<_, _>>(),
            ),
            body: None,
            stream: None,
            body_base64: None,
            body_content_type: None,
            response_base64: None,
        }
    }

    fn live_principal() -> PrincipalToken {
        let p = PrincipalToken::new();
        p.set("brz_p_live".into(), "2999-01-01T00:00:00Z", "Dana".into());
        p
    }

    async fn send(
        prepared: crate::PreparedFetch,
        base: &str,
        principal: &PrincipalToken,
    ) -> Result<reqwest::Response, String> {
        let url = reqwest::Url::parse(&format!("{base}{}", prepared.relative_path)).unwrap();
        crate::send_helper_request(
            reqwest::Client::new(),
            prepared.method,
            url,
            prepared.headers,
            prepared.body,
            prepared.timeout,
            credential_for_path(&prepared.relative_path),
            principal,
            || Ok("brz_device".to_string()),
        )
        .await
        .map_err(|e| match e {
            crate::HelperSendError::Url(m) | crate::HelperSendError::NoToken(m) => m,
            crate::HelperSendError::Request { error, .. } => error.to_string(),
        })
    }

    #[tokio::test]
    async fn an_upload_reaches_the_server_as_bytes_with_the_allowlisted_type_and_the_personal_credential(
    ) {
        let (addr, seen) = capture_server(201, "application/json", b"{}".to_vec(), false).await;
        let base = format!("http://{addr}");
        let bytes: Vec<u8> = (0..=255u8).cycle().take(300_000).collect();
        let mut request = fetch_request(
            format!("{base}{}", upload_path()),
            "POST",
            &[("Content-Type", "text/html"), ("X-Extra", "1")],
        );
        request.body_base64 = Some(STANDARD.encode(&bytes));
        request.body_content_type = Some("image/webp".into());
        let prepared = crate::prepare_fetch(&base, &request, "main").unwrap();
        assert!(!prepared.response_base64);
        send(prepared, &base, &live_principal()).await.unwrap();
        let got = seen.lock().unwrap().clone();
        assert_eq!(got.len(), 1);
        let (head, body) = &got[0];
        assert!(
            head.starts_with(&format!("post {}", upload_path())),
            "{head}"
        );
        assert!(head.contains("\r\ncontent-type: image/webp\r\n"), "{head}");
        assert!(
            !head.contains("text/html") && !head.contains("x-extra"),
            "caller headers are not sent: {head}"
        );
        assert!(
            head.contains("\r\nauthorization: bearer brz_p_live\r\n"),
            "{head}"
        );
        assert_eq!(body, &bytes);
    }

    #[tokio::test]
    async fn an_upload_without_the_personal_credential_sends_nothing() {
        let (addr, seen) = capture_server(201, "application/json", b"{}".to_vec(), false).await;
        let base = format!("http://{addr}");
        let mut request = fetch_request(format!("{base}{}", upload_path()), "POST", &[]);
        request.body_base64 = Some(STANDARD.encode([1u8, 2, 3]));
        request.body_content_type = Some("image/png".into());
        let required = PrincipalToken::new();
        required.note_principal_required();
        let err = send(
            crate::prepare_fetch(&base, &request, "main").unwrap(),
            &base,
            &required,
        )
        .await
        .unwrap_err();
        assert_eq!(err, crate::ipc::token::PRINCIPAL_UNAVAILABLE);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(seen.lock().unwrap().is_empty());
    }

    #[test]
    fn prepare_fetch_refuses_binary_asks_off_their_routes() {
        let base = "https://api.example.test";
        let encoded = STANDARD.encode([1u8, 2, 3]);
        let cases: Vec<(String, &str)> = vec![
            (format!("{base}{}", download_path()), "POST"),
            (format!("{base}/api/v1/helper/requests/{R}/replies"), "POST"),
            (format!("{base}{}?x=1", upload_path()), "POST"),
            (format!("{base}{}", upload_path()), "GET"),
            // Dot segments are resolved by URL parsing; the result is not the route.
            (
                format!("{base}/api/v1/helper/requests/{R}/attachments/../replies"),
                "POST",
            ),
            (
                format!("{base}/api/v1/helper/requests/{R}/%61ttachments"),
                "POST",
            ),
        ];
        for (url, method) in cases {
            let mut request = fetch_request(url.clone(), method, &[]);
            request.body_base64 = Some(encoded.clone());
            request.body_content_type = Some("image/png".into());
            assert!(
                crate::prepare_fetch(base, &request, "main").is_err(),
                "{method} {url}"
            );
        }
        // Another origin is refused first, as for every call.
        let mut other = fetch_request(
            format!("https://evil.example{}", upload_path()),
            "POST",
            &[],
        );
        other.body_base64 = Some(encoded.clone());
        other.body_content_type = Some("image/png".into());
        assert!(crate::prepare_fetch(base, &other, "main")
            .unwrap_err()
            .contains("configured API origin"));
        // response_base64 off the download route.
        let mut down = fetch_request(format!("{base}{}", upload_path()), "GET", &[]);
        down.response_base64 = Some(true);
        assert_eq!(
            crate::prepare_fetch(base, &down, "main").err().as_deref(),
            Some(ERR_DOWNLOAD_ROUTE)
        );
    }

    #[test]
    fn prepare_fetch_under_a_base_path_matches_after_the_base() {
        let base = "https://api.example.test/breeze";
        let mut request = fetch_request(format!("{base}{}", upload_path()), "POST", &[]);
        request.body_base64 = Some(STANDARD.encode([1u8]));
        request.body_content_type = Some("image/jpeg".into());
        let prepared = crate::prepare_fetch(base, &request, "main").unwrap();
        assert_eq!(prepared.relative_path, upload_path());
        assert_eq!(prepared.body.as_deref(), Some(&[1u8][..]));
    }

    async fn download(
        status: u16,
        content_type: &'static str,
        body: Vec<u8>,
        chunked: bool,
    ) -> Result<String, String> {
        let (addr, _) = capture_server(status, content_type, body, chunked).await;
        let response = reqwest::Client::new()
            .get(format!("http://{addr}{}", download_path()))
            .send()
            .await
            .unwrap();
        read_attachment_body(response, ATTACHMENT_MAX_BYTES).await
    }

    #[tokio::test]
    async fn a_download_is_handed_over_as_base64_only_for_an_image_type() {
        let png = vec![0x89, b'P', b'N', b'G', 9, 9];
        assert_eq!(
            download(200, "image/png", png.clone(), false)
                .await
                .unwrap(),
            STANDARD.encode(&png)
        );
        assert_eq!(
            download(200, "IMAGE/JPEG; q=1", png.clone(), false)
                .await
                .unwrap(),
            STANDARD.encode(&png)
        );
        for bad in [
            "text/html",
            "image/svg+xml",
            "application/octet-stream",
            "image/gif",
        ] {
            assert_eq!(
                download(200, bad, png.clone(), false).await.unwrap_err(),
                ERR_DOWNLOAD_TYPE,
                "{bad}"
            );
        }
    }

    #[tokio::test]
    async fn a_download_is_capped_at_10_mib() {
        let at_cap = vec![1u8; ATTACHMENT_MAX_BYTES];
        let got = download(200, "image/webp", at_cap.clone(), true)
            .await
            .unwrap();
        assert_eq!(STANDARD.decode(got).unwrap().len(), ATTACHMENT_MAX_BYTES);
        let over = vec![1u8; ATTACHMENT_MAX_BYTES + 1];
        assert_eq!(
            download(200, "image/webp", over.clone(), false)
                .await
                .unwrap_err(),
            ERR_DOWNLOAD_SIZE
        );
        assert_eq!(
            download(200, "image/webp", over, true).await.unwrap_err(),
            ERR_DOWNLOAD_SIZE
        );
    }

    /// Nothing in this module or in `helper_fetch` writes the body to a log.
    #[test]
    fn no_body_is_logged() {
        let prod = include_str!("attachment_fetch.rs")
            .split("\n#[cfg(test)]")
            .next()
            .unwrap();
        for forbidden in [
            "log_helper_error",
            "eprintln!",
            "println!",
            "log::",
            "tracing::",
            "dbg!",
        ] {
            assert!(!prod.contains(forbidden), "{forbidden}");
        }
        let lib = include_str!("lib.rs")
            .split("\nmod tests {")
            .next()
            .unwrap();
        let start = lib.find("async fn helper_fetch(").unwrap();
        let fetch = &lib[start..start + lib[start..].find("\n}\n").unwrap()];
        for line in fetch
            .lines()
            .filter(|l| l.contains("log_helper_error") || l.contains("eprintln!"))
        {
            assert!(!line.to_ascii_lowercase().contains("body"), "{line}");
        }
        let prep = &lib[lib.find("fn prepare_fetch(").unwrap()..];
        let prep = &prep[..prep.find("\n}\n").unwrap()];
        for forbidden in ["log_helper_error", "eprintln!", "println!"] {
            assert!(!prep.contains(forbidden), "{forbidden}");
        }
    }

    /// `helper_fetch` refuses message windows first, checks the call before
    /// anything is sent, and reads binary responses through the capped reader.
    #[test]
    fn helper_fetch_checks_before_sending() {
        let lib = include_str!("lib.rs")
            .split("\nmod tests {")
            .next()
            .unwrap();
        let start = lib.find("async fn helper_fetch(").unwrap();
        let fetch = &lib[start..start + lib[start..].find("\n}\n").unwrap()];
        let deny = fetch
            .find("deny_message_window(window.label())?")
            .expect("message windows refused");
        let prepare = fetch
            .find("prepare_fetch(&api_url, &request, window.label())?")
            .expect("checked");
        let send = fetch.find("send_helper_request(").expect("sent");
        assert!(deny < prepare && prepare < send);
        assert!(fetch.contains("read_attachment_body(response, ATTACHMENT_MAX_BYTES)"));
    }

    /// HTML drop events reach the page on every OS only when the native
    /// drag-and-drop handler is off for the main window.
    #[test]
    fn the_main_window_guards_navigation() {
        let lib = include_str!("lib.rs")
            .split("\nmod tests {")
            .next()
            .unwrap();
        let start = lib
            .find("let wb = tauri::WebviewWindowBuilder::new(")
            .unwrap();
        let builder = &lib[start..start + lib[start..].find(".visible(false);").unwrap()];
        assert!(
            builder.contains(".on_navigation(move |url| navigation::main_window_navigation_allowed(url, dev_url.as_ref()))"),
            "{builder}"
        );
        assert!(lib.contains("let dev_url = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };"));
    }

    #[test]
    fn the_main_window_lets_the_page_receive_drops() {
        let lib = include_str!("lib.rs")
            .split("\nmod tests {")
            .next()
            .unwrap();
        let start = lib
            .find("let wb = tauri::WebviewWindowBuilder::new(")
            .unwrap();
        let builder = &lib[start..start + lib[start..].find(".visible(false);").unwrap()];
        assert!(
            builder.contains(".disable_drag_drop_handler()"),
            "{builder}"
        );
    }

    // --- fix round: window, deadline ---

    #[test]
    fn binary_asks_are_refused_outside_the_main_window() {
        let base = "https://api.example.test";
        let mut up = fetch_request(format!("{base}{}", upload_path()), "POST", &[]);
        up.body_base64 = Some(STANDARD.encode([1u8]));
        up.body_content_type = Some("image/png".into());
        let mut down = fetch_request(format!("{base}{}", download_path()), "GET", &[]);
        down.response_base64 = Some(true);
        for label in [
            "message-1",
            "chat-abc",
            "prompt-x",
            "caller-verify-1",
            "",
            "Main",
        ] {
            assert_eq!(
                crate::prepare_fetch(base, &up, label).err().as_deref(),
                Some(ERR_WINDOW),
                "{label}"
            );
            assert_eq!(
                crate::prepare_fetch(base, &down, label).err().as_deref(),
                Some(ERR_WINDOW),
                "{label}"
            );
        }
        assert!(crate::prepare_fetch(base, &up, "main").is_ok());
        assert!(crate::prepare_fetch(base, &down, "main").is_ok());
        // A text call is not a binary ask.
        let text = fetch_request(
            format!("{base}/api/v1/helper/requests/{R}/replies"),
            "POST",
            &[],
        );
        assert!(crate::prepare_fetch(base, &text, "chat-abc").is_ok());
    }

    #[test]
    fn only_an_upload_gets_its_own_deadline() {
        let base = "https://api.example.test";
        let mut up = fetch_request(format!("{base}{}", upload_path()), "POST", &[]);
        up.body_base64 = Some(STANDARD.encode([1u8]));
        up.body_content_type = Some("image/png".into());
        assert_eq!(
            crate::prepare_fetch(base, &up, "main").unwrap().timeout,
            Some(UPLOAD_TIMEOUT)
        );
        assert_eq!(UPLOAD_TIMEOUT, std::time::Duration::from_secs(180));
        let mut down = fetch_request(format!("{base}{}", download_path()), "GET", &[]);
        down.response_base64 = Some(true);
        assert_eq!(
            crate::prepare_fetch(base, &down, "main").unwrap().timeout,
            None
        );
        let text = fetch_request(
            format!("{base}/api/v1/helper/requests/{R}/replies"),
            "POST",
            &[],
        );
        assert_eq!(
            crate::prepare_fetch(base, &text, "main").unwrap().timeout,
            None
        );
    }

    #[tokio::test]
    async fn the_deadline_cancels_the_request() {
        // A server that accepts and never answers.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((sock, _)) = listener.accept().await {
                held.push(sock);
            }
        });
        let url = reqwest::Url::parse(&format!("http://{addr}{}", upload_path())).unwrap();
        let started = std::time::Instant::now();
        let err = crate::send_helper_request(
            reqwest::Client::new(),
            Method::POST,
            url,
            reqwest::header::HeaderMap::new(),
            Some(vec![1, 2, 3]),
            Some(std::time::Duration::from_millis(200)),
            CredentialKind::Principal,
            &live_principal(),
            || Ok("brz_device".to_string()),
        )
        .await
        .err()
        .expect("timed out");
        match err {
            crate::HelperSendError::Request { error, .. } => assert!(error.is_timeout()),
            _ => panic!("not a request error"),
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn a_timed_out_upload_is_not_sent_again() {
        // (connect, timeout, upload) -> retry once on a fresh config
        assert!(crate::retry_after_transport_error(true, false, false));
        assert!(crate::retry_after_transport_error(true, false, true));
        assert!(crate::retry_after_transport_error(false, true, false));
        assert!(!crate::retry_after_transport_error(false, true, true));
        assert!(!crate::retry_after_transport_error(false, false, false));
    }

    // --- the binary routes follow no redirect ---

    /// Answers every request with `status` and a `Location` of `location`, counting requests.
    async fn redirect_server(status: u16, location: String) -> (String, Arc<Mutex<usize>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(Mutex::new(0usize));
        let count = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = Vec::new();
                let mut chunk = vec![0u8; 64 * 1024];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match sock.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                *count.lock().unwrap() += 1;
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(reply.as_bytes()).await;
            }
        });
        (format!("http://{addr}"), hits)
    }

    /// The HTTP state as production builds it, for `base`.
    fn http_state(base: &str) -> crate::HttpClientState {
        crate::build_http_state(crate::AgentConfigFull {
            api_url: base.to_string(),
            file_token: None,
            agent_id: "agent".to_string(),
            mtls_cert_pem: None,
            mtls_key_pem: None,
        })
        .expect("the HTTP state builds")
    }

    /// Send `prepared` the way `helper_fetch` does: with the client it calls
    /// for, then the redirect check on the answer.
    async fn send_as_helper_fetch(
        prepared: crate::PreparedFetch,
        base: &str,
    ) -> Result<u16, String> {
        let state = http_state(base);
        let client = crate::client_for(&state, prepared.redirect_is_answer);
        let redirect_is_answer = prepared.redirect_is_answer;
        let url = reqwest::Url::parse(&format!("{base}{}", prepared.relative_path)).unwrap();
        let response = crate::send_helper_request(
            client,
            prepared.method,
            url,
            prepared.headers,
            prepared.body,
            prepared.timeout,
            credential_for_path(&prepared.relative_path),
            &live_principal(),
            || Ok("brz_device".to_string()),
        )
        .await
        .map_err(|e| match e {
            crate::HelperSendError::Url(m) | crate::HelperSendError::NoToken(m) => m,
            crate::HelperSendError::Request { error, .. } => error.to_string(),
        })?;
        let status = response.status().as_u16();
        crate::refuse_redirect(redirect_is_answer, status)?;
        Ok(status)
    }

    #[tokio::test]
    async fn an_upload_answered_with_a_redirect_goes_nowhere_else_and_fails() {
        for status in [307u16, 302] {
            let (target, target_seen) = capture_server(201, "application/json", b"{}".to_vec(), false).await;
            let (base, hits) = redirect_server(status, format!("http://{target}{}", upload_path())).await;
            let mut request = fetch_request(format!("{base}{}", upload_path()), "POST", &[]);
            request.body_base64 = Some(STANDARD.encode(b"png"));
            request.body_content_type = Some("image/png".into());
            let prepared = crate::prepare_fetch(&base, &request, "main").unwrap();
            assert!(!prepared.redirect_is_answer);
            assert_eq!(send_as_helper_fetch(prepared, &base).await, Err(ERR_REDIRECT.to_string()), "{status}");
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            assert_eq!(*hits.lock().unwrap(), 1, "{status}: one request");
            assert!(target_seen.lock().unwrap().is_empty(), "{status}: nothing reaches the target");
        }
    }

    #[tokio::test]
    async fn a_download_answered_with_a_redirect_is_refused() {
        let (target, target_seen) = capture_server(200, "image/png", b"png".to_vec(), false).await;
        let (base, hits) = redirect_server(302, format!("http://{target}{}", download_path())).await;
        let mut request = fetch_request(format!("{base}{}", download_path()), "GET", &[]);
        request.response_base64 = Some(true);
        let prepared = crate::prepare_fetch(&base, &request, "main").unwrap();
        assert!(!prepared.redirect_is_answer);
        assert_eq!(send_as_helper_fetch(prepared, &base).await, Err(ERR_REDIRECT.to_string()));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(*hits.lock().unwrap(), 1);
        assert!(target_seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_ordinary_json_call_keeps_the_shared_client() {
        let (target, target_seen) = capture_server(200, "application/json", b"{}".to_vec(), false).await;
        let (base, hits) = redirect_server(302, format!("http://{target}/api/v1/helper/requests")).await;
        let request = fetch_request(format!("{base}/api/v1/helper/requests"), "GET", &[]);
        let prepared = crate::prepare_fetch(&base, &request, "main").unwrap();
        assert!(prepared.redirect_is_answer);
        assert_eq!(send_as_helper_fetch(prepared, &base).await, Ok(302), "the 3xx is returned as it is");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(*hits.lock().unwrap(), 1, "one request");
        assert!(target_seen.lock().unwrap().is_empty(), "nothing reaches the redirect target");
    }

    #[tokio::test]
    async fn an_ordinary_json_call_answered_directly_gets_its_answer() {
        let (base, seen) = capture_server(200, "application/json", b"{}".to_vec(), false).await;
        let base = format!("http://{base}");
        let request = fetch_request(format!("{base}/api/v1/helper/requests"), "GET", &[]);
        let prepared = crate::prepare_fetch(&base, &request, "main").unwrap();
        assert!(prepared.redirect_is_answer);
        assert_eq!(send_as_helper_fetch(prepared, &base).await, Ok(200));
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn helper_fetch_sends_with_the_client_the_call_needs_and_checks_for_redirects() {
        let lib = include_str!("lib.rs").split("\nmod tests {").next().unwrap();
        let f = &lib[lib.find("async fn helper_fetch(").unwrap()..];
        let f = &f[..f.find("\n}\n").unwrap()];
        assert_eq!(f.matches("client_for(state, redirect_is_answer)").count(), 2, "first send and the retry");
        assert!(!f.contains("state.client.clone()"), "{f}");
        assert!(f.contains("refuse_redirect(redirect_is_answer, status)?;"), "{f}");
        let state = &lib[lib.find("fn build_http_state(").unwrap()..];
        let state = &state[..state.find("\n}\n").unwrap()];
        assert!(state.contains("build_no_redirect_client(&cfg)"), "{state}");
        let ensure = &lib[lib.find("async fn ensure_http_state(").unwrap()..];
        let ensure = &ensure[..ensure.find("\n}\n").unwrap()];
        assert!(ensure.contains("build_http_state("), "{ensure}");
    }
}
