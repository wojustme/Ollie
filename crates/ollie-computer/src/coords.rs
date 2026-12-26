//! HiDPI and multi-monitor coordinate mapping between downscaled screenshot pixels
//! and OS logical input coordinates.

use serde::{Deserialize, Serialize};

use crate::error::{ComputerError, ComputerResult};

/// Bidirectional mapping between an encoded screenshot canvas (`image_width x image_height`)
/// and the corresponding desktop rectangle in OS input coordinates
/// (`logical_x, logical_y, logical_width, logical_height`).
///
/// - On macOS, OS logical coordinates are CoreGraphics points (origin top-left of main display;
///   secondary displays to the left or above can have negative origins).
/// - On Windows (Per-Monitor-V2 DPI aware), OS coordinates are virtual-desktop coordinates
///   matching `GetCursorPos`, `WindowFromPoint`, and `SendInput(..., MOUSEEVENTF_VIRTUALDESK)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewportMapping {
    pub image_width: u32,
    pub image_height: u32,
    pub logical_x: i32,
    pub logical_y: i32,
    pub logical_width: u32,
    pub logical_height: u32,
    pub display_id: Option<u32>,
    pub window_id: Option<u32>,
}

impl ViewportMapping {
    /// Construct a validated `ViewportMapping`, rejecting zero-sized dimensions.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        image_width: u32,
        image_height: u32,
        logical_x: i32,
        logical_y: i32,
        logical_width: u32,
        logical_height: u32,
        display_id: Option<u32>,
        window_id: Option<u32>,
    ) -> ComputerResult<Self> {
        if image_width == 0 || image_height == 0 || logical_width == 0 || logical_height == 0 {
            return Err(ComputerError::InvalidArgument(format!(
                "Viewport dimensions must be non-zero (image={}x{}, logical={}x{})",
                image_width, image_height, logical_width, logical_height
            )));
        }
        Ok(Self {
            image_width,
            image_height,
            logical_x,
            logical_y,
            logical_width,
            logical_height,
            display_id,
            window_id,
        })
    }

    /// Returns `true` if `(img_x, img_y)` lies within `[0, image_width] x [0, image_height]`.
    pub fn contains_image(&self, img_x: f64, img_y: f64) -> bool {
        img_x.is_finite()
            && img_y.is_finite()
            && img_x >= 0.0
            && img_y >= 0.0
            && img_x <= f64::from(self.image_width)
            && img_y <= f64::from(self.image_height)
    }

    /// Returns `true` if `(logical_x, logical_y)` lies within this viewport's logical rectangle.
    pub fn contains_logical(&self, logical_x: i32, logical_y: i32) -> bool {
        let min_x = i64::from(self.logical_x);
        let min_y = i64::from(self.logical_y);
        let max_x = min_x + i64::from(self.logical_width);
        let max_y = min_y + i64::from(self.logical_height);
        let x = i64::from(logical_x);
        let y = i64::from(logical_y);
        x >= min_x && x < max_x && y >= min_y && y < max_y
    }

    /// Convert screenshot canvas pixel coordinates `(img_x, img_y)` into OS logical input coordinates.
    ///
    /// Rejects non-finite or out-of-bounds coordinates with [`ComputerError::OutOfBounds`].
    /// Boundary coordinates equal to `image_width` / `image_height` clamp cleanly to the last
    /// logical pixel inside the viewport (`logical_x + logical_width - 1`).
    pub fn image_to_logical(&self, img_x: f64, img_y: f64) -> ComputerResult<(i32, i32)> {
        if self.image_width == 0 || self.image_height == 0 {
            return Err(ComputerError::InvalidArgument(
                "Viewport has zero image dimensions".to_string(),
            ));
        }
        if !self.contains_image(img_x, img_y) {
            return Err(ComputerError::OutOfBounds {
                x: img_x,
                y: img_y,
                width: self.image_width,
                height: self.image_height,
            });
        }

        let norm_x = img_x / f64::from(self.image_width);
        let norm_y = img_y / f64::from(self.image_height);

        let raw_x = f64::from(self.logical_x) + norm_x * f64::from(self.logical_width);
        let raw_y = f64::from(self.logical_y) + norm_y * f64::from(self.logical_height);

        let max_x = i64::from(self.logical_x) + i64::from(self.logical_width) - 1;
        let max_y = i64::from(self.logical_y) + i64::from(self.logical_height) - 1;

        let clamped_x = (raw_x.round() as i64).clamp(i64::from(self.logical_x), max_x) as i32;
        let clamped_y = (raw_y.round() as i64).clamp(i64::from(self.logical_y), max_y) as i32;

        Ok((clamped_x, clamped_y))
    }

    /// Convert OS logical coordinates `(logical_x, logical_y)` into screenshot canvas coordinates.
    ///
    /// Returns `None` if the logical point is outside this viewport's logical rectangle.
    pub fn logical_to_image(&self, logical_x: i32, logical_y: i32) -> Option<(f64, f64)> {
        if !self.contains_logical(logical_x, logical_y)
            || self.logical_width == 0
            || self.logical_height == 0
        {
            return None;
        }
        let rel_x = f64::from(logical_x) - f64::from(self.logical_x);
        let rel_y = f64::from(logical_y) - f64::from(self.logical_y);

        let img_x = (rel_x / f64::from(self.logical_width)) * f64::from(self.image_width);
        let img_y = (rel_y / f64::from(self.logical_height)) * f64::from(self.image_height);
        Some((img_x, img_y))
    }
}

