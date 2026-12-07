//! The MSP tray icon (#13240 W03, spec §3): a partner-uploaded PNG that the
//! agent syncs in `prompt_branding_sync.trayIcon` as bytes checked against an
//! announced sha256. Assist never fetches an image itself.
//!
//! Assist checks the icon on its own, before any pixel decode and in this
//! order:
//!   1. `data` is at most the base64 length of [`TRAY_ICON_MAX_BYTES`];
//!   2. the decoded length equals `bytes` and is within the cap;
//!   3. the SHA-256 of the decoded bytes equals `sha256`;
//!   4. the PNG signature is present;
//!   5. IHDR declares a square image, each side 64-1,024 px.
//!
//! Only then does it decode. The output buffer is at most what a 1,024 x 1,024
//! RGBA image needs (4 MiB), and `png::Limits` holds the decoder's own
//! accounted buffers (line buffer, ancillary chunks, ICC profile, text) to the
//! same 4 MiB. The decoder's unfiltering window and inflate state are outside
//! that accounting; they are a few rows of a 1,024 px image. Any refusal
//! restores the Breeze icon (`icons/icon.png`, as a template image) and logs
//! one line naming the step, never the bytes. Steps 1-3 run when the sync
//! frame arrives ([`verify_frame`]); steps 4-5 and the decode run when the
//! icon is applied ([`decode_png`]), so every path to the tray passes both.
//!
//! Applying runs on the main thread ([`apply_tray_icon`] schedules it and
//! returns), in sync order: [`TrayIconQueue`] numbers each change and the main
//! thread applies a change only while it is the latest, so two syncs in a row
//! always end on the later one. An icon equal to the one last requested is not
//! decoded or set again.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::AppHandle;

use crate::ipc::prompt::PromptTrayIcon;

/// Server, agent and Assist cap: 64 KB (`TRAY_ICON_MAX_BYTES` in
/// `packages/shared/src/promptHost/schema.ts`).
pub const TRAY_ICON_MAX_BYTES: usize = 65_536;
pub const TRAY_ICON_MIN_SIDE: u32 = 64;
pub const TRAY_ICON_MAX_SIDE: u32 = 1_024;
/// The base64 length of [`TRAY_ICON_MAX_BYTES`] (padded standard alphabet).
pub const TRAY_ICON_MAX_DATA_LEN: usize = TRAY_ICON_MAX_BYTES.div_ceil(3) * 4;
/// What the largest allowed icon needs as 8-bit RGBA; the decoder's own
/// allocations and the output buffer are each held to it.
const MAX_RGBA_BYTES: usize = (TRAY_ICON_MAX_SIDE as usize) * (TRAY_ICON_MAX_SIDE as usize) * 4;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// The tray's id (tauri.conf.json `app.trayIcon`, the only tray).
const TRAY_ID: &str = "main";

/// How long the agent connection may be away, continuously, before the tray
/// goes back to the Breeze icon. Longer than an agent restart or upgrade, so
/// those keep the partner's icon.
pub const TRAY_ICON_AWAY_LIMIT: Duration = Duration::from_secs(5 * 60);

/// Whether the partner icon gives way to the Breeze icon: the connection has
/// been away since `away_since` (`None` = connected) for the whole limit.
pub fn tray_icon_lapsed(away_since: Option<Instant>, now: Instant) -> bool {
    away_since.is_some_and(|since| now.saturating_duration_since(since) >= TRAY_ICON_AWAY_LIMIT)
}

/// What the tray shows: the PNG's SHA-256, or `None` for the Breeze icon.
pub type IconKey = Option<[u8; 32]>;

pub fn icon_key(png: Option<&[u8]>) -> IconKey {
    use sha2::{Digest, Sha256};
    png.map(|p| Sha256::digest(p).into())
}

/// Numbers tray icon changes in the order they are requested and skips a
/// request for the icon already requested last.
#[derive(Debug)]
pub struct TrayIconQueue {
    latest: u64,
    /// The icon last requested; `None` when it is not known to be on the
    /// tray (a change could not be scheduled), so the next request applies.
    requested: Option<IconKey>,
}

