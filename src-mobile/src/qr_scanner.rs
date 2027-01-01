//! Native iOS AVFoundation QR scanner bridge and `ollie://` deep-link handling.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

pub const DEEP_LINK_EVENT: &str = "ollie-mobile://deep-link";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum NativeQrScanOutcome {
    Scanned { uri: String },
    Cancelled,
    PermissionDenied { message: String },
    Unavailable { message: String },
}

/// Decodes raw C bridge status/payload returned by the iOS AVFoundation scanner.
pub fn decode_native_scan_outcome(status: i32, payload: Option<String>) -> NativeQrScanOutcome {
    match status {
        0 => match payload.and_then(|s| extract_pairing_deep_link(&s)) {
            Some(uri) => NativeQrScanOutcome::Scanned { uri },
            None => NativeQrScanOutcome::Unavailable {
                message: "Scanned QR payload was not a valid ollie://pair URI".to_owned(),
            },
        },
        1 => NativeQrScanOutcome::Cancelled,
        2 => NativeQrScanOutcome::PermissionDenied {
            message: payload
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Camera permission denied".to_owned()),
        },
        _ => NativeQrScanOutcome::Unavailable {
            message: payload
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Native QR scanner unavailable".to_owned()),
        },
    }
}

/// Extracts and normalizes an `ollie://pair?...#s=...` URI while preserving case-sensitive tokens.
pub fn extract_pairing_deep_link(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    const PREFIX: &str = "ollie://pair?";
    const SLASH_PREFIX: &str = "ollie://pair/?";

    let rest = if trimmed
        .get(..PREFIX.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(PREFIX))
    {
        &trimmed[PREFIX.len()..]
    } else if trimmed
        .get(..SLASH_PREFIX.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(SLASH_PREFIX))
    {
        &trimmed[SLASH_PREFIX.len()..]
    } else {
        return None;
    };

    if rest.is_empty() || !rest.contains("#s=") {
        return None;
    }
    Some(format!("{PREFIX}{rest}"))
}

/// Buffers a cold-launch `ollie://pair?...#s=...` deep link until the WebView mounts.
#[derive(Default)]
pub struct PendingDeepLink {
    uri: Mutex<Option<String>>,
}

impl PendingDeepLink {
    pub fn store(&self, uri: String) {
        *self.uri.lock() = Some(uri);
    }

    pub fn take(&self) -> Option<String> {
        self.uri.lock().take()
    }
}

/// Handles an incoming OS deep link (from iOS `scene:openURLContexts:` / `application:openURL:`).
pub fn handle_opened_url(app: &AppHandle, raw_url: &str) {
    let Some(uri) = extract_pairing_deep_link(raw_url) else {
        return;
    };
    if let Some(pending) = app.try_state::<PendingDeepLink>() {
        pending.store(uri.clone());
    }
    let _ = app.emit(DEEP_LINK_EVENT, uri);
}

#[cfg(target_os = "ios")]
mod ios_bridge {
    use super::{decode_native_scan_outcome, NativeQrScanOutcome};
    use std::ffi::{c_char, c_void, CStr};
    use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
    use tokio::sync::oneshot;

    const RTLD_DEFAULT: *mut c_void = (-2isize) as *mut c_void;

    type IosQrCallbackFn = extern "C" fn(ctx: *mut c_void, status: i32, payload: *const c_char);
    type IosPresentScannerFn = unsafe extern "C" fn(ctx: *mut c_void, cb: IosQrCallbackFn);

    extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    static REGISTERED_IOS_SCANNER: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
    static SCAN_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

    struct ScanInProgressGuard;

    impl Drop for ScanInProgressGuard {
        fn drop(&mut self) {
            SCAN_IN_PROGRESS.store(false, Ordering::Release);
        }
    }

    /// Called from `main.mm` before `ffi::start_app()` so the linker always retains the native
    /// AVFoundation scanner symbol and Rust can invoke it without link-time dependencies on macOS.
    #[no_mangle]
    pub extern "C" fn ollie_register_ios_qr_scanner(fn_ptr: *mut c_void) {
        REGISTERED_IOS_SCANNER.store(fn_ptr, Ordering::Release);
    }

    fn resolve_present_fn() -> Option<IosPresentScannerFn> {
        let mut ptr = REGISTERED_IOS_SCANNER.load(Ordering::Acquire);
        if ptr.is_null() {
            ptr = unsafe { dlsym(RTLD_DEFAULT, c"ollie_ios_present_qr_scanner".as_ptr()) };
        }
        if ptr.is_null() {
            return None;
        }
        // SAFETY: Both `ollie_register_ios_qr_scanner` and `dlsym("ollie_ios_present_qr_scanner")`
        // resolve to `OllieQrScanner.mm`'s `extern "C" void ollie_ios_present_qr_scanner(...)`.
        Some(unsafe { std::mem::transmute::<*mut c_void, IosPresentScannerFn>(ptr) })
    }

