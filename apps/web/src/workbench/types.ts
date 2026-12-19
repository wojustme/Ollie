/**
 * 工作台前端通用类型定义模块。
 *
 * 架构边界：
 * - 仅声明 Web / Desktop 共享工作台在视图层与诊断接口（`/api/doctor`）所需的轻量数据结构；
 * - 领域核心实体（Project / Thread / Turn / Approval / Checkpoint 等）统一来自 `@ollie/contracts`，
 *   禁止在本文件重复定义或引入任何宿主机 CLI 协议细节。
 */

import type { ProjectRecord, ThreadRecord } from "@ollie/contracts";

/** `/api/doctor` 返回的单个模型目录项。 */
export interface DoctorModelEntry {
  /** 模型唯一标识符（传给 `thread.switch_agent` / `turn.submit`）。 */
  id: string;
  /** 面向用户的展示名称。 */
  displayName: string;
  /** 模型上下文窗口上限（Token 数）；未知时为 `null`。 */
  contextWindow: number | null;
  /** 是否为该 Agent 的默认推荐模型。 */
  isDefault?: boolean;
  /** 该模型支持的推理强度档位列表（如 `low` / `medium` / `high` / `xhigh`）。 */
  supportedReasoningEfforts?: string[];
  /** 默认推理强度档位。 */
  defaultReasoningEffort?: string;
}

/** `/api/doctor` 返回的单个 Agent 执行模式项。 */
export interface DoctorModeEntry {
  /** 模式标识符（如 `default` / `fast` / `plan`）。 */
  id: string;
  /** 面向用户的模式名称。 */
  displayName: string;
  /** 模式行为说明，展示于选择器下拉项中。 */
  description?: string;
  /** 是否为默认模式。 */
  isDefault?: boolean;
}

/** `/api/doctor` 返回的本机 CLI Agent 探测结果与能力目录。 */
export interface DoctorAgentEntry {
  /** Agent 标识符（如 `codex` / `claude` / `traex` / `antigravity` / `dsh`）。 */
  agentId: string;
  /** 展示名称（如 `OpenAI Codex`）。 */
  displayName: string;
  /** 宿主机 PATH 或指定目录中是否检测到可执行文件。 */
  installed: boolean;
  /** 检测到的二进制绝对路径；未安装时为 `null`。 */
  binaryPath: string | null;
  /** CLI 版本号字符串；探测不到时为 `null`。 */
  version: string | null;
  /** 可用模型目录列表。 */
  models: DoctorModelEntry[];
  /** 可选执行模式列表。 */
  modes?: DoctorModeEntry[];
}

/** 主工作台顶部四态分段标签页标识：对话流 / Git 差异 / 审批中心 / 多 Agent 并行对比竞技场。 */
export type WorkbenchTab = "chat" | "diff" | "approvals" | "arena";

/** 侧栏项目分组树节点：将项目元数据与归属于该项目的会话列表聚合。 */
export interface ProjectThreadGroup {
  project: ProjectRecord;
  threads: ThreadRecord[];
}
