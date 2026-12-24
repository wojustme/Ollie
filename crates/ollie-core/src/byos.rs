//! Pure BYOS (Bring Your Own Subscription) account selection and rate-limit cooldown helpers.

use crate::types::ByosAccount;
use chrono::{DateTime, Duration, SecondsFormat, Utc};

/// Default backoff duration (5 minutes) applied when an account hits HTTP 429 rate limits
/// and no explicit `Retry-After` header is available.
pub const DEFAULT_COOLDOWN_SECS: u64 = 300;

/// Maximum cooldown duration allowed (24 hours) to guard against malformed retry headers.
pub const MAX_COOLDOWN_SECS: u64 = 86_400;

/// Returns `true` if `account` has a `cooldown_until` timestamp strictly in the future relative to `now`.
pub fn is_account_in_cooldown(account: &ByosAccount, now: DateTime<Utc>) -> bool {
    let Some(raw) = account.cooldown_until.as_deref() else {
        return false;
    };
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.with_timezone(&Utc) > now)
        .unwrap_or(false)
}

/// Select the best available BYOS account for `agent_id` at timestamp `now`.
///
/// Selection criteria:
/// 1. `account.agent_id == agent_id`
/// 2. `account.enabled == true`
/// 3. Not currently in cooldown (`cooldown_until <= now` or `None`)
/// 4. Lowest `priority` number first (e.g. `0` before `10`)
/// 5. Least recently used first (`last_used_at == None` before older timestamps before newer)
/// 6. Deterministic tie-break by `created_at` then `account_id`
pub fn select_best_account<'a>(
    accounts: &'a [ByosAccount],
    agent_id: &str,
    now: DateTime<Utc>,
) -> Option<&'a ByosAccount> {
    accounts
        .iter()
        .filter(|acc| {
            acc.agent_id == agent_id && acc.enabled && !is_account_in_cooldown(acc, now)
        })
        .min_by(|a, b| {
            a.priority
                .cmp(&b.priority)
                .then_with(|| parse_used_at(a.last_used_at.as_deref()).cmp(&parse_used_at(b.last_used_at.as_deref())))
                .then_with(|| a.created_at.cmp(&b.created_at))
                .then_with(|| a.account_id.cmp(&b.account_id))
        })
}

/// Compute an RFC3339 UTC cooldown expiry timestamp from `now` and an optional `retry_after_secs`.
///
/// Falls back to [`DEFAULT_COOLDOWN_SECS`] (300s / 5 minutes) when `retry_after_secs` is `None`
/// or `Some(0)`.
pub fn compute_cooldown_until(now: DateTime<Utc>, retry_after_secs: Option<u64>) -> String {
    let secs = match retry_after_secs {
        Some(s) if s > 0 => s.min(MAX_COOLDOWN_SECS),
        _ => DEFAULT_COOLDOWN_SECS,
    };
    let until = now + Duration::seconds(secs as i64);
    until.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_used_at(raw: Option<&str>) -> Option<DateTime<Utc>> {
    raw.and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&Utc))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_account(
        id: &str,
        agent_id: &str,
        priority: i32,
        enabled: bool,
        cooldown_until: Option<&str>,
        last_used_at: Option<&str>,
    ) -> ByosAccount {
        ByosAccount {
            account_id: id.to_string(),
            agent_id: agent_id.to_string(),
            label: format!("Label {id}"),
            home_dir: format!("/tmp/{id}"),
            priority,
            enabled,
            cooldown_until: cooldown_until.map(str::to_string),
            last_error: None,
            last_used_at: last_used_at.map(str::to_string),
            created_at: "2026-01-01T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn selects_lowest_priority_then_lru_and_skips_disabled_or_cooling() {
        let now = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        let accounts = vec![
            make_account("other", "claude", 0, true, None, None),
            make_account("disabled", "codex", 0, false, None, None),
            make_account(
                "cooling",
                "codex",
                0,
                true,
                Some("2026-06-01T12:05:00Z"),
                None,
            ),
            make_account(
                "recent",
                "codex",
                1,
                true,
                None,
                Some("2026-06-01T11:59:00Z"),
            ),
            make_account(
                "older",
                "codex",
                1,
                true,
                Some("2026-06-01T11:00:00Z"), // expired cooldown -> eligible
                Some("2026-06-01T10:00:00Z"),
            ),
            make_account("low_prio", "codex", 5, true, None, None),
        ];

        let chosen = select_best_account(&accounts, "codex", now).unwrap();
        assert_eq!(chosen.account_id, "older");

        // Never-used account at same priority beats older used account
        let mut accounts2 = accounts.clone();
        accounts2.push(make_account("fresh", "codex", 1, true, None, None));
        let chosen2 = select_best_account(&accounts2, "codex", now).unwrap();
        assert_eq!(chosen2.account_id, "fresh");
    }

    #[test]
    fn compute_cooldown_defaults_to_5_minutes_and_respects_retry_after() {
        let now = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        assert_eq!(compute_cooldown_until(now, None), "2026-06-01T12:05:00.000Z");
        assert_eq!(
            compute_cooldown_until(now, Some(0)),
            "2026-06-01T12:05:00.000Z"
        );
        assert_eq!(
            compute_cooldown_until(now, Some(45)),
            "2026-06-01T12:00:45.000Z"
        );
        assert_eq!(
            compute_cooldown_until(now, Some(999_999)),
            "2026-06-02T12:00:00.000Z"
        );
    }
}
