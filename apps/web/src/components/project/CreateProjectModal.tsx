/**
 * @file 本地仓库浏览与绑定项目弹窗（内置竞态安全目录浏览器）。
 *
 * 架构与防坑要点：
 * 1. **纯 HTTP 代理浏览**：Web 端严格不接触宿主机文件系统，全部目录枚举经 `GET /api/fs/directories`
 *    由 `ollied` 返回（桌面端若注入 `onPickNativeDirectory` 则同时提供系统 Finder 原生选择器）；
 * 2. **请求序号竞态防护（`requestIdRef`）**：连续双击目录、快速切换快捷入口或关闭弹窗时，
 *    递增 `requestIdRef.current`，丢弃所有过期响应，杜绝慢请求覆写新目录列表；
 * 3. **手动路径定位校验（`unlocatedPath`）**：用户手改路径框后必须先回车 / 点击 Go 确认路径真实存在，
 *    未定位前禁用 Create Project 按钮，防止提交不存在的目录路径；
 * 4. **自动命名追踪（`nameManuallyEditedRef`）**：在用户未手动改名之前，选中子目录或切换目录会自动用目录名同步项目名；
 * 5. **弹窗层级协作**：经 Portal 挂载在 `z-index: 60`，Escape 键显式避让内层 `UiSelect`（`z-index: 120`），关闭时还原打开前焦点。
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import { AgentAvatar } from "../primitives/AgentAvatar.tsx";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  FolderGitIcon,
  FolderIcon,
  FolderOpenIcon,
  HomeIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "../icons/Icons.tsx";
import { UiSelect, type UiSelectOption } from "../primitives/UiSelect.tsx";
import { useI18n } from "../../i18n/index.tsx";

/** 创建项目弹窗内部使用的工作区策略字面量（由外层映射至 `@ollie/contracts` `WorktreePolicy`） */
export type ProjectWorktreePolicy = "isolated_worktree" | "shared_workspace";

export interface FsDirectoryShortcut {
  readonly label: string;
  readonly path: string;
}

export interface FsDirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly isGitRepo: boolean;
  readonly hasChildren?: boolean;
}

export interface FsDirectoryListing {
  readonly currentPath: string;
  readonly parentPath: string | null;
  readonly homePath: string;
  readonly shortcuts: FsDirectoryShortcut[];
  readonly entries: FsDirectoryEntry[];
}

export interface CreateProjectAgentOption {
  id: string;
  displayName: string;
  installed: boolean;
}

export interface CreateProjectSubmission {
  repoRootPath: string;
  name: string;
  defaultAgent: string;
  worktreePolicy: ProjectWorktreePolicy;
}

export interface CreateProjectModalProps {
  open: boolean;
  httpBaseUrl?: string;
  authToken?: string | null;
  agents: readonly CreateProjectAgentOption[];
  defaultAgent?: string;
  initialPath?: string;
  submitting?: boolean;
  /** Desktop 端可选注入的原生系统目录选择桥接函数 */
  onPickNativeDirectory?: () => Promise<string | null>;
  onClose(): void;
  onSubmit(payload: CreateProjectSubmission): Promise<void> | void;
}

