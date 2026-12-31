//! Non-sensitive, provider-reported counters for built-in agent turns.
use serde::{Deserialize, Serialize};

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanWindow {
    pub remaining_percent: f64,
    pub reset_at: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSnapshot {
    pub observed_at: String,
    pub primary: Option<PlanWindow>,
    pub secondary: Option<PlanWindow>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BuiltinMeter {
    /// A fork copies this ID so the same model requests only count once.
    pub id: String,
    pub requests: u32,
    pub retries: u32,
    pub metered_requests: u32,
    pub priced_requests: u32,
    pub rate_limited: bool,
    pub retry_after: Option<String>,
    pub plan: Option<PlanSnapshot>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub provider: String,
    pub model: String,
    pub turns: u64,
    pub reported_turns: u64,
    pub failed_turns: u64,
    pub measured_turns: u64,
    pub requests: u64,
    pub retries: u64,
    pub duration_ms: u64,
    pub input: u64,
    pub cached: u64,
    pub output: u64,
    pub priced_turns: u64,
    pub cost_usd: Option<f64>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinUsage {
    pub models: Vec<ModelUsage>,
    pub plan: Option<PlanSnapshot>,
}
