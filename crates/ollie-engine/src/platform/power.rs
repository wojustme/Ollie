//! Read the native power source without launching pmset or a helper process.
#[cfg(target_os = "macos")]
pub fn on_battery() -> bool {
    use core_foundation::{
        base::{CFType, CFTypeRef, TCFType},
        string::{CFString, CFStringRef},
    };
    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPSCopyPowerSourcesInfo() -> CFTypeRef;
        fn IOPSGetProvidingPowerSourceType(snapshot: CFTypeRef) -> CFStringRef;
    }
    // SAFETY: the Copy result is owned and released by CFType. The Get result
    // is borrowed from the still-live snapshot and retained by CFString.
    unsafe {
        let raw = IOPSCopyPowerSourcesInfo();
        if raw.is_null() {
            return false;
        }
        let snapshot = CFType::wrap_under_create_rule(raw);
        let source = IOPSGetProvidingPowerSourceType(snapshot.as_CFTypeRef());
        !source.is_null() && CFString::wrap_under_get_rule(source) == CFString::new("Battery Power")
    }
}

#[cfg(not(target_os = "macos"))]
pub fn on_battery() -> bool {
    false
}
