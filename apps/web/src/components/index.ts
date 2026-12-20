/**
 * @file Web 共享组件库统一出口（Barrel Export）。
 *
 * 架构边界：
 * - 外层工作台（`App.tsx`、`workbench/**`、`hooks/**`）统一从本文件导入组件、工具与类型；
 * - 内部按职责划分为 `icons/`、`primitives/`、`composer/`、`conversation/`、`project/` 五个子目录，
 *   目录调整对调用方 100% 透明，保持公共导出面严格向后兼容。
 */

/* ── 基础原语（Primitives） ── */
export {
  AgentAvatar,
  type AgentAvatarProps,
  type AgentAvatarSize,
} from "./primitives/AgentAvatar.tsx";

export {
  UiSelect,
  type UiSelectBadge,
  type UiSelectBadgeTone,
  type UiSelectOption,
  type UiSelectProps,
} from "./primitives/UiSelect.tsx";

/* ── 输入编排区（Composer） ── */
export {
  ModelSettingsPopover,
  type ModelSettingsAgentItem,
  type ModelSettingsModeItem,
  type ModelSettingsModelItem,
  type ModelSettingsPopoverProps,
} from "./composer/ModelSettingsPopover.tsx";

export {
  ComposerSendGroup,
  useSendShortcut,
  type ComposerSendGroupProps,
  type SendShortcut,
} from "./composer/ComposerSendGroup.tsx";

export {
  DraftAttachmentList,
  TurnAttachmentList,
  buildBlobUrl,
  formatAttachmentSize,
  type DraftAttachmentItem,
  type DraftAttachmentListProps,
  type DraftAttachmentStatus,
  type TurnAttachmentListProps,
} from "./composer/AttachmentStrip.tsx";

export {
  MarkdownComposer,
  type MarkdownComposerHandle,
  type MarkdownComposerProps,
} from "./composer/MarkdownComposer.tsx";

export {
  ComposerFormatMenu,
  type ComposerFormatMenuProps,
} from "./composer/ComposerFormatMenu.tsx";

export type { MarkdownFormat } from "./composer/composerDocument.ts";

/* ── 对话渲染与审批（Conversation） ── */
export {
  ApprovalCard,
  type ApprovalCardProps,
  type ApprovalDecisionExtras,
} from "./conversation/ApprovalCard.tsx";

export {
  QuestionCard,
  type QuestionCardProps,
} from "./conversation/QuestionCard.tsx";

export {
  TurnPlanDrawer,
  type TurnPlanDrawerProps,
} from "./conversation/TurnPlanDrawer.tsx";

export {
  ThreadSearchModal,
  type ThreadSearchModalProps,
} from "./search/ThreadSearchModal.tsx";

export {
  CustomAgentsModal,
  type CustomAgentsModalProps,
} from "./agents/CustomAgentsModal.tsx";

export {
  TurnProcessDrawers,
  TurnThinkingDrawer,
  TurnToolsDrawer,
  type TurnProcessDrawersProps,
  type TurnThinkingDrawerProps,
  type TurnToolsDrawerProps,
} from "./conversation/TurnProcessDrawers.tsx";

export {
  TurnFootprintPill,
  type TurnFootprintPillProps,
} from "./conversation/TurnFootprintPill.tsx";

export {
  TurnFooterBar,
  type TurnFooterBarProps,
} from "./conversation/TurnFooterBar.tsx";

export {
  TurnNavigator,
  type TurnNavigatorProps,
} from "./conversation/TurnNavigator.tsx";

export {
  extractTurnPreviewExcerpt,
  resolveActiveTurnIndex,
} from "./conversation/turnNavigationUtils.ts";

export {
  copyTextToClipboard,
  formatCompactTokens,
  formatContextPercent,
  formatDurationZh,
} from "./conversation/turnFormatters.ts";

export {
  MarkdownContent,
  type MarkdownContentProps,
} from "./conversation/MarkdownContent.tsx";

/* ── 项目管理弹窗（Project） ── */
export {
  CreateProjectModal,
  type CreateProjectAgentOption,
  type CreateProjectModalProps,
  type CreateProjectSubmission,
  type FsDirectoryEntry,
  type FsDirectoryListing,
  type FsDirectoryShortcut,
  type ProjectWorktreePolicy,
} from "./project/CreateProjectModal.tsx";

export {
  ProjectSettingsModal,
  type ProjectSettingsAgentOption,
  type ProjectSettingsModalProps,
  type ProjectSettingsModelOption,
  type ProjectSettingsUpdatePayload,
} from "./project/ProjectSettingsModal.tsx";

/* ── BYOS 多账号池管理弹窗（Accounts） ── */
export {
  AccountsModal,
  type AccountsModalAgentOption,
  type AccountsModalProps,
  type RegisterAccountPayload,
  type UpdateAccountPayload,
} from "./accounts/AccountsModal.tsx";

/* ── 全局命令面板与守护进程档案弹窗 ── */
export {
  CommandPaletteModal,
  type CommandPaletteAction,
  type CommandPaletteModalProps,
} from "./search/CommandPaletteModal.tsx";

export {
  DaemonProfileModal,
  type DaemonProfileModalProps,
} from "./daemon/DaemonProfileModal.tsx";

/* ── 统一线性图标库（Icons） ── */
export {
  ArchiveIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ClockIcon,
  CodeIcon,
  CopyIcon,
  CpuIcon,
  FileTextIcon,
  FolderGitIcon,
  FolderIcon,
  FolderOpenIcon,
  GitCompareIcon,
  GlobeIcon,
  HomeIcon,
  ImageIcon,
  KeyRoundIcon,
  LayersIcon,
  Maximize2Icon,
  MessageSquareIcon,
  Minimize2Icon,
  MoreHorizontalIcon,
  PanelLeftIcon,
  PaperclipIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  SettingsIcon,
  ShieldAlertIcon,
  SparklesIcon,
  SquareIcon,
  TerminalIcon,
  Trash2Icon,
  WrenchIcon,
  XIcon,
  type IconProps,
} from "./icons/Icons.tsx";
