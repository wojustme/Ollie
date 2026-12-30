//! Pure-Rust 4-protocol streaming LLM client for standalone `ollie-agent`.
//! Supports OpenAI Chat Completions, OpenAI Responses, Anthropic Messages,
//! and Google Generative AI, including custom HTTP/HTTPS enterprise gateways.

use crate::config::StandaloneConfig;
use crate::tools::{self, Call};
use ollie_core::{LlmProtocol, TokenUsage};
use reqwest::Client;
use serde_json::{json, Value};
use std::{collections::BTreeMap, time::Duration};

pub const MAX_TOOLS: usize = 8;
const MAX_EVENT_BYTES: usize = 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 8 * MAX_EVENT_BYTES;

pub fn ensure_crypto_provider() {
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(|| {
            let _ = rustls::crypto::CryptoProvider::install_default(rustls_rustcrypto::provider());
        });
    }
}

pub fn http_builder() -> reqwest::ClientBuilder {
    ensure_crypto_provider();
    let builder = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(90))
        .timeout(Duration::from_secs(300));

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        // Use platform verifier when system CA bundle is present (supports private intranet CAs),
        // falling back to bundled webpki roots on minimal containers without /etc/ssl/certs.
        let has_system_certs = std::env::var_os("SSL_CERT_FILE").is_some()
            || std::env::var_os("SSL_CERT_DIR").is_some()
            || std::path::Path::new("/etc/ssl/certs/ca-certificates.crt").is_file()
            || std::path::Path::new("/etc/pki/tls/certs/ca-bundle.crt").is_file()
            || std::path::Path::new("/etc/ssl/cert.pem").is_file();
        if !has_system_certs {
            let mut roots = rustls::RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            let tls = rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(
                rustls_rustcrypto::provider(),
            ))
            .with_safe_default_protocol_versions()
            .expect("valid default TLS versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
            return builder.tls_backend_preconfigured(tls);
        }
    }
    builder
}

pub fn build_http_client() -> Result<Client, String> {
    http_builder()
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))
}

#[derive(Debug, Default)]
pub struct StreamReply {
    pub text: String,
    pub calls: Vec<Call>,
    pub replay: Vec<Value>,
    pub usage: Option<TokenUsage>,
}

fn tool_definitions(protocol: LlmProtocol, allow_actions: bool) -> Value {
    let mut defs = tools::definitions(allow_actions);
    defs.as_array_mut()
        .unwrap()
        .push(tools::plan_definition());
    if protocol == LlmProtocol::OpenaiCompletions {
        return defs;
    }
    for tool in defs.as_array_mut().unwrap() {
        let mut function = tool["function"].take();
        match protocol {
            LlmProtocol::OpenaiResponses => {
                function["type"] = json!("function");
                function["strict"] = json!(false);
            }
            LlmProtocol::AnthropicMessages | LlmProtocol::GoogleGenerativeAi => {
                let key = if protocol == LlmProtocol::AnthropicMessages {
                    "input_schema"
                } else {
                    "parametersJsonSchema"
                };
                if let Some(params) = function.as_object_mut().and_then(|o| o.remove("parameters")) {
                    function[key] = params;
                }
            }
            LlmProtocol::OpenaiCompletions => unreachable!(),
        }
        *tool = function;
    }
    if protocol == LlmProtocol::GoogleGenerativeAi {
        json!([{"functionDeclarations": defs}])
    } else {
        defs
    }
}

