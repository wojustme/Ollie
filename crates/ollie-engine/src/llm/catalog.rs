//! Authenticated model discovery is explicit and read-only. A provider's list
//! is a set of candidates, never permission to replace the local catalogue.
use super::{runner::wire, valid_label, valid_model_id};
use ollie_core::{
    deepseek_model, LlmModel, LlmProtocol, LlmProvider, OllieError, OllieResult,
    CHATGPT_PROVIDER_ID, DEEPSEEK_PROVIDER_ID,
};
use serde_json::Value;
use std::{collections::HashSet, time::Duration};
use url::Url;

const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_MODELS: usize = 2048;
const MAX_PAGES: usize = 8;
const LIMIT: &str = "模型列表过大，请手动添加。 / Model list too large. Add a model manually.";
const INVALID: &str = "无法解析服务商模型列表。 / Invalid model list.";
const TIMEOUT: &str = "获取模型列表超时。 / Model listing timed out.";

pub(super) async fn list(provider: &LlmProvider, key: &str) -> OllieResult<Vec<LlmModel>> {
    tokio::time::timeout(Duration::from_secs(20), fetch(provider, key))
        .await
        .unwrap_or_else(|_| Err(TIMEOUT.into()))
        .map_err(|err| OllieError::Agent(err.message))
}

async fn fetch(provider: &LlmProvider, key: &str) -> Result<Vec<LlmModel>, wire::Failure> {
    let chatgpt = provider.id == CHATGPT_PROVIDER_ID;
    if chatgpt {
        wire::subscription::validate(&provider.url, provider.protocol, key)?;
    }
    let client = wire::client()?;
    let mut url = Url::parse(&provider.url).map_err(|_| INVALID)?;
    // Both fixed DeepSeek routes share the same account catalogue. Messages
    // uses x-api-key for inference, while GET /models uses bearer auth.
    let protocol = if provider.id == DEEPSEEK_PROVIDER_ID {
        url.set_path("/models");
        LlmProtocol::OpenaiCompletions
    } else {
        let path = format!("{}/models", url.path().trim_end_matches('/'));
        url.set_path(&path);
        provider.protocol
    };
    let mut left = MAX_BYTES;
    let mut models = vec![];
    let mut ids = HashSet::new();
    let mut cursors = HashSet::new();
    // Local gateways may accept one-letter placeholder keys. A substring
    // match for those would reject almost every legitimate display name.
    let echoes_key = |text: &str| text == key || (key.len() >= 8 && text.contains(key));
    for _ in 0..MAX_PAGES {
        let mut response = wire::authenticate(client.get(url.clone()), protocol, key)
            .send()
            .await
            .map_err(|_| "无法获取模型列表。 / Cannot reach model service.")?;
        if !response.status().is_success() {
            return Err(if chatgpt {
                wire::subscription::http_failure(response, key).await
            } else {
                wire::http_error(response.status().as_u16()).into()
            });
        }
        let mut body = vec![];
        while let Some(chunk) = response.chunk().await.map_err(|_| INVALID)? {
            left = left.checked_sub(chunk.len()).ok_or(LIMIT)?;
            body.extend_from_slice(&chunk);
        }
        let page: Value = serde_json::from_slice(&body).map_err(|_| INVALID)?;
        if page.get("error").is_some_and(|error| !error.is_null()) {
            return Err(INVALID.into());
        }
        if chatgpt {
            return plan_models(&page, key).map_err(wire::Failure::from);
        }
        let field = if protocol == LlmProtocol::GoogleGenerativeAi {
            "models"
        } else {
            "data"
        };
        for item in page[field].as_array().ok_or(INVALID)? {
            let Some(model) = parse_model(provider, item) else {
                continue;
            };
            // Reject responses which echo a credential in public metadata.
            if echoes_key(&model.id) || echoes_key(&model.name) {
                return Err(INVALID.into());
            }
            if ids.insert(model.id.clone()) {
                if models.len() == MAX_MODELS {
                    return Err(LIMIT.into());
                }
                models.push(model);
            }
        }
        let (parameter, cursor) = match protocol {
            LlmProtocol::GoogleGenerativeAi => ("pageToken", page["nextPageToken"].as_str()),
            _ if page["has_more"].as_bool() != Some(true) => return Ok(models),
            _ => {
                let name = if protocol == LlmProtocol::AnthropicMessages {
                    "after_id"
                } else {
                    "after"
                };
                let id = page["last_id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or(INVALID)?;
                (name, Some(id))
            }
        };
        let Some(cursor) = cursor.filter(|c| !c.is_empty()) else {
            return Ok(models);
        };
        // Do not follow pagination URLs or treat cursors as a URL. The only
        // mutable portion of the original endpoint is a single escaped value.
        if !valid_label(cursor, 4096) || !cursors.insert(cursor.to_owned()) || echoes_key(cursor) {
            return Err(INVALID.into());
        }
        url.query_pairs_mut().clear().append_pair(parameter, cursor);
    }
    Err(LIMIT.into())
}

// The account-specific catalogue uses models/slug, not the API-key data/id
// envelope. Visibility and ordering are authoritative for the active account.
fn plan_models(page: &Value, key: &str) -> Result<Vec<LlmModel>, &'static str> {
    let mut result = Vec::new();
    let mut ids = HashSet::new();
    for item in page["models"].as_array().ok_or(INVALID)? {
        if item["visibility"] != "list" {
            continue;
        }
        let id = item["slug"]
            .as_str()
            .filter(|s| valid_model_id(LlmProtocol::OpenaiResponses, s))
            .ok_or(INVALID)?;
        let name = item["display_name"]
            .as_str()
            .filter(|s| valid_label(s, 100))
            .ok_or(INVALID)?;
        if id.contains(key) || name.contains(key) || !ids.insert(id) {
            return Err(INVALID);
        }
        // Never save more models than the settings schema permits.
        if result.len() >= 128 {
            break;
        }
        let context = item["context_window"]
            .as_u64()
            .or_else(|| item["max_context_window"].as_u64())
            .filter(|n| (1024..=10_000_000).contains(n))
            .unwrap_or(128_000) as u32;
        let vision = item["input_modalities"]
            .as_array()
            .is_some_and(|inputs| inputs.iter().any(|v| v == "image"));
        let levels = item["supported_reasoning_levels"].as_array();
        let efforts = ["low", "medium", "high"]
            .into_iter()
            .filter(|effort| {
                levels.is_some_and(|values| {
                    values
                        .iter()
                        .any(|v| v == *effort || v["effort"] == *effort)
                })
            })
            .map(str::to_owned)
            .collect();
        result.push(LlmModel {
            id: id.into(),
            name: name.into(),
            context,
            vision,
            efforts,
            enabled: true,
            tools: item["supports_function_calling"] != false && item["supports_tools"] != false,
        });
    }
    // An authoritative empty list must clear the previous catalogue. A network
    // or parsing failure instead permits a retry with the last good snapshot.
    Ok(result)
}

