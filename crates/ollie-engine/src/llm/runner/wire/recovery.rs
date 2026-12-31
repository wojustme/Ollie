//! Retry a transient, empty model request once. This layer can only resend the
//! current HTTP body. Tool execution, conversation replay and grants live above it.
use super::*;
use crate::llm::runner::tools::Session;
use chrono::{DateTime, Utc};
use ollie_core::{BuiltinMeter, PlanSnapshot, PlanWindow};
use reqwest::header::HeaderMap;

#[derive(Default)]
pub(super) struct Attempt {
    pub retryable: bool,
    pub retry_after: Option<String>,
    metered: bool,
}

fn timestamp(seconds: i64) -> Option<String> {
    let date = DateTime::from_timestamp(seconds, 0)?;
    let remaining = date.signed_duration_since(Utc::now()).num_seconds();
    (0..=366 * 86400)
        .contains(&remaining)
        .then(|| date.to_rfc3339())
}

fn retry_after(headers: &HeaderMap) -> Option<String> {
    let text = headers.get("retry-after")?.to_str().ok()?;
    let seconds = if let Ok(delay) = text.parse::<u32>() {
        Utc::now().timestamp() + delay as i64
    } else {
        DateTime::parse_from_rfc2822(text).ok()?.timestamp()
    };
    timestamp(seconds)
}

fn window(used: f64, reset: Option<i64>) -> Option<PlanWindow> {
    (0.0..=100.0).contains(&used).then(|| PlanWindow {
        remaining_percent: 100.0 - used,
        reset_at: reset.and_then(timestamp),
    })
}

fn snapshot(primary: Option<PlanWindow>, secondary: Option<PlanWindow>) -> Option<PlanSnapshot> {
    (primary.is_some() || secondary.is_some()).then(|| PlanSnapshot {
        observed_at: ollie_core::now_rfc3339(),
        primary,
        secondary,
    })
}

// Only accept explicit percentages. Generic request/token throughput headers
// do not describe plan balance. No account identifiers or raw headers are kept.
fn header_plan(headers: &HeaderMap) -> Option<PlanSnapshot> {
    let read = |key: &str| {
        let value = |field: &str| headers.get(format!("x-codex-{key}-{field}"))?.to_str().ok();
        window(
            value("used-percent")?.parse().ok()?,
            value("reset-at").and_then(|s| s.parse().ok()),
        )
    };
    snapshot(read("primary"), read("secondary"))
}

pub(super) fn event_plan(event: &Value) -> Option<PlanSnapshot> {
    if event["type"] != "codex.rate_limits" {
        return None;
    }
    let limits = &event["rate_limits"];
    let read = |key: &str| {
        let item = &limits[key];
        window(item["used_percent"].as_f64()?, item["reset_at"].as_i64())
    };
    snapshot(read("primary"), read("secondary"))
}

impl Attempt {
    pub(super) fn headers(
        &mut self,
        response: &reqwest::Response,
        chatgpt: bool,
        outcome: &mut AgentTurnOutcome,
    ) {
        let headers = response.headers();
        let status = response.status().as_u16();
        if chatgpt {
            if let Some(plan) = header_plan(headers) {
                counters(outcome).plan = Some(plan);
            }
        }
        self.retry_after = retry_after(headers);
        // Subscription diagnostics may describe eligibility, policy or quota.
        // Never replay those, or override any server-directed backoff.
        self.retryable = !chatgpt
            && !headers.contains_key("retry-after")
            && matches!(status, 408 | 500 | 502 | 503 | 504);
    }

    pub(super) fn usage(
        &mut self,
        outcome: &mut AgentTurnOutcome,
        previous: &mut TokenUsage,
        usage: TokenUsage,
    ) {
        let stats = counters(outcome);
        if !self.metered {
            self.metered = true;
            stats.metered_requests += 1;
        }
        if usage.total_cost_usd.is_some() && previous.total_cost_usd.is_none() {
            stats.priced_requests += 1;
        }
        meter(&mut outcome.usage, previous, usage);
    }
}

fn counters(outcome: &mut AgentTurnOutcome) -> &mut BuiltinMeter {
    outcome
        .footprint
        .builtin_meter
        .get_or_insert_with(|| BuiltinMeter {
            id: ollie_core::new_id("meter"),
            ..Default::default()
        })
}

// Never present the cost of a subset of the billed calls as the whole turn.
fn check_cost(outcome: &mut AgentTurnOutcome) {
    let stats = counters(outcome);
    if stats.metered_requests != stats.priced_requests {
        if let Some(usage) = &mut outcome.usage {
            usage.total_cost_usd = None;
        }
    }
}

pub(in crate::llm::runner) fn merge_child(parent: &mut AgentTurnOutcome, child: &AgentTurnOutcome) {
    if let Some(extra) = &child.footprint.builtin_meter {
        // The transport normalizes all reset timestamps to UTC seconds.
        // A shorter cooldown from a sibling must not relax the longest one.
        let reset = parent
            .rate_limit_reset_at
            .as_ref()
            .max(child.rate_limit_reset_at.as_ref())
            .max(extra.retry_after.as_ref())
            .max(
                parent
                    .footprint
                    .builtin_meter
                    .as_ref()
                    .and_then(|stats| stats.retry_after.as_ref()),
            )
            .cloned();
        parent.rate_limit_reset_at = reset.clone();
        let stats = counters(parent);
        stats.rate_limited |= extra.rate_limited;
        stats.retry_after = reset;
        stats.requests += extra.requests;
        stats.retries += extra.retries;
        stats.metered_requests += extra.metered_requests;
        stats.priced_requests += extra.priced_requests;
        if let Some(plan) = &extra.plan {
            if stats
                .plan
                .as_ref()
                .is_none_or(|p| p.observed_at < plan.observed_at)
            {
                stats.plan = Some(plan.clone());
            }
        }
    }
    if let Some(usage) = &child.usage {
        meter(&mut parent.usage, &mut TokenUsage::default(), usage.clone());
    }
    check_cost(parent);
}

pub(in crate::llm::runner) async fn request(
    client: &Client,
    target: &Target,
    body: &Value,
    outcome: &mut AgentTurnOutcome,
    session: Option<&Session<'_>>,
) -> Result<Reply, Failure> {
    let events = session.map(|s| s.events);
    let mut retry = false;
    loop {
        let stats = counters(outcome);
        stats.requests += 1;
        stats.retries += u32::from(retry);
        let mut attempt = Attempt::default();
        let result = request_once(client, target, body, outcome, events, &mut attempt).await;
        check_cost(outcome);
        let Err(failure) = &result else {
            return result;
        };
        if failure.rate_limited || attempt.retry_after.is_some() {
            let stats = counters(outcome);
            stats.rate_limited = failure.rate_limited;
            stats.retry_after = attempt.retry_after.clone();
            outcome.rate_limit_reset_at = attempt.retry_after;
            return result;
        }
        let Some(session) = session.filter(|_| attempt.retryable && !retry) else {
            return result;
        };
        // The enclosing runner owns cancellation, including during this wait.
        tokio::time::sleep(Duration::from_millis(600)).await;
        if !session.control.current(session.cancel).await? {
            // Steering superseded this frame. Let the driver consume the note
            // and regenerate instead of resending an obsolete request body.
            return Ok(Reply {
                calls: vec![],
                replay: vec![],
                early_started: Default::default(),
            });
        }
        retry = true;
    }
}
