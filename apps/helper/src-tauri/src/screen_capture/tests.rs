use super::*;

// ── Which window may ask ────────────────────────────────────────────────

#[test]
fn only_the_main_window_may_capture() {
    assert!(capture_window_allowed("main"));
    for other in [
        "",
        "Main",
        "main ",
        "mainx",
        "main-2",
        "consent",
        "session-banner",
        "message-1",
        "chat-1",
        "prompt-0123abcd",
        "caller-verify-11111111-1111-4111-8111-111111111111",
    ] {
        assert!(!capture_window_allowed(other), "{other:?}");
    }
}

// ── One capture at a time ───────────────────────────────────────────────

#[test]
fn a_second_capture_while_one_runs_is_busy() {
    let gate = CaptureGate::new();
    let first = gate.begin();
    assert!(first.is_some());
    assert!(gate.begin().is_none(), "a second click while the dialog is open is busy");
    drop(first);
    assert!(gate.begin().is_some(), "the gate opens again when the capture ends");
}

#[test]
fn the_gate_opens_again_after_a_panic() {
    let gate = std::sync::Arc::new(CaptureGate::new());
    let g = gate.clone();
    let _ = std::thread::spawn(move || {
        let _turn = g.begin().unwrap();
        panic!("the capture failed");
    })
    .join();
    assert!(gate.begin().is_some());
}

// ── The portal's answer: a local absolute file only ────────────────────

#[test]
fn a_local_absolute_file_uri_is_accepted() {
    assert_eq!(
        local_file_path("file:///home/dana/Pictures/Screenshots/Screenshot.png"),
        Some(PathBuf::from("/home/dana/Pictures/Screenshots/Screenshot.png"))
    );
    // Spaces and non-ASCII names arrive percent-encoded.
    assert_eq!(
        local_file_path("file:///home/dana/Bilder/Bildschirmfoto%20vom%202026-12-07%20%C3%BC.png"),
        Some(PathBuf::from("/home/dana/Bilder/Bildschirmfoto vom 2026-12-07 ü.png"))
    );
    assert_eq!(
        local_file_path("file:///tmp/a%2Db.png"),
        Some(PathBuf::from("/tmp/a-b.png"))
    );
}

#[test]
fn anything_else_from_the_portal_is_refused() {
    for uri in [
        "",
        "/home/dana/shot.png",
        "shot.png",
        "file:shot.png",
        "file:/home/dana/shot.png",
        "file://localhost/home/dana/shot.png",
        "file://evil.example/home/dana/shot.png",
        "file:////server/share/shot.png",
        "FILE:///home/dana/shot.png",
        "http://example.com/shot.png",
        "https:///home/dana/shot.png",
        "smb:///home/dana/shot.png",
        "file:///home/dana/shot.png?x=1",
        "file:///home/dana/shot.png#x",
        "file:///home/dana/../../etc/passwd",
        "file:///home/dana/./shot.png",
        "file:///home/dana/%2E%2E/shot.png",
        "file:///home/dana/%2e%2e/shot.png",
        "file:///home/dana%2Fother/shot.png",
        "file:///home/dana%2fother/shot.png",
        "file:///home/dana/shot%00.png",
        "file:///home/dana/shot%.png",
        "file:///home/dana/shot%G0.png",
        "file:///home/dana/shot%2.png",
        "file:///home//dana/shot.png",
        "file:///home/dana/",
        "file:///",
        "file:///home/dana/shot\n.png",
        "file:///home/dana/shot\\x.png",
    ] {
        assert_eq!(local_file_path(uri), None, "{uri:?}");
    }
}

// ── Reading the file the portal wrote ───────────────────────────────────

fn png_head(width: u32, height: u32) -> Vec<u8> {
    let mut b = PNG_SIGNATURE.to_vec();
    b.extend_from_slice(&13u32.to_be_bytes());
    b.extend_from_slice(b"IHDR");
    b.extend_from_slice(&width.to_be_bytes());
    b.extend_from_slice(&height.to_be_bytes());
    b.extend_from_slice(&[8, 6, 0, 0, 0]);
    b.extend_from_slice(&[0, 0, 0, 0]); // crc: not checked here; the webview decodes
    b
}

