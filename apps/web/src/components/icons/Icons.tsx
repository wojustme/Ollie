/**
 * @file 统一线性 SVG 图标库（Lucide 风格，24×24 视口，默认 16px / 1.75px 描边）。
 *
 * 设计约束：
 * - 所有图标均通过 `currentColor` 继承外层文案或语义色，不硬编码颜色值；
 * - 默认设置 `aria-hidden="true"`，由外层按钮提供无障碍标签；
 * - 统一在组件内部零依赖内联 SVG，避免外部图标字体加载闪烁或离线 Desktop 打包缺失。
 */
import type { SVGProps } from "react";

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  /** 图标宽高（px），默认 16 */
  size?: number;
  /** 线条粗细，默认 1.75 */
  strokeWidth?: number;
}

/** 构造所有线性图标共享的 SVG 基础属性，允许调用方覆盖 fill/className 等属性 */
function baseProps(size = 16, strokeWidth = 1.75, props?: IconProps): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    ...props,
  };
}

/** 普通目录图标（用于目录选择器快捷项与非 Git 文件夹） */
export function FolderIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M3 7a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.6.8l1.2 1.6a2 2 0 0 0 1.6.8H19a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
    </svg>
  );
}

/** Git 仓库目录图标（用于已绑定项目与 Git 仓库识别标记） */
export function FolderGitIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M3 7a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.6.8l1.2 1.6a2 2 0 0 0 1.6.8H19a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
      <circle cx="12" cy="13.5" r="1.5" />
      <path d="M9 13.5h1.5" />
      <path d="M13.5 13.5H15" />
    </svg>
  );
}

/** 展开目录图标（用于系统 Finder 选取与目录空态占位） */
export function FolderOpenIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M3 7a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.6.8l1 1.4a2 2 0 0 0 1.6.8H18a2 2 0 0 1 2 2v1" />
      <path d="M3 11h15.6a2 2 0 0 1 1.9 2.6l-1.4 4.5a2 2 0 0 1-1.9 1.4H5a2 2 0 0 1-2-2V7Z" />
    </svg>
  );
}

/** 对话气泡图标（用于会话列表与 Chat 标签页） */
export function MessageSquareIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v10Z" />
    </svg>
  );
}

/** 加号图标（用于新建对话与新建项目） */
export function PlusIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  );
}

/** 搜索放大镜图标（用于侧栏会话筛选与目录过滤） */
export function SearchIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8" />
    </svg>
  );
}

/** 右箭头折线图标（用于可折叠抽屉、目录进入与树节点展开） */
export function ChevronRightIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

/** 上箭头折线图标（用于收起底部抽屉） */
export function ChevronUpIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="m6 15 6-6 6 6" />
    </svg>
  );
}

/** 下箭头折线图标（用于展开下拉面板） */
export function ChevronDownIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/** 左侧边栏切换图标 */
export function PanelLeftIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
    </svg>
  );
}

/** Git 差异对比图标（用于 Git Diff 视图标签与快捷启动卡） */
export function GitCompareIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="18" cy="18" r="2.5" />
      <path d="M13 6h3a2 2 0 0 1 2 2v7.5" />
      <path d="m15 4-2 2 2 2" />
      <path d="M11 18H8a2 2 0 0 1-2-2V8.5" />
      <path d="m9 20 2-2-2-2" />
    </svg>
  );
}

/** 安全审批警告盾牌图标（用于待审批横幅与审批中心） */
export function ShieldAlertIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M12 3 4.5 6v5c0 4.5 3 7.5 7.5 10 4.5-2.5 7.5-5.5 7.5-10V6L12 3Z" />
      <path d="M12 8v5" />
      <path d="M12 16h.01" />
    </svg>
  );
}

/** 星光图标（用于 Scratch 临时工作区与 AI 能力标识） */
export function SparklesIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="m12 3 1.7 4.3L18 9l-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7L12 3Z" />
      <path d="M19 15v4" />
      <path d="M17 17h4" />
      <path d="M5 17v2" />
      <path d="M4 18h2" />
    </svg>
  );
}

/** 主目录房子图标（用于目录选择器 Home 快捷跳转） */
export function HomeIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M4 10.5 12 4l8 6.5" />
      <path d="M6 9.5V19a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V9.5" />
    </svg>
  );
}

/** 向上返回上级目录箭头图标 */
export function ArrowUpIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M12 19V5" />
      <path d="m6 11 6-6 6 6" />
    </svg>
  );
}

