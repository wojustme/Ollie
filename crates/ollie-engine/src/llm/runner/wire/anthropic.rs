//! Native Messages content blocks. Thinking and redacted_thinking blocks
//! must be returned verbatim with the next tool_result, signatures included.
use super::*;

#[derive(Default)]
pub(super) struct Messages {
    blocks: Vec<Value>,
    active: Option<Value>,
    args: String,
    calls: Vec<Call>,
    reason: Option<String>,
    usage: TokenUsage,
    defer_start_usage: bool,
}

impl Messages {
    pub(super) fn new(deepseek: bool) -> Self {
        Self {
            defer_start_usage: deepseek,
            ..Self::default()
        }
    }

    pub(super) fn accept(&mut self, mut event: Value) -> ResultOf<Update> {
        let mut update = Update::default();
        let kind = field(&event, "type")?;
        if kind.starts_with("content_block_")
            && event["index"].as_u64() != Some(self.blocks.len() as u64)
        {
            return Err(INVALID);
        }
        match kind.as_str() {
            "message_start" | "message_delta" => {
                let usage = if kind == "message_start" {
                    &event["message"]["usage"]
                } else {
                    &event["usage"]
                };
                if usage.is_object() {
                    self.usage.total_cost_usd = cost_usd(usage).or(self.usage.total_cost_usd);
                    let read = usage["cache_read_input_tokens"]
                        .as_u64()
                        .unwrap_or(self.usage.cache_read_tokens);
                    let write = usage["cache_creation_input_tokens"]
                        .as_u64()
                        .unwrap_or(self.usage.cache_write_tokens);
                    if let Some(input) = usage["input_tokens"].as_u64() {
                        // Anthropic bills cached and uncached input separately.
                        self.usage.input_tokens = input.saturating_add(read).saturating_add(write);
                    }
                    self.usage.cache_read_tokens = read;
                    self.usage.cache_write_tokens = write;
                    self.usage.output_tokens = usage["output_tokens"]
                        .as_u64()
                        .unwrap_or(self.usage.output_tokens);
                    // DeepSeek's final message_delta is authoritative. Keep
                    // start fields as a fallback, not a floor on final counts.
                    if !self.defer_start_usage || kind == "message_delta" {
                        update.usage = Some(self.usage.clone());
                    }
                }
                if let Some(reason) = event["delta"]["stop_reason"].as_str() {
                    self.reason = Some(reason.into());
                }
            }
            "content_block_start" => {
                if self.active.is_some() || self.reason.is_some() {
                    return Err(INVALID);
                }
                let block = event["content_block"].take();
                match block["type"].as_str() {
                    Some("text") => update.text = block["text"].as_str().unwrap_or_default().into(),
                    Some("tool_use") => {
                        if let (Some(id), Some(name)) =
                            (block["id"].as_str(), block["name"].as_str())
                        {
                            if !id.is_empty() && is_early_stream_tool(name) {
                                update.tool_starts.push(EarlyToolStart {
                                    id: id.into(),
                                    name: name.into(),
                                });
                            }
                        }
                    }
                    Some("thinking" | "redacted_thinking") => {}
                    _ => return Err(INVALID),
                }
                self.active = Some(block);
            }
            "content_block_delta" => {
                let block = self.active.as_mut().ok_or(INVALID)?;
                let delta = &event["delta"];
                let (key, part) = match (block["type"].as_str(), delta["type"].as_str()) {
                    (Some("tool_use"), Some("input_json_delta")) => {
                        self.args.push_str(&field(delta, "partial_json")?);
                        if self.args.len() > argument_limit(block["name"].as_str().unwrap_or_default()) {
                            return Err(TOO_LARGE);
                        }
                        return Ok(update);
                    }
                    (Some("text"), Some("text_delta")) => {
                        update.text = field(delta, "text")?;
                        ("text", update.text.clone())
                    }
                    (Some("thinking"), Some("thinking_delta")) => {
                        ("thinking", field(delta, "thinking")?)
                    }
                    (Some("thinking"), Some("signature_delta")) => {
                        ("signature", field(delta, "signature")?)
                    }
                    _ => return Err(INVALID),
                };
                if let Value::String(s) = &mut block[key] {
                    s.push_str(&part);
                } else {
                    block[key] = Value::String(part);
                }
            }
            "content_block_stop" => {
                let mut block = self.active.take().ok_or(INVALID)?;
                if block["type"] == "tool_use" {
                    if self.calls.len() == MAX_TOOLS {
                        return Err(TOOL_LIMIT);
                    }
                    if !self.args.is_empty() {
                        block["input"] = serde_json::from_str(&self.args).map_err(|_| INVALID)?;
                        self.args.clear();
                    }
                    if !block["input"].is_object() {
                        return Err(INVALID);
                    }
                    self.calls.push(Call {
                        id: field(&block, "id")?,
                        name: field(&block, "name")?,
                        arguments: block["input"].to_string(),
                    });
                }
                self.blocks.push(block);
            }
            "message_stop" => update.done = true,
            _ => {}
        }
        Ok(update)
    }

    pub(super) fn finish(self) -> ResultOf<Reply> {
        if self.active.is_some() {
            return Err(INTERRUPTED);
        }
        match self.reason.as_deref() {
            Some("max_tokens" | "model_context_window_exceeded") => Err(TRUNCATED),
            Some("refusal") => Err(FILTERED),
            Some("end_turn" | "stop_sequence") if self.calls.is_empty() => Ok(Reply {
                calls: vec![],
                replay: vec![],
                early_started: Default::default(),
            }),
            Some("tool_use") if !self.calls.is_empty() => Ok(Reply {
                calls: self.calls,
                replay: vec![json!({"role":"assistant","content":self.blocks})],
                early_started: Default::default(),
            }),
            _ => Err(INVALID),
        }
    }
}
