/**
 * @file 助手回复正文下方的“过程足迹”胶囊与展开明细面板。
 *
 * 将 `TurnArtifactFootprint`（变更文件行增删统计、读取文件列表、执行命令及退出码）
 * 浓缩为一枚暖灰米纸胶囊，避免冗余标签挤压阅读体验，点击即可原地展开完整足迹清单。
 */
import { useId, useState } from "react";
import type { TurnArtifactFootprint } from "@ollie/contracts";
import { ChevronRightIcon, FileTextIcon, TerminalIcon } from "../icons/Icons.tsx";

export interface TurnFootprintPillProps {
  footprint?: TurnArtifactFootprint | null | undefined;
  defaultOpen?: boolean | undefined;
  /** 点击某变更文件胶囊时直跳 Git Diff 面板对应轮次及文件。 */
  onInspectChangedFile?: ((filePath: string) => void) | undefined;
}

/** 按“变更文件 > 读取文件 > 执行命令 > 文本摘要”优先级生成简洁的中文胶囊摘要 */
function buildFootprintLabel(footprint: TurnArtifactFootprint): string {
  const filesChanged = footprint.filesChanged ?? [];
  const filesRead = footprint.filesRead ?? [];
  const commandsRun = footprint.commandsRun ?? [];
  const summaryLine = footprint.summaryLine?.trim() ?? "";

  if (filesChanged.length > 0) {
    const extras: string[] = [];
    if (commandsRun.length > 0) extras.push(`命令 ${commandsRun.length} 条`);
    else if (filesRead.length > 0) extras.push(`读取 ${filesRead.length} 篇`);
    return extras.length > 0
      ? `变更文件 ${filesChanged.length} 篇（${extras.join(" · ")}）`
      : `变更文件 ${filesChanged.length} 篇`;
  }
  if (filesRead.length > 0) {
    return commandsRun.length > 0
      ? `读取文件 ${filesRead.length} 篇（命令 ${commandsRun.length} 条）`
      : `读取文件 ${filesRead.length} 篇`;
  }
  if (commandsRun.length > 0) {
    return `过程足迹 · 执行命令 ${commandsRun.length} 条`;
  }
  return `过程足迹 · ${summaryLine}`;
}

/** 渲染回复正文底部的过程足迹折叠胶囊 */
export function TurnFootprintPill({
  footprint,
  defaultOpen = false,
  onInspectChangedFile,
}: TurnFootprintPillProps) {
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();

  if (!footprint) return null;
  const filesChanged = footprint.filesChanged ?? [];
  const filesRead = footprint.filesRead ?? [];
  const commandsRun = footprint.commandsRun ?? [];
  const summaryLine = footprint.summaryLine?.trim() ?? "";

  if (
    filesChanged.length === 0 &&
    filesRead.length === 0 &&
    commandsRun.length === 0 &&
    !summaryLine
  ) {
    return null;
  }

  const pillLabel = buildFootprintLabel(footprint);

  return (
    <div className="turn-footprint-wrap" data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="turn-footprint-pill"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((prev) => !prev)}
      >
        <FileTextIcon size={14} className="turn-footprint-icon" />
        <span className="turn-footprint-label">{pillLabel}</span>
        <ChevronRightIcon size={14} className="turn-footprint-chevron" />
      </button>

      {open && (
        <div id={panelId} className="turn-footprint-panel">
          {summaryLine && <p className="turn-footprint-summary">{summaryLine}</p>}

          {filesChanged.length > 0 && (
            <div className="turn-footprint-section">
              <span className="turn-footprint-section-title">变更文件</span>
              <div className="turn-footprint-chips">
                {filesChanged.map((file) =>
                  onInspectChangedFile ? (
                    <button
                      key={file.path}
                      type="button"
                      className="turn-footprint-file is-changed is-clickable"
                      title={`Inspect diff for ${file.path}`}
                      onClick={() => onInspectChangedFile(file.path)}
                    >
                      <code>{file.path}</code>
                      <span className="turn-footprint-diff">
                        <em className="is-add">+{file.insertions}</em>
                        <em className="is-del">-{file.deletions}</em>
                      </span>
                    </button>
                  ) : (
                    <span key={file.path} className="turn-footprint-file is-changed">
                      <code>{file.path}</code>
                      <span className="turn-footprint-diff">
                        <em className="is-add">+{file.insertions}</em>
                        <em className="is-del">-{file.deletions}</em>
                      </span>
                    </span>
                  ),
                )}
              </div>
            </div>
          )}

          {filesRead.length > 0 && (
            <div className="turn-footprint-section">
              <span className="turn-footprint-section-title">读取文件</span>
              <div className="turn-footprint-chips">
                {filesRead.map((filePath) => (
                  <span key={filePath} className="turn-footprint-file">
                    <code>{filePath}</code>
                  </span>
                ))}
              </div>
            </div>
          )}

          {commandsRun.length > 0 && (
            <div className="turn-footprint-section">
              <span className="turn-footprint-section-title">执行命令</span>
              <div className="turn-footprint-commands">
                {commandsRun.map((cmd, idx) => (
                  <div key={`${cmd.command}-${idx}`} className="turn-footprint-cmd">
                    <TerminalIcon size={12} />
                    <code>{cmd.command}</code>
                    <span
                      className={`turn-footprint-exit ${cmd.exitCode === 0 ? "is-ok" : "is-fail"}`}
                    >
                      exit {cmd.exitCode}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