impl Default for TrayIconQueue {
    /// The tray starts on the Breeze icon (tauri.conf.json `app.trayIcon`).
    fn default() -> Self {
        Self { latest: 0, requested: Some(None) }
    }
}

impl TrayIconQueue {
    /// The ticket for a change to `key`, or `None` when `key` is what was
    /// requested last (nothing to decode or set).
    pub fn request(&mut self, key: IconKey) -> Option<u64> {
        if self.requested == Some(key) {
            return None;
        }
        self.requested = Some(key);
        self.latest += 1;
        Some(self.latest)
    }

    /// Whether `ticket` is still the latest change: only then is it applied.
    pub fn is_current(&self, ticket: u64) -> bool {
        ticket == self.latest
    }

    /// The change for `ticket` did not reach the tray: the next request
    /// applies whatever it asks for.
    pub fn unknown(&mut self, ticket: u64) {
        if self.is_current(ticket) {
            self.requested = None;
        }
    }
}

/// One tray per process: its change queue.
static QUEUE: Mutex<TrayIconQueue> = Mutex::new(TrayIconQueue { latest: 0, requested: Some(None) });

fn queue() -> std::sync::MutexGuard<'static, TrayIconQueue> {
    QUEUE.lock().unwrap_or_else(|p| p.into_inner())
}

/// Why an icon was refused. The log line names the variant, never the bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    DataTooLong,
    NotBase64,
    LengthMismatch,
    OverByteCap,
    ShaMismatch,
    NotPng,
    BadHeader,
    NotSquare,
    TooSmall,
    TooLarge,
    Decode,
}

/// A decoded icon: `side` x `side` pixels of 8-bit RGBA.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayImage {
    pub rgba: Vec<u8>,
    pub side: u32,
}

/// Steps 1-3: the frame's `data` decodes to exactly `bytes` bytes, within the
/// cap, whose SHA-256 is `sha256`. Returns the PNG bytes.
pub fn verify_frame(icon: &PromptTrayIcon) -> Result<Vec<u8>, Refusal> {
    use base64::Engine as _;
    use sha2::{Digest, Sha256};
    if icon.data.len() > TRAY_ICON_MAX_DATA_LEN {
        return Err(Refusal::DataTooLong);
    }
    let png = base64::engine::general_purpose::STANDARD
        .decode(icon.data.as_bytes())
        .map_err(|_| Refusal::NotBase64)?;
    if png.len() as u64 != u64::from(icon.bytes) {
        return Err(Refusal::LengthMismatch);
    }
    if png.len() > TRAY_ICON_MAX_BYTES {
        return Err(Refusal::OverByteCap);
    }
    if hex::encode(Sha256::digest(&png)) != icon.sha256 {
        return Err(Refusal::ShaMismatch);
    }
    Ok(png)
}

/// Steps 4-5: the signature, then IHDR (the first chunk, 13 bytes) says a
/// square of 64-1,024 px. Returns the side.
fn check_header(png: &[u8]) -> Result<u32, Refusal> {
    if png.len() < PNG_SIGNATURE.len() || png[..8] != PNG_SIGNATURE {
        return Err(Refusal::NotPng);
    }
    // signature(8) + length(4) + "IHDR"(4) + data(13) + crc(4)
    if png.len() < 33 || png[8..12] != 13u32.to_be_bytes() || &png[12..16] != b"IHDR" {
        return Err(Refusal::BadHeader);
    }
    let width = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
    let height = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
    if width != height {
        return Err(Refusal::NotSquare);
    }
    if width < TRAY_ICON_MIN_SIDE {
        return Err(Refusal::TooSmall);
    }
    if width > TRAY_ICON_MAX_SIDE {
        return Err(Refusal::TooLarge);
    }
    Ok(width)
}

