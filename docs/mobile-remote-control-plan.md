# Ollie 手机远程控制方案（局域网首版 · iOS & Android）

**状态：设计定稿，待进入代码实施。** 本文记录经架构与交互评审确认的工程方案；文中的新增模块、协议和阶段目标在落地前不代表当前二进制已包含对应功能。

**目标：** 手机（Android & iOS）在局域网直连正在运行的桌面端 `Ollie.app`，共享同一份项目、会话、Git Worktree、SSH 连接和执行引擎。电脑负责模型请求、CLI、Git、文件写入与快照；手机负责实时查看、多模态输入、Diff 审阅、审批拍板与工作区收尾。产品体验对标 Antigravity / Codex 远程控制，不做远程桌面投屏，也不把 Agent 引擎搬到手机或云端。

**定稿路线：** 同仓 Monorepo Tauri v2 独立移动薄壳（`src-mobile/` + `mobile.html` + `src/mobile/`）+ 桌面内嵌局域网远控模块（`crates/ollie-control`）+ Rust 原生端到端公钥加密连接。第一阶段（P0 + P1）聚焦**纯本地零云端依赖的局域网闭环**；第二阶段（P2）在同一业务协议与加密包络下扩展跨网出站中继与 APNs/FCM 推送。

**具体参考：** 已对照 `ccch1mneyyy/dsh-Go`（固定审阅提交 `ec90b5c8291d5ecf33a4615322d05b5ffb931e70`）的稳定电脑身份、可替换承载层与 `controlReady` 会话恢复测试思想，结合 Ollie 内嵌 Rust 引擎架构独立设计。差异与许可证边界见[第十二节](#十二dsh-go-参考分析)。

---

## 一、核心设计共识

| 决策项 | 已确认方案 |
| --- | --- |
| 手机客户端形态 | **Tauri v2 独立移动薄壳 App（iOS & Android）**，同仓共享 React 19/TS 组件库；Rust 层原生负责局域网通信与加密，免装任何自签 CA 证书；不打包 `ollie-engine` / PTY / Git |
| 工程组织结构 | **同仓 Monorepo 多入口**：前端新增 `mobile.html` + `src/mobile/`；Rust 新增 `crates/ollie-control-protocol`、`crates/ollie-control` 与移动宿主 `src-mobile/` |
| 执行位置与权威 | 始终复用桌面端同一个 `Arc<OllieEngine>`；桌面是唯一状态与队列权威，手机视图可随时从快照与游标重建 |
| 第一阶段网络 | **纯局域网（LAN）直连**，零云端依赖；桌面固定 `Ed25519` 公钥绑定电脑身份，使用经过评审的端到端加密握手（如 WebSocket + Noise IK），IP 变化不等于身份变化 |
| 局域网发现与配对 | **扫码多网卡 IP 直连为主** + **mDNS (`_ollie._tcp.local.`) 自动发现（需输入桌面 6 位动态配对码防同网他人骚扰，兼作 DHCP 换 IP 自动找回）** + **手动 `IP:Port` 跨子网兜底**；双端比对 6 位核对码确认 |
| 默认项目可见范围 | 桌面配对确认弹窗**默认预勾选「全部本地项目 + 桌面已连接在线的 SSH 项目 + 无项目单聊」**及标准控制能力（确认前用户可按需取消） |
| 执行权限模型 | **无缝继承 + 单向降权棘轮**：续接会话沿用桌面已设模式（含 `Auto` / `AcceptEdits`），新建会话继承项目 `default_execution_mode`；手机端**只允许维持或下调模式，禁止调高**；触发审批时仅支持 `允许本次 / 拒绝`；始终禁用 `ollie_computer` 与全局设置修改 |
| 第一阶段功能范围 | 会话流式对话、计划/工具折叠、单次审批、回答提问、两段防误触急停、**只读 Git Diff 审阅**、**Agent/模型切换与权限下调**、**会话轻管理与待发队列暂停/撤回**、**相机拍照/相册图片附件**、**内置 `ollie_prototype` 隔离沙箱只读预览**、**Worktree 合并落地 (`land_worktree`) 与两阶段快照回滚 (`Recovery`)** |
| 明确不做（首版） | 远程交互式 PTY 终端、远程物理屏幕控制（`ollie_computer`）、远程修改模型密钥/MCP/自定义 CLI、跨网公网中继（放 P2） |
| 手机导航层级 | 底部三栏（`会话 / 待处理 / 设备`）；会话内收起底栏，顶部设 `对话 \| Diff (+N)` 分段切换；原型点卡片全屏沙箱抽屉；模型/降权/合并 Worktree/快照回滚收纳进会话右上角 `⋯` 底部抽屉（强制预览确认） |
| 桌面电源与驻留 | 开启远控时**关闭主窗口默认最小化驻留托盘**；**外接电源（AC）默认阻止系统空闲休眠**，**电池供电默认仅在有运行中或待审批/提问任务时阻止休眠**（均可手动覆盖） |
| 手机后台与通知 | **纯本地零云端**：Android 有活动任务时可选开启常驻通知服务（Foreground Service）保活弹本地提醒；iOS 支持前台/短后台本地通知与 Taptic 震动，解锁回前台 `<150ms` 自动拉取增量游标 |

---

## 二、用户路径与第一阶段能力边界

### 2.1 一条完整的局域网使用路径

1. 用户在桌面端打开「设置 → 远程控制（局域网）」，开启开关；桌面启动局域网加密监听与 mDNS 服务广播，并联动托盘驻留与 AC 防空闲休眠策略。
2. 点击「添加手机」，桌面生成 2 分钟有效的一次性配对二维码（内含桌面 `Ed25519` 公钥、本机过滤虚拟网卡后的可用局域网 `IP:Port` 列表与 128-bit 一次性配对秘密）及 6 位动态配对码。
3. 手机打开 `Ollie Mobile`（iOS / Android），通过原生相机扫码（并发探测候选局域网 IP 择优建连），或从 mDNS 列表点选电脑并输入 6 位动态码，在本地硬件密钥库生成设备身份并发起加密握手。
4. 双端展示一致的 6 位核对码；桌面弹窗默认预勾选全部本地项目、当前已连接的 SSH 项目与单聊，用户点击「确认绑定」即完成配对。
5. 离开工位后，手机直接进入刚才桌面上正在 `Auto` 或 `AcceptEdits` 模式运行的会话：
   - 查看流式回复、步骤清单与折叠工具调用，或点开 `ollie_prototype` 原型卡片在离线沙箱中全屏预览交互效果；
   - 点击顶部 `Diff (+N)` 分段标签，横向滑动复查 Agent 刚自动修改的所有文件与代码行；
   - 用手机相机拍下白板草图或从相册选择报错截图，连同补充指令发送给桌面引擎，界面依次反馈 `已送达桌面 → 队列排队 (rev) → 桌面执行中`；
   - 若遇到需要拍板的终端命令（如 `cargo test`），收到本地震动提醒后单次点击「允许本次」或「拒绝」；若想收紧权限，可在 `⋯` 抽屉将当前会话从 `Auto` 单向下调至 `Supervised` 或 `Plan`；
   - 任务验收无误后，在 `⋯` 抽屉预览无冲突后一键将 Worktree 合并回目标分支（`land_worktree`），或通过 `RecoveryPreview` + `RecoveryStamp` 安全回滚到指定历史轮次。
6. 手机锁屏再点亮或路由器 DHCP 更换了电脑局域网 IP 时，手机先锁定写操作、按已绑定桌面公钥在 `<150ms` 内完成重连与游标重同步，随后解锁操作，绝不重复发送既有指令。

### 2.2 首版支持矩阵

| 领域 | 第一阶段（局域网 iOS & Android）支持范围 |
| --- | --- |
| 连接与设备管理 | 单台桌面配对多台自用移动设备（首版建议上限 5 台）；展示延迟、IP、就绪状态；DHCP 换 IP 按公钥无感重绑；桌面一键单台撤销 |
| 项目、单聊与 SSH | 本地项目、无项目单聊、**桌面已连接在线的 SSH 远端项目**；桌面 SSH 断开时手机只读提示回桌面重连，手机不接触 SSH 私钥与口令 |
| 消息与多模态附件 | 分页历史、流式输出、步骤计划、工具轨迹折叠；支持**手机相机拍照 / 相册选取光栅图片**（PNG/JPEG/WebP/GIF）上传至桌面 `state/blobs` 发送 |
| 会话配置与权限控制 | 在桌面已配置就绪的 Agent / 模型 / 推理强度间切换；无缝沿用会话既有 `executionMode`（含 `Auto`），支持**单向往低调低模式** |
| 审批与提问 | 单次批准（`allow_once`）/ 拒绝、回答 `QuestionCard` 单选/多选/补充文本；双端同时操作由引擎原子裁决 |
| 代码审阅与原型预览 | 只读查看当前会话 `WorktreeDiffResponse`（改动文件清单与统一 Diff）；内置 `ollie-prototype://` 离线隔离 CSP 沙箱预览 HTML 原型卡片 |
| 工作区收尾与恢复 | 会话新建、置顶、重命名、空闲归档；待发队列查看、暂停/恢复、撤回消息；**合并 Worktree (`land_worktree`)** 与 **两阶段快照回滚 (`preview_recovery` → `apply_recovery`)** |

### 2.3 首版明确禁止的红线

- 不在手机端运行 `OllieEngine`、模型 CLI、本地 Git 或保存模型 API Key / OAuth 凭证。
- 不开放远程交互式 PTY 终端（Workbench Shell），不开放通用本机端口转发或任意文件路径浏览。
- 远程发起或续接任务**强制禁用 `ollie_computer`（物理桌面截屏与键鼠接管）**。
- 禁止从手机端**调高**会话或项目的 `executionMode`，禁止从手机端发出“本轮/永久提升为完全访问”的审批决策。
- 禁止从手机端新增/修改全局设置、模型密钥、外部 MCP 配置或自定义 CLI 可执行路径。

---

## 三、当前代码基础与改造缺口

| 现有基础 | 代码位置 | 本方案演进方式 |
| --- | --- | --- |
| Tauri v2 + React 19 同构技术栈 | [`package.json`](../package.json)、[`src-tauri/Cargo.toml`](../src-tauri/Cargo.toml) | 同仓新增 `mobile.html`、`src/mobile/` 与轻量移动宿主 `src-mobile/`，复用前端类型与渲染组件 |
| 内嵌引擎与宿主窗口解耦 | [`HostBridge` / `OllieEngine`](../crates/ollie-engine/src/lib.rs) | 使用多播/组合桥接保留桌面托盘、HUD 与快捷键，同时向局域网远控层输出授权裁剪后的事件流 |
| 待发消息与回执表已入 SQLite | [`pending_messages` / `message_receipts`](../crates/ollie-storage/src/queue.rs) | 扩展远程请求幂等回执表 `remote_requests` 与设备来源元数据 |
| 队列自动推进仍在前端 Store | [`createMessages`](../src/ipc/store/messages.ts) | **P0 首要改造**：将自动调度、暂停态与 `expectedRevision` 收归 `OllieEngine` 统一持有 |
| 四档执行模式与权限门禁完备 | [`EnginePermissionGate`](../crates/ollie-engine/src/permissions.rs)、[`ProjectRecord`](../crates/ollie-core/src/types.rs) | 支持沿用桌面会话模式，在引擎入口校验远程请求“只降不升”及禁用 `ollie_computer` |
| 光栅图片附件嗅探与沙箱读取 | [`attachments.rs`](../crates/ollie-engine/src/attachments.rs) | 开放受控图片分块/限流上传至 `state/blobs`，复用现有魔数 MIME 嗅探与大小上限校验 |
| 离线 CSP 原型预览自定义协议 | [`prototype_preview.rs`](../src-tauri/src/prototype_preview.rs) | 在 `src-mobile/` 注册相同 `ollie-prototype://localhost/frame` 协议与严格离线 CSP，零 `__TAURI` 暴露 |
| Worktree Diff、合并与两阶段回滚 | [`RecoveryPreview` / `RecoveryStamp`](../crates/ollie-engine/src/lib.rs) | Remote API 暴露只读 Diff、`land_worktree` 与两阶段 `preview_recovery` / `apply_recovery` |
| 托盘驻留与防休眠控制器 | [`src-tauri/src/lib.rs`](../src-tauri/src/lib.rs)、`KeepAwakeController` | 接入远控开启态与 AC/电池供电感知，按供电状态动态维护系统防空闲休眠断言 |

---

## 四、总体架构与同仓目录规划

### 4.1 阶段一局域网拓扑

```text
Ollie Mobile (iOS / Android · Tauri v2 薄壳)
  ├─ WebView: mobile.html + src/mobile/ (React 19 移动交互层 + ollie-prototype:// 离线沙箱)
  └─ src-mobile (Rust 轻量原生层 · 不链接 ollie-engine)
       ├─ 原生相机扫码 / mDNS 发现 (_ollie._tcp.local.) / 网络切换监听
       ├─ Secure Enclave (iOS) / Android Keystore 硬件设备密钥 + Android 可选常驻通知服务
       └─ LanControlClient (WebSocket + Noise IK 端到端双向认证加密 · 连接代次管理)
                  │
                  │ 局域网直连 (Wi-Fi / 跨 VLAN 有线无线互通 · RTT 1~5ms)
                  ▼
桌面端 Ollie.app (macOS / Windows 11)
  ├─ crates/ollie-control：局域网监听、mDNS 广播、配对确认、逐消息鉴权、有界事件订阅
  ├─ TauriHostBridge：主窗口、托盘驻留、AC/电池防休眠联动、通知与本地 HUD
  └─ 共享同一个 Arc<OllieEngine>
       ├─ 权威待发队列 (expectedRevision)、运行态快照、幂等回执
       ├─ SQLite / state/blobs 图片附件 / Git Worktree & Recovery 快照
       └─ 内置模型、本地 CLI 及桌面已建立的 SSH 远端会话
```

### 4.2 Monorepo 模块边界

| 路径 | 职责与依赖约束 |
| --- | --- |
| `crates/ollie-control-protocol`（新增） | 版本化请求/响应/事件 Envelope、受限 DTO、错误码、握手载荷；纯数据结构，不依赖 Tauri 或 `ollie-engine`，供桌面、手机壳与前端 TS 绑定共用 |
| `crates/ollie-control`（新增） | 桌面远控服务：配对邀请生命周期、Noise IK 服务端、mDNS 注册、设备授权检查、Remote API 白名单分发、每设备有界事件队列 |
| `crates/ollie-engine` | 权威队列调度器、远程请求来源标记、单向降权校验、远程禁用 `ollie_computer` 强校验、快照与事件游标原子屏障 |
| `crates/ollie-storage` | `remote_devices`、`remote_requests` 幂等回执、队列服务端暂停/版本控制与审计摘要 |
| `src-tauri/` | 桌面「设置 → 远程控制」宿主命令、关窗驻留托盘联动、AC/电池供电状态检测与 `KeepAwakeController` 协同 |
| `src-mobile/`（新增） | **iOS & Android Tauri v2 薄壳宿主**：加密传输客户端、mDNS 扫描（含 Android 按需 `MulticastLock`）、相机扫码、硬件密钥签名、本地通知与 `ollie-prototype://` 静态隔离协议 |
| `mobile.html` + `src/mobile/`（新增） | 移动端独立入口与页面（配对向导、底部三栏、对话/`Diff` 双视图、图片选择、原型抽屉、`⋯` 操作抽屉），按需复用 `src/i18n`、`src/components/MarkdownView` 及 CSS 语义令牌 |

**编译隔离铁律：** `src-mobile/Cargo.toml` 严禁直接或间接依赖 `ollie-engine`、`ollie-agents`、`ollie-workspace`、`ollie-computer`、`portable-pty`，从编译期杜绝把桌面引擎和子进程依赖带入移动端二进制。

### 4.3 身份与链路三层抽象

- **`OllieHostRef`**：已绑定的桌面固定 `Ed25519` 公钥完整指纹与显示名称。IP、主机名、mDNS 实例名变化均不能合并或覆盖公钥信任。
- **`RouteHint`**：当前候选局域网 `IP:Port` 列表（来自二维码多网卡枚举、mDNS TXT/A 记录或用户手动输入），仅作寻址线索，不代表授权。
- **`AuthenticatedLink`**：已完成双向密码学认证的活动加密连接及客户端递增的 `connectionGeneration`。P2 接入跨网中继时仅在此层新增 `RelayCarrier`，上层业务状态机零改动。

---

## 五、局域网发现、配对与加密传输

### 5.1 三通道发现与防骚扰配对流程

1. **桌面创建一次性配对邀请**：默认有效期 120 秒，包含 `128-bit` 随机秘密、协议版本、桌面 `Ed25519` 公钥、过滤掉 loopback/虚拟隧道网卡（如 `utun`/`docker`/`vEthernet`）后的本机局域网 `IP:Port` 列表，以及一个同步展示在桌面屏幕上的 **6 位动态配对码**。
2. **通道 A — 原生相机扫码（推荐主路径）**：手机直接解析二维码中的桌面公钥、多网卡地址与一次性秘密，并发/快速择优探测可达的局域网 IP（通常 `<50ms`），即使企业 Wi-Fi 禁用了组播或 iOS 未授予本地网络权限也能直接连通。
3. **通道 B — mDNS 自动发现（`_ollie._tcp.local.`）**：
   - 广播仅暴露协议版本、桌面公钥短摘要与显示名，不暴露项目名或敏感路径。
   - **防骚扰门禁**：手机从发现列表点选某台电脑时，必须先输入桌面当前显示的 **6 位动态配对码**，通过服务端速率限制与配对码初筛后，桌面端才会弹出配对确认框，杜绝大办公网路人乱点弹窗骚扰。
4. **通道 C — 手动 `IP:Port + 6 位动态码`**：服务于公司有线网（如 `10.12.x.x`）与办公 Wi-Fi（如 `10.18.x.x`）跨子网路由互通但无 mDNS 组播的环境。
5. **双向认证与双端核对绑定**：
   - 手机在硬件密钥库（iOS Secure Enclave / Android Keystore）生成设备密钥并完成加密握手，双端同时展示由握手转录哈希派生的 **6 位核对码（SAS）**。
   - 桌面配对弹窗默认预勾选「全部本地项目 + 桌面当前在线的 SSH 项目 + 单聊」及标准操控权限（用户可在弹窗内随时取消任意项目或收紧权限），点击「确认绑定」后原子消费邀请并持久化设备公钥。

### 5.2 加密协议与零证书体验

- 手机 Rust 层与桌面 Rust 层在 WebSocket 二进制帧之上运行经评审的 **Noise IK**（或等价双向公钥绑定密码套件，如 `snow` crate），将桌面静态公钥、设备静态公钥与协议版本绑定进握手哈希。
- **不依赖浏览器 TLS CA 体系**，无需引导用户在 iOS「证书信任设置」或 Android 系统凭据中安装自签根证书，也绝不退回明文 HTTP/WS。
- 新连接激活遵循“收到首个通过认证的业务握手帧后再原子替换旧连接映射”，旧连接延迟到达的 `close` 事件不得误删新连接在线态。

### 5.3 DHCP IP 漂移与局域网异常专项诊断

- **DHCP IP 无感找回**：已配对手机重连原 `IP:Port` 超时时，自动触发短时 mDNS 查询匹配目标桌面公钥指纹；经 Noise IK 验证确实持有同一桌面私钥后自动更新本地 `RouteHint`，无需重新配对。
- **精准诊断分类**（替代笼统“连接失败”）：
  1. `手机未连 Wi-Fi（当前处于 4G/5G 蜂窝网络）`；
  2. `iOS 本地网络权限未开启`（提示开启路径，并引导可直接扫码 IP 绕过）；
  3. `同 Wi-Fi SSID 但 TCP 握手超时`（提示检查访客/企业路由器 **AP 隔离** 或桌面系统防火墙）；
  4. `桌面已休眠或 Ollie.app 已退出`；
  5. `主机公钥不匹配 / 授权已被桌面撤销`（立即阻断重连并明确提示，绝不换 IP 绕过）。

---

## 六、权限模型、安全防线与撤销语义

### 6.1 无缝继承与「只降不升」单向棘轮

1. **会话模式继承**：
   - 手机操作桌面既有会话时，沿用该会话当前的 `thread.execution_mode`（包括 `Auto` 与 `AcceptEdits`），同时受 `project.max_execution_mode` 钳制，确保用户离开工位后无需为每个文件修改反复点按审批。
   - 手机在已授权项目下新建会话时，初始模式取 `project.default_execution_mode`（无项目单聊取默认安全模式）。
2. **单向降权棘轮（Lower-Only Ratchet）**：
   - 顺序定义为 `Plan < Supervised < AcceptEdits < Auto`。
   - 远程客户端调用 `threads.update_config` 修改 `execution_mode` 时，引擎强制断言 `requested_mode <= thread.execution_mode`。任何试图从手机端调高模式的请求均由服务端直接返回 `forbidden`。
   - 一旦用户在手机端将会话从 `Auto` 下调为 `Supervised`，后续也只能在桌面端重新调回 `Auto`。
3. **单次审批约束**：
   - 当轮次触发 `ApprovalRequest` 时，手机端仅允许提交 `Allow`（单次允许当前调用）或 `Deny`（拒绝），不开放修改 `TurnGrant::FullAccess` 或顺带改写会话长期模式的入口。
   - 若底层某个外部 CLI 的权限提示仅支持“永久修改配置放行”而不支持单次放行（`!can_allow_once`），手机端仅展示「拒绝」与「请回桌面处理」。

### 6.2 远程硬隔离边界

- **执行来源全程注入引擎**：手机发起的消息、队列项、配置变更、合并和回滚均携带服务端认证会话注入的 `RequestOrigin::Remote { device_id }`，不可由客户端报文伪造，入库排队后也不丢失。
- **物理电脑控制硬禁用**：对于 `RequestOrigin::Remote` 发起的轮次，引擎在构建工具目录与执行门禁双处强制剥离并拒绝 `BUILTIN_COMPUTER_MCP_ID`（`ollie_computer`），不受桌面全局设置影响。
- **SSH 项目信任边界**：SSH 密钥、口令、跳板机代理与主机指纹校验完全保留在桌面 `OllieEngine`。桌面 `connectedSsh` 在线时，手机通过同一套会话协议无缝操控该 SSH 项目；桌面 SSH 断线时，引擎对远程写请求返回 `ssh_disconnected`，不在手机端建立或转发任何 SSH 认证交互。
- **图片附件与原型预览安全**：
  - 手机上传图片须先走受限上传接口（校验单张大小 `<= MAX_FILE_BYTES`、单条消息总附件数上限及 PNG/JPEG/WebP/GIF 魔数嗅探）落入桌面 `state/blobs` 并登记暂存票据，严禁由手机报文直接指定任意本机文件路径作为 `AttachmentRef`。
  - 手机预览 `ollie_prototype` 原型内容必须渲染在 `src-mobile` 注册的 `ollie-prototype://localhost/frame` 独立 Origin 沙箱内（`connect-src 'none'`, `frame-src 'none'`, 无 `__TAURI` IPC 桥），且 Markdown / 工具输出全程清洗防 XSS。

### 6.3 撤销与范围收紧

- 桌面在「设置 → 远程控制」新增项目后，按用户配置（默认自动纳入或手动勾选）更新授权版本；桌面取消某项目勾选或撤销某台手机时：
  - 立即递增设备授权版本、断开或重同步现有连接、停止投递被移除项目的事件；
  - 暂停该设备在待发队列中尚未执行的排队项；若该设备正在驱动一个远程发起的活动轮次，按桌面提示支持一键顺带中止该轮次；
  - 桌面本地发起的其他任务与已落盘产生的文件结果保持原状，如实呈现。

---

## 七、协议契约与多端状态一致性

### 7.1 编译期白名单 Remote API

不直接映射或裸露桌面全部 Tauri `invoke` 命令，采用独立版本化协议：

| 方法组 | 核心能力与服务端校验 |
| --- | --- |
| `session.hello / bootstrap / resume` | 协议版本校验、设备授权投影、在线 SSH 列表、运行态快照与事件游标续接 |
| `projects.list / threads.list / turns.page` | 仅返回已授权项目与单聊；历史轮次分页拉取，避免首屏全量阻塞 |
| `threads.create / threads.update_meta / threads.update_config` | 新建会话、重命名/置顶/空闲归档、切换已就绪 Agent/模型/推理强度、**单向下调 `executionMode`** |
| `attachments.upload_image` | 受限图片二进制/分块上传、魔数 MIME 嗅探、写入 `state/blobs` 并返回受认证暂存引用 |
| `messages.send / queue.list / queue.pause / queue.resume / queue.remove` | 绑定 `requestId` 幂等落盘与 `expectedRevision` 队列并发控制 |
| `approvals.resolve / questions.answer` | 绑定 `approvalId + turnId + previewHash` 原子裁决；先成者生效，后到端返回 `already_resolved` 及最新状态 |
| `turns.cancel / turns.steer` | 精确绑定预期 `turnId` 与调度阶段，防止误停后继审查轮 |
| `workspace.diff / prototypes.get` | 只读获取会话 `WorktreeDiffResponse` 及指定轮次关联的 `ollie_prototype` 快照数据 |
| `workspace.land_worktree` | 校验会话空闲且属于授权项目，执行合并至目标分支并返回 `LandWorktreeResult` |
| `workspace.preview_recovery / workspace.apply_recovery` | 两阶段回滚：先返回 `RecoveryPreview`（受影响文件、未追踪项与 `RecoveryStamp`），确认时校验 `stamp` 仍新鲜，自动留存 `Rescue` 快照并递增 `history_epoch` |
| `devices.self_status / devices.disconnect_self` | 查询当前设备授权矩阵与桌面电源/SSH 状态，或主动解除本机连接 |

### 7.2 引擎权威队列迁移（P0 关键前置）

将当前位于前端 `src/ipc/store/messages.ts` 的 `scheduleNextMessage` 迁入 `OllieEngine`：

1. 每个会话在引擎内维护单一权威队列状态（`running / paused / requires_confirmation / editing_lock`）与单调递增的 `queueRevision`。
2. 桌面窗口与手机 App 均变为纯粹的命令提交者与事件订阅者，彻底消除双前端抢推下一条消息的竞态。
3. 桌面用户正在编辑某条待发队列消息时，向引擎申请显式暂停状态；恢复前手机端可见「桌面正在编辑队列（已暂停）」且不会抢跑发送。
4. 每次发送携带客户端生成的稳定 `requestId` 先写入 `remote_requests` / `pending_messages` 事务：
   - 界面严格按服务端回执展示三段状态：**`已送达桌面（持久化成功）` → `队列排队中 (rev)` → `桌面执行中`**；
   - 局域网闪断超时后重连，手机先按原 `requestId` 查询回执，命中已入队或已执行记录直接恢复状态展示，绝不重复创建第二轮调用。

### 7.3 快照屏障、有界背压与「两层就绪门禁」

- **原子快照屏障**：`session.bootstrap / resume` 在同一引擎版本锁屏障下同时截取运行态快照（含正在流式输出的增量文本、活动工具、待审批预览、问题卡片、队列版本）与事件游标 `cursor`，杜绝快照与实时流之间漏掉或重放中间事件。
- **每设备有界发送缓冲**：引擎主流程绝不等待慢速无线网络；单个手机缓冲溢出时主动断开该慢连接并下发 `resync_required`，保障桌面模型流式落盘零卡顿。
- **手机端两层门禁**：
  1. **链路就绪（`linkReady`）**：WebSocket + Noise IK 握手成功，桌面公钥校验通过；
  2. **控制就绪（`controlReady`）**：当前 `connectionGeneration` 下的会话快照与事件游标已收敛，且 `historyEpoch`、`turnId`、审批 `previewHash` 已对齐。
  - **门禁铁律**：后台切回、Wi-Fi 重连或 DHCP 换 IP 期间，立即置 `controlReady = false`，页面可只读浏览并保留输入框草稿与已选图片，但所有写按钮（发送、批准、急停、合并、回滚）强制锁定直至新代次快照收敛。

---

## 八、手机端交互规范（Android & iOS）

### 8.1 导航骨架与核心界面

1. **一级底部三栏（`会话 / 待处理 / 设备`）**：
   - **会话列表**：顶部常驻局域网状态胶囊（主机名、IP、RTT 延迟、就绪态）；支持搜索、项目胶囊筛选（含 `[SSH 在线/离线]` 标签）、下拉主动对齐游标；存在待审批/提问的会话自动置顶；卡片左滑呼出轻量快捷操作（`置顶 / 重命名 / 空闲归档`，不设删库高危入口）；`+ 新建会话` 采用底部半屏抽屉。
   - **待处理中心**：集中处理跨项目的单次审批（`ApprovalCard`）与提问（`QuestionCard`），支持大拇指热区操作与处理完自动滑入下一条。
   - **设备与局域网**：展示桌面公钥指纹、硬件密钥状态、桌面电源策略、本机后台通知开关及局域网三项健康自检。
2. **二级沉浸式会话页（自动收起底部三栏，最大化阅读与软键盘空间）**：
   - **顶部导航栏**：左侧返回按钮（附带跨会话未处理审批角标防漏批）；中间 **`对话 | Diff (+N)` 分段切换器**；右侧 **两段确认防误触「急停」**（首次点击变红提示“确认停止 #Turn?”，二次点按才发 `turns.cancel`，并区分 `停止请求已送达` 与 `已停止`）及 **`⋯` 会话操作入口**。
   - **`对话` 视图**：
     - 若当前会话有待审批/提问，输入框上方吸底浮现快捷拍板横幅；
     - 步骤计划（Plan）与连续工具调用默认聚合成单行紧凑折叠条，点开可横向滑动查看详情；
     - 内嵌 `ollie_prototype` 卡片支持点击「全屏预览」拉起离线沙箱抽屉；
     - 向上翻阅历史时不强行拉回滚动条，底部浮现 `↓ 正在流式输出新内容` 悬浮胶囊；
     - 输入栏支持 `📷 拍照` / `🖼 相册` 挂载图片缩略图胶囊、快捷指令条与多行自适应增高。
   - **`Diff (+N)` 视图**：展示当前会话改动文件清单、`+/-` 行数统计及语法着色统一 Diff，支持单文件折叠与独立横向滚动。
   - **`⋯` 会话操作底部抽屉（Bottom Sheet）**：
     - 切换桌面已就绪的 Agent / 模型 / 推理强度；
     - **单向降权选择器**（高于当前会话上限的档位带锁置灰）；
     - **合并 Worktree (`land_worktree`)**：展示源分支、目标分支与文件统计，二次确认后合并；
     - **快照回滚 (`Recovery`)**：先请求 `preview_recovery` 展示受影响文件与未追踪变更，并明确提示“当前未提交修改将自动备份至 Rescue 快照”，用户二次确认后凭 `RecoveryStamp` 提交回滚。

### 8.2 iOS 与 Android 双平台原生细节

| 维度 | iOS 端适配（iPhone） | Android 端适配 |
| --- | --- | --- |
| 屏幕与键盘安全区 | 灵动岛/刘海顶部避让 + 底部 Home Indicator 安全区 + 软键盘平滑顶起 | Edge-to-Edge 状态栏/手势条透明沉浸 + `WindowInsets.ime` 软键盘高度同步 |
| 局域网权限与省电 | 请求 `NSLocalNetworkUsageDescription` 前展示用途引导；若被拒自动引导使用相机扫码 IP 直连 | `NsdManager` + `WifiManager.MulticastLock` 仅在发现页或 DHCP 失联重寻址时按需持有，连上即释放省电 |
| 系统返回与手势隔离 | 左边缘右滑返回会话列表；**代码块与 Diff 横向滚动区锁定水平手势**，防误触边缘返回 | 支持 Android 预测式返回（Predictive Back），按 `底部抽屉 → 软键盘 → Diff 视图 → 对话页 → 会话列表` 逐级回退 |
| 硬件密钥与防窥 | 设备身份私钥存入 Keychain（优先 Secure Enclave 绑定）；多任务切换视图自动模糊代码画面 | 设备身份私钥存入 Android Keystore（硬件支持时启用 StrongBox）；多任务最近应用卡片自动模糊防窥 |
| 防盲批与触感反馈 | 高风险审批需滚动至完整工作目录与命令/补丁参数可见才解锁「允许本次」；配合 Taptic Engine 触感反馈 | 同等 `targetVisible` 防盲批解锁门禁；配合系统 Haptic 触感分级反馈 |

---

## 九、桌面电源驻留、手机后台提醒与数据存储

### 9.1 桌面端托盘驻留与智能防休眠

- **关窗驻留托盘**：当「局域网远程控制」处于开启状态时，用户关闭桌面端主窗口默认隐藏至系统托盘继续提供局域网服务（除非用户显式执行「退出 Ollie」）。
- **按供电状态智能防空闲休眠**（扩展 `KeepAwakeController`）：
  - **外接电源（AC Power）**：远控开启期间默认阻止操作系统空闲睡眠（合盖硬件强制睡眠除外），保证用户随时拿出手机都能在线发起新任务；
  - **电池供电（Battery）**：默认仅在存在运行中轮次或未决审批/提问时阻止空闲睡眠，空闲无任务时允许电脑按系统策略休眠省电；
  - 设置页提供显式开关供用户随时覆盖上述默认行为，并在手机「设备」页透明展示桌面当前电源策略。

### 9.2 第一阶段纯本地后台与提醒策略

- **零云端推送网关**：第一阶段不依赖任何外部服务器，也不采集设备公网 Push Token。
- **Android 端**：提供「有活动任务时保持后台连接（常驻通知栏服务 Foreground Service）」开关（默认开启，无运行任务时自动退下通知栏不耗电），锁屏或切后台期间收到审批请求、提问或任务完成/失败时即时触发系统本地通知与震动。
- **iOS 端**：在前台及系统允许的短后台窗口内触发本地通知与 Taptic 震动；当锁屏较久被 iOS 挂起 Socket 后，用户点亮解锁切回 App 瞬间（局域网 `<150ms`）自动完成握手与增量游标拉取，若有待审批项立即置顶弹出拍板横幅。APNs / FCM 跨网离线唤醒留至 P2 阶段统一建设。

### 9.3 SQLite 持久化与隐私最小化

- 桌面 SQLite 新增 `remote_devices`（设备公钥、名称、授权项目/单聊集合、授权版本、撤销时间、最近在线）与 `remote_requests`（`requestId`、设备 ID、方法名、输入摘要哈希、状态、结果引用 ID、时间戳）。
- 会话消息、轮次、附件、Recovery 快照完全复用现有表与目录，不存第二份历史副本。
- 日志脱敏：严禁记录一次性配对秘密、私钥、模型 API Key、审批补丁全文或上传图片字节流；手机端本地默认不落盘持久化历史代码正文。

---

## 十、分阶段实施路线

| 阶段 | 核心工作包 | 阶段退出验收标准 |
| --- | --- | --- |
| **P0：引擎单一权威与协议底座** | 1. 待发队列自动调度与 `expectedRevision` 迁入 `OllieEngine`<br>2. 建立 `crates/ollie-control-protocol` DTO 与契约生成校验<br>3. 实现远程来源标记、单向降权棘轮、禁用 `ollie_computer`、`remote_requests` 幂等回执、原子快照+游标屏障 | 桌面现有队列与前端测试全绿；两个模拟客户端并发发消息/改队列/抢审批/断线重连绝不重复执行、不越权 |
| **P1-A：桌面局域网服务与配对管理** | 1. 建立 `crates/ollie-control`（WebSocket + Noise IK、多网卡二维码邀请、mDNS + 6 位动态码、设备撤销）<br>2. 桌面「设置 → 远程控制」界面、关窗驻留托盘联动、AC/电池防休眠联动<br>3. 图片受限上传、Diff、原型读取、`land_worktree` 与 `Recovery` 远控白名单对接 | 使用内存模拟凭据与本地模拟客户端走通配对、SSH 在线/断线映射、单向降权、图片上传、合并与回滚全链路测试 |
| **P1-B：Tauri v2 手机端（iOS & Android）** | 1. 初始化同仓 `src-mobile/`、`mobile.html` 与 `src/mobile/`<br>2. 接入原生扫码、Bonjour/NSD 发现、Secure Enclave/Keystore、DHCP 换 IP 自动重绑、`ollie-prototype://` 沙箱协议<br>3. 完成底部三栏、`对话 \| Diff`、图片拍照/相册、防盲批抽屉、`⋯` 操作抽屉、多任务防窥模糊及 Android 常驻通知 / iOS 唤醒重同步 | iOS 与 Android 模拟器及局域网真机连接桌面模拟模型宿主，覆盖切网、锁屏唤醒、软键盘、手势冲突与权限收紧验收 |
| **P2：跨网出站中继与系统推送（后续）** | 桌面与手机双向出站中继（复用同一 Noise IK 端到端加密包络）、一次性接入票据、无缝 LAN/Relay 切路、不含正文的 APNs/FCM 待办唤醒推送 | 手机切 5G 蜂窝网免配置连接桌面；中继防重放/防篡改安全评审通过；切路不中断不重放任务 |

---

## 十一、测试与验收矩阵

### 11.1 测试铁律（严格遵守 [AGENTS.md](../AGENTS.md)）

- **日常开发、自动化回归与全量检查一律使用模拟凭证和本地模拟模型/模拟 CLI 服务**；除非用户明确指定，严禁在测试中触发真实模型调用或把真实模型当作失败重试。
- 涉及凭证与 `OllieEngine` 的模拟集成测试放入 `crates/ollie-engine/src/` 下的 `#[cfg(test)]` 模块，复用内存凭据库；独立 `tests/` 测试通过 trait mock 隔离，严禁在集成测试中实例化会触发 macOS/Windows 系统钥匙串弹窗的桌面宿主。
- 移动端与局域网真机联调同样默认连接桌面注入的内存模拟 Agent，不污染日常个人 Profile。

### 11.2 必过验收场景

| 验收维度 | 关键场景 | 必须满足的结果 |
| --- | --- | --- |
| 配对与防骚扰 | 二维码过期、并发重复扫码；同网设备未填正确 6 位动态码尝试 mDNS 配对 | 邀请仅原子消费一次；错误动态码在网关层直接拦截并限流，桌面不弹骚扰确认框 |
| 加密与身份 | 陌生设备连接、重放旧握手、冒充同 IP 不同公钥主机 | 业务分发前直接拒绝；主机公钥不匹配时手机明确阻断告警，绝不自动信任 |
| 权限继承与棘轮 | 桌面 `Auto` 会话在手机续接；手机尝试将 `Supervised` 调高为 `AcceptEdits/Auto` | `Auto` 会话无缝自动执行；任何来自手机的调高模式请求服务端返回 `forbidden` |
| 硬禁区隔离 | 桌面全局开启电脑控制时，手机在 `Auto` 会话发消息请求操控屏幕或改全局设置 | `ollie_computer` 工具未注入且执行入口硬拒绝；设置/MCP/Keychain 接口不在协议白名单内 |
| SSH 项目联动 | 桌面 SSH 在线时手机发消息与看 Diff；中途桌面 SSH 断线 | 在线时正常执行与审阅；断线后手机收到 `ssh_disconnected` 并锁定该会话写入 |
| 双端并发与幂等 | 手机发消息写库成功但响应因切 Wi-Fi 丢失后重试；桌面与手机同时点批准 `#AP-412` | 同 `requestId` 重试命中原回执不产生第二轮；审批仅先到者生效，后到端平滑更新为「已处理」 |
| 队列单一权威 | 桌面正在编辑队列首条消息时手机发新消息；两个客户端基于旧 `queueRevision` 删改队列 | 引擎按 `expectedRevision` 拒绝陈旧修改并推送最新队列，半编辑消息绝不被手机触发抢跑 |
| 附件与原型安全 | 上传伪装成 `.png` 的非图片字节或超限大文件；原型 HTML 尝试发起外网请求或访问 `__TAURI` | 魔数嗅探直接拒绝非法附件；`ollie-prototype://` 离线 CSP 阻断一切联网与宿主桥访问 |
| 合并与两阶段回滚 | 回滚预览生成后工作区文件在外部被改动，手机提交旧 `RecoveryStamp` | `apply_recovery` 安全报错拒绝覆盖；正常回滚时递增 `history_epoch` 并保留 `Rescue` 备份 |
| 移动生命周期 | iOS 拒本地网络权限后扫码；锁屏唤醒 `<150ms` 游标未收敛前狂点发送；DHCP 换 IP | 扫码 IP 直连仍成功；收敛前写按钮只读锁死且草稿不丢；mDNS 按同一公钥自动重绑新 IP |

---

## 十二、dsh-Go 参考分析

1. **借鉴的分层思想**（审阅固定提交 `ec90b5c8291d5ecf33a4615322d05b5ffb931e70`，仅作架构观察，未运行其代码或复制其源码）：
   - 电脑身份由固定公钥定义，IP 与路由只是可替换的到达线索（对应本文 `OllieHostRef` / `RouteHint` / `AuthenticatedLink`）；
   - 新连接须提交经认证的首帧业务握手后才原子接管在线映射，并用连接代次（`connectionGeneration`）隔离旧链路迟到关闭事件；
   - 网络连通不等于业务可写，必须等待会话快照与增量游标收敛（`controlReady`）后才解锁写操作。
2. **与 Ollie 的本质差异**：
   - Ollie 不引入独立 Node Agent Host 或手机本机 Agent 运行时，始终共享桌面进程内 `Arc<OllieEngine>`；
   - 不采用向手机下发通用主机管理令牌或本机透明端口转发的方式，而是通过编译期白名单 Remote API、单向降权棘轮、项目级授权投影及 `RequestOrigin::Remote` 引擎内源校验实现细粒度管控；
   - 移动端直接复用 Ollie 现有 Tauri v2 + React 19 技术栈构建原生薄壳，兼顾局域网零证书直连与同仓前端组件复用。
3. **许可证边界**：`dsh-Go` 仓库根许可证为 AGPL-3.0。本方案所有协议结构、Rust/TS 模块与交互实现均基于 Ollie 自身代码库独立设计与编写，不复制或衍生其源码与资源。

---

## 参考资料

1. [Tauri v2 Mobile (iOS & Android) 官方架构文档](https://v2.tauri.app/start/create-project/)：桌面与移动多宿主构建、自定义 URI Scheme 与原生插件机制。
2. [Noise Protocol Framework Specification (Noise IK)](https://noiseprotocol.org/noise.html)：静态公钥双向认证、前向安全与握手转录绑定。
3. [Apple Local Network Privacy FAQ](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)：iOS `NSLocalNetworkUsageDescription` 与 Bonjour 权限行为及直连 IP 边界。
4. [Android Network Service Discovery (NSD) & MulticastLock](https://developer.android.com/develop/connectivity/wifi/use-nsd)：Android 局域网 mDNS 发现与省电生命周期管理。
5. [OWASP WebSocket Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)：逐消息鉴权、帧大小上限、会话撤销与日志脱敏。
6. [ccch1mneyyy/dsh-Go (`ec90b5c8`)](https://github.com/ccch1mneyyy/dsh-Go/tree/ec90b5c8291d5ecf33a4615322d05b5ffb931e70)：固定主机身份、连接激活替换与 `controlReady` 会话恢复测试参考。
