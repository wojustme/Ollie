/**
 * @file 基于 Tiptap v3 的所见即所得 Markdown 对话输入框。
 *
 * 关键架构与防坑机制：
 * 1. **IME 输入法组合态防护**：`handleKeyDown` 显式检查 `event.isComposing || view.composing || keyCode === 229`，
 *    确保中文/日文拼音选词按 Enter 时绝不会误触发送或代码块换行；
 * 2. **回声防护（Echo Guard）与 80ms 防抖**：通过 `publishedRef` 追踪最近一次上报给父组件的 Markdown，
 *    外层 `value` 回流等于 `publishedRef.current` 时跳过 `updateState`，避免每次击键重设选区导致光标跳动；
 *    仅在“空 <-> 非空”状态切换时立即同步（保证发送按钮禁用态零延迟），其余编辑 80ms 防抖上报；
 * 3. **多形态剪贴板粘贴**：优先检测剪贴板文件（截图/Finder 文件）回调 `onPasteFiles` 自动上传附件；
 *    纯文本粘贴时在代码块内按原样插入，在正文区则通过 Markdown 解析器还原为结构化富文本并封口撤销历史（`closeHistory`）；
 * 4. **围栏代码块流畅交互**：空段落输入 ```` ```lang ```` + Enter 进入代码块，代码块末尾输入 ```` ``` ```` + Enter 退出代码块；
 * 5. **命令式句柄（`MarkdownComposerHandle`）**：向工作台暴露 `focus`、`insertText`、`getMarkdown`（同步冲刷防抖）、`format`，
 *    保障提交瞬间永远拿到最新文档内容。
 */
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from "react";
import { closeHistory } from "@tiptap/pm/history";
import { Slice } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import {
  composerDocument,
  composerExtensions,
  safeComposerLink,
  type MarkdownFormat,
} from "./composerDocument.ts";
import type { SendShortcut } from "./ComposerSendGroup.tsx";

export interface MarkdownComposerHandle {
  focus(): void;
  insertText(text: string): void;
  /** 立即冲刷防抖队列并返回最新序列化 Markdown */
  getMarkdown(): string;
  /** 执行工具栏指定的 Markdown 富文本格式化 */
  format(format: MarkdownFormat, href?: string): void;
}

export interface MarkdownComposerProps {
  value: string;
  onChange(markdown: string): void;
  onSubmit(): void;
  /** 粘贴截图或文件时的回调，用于触发 `/v2/blobs` 附件上传 */
  onPasteFiles?: (files: File[]) => void;
  placeholder?: string;
  disabled?: boolean;
  sendShortcut?: SendShortcut;
  /** 展开模式：增大编辑器最小/最大高度以方便撰写长 Prompt */
  expanded?: boolean;
  label?: string;
  className?: string;
}

export const MarkdownComposer = forwardRef<
  MarkdownComposerHandle,
  MarkdownComposerProps
