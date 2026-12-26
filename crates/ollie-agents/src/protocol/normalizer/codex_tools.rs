use super::truncate_text;
use serde_json::{Map, Value};

const MAX_CHARS: usize = 1024;
const MAX_ENTRIES: usize = 16;

fn text(value: &Value) -> Option<&str> {
    let raw = value.as_str()?;
    // Bound even the whitespace scan on opaque result fields.
    let s = raw[..raw.floor_char_boundary(4 * (MAX_CHARS + 1))].trim();
    (!s.is_empty()).then_some(s)
}

fn preview(body: &str) -> String {
    if body.chars().nth(MAX_CHARS).is_some() {
        truncate_text(body, MAX_CHARS - 3) // reserve space for "..."
    } else {
        body.to_owned()
    }
}

// Lifecycle events can identify a subagent without including its assignment
// or response. Keep the activity separate from actual tool output.
pub(super) fn summary(item: &Map<String, Value>) -> Option<String> {
    match item.get("type")?.as_str()? {
        "webSearch" => search_summary(item),
        "subAgentActivity" | "collabAgentToolCall" => {
            let field = |key: &str| item.get(key).and_then(text);
            let fields: Vec<_> = [
                field("kind").or_else(|| field("tool")),
                field("agentPath").or_else(|| field("agentThreadId")),
                field("model"),
                field("reasoningEffort"),
            ]
            .into_iter()
            .flatten()
            .collect();
            let mut summary = fields.join(" · ");
            if let Some(prompt) = field("prompt") {
                if !summary.is_empty() {
                    summary.push('\n');
                }
                summary.push_str(prompt);
            }
            (!summary.is_empty()).then(|| preview(&summary))
        }
        _ => None,
    }
}

pub(super) fn output(item: &Map<String, Value>) -> Option<String> {
    let rows = match item.get("type")?.as_str()? {
        "webSearch" => search_results(item.get("results")?.as_array()?),
        "collabAgentToolCall" => {
            let states = item.get("agentsStates")?.as_object()?;
            let mut rows = Vec::new();
            for (id, state) in states.iter().take(MAX_ENTRIES) {
                let status = text(&state["status"]);
                let message = text(&state["message"]);
                if status.is_none() && message.is_none() {
                    continue;
                }
                let mut row = truncate_text(id, 128);
                if let Some(status) = status {
                    row.push_str(" · ");
                    row.push_str(status);
                }
                if let Some(message) = message {
                    row.push('\n');
                    row.push_str(message);
                }
                rows.push(row);
            }
            rows
        }
        _ => return None,
    };
    (!rows.is_empty()).then(|| preview(&rows.join("\n\n")))
}

fn search_summary(item: &Map<String, Value>) -> Option<String> {
    if let Some(action) = item.get("action") {
        if let Some(queries) = action["queries"].as_array() {
            let lines: Vec<_> = queries.iter().take(MAX_ENTRIES).filter_map(text).collect();
            if !lines.is_empty() {
                return Some(preview(&lines.join("\n")));
            }
        }
        if let Some(query) = text(&action["query"]) {
            return Some(preview(query));
        }
        if let Some(url) = text(&action["url"]) {
            return Some(match text(&action["pattern"]) {
                Some(pattern) => preview(&format!("{url}\n{pattern}")),
                None => preview(url),
            });
        }
    }
    item.get("query").and_then(text).map(preview)
}

fn search_results(results: &[Value]) -> Vec<String> {
    let mut rows = Vec::new();
    for result in results.iter().take(MAX_ENTRIES) {
        // Codex leaves the result schema open. Only expose known display fields.
        let field = |keys: &[&str]| keys.iter().find_map(|key| result.get(*key).and_then(text));
        let parts: Vec<_> = [
            field(&["title"]),
            field(&["url", "link"]),
            field(&["snippet", "summary", "description", "text", "content"]),
        ]
        .into_iter()
        .flatten()
        .collect();
        if !parts.is_empty() {
            rows.push(parts.join("\n"));
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prefers_structured_actions_and_falls_back_to_legacy_queries() {
        for (action, expected) in [
            (
                json!({"queries":["香港", "", "新加坡"],"query":"first"}),
                "香港\n新加坡",
            ),
            (json!({"query":"雅加达"}), "雅加达"),
            (
                json!({"url":"https://example.org","pattern":"天气"}),
                "https://example.org\n天气",
            ),
            (Value::Null, "fallback"),
        ] {
            let item = json!({"type":"webSearch","query":"fallback","action":action});
            assert_eq!(
                summary(item.as_object().unwrap()).as_deref(),
                Some(expected)
            );
            assert!(output(item.as_object().unwrap()).is_none());
        }
    }

    #[test]
    fn only_returns_public_result_fields_and_limits_multibyte_text() {
        let item = json!({"type":"webSearch","query":"天气".repeat(2000), "results":[
            {"title":"预报", "url":"https://example.org", "snippet":"多云", "extra":"hidden"},
            {"internal":true},
            {"text":"🌤".repeat(2000)}
        ]});
        let item = item.as_object().unwrap();
        let output = output(item).unwrap();
        assert!(output.starts_with("预报\nhttps://example.org\n多云\n\n🌤"));
        assert_eq!(output.chars().count(), MAX_CHARS);
        assert_eq!(summary(item).unwrap().chars().count(), MAX_CHARS);
    }
}