pub fn build_request_body(
    cfg: &StandaloneConfig,
    system_prompt: &str,
    history: &[Value],
    followup: &[Value],
    include_tools: bool,
    allow_actions: bool,
) -> Value {
    let mut msgs = Vec::with_capacity(history.len() + followup.len() + 1);
    if !system_prompt.is_empty()
        && matches!(
            cfg.protocol,
            LlmProtocol::OpenaiCompletions | LlmProtocol::OpenaiResponses
        )
    {
        msgs.push(json!({"role": "system", "content": system_prompt}));
    }
    if cfg.protocol == LlmProtocol::GoogleGenerativeAi {
        for msg in history {
            let role = if msg["role"] == "assistant" {
                "model"
            } else {
                "user"
            };
            let text = msg["content"].as_str().unwrap_or_default();
            msgs.push(json!({"role": role, "parts": [{"text": text}]}));
        }
    } else {
        msgs.extend_from_slice(history);
    }
    msgs.extend_from_slice(followup);
    let messages = Value::Array(msgs);
    let limit = cfg.max_tokens;

    let mut body = match cfg.protocol {
        LlmProtocol::OpenaiCompletions => {
            let mut body = json!({
                "model": cfg.model,
                "stream": true,
                "stream_options": {"include_usage": true},
                "messages": messages,
            });
            body[if cfg.deepseek {
                "max_tokens"
            } else {
                "max_completion_tokens"
            }] = json!(limit);
            if let Some(effort) = &cfg.effort {
                body["reasoning_effort"] = json!(effort);
            }
            body
        }
        LlmProtocol::OpenaiResponses => {
            let mut body = json!({
                "model": cfg.model,
                "stream": true,
                "store": false,
                "max_output_tokens": limit,
                "input": messages,
            });
            if include_tools {
                body["include"] = json!(["reasoning.encrypted_content"]);
            }
            if let Some(effort) = &cfg.effort {
                body["reasoning"] = json!({"effort": effort});
            }
            body
        }
        LlmProtocol::AnthropicMessages => {
            let mut body = json!({
                "model": cfg.model,
                "stream": true,
                "max_tokens": limit,
                "messages": messages,
            });
            if !system_prompt.is_empty() {
                body["system"] = Value::String(system_prompt.to_owned());
            }
            if let Some(effort) = &cfg.effort {
                if cfg.deepseek && effort == "none" {
                    body["thinking"] = json!({"type": "disabled"});
                } else {
                    body["thinking"] = json!({"type": if cfg.deepseek { "enabled" } else { "adaptive" }});
                    body["output_config"] = json!({"effort": effort});
                }
            }
            body
        }
        LlmProtocol::GoogleGenerativeAi => {
            let mut body = json!({
                "generationConfig": {"maxOutputTokens": limit},
                "contents": messages,
            });
            if !system_prompt.is_empty() {
                body["systemInstruction"] = json!({"parts": [{"text": system_prompt}]});
            }
            if let Some(effort) = &cfg.effort {
                body["generationConfig"]["thinkingConfig"] =
                    json!({"thinkingLevel": effort.to_ascii_uppercase()});
            }
            body
        }
    };
    if include_tools {
        body["tools"] = tool_definitions(cfg.protocol, allow_actions);
    }
    body
}

pub fn append_tool_results(protocol: LlmProtocol, followup: &mut Vec<Value>, results: Vec<Value>) {
    match protocol {
        LlmProtocol::OpenaiCompletions => followup.extend(results),
        LlmProtocol::OpenaiResponses => followup.extend(results.into_iter().map(|r| {
            json!({
                "type": "function_call_output",
                "call_id": r["tool_call_id"],
                "output": r["content"],
            })
        })),
        LlmProtocol::AnthropicMessages => {
            let blocks: Vec<_> = results
                .into_iter()
                .map(|r| {
                    json!({
                        "type": "tool_result",
                        "tool_use_id": r["tool_call_id"],
                        "content": r["content"],
                    })
                })
                .collect();
            followup.push(json!({"role": "user", "content": blocks}));
        }
        LlmProtocol::GoogleGenerativeAi => {
            let calls: Vec<_> = followup
                .last()
                .and_then(|m| m["parts"].as_array())
                .into_iter()
                .flatten()
                .filter_map(|p| p.get("functionCall"))
                .cloned()
                .collect();
            let parts: Vec<_> = calls
                .into_iter()
                .zip(results)
                .map(|(call, r)| {
                    let mut resp = json!({
                        "name": call["name"],
                        "response": {"output": r["content"]},
                    });
                    if let Some(id) = call["id"].as_str() {
                        resp["id"] = json!(id);
                    }
                    json!({"functionResponse": resp})
                })
                .collect();
            followup.push(json!({"role": "user", "parts": parts}));
        }
    }
}

