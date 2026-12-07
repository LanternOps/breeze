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
//! Only then does it decode, with explicit limits: the decoder may allocate no
//! more than a 1,024 x 1,024 RGBA image needs. Any refusal restores the Breeze
//! icon (`icons/icon.png`, as a template image) and logs one line naming the
//! step, never the bytes. Steps 1-3 run when the sync frame arrives
//! ([`verify_frame`]); steps 4-5 and the decode run when the icon is applied
//! ([`decode_png`]), so every path to the tray passes both.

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
pub fn icon_for_frame(icon: Option<&PromptTrayIcon>) -> Option<TrayImage> {
    let png = icon.map(verify_frame)?.ok()?;
    decode_png(&png).ok()
}

/// Set the tray icon: a custom icon in full colour, or (`None`, or a PNG that
/// fails [`decode_png`]) the Breeze icon as a template image, so macOS tints
/// it for a light or dark menu bar.
pub fn apply_tray_icon(app: &AppHandle, png: Option<&[u8]>) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    let custom = png.and_then(|p| match decode_png(p) {
        Ok(img) => Some(img),
        Err(why) => {
            eprintln!("[helper] tray icon refused ({why:?}); showing the Breeze icon");
            None
        }
    });
    let result = match custom {
        Some(img) => tray
            .set_icon(Some(tauri::image::Image::new_owned(img.rgba, img.side, img.side)))
            .and_then(|_| tray.set_icon_as_template(false)),
        None => tray
            .set_icon(Some(tauri::include_image!("icons/icon.png")))
            .and_then(|_| tray.set_icon_as_template(true)),
    };
    if let Err(e) = result {
        eprintln!("[helper] Failed to set the tray icon: {e}");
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
    /// leave it as the last sync set it (custom or Breeze).
    #[test]
    fn only_this_module_sets_the_tray_icon() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut stack = vec![src];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().is_some_and(|e| e == "rs") && !path.ends_with("tray_icon.rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    for needle in [".set_icon(", ".set_icon_as_template(", "icon_as_template("] {
                        assert!(!text.contains(needle), "{} calls {needle}", path.display());
                    }
                }
            }
        }
    }
}
