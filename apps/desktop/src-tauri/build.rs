//! Tauri v2 构建脚本：读取 `tauri.conf.json` 生成宿主上下文代码并校验 Sidecar 外部二进制资源。

fn main() {
    tauri_build::build()
}
