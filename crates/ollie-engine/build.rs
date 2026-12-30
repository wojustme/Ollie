// Release builds embed the Linux x86_64 unified `ollie-agent` executable in the signed desktop app.
// Developer builds can use a pre-installed remote binary or an explicit local artifact.
fn main() {
    println!("cargo:rustc-check-cfg=cfg(ollie_bundled_helper)");
    println!("cargo:rerun-if-env-changed=OLLIE_BUNDLE_LINUX_X64_AGENT");
    println!("cargo:rerun-if-env-changed=OLLIE_BUNDLE_LINUX_HELPER");
    let bundled = std::env::var_os("OLLIE_BUNDLE_LINUX_X64_AGENT")
        .or_else(|| std::env::var_os("OLLIE_BUNDLE_LINUX_HELPER"));
    if let Some(path) = bundled {
        let path = std::path::PathBuf::from(path);
        assert!(
            path.is_absolute() && path.is_file(),
            "OLLIE_BUNDLE_LINUX_X64_AGENT / OLLIE_BUNDLE_LINUX_HELPER must point to the Linux x86_64 release binary"
        );
        println!("cargo:rerun-if-changed={}", path.display());
        println!(
            "cargo:rustc-env=OLLIE_BUNDLED_LINUX_X64_AGENT_PATH={}",
            path.display()
        );
        println!("cargo:rustc-cfg=ollie_bundled_helper");
    }
}