fn parse_model(provider: &LlmProvider, item: &Value) -> Option<LlmModel> {
    let protocol = provider.protocol;
    let deepseek = provider.id == DEEPSEEK_PROVIDER_ID;
    let (id, label, context) = match protocol {
        LlmProtocol::GoogleGenerativeAi => {
            if item["supportedGenerationMethods"]
                .as_array()
                .is_some_and(|methods| !methods.iter().any(|v| v == "generateContent"))
            {
                return None;
            }
            let id = item["name"].as_str()?;
            (
                id.strip_prefix("models/").unwrap_or(id),
                &item["displayName"],
                &item["inputTokenLimit"],
            )
        }
        _ if deepseek => (item["id"].as_str()?, &item["name"], &item["context_window"]),
        LlmProtocol::AnthropicMessages => (
            item["id"].as_str()?,
            &item["display_name"],
            &item["max_input_tokens"],
        ),
        LlmProtocol::OpenaiCompletions | LlmProtocol::OpenaiResponses => {
            (item["id"].as_str()?, &item["name"], &item["context_length"])
        }
    };
    if !valid_model_id(protocol, id) {
        return None;
    }
    // Only the official preset can supply missing capabilities. A gateway
    // serving the same IDs may have different limits and features.
    let known = if deepseek { deepseek_model(id) } else { None };
    let max_context = known.as_ref().map_or(10_000_000, |m| m.context);
    let allow_images = known.as_ref().is_none_or(|m| m.vision);
    let mut model = known.unwrap_or_else(|| LlmModel {
        id: id.into(),
        name: id.chars().take(100).collect(),
        context: 8192,
        tools: false,
        vision: false,
        efforts: vec![],
        enabled: true,
    });
    if let Some(label) = label.as_str().filter(|s| valid_label(s, 100)) {
        model.name = label.into();
    }
    if let Some(tokens) = context.as_u64().filter(|n| (1024..=10_000_000).contains(n)) {
        model.context = max_context.min(tokens as u32);
    }
    // Keep unsupported and unspecified capabilities off. In particular, server
    // tools in the Claude catalogue do not imply client-side function calling.
    if deepseek {
        if let Some(inputs) = item["input_modalities"].as_array() {
            if !inputs.iter().any(|v| v == "text") {
                return None;
            }
            model.vision = allow_images && inputs.iter().any(|v| v == "image");
        }
        if item["output_modalities"]
            .as_array()
            .is_some_and(|outputs| !outputs.iter().any(|v| v == "text"))
        {
            return None;
        }
        if let Some(levels) = item["effort"]["supported_levels"].as_array() {
            // "none" disables thinking and is omitted from the list of thinking levels.
            model.efforts = provider
                .effort_options()
                .iter()
                .copied()
                .filter(|level| *level == "none" || levels.iter().any(|v| v == *level))
                .map(str::to_owned)
                .collect();
        }
    } else if protocol == LlmProtocol::OpenaiCompletions {
        // OpenRouter and compatible catalogues advertise these explicitly.
        // A generic "reasoning" flag gives no information about valid levels.
        model.vision = item["architecture"]["input_modalities"]
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v == "image"));
        model.tools = item["supported_parameters"]
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v == "tools"));
    } else if protocol == LlmProtocol::AnthropicMessages {
        let capabilities = &item["capabilities"];
        model.vision = capabilities["image_input"]["supported"] == true;
        let effort = &capabilities["effort"];
        if effort["supported"] == true {
            model.efforts = ["low", "medium", "high"]
                .into_iter()
                .filter(|level| {
                    protocol.supports_effort(level) && effort[*level]["supported"] == true
                })
                .map(str::to_owned)
                .collect();
        }
    }
    Some(model)
}

#[cfg(test)]
#[path = "catalog_tests.rs"]
mod tests;
