fn main() {
    ollie_desktop_lib::bindings::export(std::env::args().any(|arg| arg == "--check"))
        .expect("IPC contract generation failed");
}
