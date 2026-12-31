//! Stateless Responses. A function's item id is not its call_id. Only the
//! latter identifies a function_call_output. Replay the original signed items.
use super::*;
use std::collections::{BTreeMap, HashSet};

#[derive(Default)]
pub(super) struct Responses {
    items: BTreeMap<u64, Value>,
    announced: HashSet<String>,
    has_delta: bool,
    error: Option<&'static str>,
}

pub(super) fn usage(response: &Value) -> Option<TokenUsage> {
    let u = &response["usage"];
    let input = number(u, "input_tokens");
    u.is_object().then(|| TokenUsage {
        input_tokens: input,
        output_tokens: number(u, "output_tokens"),
        cache_read_tokens: number(&u["input_tokens_details"], "cached_tokens").min(input),
        total_cost_usd: cost_usd(u),
        ..Default::default()
    })
}

impl Responses {
    pub(super) fn accept(&mut self, mut event: Value) -> ResultOf<Update> {
        let mut update = Update::default();
        match event["type"].as_str().ok_or(INVALID)? {
            "response.output_text.delta" | "response.refusal.delta" => {
                update.text = field(&event, "delta")?;
                self.has_delta |= !update.text.is_empty();
            }
            "response.output_item.added" => {
                let item = &event["item"];
                if item["type"] == "function_call" {
                    if let (Some(id), Some(name)) =
                        (item["call_id"].as_str(), item["name"].as_str())
                    {
                        if !id.is_empty()
                            && is_early_stream_tool(name)
                            && self.announced.insert(id.to_owned())
                        {
                            update.tool_starts.push(EarlyToolStart {
                                id: id.into(),
                                name: name.into(),
                            });
                        }
                    }
                }
            }
            "response.output_item.done" => {
                let item = event["item"].take();
                if item["type"] == "function_call" {
                    if let (Some(id), Some(name)) =
                        (item["call_id"].as_str(), item["name"].as_str())
                    {
                        if !id.is_empty()
                            && is_early_stream_tool(name)
                            && self.announced.insert(id.to_owned())
                        {
                            update.tool_starts.push(EarlyToolStart {
                                id: id.into(),
                                name: name.into(),
                            });
                        }
                    }
                }
                self.items
                    .insert(event["output_index"].as_u64().ok_or(INVALID)?, item);
            }
            // Function argument fragments remain provisional until the output
            // item is done. The final response also carries the complete items.
            "response.completed"
            | "response.failed"
            | "response.incomplete"
            | "response.cancelled" => {
                update.done = true;
                let response = &event["response"];
                update.usage = usage(response);
                if event["type"] != "response.completed"
                    || !response["error"].is_null()
                    || response["status"]
                        .as_str()
                        .is_some_and(|s| s != "completed")
                {
                    self.error = Some(match response["incomplete_details"]["reason"].as_str() {
                        Some("max_output_tokens") => TRUNCATED,
                        Some("content_filter") => FILTERED,
                        _ if response["error"]["code"] == "rate_limit_exceeded" => RATE_LIMIT,
                        _ => FAILED,
                    });
                } else {
                    if let Some(items) = event["response"]["output"].as_array_mut() {
                        // Prefer the final copy, including encrypted reasoning.
                        if !items.is_empty() {
                            self.items = (0..).zip(std::mem::take(items)).collect();
                        }
                    }
                    if !self.has_delta {
                        for item in self.items.values().filter(|item| item["type"] == "message") {
                            for block in item["content"].as_array().into_iter().flatten() {
                                if block["type"] == "output_text" {
                                    update.text.push_str(&field(block, "text")?);
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(update)
    }

    pub(super) fn finish(self, chatgpt: bool) -> ResultOf<Reply> {
        if let Some(err) = self.error {
            return Err(err);
        }
        let mut calls = vec![];
        let mut replay = vec![];
        for item in self.items.into_values() {
            match item["type"].as_str() {
                Some("function_call") => {
                    if chatgpt && item["namespace"] != super::super::payload::PROJECT_NAMESPACE {
                        return Err(INVALID);
                    }
                    if calls.len() == MAX_TOOLS {
                        return Err(TOOL_LIMIT);
                    }
                    if item["status"].as_str().is_some_and(|s| s != "completed") {
                        return Err(INVALID);
                    }
                    calls.push(Call {
                        id: field(&item, "call_id")?,
                        name: field(&item, "name")?,
                        arguments: field(&item, "arguments")?,
                    });
                }
                Some("message") if item["role"] == "assistant" => {}
                Some("reasoning") => {}
                _ => return Err(INVALID),
            }
            replay.push(item);
        }
        Ok(Reply {
            calls,
            replay,
            early_started: Default::default(),
        })
    }
}
