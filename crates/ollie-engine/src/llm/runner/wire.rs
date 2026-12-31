//! Bounded SSE streaming. A transport or parser error is never formatted
//! into a user-facing error: upstream bodies and URLs can contain credentials.
use super::{tools::Call, Target, MAX_TOOLS};
use ollie_agents::{AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome};
use ollie_core::{LlmProtocol, TokenUsage};
use reqwest::Client;
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

pub(super) const RATE_LIMIT: &str = "HTTP 429: Model service rate limit reached.";
const TIMEOUT: &str = "The model request timed out.";
const INVALID: &str = "Invalid model stream.";
const INTERRUPTED: &str = "The model stream ended unexpectedly.";
const TOO_LARGE: &str = "The model response exceeded the safety limit.";
const MAX_EVENT_BYTES: usize = 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 8 * MAX_EVENT_BYTES;

// Keep the existing small limit for commands and other tool arguments.
fn argument_limit(name: &str) -> usize {
    if matches!(name, "publish_prototype" | "patch_prototype") {
        // JSON escaping may expand the decoded 256 KiB HTML document or large patch payload.
        MAX_EVENT_BYTES
    } else {
        16 * 1024
    }
}

fn is_early_stream_tool(name: &str) -> bool {
    matches!(name, "publish_prototype" | "patch_prototype")
}

fn build_client() -> Result<Client, &'static str> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .pool_idle_timeout(Duration::from_secs(90))
        .pool_max_idle_per_host(4)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(60))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|_| "Cannot initialize the model client.")
}

struct PooledClient {
    runtime_id: Option<tokio::runtime::Id>,
    client: Client,
}

/// Reuse a pooled HTTP client per Tokio runtime so consecutive LLM turns and
/// tool-loop requests share TCP/TLS/HTTP2 connections without ever retaining
/// a pool tied to an exited test runtime.
pub(in crate::llm) fn client() -> Result<Client, &'static str> {
    static POOLED: OnceLock<Mutex<Option<PooledClient>>> = OnceLock::new();
    let rt_id = tokio::runtime::Handle::try_current().ok().map(|h| h.id());
    let slot = POOLED.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = slot.lock() {
        if let Some(cached) = guard.as_ref() {
            if cached.runtime_id == rt_id {
                return Ok(cached.client.clone());
            }
        }
    }
    let fresh = build_client()?;
    if let Ok(mut guard) = slot.lock() {
        *guard = Some(PooledClient {
            runtime_id: rt_id,
            client: fresh.clone(),
        });
    }
    Ok(fresh)
}

pub(in crate::llm) fn authenticate(
    req: reqwest::RequestBuilder,
    protocol: LlmProtocol,
    key: &str,
) -> reqwest::RequestBuilder {
    match protocol {
        LlmProtocol::OpenaiCompletions | LlmProtocol::OpenaiResponses => req.bearer_auth(key),
        LlmProtocol::AnthropicMessages => req
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01"),
        LlmProtocol::GoogleGenerativeAi => req.header("x-goog-api-key", key),
    }
}

pub(in crate::llm) fn http_error(code: u16) -> &'static str {
    match code {
        300..=399 => "The service redirected the request. Check the base URL.",
        401 | 403 => "Authentication failed. Check the API key and model access.",
        402 => "请检查服务商账户余额或付费状态。 / Payment required. Check your provider balance or plan.",
        404 => "Model or API endpoint not found. Check the base URL and model ID.",
        408 | 504 => TIMEOUT,
        429 => RATE_LIMIT,
        500..=599 => "The model service is temporarily unavailable.",
        _ => "The service rejected the request. Check model and protocol compatibility.",
    }
}

#[derive(Default)]
struct Decoder {
    line: Vec<u8>,
    data: Vec<u8>,
    cr: bool,
}

