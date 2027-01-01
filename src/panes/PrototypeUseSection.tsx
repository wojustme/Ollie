import { AppWindow } from "lucide-react";
import { useI18n } from "../i18n";
import { DEFAULT_PROTOTYPE_USE_SETTINGS, storeActions, useStoreSelector } from "../ipc/store";
import { ToolRow } from "./ToolRow";

export function PrototypeUseSection({
  expanded,
  onExpand,
}: {
  expanded: boolean;
  onExpand: () => void;
}) {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const enabled = useStoreSelector(
    (s) => s.settings.prototypeUse?.enabled ?? DEFAULT_PROTOTYPE_USE_SETTINGS.enabled
  );

  return (
    <ToolRow
      icon={AppWindow}
      name={t("prototypeUseTitle")}
      serviceId="ollie_prototype"
      description={t("prototypeUseSummary")}
      enabled={enabled}
      onToggle={(next) => {
        void storeActions.updateSettings({ prototypeUse: { enabled: next } });
      }}
      status={enabled ? t("enabled") : t("mcpDisabled")}
      tone={enabled ? "ok" : "neutral"}
      expanded={expanded}
      onExpand={onExpand}
    >
      <div className="mcp-inline-editor">
        <div className="field-hint">
          {zh
            ? "开启后，内置 Ollie Agent 与本地 Codex、Claude Code、Antigravity、DeepSeek Harness 将自动挂载宿主桥接 MCP（ollie_prototype），共提供 list_prototypes、read_prototype、publish_prototype、patch_prototype 四个工具。"
            : "When enabled, Ollie Agent and local Codex, Claude Code, Antigravity, and DeepSeek Harness automatically mount the host-bridged ollie_prototype MCP server (list_prototypes, read_prototype, publish_prototype, patch_prototype)."}
        </div>
        <div className="field-hint">
          {zh
            ? "原型保存在会话沙箱数据库，支持规划模式且免审批；纯原型轮次（/prototype、点选修改、修复预览）会自动锁死项目只读并跳过 Git 快照，不访问真实网络或外部设备。"
            : "Prototypes are stored in the sandboxed conversation database, work in Plan mode without approval prompts, and enforce read-only workspace isolation with skipped Git snapshots during pure prototype turns."}
        </div>
      </div>
    </ToolRow>
  );
}
