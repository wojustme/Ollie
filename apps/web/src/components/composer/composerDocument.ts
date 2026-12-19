/**
 * @file Tiptap v3 Markdown 编辑器文档模型与安全扩展配置。
 *
 * 设计要点：
 * 1. **禁用原始 HTML 注入**：自定义 `Marked` tokenizer 关闭 `html` 与 `tag` 词法，防止粘贴或导入恶意标签；
 * 2. **链接协议白名单**：通过 `safeComposerLink` 强制只允许 `http:` / `https:`，在输入规则和外部文档反序列化两个入口同时拦截 `javascript:` 等危险协议；
 * 3. **软换行列表补全**：`afterLineBreak` 与 `ComposerListInput` 支持在同一段落中 Shift+Enter 软换行后键入 `- ` / `1. ` / `[ ] ` 时，仅将后半行拆分为列表节点而不破坏前置文本；
 * 4. **字面保留 Markdown 图片语法**：`literalMarkdownImage` 防止粘贴 `![](url)` 被渲染成不可编辑的外链图片节点，保留原始 Prompt 文本语义；
 * 5. **块容器归一化**：`composerDocument` 在把外部 Markdown 字符串反序列化为 Tiptap JSON 时，确保 `doc`/`blockquote`/`listItem` 等块级容器内的裸文本节点总是被包裹在 `paragraph` 中，满足 ProseMirror Schema 约束。
 */
import {
  Extension,
  InputRule,
  wrappingInputRule,
  type JSONContent,
} from "@tiptap/core";
import { TableKit } from "@tiptap/extension-table";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { Markdown } from "@tiptap/markdown";
import { canSplit } from "@tiptap/pm/transform";
import StarterKit from "@tiptap/starter-kit";
import { Marked, type marked } from "marked";

/** 输入框工具栏支持的 Markdown 富文本格式化动作 */
export type MarkdownFormat =
  | "heading"
  | "bold"
  | "italic"
  | "code"
  | "codeBlock"
  | "quote"
  | "list"
  | "orderedList"
  | "taskList"
  | "link";