    extern "C" fn on_ios_scan_complete(ctx: *mut c_void, status: i32, payload: *const c_char) {
        if ctx.is_null() {
            return;
        }
        // SAFETY: `ctx` was created with `Box::into_raw` in `present_native_scanner`, and
        // `OllieQrScannerViewController` guarantees invoking the callback at most once.
        let tx = unsafe { Box::from_raw(ctx as *mut oneshot::Sender<NativeQrScanOutcome>) };
        let payload_str = if payload.is_null() {
            None
        } else {
            // SAFETY: `payload` is a NUL-terminated UTF-8 string valid for the callback duration.
            Some(unsafe { CStr::from_ptr(payload) }.to_string_lossy().into_owned())
        };
        let _ = tx.send(decode_native_scan_outcome(status, payload_str));
    }

    pub async fn present_native_scanner() -> NativeQrScanOutcome {
        let Some(present_fn) = resolve_present_fn() else {
            return NativeQrScanOutcome::Unavailable {
                message: "iOS native QR scanner symbol not loaded".to_owned(),
            };
        };

        if SCAN_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return NativeQrScanOutcome::Cancelled;
        }
        let _guard = ScanInProgressGuard;

        let (tx, rx) = oneshot::channel::<NativeQrScanOutcome>();
        let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;

        // SAFETY: `present_fn` dispatches UI presentation asynchronously onto the iOS main queue
        // and invokes `on_ios_scan_complete(ctx, ...)` exactly once.
        unsafe {
            present_fn(ctx, on_ios_scan_complete);
        }

        rx.await.unwrap_or(NativeQrScanOutcome::Cancelled)
    }
}

/// Present the native AVFoundation QR scanner on iOS, or return `Unavailable` on other platforms
/// so the frontend smoothly falls back to its WebView camera / photo / paste scanner.
pub async fn scan_qr_native() -> NativeQrScanOutcome {
    #[cfg(target_os = "ios")]
    {
        ios_bridge::present_native_scanner().await
    }
    #[cfg(not(target_os = "ios"))]
    {
        NativeQrScanOutcome::Unavailable {
            message: "Native iOS AVFoundation QR scanner is not available on this platform"
                .to_owned(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_ollie_pairing_uri_preserving_base64_case() {
        let raw = "  OLLIE://PAIR?v=1&id=Inv_42&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-&host=MacBook&ep=192.168.1.10:51820#s=SecretToken12345678  ";
        let extracted = extract_pairing_deep_link(raw).expect("valid pairing URI");
        assert!(extracted.starts_with("ollie://pair?"));
        assert!(extracted.contains("pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-"));
        assert!(extracted.ends_with("#s=SecretToken12345678"));

        let with_slash = "ollie://pair/?v=1&id=Inv_42&pk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-&ep=192.168.1.10:51820#s=SecretToken12345678";
        let normalized = extract_pairing_deep_link(with_slash).expect("slash pairing URI");
        assert!(normalized.starts_with("ollie://pair?v=1"));
        assert!(normalized.ends_with("#s=SecretToken12345678"));
    }

    #[test]
    fn rejects_non_pairing_deep_links() {
        assert_eq!(extract_pairing_deep_link(""), None);
        assert_eq!(extract_pairing_deep_link("https://example.com"), None);
        assert_eq!(extract_pairing_deep_link("ollie://settings"), None);
        assert_eq!(
            extract_pairing_deep_link("ollie://pair?v=1&id=1&pk=abc"),
            None
        );
    }

    #[test]
    fn pending_deep_link_drains_once() {
        let pending = PendingDeepLink::default();
        assert_eq!(pending.take(), None);
        pending.store("ollie://pair?v=1#s=1234567890123456".to_owned());
        assert_eq!(
            pending.take().as_deref(),
            Some("ollie://pair?v=1#s=1234567890123456")
        );
        assert_eq!(pending.take(), None);
    }

    #[test]
    fn decodes_all_native_status_codes_and_serializes_tagged_json() {
        let uri = "ollie://pair?v=1&id=1&pk=abc&ep=192.168.1.2:51820#s=1234567890123456";
        let scanned = decode_native_scan_outcome(0, Some(uri.to_owned()));
        assert_eq!(
            scanned,
            NativeQrScanOutcome::Scanned {
                uri: uri.to_owned()
            }
        );
        let json = serde_json::to_value(&scanned).unwrap();
        assert_eq!(json["status"], "scanned");
        assert_eq!(json["uri"], uri);

        assert_eq!(
            decode_native_scan_outcome(1, None),
            NativeQrScanOutcome::Cancelled
        );
        assert_eq!(
            decode_native_scan_outcome(2, Some("denied".to_owned())),
            NativeQrScanOutcome::PermissionDenied {
                message: "denied".to_owned()
            }
        );
        assert_eq!(
            decode_native_scan_outcome(3, Some("no camera".to_owned())),
            NativeQrScanOutcome::Unavailable {
                message: "no camera".to_owned()
            }
        );
        assert!(matches!(
            decode_native_scan_outcome(0, Some("https://not-ollie.dev".to_owned())),
            NativeQrScanOutcome::Unavailable { .. }
        ));
    }

    #[tokio::test]
    async fn non_ios_scan_returns_unavailable() {
        let outcome = scan_qr_native().await;
        assert!(matches!(outcome, NativeQrScanOutcome::Unavailable { .. }));
    }
}