/// Compute aspect-ratio-preserving downscaled dimensions so `max(out_w, out_h) <= max_dimension`.
///
/// Never upscales images whose longest edge is already `<= max_dimension`.
pub fn compute_scaled_dimensions(src_w: u32, src_h: u32, max_dimension: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 || max_dimension == 0 {
        return (src_w, src_h);
    }
    let longest = src_w.max(src_h);
    if longest <= max_dimension {
        return (src_w, src_h);
    }
    let scale = f64::from(max_dimension) / f64::from(longest);
    let out_w = ((f64::from(src_w) * scale).round() as u32).clamp(1, max_dimension);
    let out_h = ((f64::from(src_h) * scale).round() as u32).clamp(1, max_dimension);
    (out_w, out_h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retina_2x_downscaled_to_1280_maps_accurately() {
        // MacBook Pro 14" Retina 2x: 2880x1800 physical -> 1440x900 logical -> 1280x800 screenshot
        let (img_w, img_h) = compute_scaled_dimensions(2880, 1800, 1280);
        assert_eq!((img_w, img_h), (1280, 800));

        let vp = ViewportMapping::new(img_w, img_h, 0, 0, 1440, 900, Some(1), None).unwrap();

        assert_eq!(vp.image_to_logical(0.0, 0.0).unwrap(), (0, 0));
        assert_eq!(vp.image_to_logical(640.0, 400.0).unwrap(), (720, 450));
        assert_eq!(vp.image_to_logical(1280.0, 800.0).unwrap(), (1439, 899));

        // Roundtrip logical -> image -> logical within <= 1 logical px
        let (ix, iy) = vp.logical_to_image(720, 450).unwrap();
        assert!((ix - 640.0).abs() < 1e-6);
        assert!((iy - 400.0).abs() < 1e-6);
        assert_eq!(vp.image_to_logical(ix, iy).unwrap(), (720, 450));
    }

    #[test]
    fn windows_150_percent_multi_monitor_negative_offsets() {
        // Secondary monitor positioned left of primary:
        // 2560x1440 monitor at 150% DPI (virtual coords x=-2560, y=-180, w=2560, h=1440), downscaled to 1280x720
        let (img_w, img_h) = compute_scaled_dimensions(2560, 1440, 1280);
        assert_eq!((img_w, img_h), (1280, 720));

        let vp =
            ViewportMapping::new(img_w, img_h, -2560, -180, 2560, 1440, Some(2), None).unwrap();

        // Top-left corner
        assert_eq!(vp.image_to_logical(0.0, 0.0).unwrap(), (-2560, -180));
        // Exact center
        assert_eq!(vp.image_to_logical(640.0, 360.0).unwrap(), (-1280, 540));
        // Bottom-right boundary clamps inside monitor
        assert_eq!(vp.image_to_logical(1280.0, 720.0).unwrap(), (-1, 1259));

        // Reverse mapping for cursor on negative-offset monitor
        let (ix, iy) = vp.logical_to_image(-1280, 540).unwrap();
        assert!((ix - 640.0).abs() < 1e-6);
        assert!((iy - 360.0).abs() < 1e-6);

        // Cursor on primary monitor (x = 100) is outside left monitor viewport
        assert_eq!(vp.logical_to_image(100, 540), None);
    }

    #[test]
    fn single_window_crop_and_sub_1280_no_upscale() {
        // Window at (320, 140) with logical size 800x600 captured at 1x -> stays 800x600
        let (img_w, img_h) = compute_scaled_dimensions(800, 600, 1280);
        assert_eq!((img_w, img_h), (800, 600));

        let vp =
            ViewportMapping::new(img_w, img_h, 320, 140, 800, 600, Some(1), Some(99)).unwrap();

        assert_eq!(vp.image_to_logical(0.0, 0.0).unwrap(), (320, 140));
        assert_eq!(vp.image_to_logical(400.0, 300.0).unwrap(), (720, 440));
        assert_eq!(vp.image_to_logical(799.0, 599.0).unwrap(), (1119, 739));

        // Window on Retina 2x: 800x600 logical -> 1600x1200 raw -> 1280x960 downscaled
        let (dw, dh) = compute_scaled_dimensions(1600, 1200, 1280);
        assert_eq!((dw, dh), (1280, 960));
        let vp_retina =
            ViewportMapping::new(dw, dh, 320, 140, 800, 600, Some(1), Some(99)).unwrap();
        assert_eq!(vp_retina.image_to_logical(640.0, 480.0).unwrap(), (720, 440));
    }

    #[test]
    fn bounds_checking_rejects_out_of_range_and_non_finite() {
        let vp = ViewportMapping::new(1280, 800, 0, 0, 1440, 900, Some(1), None).unwrap();

        assert!(matches!(
            vp.image_to_logical(-1.0, 10.0),
            Err(ComputerError::OutOfBounds { .. })
        ));
        assert!(matches!(
            vp.image_to_logical(10.0, -0.1),
            Err(ComputerError::OutOfBounds { .. })
        ));
        assert!(matches!(
            vp.image_to_logical(1280.1, 10.0),
            Err(ComputerError::OutOfBounds { .. })
        ));
        assert!(matches!(
            vp.image_to_logical(10.0, 800.5),
            Err(ComputerError::OutOfBounds { .. })
        ));
        assert!(matches!(
            vp.image_to_logical(f64::NAN, 10.0),
            Err(ComputerError::OutOfBounds { .. })
        ));
        assert!(matches!(
            vp.image_to_logical(f64::INFINITY, 10.0),
            Err(ComputerError::OutOfBounds { .. })
        ));
    }

    #[test]
    fn zero_dimensions_are_rejected() {
        assert!(ViewportMapping::new(0, 800, 0, 0, 1440, 900, None, None).is_err());
        assert!(ViewportMapping::new(1280, 800, 0, 0, 0, 900, None, None).is_err());
    }
}