#[derive(Default)]
struct SseDecoder {
    line: Vec<u8>,
    data: Vec<u8>,
    cr: bool,
}

impl SseDecoder {
    fn push(&mut self, byte: u8) -> Result<Option<Vec<u8>>, String> {
        let cr = std::mem::replace(&mut self.cr, byte == b'\r');
        if cr && byte == b'\n' {
            return Ok(None);
        }
        if !matches!(byte, b'\r' | b'\n') {
            if self.line.len() + self.data.len() >= MAX_EVENT_BYTES {
                return Err("Model SSE event exceeded safety limit.".into());
            }
            self.line.push(byte);
            return Ok(None);
        }
        if self.line.is_empty() {
            return Ok((!self.data.is_empty()).then(|| std::mem::take(&mut self.data)));
        }
        let line = self
            .line
            .strip_prefix(b"\xef\xbb\xbf")
            .unwrap_or(&self.line);
        if let Some(data) = line.strip_prefix(b"data:") {
            if !self.data.is_empty() {
                self.data.push(b'\n');
            }
            self.data
                .extend_from_slice(data.strip_prefix(b" ").unwrap_or(data));
        }
        self.line.clear();
        Ok(None)
    }
}

#[derive(Default)]
struct ChatAcc {
    finish: Option<String>,
    calls: BTreeMap<u64, Call>,
    reasoning: Option<String>,
    details: Vec<Value>,
}

#[derive(Default)]
struct ResponsesAcc {
    items: BTreeMap<u64, Value>,
    has_delta: bool,
    error: Option<String>,
}

#[derive(Default)]
struct AnthropicAcc {
    blocks: Vec<Value>,
    active: Option<Value>,
    args: String,
    calls: Vec<Call>,
    reason: Option<String>,
}

#[derive(Default)]
struct GoogleAcc {
    parts: Vec<Value>,
    calls: Vec<Call>,
    error: Option<String>,
}

enum Parser {
    Chat(ChatAcc),
    Responses(ResponsesAcc),
    Anthropic(AnthropicAcc),
    Google(GoogleAcc),
}

impl Parser {
    fn new(protocol: LlmProtocol) -> Self {
        match protocol {
            LlmProtocol::OpenaiCompletions => Self::Chat(Default::default()),
            LlmProtocol::OpenaiResponses => Self::Responses(Default::default()),
            LlmProtocol::AnthropicMessages => Self::Anthropic(Default::default()),
            LlmProtocol::GoogleGenerativeAi => Self::Google(Default::default()),
        }
    }

