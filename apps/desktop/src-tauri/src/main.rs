//! Ollie 桌面端二进制可执行入口。
//!
//! 在 Windows Release 构建中启用 `windows_subsystem = "windows"` 隐藏额外控制台黑窗，
//! 并将完整桌面宿主启动逻辑委托给 `ollie_desktop_lib::run()`。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    ollie_desktop_lib::run();
}
