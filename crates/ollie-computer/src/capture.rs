//! Screenshot capture processing: aspect-preserving downscaling, optional cursor crosshair,
//! JPEG encoding, disk persistence with ring-buffer + 24h TTL pruning, and HUD visibility hook.

use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ExtendedColorType, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::config::{CaptureRegion, DEFAULT_JPEG_QUALITY};
use crate::coords::{compute_scaled_dimensions, ViewportMapping};
use crate::error::{ComputerError, ComputerResult};
use crate::platform::RawCapture;

/// Hook implemented by the desktop host (e.g., Tauri) to temporarily hide the floating
/// Computer-Use status HUD pill during screenshot capture and restore it immediately after.
pub trait HudVisibilityHook: Send + Sync {
    /// Called immediately before capturing the screen/window.
    fn before_capture(&self);
    /// Called immediately after capturing finishes (guaranteed even on error/panic).
    fn after_capture(&self);
}

/// RAII guard ensuring `HudVisibilityHook::after_capture()` is always invoked on scope exit.
pub struct HudHideGuard<'a> {
    hook: Option<&'a dyn HudVisibilityHook>,
}

impl<'a> HudHideGuard<'a> {
    pub fn enter(hook: Option<&'a dyn HudVisibilityHook>) -> Self {
        if let Some(h) = hook {
            h.before_capture();
        }
        Self { hook }
    }
}

impl Drop for HudHideGuard<'_> {
    fn drop(&mut self) {
        if let Some(h) = self.hook {
            h.after_capture();
        }
    }
}

/// Content-region pixel diff summary computed between consecutive screenshots.
/// Ignores the top macOS titlebar strip so focus-tint changes do not cause false positives.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotDiff {
    pub image_changed: bool,
    pub changed_ratio: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed_region: Option<CaptureRegion>,
    pub unchanged_streak: u32,
}

const THUMB_W: u32 = 128;
const THUMB_H: u32 = 80;

/// Compact grayscale thumbnail kept in memory per session for lightweight content-region diffing.
#[derive(Debug, Clone)]
pub struct FrameThumb {
    width: u32,
    height: u32,
    luma: Vec<u8>,
}

/// Build a compact luma thumbnail from `img` and compare it against `prev` while ignoring
/// the top ~4% titlebar strip (preventing focus-shadow false positives).
pub fn compute_thumbnail_and_diff(
    prev: Option<&FrameThumb>,
    img: &RgbaImage,
    full_w: u32,
    full_h: u32,
    prev_streak: u32,
) -> (FrameThumb, Option<ScreenshotDiff>) {
    let thumb_w = full_w.clamp(1, THUMB_W);
    let thumb_h = full_h.clamp(1, THUMB_H);
    let resized = image::imageops::resize(img, thumb_w, thumb_h, FilterType::Triangle);
    let mut luma = Vec::with_capacity((thumb_w as usize).saturating_mul(thumb_h as usize));
    for px in resized.pixels() {
        let y = ((u32::from(px[0]) * 299
            + u32::from(px[1]) * 587
            + u32::from(px[2]) * 114
            + 500)
            / 1000) as u8;
        luma.push(y);
    }
    let curr = FrameThumb {
        width: thumb_w,
        height: thumb_h,
        luma,
    };
    let Some(prev) = prev.filter(|p| p.width == curr.width && p.height == curr.height) else {
        return (curr, None);
    };

    // Ignore top ~4% (min 3 rows when height >= 40) to filter out macOS titlebar focus tint.
    let skip_top = if thumb_h >= 40 { (thumb_h / 25).max(3) } else { 0 };
    let total_rows = thumb_h.saturating_sub(skip_top).max(1);
    let total_pixels = (total_rows * thumb_w) as usize;
    let mut changed = 0usize;
    let mut min_x = thumb_w;
    let mut min_y = thumb_h;
    let mut max_x = 0u32;
    let mut max_y = 0u32;

    for y in skip_top..thumb_h {
        let row_off = (y * thumb_w) as usize;
        for x in 0..thumb_w {
            let idx = row_off + x as usize;
            let delta = curr.luma[idx].abs_diff(prev.luma[idx]);
            if delta >= 14 {
                changed += 1;
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
            }
        }
    }

    let changed_ratio = if total_pixels > 0 {
        (changed as f32) / (total_pixels as f32)
    } else {
        0.0
    };
    let image_changed = changed_ratio >= 0.001;
    let unchanged_streak = if image_changed {
        1
    } else {
        prev_streak.saturating_add(1).max(2)
    };
    let changed_region = if image_changed && max_x >= min_x && max_y >= min_y {
        let sx = f64::from(full_w) / f64::from(thumb_w);
        let sy = f64::from(full_h) / f64::from(thumb_h);
        let rx = (f64::from(min_x) * sx).floor() as i32;
        let ry = (f64::from(min_y) * sy).floor() as i32;
        let rw = ((f64::from(max_x - min_x + 1) * sx).ceil() as u32).max(1);
        let rh = ((f64::from(max_y - min_y + 1) * sy).ceil() as u32).max(1);
        Some(CaptureRegion {
            x: rx,
            y: ry,
            width: rw.min(full_w.saturating_sub(rx as u32).max(1)),
            height: rh.min(full_h.saturating_sub(ry as u32).max(1)),
        })
    } else {
        None
    };

    (
        curr,
        Some(ScreenshotDiff {
            image_changed,
            changed_ratio: (changed_ratio * 10_000.0).round() / 10_000.0,
            changed_region,
            unchanged_streak,
        }),
    )
}

