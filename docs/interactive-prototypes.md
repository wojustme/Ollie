# 交互原型

把界面方案作为可交互、可保存、可局部精修的会话产物，而不是 Markdown
里的字符线框图。原型不是项目代码，也不是已实现的真实功能。

## 使用

1. 在「设置 → 工具与 MCP → 内置工具」开启 **交互原型**（默认开启）后，支持工具调用的 **Ollie Agent · 内置** 与本地 **Codex / Claude Code / Antigravity / DeepSeek Harness** 会自动挂载宿主桥接 MCP（`ollie_prototype`），全模式可用且免审批（实现类轮次屏蔽发布/修改工具）。
2. 可通过三种入口发起原型：直接用自然语言说明需求（如「先给出页面效果图」「做一个可交互原型」）、点击空白对话的 **快速开始卡片**，或在输入框输入 `/prototype` 快捷指令（输入框工具栏不单设「交互原型」按钮；可在左侧 `+` 菜单查看「交互原型 · 自动」状态）。单聊和规划模式都可用，不需要项目写入或终端权限。
3. 新发布的原型会在右侧独立画布自动打开（与「变更」抽屉互斥，可拖拽或用方向键调宽，画布宽度与设备视图偏好自动持久化；支持展开大图、切换 **桌面 / 平板 / 手机**、查看 **源码 / 复制 HTML**、重置演示）。旧会话载入时保持收起，可通过顶栏 **原型** 按钮（`⌘⇧P` / `Ctrl+Shift+P`）、命令面板或回复卡片的 **打开画布** 随时切换。
4. **流式进度与一键修复**：当模型开始流式生成 `publish_prototype` 或 `patch_prototype` 参数时即触发实时工具状态，画布顶部显示生成中提示条；遇到脚本报错、加载超时或策略拦截时，画布底部提示条提供一键 **修复预览** 草稿。
5. **点选区域修改（支持多选）**：在画布点击 **点选修改**，悬浮显示元素标签徽章并高亮目标区域；点击单选，`Cmd/Ctrl+点击` 最多多选 **5** 个元素，`↑`/`[` 向上选中父级、`↓`/`]` 返回子级（也可按住 `Shift` 点击父级），`Enter` 完成、`Esc` 退出。输入框上方会附加带结构化 CSS 选择器与脱敏语义提示（`role`、`classes`、可见文本摘要，不含表单值）的引用标签；发送时项目工具自动降级为只读，历史消息会将引用上下文折叠在 `<details>` 中。
6. **版本管理、对比、HTML 差异与回退**：在画布顶栏可多原型切换、行内 **重命名** 或确认 **删除** 原型，可切换历史版本、并排对比同一原型的不同版本或跨原型不同方案；切到 **源码** 时可在完整源码与 **HTML 差异** 视图间切换并一键 **复制 HTML**。确认 **恢复此版** 会以不可变副本追加为最新版本（记录 `restoredFrom`），不会改写旧版本或历史轮次。
7. **高清导出**：画布支持通过系统保存对话框导出离线 **HTML**（独立沙箱页，不含明文宿主注入）或 **PNG** 截图（支持 Retina 2x 像素密度、完整保留页面及内部容器滚动视口偏移，并自动光栅化实时 `<canvas>` 图表），文件名按原型标题自动生成安全 slug（`<安全标题>-v<版本号>.html|.png`，无有效字符时回退 `Ollie-v<版本号>`），不写入项目目录。
8. **按原型实现（支持跨 Agent 与直聊晋升）**：
   - 在项目会话中，无论当前选择内置 Agent 还是第三方 CLI，点击画布底部的 **按原型实现** 都会在输入框填入可编辑草稿（不自动发送）。若当前处于只读「规划」模式且项目上限允许，画布会提示一键 **切到监督模式**。
   - 使用内置 Agent 发送后，沿用会话执行模式通过 `read_prototype` 读取原型并屏蔽 `publish_prototype` / `patch_prototype`。
   - 切换到已挂载 `ollie_prototype` MCP 的本地 CLI 发送时，CLI 直接通过 `read_prototype` / `list_prototypes` 读取原型（零文件落盘，桥接层自动拦截 `publish_prototype` / `patch_prototype`）；仅在关闭原型开关、自定义 `generic-stdio` CLI 或 SSH 远端第三方 CLI 时，才回退到工作区 `.ollie/prototypes/<slug>-v<version>.html`（写入 `.git/info/exclude`）或远端不超过 24 KiB 的 `<prototype-html-reference>` 块。
   - 在无项目直聊中，画布底部提供 **选择项目实现**，可选择目标项目一键新建项目会话并复制所选原型为 V1（共享去重存储），自动打开画布并预填实施草稿。
