//! Modular Tauri v2 IPC command handlers matching `src/ipc/commands.ts` & `docs/ipc-contract.md`.

pub mod accounts;
pub mod activity;
pub mod agents;
pub mod approvals;
pub mod bootstrap;
pub mod computer;
pub mod files;
pub mod llm;
pub mod native;
pub mod projects;
pub mod prototypes;
pub mod remote_control;
pub mod tasks;
pub mod terminal;
pub mod threads;
pub mod workspace;

use ollie_core::IpcError;
use ollie_core::OllieError;

pub(crate) fn err_to_ipc(err: OllieError) -> IpcError {
    err.into()
}

// A process cannot start between checking whether a checkout is idle and
// removing its files or thread. Unrelated launches share the read lock.
pub(crate) static WORKBENCH_LIFECYCLE: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

pub(crate) fn ensure_workbench_idle(
    terminal: &terminal::TerminalState,
    tasks: &tasks::TaskRunner,
    project_id: Option<&str>,
    thread_id: Option<&str>,
) -> Result<(), IpcError> {
    if terminal.busy(project_id, thread_id) || tasks.busy(project_id, thread_id) {
        return Err(IpcError::invalid_input("请先关闭工作台中的终端并停止运行中的任务。 / Close active terminals and stop workbench tasks before deleting."));
    }
    Ok(())
}
