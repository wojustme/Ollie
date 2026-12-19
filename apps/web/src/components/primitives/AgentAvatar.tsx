/**
 * @file CLI Agent 品牌头像色块原语。
 *
 * 为 5 种内置 Agent（Codex / Claude / Traex / Antigravity / DSH）以及未知扩展 Agent
 * 提供统一尺寸（xs/sm/md/lg）的圆角徽标与等宽字形，配色由 `theme.css` 中的 `--icon-*` 变量驱动。
 */

export type AgentAvatarSize = "xs" | "sm" | "md" | "lg";

export interface AgentAvatarProps {
  /** Agent 标识符（支持带后缀的自定义 ID，如 `codex-work`、`traecli`、`agy`） */
  agentId: string;
  /** 尺寸挡位：xs=20px, sm=22px, md=24px, lg=32~34px */
  size?: AgentAvatarSize;
  /** 可选悬停提示；传入时视为有意义语义图标，否则隐藏于辅助技术 */
  title?: string;
  className?: string;
}

/** 各内置 Agent 对应的极简等宽品牌字形 */
const AGENT_GLYPHS = {
  codex: ">_",
  claude: "✳",
  traex: "T",
  antigravity: "✦",
  dsh: "D",
  shared: "◇",
} as const;

type AgentKind = keyof typeof AGENT_GLYPHS;

const KNOWN_AGENTS: readonly Exclude<AgentKind, "shared">[] = [
  "codex",
  "claude",
  "traex",
  "antigravity",
  "dsh",
];

/**
 * 将任意 agentId 归一化到已知品牌样式键，兼容带环境前缀/别名（如 `traecli`、`agy`）的输入，
 * 无法识别时安全回退到中性 `shared` 徽标。
 */
function resolveAgentKind(agentId: string): AgentKind {
  const normalized = agentId.trim().toLowerCase();
  if (!normalized) return "shared";
  const matched = KNOWN_AGENTS.find(
    (kind) =>
      normalized === kind ||
      normalized.startsWith(`${kind}-`) ||
      normalized.startsWith(`${kind}_`),
  );
  if (matched) return matched;
  if (/\btrae(?:cli|x)?\b/i.test(normalized)) return "traex";
  if (/\b(?:antigravity|agy)\b/i.test(normalized)) return "antigravity";
  return "shared";
}

/** 渲染 Agent 品牌圆角方块头像 */
export function AgentAvatar({
  agentId,
  size = "sm",
  title,
  className,
}: AgentAvatarProps) {
  const kind = resolveAgentKind(agentId);
  const classes = [
    "mini-avatar",
    kind,
    `size-${size}`,
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span
      className={classes}
      title={title}
      aria-hidden={title ? undefined : true}
    >
      {AGENT_GLYPHS[kind]}
    </span>
  );
}
