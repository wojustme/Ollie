//! Dedicated, non-IPC prototype preview origin for Ollie Mobile (iOS & Android).
//! Shares the exact same offline CSP runner as Ollie Desktop so model HTML never runs
//! on the app origin or gains access to Tauri IPC.

use tauri::http::{Request, Response};

const FRAME: &str = include_str!("../../public/prototype-frame.html");
const POLICY: &str = include_str!("../../src/prototypes/policy.json");

pub fn response(request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let policy: serde_json::Value = serde_json::from_str(POLICY).expect("bundled preview policy");
    let valid = request.method() == "GET"
        && request.uri().path() == "/frame"
        && request.uri().query().is_none();
    Response::builder()
        .status(if valid { 200 } else { 404 })
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", policy["csp"].as_str().unwrap())
        .header(
            "Permissions-Policy",
            policy["permissionsPolicy"].as_str().unwrap(),
        )
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff")
        .header("X-DNS-Prefetch-Control", "off")
        .header("Cache-Control", "no-store")
        .body(if valid {
            FRAME.as_bytes().to_vec()
        } else {
            b"Not found".to_vec()
        })
        .expect("fixed prototype response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_prototype_frame_enforces_offline_csp_and_no_tauri_bridge() {
        let resp = response(
            &Request::builder()
                .uri("ollie-prototype://localhost/frame")
                .body(vec![])
                .unwrap(),
        );
        assert_eq!(resp.status(), 200);
        let csp = resp.headers()["Content-Security-Policy"].to_str().unwrap();
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("frame-src 'none'"));
        assert!(!String::from_utf8_lossy(resp.body()).contains("__TAURI"));
    }
}
