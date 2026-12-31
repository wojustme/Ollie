//! Google GenerateContent returns complete parts, not OpenAI tool deltas.
//! Preserve each part's original position, including opaque thoughtSignature.
use super::*;

#[derive(Default)]
pub(super) struct Google {
    base: usize,
    parts: Vec<Value>,
    calls: Vec<Call>,
    error: Option<&'static str>,
}

impl Google {
    pub(super) fn new(base: usize) -> Self {
        Self {
            base,
            ..Default::default()
        }
    }

    pub(super) fn accept(&mut self, event: Value) -> ResultOf<Update> {
        let mut update = Update::default();
        if event["promptFeedback"]["blockReason"].is_string() {
            return Err(FILTERED);
        }
        let u = &event["usageMetadata"];
        if u.is_object() {
            let input =
                number(u, "promptTokenCount").saturating_add(number(u, "toolUsePromptTokenCount"));
            update.usage = Some(TokenUsage {
                input_tokens: input,
                output_tokens: number(u, "candidatesTokenCount")
                    .saturating_add(number(u, "thoughtsTokenCount")),
                cache_read_tokens: number(u, "cachedContentTokenCount").min(input),
                ..Default::default()
            });
        }
        for candidate in event["candidates"].as_array().into_iter().flatten() {
            if number(candidate, "index") != 0 {
                continue;
            }
            for part in candidate["content"]["parts"]
                .as_array()
                .into_iter()
                .flatten()
            {
                if let Some(call) = part.get("functionCall") {
                    if self.calls.len() == MAX_TOOLS {
                        return Err(TOOL_LIMIT);
                    }
                    if !call["args"].is_object() && !call["args"].is_null() {
                        return Err(INVALID);
                    }
                    let id = call["id"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("google-{}", self.base + self.calls.len()));
                    let name = field(call, "name")?;
                    if is_early_stream_tool(&name) {
                        update.tool_starts.push(EarlyToolStart {
                            id: id.clone(),
                            name: name.clone(),
                        });
                    }
                    self.calls.push(Call {
                        id,
                        name,
                        arguments: if call["args"].is_null() {
                            "{}".into()
                        } else {
                            call["args"].to_string()
                        },
                    });
                } else if let Some(text) = part["text"].as_str() {
                    if part["thought"] != true {
                        update.text.push_str(text);
                    }
                } else if !part["thoughtSignature"].is_string() {
                    return Err(INVALID);
                }
                self.parts.push(part.clone());
            }
            if let Some(reason) = candidate["finishReason"].as_str() {
                match reason {
                    "" | "FINISH_REASON_UNSPECIFIED" => continue,
                    "STOP" => {}
                    "MAX_TOKENS" => self.error = Some(TRUNCATED),
                    "SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII" => {
                        self.error = Some(FILTERED)
                    }
                    _ => self.error = Some(FAILED),
                }
                update.done = true;
            }
        }
        Ok(update)
    }

    pub(super) fn finish(self) -> ResultOf<Reply> {
        if let Some(err) = self.error {
            return Err(err);
        }
        Ok(Reply {
            calls: self.calls,
            replay: vec![json!({"role":"model","parts":self.parts})],
            early_started: Default::default(),
        })
    }
}
