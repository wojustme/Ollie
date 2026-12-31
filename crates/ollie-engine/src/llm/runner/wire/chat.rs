//! OpenAI Chat Completions and compatible gateways. Only echo private
//! reasoning fields when a provider actually supplied them for a tool step.
use super::*;
use std::collections::{BTreeMap, HashSet};

#[derive(Default)]
pub(super) struct Chat {
    finish: Option<String>,
    calls: BTreeMap<u64, Call>,
    announced: HashSet<u64>,
    reasoning: Option<String>,
    details: Vec<Value>,
}

impl Chat {
    fn append(&mut self, part: &Value, starts: &mut Vec<EarlyToolStart>) -> ResultOf<()> {
        let index = part["index"].as_u64().ok_or(INVALID)?;
        if index >= MAX_TOOLS as u64 {
            return Err(TOOL_LIMIT);
        }
        if part["type"].as_str().is_some_and(|t| t != "function") {
            return Err(INVALID);
        }
        let call = self.calls.entry(index).or_default();
        if let Some(id) = part["id"].as_str() {
            if call.id != id {
                call.id.push_str(id);
            }
        }
        let function = &part["function"];
        if let Some(name) = function["name"].as_str() {
            call.name.push_str(name);
        }
        if let Some(args) = function["arguments"].as_str() {
            call.arguments.push_str(args);
        }
        if call.id.len() > 256
            || call.name.len() > 128
            || call.arguments.len() > argument_limit(&call.name)
        {
            return Err(TOO_LARGE);
        }
        if !call.id.is_empty()
            && is_early_stream_tool(&call.name)
            && self.announced.insert(index)
        {
            starts.push(EarlyToolStart {
                id: call.id.clone(),
                name: call.name.clone(),
            });
        }
        Ok(())
    }

    pub(super) fn accept(&mut self, event: Value) -> ResultOf<Update> {
        let mut update = Update::default();
        let usage = &event["usage"];
        if usage.is_object() {
            let input = number(usage, "prompt_tokens");
            let cached = usage["prompt_tokens_details"]["cached_tokens"]
                .as_u64()
                .unwrap_or_else(|| number(usage, "prompt_cache_hit_tokens"));
            update.usage = Some(TokenUsage {
                input_tokens: input,
                output_tokens: number(usage, "completion_tokens"),
                cache_read_tokens: cached.min(input),
                cache_write_tokens: number(&usage["prompt_tokens_details"], "cache_write_tokens")
                    .min(input),
                total_cost_usd: cost_usd(usage),
            });
        }
        for choice in event["choices"].as_array().into_iter().flatten() {
            if number(choice, "index") != 0 {
                continue;
            }
            let delta = &choice["delta"];
            let content = delta["content"].as_str().unwrap_or_default();
            if !delta["function_call"].is_null()
                || (!delta["tool_calls"].is_null() && !delta["tool_calls"].is_array())
                || (self.finish.is_some()
                    && (!content.is_empty() || !delta["tool_calls"].is_null()))
            {
                return Err(INVALID);
            }
            update.text.push_str(content);
            if let Some(reasoning) = delta["reasoning_content"].as_str() {
                self.reasoning.get_or_insert_default().push_str(reasoning);
            }
            if let Some(details) = delta["reasoning_details"].as_array() {
                self.details.extend_from_slice(details);
            }
            for part in delta["tool_calls"].as_array().into_iter().flatten() {
                self.append(part, &mut update.tool_starts)?;
            }
            if let Some(reason) = choice["finish_reason"].as_str() {
                if self.finish.as_deref().is_some_and(|prev| prev != reason) {
                    return Err(INVALID);
                }
                self.finish = Some(reason.into());
            }
        }
        Ok(update)
    }

    pub(super) fn finish(self, text: &str) -> ResultOf<Reply> {
        match self.finish.as_deref() {
            Some("length") => Err(TRUNCATED),
            Some("content_filter") => Err(FILTERED),
            Some("stop") | None if self.calls.is_empty() => Ok(Reply {
                calls: vec![],
                replay: vec![],
                early_started: Default::default(),
            }),
            Some("tool_calls") if !self.calls.is_empty() => {
                if self.calls.keys().copied().ne(0..self.calls.len() as u64) {
                    return Err(INVALID);
                }
                let calls: Vec<_> = self.calls.into_values().collect();
                let mut msg = json!({
                    "role":"assistant","content":text,
                    "tool_calls":calls.iter().map(Call::message).collect::<Vec<_>>()
                });
                if let Some(reasoning) = self.reasoning {
                    msg["reasoning_content"] = Value::String(reasoning);
                }
                if !self.details.is_empty() {
                    msg["reasoning_details"] = Value::Array(self.details);
                }
                Ok(Reply {
                    calls,
                    replay: vec![msg],
                    early_started: Default::default(),
                })
            }
            _ => Err(INVALID),
        }
    }
}