/// Processed screenshot artifact returned to callers and MCP clients.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotOutput {
    pub path: PathBuf,
    pub width: u32,
    pub height: u32,
    pub mime_type: String,
    pub base64: String,
    pub bytes: usize,
    pub viewport: ViewportMapping,
    pub target_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<ScreenshotDiff>,
}

/// Summary statistics for the on-disk screenshot cache directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotStats {
    pub count: u32,
    pub total_bytes: u64,
    pub screenshots_dir: PathBuf,
}

/// Downscale `img` preserving aspect ratio so `max(width, height) <= max_dimension`.
///
/// Images already within `max_dimension` are returned untouched without upscaling.
pub fn downscale_image(img: RgbaImage, max_dimension: u32) -> RgbaImage {
    let (src_w, src_h) = img.dimensions();
    let (dst_w, dst_h) = compute_scaled_dimensions(src_w, src_h, max_dimension);
    if dst_w == src_w && dst_h == src_h {
        return img;
    }
    image::imageops::resize(&img, dst_w, dst_h, FilterType::Triangle)
}

/// Draw a high-contrast cursor crosshair overlay at `(x, y)` in screenshot pixel coordinates.
pub fn draw_cursor_crosshair(img: &mut RgbaImage, x: f64, y: f64) {
    if !x.is_finite() || !y.is_finite() {
        return;
    }
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return;
    }
    let cx = x.round() as i32;
    let cy = y.round() as i32;

    let white = Rgba([255, 255, 255, 255]);
    let accent = Rgba([229, 57, 53, 255]);

    let put = |img: &mut RgbaImage, px: i32, py: i32, color: Rgba<u8>| {
        if px >= 0 && py >= 0 && (px as u32) < w && (py as u32) < h {
            img.put_pixel(px as u32, py as u32, color);
        }
    };

    // White halo ring (radius ~9) + white outline for crosshair arms
    for dy in -11..=11 {
        for dx in -11..=11 {
            let dist_sq = dx * dx + dy * dy;
            if (64..=100).contains(&dist_sq) {
                put(img, cx + dx, cy + dy, white);
            }
        }
    }
    for offset in -14..=14 {
        put(img, cx + offset, cy - 1, white);
        put(img, cx + offset, cy + 1, white);
        put(img, cx - 1, cy + offset, white);
        put(img, cx + 1, cy + offset, white);
    }

    // Inner accent ring (radius ~8) and crosshair lines
    for dy in -9..=9 {
        for dx in -9..=9 {
            let dist_sq = dx * dx + dy * dy;
            if (52..=78).contains(&dist_sq) {
                put(img, cx + dx, cy + dy, accent);
            }
        }
    }
    for offset in -13..=13 {
        put(img, cx + offset, cy, accent);
        put(img, cx, cy + offset, accent);
    }
    put(img, cx, cy, white);
}

