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
//! restores the Breeze icon ([`breeze_icon`], as a template image) and logs
//! one line naming the step, never the bytes. Steps 1-3 run when the sync
//! frame arrives ([`verify_frame`]); steps 4-5 and the decode run when the
//! icon is applied ([`decode_png`]), so every path to the tray passes both.
//!
//! Applying runs on the main thread ([`apply_tray_icon`] schedules it and
//! returns), in sync order: [`TrayIconQueue`] numbers each change and the main
//! thread applies a change only while it is the latest, so two syncs in a row
//! always end on the later one. An icon equal to the one last requested is not
//! decoded or set again.
//!
//! While the person has unread request replies (W08 Task 35,
//! [`set_tray_badge`]), a dot is drawn over whichever icon is current
//! ([`badge_rgba`]); it goes when the count is back to zero.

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
    /// The icon and badge last requested; `None` when it is not known to be
    /// on the tray (a change could not be scheduled), so the next request
    /// applies.
    requested: Option<(IconKey, bool)>,
}

impl Default for TrayIconQueue {
    /// The tray starts on the Breeze icon (tauri.conf.json `app.trayIcon`), with no badge.
    fn default() -> Self {
        Self { latest: 0, requested: Some((None, false)) }
    }
}

impl TrayIconQueue {
    /// The ticket for a change to `key` without the badge, or `None` when
    /// that is what was requested last (nothing to decode or set).
    #[cfg(test)]
    pub fn request(&mut self, key: IconKey) -> Option<u64> {
        self.request_badged(key, false)
    }

    /// The ticket for a change to `key` with or without the badge, or `None`
    /// when that is what was requested last.
    pub fn request_badged(&mut self, key: IconKey, badged: bool) -> Option<u64> {
        if self.requested == Some((key, badged)) {
            return None;
        }
        self.requested = Some((key, badged));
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
static QUEUE: Mutex<TrayIconQueue> = Mutex::new(TrayIconQueue { latest: 0, requested: Some((None, false)) });

fn queue() -> std::sync::MutexGuard<'static, TrayIconQueue> {
    QUEUE.lock().unwrap_or_else(|p| p.into_inner())
}

/// What the tray should show: the synced PNG (`None` = the Breeze icon) and
/// whether the unread badge is on. Both setters change one half and apply the
/// pair, so the badge always sits on the current icon.
struct Wanted {
    png: Option<Vec<u8>>,
    badged: bool,
}

static WANTED: Mutex<Wanted> = Mutex::new(Wanted { png: None, badged: false });

fn wanted() -> std::sync::MutexGuard<'static, Wanted> {
    WANTED.lock().unwrap_or_else(|p| p.into_inner())
}

/// The badge fill (red) and its ring (white): the ring separates the dot from
/// a dark menu bar or a dark partner icon, the fill from a light one.
pub const BADGE_FILL: [u8; 4] = [0xE5, 0x48, 0x4D, 0xFF];
pub const BADGE_RING: [u8; 4] = [0xFF, 0xFF, 0xFF, 0xFF];

