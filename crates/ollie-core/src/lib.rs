//! Core domain types, errors, cross-platform paths, dual-mode context compaction,
//! and BYOS account selection for Ollie Desktop.

pub mod attachments;
pub mod byos;
pub mod context;
pub mod error;
pub mod ipc;
pub mod llm;
pub mod paths;
pub mod prototypes;
pub mod tools;
pub mod trajectory;
pub mod types;
pub mod usage;

pub use byos::*;
pub use context::*;
pub use error::*;
pub use ipc::*;
pub use llm::*;
pub use paths::*;
pub use prototypes::*;
pub use tools::*;
pub use trajectory::*;
pub use types::*;
pub use usage::*;

use chrono::{SecondsFormat, Utc};
use uuid::Uuid;

/// Current UTC timestamp formatted as RFC3339 with millisecond precision.
pub fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Generate a prefixed unique identifier using UUID v4 (e.g. `proj_<hex>`).
pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", Uuid::new_v4().simple())
}