/// Encode an RGBA image to JPEG bytes at the requested quality (1..=100).
pub fn encode_jpeg(img: &RgbaImage, quality: u8) -> ComputerResult<Vec<u8>> {
    let (w, h) = img.dimensions();
    let mut rgb_bytes =
        Vec::with_capacity((w as usize).saturating_mul(h as usize).saturating_mul(3));
    for px in img.pixels() {
        rgb_bytes.extend_from_slice(&px.0[..3]);
    }
    let mut out = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut out, quality.clamp(1, 100));
    encoder
        .encode(&rgb_bytes, w, h, ExtendedColorType::Rgb8)
        .map_err(|err| ComputerError::CaptureFailed(format!("JPEG encode failed: {err}")))?;
    Ok(out)
}

/// Compute a content-region fingerprint for a base64-encoded PNG/JPEG window screenshot,
/// excluding the top ~4% titlebar strip (matching [`compute_thumbnail_and_diff`]) so focusing
/// an unfocused macOS window (traffic lights / titlebar tint repaint) does not cause false
/// mismatches during click recovery or unchanged-streak detection.
///
/// Falls back to hashing `base64_data` directly if decoding fails (e.g. synthetic test payloads).
pub fn content_fingerprint_base64(base64_data: &str) -> u64 {
    if let Ok(bytes) = BASE64_STANDARD.decode(base64_data) {
        if let Ok(img) = image::load_from_memory(&bytes) {
            let rgba = img.to_rgba8();
            let (w, h) = rgba.dimensions();
            // Exclude top ~4% titlebar strip (matching Native mode capture.rs).
            let skip_top = if h >= 40 {
                (h / 25).max(3)
            } else if h >= 25 {
                h / 25
            } else {
                0
            };
            let mut h_state = DefaultHasher::new();
            w.hash(&mut h_state);
            h.hash(&mut h_state);
            let row_bytes = (w as usize).saturating_mul(4);
            let start_offset = (skip_top as usize).saturating_mul(row_bytes);
            let raw = rgba.as_raw();
            if start_offset < raw.len() {
                raw[start_offset..].hash(&mut h_state);
            }
            return h_state.finish();
        }
    }
    let mut h_state = DefaultHasher::new();
    base64_data.hash(&mut h_state);
    h_state.finish()
}

/// Process a [`RawCapture`] into a downscaled JPEG screenshot, persist to `screenshots_dir`,
/// prune old screenshots, and return [`ScreenshotOutput`] + [`ViewportMapping`].
pub fn process_and_save_capture(
    raw: RawCapture,
    max_dimension: u32,
    cursor_logical: Option<(i32, i32)>,
    screenshots_dir: &Path,
    max_screenshots: usize,
    screenshot_ttl_secs: u64,
) -> ComputerResult<ScreenshotOutput> {
    let (out, _thumb) = process_and_save_capture_with_diff(
        raw,
        max_dimension,
        cursor_logical,
        screenshots_dir,
        max_screenshots,
        screenshot_ttl_secs,
        None,
        0,
    )?;
    Ok(out)
}

/// Process a [`RawCapture`], persist JPEG, and compute content-region pixel diff against `prev_thumb`.
#[allow(clippy::too_many_arguments)]
pub fn process_and_save_capture_with_diff(
    raw: RawCapture,
    max_dimension: u32,
    cursor_logical: Option<(i32, i32)>,
    screenshots_dir: &Path,
    max_screenshots: usize,
    screenshot_ttl_secs: u64,
    prev_thumb: Option<&FrameThumb>,
    prev_streak: u32,
) -> ComputerResult<(ScreenshotOutput, FrameThumb)> {
    let mut scaled = downscale_image(raw.image, max_dimension);
    let (img_w, img_h) = scaled.dimensions();

    let (thumb, diff) = compute_thumbnail_and_diff(prev_thumb, &scaled, img_w, img_h, prev_streak);

    let viewport = ViewportMapping::new(
        img_w,
        img_h,
        raw.logical_x,
        raw.logical_y,
        raw.logical_width,
        raw.logical_height,
        raw.display_id,
        raw.window_id,
    )?;

    if let Some((cx, cy)) = cursor_logical {
        if let Some((ix, iy)) = viewport.logical_to_image(cx, cy) {
            draw_cursor_crosshair(&mut scaled, ix, iy);
        }
    }

    let jpeg_bytes = encode_jpeg(&scaled, DEFAULT_JPEG_QUALITY)?;
    let path = save_screenshot_and_prune(
        screenshots_dir,
        &jpeg_bytes,
        max_screenshots,
        screenshot_ttl_secs,
    )?;
    let base64 = BASE64_STANDARD.encode(&jpeg_bytes);

    Ok((
        ScreenshotOutput {
            path,
            width: img_w,
            height: img_h,
            mime_type: "image/jpeg".to_string(),
            base64,
            bytes: jpeg_bytes.len(),
            viewport,
            target_label: raw.target_label,
            diff,
        },
        thumb,
    ))
}

