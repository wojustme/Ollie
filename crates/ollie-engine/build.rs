// Release builds embed the Linux executable in the signed desktop program.
// Developer builds can use a pre-installed helper or an explicit local artifact.
fn main() {
    println!("cargo:rustc-check-cfg=cfg(ollie_bundled_helper)");
    println!("cargo:rerun-if-env-changed=OLLIE_BUNDLE_LINUX_HELPER");
    if let Some(path) = std::env::var_os("OLLIE_BUNDLE_LINUX_HELPER") {
        let path = std::path::PathBuf::from(path);
        assert!(
            path.is_absolute() && path.is_file(),
            "OLLIE_BUNDLE_LINUX_HELPER must point to the Linux x64 release binary"
        );
        println!("cargo:rerun-if-changed={}", path.display());
        println!("cargo:rustc-cfg=ollie_bundled_helper");
    }
}
