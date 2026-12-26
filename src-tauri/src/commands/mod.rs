//! Modular Tauri v2 IPC command handlers matching `src/ipc/commands.ts` & `docs/ipc-contract.md`.

pub mod accounts;
pub mod agents;
pub mod approvals;
pub mod bootstrap;
pub mod computer;
pub mod native;
pub mod projects;
pub mod threads;
pub mod workspace;

use ollie_core::OllieError;

pub(crate) fn err_to_string(err: OllieError) -> String {
    err.to_string()
}