/// Persist `jpeg_bytes` to `dir` with a unique timestamped filename and prune expired/excess files.
pub fn save_screenshot_and_prune(
    dir: &Path,
    jpeg_bytes: &[u8],
    max_screenshots: usize,
    ttl_secs: u64,
) -> ComputerResult<PathBuf> {
    save_screenshot_bytes_and_prune(dir, jpeg_bytes, "jpg", max_screenshots, ttl_secs)
}

/// Persist raw raster image bytes to `dir` using a validated screenshot extension (`png` or `jpg`)
/// and prune expired/excess files.
pub fn save_screenshot_bytes_and_prune(
    dir: &Path,
    bytes: &[u8],
    ext: &str,
    max_screenshots: usize,
    ttl_secs: u64,
) -> ComputerResult<PathBuf> {
    fs::create_dir_all(dir)?;

    let safe_ext = match ext.to_ascii_lowercase().as_str() {
        "png" => "png",
        "jpeg" | "jpg" => "jpg",
        _ => "png",
    };
    let ts_ms = chrono::Utc::now().timestamp_millis();
    let id = Uuid::new_v4().simple().to_string();
    let short_id = &id[..8];
    let file_path = dir.join(format!("shot-{ts_ms}-{short_id}.{safe_ext}"));
    fs::write(&file_path, bytes)?;

    if let Err(err) = prune_screenshots(dir, max_screenshots, ttl_secs) {
        tracing::warn!(error = %err, dir = %dir.display(), "Failed to prune computer screenshots");
    }

    Ok(file_path)
}

/// Decode a base64-encoded PNG/JPEG screenshot and persist it under `dir` with automatic pruning.
pub fn save_screenshot_base64_and_prune(
    dir: &Path,
    base64_data: &str,
    mime_type: &str,
    max_screenshots: usize,
    ttl_secs: u64,
) -> ComputerResult<PathBuf> {
    let bytes = BASE64_STANDARD
        .decode(base64_data)
        .map_err(|e| ComputerError::CaptureFailed(format!("invalid base64 screenshot: {e}")))?;
    let ext = if mime_type.eq_ignore_ascii_case("image/jpeg") {
        "jpg"
    } else {
        "png"
    };
    save_screenshot_bytes_and_prune(dir, &bytes, ext, max_screenshots, ttl_secs)
}

fn is_screenshot_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "png"))
        .unwrap_or(false)
}

/// Delete screenshots older than `ttl_secs` and trim remaining files to at most `max_screenshots`
/// (keeping the newest files). Returns the number of removed files.
pub fn prune_screenshots(
    dir: &Path,
    max_screenshots: usize,
    ttl_secs: u64,
) -> ComputerResult<usize> {
    prune_screenshots_at(dir, max_screenshots, ttl_secs, SystemTime::now())
}

/// Internal testable pruning helper using an explicit `now` timestamp.
pub(crate) fn prune_screenshots_at(
    dir: &Path,
    max_screenshots: usize,
    ttl_secs: u64,
    now: SystemTime,
) -> ComputerResult<usize> {
    if !dir.exists() {
        return Ok(0);
    }

    let cutoff = now.checked_sub(Duration::from_secs(ttl_secs));
    let mut kept: Vec<(SystemTime, String, PathBuf)> = Vec::new();
    let mut deleted = 0usize;

    for entry in fs::read_dir(dir)? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        if !path.is_file() || !is_screenshot_file(&path) {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);

        if let Some(cutoff_time) = cutoff {
            if modified < cutoff_time {
                if fs::remove_file(&path).is_ok() {
                    deleted += 1;
                }
                continue;
            }
        }

        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        kept.push((modified, name, path));
    }

    // Sort newest first (tie-breaking by filename descending)
    kept.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    if kept.len() > max_screenshots {
        for (_, _, path) in kept.into_iter().skip(max_screenshots) {
            if fs::remove_file(&path).is_ok() {
                deleted += 1;
            }
        }
    }

    Ok(deleted)
}