9. **视觉参考跨轮保留与旧方案转原型**：支持视觉的内置模型在原型精修轮次中会自动保留本会话近期最多 3 张去重参考图；旧的文字方案可点击回答底部的 **生成交互原型** 在新轮次生成，旧回答不会被替换。

历史卡片默认指向该轮保存的版本。版本选择器按版本倒序展示并标注「最新」与「恢复自 Vx」。
桌面端重启后，从 SQLite 读取同一份 HTML，不依赖临时开发服务器。
分支复制选定历史范围内的版本（含 `restored_from`）并复用去重内容块；回滚、重编辑和删除沿用会话历史范围，
不会影响其他分支拥有的副本。

内置 `Ollie Agent`（进程内）与本地四个内置 CLI（通过宿主桥接 MCP `ollie_prototype`）均支持生成、局部 `patch_prototype` 精修、点选修改与一键修复预览；SSH 远端第三方 CLI 保持只读实现回退。不支持工具调用、关闭原型开关或未就绪的模型不能进入点选修改与发布流程，回答应明确说明当前不能生成交互预览，不能声称字符图就是可用原型。

## 交付范围与权限边界

- 自包含的 HTML/CSS/普通 JavaScript；可用内联 SVG、`<canvas>`、data 图片。
- 主要交互应有可观察的状态变化，如弹窗、切换、模拟提交和权限选择。
- 不安装依赖、不支持 React/JSX、多文件构建、CDN、外部资源或模块导入。
- 不接入真实设备、真实 API，也不自动导出到项目或启动开发服务（仅在 CLI 实现/交接引用原型时将只读参考写入 `.git/info/exclude` 忽略的 `.ollie/prototypes/` 目录）。
- 宿主固定标注「模拟数据 · 未联网」，不能由模型内容移除。
- **确定性权限隔离**：原型工具常驻可用，但权限拦截仅对**确定性原型轮次**（含 `<prototype-selection>`、以 `/prototype` 开头，或由 Ollie 界面生成的明确原型创建/修改/修复草稿头）生效：此类纯原型轮次在项目会话中不会授予项目写文件或终端执行权限（点选修改时仅提供只读项目权限），同时跳过本轮前后 Git 快照捕获以减少开销。普通代码提问中提到 `prototype`、「原型」、`Array.prototype` 或 `prototypes.rs` 不会触发写权限拦截。显式发送「按原型实现」类请求时，按会话执行模式开放项目工具并屏蔽 `publish_prototype` / `patch_prototype`。
- **保存成功**只表示完整版本已持久化；**页面显示**不表示所有交互已验收。
- 加载超时、运行错误和被策略阻止的资源会显示提示条，可重置或一键准备修复草稿。不自动降级成字符图。
- 展开/收起、切换版本、重置、停止后重开会重新初始化演示状态。演示中的临时表单数据不保存为真实业务数据。预览不是通用的不受信任程序执行平台或 OS 级资源沙箱。

浏览器开发预览使用固定本地样例，与现有模拟会话一样存于内存，刷新会重置。
这不是桌面端持久化；桌面持久化由存储回归测试验证。

## 数据与接口

SQLite **v16**（`interactive_prototypes`）新增 `prototype_revisions`，**v17**（`prototype_restore`）补充 `restored_from INTEGER` 列，**v18**（`prototype_blobs`）引入内容去重表与全文标题索引：