#[test]
fn the_header_says_png_within_the_declared_size_limits() {
    assert_eq!(check_png_header(&png_head(1920, 1080)), Ok((1920, 1080)));
    assert_eq!(check_png_header(&png_head(MAX_SIDE, 6_000)), Ok((MAX_SIDE, 6_000)));
    assert_eq!(check_png_header(&png_head(MAX_SIDE + 1, 10)), Err(ReadRefusal::DimensionsTooLarge));
    assert_eq!(check_png_header(&png_head(10, MAX_SIDE + 1)), Err(ReadRefusal::DimensionsTooLarge));
    // 10,001 x 10,000 is above 100 megapixels while each side is allowed.
    assert_eq!(check_png_header(&png_head(10_001, 10_000)), Err(ReadRefusal::DimensionsTooLarge));
    assert_eq!(check_png_header(&png_head(0, 10)), Err(ReadRefusal::BadHeader));
    assert_eq!(check_png_header(&png_head(10, 0)), Err(ReadRefusal::BadHeader));

    let mut jpeg = png_head(10, 10);
    jpeg[..3].copy_from_slice(&[0xFF, 0xD8, 0xFF]);
    assert_eq!(check_png_header(&jpeg), Err(ReadRefusal::NotPng));
    assert_eq!(check_png_header(&png_head(10, 10)[..20]), Err(ReadRefusal::BadHeader));
    let mut not_ihdr = png_head(10, 10);
    not_ihdr[12..16].copy_from_slice(b"IDAT");
    assert_eq!(check_png_header(&not_ihdr), Err(ReadRefusal::BadHeader));
    let mut long_ihdr = png_head(10, 10);
    long_ihdr[8..12].copy_from_slice(&14u32.to_be_bytes());
    assert_eq!(check_png_header(&long_ihdr), Err(ReadRefusal::BadHeader));
}

#[test]
fn the_bounded_read_stops_one_byte_past_the_cap() {
    let mut body = png_head(10, 10);
    body.resize(100, 0xAB);
    // Declared 100, cap 100: read whole.
    let got = read_bounded(std::io::Cursor::new(body.clone()), 100).unwrap();
    assert_eq!(got, body);
    // The file grew after fstat: more than the cap is refused, and no more
    // than cap + 1 bytes are read to find out.
    let mut grown = body.clone();
    grown.resize(10_000, 0xCD);
    let mut reader = CountingReader { inner: std::io::Cursor::new(grown), read: 0 };
    assert_eq!(read_bounded(&mut reader, 100), Err(ReadRefusal::TooLarge));
    assert!(reader.read <= 101, "read {} bytes", reader.read);
}

struct CountingReader<R> {
    inner: R,
    read: usize,
}
impl<R: std::io::Read> std::io::Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read += n;
        Ok(n)
    }
}

#[cfg(unix)]
mod files {
    use super::*;
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;

