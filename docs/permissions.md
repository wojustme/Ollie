# Ollie 执行权限

在输入框右下角、收起按钮左边选择权限。选择会保存在当前对话，下一轮生效。新对话沿用项目默认值，直聊默认「请求批准」。项目上限以上的选项会显示锁，发送时引擎会再次检查。SSH 项目中的四种内置智能体仅支持「规划」和「请求批准」。

## 四个智能体的差异

| 智能体 | 原有差异 | Ollie 的处理 |
| --- | --- | --- |
| Codex | 原来的自动模式使用 `never`，越出沙箱的操作可能直接失败。请求批准和自动改码都允许写工作区。 | 按档位设置读写范围和审批策略。新建、恢复、分支和每轮启动都指定用户审批。 |
| Claude Code | 启动时可能继承用户默认模式。切换时，旧进程可能在确认新权限前收到下一条消息。 | 显式指定模式。切档后用新进程恢复原生会话，避免沿用旧策略。 |
| Antigravity | 原生 Auto 可以自行评估部分工作区外操作，旧映射还可能选中 `yolo`。 | 保留终端沙箱，将文件编辑和命令执行分开配置。缺少编辑档位时只回退到已声明的人工审批模式。 |
| DeepSeek Harness | 本机 0.2.2-rc.5 的 ACP 不提供会话切档接口。 | Ollie 通过 DSH 插件在工具执行前检查权限。新建和恢复会话时都重新应用文件沙箱，切档时换进程。 |

## 四档权限如何执行

| Ollie 选择 | Codex 沙箱与审批 | Claude Code | Antigravity ACP | DeepSeek Harness ACP |
| --- | --- | --- | --- | --- |
| 规划 `plan` | 只读，规划协作模式 | `plan` | `plan` | 只读 |
| 请求批准 `supervised` | 只读，`on-request` | `default` | `default` 或 `ask` | 只读，可申请写入 |
| 自动改码 `accept_edits` | 工作区可写，`untrusted` | `acceptEdits` | `accept-edits`，命令需批准 | 工作区可写，命令需批准 |
| 完全访问 `auto` | 工作区可写，`on-request` + Ollie 自动放行工具、MCP 与额外权限 | `acceptEdits`，沙箱 Bash 与 Ollie 审批请求自动放行 | `accept-edits`，沙箱命令与 Ollie 审批请求（含 MCP）自动放行 | 工作区可写，沙箱 Bash 与 Ollie 审批请求（含 MCP）自动放行 |

**完全访问对本地对话彻底免审批。** 以运行测试和浏览器 MCP 为例，「自动改码」允许改代码，运行测试命令或 MCP 工具前会请你确认；「完全访问」则自动放行本地智能体上报的单次工具调用、MCP 工具以及 Codex 额外沙箱权限申请，不再弹窗打断（仅保留规划、独立审查、项目权限上限、远端 SSH 限制，以及 CLI 自身的显式拒绝规则）。

### Ollie 如何区分两档

- **Antigravity** 使用 `--sandbox` 和进程专用的 `--cli_dir_name`。两档都采用 `accept-edits`，分别设置 `toolPermission=request-review` 和 `proceed-in-sandbox`。临时配置继承用户的模型设置、严格模式、询问和拒绝规则，不继承全局自动放行列表和自定义沙箱代理。原始配置保持不变，进程正常关闭后清理临时目录。沙箱不可用或更严格的规则生效时，命令仍需批准。
- **DeepSeek Harness** 通过 `--patch` 加载 Ollie 的工具执行前检查。两档都保留 `workspace-write` 和单次提权审批。自动改码要求逐次批准终端命令。完全访问只在启动探测成功后自动执行工作区内的 Bash 命令。macOS 使用 Seatbelt 限制网络和部分外部目录读取，Linux 使用 Bubblewrap 隔离网络。Windows PowerShell、无法确认沙箱或网络隔离失败时，逐次请求批准。内置网页搜索、抓取和工作区外的文件读取工具仍需批准。
- **切换权限** 时，Ollie 会在下一轮启动对应策略的进程，恢复会话时重新应用权限。DeepSeek Harness 的审批请求只有工具调用 ID，Ollie 会关联同一轮的工具参数，在审批卡中显示命令、路径或网址。

### 收到审批请求时

- 规划和独立审查拒绝提权。「完全访问」在本地对话中自动放行支持单次授权的工具/MCP 调用及 Codex 额外沙箱权限申请（仅提供持久化 `AllowAlways` 选项的请求仍需确认）；远端 SSH 始终不允许「完全访问」。「请求批准」和「自动改码」模式下，凡是 CLI 交给 Ollie 的权限请求，都必须等用户决定。取消任务或丢失审批通道时默认拒绝。
- 「允许本次」只回复当前请求。「允许本轮所有」会批准本次调用，并在当前轮次内自动允许后续所有支持单次授权的本地工具调用，下一轮恢复逐次审批；该选择不会放行 Codex 额外沙箱权限申请、远端 SSH 审批或仅支持持久化授权的选项。只有 CLI 明确提供可记住的授权选项时才显示「本会话总是允许」，授权范围由 CLI 管理。Ollie 不会跨轮次按工具名放行后续命令。
- 在「请求批准」和「自动改码」模式下，Codex 单独申请的额外文件或网络权限会在审批卡中列出，只能在卡片上批准，授权在该轮结束后失效；在本地「完全访问」模式下则自动放行。

### 哪些操作可能看不到审批卡

Ollie 处理 CLI 上报的请求。系统临时目录、CLI 自身配置、原生允许规则和外部 MCP 服务都可能影响实际范围。终端沙箱仍可能允许命令读取系统文件，Linux 的 DSH 文件沙箱主要限制写入。Antigravity 的项目和共享权限规则也会影响是否弹出审批。自定义通用 stdio 命令没有双向审批通道。需要严格隔离时，应另外限制运行环境的文件和网络访问。

关于原生策略，可参阅 [Antigravity CLI 模式](https://antigravity.google/docs/cli/modes/)、[终端沙箱](https://antigravity.google/docs/sandbox/?tab=cli)、[DeepSeek Harness 文件沙箱](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sandbox/sandbox/README.md) 和 [Claude Code Bash 沙箱](https://code.claude.com/docs/en/sandboxing)。