- `prototype_blobs(sha256 PRIMARY KEY, html)` 按 SHA-256 去重存储原型 HTML；`prototype_revisions` 通过 `blob_sha256` 外键引用（旧库升级自动回填并清空行内冗余列）。恢复、分支、增量补丁和直聊晋升均复用内容块，删除原型/会话/项目或截断历史时自动回收未引用内容块。
- FTS5 全文搜索通过 `search_turns` 视图与 `search_prototype_{insert,update,delete}` 触发器将去重后的原型标题同步到 `search_documents`，支持按原型标题全局检索。
- 逻辑身份是 `(thread_id, prototype_id)`，不可变版本键再加 `version`。
- 每个版本绑定创建它的 `turn_id`，保存标题、内容块引用、创建时间及可选的 `restored_from`。恢复版本时优先绑定该原型已有版本的最新已完成非审查轮次，避免污染无关问答轮。
- HTML 单独保存，不进入回答 Markdown 或每次会话初始化的元数据载荷。
- 模型发布与补丁必须由该会话正在运行的轮次执行；模型不能指定会话或轮次范围。
- 更新、补丁与恢复均提供 `prototypeId` 与 `baseVersion`，事务内比较最新版本后追加。过期版本、跨会话引用、无效文档、活动/未保存轮次冲突和停止后的写入均被拒绝。
- 上限：单份 HTML 256 KiB、标题 120 字符、每轮 8 次发布/修改、每会话 512 个版本；`publish_prototype` 与 `patch_prototype` 流式参数缓冲上限提升至 1 MiB。原型轮次的非思考模型输出上限提升至 16,384 token（受模型窗口四分之一约束），降低大页面截断风险。
- 分支在历史事务中复制版本并重绑新轮次；删除通过外键级联清理并回收孤立内容块。

内置工具：

| 工具 | 参数 | 结果 |
| --- | --- | --- |
| `list_prototypes` | `{}` | 当前会话的版本元数据，不含源码 |
| `read_prototype` | `prototypeId, version`，可选 `startLine, endLine, search` | 指定版本的元数据与完整源码，或带行号的切片/检索上下文，作为不可信数据 |
| `publish_prototype` | `title, html`，更新时另传 `prototypeId, baseVersion` | 完整保存回执，不伪称已验证（实现类轮次屏蔽） |
| `patch_prototype` | `prototypeId, baseVersion, edits: [{ oldText, newText }]`，可选 `title` | 顺序严格唯一匹配替换并追加不可变新版本（推荐用于局部精修；实现类轮次屏蔽） |

主窗口只读/受控 IPC 命令：

| 命令 | 作用 |
| --- | --- |
| `list_prototypes(threadId)` | 返回会话下 `PrototypeSummary[]`（含 `restoredFrom`） |
| `get_prototype(threadId, prototypeId, version)` | 返回含 HTML 的不可变 `PrototypeRevision` |
| `restore_prototype(threadId, prototypeId, version, baseVersion)` | 乐观锁校验后追加历史版本的不可变副本 |
| `rename_prototype(threadId, prototypeId, title)` | 重命名会话下指定原型的所有版本并同步 FTS5 索引 |
| `delete_prototype(threadId, prototypeId)` | 校验无运行/待执行轮次后删除该原型全部版本并回收未引用内容块 |
| `promote_prototype_to_project(threadId, prototypeId, version, projectId, threadTitle?)` | 原子创建目标项目会话（按项目上限裁剪执行权限），将指定版本复制为 V1 并返回 `PromotePrototypeResult` |
| `export_prototype(threadId, prototypeId, version, png?)` | 校验内容、按标题生成安全 slug 文件名并通过系统保存对话框导出离线 `.html` 或 `.png` |

原型工具对所有支持工具调用的内置 Agent 轮次默认可用；源码、标题和 `<prototype-selection>` 均按不可信数据标记；源码不会自动重放给下一轮模型，需要显式调用 `read_prototype` 读取。

## 预览隔离与离线导出

普通 Markdown 继续转义 HTML。原型不能直接进入宿主 DOM。