    fn dir() -> PathBuf {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let d = std::env::temp_dir().join(format!(
            "breeze-capture-test-{}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir(&d).unwrap();
        d
    }

    fn write(path: &Path, bytes: &[u8]) {
        std::fs::File::create(path).unwrap().write_all(bytes).unwrap();
    }

    #[test]
    fn a_png_file_is_read_and_left_where_it_is() {
        let d = dir();
        let p = d.join("Screenshot.png");
        let mut body = png_head(640, 480);
        body.extend_from_slice(b"rest of the image");
        write(&p, &body);
        assert_eq!(read_capture(&p, 1024), Ok(body));
        assert!(p.exists(), "the portal's file is never deleted or moved");
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_symlink_leaf_is_refused() {
        let d = dir();
        let real = d.join("real.png");
        write(&real, &png_head(10, 10));
        let link = d.join("Screenshot.png");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert_eq!(read_capture(&link, 1024), Err(ReadRefusal::Open));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_directory_or_a_fifo_is_refused_without_blocking() {
        let d = dir();
        assert_eq!(read_capture(&d, 1024), Err(ReadRefusal::NotRegular));
        let fifo = d.join("Screenshot.png");
        let c = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        // A FIFO with no writer would block a plain open. The open runs on
        // its own thread, so a regression fails here instead of hanging.
        let (tx, rx) = std::sync::mpsc::channel();
        let path = fifo.clone();
        std::thread::spawn(move || {
            let _ = tx.send(read_capture(&path, 1024));
        });
        let got = rx.recv_timeout(std::time::Duration::from_secs(5));
        // Unblock a stuck open (if any) before asserting, so the thread ends.
        if got.is_err() {
            let _ = std::fs::OpenOptions::new().write(true).custom_flags(libc::O_NONBLOCK).open(&fifo);
        }
        assert_eq!(got, Ok(Err(ReadRefusal::NotRegular)), "the FIFO open must not block");
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_missing_file_is_refused() {
        let d = dir();
        assert_eq!(read_capture(&d.join("gone.png"), 1024), Err(ReadRefusal::Open));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn an_oversize_file_is_refused_by_its_size_before_reading() {
        let d = dir();
        let p = d.join("Screenshot.png");
        let f = std::fs::File::create(&p).unwrap();
        f.set_len(1025).unwrap(); // sparse: nothing to read even if we tried
        assert_eq!(read_capture(&p, 1024), Err(ReadRefusal::TooLarge));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_file_that_is_not_png_or_declares_too_much_is_refused() {
        let d = dir();
        let p = d.join("Screenshot.png");
        write(&p, b"GIF89a this is not a png at all, not even close");
        assert_eq!(read_capture(&p, 1024), Err(ReadRefusal::NotPng));
        write(&p, &png_head(20_000, 10));
        assert_eq!(read_capture(&p, 1024), Err(ReadRefusal::DimensionsTooLarge));
        write(&p, &PNG_SIGNATURE);
        assert_eq!(read_capture(&p, 1024), Err(ReadRefusal::BadHeader));
        std::fs::remove_dir_all(d).unwrap();
    }
}

// ── What the webview is told ────────────────────────────────────────────

fn ok_png(_: &Path) -> Result<Vec<u8>, ReadRefusal> {
    Ok(png_head(4, 4))
}

#[test]
fn a_picked_local_png_becomes_the_image() {
    let out = outcome_for(PortalEnd::Picked("file:///tmp/Screenshot.png".into()), ok_png);
    match out {
        CaptureOutcome::Image { data_base64, content_type } => {
            assert_eq!(content_type, "image/png");
            use base64::Engine as _;
            let bytes = base64::engine::general_purpose::STANDARD.decode(data_base64).unwrap();
            assert_eq!(bytes, png_head(4, 4));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn every_other_end_maps_to_one_plain_outcome() {
    let never = |_: &Path| -> Result<Vec<u8>, ReadRefusal> { panic!("nothing is read") };
    assert_eq!(outcome_for(PortalEnd::Cancelled, never), CaptureOutcome::Cancelled);
    assert_eq!(outcome_for(PortalEnd::NoBackend, never), CaptureOutcome::Unavailable);
    assert_eq!(outcome_for(PortalEnd::Refused, never), CaptureOutcome::Failed);
    assert_eq!(outcome_for(PortalEnd::Broken, never), CaptureOutcome::Failed);
    assert_eq!(outcome_for(PortalEnd::TimedOut, never), CaptureOutcome::Failed);
    // A URI that is not a local absolute file is never opened.
    assert_eq!(
        outcome_for(PortalEnd::Picked("https://example.com/a.png".into()), never),
        CaptureOutcome::Failed
    );
    for refusal in [
        ReadRefusal::Open,
        ReadRefusal::NotRegular,
        ReadRefusal::TooLarge,
        ReadRefusal::NotPng,
        ReadRefusal::BadHeader,
        ReadRefusal::DimensionsTooLarge,
        ReadRefusal::Io,
    ] {
        assert_eq!(
            outcome_for(PortalEnd::Picked("file:///tmp/a.png".into()), |_| Err(refusal)),
            CaptureOutcome::Failed,
            "{refusal:?}"
        );
    }
}

#[test]
fn the_outcome_serialises_as_the_webview_reads_it() {
    let v = |o: CaptureOutcome| serde_json::to_value(o).unwrap();
    assert_eq!(v(CaptureOutcome::Cancelled), serde_json::json!({ "outcome": "cancelled" }));
    assert_eq!(v(CaptureOutcome::Unavailable), serde_json::json!({ "outcome": "unavailable" }));
    assert_eq!(v(CaptureOutcome::Failed), serde_json::json!({ "outcome": "failed" }));
    assert_eq!(v(CaptureOutcome::Busy), serde_json::json!({ "outcome": "busy" }));
    assert_eq!(
        v(CaptureOutcome::Image { data_base64: "iVBO".into(), content_type: "image/png" }),
        serde_json::json!({ "outcome": "image", "dataBase64": "iVBO", "contentType": "image/png" })
    );
}

// ── The native deadline ─────────────────────────────────────────────────

#[test]
fn the_deadline_is_two_minutes() {
    assert_eq!(CAPTURE_DEADLINE, std::time::Duration::from_secs(120));
}

#[tokio::test(start_paused = true)]
async fn a_dialog_left_open_past_the_deadline_ends() {
    let never = std::future::pending::<PortalEnd>();
    let started = tokio::time::Instant::now();
    assert_eq!(with_deadline(never, CAPTURE_DEADLINE).await, None);
    assert_eq!(started.elapsed(), CAPTURE_DEADLINE);
}

#[tokio::test(start_paused = true)]
async fn an_answer_before_the_deadline_is_kept() {
    let answer = async {
        tokio::time::sleep(std::time::Duration::from_secs(119)).await;
        PortalEnd::Cancelled
    };
    assert_eq!(with_deadline(answer, CAPTURE_DEADLINE).await, Some(PortalEnd::Cancelled));
}

// ── The portal's targets ────────────────────────────────────────────────

#[test]
fn area_and_window_are_asked_for_where_the_portal_offers_them() {
    // Bits: 1 screen, 2 window, 4 area, 8 active window.
    assert_eq!(wanted_targets(1 | 2 | 4 | 8), Some(2 | 4));
    assert_eq!(wanted_targets(1 | 4), Some(4));
    assert_eq!(wanted_targets(2), Some(2));
    assert_eq!(wanted_targets(1), None, "screen only: leave the choice to the dialog");
    assert_eq!(wanted_targets(0), None);
}

#[test]
fn the_request_path_names_the_sender_as_the_portal_does() {
    assert_eq!(
        request_parent_path(":1.42"),
        Some("/org/freedesktop/portal/desktop/request/1_42".to_string())
    );
    assert_eq!(request_parent_path("1.42"), None, "a unique name starts with ':'");
    assert_eq!(request_parent_path(":1.4/2"), None);
}

#[test]
fn child_requests_are_read_from_introspection() {
    let xml = r#"<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node>
  <interface name="org.freedesktop.DBus.Introspectable"/>
  <node name="ashpd_abc123"/>
  <node name="other_9"/>
  <node name="../evil"/>
  <node name=""/>
</node>"#;
    assert_eq!(child_nodes(xml), vec!["ashpd_abc123".to_string(), "other_9".to_string()]);
}

// ── Source-level contracts ──────────────────────────────────────────────

fn prod(src: &'static str) -> &'static str {
    src.split("\n#[cfg(test)]\nmod tests;").next().unwrap()
}

#[test]
fn both_commands_refuse_every_window_but_main() {
    let src = prod(include_str!("mod.rs"));
    for name in ["capture_available", "capture_screen"] {
        let start = src.find(&format!("fn {name}(")).unwrap_or_else(|| panic!("{name} missing"));
        let end = src[start..].find("\n}\n").unwrap() + start;
        let body = &src[start..end];
        assert!(body.contains("deny_message_window(window.label())"), "{name}");
        assert!(body.contains("capture_window_allowed(window.label())"), "{name}");
    }
}

#[test]
fn no_capability_grants_or_names_the_capture_commands() {
    // App commands are gated in Rust by the exact window label (build.rs
    // declares no app ACL); no capability file may suggest otherwise.
    for (file, text) in [
        ("default.json", include_str!("../../capabilities/default.json")),
        ("endpoint-chat.json", include_str!("../../capabilities/endpoint-chat.json")),
        ("message-card.json", include_str!("../../capabilities/message-card.json")),
        ("prompt-card.json", include_str!("../../capabilities/prompt-card.json")),
    ] {
        assert!(!text.contains("capture"), "{file}");
    }
    assert_eq!(include_str!("../../build.rs").trim(), "fn main() {\n    tauri_build::build()\n}");
}

#[test]
fn ashpd_is_linux_only_with_exactly_tokio_and_screenshot() {
    let toml = include_str!("../../Cargo.toml");
    let lines: Vec<&str> = toml.lines().filter(|l| l.trim_start().starts_with("ashpd")).collect();
    assert_eq!(
        lines,
        vec![r#"ashpd = { version = "=0.14.3", default-features = false, features = ["tokio", "screenshot"] }"#]
    );
    let at = toml.find(lines[0]).unwrap();
    let table = toml[..at].rfind("\n[").unwrap();
    assert!(
        toml[table..].starts_with("\n[target.'cfg(target_os = \"linux\")'.dependencies]"),
        "ashpd sits under the Linux target table"
    );
    assert!(toml[table + 1..at].find("\n[").is_none());
}

#[test]
fn nothing_here_logs_a_path_or_image_bytes() {
    for src in [prod(include_str!("mod.rs")), include_str!("linux.rs")] {
        for needle in ["println!", "eprintln!", "log::", "tracing::", "dbg!"] {
            assert!(!src.contains(needle), "{needle}");
        }
    }
}

// ── The lock file changes only what ashpd needs ─────────────────────────

#[test]
fn dirs_sys_keeps_mains_windows_sys() {
    let lock = include_str!("../../Cargo.lock");
    let start = lock.find("[[package]]\nname = \"dirs-sys\"\n").expect("dirs-sys is locked");
    let block = &lock[start..];
    let block = &block[..block[1..].find("[[package]]").map_or(block.len(), |i| i + 1)];
    assert!(block.contains("\n \"windows-sys 0.61.2\",\n"), "{block}");
}

// ── A Wayland export that outlives its waiter is undone ────────────────

#[test]
fn a_result_whose_waiter_is_waiting_is_delivered_and_kept() {
    let (tx, mut rx) = tokio::sync::oneshot::channel::<u8>();
    let undone = std::cell::Cell::new(false);
    deliver_or_undo(7, tx, |_| true, || undone.set(true));
    assert_eq!(rx.try_recv(), Ok(7));
    assert!(!undone.get());
}

#[test]
fn a_result_whose_waiter_gave_up_is_undone_at_once() {
    let (tx, rx) = tokio::sync::oneshot::channel::<u8>();
    drop(rx);
    let undone = std::cell::Cell::new(false);
    deliver_or_undo(7, tx, |v| *v == 7, || undone.set(true));
    assert!(undone.get(), "an export nobody will un-export is undone here");
}

#[test]
fn a_result_with_nothing_to_undo_is_simply_dropped() {
    let (tx, rx) = tokio::sync::oneshot::channel::<u8>();
    drop(rx);
    let undone = std::cell::Cell::new(false);
    deliver_or_undo(7, tx, |_| false, || undone.set(true));
    assert!(!undone.get());
}

// ── The file read has a deadline ────────────────────────────────────────

#[test]
fn the_read_deadline_is_ten_seconds() {
    assert_eq!(READ_DEADLINE, std::time::Duration::from_secs(10));
}

#[tokio::test]
async fn a_read_that_blocks_past_its_deadline_fails_and_releases_the_turn() {
    let gate = CaptureGate::new();
    let (release, wait) = std::sync::mpsc::channel::<()>();
    let started = std::time::Instant::now();
    let out = capture_with(
        &gate,
        async { PortalEnd::Picked("file:///tmp/Screenshot.png".into()) },
        move |_| {
            let _ = wait.recv(); // blocks until the test lets it go
            Ok(png_head(4, 4))
        },
        std::time::Duration::from_millis(100),
    )
    .await;
    assert_eq!(out, CaptureOutcome::Failed);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert!(gate.begin().is_some(), "the capture turn is released");
    // The late result has nowhere to go: it is discarded.
    release.send(()).unwrap();
}

#[tokio::test]
async fn a_read_within_its_deadline_gives_the_image() {
    let gate = CaptureGate::new();
    let out = capture_with(
        &gate,
        async { PortalEnd::Picked("file:///tmp/Screenshot.png".into()) },
        |_| Ok(png_head(4, 4)),
        std::time::Duration::from_secs(5),
    )
    .await;
    assert!(matches!(out, CaptureOutcome::Image { .. }), "{out:?}");
    assert!(gate.begin().is_some());
}

#[tokio::test]
async fn a_second_capture_while_the_portal_is_open_is_busy() {
    let gate = CaptureGate::new();
    let (answer, portal) = tokio::sync::oneshot::channel::<PortalEnd>();
    let first = capture_with(
        &gate,
        async move { portal.await.unwrap_or(PortalEnd::Broken) },
        |_| Ok(png_head(4, 4)),
        std::time::Duration::from_secs(5),
    );
    tokio::pin!(first);
    assert!(futures_util::poll!(first.as_mut()).is_pending());
    let second = capture_with(&gate, async { PortalEnd::Cancelled }, |_| Ok(vec![]), std::time::Duration::from_secs(5)).await;
    assert_eq!(second, CaptureOutcome::Busy);
    answer.send(PortalEnd::Cancelled).unwrap();
    assert_eq!(first.await, CaptureOutcome::Cancelled);
}

// ── The probe survives a cold portal start ──────────────────────────────

#[tokio::test(start_paused = true)]
async fn a_probe_that_times_out_once_is_tried_again_once() {
    let calls = std::cell::Cell::new(0);
    let yes = probe_twice(
        || {
            calls.set(calls.get() + 1);
            let first = calls.get() == 1;
            async move {
                if first {
                    std::future::pending::<bool>().await
                } else {
                    true
                }
            }
        },
        std::time::Duration::from_secs(3),
        std::time::Duration::from_secs(2),
    )
    .await;
    assert!(yes);
    assert_eq!(calls.get(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_probe_that_answers_is_not_retried_and_the_retry_is_bounded() {
    let calls = std::cell::Cell::new(0);
    let no = probe_twice(
        || {
            calls.set(calls.get() + 1);
            async { false }
        },
        std::time::Duration::from_secs(3),
        std::time::Duration::from_secs(2),
    )
    .await;
    assert!(!no);
    assert_eq!(calls.get(), 1, "a plain no is final");

    let calls = std::cell::Cell::new(0);
    let started = tokio::time::Instant::now();
    let never = probe_twice(
        || {
            calls.set(calls.get() + 1);
            std::future::pending::<bool>()
        },
        std::time::Duration::from_secs(3),
        std::time::Duration::from_secs(2),
    )
    .await;
    assert!(!never);
    assert_eq!(calls.get(), 2, "one retry, no more");
    assert_eq!(started.elapsed(), std::time::Duration::from_secs(8));
}
