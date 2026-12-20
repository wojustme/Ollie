/**
 * @file 对话消息 GFM Markdown 渲染器（含代码块语言头与一键复制）。
 *
 * 用于用户气泡（`showCopyButton={false}`）与助手回复卡片（`showCopyButton={true}`）：
 * - 基于 `react-markdown` + `remark-gfm`，默认禁用原始 HTML 渲染以防止 Agent 输出引发 XSS；
 * - 所有外链自动附加 `target="_blank" rel="noopener noreferrer"`；
 * - 围栏代码块通过 `CodeBlock` 包装器渲染语言徽标和复制按钮，行内代码样式由 `components.css` 统一为柔和薄荷绿药丸。
 */
import {
  isValidElement,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useI18n } from "../../i18n/index.tsx";

export interface MarkdownContentProps {
  content: string;
  /** 是否在围栏代码块右上角展示 Copy 按钮（用户消息气泡通常关闭以保持精简） */
  showCopyButton?: boolean;
  className?: string;
}

/** 递归提取代码块 React 子树中的纯文本内容，用于一键复制 */
function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractText).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

/** 从 `react-markdown` 注入的 `language-*` 类名中解析代码语言标签 */
function extractCodeLanguage(children: ReactNode): string {
  if (isValidElement<{ className?: string }>(children)) {
    const cls = children.props.className ?? "";
    const match = /language-([A-Za-z0-9_+.#-]+)/.exec(cls);
    if (match?.[1]) return match[1];
  }
  return "Code";
}

/** 围栏代码块外框：顶部展示语言标签与复制反馈 */
function CodeBlock({
  children,
  showCopyButton,
}: {
  children: ReactNode;
  showCopyButton: boolean;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const language = extractCodeLanguage(children);

  const handleCopy = async () => {
    const raw = extractText(children).replace(/\n$/, "");
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // 非安全上下文中剪贴板不可用时静默忽略
    }
  };

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-block-lang">{language}</span>
        {showCopyButton && (
          <button
            type="button"
            className="code-copy"
            onClick={() => void handleCopy()}
          >
            {copied ? t("common.copied") : t("common.copy")}
          </button>
        )}
      </div>
      <pre>{children}</pre>
    </div>
  );
}

/** GFM Markdown 渲染组件 */
export function MarkdownContent({
  content,
  showCopyButton = true,
  className,
}: MarkdownContentProps) {
  const classes = ["markdown", className].filter(Boolean).join(" ");

  return (
    <div className={classes}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre({ children }) {
            return (
              <CodeBlock showCopyButton={showCopyButton}>{children}</CodeBlock>
            );
          },
          a({ href, children, ...rest }: ComponentPropsWithoutRef<"a">) {
            return (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                {...rest}
              >
                {children}
              </a>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