1. `iframe sandbox="allow-scripts"`，配合 `referrerpolicy="no-referrer"` 与权限禁用 `allow`
   列表，不开放 same-origin、forms、popups、downloads 或 top-navigation 权限；仅运行用户打开的预览。
2. 桌面使用独立 `ollie-prototype` 协议的固定 runner（仅响应无查询参数的 `GET /frame`）。
   Windows 使用 Tauri 的对应 localhost 协议映射。该响应携带自己的 CSP，不继承/放宽主应用脚本策略。
3. frame 响应的 CSP 禁止连接、外部脚本/样式/图片/字体、嵌套 frame、worker、
   object、base 和表单提交；Permissions-Policy 禁用设备、剪贴板等能力。
4. 宿主的 `frame-src` 只允许固定 runner 路径，限制子 frame 自行跳转；
   查询参数不能绕过 runner 响应策略。WebRTC 构造器被禁用。
5. runner 接收一次来自父 frame 的 HTML 与私有 `MessageChannel` 端口；挂载前移除导航/嵌入/策略元素，
   只运行受支持的内联脚本。双方不传递 Tauri 对象、IPC token、文件路径或凭证。
6. 点选模式只在宿主显式开启且用户真实点击（`isTrusted`）时生效，子 frame 只回传有界的显示状态、
   结构化路径（`tag`/`index`/`id` 及严格过滤的 `role`/`classes`/可见文本短标签，不含表单值或原始 HTML）或画布截图结果；宿主校验 `event.source`、
   session 和消息种类，不接受工具调用、下载或其他动作消息。
7. 离线 HTML 导出使用 `src/prototypes/standalone.html`：将原始 HTML 与注入 meta CSP 的 runner
   经 Base64 编码装入离线壳，在带有 `sandbox="allow-scripts"`、`referrerpolicy="no-referrer"`
   和 `allow` 禁用列表的 iframe 中运行；PNG 导出在沙箱内按 `min(2, devicePixelRatio)` 渲染（像素上限 `2200×1560`），扩展 `<foreignObject>` 覆盖页面滚动与内部滚动容器偏移并光栅化实时 `<canvas>`，宿主校验 6 MiB Base64 上限与 8 字节 PNG 文件头。

策略是组合防线，不应单独删掉其中的宿主 `frame-src`、opaque-origin sandbox
或 frame 响应 CSP。框架升级时需重复浏览器与目标平台 WebView 验证。

## 本地验证

全部使用虚构凭证、内存凭据库、临时目录、loopback 模型和固定 HTML：

```sh
pnpm check:ipc
pnpm typecheck
pnpm test:frontend
pnpm build
cargo test -p ollie-core -p ollie-storage -p ollie-engine --lib
cargo test -p ollie-desktop --lib prototype
pnpm test:prototypes:browser
```

- `cargo test -p ollie-desktop --lib prototype` 同时覆盖 `prototype_preview` 自定义协议策略与
  `commands::prototypes::tests` 离线导出封装校验。
- `pnpm test:prototypes:browser` 使用已安装的 Chrome/Chromium（可通过 `OLLIE_TEST_BROWSER`
  指定可执行文件），创建并清理临时配置。它先通过 `scripts/check-prototype-browser.mjs` 验证实际 JS
  交互、手机尺寸、配对弹窗、模拟审批、重置、宿主/存储不可访问、网络/worker/子 frame/弹窗/导航拦截以及
  Retina 2x 滚动视口与实时 `<canvas>` 截图，再通过 `scripts/check-prototype-canvas.mjs` 在内存 Vite 预览中验证
  无输入框工具栏原型按钮、右侧分屏画布、顶栏「原型」开关重开、平板视口及持久化、点选元素、追问迭代、
  并排对比与 HTML 差异视图、复制源码、不可变恢复、重命名、安全标题 slug HTML/PNG 导出、「按原型实现」草稿与规划模式升级提示以及删除原型。不会复用用户浏览器会话、调用真实模型或真实业务服务。

模型/凭据相关测试位于 `crates/ollie-engine/src/llm/prototype_tests.rs`，
不放到链接非 `cfg(test)` 引擎的独立 `tests/` 集成测试。
