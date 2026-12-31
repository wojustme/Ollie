//! Encode only the visible, budgeted history. Continuations are native to one
//! protocol and live only for this request's tool loop.
use super::{tools, Target};
use ollie_core::LlmProtocol::*;
use serde_json::{json, Value};

pub(super) const PROJECT_NAMESPACE: &str = "ollie_project";

pub(super) struct Prompt<'a> {
    pub messages: Vec<Value>,
    pub followup: &'a [Value],
    pub images: &'a [String],
    pub tools: bool,
    pub limit: u32,
    pub effort: Option<&'a str>,
}

pub(super) fn definitions(target: &Target) -> Value {
    let mut tools = if target.allow_read {
        tools::definitions(target.allow_actions)
    } else {
        json!([])
    };
    if !target.extended_read {
        tools
            .as_array_mut()
            .unwrap()
            .retain(|t| super::legacy_tool(t["function"]["name"].as_str().unwrap_or_default()));
    }
    if target.can_plan() {
        tools.as_array_mut().unwrap().push(tools::plan_definition());
    }
    if let Some(external) = &target.external {
        tools
            .as_array_mut()
            .unwrap()
            .extend(external.definitions().cloned());
    }
    if target.prototype_store.is_some() {
        tools
            .as_array_mut()
            .unwrap()
            .extend(tools::prototype::definitions(target.prototype_publish));
    }
    if target.protocol == OpenaiCompletions {
        return tools;
    }
    for tool in tools.as_array_mut().unwrap() {
        let mut function = tool["function"].take();
        match target.protocol {
            OpenaiResponses => {
                function["type"] = json!("function");
                // Optional arguments must stay optional, e.g. list_files({}).
                function["strict"] = json!(false);
            }
            AnthropicMessages | GoogleGenerativeAi => {
                let key = if target.protocol == AnthropicMessages {
                    "input_schema"
                } else {
                    "parametersJsonSchema"
                };
                function[key] = function
                    .as_object_mut()
                    .unwrap()
                    .remove("parameters")
                    .unwrap();
            }
            OpenaiCompletions => unreachable!(),
        }
        *tool = function;
    }
    if target.chatgpt {
        json!([{
            "type":"namespace", "name":PROJECT_NAMESPACE,
            "description": if target.external.is_some() { "Ollie tools authorized for this message only, subject to the conversation's approval settings." } else if target.allow_actions { "Tools for this local project, subject to this turn's approvals." } else if target.allow_read { "Read-only file access for this project during this turn." } else { "Conversation-only checklist and mock prototypes, when offered. No file, terminal or external access." },
            "tools":tools,
        }])
    } else if target.protocol == GoogleGenerativeAi {
        json!([{"functionDeclarations": tools}])
    } else {
        tools
    }
}

fn image(target: &Target, url: &str) -> Result<Value, &'static str> {
    let (mime, data) = url
        .strip_prefix("data:image/")
        .and_then(|s| s.split_once(";base64,"))
        .filter(|(mime, data)| !mime.is_empty() && !data.is_empty())
        .ok_or("Invalid image.")?;
    let mime = format!("image/{mime}");
    Ok(match target.protocol {
        OpenaiCompletions => json!({"type":"image_url","image_url":{"url":url}}),
        OpenaiResponses => json!({"type":"input_image","image_url":url}),
        AnthropicMessages => {
            json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
        }
        GoogleGenerativeAi => json!({"inlineData":{"mimeType":mime,"data":data}}),
    })
}

fn text_part(target: &Target, text: &str) -> Value {
    match target.protocol {
        OpenaiResponses => json!({"type":"input_text","text":text}),
        GoogleGenerativeAi => json!({"text":text}),
        _ => json!({"type":"text","text":text}),
    }
}

// Screenshots are transient visual context, never a tool's text field or a
// public event. Follow the native tool results with up to two recent frames
// (previous + latest) so the model can visually compare before/after actions.
pub(super) fn observations(target: &Target, urls: &[&str]) -> Result<Value, &'static str> {
    let parts = match urls {
        [single] => vec![image(target, single)?],
        [.., prev, curr] => vec![
            text_part(target, "Previous screenshot (before the latest action):"),
            image(target, prev)?,
            text_part(target, "Latest screenshot (after the latest action):"),
            image(target, curr)?,
        ],
        [] => return Err("Missing screenshot."),
    };
    Ok(if target.protocol == GoogleGenerativeAi {
        json!({"role":"user","parts":parts})
    } else {
        json!({"role":"user","content":parts})
    })
}