/// Delete all cached screenshot files inside `dir`. Returns the count of deleted files.
pub fn clear_screenshots(dir: &Path) -> ComputerResult<usize> {
    if !dir.exists() {
        return Ok(0);
    }
    let mut deleted = 0usize;
    for entry in fs::read_dir(dir)? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.is_file() && is_screenshot_file(&path) && fs::remove_file(&path).is_ok() {
            deleted += 1;
        }
    }
    Ok(deleted)
}

/// Compute count and total size in bytes of cached screenshots inside `dir`.
pub fn screenshot_stats(dir: &Path) -> ScreenshotStats {
    if !dir.exists() {
        return ScreenshotStats {
            count: 0,
            total_bytes: 0,
            screenshots_dir: dir.to_path_buf(),
        };
    }
    let mut count = 0u32;
    let mut total_bytes = 0u64;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() && is_screenshot_file(&path) {
                count = count.saturating_add(1);
                if let Ok(meta) = entry.metadata() {
                    total_bytes = total_bytes.saturating_add(meta.len());
                }
            }
        }
    }
    ScreenshotStats {
        count,
        total_bytes,
        screenshots_dir: dir.to_path_buf(),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use tempfile::TempDir;

    use super::*;

    struct CountingHudHook {
        before: Arc<AtomicUsize>,
        after: Arc<AtomicUsize>,
    }

    impl HudVisibilityHook for CountingHudHook {
        fn before_capture(&self) {
            self.before.fetch_add(1, Ordering::SeqCst);
        }

        fn after_capture(&self) {
            self.after.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn hud_guard_restores_on_drop_and_unwind() {
        let before = Arc::new(AtomicUsize::new(0));
        let after = Arc::new(AtomicUsize::new(0));
        let hook = CountingHudHook {
            before: Arc::clone(&before),
            after: Arc::clone(&after),
        };

        {
            let _guard = HudHideGuard::enter(Some(&hook));
            assert_eq!(before.load(Ordering::SeqCst), 1);
            assert_eq!(after.load(Ordering::SeqCst), 0);
        }
        assert_eq!(after.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn downscale_and_jpeg_encode_preserve_aspect_ratio() {
        let img = RgbaImage::from_pixel(2560, 1600, Rgba([40, 80, 120, 255]));
        let scaled = downscale_image(img, 1280);
        assert_eq!(scaled.dimensions(), (1280, 800));

        // Does not upscale smaller image
        let small = RgbaImage::from_pixel(640, 480, Rgba([10, 20, 30, 255]));
        let same = downscale_image(small, 1280);
        assert_eq!(same.dimensions(), (640, 480));

        let jpeg = encode_jpeg(&scaled, 82).unwrap();
        // JPEG SOI marker 0xFF 0xD8
        assert!(jpeg.len() > 100);
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8]);
    }

    #[test]
    fn draw_cursor_crosshair_modifies_center_and_survives_edges() {
        let mut img = RgbaImage::from_pixel(100, 80, Rgba([0, 0, 0, 255]));
        draw_cursor_crosshair(&mut img, 50.0, 40.0);
        assert_eq!(*img.get_pixel(50, 40), Rgba([255, 255, 255, 255]));
        assert_eq!(*img.get_pixel(55, 40), Rgba([229, 57, 53, 255]));

        // Edge coordinates must not panic
        draw_cursor_crosshair(&mut img, 0.0, 0.0);
        draw_cursor_crosshair(&mut img, 99.0, 79.0);
        draw_cursor_crosshair(&mut img, -10.0, 500.0);
    }

    #[test]
    fn ring_buffer_ttl_and_clear_screenshots_work() {
        let tmp = TempDir::new().unwrap();
        let dir = tmp.path();

        // Create 5 screenshots + 1 unrelated text file
        for i in 0..5 {
            fs::write(dir.join(format!("shot-000{i}.jpg")), vec![0xFF, 0xD8, i as u8]).unwrap();
            // Slight stagger for deterministic filename ordering
        }
        fs::write(dir.join("notes.txt"), b"keep me").unwrap();

        let stats = screenshot_stats(dir);
        assert_eq!(stats.count, 5);
        assert_eq!(stats.total_bytes, 15);

        // Ring buffer limit = 3 keeps 3 newest and deletes 2
        let deleted = prune_screenshots(dir, 3, 86_400).unwrap();
        assert_eq!(deleted, 2);
        assert_eq!(screenshot_stats(dir).count, 3);
        assert!(dir.join("notes.txt").exists());

        // TTL expiry with synthetic future `now` removes all remaining screenshots
        let future = SystemTime::now() + Duration::from_secs(90_000);
        let expired = prune_screenshots_at(dir, 100, 86_400, future).unwrap();
        assert_eq!(expired, 3);
        assert_eq!(screenshot_stats(dir).count, 0);
        assert!(dir.join("notes.txt").exists());

        // Save + clear_screenshots
        save_screenshot_and_prune(dir, &[0xFF, 0xD8, 0xFF, 0xD9], 100, 86_400).unwrap();
        assert_eq!(screenshot_stats(dir).count, 1);
        let cleared = clear_screenshots(dir).unwrap();
        assert_eq!(cleared, 1);
        assert_eq!(screenshot_stats(dir).count, 0);
        assert!(dir.join("notes.txt").exists());
    }

    #[test]
    fn content_pixel_diff_ignores_titlebar_tint_and_tracks_changed_region_and_streak() {
        let base = RgbaImage::from_pixel(640, 400, Rgba([240, 240, 240, 255]));
        let (t1, d1) = compute_thumbnail_and_diff(None, &base, 640, 400, 0);
        assert!(d1.is_none());

        // Changing ONLY the top 8px titlebar strip is ignored as focus-tint noise.
        let mut titlebar_only = base.clone();
        for y in 0..8 {
            for x in 0..640 {
                titlebar_only.put_pixel(x, y, Rgba([180, 180, 180, 255]));
            }
        }
        let (t2, d2) = compute_thumbnail_and_diff(Some(&t1), &titlebar_only, 640, 400, 1);
        let d2 = d2.expect("diff computed");
        assert!(!d2.image_changed, "titlebar-only tint should not count as content change");
        assert_eq!(d2.unchanged_streak, 2);
        assert!(d2.changed_region.is_none());

        // Drawing a message bubble in the lower-right content area triggers imageChanged + region.
        let mut with_msg = titlebar_only.clone();
        for y in 300..360 {
            for x in 400..580 {
                with_msg.put_pixel(x, y, Rgba([30, 110, 240, 255]));
            }
        }
        let (_t3, d3) = compute_thumbnail_and_diff(Some(&t2), &with_msg, 640, 400, d2.unchanged_streak);
        let d3 = d3.expect("diff computed");
        assert!(d3.image_changed);
        assert_eq!(d3.unchanged_streak, 1);
        assert!(d3.changed_ratio > 0.01);
        let region = d3.changed_region.expect("changed region");
        assert!(region.x >= 380 && region.y >= 280);
    }

    #[test]
    fn content_fingerprint_excludes_top_titlebar_strip_but_detects_content_changes() {
        use image::codecs::png::PngEncoder;
        use image::ImageEncoder;

        let encode_b64 = |img: &RgbaImage| {
            let mut buf = Vec::new();
            PngEncoder::new(&mut buf)
                .write_image(img.as_raw(), img.width(), img.height(), ExtendedColorType::Rgba8)
                .unwrap();
            BASE64_STANDARD.encode(&buf)
        };

        let base = RgbaImage::from_pixel(400, 300, Rgba([245, 245, 245, 255]));
        // Repaint macOS traffic lights inside the top 4% titlebar strip (rows 0..12)
        let mut focused_titlebar = base.clone();
        for y in 2..10 {
            for x in 10..60 {
                focused_titlebar.put_pixel(x, y, Rgba([255, 95, 86, 255]));
            }
        }
        assert_eq!(
            content_fingerprint_base64(&encode_b64(&base)),
            content_fingerprint_base64(&encode_b64(&focused_titlebar)),
            "titlebar traffic-light repaint should not alter content fingerprint"
        );

        // Changing a single content pixel below the titlebar MUST change the fingerprint
        let mut changed_content = focused_titlebar.clone();
        changed_content.put_pixel(200, 150, Rgba([10, 20, 30, 255]));
        assert_ne!(
            content_fingerprint_base64(&encode_b64(&base)),
            content_fingerprint_base64(&encode_b64(&changed_content)),
            "content change below titlebar must change fingerprint"
        );
    }
}