/** 校验链接 URL 协议，仅放行 `http:` / `https:`，防御 XSS 链接注入 */
export function safeComposerLink(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 包装普通 `InputRule`，使其在段落软换行（`hardBreak` 或 `\n`）之后触发时，
 * 先删除换行符并把光标后内容拆成新段落再套用列表规则，保证前一行文本保持原样。
 */
function afterLineBreak(rule: InputRule): InputRule {
  return new InputRule({
    find: rule.find,
    handler(props) {
      const { tr } = props.state;
      const { from, to } = props.range;
      const $from = tr.doc.resolve(from);
      const before = $from.nodeBefore;
      if (
        $from.parent.type.name !== "paragraph" ||
        (before?.type.name !== "hardBreak" &&
          !(before?.isText && before.text?.endsWith("\n")))
      ) {
        return null;
      }

      const splitAt = from - 1;
      tr.delete(splitAt, from);
      if (!canSplit(tr.doc, splitAt)) return null;
      tr.split(splitAt);
      return rule.handler({
        ...props,
        range: { from: tr.mapping.map(from), to: tr.mapping.map(to) },
      });
    },
  });
}

/** 支持在软换行后直接键入无序/有序/任务列表前缀并自动转换为对应列表节点 */
const ComposerListInput = Extension.create({
  name: "composerListInput",
  addInputRules() {
    const { nodes } = this.editor.schema;
    const rules: InputRule[] = [];

    if (nodes.bulletList) {
      rules.push(
        wrappingInputRule({
          find: /(?<=\n)[ \t]*([-+*])[ \t]$/,
          type: nodes.bulletList,
        }),
      );
    }

    if (nodes.orderedList) {
      rules.push(
        wrappingInputRule({
          find: /(?<=\n)(\d+)\.[ \t]$/,
          type: nodes.orderedList,
          getAttributes: (match) => ({ start: Number(match[1] ?? "1") }),
          joinPredicate: (match, node) =>
            (!node.attrs.type || node.attrs.type === "1") &&
            node.childCount + Number(node.attrs.start ?? 1) ===
              Number(match[1] ?? "1"),
        }),
      );
    }

    if (nodes.taskItem) {
      rules.push(
        wrappingInputRule({
          find: /(?<=\n)[ \t]*(\[( |x)?\])[ \t]$/,
          type: nodes.taskItem,
          getAttributes: (match) => ({ checked: match[2] === "x" }),
        }),
      );
    }

    return rules.map(afterLineBreak);
  },
});

/** 构建 Ollie 所见即所得 Markdown 输入框所需的完整 Tiptap v3 扩展集 */
export function composerExtensions() {
  // 屏蔽原始 HTML 节点解析，确保所有用户输入严格按纯文本或受控 Markdown 语法处理
  const tokenizer = new Marked({
    gfm: true,
    tokenizer: {
      html() {
        return undefined;
      },
      tag() {
        return undefined;
      },
    },
  });

  return [
    StarterKit.configure({
      underline: false,
      link: {
        openOnClick: false,
        autolink: false,
        linkOnPaste: false,
        markdownLinks: true,
        isAllowedUri: safeComposerLink,
        HTMLAttributes: {
          target: "_blank",
          rel: "noopener noreferrer nofollow",
        },
      },
    }),
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({
      nested: true,
      HTMLAttributes: { "data-type": "taskItem" },
      a11y: {
        checkboxLabel: (node) => `Task: ${node.textContent || "empty item"}`,
      },
    }),
    ComposerListInput,
    // 保留 Markdown 图片语法原文，避免编辑器自动发起外部图片请求或破坏 Prompt
    Extension.create({
      name: "literalMarkdownImage",
      markdownTokenName: "image",
      parseMarkdown(token) {
        return { type: "text", text: token.raw ?? "" };
      },
    }),
    // 列表缩进与代码块内 Tab 制表符快捷键
    Extension.create({
      name: "composerIndent",
      addKeyboardShortcuts() {
        return {
          Tab: () =>
            this.editor.commands.sinkListItem("listItem") ||
            this.editor.commands.sinkListItem("taskItem") ||
            (this.editor.isActive("codeBlock") &&
              this.editor.commands.insertContent("\t")),
          "Shift-Tab": () =>
            this.editor.commands.liftListItem("listItem") ||
            this.editor.commands.liftListItem("taskItem"),
        };
      },
    }),
    Markdown.configure({
      marked: tokenizer as unknown as typeof marked,
      markedOptions: { gfm: true },
    }),
  ];
}

/** 不允许直接挂接裸行内文本节点（text/hardBreak）的 ProseMirror 块级容器集合 */
const BLOCK_CONTAINERS = new Set([
  "doc",
  "blockquote",
  "listItem",
  "taskItem",
  "tableCell",
  "tableHeader",
]);

/**
 * 将外部 Markdown 字符串解析并净化为合法的 Tiptap `JSONContent`：
 * - 自动将块容器下的连续行内节点包入 `paragraph`，防止 ProseMirror Schema 报错；
 * - 过滤掉所有未通过 `safeComposerLink` 协议白名单的链接标记。
 */
export function composerDocument(
  markdown: string,
  manager: { parse(markdown: string): JSONContent },
): JSONContent {
  const visit = (node: JSONContent): JSONContent => {
    let content = node.content?.map(visit);
    if (content && BLOCK_CONTAINERS.has(node.type ?? "")) {
      const blocks: JSONContent[] = [];
      let paragraph: JSONContent | undefined;
      for (const child of content) {
        if (child.type === "text" || child.type === "hardBreak") {
          if (!paragraph) {
            paragraph = { type: "paragraph", content: [] };
            blocks.push(paragraph);
          }
          paragraph.content?.push(child);
        } else {
          paragraph = undefined;
          blocks.push(child);
        }
      }
      content = blocks;
    }

    const result: JSONContent = { ...node };
    if (node.marks) {
      result.marks = node.marks.filter(
        (mark) =>
          mark.type !== "link" ||
          safeComposerLink(String(mark.attrs?.href ?? "")),
      );
    }
    if (content) {
      result.content = content;
    }
    return result;
  };

  return visit(manager.parse(markdown));
}
