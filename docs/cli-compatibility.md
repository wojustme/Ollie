# CLI 协议兼容性

下表记录 2026 年 12 月 25 日在 Apple M3 Pro、macOS 27.3、arm64 上逐个验证的版本。其他版本需重新运行检查。协议通过仅说明表列范围可用，特定账户的登录状态、可选模型和额度仍由 CLI 决定。

| CLI | 版本 | 验证范围 | 结果 |
| --- | --- | --- | --- |
| Codex，本机安装 | 0.180.0-alpha.5.1 | 从该版本导出 Schema，校验 69 帧 Rust 测试流量及补充样例 | 通过 |
| Codex，临时安装的 npm 稳定版 | 0.180.0 | 同上，独立生成并校验 | 通过 |
| Antigravity，本机安装 | 1.6.1 | 真实 ACP v1 初始化，检查 resume、load、fork、close、图像、音频和嵌入上下文的能力声明 | 通过 |

## 更新 CLI 后复验

在仓库根目录运行。脚本从 `PATH` 查找可执行文件，要求 Python 3.9 或以上版本。Codex 检查还需要 Rust 和 `jsonschema`。使用 `uv` 时会自动为脚本准备独立环境。

```sh
uv run scripts/check-cli.py
uv run scripts/check-cli.py --agent codex
uv run scripts/check-cli.py --agent antigravity
```

也可以用 Python 虚拟环境安装 `jsonschema==4.25.1` 后执行 `python scripts/check-cli.py`。单测 Antigravity 只需 Python 标准库。检查两个 CLI 时会分别报告结果，任一缺失、超时或协议不符都会以非零状态退出。客户端使用临时工作目录和独立配置目录，真实 CLI 仅执行版本查询、Schema 导出和 ACP 初始化。不会向模型发送任务。

### 覆盖范围

- Codex 通过 `app-server generate-json-schema --experimental` 导出与 Ollie 实验性 API 开关一致的 Schema。脚本调用 `cargo test --locked -p ollie-agents --test protocol_regression codex_`，仅从测试替身收集 Ollie 实际发出的 JSON-RPC 消息。测试完成即清理临时文件。
- 检查初始化、模型分页、配置读取、创建与恢复会话、Plan、沙箱、追加指令、取消、用户问答和额外权限的批准及拒绝。额外授权范围强制为当前轮。另用样例检查原生 Fork、临时只读 Review、本地图片、推理强度和速度、终态通知及审批。脚本核对参数结构、类型和枚举，额外拒绝未声明的参数，避免 CLI 移除可选字段后 Ollie 仍静默传值。
- Antigravity 使用空的客户端能力表发送 `initialize`，核对 JSON-RPC 响应 ID、协议版本和七项能力声明。缺失某项时，脚本标记为未达到完整兼容基线。实际应用仍可按能力选择历史重放或附件路径回退。该检查不会创建会话或执行 Fork。

### 自动化范围

[CI](../.github/workflows/ci.yml) 的独立 macOS 任务在临时目录安装固定的 `@openai/codex@0.180.0`，调用上述 Codex 检查。更新固定版本之前先在本地验证对应版本，再同步本表。Antigravity 握手使用本机安装的 `agy`。日常 `cargo test --workspace --locked` 可在未安装 CLI 的环境下运行模拟协议测试。真实模型交接与资源用量另见[原生性能压测](performance.md)。
