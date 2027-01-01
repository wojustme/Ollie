import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  FolderOpen,
  FolderGit2,
  Trash2,
  Cpu,
  Gauge,
  Zap,
  RefreshCw,
  AlertTriangle,
  ArrowRight,
} from "lucide-react";
import { useI18n } from "../../i18n";
import * as cmd from "../../ipc/commands";
import { storeActions, useStoreSelector } from "../../ipc/store";
import { builtinModelName, builtinModels, isBuiltinAgent } from "../../ipc/builtin";
import type { AgentExecutionMode, ProjectRecord, WorktreePolicy } from "../../ipc/types";
import {
  executionModeOptions,
  formatEffortLabel,
  formatSpeedLabel,
  getEffortsForModel,
  getModelsForAgent,
  getSelectableAgents,
  getSpeedsForModel,
  isAgentInstalled,
  resolveDefaultSelectableAgent,
  toAgentSelectOption,
} from "../../utils/agents";
import { ModalShell } from "./ModalShell";
import { DeleteProjectModal } from "./DeleteThreadModal";
import { useSshConnection } from "./SshModal";
import { Select, type SelectOption } from "../Select";

const CUSTOM_MODEL_SENTINEL = "__custom__";

export function ProjectModal({ project, remote }: { project?: ProjectRecord; remote: boolean }) {
  const { t } = useI18n();
  const formId = useId();
  const existing = remote ? undefined : project;
  const ssh = useSshConnection(remote, project?.ssh ?? undefined);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const doctorItems = useStoreSelector((s) => s.doctorItems);
  const llmConfig = useStoreSelector((s) => s.llmConfig);
  const doctorLoading = useStoreSelector((s) => s.doctorLoading);
  const discoveredModels = useStoreSelector((s) => s.discoveredModels);
  const modelsLoadingByAgent = useStoreSelector((s) => s.modelsLoadingByAgent);
  const agentOverrides = useStoreSelector((s) => s.settings.agentOverrides);
  const defaultAgentSetting = useStoreSelector((s) => s.settings.defaultAgentId);
  const pendingMove = useStoreSelector((s) => s.pendingMoveAfterCreateProject);

  const doctorReady = useStoreSelector((s) => s.doctorChecked);
  const detectingAgents = !doctorReady && doctorLoading;

  const initialAgentId = existing
    ? existing.defaultAgentId
    : doctorReady
      ? resolveDefaultSelectableAgent(
          [defaultAgentSetting],
          doctorItems,
          { agentOverrides },
          customAgents, true
        ) ?? ""
      : "";
  const initialModels = initialAgentId
    ? getModelsForAgent(
        initialAgentId,
        doctorItems,
        discoveredModels,
        agentOverrides
      )
    : [];
  const initialModelId = existing?.defaultModelId ?? "";
  const initialIsCustomModel =
    !isBuiltinAgent(initialAgentId, customAgents) && Boolean(initialModelId) &&
    !initialModels.some((m) => m.id === initialModelId);

  const [name, setName] = useState(existing?.name ?? "");
  const [repoRootPath, setRepoRootPath] = useState(existing?.repoRootPath ?? "");
  const [defaultAgentId, setDefaultAgentId] = useState(initialAgentId);
  const builtin = isBuiltinAgent(defaultAgentId, customAgents);
  const [userPickedAgent, setUserPickedAgent] = useState(false);
  const [defaultModelId, setDefaultModelId] = useState(initialModelId);
  const [customModelMode, setCustomModelMode] = useState(initialIsCustomModel);
  const [defaultReasoningEffort, setDefaultReasoningEffort] = useState(
    existing?.defaultReasoningEffort ?? ""
  );
  const [defaultInferenceSpeed, setDefaultInferenceSpeed] = useState(
    existing?.defaultInferenceSpeed ?? ""
  );
  const [defaultExecutionMode, setDefaultExecutionMode] =
    useState<AgentExecutionMode>(existing?.defaultExecutionMode ?? "supervised");
  const [maxExecutionMode, setMaxExecutionMode] = useState<string>(
    existing?.maxExecutionMode ?? ""
  );
  const [worktreePolicy, setWorktreePolicy] = useState<WorktreePolicy>(
    existing?.worktreePolicy ?? "isolated_worktree"
  );
  const [systemPrompt, setSystemPrompt] = useState(existing?.systemPrompt ?? "");
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const doctorRequestedRef = useRef(false);

  const isLoadingModels = Boolean(defaultAgentId && modelsLoadingByAgent[defaultAgentId]);
  const selectedAgentInstalled =
    Boolean(defaultAgentId) && doctorReady && isAgentInstalled(defaultAgentId, doctorItems);

  // Trigger doctor on mount if not yet loaded
  useEffect(() => {
    if (!remote && doctorItems.length === 0 && !doctorLoading && !doctorRequestedRef.current) {
      doctorRequestedRef.current = true;
      void storeActions.runDoctor();
    }
  }, [remote, doctorItems.length, doctorLoading]);

  // Create mode: auto-resolve default agent once doctor completes (if user hasn't manually picked one)
  useEffect(() => {
    if (existing || !doctorReady || userPickedAgent) return;
    const resolved =
      resolveDefaultSelectableAgent(
        [defaultAgentSetting],
        doctorItems,
        { agentOverrides },
        customAgents, true
      ) ?? "";
    if (resolved !== defaultAgentId) {
      setDefaultAgentId(resolved);
      setDefaultModelId("");
      setCustomModelMode(false);
      setDefaultReasoningEffort("");
      setDefaultInferenceSpeed("");
    }
  }, [
    existing,
    doctorReady,
    userPickedAgent,
    defaultAgentSetting,
    doctorItems,
    agentOverrides,
    customAgents,
    defaultAgentId,
  ]);

  // Live-fetch models only when the selected agent is locally installed
  useEffect(() => {
    if (!remote && selectedAgentInstalled && defaultAgentId) {
      void storeActions.refreshAgentModels(defaultAgentId);
    }
  }, [remote, defaultAgentId, selectedAgentInstalled]);

  const selectableAgents = useMemo(
    () =>
      getSelectableAgents({
        doctorItems,
        settings: { agentOverrides },
        includeBuiltin: true,
        customAgents,
        currentAgentId: existing
          ? defaultAgentId
          : userPickedAgent
            ? defaultAgentId
            : null,
      }),
    [
      doctorItems,
      agentOverrides,
      customAgents,
      existing,
      userPickedAgent,
      defaultAgentId,
    ]
  );

  const runnableAgentsCount = useMemo(
    () => selectableAgents.filter((a) => a.unavailableReason === null).length,
    [selectableAgents]
  );
  const noInstalledAgents = doctorReady && runnableAgentsCount === 0;
  const selectedAgentUnavailable =
    doctorReady &&
    Boolean(defaultAgentId) &&
    selectableAgents.some(
      (a) => a.id === defaultAgentId && a.unavailableReason !== null
    );

  const agentOptions = useMemo<SelectOption[]>(
    () =>
      detectingAgents
        ? []
        : selectableAgents.map((item) => toAgentSelectOption(item, t)),
    [detectingAgents, selectableAgents, t]
  );

  const openAgentsManager = () => {
    storeActions.closeModal();
    storeActions.setActiveTab("agents");
  };

  const models = useMemo(
    () => builtin ? builtinModels(llmConfig) :
      defaultAgentId
        ? getModelsForAgent(
            defaultAgentId,
            doctorItems,
            discoveredModels,
            agentOverrides
          )
        : [],
    [builtin, llmConfig, defaultAgentId, doctorItems, discoveredModels, agentOverrides]
  );

  const effortProfile = useMemo(
    () =>
      builtin ? { efforts: models.find(m => m.id === defaultModelId)?.supportedEfforts ?? [], defaultEffort: null } :
      defaultAgentId
        ? getEffortsForModel(
            defaultAgentId,
            defaultModelId || null,
            doctorItems,
            discoveredModels
          )
        : { efforts: [], defaultEffort: null },
    [builtin, defaultAgentId, defaultModelId, doctorItems, discoveredModels, models]
  );
  const efforts = effortProfile.efforts;

  const speeds = useMemo(
    () =>
      defaultAgentId && !builtin
        ? getSpeedsForModel(
            defaultAgentId,
            defaultModelId || null,
            doctorItems,
            discoveredModels
          )
        : [],
    [builtin, defaultAgentId, defaultModelId, doctorItems, discoveredModels]
  );

  // Reset invalid or legacy inference speed (e.g. legacy "flex") when supported speeds change
  useEffect(() => {
    if (defaultInferenceSpeed && !speeds.includes(defaultInferenceSpeed)) {
      setDefaultInferenceSpeed("");
    }
  }, [defaultInferenceSpeed, speeds]);

  // Cascade model, thinking effort, and inference speed when switching Agent
  const handleAgentChange = (nextAgentId: string) => {
    setUserPickedAgent(true);
    setDefaultAgentId(nextAgentId);
    setDefaultModelId("");
    setCustomModelMode(false);

    setDefaultReasoningEffort("");
    setDefaultInferenceSpeed("");
  };

  // Cascade thinking effort and inference speed whenever Model changes
  const handleModelChange = (val: string) => {
    if (val === CUSTOM_MODEL_SENTINEL) {
      setCustomModelMode(true);
      if (models.some((m) => m.id === defaultModelId)) {
        setDefaultModelId("");
      }
      return;
    }
    setCustomModelMode(false);
    setDefaultModelId(val);

    const nextEffortProfile = builtin ? { efforts: models.find(m => m.id === val)?.supportedEfforts ?? [] } : getEffortsForModel(
      defaultAgentId,
      val || null,
      doctorItems,
      discoveredModels
    );
    if (
      nextEffortProfile.efforts.length === 0 ||
      (defaultReasoningEffort &&
        !nextEffortProfile.efforts.includes(defaultReasoningEffort))
    ) {
      setDefaultReasoningEffort("");
    }

    const nextSpeeds = getSpeedsForModel(
      defaultAgentId,
      val || null,
      doctorItems,
      discoveredModels
    );
    if (
      nextSpeeds.length === 0 ||
      (defaultInferenceSpeed && !nextSpeeds.includes(defaultInferenceSpeed))
    ) {
      setDefaultInferenceSpeed("");
    }
  };

  const modelOptions = useMemo<SelectOption[]>(() => {
    const opts: SelectOption[] = [
      { value: "", label: t("modelFollowAgent") },
      ...models.map((m) => ({
        value: m.id,
        label: m.displayName,
        badge: m.isDefault ? "Default" : undefined,
        description: m.contextWindow
          ? `${Math.round(m.contextWindow / 1000)}k ctx`
          : undefined,
      })),
    ];
    if (!builtin) {
      opts.push({ value: CUSTOM_MODEL_SENTINEL, label: t("customModelOption") });
    } else if (defaultModelId && !models.some((m) => m.id === defaultModelId)) {
      opts.push({
        value: defaultModelId, label: builtinModelName(llmConfig, defaultModelId) || t("ollieChoose"),
        badge: t("chatConfigUnlisted"), badgeTone: "warn",
      });
    }
    return opts;
  }, [models, t, builtin, defaultModelId, llmConfig]);

  const effortOptions = useMemo<SelectOption[]>(() => {
    const defaultHint = effortProfile.defaultEffort
      ? `${t("effortDefault")} · ${formatEffortLabel(effortProfile.defaultEffort, t)}`
      : t(builtin ? "ollieAuto" : "effortDefault");
    return [
      { value: "", label: defaultHint },
      ...efforts.map((ef) => ({
        value: ef,
        label: formatEffortLabel(ef, t),
        badge: ef === effortProfile.defaultEffort ? "Default" : undefined,
      })),
    ];
  }, [efforts, effortProfile.defaultEffort, t, builtin]);

  const speedOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: t("speedDefault") },
      ...speeds.map((sp) => ({
        value: sp,
        label: formatSpeedLabel(sp, t),
      })),
    ],
    [speeds, t]
  );

  const modeOptions = useMemo(() => executionModeOptions(t), [t]);

  const handlePickFolder = async () => {
    const picked = await cmd.pickDirectory(repoRootPath || undefined);
    if (!picked) return;
    setRepoRootPath(picked);
    if (!name.trim()) {
      const parts = picked.split(/[\\/]/).filter(Boolean);
      setName(parts[parts.length - 1] ?? "Project");
    }
  };

  const handleSave = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!name.trim() || (!existing && (!repoRootPath.trim() || !defaultAgentId))) return;
    setSaving(true);
    try {
      const ceiling = maxExecutionMode
        ? (maxExecutionMode as AgentExecutionMode)
        : null;
      const modelVal = defaultModelId.trim() || null;
      const effortVal =
        efforts.includes(defaultReasoningEffort.trim()) && defaultReasoningEffort.trim()
          ? defaultReasoningEffort.trim()
          : null;
      const speedVal =
        speeds.length > 0 &&
        defaultInferenceSpeed.trim() &&
        speeds.includes(defaultInferenceSpeed.trim())
          ? defaultInferenceSpeed.trim()
          : null;

      if (existing) {
        await storeActions.updateProject({
          projectId: existing.projectId,
          name: name.trim(),
          defaultAgentId,
          defaultModelId: modelVal,
          defaultReasoningEffort: effortVal,
          defaultInferenceSpeed: speedVal,
          defaultExecutionMode,
          maxExecutionMode: ceiling,
          worktreePolicy,
          systemPrompt: systemPrompt.trim() || null,
        });
      } else {
        const created = await storeActions.createProject({
          name: name.trim(),
          repoRootPath: repoRootPath.trim(),
          defaultAgentId,
          defaultModelId: modelVal,
          defaultReasoningEffort: effortVal,
          defaultInferenceSpeed: speedVal,
          defaultExecutionMode,
          maxExecutionMode: ceiling,
          worktreePolicy,
          systemPrompt: systemPrompt.trim() || null,
        });
        if (created) {
          const move = pendingMove;
          if (move && move.threadIds.length > 0) {
            try {
              await storeActions.moveThreads(
                move.threadIds,
                created.projectId,
                move.keepWorkspaces
              );
            } finally {
              storeActions.closeModal();
            }
          } else {
            storeActions.startDraftThread(created.projectId);
            storeActions.closeModal();
          }
          return;
        }
      }
      storeActions.closeModal();
    } finally {
      setSaving(false);
    }
  };

  if (ssh.dialog) return ssh.dialog;
  if (existing && confirmDelete) {
    return <DeleteProjectModal project={existing} onCancel={() => setConfirmDelete(false)} />;
  }

  const selectModelValue = builtin ? defaultModelId : customModelMode
    ? CUSTOM_MODEL_SENTINEL
    : models.some((m) => m.id === defaultModelId) || defaultModelId === ""
      ? defaultModelId
      : CUSTOM_MODEL_SENTINEL;

  return (
    <ModalShell
      className={existing ? undefined : "project-create"}
      toolbar={!existing && ssh.toolbar}
      title={
        <>
          <FolderGit2 size={16} />
          <span>{existing ? t("editProject") : t("createProject")}</span>
        </>
      }
      onClose={() => storeActions.closeModal()}
      footer={remote ? ssh.footer : (
        <>
          <div>
            {existing && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 size={13} />
                <span>{t("deleteProject")}</span>
              </button>
            )}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn"
              onClick={() => storeActions.closeModal()}
            >
              {t("cancel")}
            </button>
            <button
              type="submit"
              form={formId}
              className="btn btn-primary"
              disabled={
                saving ||
                !name.trim() ||
                (!existing &&
                  (!repoRootPath.trim() || detectingAgents || !defaultAgentId))
              }
            >
              {t("saveChanges")}
            </button>
          </div>
        </>
      )}
    >
      <form id={formId} className="project-fields" hidden={remote} onSubmit={(e) => void handleSave(e)}>
        {!existing && pendingMove && pendingMove.threadIds.length > 0 && (
          <div className="move-pending-banner">
            <span>
              {t("movePendingProjectBanner", {
                count: pendingMove.threadIds.length,
              })}
            </span>
          </div>
        )}
        <div className="field-group">
          <label className="field-label">{t("repoPath")}</label>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="input mono"
              value={repoRootPath}
              onChange={(e) => setRepoRootPath(e.target.value)}
              disabled={!!existing}
              placeholder="/path/to/repository"
              required
            />
            {!existing && (
              <button
                type="button"
                className="btn"
                onClick={() => void handlePickFolder()}
              >
                <FolderOpen size={14} />
                <span>{t("browseFolder")}</span>
              </button>
            )}
          </div>
        </div>

        <div className="field-group">
          <label className="field-label">{t("projectName")}</label>
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="my-project"
            required
          />
        </div>

        {/* Cascading Agent + Model */}
        <div className="form-grid-2">
          <div className="field-group">
            <label className="field-label">{t("defaultAgent")}</label>
            <Select
              value={defaultAgentId}
              onChange={handleAgentChange}
              loading={detectingAgents}
              disabled={detectingAgents || (noInstalledAgents && !existing)}
              placeholder={
                detectingAgents
                  ? t("detectingAgents")
                  : noInstalledAgents
                    ? t("noInstalledAgents")
                    : undefined
              }
              options={agentOptions}
              footer={(close) => (
                <button
                  type="button"
                  className="ui-select-footer-btn"
                  onClick={() => {
                    close();
                    openAgentsManager();
                  }}
                >
                  <span>{t("manageAgentsLink")}</span>
                  <ArrowRight size={12} />
                </button>
              )}
            />
          </div>

          <div className="field-group">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <label className="field-label" style={{ marginBottom: 0 }}>{t("defaultModel")}</label>
              {!builtin && <button
                type="button"
                className="btn btn-ghost btn-xs"
                disabled={isLoadingModels || !selectedAgentInstalled}
                title={t("refreshModels")}
                onClick={() => void storeActions.refreshAgentModels(defaultAgentId, true)}
                style={{ padding: "1px 6px", height: 20, fontSize: 11 }}
              >
                <RefreshCw size={11} className={isLoadingModels ? "spin" : ""} />
                <span>{isLoadingModels ? t("checking") : t("refreshModels")}</span>
              </button>}
            </div>
            <Select
              prefix={<Cpu size={13} />}
              value={selectModelValue}
              onChange={handleModelChange}
              disabled={!defaultAgentId || detectingAgents}
              options={modelOptions}
              menuMinWidth={240}
            />
          </div>
        </div>

        {noInstalledAgents ? (
          <div className="agent-inline-alert danger">
            <div className="agent-inline-alert-body">
              <AlertTriangle size={14} />
              <span>{t("noInstalledAgentsHint")}</span>
            </div>
            <button
              type="button"
              className="btn btn-xs"
              onClick={openAgentsManager}
              style={{ flexShrink: 0 }}
            >
              <span>{t("openAgentsManager")}</span>
              <ArrowRight size={11} />
            </button>
          </div>
        ) : selectedAgentUnavailable ? (
          <div className="agent-inline-alert warn">
            <div className="agent-inline-alert-body">
              <AlertTriangle size={14} />
              <span>{t("savedAgentMissingHint")}</span>
            </div>
            <button
              type="button"
              className="btn btn-xs"
              onClick={openAgentsManager}
              style={{ flexShrink: 0 }}
            >
              <span>{t("openAgentsManager")}</span>
              <ArrowRight size={11} />
            </button>
          </div>
        ) : null}

        {!builtin && customModelMode && (
          <div className="field-group">
            <input
              className="input mono"
              value={defaultModelId}
              onChange={(e) => setDefaultModelId(e.target.value)}
              placeholder={t("customModelPlaceholder")}
              autoFocus
            />
          </div>
        )}

        {/* Cascading Thinking Effort (+ Inference Speed only when supported by the selected Agent & Model) */}
        {(efforts.length > 0 || speeds.length > 0) && (
          <div
            className={
              efforts.length > 0 && speeds.length > 0
                ? "form-grid-2"
                : "field-group"
            }
          >
            {efforts.length > 0 && (
              <div className="field-group">
                <label className="field-label">{t("defaultEffort")}</label>
                <Select
                  prefix={<Gauge size={13} />}
                  value={defaultReasoningEffort}
                  onChange={setDefaultReasoningEffort}
                  options={effortOptions}
                />
              </div>
            )}

            {speeds.length > 0 && (
              <div className="field-group">
                <label className="field-label">{t("defaultSpeed")}</label>
                <Select
                  prefix={<Zap size={13} />}
                  value={speeds.includes(defaultInferenceSpeed) ? defaultInferenceSpeed : ""}
                  onChange={setDefaultInferenceSpeed}
                  options={speedOptions}
                />
              </div>
            )}
          </div>
        )}

        <div className="form-grid-2">
          <div className="field-group">
            <label className="field-label">{t("defaultExecutionMode")}</label>
            <Select
              value={defaultExecutionMode}
              onChange={(v) => setDefaultExecutionMode(v as AgentExecutionMode)}
              menuMinWidth={324}
              options={modeOptions}
            />
          </div>

          <div className="field-group">
            <label className="field-label">{t("maxExecutionMode")}</label>
            <Select
              value={maxExecutionMode}
              onChange={setMaxExecutionMode}
              menuMinWidth={324}
              options={[
                { value: "", label: t("noCeiling") },
                ...modeOptions,
              ]}
            />
          </div>
        </div>

        <div className="field-group">
          <label className="field-label">{t("worktreePolicy")}</label>
          <Select
            value={worktreePolicy}
            onChange={(v) => setWorktreePolicy(v as WorktreePolicy)}
            options={[
              { value: "isolated_worktree", label: t("worktreeIsolated") },
              { value: "shared_in_place", label: t("worktreeInPlace") },
            ]}
          />
        </div>

        <div className="field-group">
          <label className="field-label">{t("systemPrompt")}</label>
          <textarea
            className="textarea"
            rows={3}
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            placeholder="Optional instructions prepended to every turn in this project…"
          />
        </div>
      </form>
      {!existing && <div className="project-fields" hidden={!remote}>{ssh.fields}</div>}
    </ModalShell>
  );
}