    fn accept(
        &mut self,
        data: &[u8],
        usage: &mut Option<TokenUsage>,
    ) -> Result<(String, bool), String> {
        if data.trim_ascii() == b"[DONE]" {
            return Ok((String::new(), true));
        }
        let mut event: Value =
            serde_json::from_slice(data).map_err(|_| "Invalid JSON in model SSE stream.")?;
        if !event["error"].is_null() || event["type"] == "error" {
            let msg = event["error"]["message"]
                .as_str()
                .unwrap_or("Model service returned a stream error.");
            return Err(msg.to_owned());
        }
        match self {
            Self::Chat(acc) => {
                if let Some(u) = event["usage"].as_object() {
                    *usage = Some(TokenUsage {
                        input_tokens: u.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0),
                        output_tokens: u
                            .get("completion_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        ..Default::default()
                    });
                }
                let mut text = String::new();
                for choice in event["choices"].as_array().into_iter().flatten() {
                    if choice["index"].as_u64().unwrap_or(0) != 0 {
                        continue;
                    }
                    let delta = &choice["delta"];
                    if let Some(s) = delta["content"].as_str() {
                        text.push_str(s);
                    }
                    if let Some(r) = delta["reasoning_content"].as_str() {
                        acc.reasoning.get_or_insert_default().push_str(r);
                    }
                    if let Some(d) = delta["reasoning_details"].as_array() {
                        acc.details.extend_from_slice(d);
                    }
                    for part in delta["tool_calls"].as_array().into_iter().flatten() {
                        let idx = part["index"].as_u64().unwrap_or(0);
                        let call = acc.calls.entry(idx).or_default();
                        if let Some(id) = part["id"].as_str() {
                            if call.id != id {
                                call.id.push_str(id);
                            }
                        }
                        if let Some(n) = part["function"]["name"].as_str() {
                            call.name.push_str(n);
                        }
                        if let Some(a) = part["function"]["arguments"].as_str() {
                            call.arguments.push_str(a);
                        }
                    }
                    if let Some(r) = choice["finish_reason"].as_str() {
                        acc.finish = Some(r.to_owned());
                    }
                }
                Ok((text, false))
            }
            Self::Responses(acc) => {
                let mut text = String::new();
                let mut done = false;
                match event["type"].as_str().unwrap_or_default() {
                    "response.output_text.delta" | "response.refusal.delta" => {
                        if let Some(d) = event["delta"].as_str() {
                            text.push_str(d);
                            acc.has_delta |= !d.is_empty();
                        }
                    }
                    "response.output_item.done" => {
                        if let Some(idx) = event["output_index"].as_u64() {
                            acc.items.insert(idx, event["item"].take());
                        }
                    }
                    "response.completed"
                    | "response.failed"
                    | "response.incomplete"
                    | "response.cancelled" => {
                        done = true;
                        if let Some(u) = event["response"]["usage"].as_object() {
                            *usage = Some(TokenUsage {
                                input_tokens: u
                                    .get("input_tokens")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0),
                                output_tokens: u
                                    .get("output_tokens")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0),
                                ..Default::default()
                            });
                        }
                        if event["type"] != "response.completed" {
                            acc.error = Some("Model response did not complete.".into());
                        } else {
                            if let Some(items) = event["response"]["output"].as_array_mut() {
                                if !items.is_empty() {
                                    acc.items = (0..).zip(std::mem::take(items)).collect();
                                }
                            }
                            if !acc.has_delta {
                                for item in
                                    acc.items.values().filter(|i| i["type"] == "message")
                                {
                                    for blk in item["content"].as_array().into_iter().flatten() {
                                        if blk["type"] == "output_text" {
                                            if let Some(t) = blk["text"].as_str() {
                                                text.push_str(t);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
                Ok((text, done))
            }
            Self::Anthropic(acc) => {
                let mut text = String::new();
                let mut done = false;
                match event["type"].as_str().unwrap_or_default() {
                    "message_start" | "message_delta" => {
                        let u = if event["type"] == "message_start" {
                            &event["message"]["usage"]
                        } else {
                            &event["usage"]
                        };
                        if u.is_object() {
                            let cur = usage.get_or_insert_with(TokenUsage::default);
                            if let Some(v) = u["input_tokens"].as_u64() {
                                cur.input_tokens = v;
                            }
                            if let Some(v) = u["output_tokens"].as_u64() {
                                cur.output_tokens = v;
                            }
                        }
                        if let Some(r) = event["delta"]["stop_reason"].as_str() {
                            acc.reason = Some(r.to_owned());
                        }
                    }
                    "content_block_start" => {
                        let blk = event["content_block"].take();
                        if blk["type"] == "text" {
                            if let Some(t) = blk["text"].as_str() {
                                text.push_str(t);
                            }
                        }
                        acc.active = Some(blk);
                    }
                    "content_block_delta" => {
                        if let Some(blk) = acc.active.as_mut() {
                            let delta = &event["delta"];
                            match (blk["type"].as_str(), delta["type"].as_str()) {
                                (Some("tool_use"), Some("input_json_delta")) => {
                                    if let Some(p) = delta["partial_json"].as_str() {
                                        acc.args.push_str(p);
                                    }
                                }
                                (Some("text"), Some("text_delta")) => {
                                    if let Some(t) = delta["text"].as_str() {
                                        text.push_str(t);
                                        if let Value::String(s) = &mut blk["text"] {
                                            s.push_str(t);
                                        } else {
                                            blk["text"] = Value::String(t.to_owned());
                                        }
                                    }
                                }
                                (Some("thinking"), Some("thinking_delta")) => {
                                    if let Some(t) = delta["thinking"].as_str() {
                                        if let Value::String(s) = &mut blk["thinking"] {
                                            s.push_str(t);
                                        } else {
                                            blk["thinking"] = Value::String(t.to_owned());
                                        }
                                    }
                                }
                                (Some("thinking"), Some("signature_delta")) => {
                                    if let Some(t) = delta["signature"].as_str() {
                                        if let Value::String(s) = &mut blk["signature"] {
                                            s.push_str(t);
                                        } else {
                                            blk["signature"] = Value::String(t.to_owned());
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    "content_block_stop" => {
                        if let Some(mut blk) = acc.active.take() {
                            if blk["type"] == "tool_use" {
                                if !acc.args.is_empty() {
                                    blk["input"] = serde_json::from_str(&acc.args)
                                        .unwrap_or_else(|_| json!({}));
                                    acc.args.clear();
                                }
                                acc.calls.push(Call {
                                    id: blk["id"].as_str().unwrap_or_default().to_owned(),
                                    name: blk["name"].as_str().unwrap_or_default().to_owned(),
                                    arguments: blk["input"].to_string(),
                                });
                            }
                            acc.blocks.push(blk);
                        }
                    }
                    "message_stop" => done = true,
                    _ => {}
                }
                Ok((text, done))
            }
            Self::Google(acc) => {
                let mut text = String::new();
                let mut done = false;
                if let Some(u) = event["usageMetadata"].as_object() {
                    *usage = Some(TokenUsage {
                        input_tokens: u
                            .get("promptTokenCount")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        output_tokens: u
                            .get("candidatesTokenCount")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        ..Default::default()
                    });
                }
                for cand in event["candidates"].as_array().into_iter().flatten() {
                    for part in cand["content"]["parts"].as_array().into_iter().flatten() {
                        if let Some(call) = part.get("functionCall") {
                            let id = call["id"]
                                .as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("google-{}", acc.calls.len()));
                            acc.calls.push(Call {
                                id,
                                name: call["name"].as_str().unwrap_or_default().to_owned(),
                                arguments: if call["args"].is_null() {
                                    "{}".into()
                                } else {
                                    call["args"].to_string()
                                },
                            });
                        } else if let Some(t) = part["text"].as_str() {
                            if part["thought"] != true {
                                text.push_str(t);
                            }
                        }
                        acc.parts.push(part.clone());
                    }
                    if let Some(r) = cand["finishReason"].as_str() {
                        if !r.is_empty() && r != "FINISH_REASON_UNSPECIFIED" {
                            if r != "STOP" {
                                acc.error = Some(format!("Model stopped with reason: {r}"));
                            }
                            done = true;
                        }
                    }
                }
                Ok((text, done))
            }
        }
    }

    fn finish(self, full_text: &str) -> Result<(Vec<Call>, Vec<Value>), String> {
        match self {
            Self::Chat(acc) => {
                if acc.calls.is_empty() {
                    return Ok((vec![], vec![]));
                }
                let calls: Vec<_> = acc.calls.into_values().collect();
                let mut msg = json!({
                    "role": "assistant",
                    "content": full_text,
                    "tool_calls": calls.iter().map(Call::message).collect::<Vec<_>>(),
                });
                if let Some(r) = acc.reasoning {
                    msg["reasoning_content"] = Value::String(r);
                }
                if !acc.details.is_empty() {
                    msg["reasoning_details"] = Value::Array(acc.details);
                }
                Ok((calls, vec![msg]))
            }
            Self::Responses(acc) => {
                if let Some(err) = acc.error {
                    return Err(err);
                }
                let mut calls = Vec::new();
                let mut replay = Vec::new();
                for item in acc.items.into_values() {
                    if item["type"] == "function_call" {
                        calls.push(Call {
                            id: item["call_id"].as_str().unwrap_or_default().to_owned(),
                            name: item["name"].as_str().unwrap_or_default().to_owned(),
                            arguments: item["arguments"].as_str().unwrap_or("{}").to_owned(),
                        });
                    }
                    replay.push(item);
                }
                Ok((calls, replay))
            }
            Self::Anthropic(acc) => {
                if acc.calls.is_empty() {
                    Ok((vec![], vec![]))
                } else {
                    Ok((
                        acc.calls,
                        vec![json!({"role": "assistant", "content": acc.blocks})],
                    ))
                }
            }
            Self::Google(acc) => {
                if let Some(err) = acc.error {
                    return Err(err);
                }
                Ok((
                    acc.calls,
                    vec![json!({"role": "model", "parts": acc.parts})],
                ))
            }
        }
    }
}

pub async fn stream_completion<F>(
    http: &Client,
    cfg: &StandaloneConfig,
    body: &Value,
    mut on_delta: F,
) -> Result<StreamReply, String>
where
    F: FnMut(&str),
{
    let endpoint = match cfg.protocol {
        LlmProtocol::OpenaiCompletions => "chat/completions".to_owned(),
        LlmProtocol::OpenaiResponses => "responses".to_owned(),
        LlmProtocol::AnthropicMessages => "messages".to_owned(),
        LlmProtocol::GoogleGenerativeAi => {
            format!("models/{}:streamGenerateContent?alt=sse", cfg.model)
        }
    };
    let url = format!("{}/{endpoint}", cfg.base_url.trim_end_matches('/'));
    let req = http.post(&url);
    let req = match cfg.protocol {
        LlmProtocol::OpenaiCompletions | LlmProtocol::OpenaiResponses => {
            req.bearer_auth(&cfg.api_key)
        }
        LlmProtocol::AnthropicMessages => req
            .header("x-api-key", &cfg.api_key)
            .header("anthropic-version", "2023-06-01"),
        LlmProtocol::GoogleGenerativeAi => req.header("x-goog-api-key", &cfg.api_key),
    };
    let mut resp = req
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .json(body)
        .send()
        .await
        .map_err(|e| format!("Failed to reach model endpoint: {e}"))?;
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        return Err(format!("Model service returned HTTP {code}."));
    }

    let mut decoder = SseDecoder::default();
    let mut parser = Parser::new(cfg.protocol);
    let mut usage = None;
    let mut full_text = String::new();
    let mut received = 0usize;

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Model stream interrupted: {e}"))?
    {
        received += chunk.len();
        if received > MAX_RESPONSE_BYTES {
            return Err("Model response exceeded 8 MiB safety limit.".into());
        }
        for byte in chunk {
            let Some(data) = decoder.push(byte)? else {
                continue;
            };
            let (delta, done) = parser.accept(&data, &mut usage)?;
            if !delta.is_empty() {
                on_delta(&delta);
                full_text.push_str(&delta);
            }
            if done {
                let (calls, replay) = parser.finish(&full_text)?;
                return Ok(StreamReply {
                    text: full_text,
                    calls,
                    replay,
                    usage,
                });
            }
        }
    }
    let (calls, replay) = parser.finish(&full_text)?;
    Ok(StreamReply {
        text: full_text,
        calls,
        replay,
        usage,
    })
}