/** 向左返回箭头图标 */
export function ArrowLeftIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M19 12H5" />
      <path d="m11 18-6-6 6-6" />
    </svg>
  );
}

/** 勾选完成图标（用于已复制反馈、工具执行成功与目录选中态） */
export function CheckIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

/** 关闭/移除叉号图标（用于弹窗关闭、附件移除、工具失败态） */
export function XIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

/** 代码尖括号图标 */
export function CodeIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="m8 8-4 4 4 4" />
      <path d="m16 8 4 4-4 4" />
      <path d="m13.5 5-3 14" />
    </svg>
  );
}

/** 终端命令行图标（用于命令足迹展示与测试启动卡） */
export function TerminalIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="m5 8 5 4-5 4" />
      <path d="M12 16h7" />
    </svg>
  );
}

/** 顺时针刷新图标（用于目录刷新与重试此轮菜单项） */
export function RefreshCwIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M20 12a8 8 0 1 1-2.3-5.6L20 8.5" />
      <path d="M20 4v4.5h-4.5" />
    </svg>
  );
}

/** 分层架构图标（用于重构规划启动卡） */
export function LayersIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z" />
      <path d="m3 12 9 4.5 9-4.5" />
      <path d="m3 16.5 9 4.5 9-4.5" />
    </svg>
  );
}

/** 输入框展开图标 */
export function Maximize2Icon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M15 3h6v6" />
      <path d="M9 21H3v-6" />
      <path d="M21 3l-7 7" />
      <path d="M3 21l7-7" />
    </svg>
  );
}

/** 输入框收起图标 */
export function Minimize2Icon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M4 14h6v6" />
      <path d="M20 10h-6V4" />
      <path d="M14 10l7-7" />
      <path d="M3 21l7-7" />
    </svg>
  );
}

/** 方形停止图标（用于运行态 Stop 取消按钮） */
export function SquareIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}

/** 逆时针撤销/回滚/重试图标 */
export function RotateCcwIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

/** 曲别针附件图标（用于输入框上传文件） */
export function PaperclipIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  );
}

/** 地球语言切换图标（用于中英文切换按钮） */
export function GlobeIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3a14 14 0 0 1 3.6 9A14 14 0 0 1 12 21a14 14 0 0 1-3.6-9A14 14 0 0 1 12 3Z" />
    </svg>
  );
}

/** 垃圾桶删除图标（用于会话删除与项目危险区删除） */
export function Trash2Icon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
    </svg>
  );
}

/** 铅笔编辑图标（用于侧栏会话内联重命名） */
export function PencilIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
      <path d="m15 5 4 4" />
    </svg>
  );
}

/** 齿轮设置图标（用于打开项目设置弹窗） */
export function SettingsIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

/** 扳手工具图标（用于工具操作与文件命令足迹分组） */
export function WrenchIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
    </svg>
  );
}

/** 时钟耗时图标 */
export function ClockIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </svg>
  );
}

/** 芯片/模型配置图标 */
export function CpuIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
      <path d="M9 1v3" />
      <path d="M15 1v3" />
      <path d="M9 20v3" />
      <path d="M15 20v3" />
      <path d="M20 9h3" />
      <path d="M20 14h3" />
      <path d="M1 9h3" />
      <path d="M1 14h3" />
    </svg>
  );
}

/** 图片附件图标 */
export function ImageIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </svg>
  );
}

/** 文档/普通文件图标（用于过程足迹胶囊与非图片附件） */
export function FileTextIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M10 9H8" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
    </svg>
  );
}

/** 归档盒图标（用于 L1 压缩检查点徽标） */
export function ArchiveIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="2" y="4" width="20" height="5" rx="1.5" />
      <path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9" />
      <path d="M10 13h4" />
    </svg>
  );
}

/** 复制文档图标（用于回复底栏复制按钮） */
export function CopyIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

/** 横向三点更多操作图标（用于回合溢出操作菜单） */
export function MoreHorizontalIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** 右上外链/浮层箭头图标（用于底栏 `上下文 ↗` 按钮） */
export function ArrowUpRightIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M7 17 17 7" />
      <path d="M7 7h10v10" />
    </svg>
  );
}

/** 钥匙图标（用于 BYOS 多账号池入口与状态标识） */
export function KeyRoundIcon({ size, strokeWidth, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, strokeWidth, rest)}>
      <path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" />
      <circle cx="16.5" cy="7.5" r=".8" fill="currentColor" stroke="none" />
    </svg>
  );
}