impl Prompt<'_> {
    pub fn body(mut self, target: &Target) -> Result<Value, &'static str> {
        let model = &target.model.id;
        let protocol = target.protocol;
        let limit = self.limit;
        if let Some(effort) = self.effort {
            if !protocol.supports_effort(effort) || !target.model.supports_effort(effort) {
                return Err("The selected model does not support this reasoning effort.");
            }
        }
        if !self.images.is_empty() {
            if !target.model.vision {
                return Err("The selected model does not support image input.");
            }
            let last = self.messages.last_mut().ok_or("Missing user message.")?;
            let mut parts = Vec::new();
            if let Some(text) = last["content"].as_str().filter(|s| !s.is_empty()) {
                parts.push(match protocol {
                    OpenaiResponses => json!({"type":"input_text","text":text}),
                    GoogleGenerativeAi => json!({"text":text}),
                    _ => json!({"type":"text","text":text}),
                });
            }
            for url in self.images {
                parts.push(image(target, url)?);
            }
            last["content"] = Value::Array(parts);
        }
        let mut system = String::new();
        if target.chatgpt || matches!(protocol, AnthropicMessages | GoogleGenerativeAi) {
            self.messages.retain(|msg| {
                if msg["role"] != "system" {
                    return true;
                }
                if !system.is_empty() {
                    system.push_str("\n\n");
                }
                system.push_str(msg["content"].as_str().unwrap_or_default());
                false
            });
        }
        if protocol == GoogleGenerativeAi {
            for msg in &mut self.messages {
                let parts = match msg["content"].take() {
                    Value::Array(parts) => parts,
                    text => vec![json!({"text":text})],
                };
                let role = if msg["role"] == "assistant" {
                    "model"
                } else {
                    "user"
                };
                *msg = json!({"role":role,"parts":parts});
            }
        }
        self.messages.extend_from_slice(self.followup);
        let messages = Value::Array(self.messages);
        let mut body = match protocol {
            OpenaiCompletions => {
                let url = url::Url::parse(&target.url).ok();
                let host = url.as_ref().and_then(|u| u.host_str());
                let router = host == Some("openrouter.ai");
                let legacy = target.deepseek
                    || router
                    || matches!(
                        host,
                        Some(
                            "api.deepseek.com"
                                | "api.moonshot.cn"
                                | "api.moonshot.ai"
                                | "api.kimi.com"
                                | "api.kimi.ai"
                        )
                    );
                let mut body =
                    json!({"model":model,"stream":true,"stream_options":{"include_usage":true}});
                body[if legacy {
                    "max_tokens"
                } else {
                    "max_completion_tokens"
                }] = json!(limit);
                body["messages"] = messages;
                if let Some(effort) = self.effort {
                    if router {
                        body["reasoning"] = json!({"effort":effort});
                    } else {
                        body["reasoning_effort"] = json!(effort);
                    }
                }
                body
            }
            OpenaiResponses => {
                let mut body = json!({"model":model,"stream":true,"store":false});
                if target.chatgpt {
                    // Sign in with ChatGPT accepts instructions, not system
                    // input items, and rejects max_output_tokens.
                    if !system.is_empty() {
                        body["instructions"] = Value::String(system);
                    }
                } else {
                    body["max_output_tokens"] = json!(limit);
                }
                body["input"] = messages;
                if self.tools {
                    body["include"] = json!(["reasoning.encrypted_content"]);
                }
                if let Some(effort) = self.effort {
                    body["reasoning"] = json!({"effort":effort});
                }
                body
            }
            AnthropicMessages => {
                let mut body = json!({"model":model,"stream":true,"max_tokens":limit});
                body["messages"] = messages;
                if !system.is_empty() {
                    body["system"] = Value::String(system);
                }
                if target.deepseek && self.effort == Some("none") {
                    body["thinking"] = json!({"type":"disabled"});
                } else if let Some(effort) = self.effort {
                    let mode = if target.deepseek {
                        "enabled"
                    } else {
                        "adaptive"
                    };
                    body["thinking"] = json!({"type":mode});
                    body["output_config"] = json!({"effort":effort});
                }
                body
            }
            GoogleGenerativeAi => {
                let mut body = json!({"generationConfig":{"maxOutputTokens":limit}});
                body["contents"] = messages;
                if !system.is_empty() {
                    body["systemInstruction"] = json!({"parts":[{"text":system}]});
                }
                if let Some(effort) = self.effort {
                    body["generationConfig"]["thinkingConfig"] = if model.starts_with("gemini-2.5-")
                    {
                        // Gemini 2.5 uses token budgets. Leave room for the visible answer.
                        let budget = match effort {
                            "low" => 512,
                            "medium" => 1536,
                            _ => 3072,
                        };
                        json!({"thinkingBudget":budget.min(limit / 4 * 3)})
                    } else {
                        json!({"thinkingLevel":effort.to_ascii_uppercase()})
                    };
                }
                body
            }
        };
        if self.tools {
            body["tools"] = definitions(target);
        }
        Ok(body)
    }
}

// Keep parallel tool results together, immediately following their original
// assistant blocks. The synthetic Google receipt IDs must stay local.
pub(super) fn append_results(target: &Target, followup: &mut Vec<Value>, results: Vec<Value>) {
    match target.protocol {
        OpenaiCompletions => followup.extend(results),
        OpenaiResponses => followup.extend(results.into_iter().map(|r| {
            json!({"type":"function_call_output","call_id":r["tool_call_id"],"output":r["content"]})
        })),
        AnthropicMessages => {
            let blocks: Vec<_> = results.into_iter().map(|r| {
                json!({"type":"tool_result","tool_use_id":r["tool_call_id"],"content":r["content"]})
            }).collect();
            followup.push(json!({"role":"user","content":blocks}));
        }
        GoogleGenerativeAi => {
            let calls = followup.last().unwrap()["parts"].as_array().unwrap().iter().filter_map(|p| p.get("functionCall"));
            let parts: Vec<_> = calls.zip(results).map(|(call, r)| {
                let mut response = json!({"name":call["name"],"response":{"output":r["content"]}});
                if let Some(id) = call["id"].as_str() { response["id"] = json!(id); }
                json!({"functionResponse":response})
            }).collect();
            followup.push(json!({"role":"user","parts":parts}));
        }
    }
}