/** 提取路径末段作为默认项目名 */
function pathBasename(rawPath: string): string {
  const parts = rawPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/** 绑定本地代码仓库的新建项目弹窗 */
export function CreateProjectModal({
  open,
  httpBaseUrl = "",
  authToken = null,
  agents,
  defaultAgent = "codex",
  initialPath,
  submitting = false,
  onPickNativeDirectory,
  onClose,
  onSubmit,
}: CreateProjectModalProps) {
  const { t } = useI18n();
  const headingId = useId();
  const [listing, setListing] = useState<FsDirectoryListing | null>(null);
  const [manualPath, setManualPath] = useState(initialPath ?? "");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [filterText, setFilterText] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [projectName, setProjectName] = useState("");
  const [selectedAgent, setSelectedAgent] = useState(defaultAgent);
  const [worktreePolicy, setWorktreePolicy] =
    useState<ProjectWorktreePolicy>("isolated_worktree");
  const [submitError, setSubmitError] = useState<string | null>(null);

  /** 单调递增请求序号，用于丢弃乱序返回的旧目录响应 */
  const requestIdRef = useRef(0);
  const lastTargetRef = useRef<string | undefined>(initialPath);
  const nameManuallyEditedRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const modalRef = useRef<HTMLElement | null>(null);

  /** 竞态安全地拉取指定路径的子目录列表 */
  const fetchDirectories = useCallback(
    async (targetPath: string | undefined, hidden: boolean) => {
      const reqId = ++requestIdRef.current;
      lastTargetRef.current = targetPath;
      setLoading(true);
      setError(null);
      setSelectedPath(null);

      try {
        const params = new URLSearchParams();
        if (targetPath && targetPath.trim()) {
          params.set("path", targetPath.trim());
        }
        if (hidden) {
          params.set("showHidden", "1");
        }
        const query = params.toString();
        const base = httpBaseUrl.replace(/\/$/, "");
        const url = `${base}/api/fs/directories${query ? `?${query}` : ""}`;
        const headers: Record<string, string> = {};
        if (authToken) {
          headers.Authorization = `Bearer ${authToken}`;
        }

        const res = await fetch(url, { headers });
        const payload = (await res.json()) as
          | FsDirectoryListing
          | { error?: string };

        // 若期间已发起更新的目录请求或弹窗已关闭，直接丢弃本次响应
        if (reqId !== requestIdRef.current) return;

        if (!res.ok) {
          const msg =
            "error" in payload && payload.error
              ? payload.error
              : t("projectCreate.errListDir", { status: res.status });
          setError(msg);
          return;
        }

        const nextListing = payload as FsDirectoryListing;
        setListing(nextListing);
        setManualPath(nextListing.currentPath);
        if (!nameManuallyEditedRef.current) {
          setProjectName(pathBasename(nextListing.currentPath));
        }
      } catch (err) {
        if (reqId !== requestIdRef.current) return;
        setError(err instanceof Error ? err.message : t("projectCreate.errBrowse"));
      } finally {
        if (reqId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [authToken, httpBaseUrl, t],
  );

  // 打开生命周期：重置表单并加载初始目录；关闭时使在途请求失效并恢复之前焦点
  useEffect(() => {
    if (!open) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    nameManuallyEditedRef.current = false;
    setFilterText("");
    setSubmitError(null);
    setSelectedAgent(defaultAgent);
    setWorktreePolicy("isolated_worktree");
    setManualPath(initialPath ?? "");
    setProjectName(initialPath ? pathBasename(initialPath) : "");

    void fetchDirectories(initialPath?.trim() || undefined, showHidden);

    return () => {
      requestIdRef.current += 1;
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus({ preventScroll: true }));
      }
    };
    // 仅在弹窗开关 / 初始路径 / 默认 Agent 变化时重置；showHidden 由专用切换事件处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPath, defaultAgent]);

  // Escape 关闭弹窗（若内层 UiSelect 下拉已展开则先让权）
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[data-ui-select-menu="true"]')) return;
      event.preventDefault();
      if (!submitting) onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose, open, submitting]);

  const chosenPath = selectedPath ?? listing?.currentPath ?? "";

  const filteredEntries = useMemo(() => {
    const entries = listing?.entries ?? [];
    const needle = filterText.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter((entry) => entry.name.toLowerCase().includes(needle));
  }, [filterText, listing?.entries]);

  const worktreeOptions = useMemo<UiSelectOption[]>(
    () => [
      {
        value: "isolated_worktree",
        label: t("projectCreate.wtIsolated"),
        description: t("projectCreate.wtIsolatedDesc"),
      },
      {
        value: "shared_workspace",
        label: t("projectCreate.wtShared"),
        description: t("projectCreate.wtSharedDesc"),
      },
    ],
    [t],
  );

  const agentOptions = useMemo<UiSelectOption[]>(
    () =>
      agents.map((agent) => ({
        value: agent.id,
        label: agent.displayName,
        prefix: <AgentAvatar agentId={agent.id} size="xs" />,
        badge: {
          label: agent.installed ? t("common.ready") : t("common.missing"),
          tone: agent.installed ? "success" : "muted",
        },
      })),
    [agents, t],
  );

  const handleToggleHidden = () => {
    const next = !showHidden;
    setShowHidden(next);
    void fetchDirectories(listing?.currentPath ?? lastTargetRef.current, next);
  };

  const handleManualSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const trimmed = manualPath.trim();
    if (!trimmed) return;
    void fetchDirectories(trimmed, showHidden);
  };

  const handleSelectEntry = (entry: FsDirectoryEntry) => {
    setSelectedPath(entry.path);
    setError(null);
    if (!nameManuallyEditedRef.current) {
      setProjectName(entry.name);
    }
  };

  const handleNavigateInto = (targetPath: string) => {
    setFilterText("");
    void fetchDirectories(targetPath, showHidden);
  };

  const handleNativePick = async () => {
    if (!onPickNativeDirectory) return;
    try {
      const picked = await onPickNativeDirectory();
      if (!picked) return;
      setFilterText("");
      if (!nameManuallyEditedRef.current) {
        setProjectName(pathBasename(picked));
      }
      void fetchDirectories(picked, showHidden);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("projectCreate.errNativePick"));
    }
  };

  /** 用户手动编辑了路径框但尚未触发 Go 跳转时，禁止直接创建 */
  const unlocatedPath =
    Boolean(listing) &&
    manualPath.trim().length > 0 &&
    manualPath.trim() !== listing?.currentPath;

  const canCreate =
    Boolean(chosenPath) && !loading && !submitting && !error && !unlocatedPath;

  const handleCreate = async () => {
    if (!canCreate) return;
    setSubmitError(null);
    const finalName = projectName.trim() || pathBasename(chosenPath) || "Project";
    try {
      await onSubmit({
        repoRootPath: chosenPath,
        name: finalName,
        defaultAgent: selectedAgent,
        worktreePolicy,
      });
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : t("projectCreate.errCreate"));
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <section
        ref={modalRef}
        className="project-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
      >
        <header className="directory-dialog-heading">
          <div>
            <span className="directory-dialog-eyebrow">{t("projectCreate.eyebrow")}</span>
            <h2 id={headingId}>{t("projectCreate.title")}</h2>
          </div>
          <button
            type="button"
            className="directory-dialog-close"
            aria-label={t("projectCreate.close")}
            disabled={submitting}
            onClick={onClose}
          >
            <XIcon size={17} />
          </button>
        </header>

        <div className="project-modal-body">
          {/* 快捷目录胶囊 + 可选桌面原生 Finder 选择器 */}
          <div className="directory-shortcuts-bar">
            <div className="directory-shortcuts-list" role="navigation" aria-label={t("projectCreate.quickFolders")}>
              {(listing?.shortcuts ?? []).map((shortcut) => {
                const isActive = listing?.currentPath === shortcut.path;
                const isHome = shortcut.path === listing?.homePath || shortcut.label === "Home";
                return (
                  <button
                    key={shortcut.path}
                    type="button"
                    className={`directory-shortcut-pill${isActive ? " active" : ""}`}
                    onClick={() => handleNavigateInto(shortcut.path)}
                    title={shortcut.path}
                  >
                    {isHome ? <HomeIcon size={13} /> : <FolderIcon size={13} />}
                    <span>{shortcut.label}</span>
                  </button>
                );
              })}
            </div>

            {onPickNativeDirectory && (
              <button
                type="button"
                className="btn btn-secondary directory-native-btn"
                disabled={submitting}
                onClick={() => void handleNativePick()}
              >
                <FolderOpenIcon size={14} />
                <span>{t("projectCreate.systemFinder")}</span>
              </button>
            )}
          </div>

          {/* 上级目录按钮 + 手动路径输入框 */}
          <form className="directory-path-bar" onSubmit={handleManualSubmit}>
            <button
              type="button"
              className="btn btn-secondary directory-up-btn"
              disabled={loading || !listing?.parentPath}
              onClick={() => {
                if (listing?.parentPath) {
                  handleNavigateInto(listing.parentPath);
                }
              }}
              title={t("projectCreate.upTitle")}
              aria-label={t("projectCreate.upTitle")}
            >
              <ArrowUpIcon size={14} />
              <span>{t("projectCreate.up")}</span>
            </button>

            <input
              type="text"
              className="directory-path-input"
              aria-label={t("projectCreate.pathAria")}
              value={manualPath}
              autoComplete="off"
              spellCheck={false}
              placeholder={t("projectCreate.pathPlaceholder")}
              onChange={(event) => {
                setManualPath(event.target.value);
                setSelectedPath(null);
              }}
            />

            <button
              type="submit"
              className="btn btn-secondary directory-go-btn"
              disabled={!manualPath.trim() || loading}
            >
              {t("projectCreate.go")}
            </button>
          </form>

          {/* 当前目录子项筛选 + 隐藏目录开关 + 刷新 */}
          <div className="directory-filter-bar">
            <div className="directory-filter-input-wrap">
              <SearchIcon size={14} className="directory-filter-icon" />
              <input
                type="text"
                className="directory-filter-input"
                aria-label={t("projectCreate.filterAria")}
                placeholder={t("projectCreate.filterPlaceholder")}
                value={filterText}
                onChange={(event) => setFilterText(event.target.value)}
              />
              {filterText && (
                <button
                  type="button"
                  className="directory-filter-clear"
                  aria-label={t("projectCreate.clearFilter")}
                  onClick={() => setFilterText("")}
                >
                  <XIcon size={13} />
                </button>
              )}
            </div>

            <label className="directory-hidden-toggle">
              <input
                type="checkbox"
                checked={showHidden}
                onChange={handleToggleHidden}
              />
              <span>{t("projectCreate.showHidden")}</span>
            </label>

            <button
              type="button"
              className="btn btn-ghost directory-refresh-btn"
              disabled={loading}
              title={t("projectCreate.refreshTitle")}
              aria-label={t("projectCreate.refreshTitle")}
              onClick={() =>
                void fetchDirectories(listing?.currentPath ?? lastTargetRef.current, showHidden)
              }
            >
              <RefreshCwIcon size={14} className={loading ? "is-spinning" : undefined} />
            </button>
          </div>

          {error && (
            <div className="directory-error" role="alert">
              <span>{error}</span>
              <button
                type="button"
                disabled={loading}
                onClick={() => void fetchDirectories(lastTargetRef.current, showHidden)}
              >
                {t("common.retry")}
              </button>
            </div>
          )}

          {unlocatedPath && !error && !loading && (
            <p className="directory-locate-hint">
              {t("projectCreate.unlocatedHint")}
            </p>
          )}

          {/* 子目录列表（单击选中、双击或点击右箭头进入） */}
          <div
            className="directory-list"
            role="list"
            aria-label={t("projectCreate.filterAria")}
            aria-busy={loading}
          >
            {loading && !listing ? (
              <div className="directory-empty" role="status">
                <FolderOpenIcon size={28} />
                <strong>{t("projectCreate.loading")}</strong>
              </div>
            ) : filteredEntries.length > 0 ? (
              filteredEntries.map((entry) => {
                const isSelected = selectedPath === entry.path;
                return (
                  <div
                    key={entry.path}
                    role="listitem"
                    className={`directory-entry${isSelected ? " selected" : ""}`}
                  >
                    <button
                      type="button"
                      className="directory-entry-select"
                      aria-pressed={isSelected}
                      onClick={() => handleSelectEntry(entry)}
                      onDoubleClick={() => handleNavigateInto(entry.path)}
                    >
                      {entry.isGitRepo ? (
                        <FolderGitIcon size={16} className="directory-entry-icon is-git" />
                      ) : (
                        <FolderIcon size={16} className="directory-entry-icon" />
                      )}
                      <span className="directory-entry-name" title={entry.name}>
                        {entry.name}
                      </span>
                      {entry.isGitRepo && (
                        <span className="directory-git-badge">Git</span>
                      )}
                      {isSelected && (
                        <CheckIcon size={15} className="directory-entry-check" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="directory-entry-open"
                      aria-label={t("projectCreate.openFolder", { name: entry.name })}
                      title={t("projectCreate.openFolder", { name: entry.name })}
                      onClick={() => handleNavigateInto(entry.path)}
                    >
                      <ChevronRightIcon size={15} />
                    </button>
                  </div>
                );
              })
            ) : (
              <div className="directory-empty">
                <FolderOpenIcon size={28} />
                <strong>
                  {filterText.trim()
                    ? t("projectCreate.noMatching")
                    : t("projectCreate.noSubfolders")}
                </strong>
                <span>
                  {filterText.trim()
                    ? t("projectCreate.clearFilterHint")
                    : t("projectCreate.bindDirectlyHint")}
                </span>
              </div>
            )}
          </div>

          {/* 项目基础元数据配置条 */}
          <div className="project-modal-config">
            <label className="project-config-field project-config-name">
              <span className="project-config-label">{t("projectCreate.projectName")}</span>
              <input
                type="text"
                className="project-config-input"
                value={projectName}
                placeholder={t("projectCreate.namePlaceholder")}
                disabled={submitting}
                onChange={(event) => {
                  const val = event.target.value;
                  nameManuallyEditedRef.current = val.trim().length > 0;
                  setProjectName(val);
                }}
              />
            </label>

            <div className="project-config-field">
              <span className="project-config-label">{t("projectCreate.defaultAgent")}</span>
              <UiSelect
                label={t("projectCreate.defaultAgent")}
                value={selectedAgent}
                options={agentOptions}
                onValueChange={setSelectedAgent}
                disabled={submitting || agentOptions.length === 0}
                size="compact"
                side="top"
              />
            </div>

            <div className="project-config-field">
              <span className="project-config-label">{t("projectCreate.worktreePolicy")}</span>
              <UiSelect
                label={t("projectCreate.worktreePolicy")}
                value={worktreePolicy}
                options={worktreeOptions}
                onValueChange={(next) => {
                  if (next === "isolated_worktree" || next === "shared_workspace") {
                    setWorktreePolicy(next);
                  }
                }}
                disabled={submitting}
                size="compact"
                side="top"
              />
            </div>
          </div>

          {submitError && (
            <div className="directory-error" role="alert">
              <span>{submitError}</span>
            </div>
          )}
        </div>

        <footer className="directory-dialog-footer">
          <div className="directory-selection-summary" aria-live="polite">
            <span className="directory-selection-label">{t("projectCreate.selectedFolder")}</span>
            <code title={chosenPath || undefined}>
              {chosenPath || t("projectCreate.chooseDir")}
            </code>
          </div>
          <div className="directory-footer-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={submitting}
              onClick={onClose}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canCreate}
              onClick={() => void handleCreate()}
            >
              {submitting ? t("projectCreate.creating") : t("projectCreate.createBtn")}
            </button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