/// Steps 4-5 and the bounded decode.
pub fn decode_png(png: &[u8]) -> Result<TrayImage, Refusal> {
    let side = check_header(png)?;
    let limits = png::Limits { bytes: MAX_RGBA_BYTES };
    let mut decoder = png::Decoder::new_with_limits(std::io::Cursor::new(png), limits);
    // 8 bits per channel; palette and tRNS expanded.
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|_| Refusal::Decode)?;
    // The decoder re-reads IHDR: it must agree with the check above.
    if reader.info().size() != (side, side) {
        return Err(Refusal::Decode);
    }
    // The output buffer is ours, outside the decoder's limits: bound it too.
    let len = reader.output_buffer_size().filter(|&n| n <= MAX_RGBA_BYTES).ok_or(Refusal::Decode)?;
    let mut buf = vec![0u8; len];
    let frame = reader.next_frame(&mut buf).map_err(|_| Refusal::Decode)?;
    if frame.width != side || frame.height != side || frame.bit_depth != png::BitDepth::Eight {
        return Err(Refusal::Decode);
    }
    buf.truncate(frame.buffer_size());
    let pixels = (side as usize) * (side as usize);
    let rgba = match frame.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => buf.chunks_exact(3).flat_map(|p| [p[0], p[1], p[2], 0xFF]).collect(),
        png::ColorType::GrayscaleAlpha => buf.chunks_exact(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
        png::ColorType::Grayscale => buf.iter().flat_map(|&g| [g, g, g, 0xFF]).collect(),
        png::ColorType::Indexed => return Err(Refusal::Decode),
    };
    if rgba.len() != pixels * 4 {
        return Err(Refusal::Decode);
    }
    Ok(TrayImage { rgba, side })
}

/// The icon the tray shows for a frame's `trayIcon`: `None` (absent, or any
/// refusal) is the Breeze icon.
#[cfg(test)]
fn icon_for_frame(icon: Option<&PromptTrayIcon>) -> Option<TrayImage> {
    let png = icon.map(verify_frame)?.ok()?;
    decode_png(&png).ok()
}

/// The image to set and its template flag: a custom icon in full colour
/// (`false`), or, for `None` or a PNG that fails [`decode_png`], the Breeze
/// icon as a template image (`true`), so macOS tints it for a light or dark
/// menu bar.
fn tray_image(png: Option<&[u8]>) -> (tauri::image::Image<'static>, bool) {
    let custom = png.and_then(|p| match decode_png(p) {
        Ok(img) => Some(img),
        Err(why) => {
            eprintln!("[helper] tray icon refused ({why:?}); showing the Breeze icon");
            None
        }
    });
    match custom {
        Some(img) => (tauri::image::Image::new_owned(img.rgba, img.side, img.side), false),
        None => (tauri::include_image!("icons/icon.png"), true),
    }
}

