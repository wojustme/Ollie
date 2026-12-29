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

#[cfg(target_os = "windows")]
pub fn on_battery() -> bool {
    use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    let mut status = SYSTEM_POWER_STATUS {
        ACLineStatus: 255,
        BatteryFlag: 0,
        BatteryLifePercent: 255,
        SystemStatusFlag: 0,
        BatteryLifeTime: u32::MAX,
        BatteryFullLifeTime: u32::MAX,
    };
    // SAFETY: `status` is a properly aligned stack-allocated Win32 struct.
    unsafe { GetSystemPowerStatus(&mut status) != 0 && status.ACLineStatus == 0 }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn on_battery() -> bool {
    false
}
