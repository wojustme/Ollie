import { useEffect, useMemo, useState } from "react";
import { useI18n } from "../../i18n";
import { isTauriRuntime, previewLandWorktree } from "../../ipc/commands";
import { storeActions } from "../../ipc/store";
import type { LandingPreview } from "../../ipc/types";
import {
  active, checkLabel, checkRun, kindLabel, matchesSelection, projectChecks, statusLabel,
  type ProjectCheck, type WorkbenchTask,
} from "../../workbench/model";
import { useCommandSettings } from "../../workbench/projectChecks";
import { startTask, stopTask, useTasks } from "../../workbench/tasks";

type Props = {
  projectId: string;
  threadId: string;
  preview: LandingPreview;
  checked: Set<string>;
  busy: boolean;
  onClose: () => void;
  onStale: (error: string) => void;
};

export function LandingChecks({ projectId, threadId, preview, checked, busy, onClose, onStale }: Props) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const scope = { projectId, threadId };
  const { tasks, loaded, error } = useTasks(scope, false);
  const { saved, tests, detected, discovering, error: discoveryError } = useCommandSettings(scope);
  const checks = useMemo(() => projectChecks({ ...detected, ...saved }, tests), [detected, saved, tests]);
  const { targetBranch, revision, diff } = preview;
  const selection = useMemo(() => ({
    targetBranch, revision, fileCount: checked.size,
    selectedIndices: diff.files.flatMap((file, index) => checked.has(file.path) ? [index] : []),
  }), [targetBranch, revision, diff, checked]);
  const [confirm, setConfirm] = useState<{ check: ProjectCheck; selection: typeof selection }>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const [verified, setVerified] = useState("");
  const native = isTauriRuntime();

  // A result can finish after an external commit. Check the current preview
  // before displaying a verified result and again when returning to Ollie.
  const completed = tasks.find((task) => task.landing?.revision === revision && !active(task))?.taskId;
  useEffect(() => {
    if (!completed) return;
    let generation = 0;
    const verify = async () => {
      const current = ++generation;
      setVerified("");
      try {
        const fresh = await previewLandWorktree(threadId, targetBranch);
        if (current !== generation) return;
        if (fresh.revision === revision) setVerified(completed);
        else onStale(zh ? "目标分支或工作树已变化，请刷新预览。" : "The target or worktree changed. Refresh the preview.");
      } catch (e) { if (current === generation) onStale(String(e)); }
    };
    void verify();
    window.addEventListener("focus", verify);
    return () => { generation++; window.removeEventListener("focus", verify); };
  }, [completed, revision, targetBranch, threadId, onStale, zh]);

  const review = confirm?.selection === selection && checks.includes(confirm.check) ? confirm.check : undefined;
  const occupied = (check: ProjectCheck) => tasks.find((task) => task.kind === check.kind && active(task));
  const disabled = !native || busy || pending || !loaded || !!error;
  async function run(check: ProjectCheck, stop?: WorkbenchTask) {
    if (pending || busy) return;
    setConfirm(undefined);
    setFailure("");
    setPending(true);
    try {
      if (stop) await stopTask(scope, stop.taskId);
      else if (review === check && checked.size && !disabled && !occupied(check)) {
        await startTask(scope, check.kind, check.command, "", check.name, {
          targetBranch, revision, selectedPaths: [...checked], commitMessage: null,
        });
      }
    } catch (e) { setFailure(String(e)); }
    finally { setPending(false); }
  }

  return (
    <div className="landing-checks">
      <div className="landing-actions">
        <strong>{zh ? "合并前检查" : "Pre-merge checks"}</strong>
        <small>{!native ? (zh ? "请在桌面端运行" : "Desktop app required") :
          !checked.size ? (zh ? "先选择要合并的文件" : "Select files to verify") :
          zh ? "在临时目录验证所选文件的合并结果" : "Verify the selected merge in a temporary directory"}</small>
        <button type="button" className="btn btn-xs" disabled={busy || pending}
          onClick={() => { onClose(); storeActions.openWorkbench("checks"); }}>
          {zh ? "管理测试与日志" : "Tests and logs"}
        </button>
      </div>
      <div className="landing-check-list">
        {!checks.length && (discovering ? "…" :
          (zh ? "在测试中心保存项目命令后即可验证。" : "Save a project command in Checks to start."))}
        {checks.map((check) => {
          const task = checkRun(tasks, check.kind, check.name, true);
          const running = task && active(task);
          const matches = task && matchesSelection(task, check, selection);
          const current = task && matches && (running || verified === completed);
          const label = check.name ?? kindLabel(check.kind, zh);
          const workspace = checkRun(tasks, check.kind, check.name);
          const full = checked.size === diff.files.length;
          const result = error || !loaded ? "…" :
            task && current ? checkLabel(task, task.revision, zh) :
            task && matches ? "…" :
            task && running ? (zh ? "其他选择运行中" : "Other selection running") :
            task ? (zh ? "需重新验证" : "Out of date") :
            workspace && workspace.command === check.command && full ?
              (zh ? "工作区 · " : "Workspace · ") + checkLabel(workspace, diff.headRef, zh) :
            (zh ? "未验证" : "Unchecked");
          return (
            <div className="landing-check" key={check.kind + "/" + (check.name ?? "")}>
              <bdi title={label}>{label}</bdi>
              <bdi className="mono" dir="ltr" title={check.command}>{check.command}</bdi>
              <span role="status" data-result={current && task.revision && !error ? task.status : undefined}>
                {result}
              </span>
              <button type="button" className="btn btn-xs"
                disabled={disabled || (running ? task.status === "stopping" : !checked.size || !!occupied(check))}
                onClick={() => {
                  if (running) void run(check, task);
                  else { setFailure(""); setConfirm({ check, selection }); }
                }}>
                {running ? (task.status === "stopping" ? statusLabel(task.status, zh) : zh ? "停止" : "Stop") :
                  (zh ? "验证" : "Verify")}
              </button>
            </div>
          );
        })}
      </div>
      {review && (
        <div className="landing-confirm">
          <bdi className="mono" dir="ltr">{review.command}</bdi>
          {zh ? "在临时 Git 工作树中运行此命令？仅检出合并后的 Git 文件，未安装依赖。命令使用你的本机权限。" :
            "Run in a temporary Git checkout of the merge? Dependencies are not installed. This command runs with your local permissions."}
          <div className="landing-actions">
            <strong>{targetBranch} · {checked.size} {zh ? "个文件" : "files"}</strong>
            <button type="button" className="btn btn-xs" onClick={() => setConfirm(undefined)}>
              {zh ? "取消" : "Cancel"}
            </button>
            <button type="button" className="btn btn-xs btn-primary" disabled={disabled || !!occupied(review)}
              onClick={() => void run(review)}>{zh ? "确认运行" : "Confirm run"}</button>
          </div>
        </div>
      )}
      {pending && <small role="status">{zh ? "正在处理检查任务…" : "Preparing check…"}</small>}
      {(error || failure || discoveryError) && <div role="alert" className="landing-error">
        {error || failure || discoveryError}
      </div>}
    </div>
  );
}