/// Draw the unread badge into an RGBA buffer of `width` x `height`: a filled
/// dot with a contrasting ring, inside the top-right quarter. A buffer whose
/// length does not match the size is left as it is.
pub fn badge_rgba(rgba: &mut [u8], width: u32, height: u32) {
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || w.checked_mul(h).and_then(|n| n.checked_mul(4)) != Some(rgba.len()) {
        return;
    }
    let side = w.min(h) as f32;
    // The quarter is x in [w/2, w), y in [0, h/2); the dot's outer edge stays
    // inside it with a margin.
    let (cx, cy) = (w as f32 * 0.75, h as f32 * 0.25);
    let outer = side * 0.22;
    let inner = outer - (side / 16.0).max(1.0);
    for y in 0..h / 2 {
        for x in w / 2..w {
            let (dx, dy) = (x as f32 + 0.5 - cx, y as f32 + 0.5 - cy);
            let d = (dx * dx + dy * dy).sqrt();
            let colour = if d < inner {
                BADGE_FILL
            } else if d < outer {
                BADGE_RING
            } else {
                continue;
            };
            let at = (y * w + x) * 4;
            rgba[at..at + 4].copy_from_slice(&colour);
        }
    }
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
/// menu bar. With `badged`, the unread dot is drawn over it and the image
/// keeps its colours (a template image would drop the dot's).
fn tray_image(png: Option<&[u8]>, badged: bool) -> (tauri::image::Image<'static>, bool) {
    let custom = png.and_then(|p| match decode_png(p) {
        Ok(img) => Some(img),
        Err(why) => {
            eprintln!("[helper] tray icon refused ({why:?}); showing the Breeze icon");
            None
        }
    });
    let (image, template) = match custom {
        Some(img) => (tauri::image::Image::new_owned(img.rgba, img.side, img.side), false),
        None => return breeze_icon(cfg!(target_os = "macos"), badged),
    };
    if !badged {
        return (image, template);
    }
    let (width, height) = (image.width(), image.height());
    let mut rgba = image.rgba().to_vec();
    badge_rgba(&mut rgba, width, height);
    (tauri::image::Image::new_owned(rgba, width, height), false)
}

/// The Breeze icon and its template flag.
///
/// The macOS menu bar draws a template image from its alpha alone, in the
/// bar's own colour. The app icon is opaque edge to edge, so as a template it
/// is a filled square (#13786); there the icon is the mark alone on a clear
/// background (`icons/tray-template.png`, also the launch icon in
/// `tauri.macos.conf.json`). A template cannot carry the badge's colours, and
/// the black mark drawn as itself would vanish on a dark bar, so the badged
/// icon is the app icon in colour with the dot, on every OS.
fn breeze_icon(macos: bool, badged: bool) -> (tauri::image::Image<'static>, bool) {
    if badged {
        let icon = tauri::include_image!("icons/icon.png");
        let (width, height) = (icon.width(), icon.height());
        let mut rgba = icon.rgba().to_vec();
        badge_rgba(&mut rgba, width, height);
        return (tauri::image::Image::new_owned(rgba, width, height), false);
    }
    if macos {
        (tauri::include_image!("icons/tray-template.png"), true)
    } else {
        (tauri::include_image!("icons/icon.png"), true)
    }
}

/// Set the tray icon to `png` (`None` = the Breeze icon). Returns at once: the
/// decode and the set run on the main thread, in request order, and only the
/// latest request is applied. An unchanged icon is skipped.
pub fn apply_tray_icon(app: &AppHandle, png: Option<&[u8]>) {
    let mut w = wanted();
    w.png = png.map(<[u8]>::to_vec);
    schedule(app, &w);
}

/// Show or clear the unread badge over the current icon (W08 Task 35).
pub fn set_tray_badge(app: &AppHandle, badged: bool) {
    let mut w = wanted();
    w.badged = badged;
    schedule(app, &w);
}

/// Number and schedule the change to `w`. Called with `WANTED` held, so two
/// setters racing take their tickets in the order they changed it and the
/// later ticket carries both halves.
fn schedule(app: &AppHandle, w: &Wanted) {
    let (png, badged) = (w.png.as_deref(), w.badged);
    let Some(ticket) = queue().request_badged(icon_key(png), badged) else { return };
    let png = png.map(<[u8]>::to_vec);
    let handle = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        if !queue().is_current(ticket) {
            return;
        }
        let Some(tray) = handle.tray_by_id(TRAY_ID) else { return };
        let (image, template) = tray_image(png.as_deref(), badged);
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
        let (custom, template) = tray_image(Some(&rgba_png(64)), false);
        assert!(!template, "a partner icon is drawn in its own colours");
        assert_eq!((custom.width(), custom.height()), (64, 64));
        let (breeze, template) = tray_image(None, false);
        assert!(template, "the Breeze icon is a template image");
        let side = if cfg!(target_os = "macos") { 72 } else { 512 };
        assert_eq!((breeze.width(), breeze.height()), (side, side));
        let (refused, template) = tray_image(Some(b"not a png"), false);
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

    fn changed_pixels(before: &[u8], after: &[u8], side: u32) -> Vec<(u32, u32)> {
        (0..side * side)
            .filter(|i| before[*i as usize * 4..*i as usize * 4 + 4] != after[*i as usize * 4..*i as usize * 4 + 4])
            .map(|i| (i % side, i / side))
            .collect()
    }

    #[test]
    fn badge_rgba_marks_only_the_top_right_quarter() {
        for side in [64u32, 65, 512] {
            let before = vec![0u8; (side * side * 4) as usize];
            let mut after = before.clone();
            badge_rgba(&mut after, side, side);
            let changed = changed_pixels(&before, &after, side);
            assert!(changed.len() as u32 > side * side / 40, "a visible dot at {side}px");
            for (x, y) in changed {
                assert!(x >= side / 2 && y < side / 2, "({x},{y}) is outside the top-right quarter at {side}px");
            }
            let centre = ((side / 4) * side + side * 3 / 4) as usize * 4;
            assert_eq!(&after[centre..centre + 4], &BADGE_FILL, "the dot is filled");
        }
    }

    // The ring contrasts with the fill, so the dot reads on light and on dark
    // menu bars and over any partner icon.
    #[test]
    fn badge_has_a_contrasting_ring_over_light_and_dark_icons() {
        let luminance = |p: &[u8; 4]| 0.2126 * p[0] as f32 + 0.7152 * p[1] as f32 + 0.0722 * p[2] as f32;
        assert!((luminance(&BADGE_RING) - luminance(&BADGE_FILL)).abs() > 100.0);
        for background in [[255u8, 255, 255, 255], [0, 0, 0, 255]] {
            let side = 64u32;
            let before: Vec<u8> = background.iter().copied().cycle().take((side * side * 4) as usize).collect();
            let mut after = before.clone();
            badge_rgba(&mut after, side, side);
            let px = |x: u32, y: u32| -> [u8; 4] { after[((y * side + x) * 4) as usize..][..4].try_into().unwrap() };
            let fill = (0..side).flat_map(|y| (0..side).map(move |x| (x, y))).filter(|&(x, y)| px(x, y) == BADGE_FILL).count();
            let ring = (0..side).flat_map(|y| (0..side).map(move |x| (x, y))).filter(|&(x, y)| px(x, y) == BADGE_RING).count();
            assert!(fill > 0 && ring > 0, "fill and ring both drawn over {background:?}");
            // Walking out from the centre: fill, then ring, then the icon.
            let (cx, cy) = (side * 3 / 4, side / 4);
            let row: Vec<[u8; 4]> = (cx..side).map(|x| px(x, cy)).collect();
            let first_ring = row.iter().position(|p| *p == BADGE_RING).expect("a ring to the right of the centre");
            assert!(row[..first_ring].iter().all(|p| *p == BADGE_FILL));
        }
    }

    #[test]
    fn badge_rgba_ignores_a_buffer_that_does_not_match_its_size() {
        let mut short = vec![7u8; 10];
        badge_rgba(&mut short, 64, 64);
        assert_eq!(short, vec![7u8; 10]);
        let mut empty: Vec<u8> = Vec::new();
        badge_rgba(&mut empty, 0, 0);
        let mut tiny = vec![0u8; 4];
        badge_rgba(&mut tiny, 1, 1);
    }

    #[test]
    fn tray_image_composes_the_badge_over_the_current_icon() {
        let png = rgba_png(64);
        let (plain, plain_template) = tray_image(Some(&png), false);
        let (badged, badged_template) = tray_image(Some(&png), true);
        assert_eq!((plain.width(), plain.height()), (badged.width(), badged.height()));
        let mut expected = plain.rgba().to_vec();
        badge_rgba(&mut expected, plain.width(), plain.height());
        assert_eq!(badged.rgba(), &expected[..], "the badge over the same icon");
        // A badged icon keeps its colours: a template image would drop the red dot.
        assert!(!badged_template && !plain_template);
    }

    /// The macOS menu bar draws a template image from its alpha alone, so the
    /// Breeze icon there is the mark on a clear background (#13786): the app
    /// icon is opaque edge to edge and would be drawn as a filled square.
    #[test]
    fn breeze_icon_on_macos_is_the_mark_alone_as_a_template() {
        let (mark, template) = breeze_icon(true, false);
        assert!(template);
        assert_eq!((mark.width(), mark.height()), (72, 72));
        let px: Vec<&[u8]> = mark.rgba().chunks_exact(4).collect();
        assert!(px.iter().all(|p| p[..3] == [0, 0, 0]), "a template image carries shape only");
        let solid = px.iter().filter(|p| p[3] > 127).count();
        let clear = px.iter().filter(|p| p[3] == 0).count();
        assert!(solid * 10 > px.len() && solid * 10 < px.len() * 4, "the mark covers {solid} of {}", px.len());
        assert!(clear * 2 > px.len(), "most of the image is clear");
        for corner in [0, 71, 71 * 72, 72 * 72 - 1] {
            assert_eq!(px[corner][3], 0, "corner {corner} is clear");
        }
    }

    /// A template image cannot carry the red dot, and the black mark drawn in
    /// its own colours would vanish on a dark menu bar, so the badged Breeze
    /// icon on macOS is the app icon in colour with the dot.
    #[test]
    fn breeze_icon_badged_is_the_app_icon_in_colour_with_the_dot() {
        let (colour, _) = breeze_icon(false, false);
        let mut expected = colour.rgba().to_vec();
        badge_rgba(&mut expected, colour.width(), colour.height());
        for macos in [true, false] {
            let (badged, template) = breeze_icon(macos, true);
            assert!(!template);
            assert_eq!((badged.width(), badged.height()), (512, 512));
            assert_eq!(badged.rgba(), &expected[..]);
        }
        // The path the tray takes for the Breeze icon with unread replies.
        let (via_tray, template) = tray_image(None, true);
        assert!(!template);
        assert_eq!(via_tray.rgba(), &expected[..]);
    }

    #[test]
    fn breeze_icon_off_macos_is_the_app_icon() {
        let (icon, template) = breeze_icon(false, false);
        assert!(template, "the flag is read on macOS only");
        assert_eq!((icon.width(), icon.height()), (512, 512));
        assert!(icon.rgba().chunks_exact(4).filter(|p| p[3] > 127).count() * 10 > 512 * 512 * 9);
    }

    /// The icon shown from launch until the first change comes from the Tauri
    /// config, so macOS names the same mark there.
    #[test]
    fn macos_config_starts_with_the_mark() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.macos.conf.json")).unwrap();
        assert_eq!(conf["app"]["trayIcon"]["iconPath"], "icons/tray-template.png");
        assert_eq!(conf["app"]["trayIcon"]["iconAsTemplate"], true);
        let base: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(base["app"]["trayIcon"]["iconPath"], "icons/icon.png");
    }

    #[test]
    fn tray_icon_queue_treats_the_badge_as_a_change() {
        let a = rgba_png(64);
        let mut q = TrayIconQueue::default();
        assert_eq!(q.request_badged(icon_key(None), false), None, "the tray starts plain");
        let on = q.request_badged(icon_key(None), true).expect("the badge appears");
        assert_eq!(q.request_badged(icon_key(None), true), None, "unchanged");
        let icon = q.request_badged(icon_key(Some(&a)), true).expect("a new icon keeps the badge");
        let off = q.request_badged(icon_key(Some(&a)), false).expect("the badge goes");
        assert!(on < icon && icon < off && q.is_current(off));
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