>(function MarkdownComposer(props, ref) {
  const {
    value,
    placeholder = "Describe a task...",
    disabled = false,
    sendShortcut = "mod-enter",
    expanded = false,
    label = "Message composer",
    className,
  } = props;

  // 将可变回调与配置保存在 ref 中，供初始化一次的 ProseMirror 事件处理器读取最新值
  const latestRef = useRef({
    ...props,
    disabled,
    sendShortcut,
    placeholder,
  });
  latestRef.current = {
    ...props,
    disabled,
    sendShortcut,
    placeholder,
  };

  /** 回声防护：记录最近一次已向外部发布的 Markdown 文本，防止受控 props 回流重建文档 */
  const publishedRef = useRef(value);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingEditsRef = useRef(false);
  const emptyRef = useRef(!value.trim());
  const editorRef = useRef<Editor | null>(null);

  /** 将编辑器当前文档序列化为 Markdown 并同步给父组件 */
  const publishEdits = (activeEditor: Editor): string => {
    clearTimeout(debounceRef.current);
    if (activeEditor.isDestroyed) return publishedRef.current;
    const markdown = activeEditor.isEmpty ? "" : activeEditor.getMarkdown();
    if (!pendingEditsRef.current && markdown === publishedRef.current) {
      return markdown;
    }
    pendingEditsRef.current = false;
    publishedRef.current = markdown;
    emptyRef.current = !markdown.trim();
    latestRef.current.onChange(markdown);
    return markdown;
  };

  const editor = useEditor(
    {
      immediatelyRender: false,
      extensions: composerExtensions(),
      content: value,
      contentType: "markdown",
      editable: !disabled,
      // 关闭每个 ProseMirror Transaction 的 React 重渲染，保证长文档输入高帧率
      shouldRerenderOnTransaction: false,
      editorProps: {
        attributes: {
          class: "composer-input",
          role: "textbox",
          "aria-label": label,
          "aria-multiline": "true",
          "aria-disabled": String(disabled),
          "data-placeholder": placeholder,
          "data-empty": String(!value),
          spellcheck: "false",
        },
        handleKeyDown(view, event) {
          // IME 输入法组合态防护：选词期间绝不拦截 Enter
          if (event.isComposing || view.composing || event.keyCode === 229) {
            return false;
          }
          if (latestRef.current.disabled) return true;

          const active = editorRef.current;
          const shortcut = latestRef.current.sendShortcut;
          const isMod = event.metaKey || event.ctrlKey;

          // 代码块内按键规则：
          // - sendShortcut === "mod-enter" 时 Mod+Enter 直接提交；
          // - 普通 Enter/Shift+Enter 插入换行；若末尾输入了闭合 ``` 则退出代码块。
          if (active?.isActive("codeBlock") && event.key === "Enter") {
            if (shortcut === "mod-enter" && isMod && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              if (!event.repeat) {
                publishEdits(active);
                latestRef.current.onSubmit();
              }
              return true;
            }
            const { empty, $from } = view.state.selection;
            if (
              empty &&
              $from.parent.type.name === "codeBlock" &&
              $from.parentOffset === $from.parent.content.size
            ) {
              const closing = /(?:^|\n)```[ \t]*$/.exec($from.parent.textContent);
              if (closing) {
                return active
                  .chain()
                  .deleteRange({
                    from: $from.start() + closing.index,
                    to: $from.end(),
                  })
                  .exitCode()
                  .run();
              }
            }
            if (!event.altKey) {
              return active.commands.insertContent("\n");
            }
          }

          // 代码块外的提交快捷键判定（支持 Enter 或 Cmd/Ctrl+Enter）
          const submitKey = shortcut === "enter" ? !isMod : isMod;
          if (
            event.key === "Enter" &&
            submitKey &&
            !event.shiftKey &&
            !event.altKey
          ) {
            event.preventDefault();
            if (!event.repeat) {
              if (active) publishEdits(active);
              latestRef.current.onSubmit();
            }
            return true;
          }

          if (!active || event.key !== "Enter") return false;

          // 围栏代码块快捷触发：在纯文本段落输入 ```lang + Enter 自动切换为代码块
          const { empty, $from } = view.state.selection;
          if (
            empty &&
            $from.parent.type.name === "paragraph" &&
            $from.parentOffset === $from.parent.content.size
          ) {
            const fence = /^```([A-Za-z0-9_+.#-]*)[ \t]*$/.exec(
              $from.parent.textContent,
            );
            if (
              fence &&
              $from.parent.childCount === 1 &&
              !$from.parent.firstChild?.marks.length
            ) {
              const lang = fence[1];
              return active
                .chain()
                .deleteRange({ from: $from.start(), to: $from.end() })
                .setCodeBlock(lang ? { language: lang } : undefined)
                .run();
            }
          }

          // 当 Enter 设为发送键时，在列表项中按 Shift/Mod+Enter 续写下一列表项
          if (
            shortcut === "enter" &&
            !event.altKey &&
            (event.shiftKey || isMod) &&
            !active.isActive("codeBlock") &&
            (active.isActive("listItem") || active.isActive("taskItem"))
          ) {
            return active.commands.first(({ commands }) => [
              () => commands.splitListItem("listItem"),
              () => commands.splitListItem("taskItem"),
              () => commands.liftEmptyBlock(),
            ]);
          }

          return false;
        },
        handlePaste(view, event) {
          const active = editorRef.current;
          if (!active || latestRef.current.disabled) return true;
          const data = event.clipboardData;
          if (!data) return false;

          // 优先捕获粘贴的图片/文件，交由工作台附件上传管道处理，不向正文插入文件名文本
          const pastedFiles: File[] = [];
          if (data.files && data.files.length > 0) {
            for (let i = 0; i < data.files.length; i += 1) {
              const file = data.files.item(i);
              if (file) pastedFiles.push(file);
            }
          } else if (data.items && data.items.length > 0) {
            for (let i = 0; i < data.items.length; i += 1) {
              const item = data.items[i];
              if (item && item.kind === "file") {
                const file = item.getAsFile();
                if (file) pastedFiles.push(file);
              }
            }
          }
          if (pastedFiles.length > 0 && latestRef.current.onPasteFiles) {
            event.preventDefault();
            latestRef.current.onPasteFiles(pastedFiles);
            return true;
          }

          const original = data.getData("text/plain");
          if (!original) return false;

          event.preventDefault();
          const text = original.replace(/\r\n?/g, "\n");
          let tr = view.state.tr;

          try {
            if (active.isActive("codeBlock") || active.isActive("code")) {
              // 代码上下文内直接按纯文本粘贴，避免二次解析 Markdown
              tr.insertText(text);
            } else if (active.markdown) {
              const doc = active.schema.nodeFromJSON(
                composerDocument(text, active.markdown),
              );
              const singlePara =
                doc.childCount === 1 && doc.firstChild?.type.name === "paragraph"
                  ? doc.firstChild
                  : null;
              if (!doc.childCount) {
                tr.insertText(text);
              } else if (
                singlePara &&
                singlePara.content.content.every(
                  (node) => node.isText && !node.marks.length,
                )
              ) {
                // 单段无格式纯文本直接以 insertText 落盘，保留前后空白细节
                const content =
                  text.replace(/^\n+|\n+$/g, "") === singlePara.textContent
                    ? text
                    : singlePara.textContent;
                tr.insertText(content);
              } else {
                tr.replaceSelection(Slice.maxOpen(doc.content, false));
              }
            } else {
              tr.insertText(text);
            }
          } catch {
            tr = view.state.tr.insertText(text);
          }

          // 使用 closeHistory 把单次粘贴封装为独立撤销步，Cmd+Z 可一次回退整段粘贴
          view.dispatch(
            closeHistory(tr)
              .scrollIntoView()
              .setMeta("paste", true)
              .setMeta("uiEvent", "paste"),
          );
          return true;
        },
        handleDOMEvents: {
          // 编辑器内普通点击链接只移动光标便于编辑；按住 Cmd/Ctrl 点击安全链接才新标签打开
          click(_view, event) {
            const link =
              event.target instanceof Element
                ? event.target.closest<HTMLAnchorElement>("a[href]")
                : null;
            if (!link) return false;
            event.preventDefault();
            if ((event.metaKey || event.ctrlKey) && safeComposerLink(link.href)) {
              window.open(link.href, "_blank", "noopener,noreferrer");
            }
            return true;
          },
        },
      },
      onUpdate({ editor: updated }) {
        updated.view.dom.dataset.empty = String(updated.isEmpty);
        const nowEmpty =
          updated.isEmpty ||
          (emptyRef.current && !updated.state.doc.textContent.trim());
        pendingEditsRef.current = true;
        clearTimeout(debounceRef.current);
        // 空态翻转立即通知外层刷新发送按钮可用性，常规输入则 80ms 防抖
        if (emptyRef.current !== nowEmpty) {
          publishEdits(updated);
        } else {
          debounceRef.current = setTimeout(() => publishEdits(updated), 80);
        }
      },
      onBlur({ editor: blurred }) {
        publishEdits(blurred);
      },
    },
    [],
  );

  editorRef.current = editor;

  useEffect(() => {
    if (!editor) return;
    return () => {
      clearTimeout(debounceRef.current);
    };
  }, [editor]);

  // 同步 disabled 与 placeholder 属性到 ProseMirror DOM，无需重建编辑器实例
  useEffect(() => {
    if (!editor) return;
    if (editor.isEditable === disabled) {
      editor.setEditable(!disabled, false);
    }
    editor.view.dom.setAttribute("aria-disabled", String(disabled));
    editor.view.dom.dataset.placeholder = placeholder;
  }, [disabled, editor, placeholder]);

  // 仅当外部 value 与最近发布值不一致时（如发送清空、点击启动卡预填）才重建编辑器状态
  useEffect(() => {
    if (!editor || value === publishedRef.current) return;
    clearTimeout(debounceRef.current);
    pendingEditsRef.current = false;
    emptyRef.current = !value.trim();

    if (editor.markdown) {
      const nextDoc = editor.schema.nodeFromJSON(
        composerDocument(value, editor.markdown),
      );
      editor.view.updateState(
        EditorState.create({
          schema: editor.schema,
          doc: nextDoc,
          plugins: editor.state.plugins,
          selection: TextSelection.atEnd(nextDoc),
        }),
      );
    } else {
      editor.commands.setContent(value);
    }

    editor.view.dom.dataset.empty = String(editor.isEmpty);
    publishedRef.current = value;
  }, [editor, value]);

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        editor?.commands.focus("end");
      },
      insertText(text: string) {
        if (!editor || latestRef.current.disabled) return;
        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            tr.insertText(text);
            return true;
          })
          .run();
      },
      getMarkdown() {
        if (!editor) return latestRef.current.value;
        return publishEdits(editor);
      },
      format(format: MarkdownFormat, href?: string) {
        if (!editor || latestRef.current.disabled) return;
        const chain = editor.chain().focus();
        if (format === "heading") chain.toggleHeading({ level: 2 }).run();
        else if (format === "bold") chain.toggleBold().run();
        else if (format === "italic") chain.toggleItalic().run();
        else if (format === "code") chain.toggleCode().run();
        else if (format === "codeBlock") chain.toggleCodeBlock().run();
        else if (format === "quote") chain.toggleBlockquote().run();
        else if (format === "list") chain.toggleBulletList().run();
        else if (format === "orderedList") chain.toggleOrderedList().run();
        else if (format === "taskList") chain.toggleTaskList().run();
        else if (href && safeComposerLink(href)) {
          if (editor.state.selection.empty) {
            chain
              .insertContent({
                type: "text",
                text: href,
                marks: [{ type: "link", attrs: { href } }],
              })
              .run();
          } else {
            chain.extendMarkRange("link").setLink({ href }).run();
          }
        }
      },
    }),
    [editor],
  );

  const wrapperClasses = [
    "composer-editor",
    expanded ? "composer-expanded" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return <EditorContent editor={editor} className={wrapperClasses} />;
});
