//! Embedded SQLite WAL storage engine for Ollie Desktop.

pub mod schema;
pub mod store;

pub use schema::{apply_pragmas, run_migrations};
pub use store::{
    sanitize_fts_query, MoveThreadAgentOverride, OllieStore, SessionBinding, ThreadRuntimeUpdate,
    TurnCommit,
};
