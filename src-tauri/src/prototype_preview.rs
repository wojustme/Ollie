//! Dedicated, non-IPC frame origin. Never serve model HTML from the app origin.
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
        .expect("fixed preview response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_is_static_and_has_a_distinct_offline_policy() {
        let response = response(
            &Request::builder()
                .uri("ollie-prototype://localhost/frame")
                .body(vec![])
                .unwrap(),
        );
        assert_eq!(response.status(), 200);
        let csp = response.headers()["Content-Security-Policy"]
            .to_str()
            .unwrap();
        for directive in [
            "connect-src 'none'",
            "worker-src 'none'",
            "frame-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
        ] {
            assert!(csp.contains(directive));
        }
        assert!(!String::from_utf8_lossy(response.body()).contains("__TAURI"));
        for uri in [
            "ollie-prototype://localhost/other",
            "ollie-prototype://localhost/frame?secret=x",
        ] {
            assert_eq!(
                super::response(&Request::builder().uri(uri).body(vec![]).unwrap()).status(),
                404
            );
        }
    }
}
