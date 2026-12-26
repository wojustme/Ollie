#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = ollie_engine::ssh_auth_main() {
        std::process::exit(code);
    }
    let args: Vec<String> = std::env::args().collect();
    if ollie_desktop_lib::is_chrome_native_host_args(&args) {
        std::process::exit(ollie_engine::run_chrome_native_host());
    }
    if let Some(mcp_args) = ollie_desktop_lib::extract_mcp_stdio_args(&args) {
        std::process::exit(ollie_desktop_lib::run_mcp_stdio(mcp_args));
    }
    ollie_desktop_lib::run();
}