impl Decoder {
    // Frame before decoding UTF-8. Neither a Unicode character nor a CRLF
    // pair is guaranteed to arrive in a single network chunk.
    fn push(&mut self, byte: u8) -> Result<Option<Vec<u8>>, &'static str> {
        let cr = std::mem::replace(&mut self.cr, byte == b'\r');
        if cr && byte == b'\n' {
            return Ok(None);
        }
        if !matches!(byte, b'\r' | b'\n') {
            if self.line.len() + self.data.len() >= MAX_EVENT_BYTES {
                return Err(TOO_LARGE);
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

mod anthropic;
mod chat;
mod google;
mod recovery;
mod responses;
pub(super) use recovery::{merge_child, request};
pub(in crate::llm) mod subscription;

use super::TOOL_LIMIT;
const FAILED: &str = "The service reported an error while streaming.";
const TRUNCATED: &str = "Model output reached the token limit.";
const FILTERED: &str = "The service filtered the model response.";
type ResultOf<T> = Result<T, &'static str>;

// Construct messages only from fixed strings and validated diagnostic fields.
pub(in crate::llm) struct Failure {
    pub message: String,
    pub rate_limited: bool,
}

impl From<&'static str> for Failure {
    fn from(message: &'static str) -> Self {
        Self {
            message: message.into(),
            rate_limited: message == RATE_LIMIT,
        }
    }
}

pub(super) struct Reply {
    pub calls: Vec<Call>,
    // Native tool and signature blocks never leave this turn.
    pub replay: Vec<Value>,
    // Tool call IDs for which ToolCallStarted was already emitted during streaming.
    pub early_started: std::collections::HashSet<String>,
}

impl Reply {
    fn validate(&self, text: &str) -> ResultOf<()> {
        if self.calls.is_empty() && text.trim().is_empty() {
            return Err(INVALID);
        }
        if self.calls.len() > MAX_TOOLS {
            return Err(TOOL_LIMIT);
        }
        for (i, call) in self.calls.iter().enumerate() {
            if call.id.trim().is_empty()
                || call.id.chars().any(char::is_control)
                || call.name.trim().is_empty()
                || self.calls[..i].iter().any(|c| c.id == call.id)
            {
                return Err(INVALID);
            }
            if call.id.len() > 256
                || call.name.len() > 128
                || call.arguments.len() > argument_limit(&call.name)
            {
                return Err(TOO_LARGE);
            }
        }
        Ok(())
    }
}

struct EarlyToolStart {
    id: String,
    name: String,
}

#[derive(Default)]
struct Update {
    text: String,
    usage: Option<TokenUsage>,
    failure: Option<Failure>,
    done: bool,
    plan: Option<ollie_core::PlanSnapshot>,
    tool_starts: Vec<EarlyToolStart>,
}

fn field(value: &Value, key: &str) -> ResultOf<String> {
    value[key].as_str().map(str::to_owned).ok_or(INVALID)
}

fn number(value: &Value, key: &str) -> u64 {
    value[key].as_u64().unwrap_or(0)
}

fn cost_usd(usage: &Value) -> Option<f64> {
    usage["total_cost_usd"]
        .as_f64()
        .or_else(|| usage["cost_usd"].as_f64())
        .filter(|v| v.is_finite() && (0.0..=1e9).contains(v))
}

// All protocols report cumulative usage snapshots within a request. Accumulate
// only increases, including updates on interrupted or rate-limited requests.
fn meter(total: &mut Option<TokenUsage>, prev: &mut TokenUsage, next: TokenUsage) {
    fn add(total: &mut u64, prev: &mut u64, next: u64) {
        *total = total.saturating_add(next.saturating_sub(*prev));
        *prev = next.max(*prev);
    }
    let total = total.get_or_insert_with(TokenUsage::default);
    if let Some(usd) = next.total_cost_usd {
        let last = prev.total_cost_usd.unwrap_or_default();
        *total.total_cost_usd.get_or_insert(0.0) += (usd - last).max(0.0);
        prev.total_cost_usd = Some(usd.max(last));
    }
    add(
        &mut total.input_tokens,
        &mut prev.input_tokens,
        next.input_tokens,
    );
    add(
        &mut total.output_tokens,
        &mut prev.output_tokens,
        next.output_tokens,
    );
    add(
        &mut total.cache_read_tokens,
        &mut prev.cache_read_tokens,
        next.cache_read_tokens,
    );
    add(
        &mut total.cache_write_tokens,
        &mut prev.cache_write_tokens,
        next.cache_write_tokens,
    );
}

enum Stream {
    Chat(chat::Chat),
    Responses(responses::Responses),
    Anthropic(anthropic::Messages),
    Google(google::Google),
}

impl Stream {
    fn accept(
        &mut self,
        data: &[u8],
        plan: Option<&subscription::Diagnostics<'_>>,
    ) -> ResultOf<Update> {
        if data.trim_ascii() == b"[DONE]" {
            if !matches!(self, Stream::Chat(_)) {
                return Err(INTERRUPTED);
            }
            return Ok(Update {
                done: true,
                ..Update::default()
            });
        }
        let event: Value = serde_json::from_slice(data).map_err(|_| INVALID)?;
        if !event.is_object() {
            return Err(INVALID);
        }
        if let Some(failure) = plan.and_then(|s| s.event_error(&event)) {
            return Ok(Update {
                failure: Some(failure),
                usage: responses::usage(&event["response"]),
                ..Update::default()
            });
        }
        if !event["error"].is_null() || event["type"] == "error" {
            let err = &event["error"];
            return Err(
                if err["code"] == 429
                    || err["status"] == "RESOURCE_EXHAUSTED"
                    || err["type"] == "rate_limit_error"
                    || err["code"] == "rate_limit_exceeded"
                    || event["code"] == "rate_limit_exceeded"
                {
                    RATE_LIMIT
                } else {
                    FAILED
                },
            );
        }
        if plan.is_some() && event["type"] == "codex.rate_limits" {
            return Ok(Update {
                plan: recovery::event_plan(&event),
                ..Default::default()
            });
        }
        match self {
            Stream::Chat(s) => s.accept(event),
            Stream::Responses(s) => s.accept(event),
            Stream::Anthropic(s) => s.accept(event),
            Stream::Google(s) => s.accept(event),
        }
    }

    fn finish(self, text: &str, chatgpt: bool) -> ResultOf<Reply> {
        let reply = match self {
            Stream::Chat(s) => s.finish(text)?,
            Stream::Responses(s) => s.finish(chatgpt)?,
            Stream::Anthropic(s) => s.finish()?,
            Stream::Google(s) => s.finish()?,
        };
        reply.validate(text)?;
        Ok(reply)
    }
}

async fn request_once(
    client: &Client,
    target: &Target,
    body: &Value,
    outcome: &mut AgentTurnOutcome,
    events: Option<&AgentEventCallback>,
    attempt: &mut recovery::Attempt,
) -> Result<Reply, Failure> {
    if target.chatgpt {
        subscription::validate(&target.url, target.protocol, &target.api_key)?;
    }
    let (endpoint, mut stream) = match target.protocol {
        LlmProtocol::OpenaiCompletions => {
            ("chat/completions".into(), Stream::Chat(Default::default()))
        }
        LlmProtocol::OpenaiResponses => ("responses".into(), Stream::Responses(Default::default())),
        LlmProtocol::AnthropicMessages => (
            "messages".into(),
            Stream::Anthropic(anthropic::Messages::new(target.deepseek)),
        ),
        LlmProtocol::GoogleGenerativeAi => {
            let id = &target.model.id;
            if id.is_empty()
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
            {
                return Err("Invalid Google model ID.".into());
            }
            (
                format!("models/{id}:streamGenerateContent?alt=sse"),
                Stream::Google(google::Google::new(outcome.tool_calls.len())),
            )
        }
    };
    let req = client.post(format!("{}/{endpoint}", target.url.trim_end_matches('/')));
    let mut response = authenticate(req, target.protocol, &target.api_key)
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .json(body)
        .send()
        .await
        .map_err(|e| {
            attempt.retryable = e.is_timeout() || e.is_connect() || e.is_request();
            if e.is_timeout() {
                TIMEOUT
            } else {
                "Cannot connect to the model service."
            }
        })?;
    attempt.headers(&response, target.chatgpt, outcome);
    if !response.status().is_success() {
        return Err(if target.chatgpt {
            subscription::http_failure(response, &target.api_key).await
        } else {
            http_error(response.status().as_u16()).into()
        });
    }
    let plan = target
        .chatgpt
        .then(|| subscription::Diagnostics::new(&response, &target.api_key));
    let mut decoder = Decoder::default();
    let mut meter_snapshot = TokenUsage::default();
    let mut early_started = std::collections::HashSet::new();
    let allow_early_prototype = events.is_some()
        && body.get("tools").is_some()
        && target.prototype_store.is_some()
        && target.prototype_publish;
    let mut received = 0;
    let start = outcome.answer_text.len();
    while let Some(chunk) = response.chunk().await.map_err(|e| {
        attempt.retryable = received == 0;
        if e.is_timeout() {
            TIMEOUT
        } else {
            INTERRUPTED
        }
    })? {
        received += chunk.len();
        if received > MAX_RESPONSE_BYTES {
            return Err(TOO_LARGE.into());
        }
        for byte in chunk {
            let Some(data) = decoder.push(byte)? else {
                continue;
            };
            let update = stream.accept(&data, plan.as_ref())?;
            if let Some(usage) = update.usage {
                attempt.usage(outcome, &mut meter_snapshot, usage);
            }
            if let Some(snapshot) = update.plan {
                outcome.footprint.builtin_meter.get_or_insert_default().plan = Some(snapshot);
            }
            if let Some(failure) = update.failure {
                return Err(failure);
            }
            if allow_early_prototype {
                for started in update.tool_starts {
                    if !outcome
                        .tool_calls
                        .iter()
                        .any(|existing| existing.call_id == started.id)
                        && early_started.insert(started.id.clone())
                    {
                        if let Some(tx) = events {
                            let tool_call = ollie_core::ToolCallRecord {
                                parent_call_id: None,
                                call_id: started.id,
                                name: started.name,
                                kind: ollie_core::ToolCallKind::Other,
                                input_summary: "Generating interactive prototype…".into(),
                                output_preview: String::new(),
                                status: ollie_core::ToolCallStatus::Running,
                                started_at: ollie_core::now_rfc3339(),
                                completed_at: None,
                            };
                            let _ = tx
                                .send(AgentRuntimeEvent::ToolCallStarted { tool_call })
                                .await;
                        }
                    }
                }
            }
            if !update.text.is_empty() {
                outcome.answer_text.push_str(&update.text);
                if let Some(tx) = events {
                    let _ = tx
                        .send(AgentRuntimeEvent::TextDelta { delta: update.text })
                        .await;
                }
            }
            if update.done {
                let mut reply = stream
                    .finish(&outcome.answer_text[start..], target.chatgpt)
                    .map_err(Failure::from)?;
                reply.early_started = early_started;
                return Ok(reply);
            }
        }
    }
    attempt.retryable = received == 0;
    Err(INTERRUPTED.into())
}