/// Set the tray icon to `png` (`None` = the Breeze icon). Returns at once: the
/// decode and the set run on the main thread, in request order, and only the
/// latest request is applied. An unchanged icon is skipped.
pub fn apply_tray_icon(app: &AppHandle, png: Option<&[u8]>) {
    let Some(ticket) = queue().request(icon_key(png)) else { return };
    let png = png.map(<[u8]>::to_vec);
    let handle = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        if !queue().is_current(ticket) {
            return;
        }
        let Some(tray) = handle.tray_by_id(TRAY_ID) else { return };
        let (image, template) = tray_image(png.as_deref());
        if let Err(e) = tray.set_icon_with_as_template(Some(image), template) {
            eprintln!("[helper] Failed to set the tray icon: {e}");
        }
    });
    if let Err(e) = scheduled {
        queue().unknown(ticket);
        eprintln!("[helper] Failed to schedule the tray icon: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use sha2::{Digest, Sha256};

    const TRAY_FIXTURE: &str =
        include_str!("../../../../packages/shared/src/fixtures/prompt-host/v3/branding_sync.tray_icon.json");

    /// A `side` x `side` PNG of the given colour type, 8-bit, every pixel 0x7F.
    fn png_of(w: u32, h: u32, color: png::ColorType) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut out, w, h);
            enc.set_color(color);
            enc.set_depth(png::BitDepth::Eight);
            let mut writer = enc.write_header().unwrap();
            let channels = match color {
                png::ColorType::Grayscale => 1,
                png::ColorType::GrayscaleAlpha => 2,
                png::ColorType::Rgb => 3,
                _ => 4,
            };
            writer.write_image_data(&vec![0x7F; (w * h * channels) as usize]).unwrap();
        }
        out
    }

    fn rgba_png(side: u32) -> Vec<u8> {
        png_of(side, side, png::ColorType::Rgba)
    }

    fn frame_of(png: &[u8]) -> PromptTrayIcon {
        PromptTrayIcon {
            sha256: hex::encode(Sha256::digest(png)),
            bytes: png.len() as u32,
            data: base64::engine::general_purpose::STANDARD.encode(png),
        }
    }

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &b in bytes {
            crc ^= u32::from(b);
            for _ in 0..8 {
                crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
            }
        }
        !crc
    }

    /// `png` with IHDR rewritten to `w` x `h` and a correct CRC, so only the
    /// claimed size is wrong.
    fn with_ihdr_size(png: &[u8], w: u32, h: u32) -> Vec<u8> {
        let mut p = png.to_vec();
        p[16..20].copy_from_slice(&w.to_be_bytes());
        p[20..24].copy_from_slice(&h.to_be_bytes());
        let crc = crc32(&p[12..29]);
        p[29..33].copy_from_slice(&crc.to_be_bytes());
        p
    }

    #[test]
    fn tray_icon_accepts_a_valid_64_px_png() {
        let png = rgba_png(64);
        assert_eq!(verify_frame(&frame_of(&png)), Ok(png.clone()));
        let img = decode_png(&png).expect("a 64 x 64 RGBA PNG is accepted");
        assert_eq!(img.side, 64);
        assert_eq!(img.rgba.len(), 64 * 64 * 4);
        assert!(icon_for_frame(Some(&frame_of(&png))).is_some());
    }

    #[test]
    fn tray_icon_decodes_every_colour_type_to_rgba() {
        for color in [png::ColorType::Grayscale, png::ColorType::GrayscaleAlpha, png::ColorType::Rgb] {
            let img = decode_png(&png_of(64, 64, color)).unwrap_or_else(|e| panic!("{color:?}: {e:?}"));
            assert_eq!(img.rgba.len(), 64 * 64 * 4, "{color:?}");
            assert_eq!(&img.rgba[..4], &[0x7F, 0x7F, 0x7F, if color == png::ColorType::GrayscaleAlpha { 0x7F } else { 0xFF }]);
        }
    }

    #[test]
    fn tray_icon_accepts_the_largest_side() {
        let png = png_of(1024, 1024, png::ColorType::Grayscale);
        assert!(png.len() <= TRAY_ICON_MAX_BYTES);
        assert_eq!(decode_png(&png).map(|i| i.side), Ok(1024));
    }

    #[test]
    fn tray_icon_accepts_the_shared_fixture_frame() {
        let sync: crate::ipc::prompt::PromptBrandingSync = serde_json::from_str(TRAY_FIXTURE).unwrap();
        let icon = sync.tray_icon.as_ref().expect("the fixture carries a trayIcon");
        let png = verify_frame(icon).expect("the fixture's tray icon is consistent");
        assert_eq!(decode_png(&png).map(|i| i.side), Ok(64));
    }

    #[test]
    fn tray_icon_falls_back_on_bad_png() {
        let not_png = b"GIF89a, not a PNG at all, but long enough to have a header....".to_vec();
        assert_eq!(decode_png(&not_png), Err(Refusal::NotPng));
        assert_eq!(icon_for_frame(Some(&frame_of(&not_png))), None);
        assert_eq!(decode_png(&[]), Err(Refusal::NotPng));
        assert_eq!(decode_png(&PNG_SIGNATURE), Err(Refusal::BadHeader), "signature only");
        // A corrupted pixel stream after a valid header.
        let mut png = rgba_png(64);
        let idat = png.windows(4).position(|w| w == b"IDAT").unwrap();
        for b in &mut png[idat + 4..idat + 20] {
            *b ^= 0xA5;
        }
        assert_eq!(decode_png(&png), Err(Refusal::Decode));
    }

    #[test]
    fn tray_icon_falls_back_on_sha_mismatch() {
        let png = rgba_png(64);
        let mut f = frame_of(&png);
        f.sha256 = "0".repeat(64);
        assert_eq!(verify_frame(&f), Err(Refusal::ShaMismatch));
        assert_eq!(icon_for_frame(Some(&f)), None);
        // Uppercase hex is not the announced form.
        let mut f = frame_of(&png);
        f.sha256 = f.sha256.to_uppercase();
        assert_eq!(verify_frame(&f), Err(Refusal::ShaMismatch));
    }

    #[test]
    fn tray_icon_falls_back_on_length_mismatch() {
        let png = rgba_png(64);
        let mut f = frame_of(&png);
        f.bytes += 1;
        assert_eq!(verify_frame(&f), Err(Refusal::LengthMismatch));
        let mut f = frame_of(&png);
        f.data = "not base64!!".into();
        assert_eq!(verify_frame(&f), Err(Refusal::NotBase64));
    }

    #[test]
    fn tray_icon_falls_back_over_the_byte_cap() {
        // Data longer than the base64 of 65,536 bytes is refused before decoding.
        let big = vec![0u8; TRAY_ICON_MAX_BYTES + 3];
        assert!(frame_of(&big).data.len() > TRAY_ICON_MAX_DATA_LEN);
        assert_eq!(verify_frame(&frame_of(&big)), Err(Refusal::DataTooLong));
        // 65,537 bytes still fit that base64 length; the decoded length is
        // over the cap and refused.
        let one_over = vec![0u8; TRAY_ICON_MAX_BYTES + 1];
        assert_eq!(frame_of(&one_over).data.len(), TRAY_ICON_MAX_DATA_LEN);
        assert_eq!(verify_frame(&frame_of(&one_over)), Err(Refusal::OverByteCap));
        let at_cap = vec![0u8; TRAY_ICON_MAX_BYTES];
        // At the cap the length and hash checks pass; the signature does not.
        let png = verify_frame(&frame_of(&at_cap)).expect("65,536 bytes is within the cap");
        assert_eq!(decode_png(&png), Err(Refusal::NotPng));
    }

    #[test]
    fn tray_icon_falls_back_when_not_square() {
        assert_eq!(decode_png(&png_of(64, 32, png::ColorType::Rgba)), Err(Refusal::NotSquare));
        assert_eq!(decode_png(&png_of(128, 64, png::ColorType::Rgba)), Err(Refusal::NotSquare));
    }

    #[test]
    fn tray_icon_falls_back_on_32_px() {
        assert_eq!(decode_png(&rgba_png(32)), Err(Refusal::TooSmall));
        assert_eq!(decode_png(&rgba_png(63)), Err(Refusal::TooSmall));
    }

    #[test]
    fn tray_icon_falls_back_on_2048_px() {
        let png = png_of(2048, 2048, png::ColorType::Grayscale);
        assert!(png.len() <= TRAY_ICON_MAX_BYTES, "refused for its size, not its length");
        assert_eq!(decode_png(&png), Err(Refusal::TooLarge));
        assert_eq!(decode_png(&rgba_png(1025)), Err(Refusal::TooLarge));
    }

    #[test]
    fn tray_icon_falls_back_when_ihdr_claims_a_huge_size() {
        let png = rgba_png(64);
        // Refused at the header: nothing is allocated for it.
        assert_eq!(decode_png(&with_ihdr_size(&png, 0x7FFF_FFFF, 0x7FFF_FFFF)), Err(Refusal::TooLarge));
        assert_eq!(decode_png(&with_ihdr_size(&png, 0, 0)), Err(Refusal::TooSmall));
        // A header within the limits over a 64 px pixel stream: the decode
        // runs out of data and is refused.
        assert_eq!(decode_png(&with_ihdr_size(&png, 1024, 1024)), Err(Refusal::Decode));
    }

    #[test]
    fn tray_icon_falls_back_on_a_truncated_png() {
        let png = rgba_png(64);
        assert_eq!(decode_png(&png[..png.len() - 20]), Err(Refusal::Decode));
        assert_eq!(decode_png(&png[..30]), Err(Refusal::BadHeader), "IHDR cut short");
        let cut = &png[..png.len() / 2];
        assert_eq!(icon_for_frame(Some(&frame_of(cut))), None);
    }

    #[test]
    fn tray_icon_absent_is_the_breeze_icon() {
        assert_eq!(icon_for_frame(None), None);
    }

    /// No other code sets the tray icon: the chat badge and the menu rebuilds
    /// leave it as the last sync set it (custom or Breeze). This module sets
    /// the image and the template flag in one call.
    #[test]
    fn only_this_module_sets_the_tray_icon() {
        let own = include_str!("tray_icon.rs");
        let own = own.split("\nmod tests {").next().unwrap();
        assert!(own.contains(".set_icon_with_as_template("), "the icon and its template flag change together");
        assert!(!own.contains(".set_icon(") && !own.contains(".set_icon_as_template("));
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut stack = vec![src];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().is_some_and(|e| e == "rs") && !path.ends_with("tray_icon.rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    for needle in [".set_icon(", "set_icon_with_as_template(", "as_template("] {
                        assert!(!text.contains(needle), "{} calls {needle}", path.display());
                    }
                }
            }
        }
    }

    // --- PNG building blocks for hand-made files -------------------------

    fn chunk(ty: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut c = (data.len() as u32).to_be_bytes().to_vec();
        c.extend_from_slice(ty);
        c.extend_from_slice(data);
        let mut t = ty.to_vec();
        t.extend_from_slice(data);
        c.extend_from_slice(&crc32(&t).to_be_bytes());
        c
    }

    fn ihdr(w: u32, h: u32, depth: u8, color: u8, interlace: u8) -> Vec<u8> {
        let mut d = w.to_be_bytes().to_vec();
        d.extend_from_slice(&h.to_be_bytes());
        d.extend_from_slice(&[depth, color, 0, 0, interlace]);
        chunk(b"IHDR", &d)
    }

    /// A zlib stream of stored (uncompressed) deflate blocks.
    fn zlib_stored(raw: &[u8]) -> Vec<u8> {
        let mut out = vec![0x78, 0x01];
        let blocks: Vec<&[u8]> = if raw.is_empty() { vec![&[][..]] } else { raw.chunks(65_535).collect() };
        for (i, block) in blocks.iter().enumerate() {
            out.push(u8::from(i + 1 == blocks.len()));
            let len = block.len() as u16;
            out.extend(len.to_le_bytes());
            out.extend((!len).to_le_bytes());
            out.extend_from_slice(block);
        }
        let (mut a, mut b) = (1u32, 0u32);
        for &x in raw {
            a = (a + u32::from(x)) % 65_521;
            b = (b + a) % 65_521;
        }
        out.extend(((b << 16) | a).to_be_bytes());
        out
    }

    fn build(chunks: &[Vec<u8>]) -> Vec<u8> {
        let mut p = PNG_SIGNATURE.to_vec();
        for c in chunks {
            p.extend_from_slice(c);
        }
        p
    }

    /// `rows` scanlines of `row_bytes` bytes, filter type 0, every byte `fill`.
    fn rows(row_bytes: usize, rows: usize, fill: u8) -> Vec<u8> {
        let mut v = Vec::with_capacity((row_bytes + 1) * rows);
        for _ in 0..rows {
            v.push(0);
            v.extend(std::iter::repeat_n(fill, row_bytes));
        }
        v
    }

    fn png_with(header: Vec<u8>, before_idat: Vec<Vec<u8>>, raw: &[u8]) -> Vec<u8> {
        let mut c = vec![header];
        c.extend(before_idat);
        c.push(chunk(b"IDAT", &zlib_stored(raw)));
        c.push(chunk(b"IEND", &[]));
        build(&c)
    }

    fn plain_64(before_idat: Vec<Vec<u8>>) -> Vec<u8> {
        png_with(ihdr(64, 64, 8, 6, 0), before_idat, &rows(256, 64, 0x40))
    }

    #[test]
    fn tray_icon_accepts_palette_16_bit_interlaced_and_low_bit_gray() {
        // Palette without tRNS: opaque.
        let palette = png_with(
            ihdr(64, 64, 8, 3, 0),
            vec![chunk(b"PLTE", &[10, 20, 30, 40, 50, 60])],
            &rows(64, 64, 1),
        );
        assert_eq!(decode_png(&palette).map(|i| i.rgba[..4].to_vec()), Ok(vec![40, 50, 60, 0xFF]));
        // Palette with tRNS: alpha from tRNS.
        let trns = png_with(
            ihdr(64, 64, 8, 3, 0),
            vec![chunk(b"PLTE", &[10, 20, 30, 40, 50, 60]), chunk(b"tRNS", &[0x80, 0x20])],
            &rows(64, 64, 1),
        );
        assert_eq!(decode_png(&trns).map(|i| i.rgba[..4].to_vec()), Ok(vec![40, 50, 60, 0x20]));
        // 16 bits per channel, stripped to 8.
        let rgba16 = png_with(ihdr(64, 64, 16, 6, 0), vec![], &rows(512, 64, 0xAB));
        assert_eq!(decode_png(&rgba16).map(|i| (i.side, i.rgba[..4].to_vec())), Ok((64, vec![0xAB; 4])));
        // 1-, 2- and 4-bit gray, expanded to 8 bits.
        for (depth, row_bytes) in [(1u8, 8usize), (2, 16), (4, 32)] {
            let gray = png_with(ihdr(64, 64, depth, 0, 0), vec![], &rows(row_bytes, 64, 0xFF));
            let img = decode_png(&gray).unwrap_or_else(|e| panic!("{depth}-bit gray: {e:?}"));
            assert_eq!(&img.rgba[..4], &[0xFF, 0xFF, 0xFF, 0xFF], "{depth}-bit gray");
        }
        // Adam7 interlaced 8-bit gray.
        let mut raw = Vec::new();
        for (x0, y0, dx, dy) in [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)] {
            let (w, h) = ((64usize - x0).div_ceil(dx), (64usize - y0).div_ceil(dy));
            raw.extend(rows(w, h, 0x33));
        }
        let interlaced = png_with(ihdr(64, 64, 8, 0, 1), vec![], &raw);
        let img = decode_png(&interlaced).expect("an interlaced PNG is accepted");
        assert!(img.rgba.chunks_exact(4).all(|p| p == [0x33, 0x33, 0x33, 0xFF]));
    }

    #[test]
    fn tray_icon_refuses_a_second_ihdr_and_an_apng_frame_larger_than_ihdr() {
        assert!(decode_png(&plain_64(vec![])).is_ok(), "the base file is valid");
        assert_eq!(decode_png(&plain_64(vec![ihdr(2048, 2048, 8, 6, 0)])), Err(Refusal::Decode));
        let actl = [1u32.to_be_bytes(), 0u32.to_be_bytes()].concat();
        let fctl = |side: u32| {
            let mut f = 0u32.to_be_bytes().to_vec();
            f.extend(side.to_be_bytes());
            f.extend(side.to_be_bytes());
            f.extend([0u8; 8]);
            f.extend([0, 1, 0, 1, 0, 0]);
            f
        };
        assert!(decode_png(&plain_64(vec![chunk(b"acTL", &actl), chunk(b"fcTL", &fctl(64))])).is_ok(), "a matching APNG frame");
        assert_eq!(decode_png(&plain_64(vec![chunk(b"acTL", &actl), chunk(b"fcTL", &fctl(1024))])), Err(Refusal::Decode));
    }

    /// The decoder's own buffers are held to [`MAX_RGBA_BYTES`]: an ancillary
    /// chunk larger than that is refused, one well under it is not. (With the
    /// crate's default limit of 64 MiB the large chunk would be read in.)
    #[test]
    fn tray_icon_decoder_limits_bound_ancillary_chunks() {
        let text = |len: usize| {
            let mut t = b"k\0".to_vec();
            t.extend(std::iter::repeat_n(b'a', len));
            chunk(b"tEXt", &t)
        };
        assert!(decode_png(&plain_64(vec![text(64 * 1024)])).is_ok());
        assert_eq!(decode_png(&plain_64(vec![text(MAX_RGBA_BYTES + 1024 * 1024)])), Err(Refusal::Decode));
    }

    #[test]
    fn tray_image_sets_the_template_flag_for_the_breeze_icon_only() {
        let (custom, template) = tray_image(Some(&rgba_png(64)));
        assert!(!template, "a partner icon is drawn in its own colours");
        assert_eq!((custom.width(), custom.height()), (64, 64));
        let (breeze, template) = tray_image(None);
        assert!(template, "the Breeze icon is a template image");
        assert_eq!((breeze.width(), breeze.height()), (512, 512));
        let (refused, template) = tray_image(Some(b"not a png"));
        assert!(template);
        assert_eq!(refused.rgba(), breeze.rgba(), "a refused icon falls back to the Breeze icon");
    }

    #[test]
    fn tray_icon_queue_orders_and_skips_unchanged_icons() {
        let a = rgba_png(64);
        let b = rgba_png(65);
        let mut q = TrayIconQueue::default();
        assert_eq!(q.request(icon_key(None)), None, "none -> none: the tray starts on the Breeze icon");
        let first = q.request(icon_key(Some(&a))).expect("a new icon is applied");
        assert_eq!(q.request(icon_key(Some(&a))), None, "the same sha is not applied twice");
        let second = q.request(icon_key(Some(&b))).expect("a different icon is applied");
        assert!(second > first);
        // Whatever order the main thread runs them in, only the later one applies.
        assert!(!q.is_current(first));
        assert!(q.is_current(second));
        let third = q.request(icon_key(None)).expect("back to the Breeze icon");
        assert!(!q.is_current(second) && q.is_current(third));
        // A change that could not be scheduled is retried by the next request.
        q.unknown(third);
        assert!(q.request(icon_key(None)).is_some());
        assert_eq!(icon_key(Some(&a)), icon_key(Some(&a.clone())));
        assert_ne!(icon_key(Some(&a)), icon_key(None));
    }

    #[test]
    fn tray_icon_lapses_after_five_minutes_away() {
        let t0 = std::time::Instant::now();
        let at = |secs: u64| t0 + std::time::Duration::from_secs(secs);
        assert_eq!(TRAY_ICON_AWAY_LIMIT, std::time::Duration::from_secs(300));
        // (away since, now) -> restore the Breeze icon?
        assert!(!tray_icon_lapsed(None, at(10_000)), "connected");
        assert!(!tray_icon_lapsed(Some(t0), t0), "just disconnected");
        assert!(!tray_icon_lapsed(Some(t0), at(299)), "a short disconnect keeps the icon");
        assert!(tray_icon_lapsed(Some(t0), at(300)), "five continuous minutes away");
        assert!(tray_icon_lapsed(Some(t0), at(3_600)));
        assert!(!tray_icon_lapsed(Some(at(200)), at(400)), "the clock restarts at each disconnect");
    }

}
