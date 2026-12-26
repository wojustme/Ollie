//! Exercise the exact OpenSSH callback without linking Tauri in headless tests.
fn main() {
    std::process::exit(ollie_engine::ssh_auth_main().unwrap_or(1))
}
