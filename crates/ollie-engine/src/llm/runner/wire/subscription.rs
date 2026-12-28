//! Sign in with ChatGPT is a fixed public route. Never follow a redirect,
//! forward this credential to a gateway, or reflect diagnostic text upstream.
use super::{Failure, LlmProtocol, Value};
use ollie_core::OPENAI_BASE_URL;
use reqwest::Response;
use std::time::Duration;

pub(in crate::llm) fn validate(
    url: &str,
    protocol: LlmProtocol,
    key: &str,
) -> Result<(), &'static str> {
    let allowed = url == OPENAI_BASE_URL;
    // Only the in-process HTTP fixture and its non-secret key can opt out.
    #[cfg(test)]
    let allowed = allowed
        || (key == super::super::tests::KEY
            && url
                .strip_prefix("http://127.0.0.1:")
                .and_then(|s| s.strip_suffix("/v1"))
                .is_some_and(|port| port.parse::<u16>().is_ok()));
    if !allowed || protocol != LlmProtocol::OpenaiResponses || key.trim().is_empty() {
        return Err("Invalid ChatGPT endpoint, protocol or account.");
    }
    Ok(())
}

pub(super) struct Diagnostics<'a> {
    code: u16,
    request_id: Option<String>,
    key: &'a str,
}

impl<'a> Diagnostics<'a> {
    pub(super) fn new(response: &Response, key: &'a str) -> Self {
        let request_id = response
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .filter(|s| {
                s.len() <= 96
                    && !s.contains(key)
                    && ((s.starts_with("req_")
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
                        || uuid::Uuid::parse_str(s).is_ok())
            })
            .map(str::to_owned);
        Self {
            code: response.status().as_u16(),
            request_id,
            key,
        }
    }

    pub(super) fn event_error(&self, event: &Value) -> Option<Failure> {
        if !event["response"]["error"].is_null() || event["type"] == "response.failed" {
            Some(self.failure(&event["response"]["error"], "response.failed"))
        } else if !event["error"].is_null() {
            Some(self.failure(&event["error"], "error"))
        } else if event["type"] == "error" {
            Some(self.failure(event, "error"))
        } else {
            None
        }
    }

    fn failure(&self, error: &Value, shape: &str) -> Failure {
        let code = error["code"].as_str().unwrap_or_default();
        let mut known = true;
        let hint = match code {
            "subscription_sharing_user_not_eligible" => "This account or workspace cannot use the ChatGPT plan for this app.",
            "subscription_sharing_usage_limit_exceeded" => "ChatGPT usage limit reached. Check https://chatgpt.com/settings/usage before sending again.",
            "subscription_sharing_usage_unavailable" => "ChatGPT usage could not be checked. Try again later.",
            "subscription_sharing_user_unavailable" => "ChatGPT account or workspace details are temporarily unavailable. Try again later.",
            "subscription_sharing_unsupported_capability" => "The selected ChatGPT model, input or tool is unsupported. Change the selection before retrying.",
            "subscription_sharing_route_not_supported" => "This operation is unavailable through the ChatGPT plan endpoint.",
            "subscription_sharing_invalid_user" => "ChatGPT could not verify the selected account. Check the account connection.",
            "chatpass_v2_scope_not_authorized" | "chatpass_v2_invalid_authorization_context" => "ChatGPT plan access is not authorized. Check the app and permission grant.",
            "rate_limit_exceeded" => "ChatGPT rate limit reached. Try again later.",
            "context_length_exceeded" => super::super::CONTEXT_FULL,
            "model_not_found" => "Refresh the ChatGPT model list and choose an available model.",
            _ => {
                known=false;
                match self.code {
                    401 => "Check the selected ChatGPT account and permission to use its plan.",
                    403 => "ChatGPT plan access was blocked. Check policy, region and permissions.",
                    429 => "ChatGPT rate limit reached. Try again later.",
                    503 => "The ChatGPT plan route is unavailable or not enabled. Try again later.",
                    200..=299 => super::FAILED,
                    code => super::http_error(code),
                }
            }
        };
        let mut fields = vec![format!("HTTP {}", self.code), shape.into()];
        if known {
            fields.push(code.into());
        }
        // Limit diagnostic parameters to known request field names and indexes.
        if let Some(param) = error["param"].as_str().filter(|s| {
            !s.is_empty()
                && s.len() <= 96
                && !s.contains(self.key)
                && s.split(['.', '[', ']']).all(|p| {
                    matches!(
                        p,
                        "tools"
                            | "input"
                            | "model"
                            | "reasoning"
                            | "effort"
                            | "type"
                            | "content"
                            | "service_tier"
                            | "instructions"
                            | "include"
                            | "image_url"
                            | "max_output_tokens"
                            | "name"
                            | "namespace"
                    ) || p.bytes().all(|b| b.is_ascii_digit())
                })
        }) {
            fields.push(format!("param={param}"));
        }
        if let Some(id) = &self.request_id {
            fields.push(id.clone());
        }
        Failure {
            message: format!("{hint} ({})", fields.join(", ")),
            rate_limited: self.code == 429
                || matches!(
                    code,
                    "subscription_sharing_usage_limit_exceeded" | "rate_limit_exceeded"
                ),
        }
    }
}

pub(in crate::llm) async fn http_failure(mut response: Response, key: &str) -> Failure {
    let diagnostic = Diagnostics::new(&response, key);
    let read = async {
        let mut bytes = vec![];
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > 64 * 1024 {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice::<Value>(&bytes).ok()
    };
    let body = tokio::time::timeout(Duration::from_secs(3), read)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    if body["error"].is_object() {
        diagnostic.failure(&body["error"], "error")
    } else if body.get("detail").is_some() {
        diagnostic.failure(&Value::Null, "detail")
    } else {
        diagnostic.failure(&Value::Null, "request failed")
    }
}
