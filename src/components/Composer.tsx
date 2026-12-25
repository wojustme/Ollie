import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Paperclip,
  Send,
  Square,
  Compass,
  X,
  Lock,
  Shield,
  Cpu,
  Gauge,
  Zap,
  AlertTriangle,
  ArrowRight,
} from "lucide-react";
import { Select, type SelectOption } from "./Select";
import { useI18n } from "../i18n";
import * as cmd from "../ipc/commands";
import { pushToast, storeActions, useStoreSelector } from "../ipc/store";
import type {
  AgentExecutionMode,
  AttachmentRef,
  ProjectRecord,
  ThreadRecord,
} from "../ipc/types";
import {
  clampExecutionMode,
  EXECUTION_MODE_ORDER,
  formatEffortLabel,
  formatModeDescription,
  formatModeLabel,
  formatSpeedLabel,
  getEffortsForModel,
  getModelsForAgent,
  getSelectableAgents,
  getSpeedsForModel,
  isAgentInstalled,
  isDoctorReady,
  isModeAllowedByCeiling,
  toAgentSelectOption,
} from "../utils/agents";

interface ComposerProps {
  thread: ThreadRecord;
  project: ProjectRecord | undefined;
  isTurnRunning: boolean;
}

export const Composer: React.FC<ComposerProps> = React.memo(
  ({ thread, project, isTurnRunning }) => {
    const { t } = useI18n();
    const sendShortcut = useStoreSelector((s) => s.settings.sendShortcut);
    const agentOverrides = useStoreSelector((s) => s.settings.agentOverrides);
    const doctorItems = useStoreSelector((s) => s.doctorItems);
    const doctorLoading = useStoreSelector((s) => s.doctorLoading);
    const discoveredModels = useStoreSelector((s) => s.discoveredModels);
    const customAgents = useStoreSelector((s) => s.customAgents);

    const [prompt, setPrompt] = useState("");
    const [attachments, setAttachments] = useState<AttachmentRef[]>([]);
    const [submitting, setSubmitting] = useState(false);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const doctorRequestedRef = useRef(false);

    const [agentId, setAgentId] = useState(thread.activeAgentId);
    const [modelId, setModelId] = useState<string>(thread.activeModelId ?? "");
    const [effort, setEffort] = useState<string>(thread.reasoningEffort ?? "");
    const [speed, setSpeed] = useState<string>(thread.inferenceSpeed ?? "");
    const [mode, setMode] = useState<AgentExecutionMode>(
      clampExecutionMode(thread.executionMode, project?.maxExecutionMode)
    );

    // Sync controls when switching threads
    useEffect(() => {
      setAgentId(thread.activeAgentId);
      setModelId(thread.activeModelId ?? "");
      setEffort(thread.reasoningEffort ?? "");
      setSpeed(thread.inferenceSpeed ?? "");
      setMode(clampExecutionMode(thread.executionMode, project?.maxExecutionMode));
    }, [
      thread.threadId,
      thread.activeAgentId,
      thread.activeModelId,
      thread.reasoningEffort,
      thread.inferenceSpeed,
      thread.executionMode,
      project?.maxExecutionMode,
    ]);

    // Auto-grow textarea height smoothly
    useEffect(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = "auto";
      el.style.height = `${Math.min(220, Math.max(44, el.scrollHeight))}px`;
    }, [prompt]);

    // Ensure doctor has run at least once
    useEffect(() => {
      if (doctorItems.length === 0 && !doctorLoading && !doctorRequestedRef.current) {
        doctorRequestedRef.current = true;
        void storeActions.runDoctor();
      }
    }, [doctorItems.length, doctorLoading]);

    const doctorReady = isDoctorReady(doctorItems);
    const agentInstalled =
      Boolean(agentId) && doctorReady && isAgentInstalled(agentId, doctorItems);

    // Ensure live models are fetched only for locally installed agents
    useEffect(() => {
      if (agentId && agentInstalled) {
        void storeActions.refreshAgentModels(agentId);
      }
    }, [agentId, agentInstalled]);

    const selectableAgents = useMemo(
      () =>
        getSelectableAgents({
          doctorItems,
          settings: { agentOverrides },
          customAgents,
          currentAgentId: agentId,
        }),
      [doctorItems, agentOverrides, customAgents, agentId]
    );

    const noInstalledAgents = useMemo(
      () =>
        doctorReady &&
        selectableAgents.every((a) => a.unavailableReason !== null),
      [doctorReady, selectableAgents]
    );

    const models = useMemo(
      () => getModelsForAgent(agentId, doctorItems, discoveredModels, agentOverrides),
      [agentId, doctorItems, discoveredModels, agentOverrides]
    );

    const effortProfile = useMemo(
      () =>
        getEffortsForModel(
          agentId,
          modelId || null,
          doctorItems,
          discoveredModels
        ),
      [agentId, modelId, doctorItems, discoveredModels]
    );
    const efforts = effortProfile.efforts;

    const speeds = useMemo(
      () =>
        getSpeedsForModel(
          agentId,
          modelId || null,
          doctorItems,
          discoveredModels
        ),
      [agentId, modelId, doctorItems, discoveredModels]
    );

    // Reset invalid or legacy inference speed (e.g. legacy "flex") when supported speeds change
    useEffect(() => {
      if (speed && !speeds.includes(speed)) {
        setSpeed("");
      }
    }, [speed, speeds]);

    const handleAgentChange = (nextAgent: string) => {
      setAgentId(nextAgent);
      const nextModels = getModelsForAgent(
        nextAgent,
        doctorItems,
        discoveredModels,
        agentOverrides
      );
      const defaultModel =
        nextModels.find((m) => m.isDefault)?.id ?? nextModels[0]?.id ?? "";
      setModelId(defaultModel);

      const nextEffortProfile = getEffortsForModel(
        nextAgent,
        defaultModel || null,
        doctorItems,
        discoveredModels
      );
      const resolvedEffort =
        effort && nextEffortProfile.efforts.includes(effort) ? effort : "";
      setEffort(resolvedEffort);

      const nextSpeeds = getSpeedsForModel(
        nextAgent,
        defaultModel || null,
        doctorItems,
        discoveredModels
      );
      const resolvedSpeed = speed && nextSpeeds.includes(speed) ? speed : "";
      setSpeed(resolvedSpeed);

      void storeActions.updateThread({
        threadId: thread.threadId,
        activeAgentId: nextAgent,
        activeModelId: defaultModel || null,
        reasoningEffort: resolvedEffort || null,
        inferenceSpeed: resolvedSpeed || null,
      });
    };

    const handleModelChange = (nextModel: string) => {
      setModelId(nextModel);
      const nextEffortProfile = getEffortsForModel(
        agentId,
        nextModel || null,
        doctorItems,
        discoveredModels
      );
      const resolvedEffort =
        effort && nextEffortProfile.efforts.includes(effort) ? effort : "";
      if (resolvedEffort !== effort) {
        setEffort(resolvedEffort);
      }
      const nextSpeeds = getSpeedsForModel(
        agentId,
        nextModel || null,
        doctorItems,
        discoveredModels
      );
      const resolvedSpeed = speed && nextSpeeds.includes(speed) ? speed : "";
      if (resolvedSpeed !== speed) {
        setSpeed(resolvedSpeed);
      }
      void storeActions.updateThread({
        threadId: thread.threadId,
        activeModelId: nextModel || null,
        reasoningEffort: resolvedEffort || null,
        inferenceSpeed: resolvedSpeed || null,
      });
    };

    const handleEffortChange = (nextEffort: string) => {
      setEffort(nextEffort);
      void storeActions.updateThread({
        threadId: thread.threadId,
        reasoningEffort: nextEffort || null,
      });
    };

    const handleSpeedChange = (nextSpeed: string) => {
      setSpeed(nextSpeed);
      void storeActions.updateThread({
        threadId: thread.threadId,
        inferenceSpeed: nextSpeed || null,
      });
    };

    const handleModeChange = (nextMode: AgentExecutionMode) => {
      const clamped = clampExecutionMode(nextMode, project?.maxExecutionMode);
      setMode(clamped);
      void storeActions.updateThread({
        threadId: thread.threadId,
        executionMode: clamped,
      });
    };

    const handlePickFiles = async () => {
      try {
        const paths = await cmd.pickFiles();
        if (paths.length === 0) return;
        const staged = await Promise.all(
          paths.map((p) => cmd.stageAttachment(p))
        );
        setAttachments((prev) => [...prev, ...staged]);
      } catch (err) {
        pushToast(
          err instanceof Error ? err.message : "Failed to attach file",
          "error"
        );
      }
    };

    const handleSubmit = async () => {
      const text = prompt.trim();
      if (!text && attachments.length === 0) return;
      if (submitting) return;
      setSubmitting(true);
      try {
        if (isTurnRunning) {
          if (text) {
            await storeActions.steerTurn(thread.threadId, text);
            setPrompt("");
          }
        } else {
          await storeActions.sendMessage({
            threadId: thread.threadId,
            prompt: text,
            agentId,
            modelId: modelId || null,
            reasoningEffort: efforts.length > 0 ? effort || null : null,
            inferenceSpeed:
              speeds.length > 0 && speed && speeds.includes(speed) ? speed : null,
            executionMode: mode,
            attachments: attachments.length > 0 ? attachments : undefined,
          });
          setPrompt("");
          setAttachments([]);
        }
      } finally {
        setSubmitting(false);
      }
    };

    const handleKeyDown = (ev: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (ev.nativeEvent.isComposing) return;
      const isMod = ev.metaKey || ev.ctrlKey;
      if (sendShortcut === "enter") {
        if (ev.key === "Enter" && !ev.shiftKey && !isMod) {
          ev.preventDefault();
          void handleSubmit();
        }
      } else {
        if (ev.key === "Enter" && isMod) {
          ev.preventDefault();
          void handleSubmit();
        }
      }
    };

    const modeLabel = (m: AgentExecutionMode) => {
      switch (m) {
        case "plan":
          return t("modePlan");
        case "supervised":
          return t("modeSupervised");
        case "accept_edits":
          return t("modeAcceptEdits");
        case "auto":
          return t("modeAuto");
      }
    };

    const agentOptions = useMemo<SelectOption[]>(
      () => selectableAgents.map((item) => toAgentSelectOption(item, t)),
      [selectableAgents, t]
    );

    const modelOptions = useMemo<SelectOption[]>(
      () => [
        { value: "", label: t("modelDefault") },
        ...models.map((m) => ({
          value: m.id,
          label: m.displayName,
          badge: m.isDefault ? "Default" : undefined,
          description: m.contextWindow
            ? `${Math.round(m.contextWindow / 1000)}k ctx`
            : undefined,
        })),
      ],
      [models, t]
    );

    const effortOptions = useMemo<SelectOption[]>(() => {
      const autoLabel = effortProfile.defaultEffort
        ? `${t("effortAuto")} (${formatEffortLabel(effortProfile.defaultEffort, t)})`
        : t("effortAuto");
      return [
        { value: "", label: autoLabel },
        ...efforts.map((ef) => ({
          value: ef,
          label: formatEffortLabel(ef, t),
          badge: ef === effortProfile.defaultEffort ? "Default" : undefined,
        })),
      ];
    }, [efforts, effortProfile.defaultEffort, t]);

    const speedOptions = useMemo<SelectOption[]>(
      () => [
        { value: "", label: t("speedAuto") },
        ...speeds.map((sp) => ({
          value: sp,
          label: formatSpeedLabel(sp, t),
        })),
      ],
      [speeds, t]
    );

    const modeOptions = useMemo<SelectOption<AgentExecutionMode>[]>(
      () =>
        EXECUTION_MODE_ORDER.map((m) => {
          const allowed = isModeAllowedByCeiling(m, project?.maxExecutionMode);
          return {
            value: m,
            label: formatModeLabel(m, t),
            description: formatModeDescription(m, t),
            disabled: !allowed,
            locked: !allowed,
          };
        }),
      [project?.maxExecutionMode, t]
    );

    return (
      <div className="composer-dock">
        <div className="composer-box">
          {attachments.length > 0 && (
            <div className="attachment-row">
              {attachments.map((att) => (
                <span key={att.attachmentId} className="attachment-chip">
                  <Paperclip size={11} />
                  <span>{att.name}</span>
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    style={{ width: 16, height: 16 }}
                    onClick={() =>
                      setAttachments((prev) =>
                        prev.filter((a) => a.attachmentId !== att.attachmentId)
                      )
                    }
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              isTurnRunning
                ? t("composerSteerPlaceholder")
                : t("composerPlaceholder")
            }
          />

          <div className="composer-toolbar">
            <div className="composer-controls">
              {/* Agent Selector */}
              <Select
                size="compact"
                value={agentId}
                options={agentOptions}
                onChange={handleAgentChange}
                disabled={isTurnRunning}
                ariaLabel="Agent"
                menuMinWidth={216}
                emptyContent={(close) => (
                  <>
                    <span>{t("noInstalledAgents")}</span>
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      onClick={() => {
                        close();
                        storeActions.setActiveTab("agents");
                      }}
                    >
                      <span>{t("openAgentsManager")}</span>
                      <ArrowRight size={11} />
                    </button>
                  </>
                )}
                footer={(close) => (
                  <button
                    type="button"
                    className="ui-select-footer-btn"
                    onClick={() => {
                      close();
                      storeActions.setActiveTab("agents");
                    }}
                  >
                    <span>{t("manageAgentsLink")}</span>
                    <ArrowRight size={12} />
                  </button>
                )}
              />

              {noInstalledAgents && (
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => storeActions.setActiveTab("agents")}
                  title={t("noInstalledAgentsHint")}
                  style={{
                    color: "var(--status-danger)",
                    borderColor: "color-mix(in srgb, var(--status-danger) 35%, transparent)",
                  }}
                >
                  <AlertTriangle size={11} />
                  <span>{t("openAgentsManager")}</span>
                </button>
              )}

              {/* Model Selector */}
              <Select
                size="compact"
                prefix={<Cpu size={12} />}
                value={modelId}
                options={modelOptions}
                onChange={handleModelChange}
                disabled={isTurnRunning}
                ariaLabel="Model"
                menuMinWidth={224}
                maxWidth={196}
              />

              {/* Effort Selector (cascades with selected Model; hidden when model has no effort setting) */}
              {efforts.length > 0 && (
                <Select
                  size="compact"
                  prefix={<Gauge size={12} />}
                  value={effort}
                  options={effortOptions}
                  onChange={handleEffortChange}
                  disabled={isTurnRunning}
                  ariaLabel="Reasoning Effort"
                  menuMinWidth={190}
                />
              )}

              {/* Inference Speed Selector (cascades with selected Model; hidden when unsupported) */}
              {speeds.length > 0 && (
                <Select
                  size="compact"
                  prefix={<Zap size={12} />}
                  value={speeds.includes(speed) ? speed : ""}
                  options={speedOptions}
                  onChange={handleSpeedChange}
                  disabled={isTurnRunning}
                  ariaLabel="Inference Speed"
                  menuMinWidth={160}
                />
              )}

              {/* 4-tier Execution Mode Selector */}
              <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Select
                  size="compact"
                  prefix={<Shield size={12} />}
                  value={mode}
                  options={modeOptions}
                  onChange={handleModeChange}
                  disabled={isTurnRunning}
                  ariaLabel="Execution Mode"
                  menuMinWidth={228}
                />
                {project?.maxExecutionMode && (
                  <span
                    title={`${t("modeCappedByProject")}: ${modeLabel(project.maxExecutionMode)}`}
                    style={{ color: "var(--ink-muted)", display: "inline-flex" }}
                  >
                    <Lock size={12} />
                  </span>
                )}
              </div>
            </div>

            <div className="composer-actions">
              {!isTurnRunning && (
                <button
                  type="button"
                  className="icon-btn"
                  title={t("attachFiles")}
                  onClick={() => void handlePickFiles()}
                >
                  <Paperclip size={15} />
                </button>
              )}

              {isTurnRunning ? (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!prompt.trim() || submitting}
                    onClick={() => void handleSubmit()}
                  >
                    <Compass size={13} />
                    <span>{t("steer")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => void storeActions.cancelTurn(thread.threadId)}
                  >
                    <Square size={12} fill="currentColor" />
                    <span>{t("stop")}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={(!prompt.trim() && attachments.length === 0) || submitting}
                  onClick={() => void handleSubmit()}
                >
                  <Send size={13} />
                  <span>{t("send")}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }
);
