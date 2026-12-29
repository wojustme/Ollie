//! The usage page projects counters from retained turns. Never read prompt,
//! answer, tool output or credentials to calculate these totals.
use super::*;
use ollie_core::{BuiltinMeter, BuiltinUsage, ModelUsage, CHATGPT_PROVIDER_ID};
use std::collections::BTreeMap;

impl OllieStore {
    pub fn builtin_usage(&self, days: u32) -> OllieResult<BuiltinUsage> {
        let config = self.llm_config()?;
        let active_plan = config.providers.iter().find(|p| {
            p.id == CHATGPT_PROVIDER_ID
                && p.connected
                && !p.version.is_empty()
                && config.chatgpt.accounts.iter().any(|a| {
                    Some(&a.id) == config.chatgpt.active_id.as_ref() && a.signed_in && a.sharing
                })
        });
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT t.model_id, t.usage_json, t.status='failed',
                    CAST(MAX(0, COALESCE(ROUND((julianday(t.completed_at)-julianday(t.started_at))*86400000),0)) AS INTEGER),
                    CASE WHEN json_valid(t.footprint_json)
                        THEN json_extract(t.footprint_json,'$.builtinMeter') END,
                    t.started_at >= h.created_at
             FROM turns t JOIN threads h ON h.thread_id=t.thread_id
             WHERE t.agent_id='ollie' AND t.status NOT IN ('running','pending')
             AND (?1=0 OR julianday(t.started_at) >= julianday('now') - ?1)"
        ).map_err(storage_err)?;
        let mut rows = stmt.query([days]).map_err(storage_err)?;
        let mut seen = HashSet::new();
        let mut report = BuiltinUsage::default();
        let mut models = BTreeMap::new();
        while let Some(row) = rows.next().map_err(storage_err)? {
            let model_key: Option<String> = row.get(0).map_err(storage_err)?;
            let Ok([provider, version, model]) =
                serde_json::from_str::<[String; 3]>(model_key.as_deref().unwrap_or_default())
            else {
                continue;
            };
            let meter = row
                .get::<_, Option<String>>(4)
                .map_err(storage_err)?
                .and_then(|json| serde_json::from_str::<BuiltinMeter>(&json).ok());
            let original = row.get::<_, bool>(5).map_err(storage_err)?;
            let include = meter
                .as_ref()
                .filter(|m| !m.id.is_empty())
                .map_or(original, |m| seen.insert(m.id.clone()));
            if !include {
                continue;
            }
            let usage = row
                .get::<_, Option<String>>(1)
                .map_err(storage_err)?
                .and_then(|json| serde_json::from_str::<TokenUsage>(&json).ok());
            let stats = models
                .entry((provider.clone(), model.clone()))
                .or_insert_with(|| ModelUsage {
                    provider,
                    model,
                    ..Default::default()
                });
            stats.turns += 1;
            stats.failed_turns += row.get::<_, u64>(2).map_err(storage_err)?;
            stats.duration_ms = stats
                .duration_ms
                .saturating_add(row.get(3).map_err(storage_err)?);
            if let Some(meter) = meter {
                stats.measured_turns += 1;
                stats.requests += u64::from(meter.requests);
                stats.retries += u64::from(meter.retries);
                if let Some(plan) = meter.plan {
                    if active_plan.is_some_and(|p| p.id == stats.provider && p.version == version)
                        && report
                            .plan
                            .as_ref()
                            .is_none_or(|old| old.observed_at < plan.observed_at)
                    {
                        report.plan = Some(plan);
                    }
                }
            }
            if let Some(usage) = usage {
                stats.reported_turns += 1;
                stats.input = stats.input.saturating_add(usage.input_tokens);
                stats.cached = stats
                    .cached
                    .saturating_add(usage.cache_read_tokens.min(usage.input_tokens));
                stats.output = stats.output.saturating_add(usage.output_tokens);
                if let Some(cost) = usage.total_cost_usd.filter(|v| v.is_finite() && *v >= 0.) {
                    stats.priced_turns += 1;
                    *stats.cost_usd.get_or_insert(0.) += cost;
                }
            }
        }
        report.models = models.into_values().collect();
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::sample_turn;
    use ollie_core::{ChatgptAccount, LlmConfig, PlanSnapshot, PlanWindow};

    #[test]
    fn totals_exclude_other_agents_and_copied_turns_and_restrict_plan_to_current_version() {
        let store = OllieStore::open_in_memory().unwrap();
        let id = store.create_thread(Default::default()).unwrap().thread_id;
        let mut config = LlmConfig::default();
        config.chatgpt.active_id = Some("active".into());
        config.chatgpt.accounts.push(ChatgptAccount {
            id: "active".into(),
            label: "Test".into(),
            signed_in: true,
            sharing: true,
        });
        config.providers[1].connected = true;
        config.providers[1].version = "current".into();
        store.save_llm_config(&config).unwrap();
        store.create_turn(&sample_turn(&id, 1, "", "")).unwrap();
        for (seq, version) in [(2, "current"), (3, "old")] {
            let mut turn = sample_turn(&id, seq, "private", "private");
            turn.agent_id = "ollie".into();
            turn.model_id = Some(serde_json::json!(["chatgpt", version, "model"]).to_string());
            turn.footprint = Some(TurnArtifactFootprint {
                builtin_meter: Some(BuiltinMeter {
                    id: version.into(),
                    requests: 2,
                    retries: 1,
                    plan: Some(PlanSnapshot {
                        observed_at: format!("2026-01-0{seq}T00:00:00Z"),
                        primary: Some(PlanWindow {
                            remaining_percent: seq as f64,
                            reset_at: None,
                        }),
                        secondary: None,
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            });
            if seq == 3 {
                turn.status = TurnStatus::Failed;
                turn.usage = None;
            }
            store.create_turn(&turn).unwrap();
        }
        store.fork_thread(&id, None).unwrap();
        let report = store.builtin_usage(7).unwrap();
        assert!(!serde_json::to_string(&report).unwrap().contains("private"));
        assert_eq!(report.plan.unwrap().primary.unwrap().remaining_percent, 2.);
        assert_eq!(report.models.len(), 1);
        let m = &report.models[0];
        assert_eq!(
            (
                m.turns,
                m.reported_turns,
                m.failed_turns,
                m.requests,
                m.retries
            ),
            (2, 1, 1, 4, 2)
        );
        assert_eq!((m.input, m.output, m.cost_usd), (100, 50, Some(0.01)));
        config.chatgpt.active_id = None;
        store.save_llm_config(&config).unwrap();
        assert!(store.builtin_usage(0).unwrap().plan.is_none());
    }
}
