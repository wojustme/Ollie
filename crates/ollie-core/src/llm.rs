//! Public configuration. Authentication material must never be part of these DTOs.
use serde::{Deserialize, Serialize};

pub const OLLIE_AGENT_ID: &str = "ollie";
pub const CHATGPT_PROVIDER_ID: &str = "chatgpt";
pub const DEEPSEEK_PROVIDER_ID: &str = "deepseek";
pub const DEEPSEEK_BASE_URL: &str = "https://api.deepseek.com";
pub const DEEPSEEK_ANTHROPIC_BASE_URL: &str = "https://api.deepseek.com/anthropic/v1";
const DEEPSEEK_EFFORTS: [&str; 4] = ["none", "low", "high", "max"];
pub const OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
const EFFORTS: [&str; 3] = ["low", "medium", "high"];

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LlmProtocol {
    // P0 connections have no protocol field. Never migrate these to a different API.
    #[default]
    OpenaiCompletions,
    OpenaiResponses,
    AnthropicMessages,
    GoogleGenerativeAi,
}

impl LlmProtocol {
    pub fn deepseek_base_url(self) -> Option<&'static str> {
        match self {
            Self::OpenaiCompletions => Some(DEEPSEEK_BASE_URL),
            Self::AnthropicMessages => Some(DEEPSEEK_ANTHROPIC_BASE_URL),
            _ => None,
        }
    }

    // Check the wire format here. LlmProvider::effort_options and each
    // model's enabled levels further restrict what a connection can send.
    pub fn supports_effort(self, effort: &str) -> bool {
        EFFORTS.contains(&effort)
            || (matches!(self, Self::OpenaiCompletions | Self::AnthropicMessages)
                && DEEPSEEK_EFFORTS.contains(&effort))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LlmModel {
    pub id: String,
    pub name: String,
    pub context: u32,
    pub tools: bool,
    pub enabled: bool,
    #[serde(default)]
    pub vision: bool,
    #[serde(default)]
    pub efforts: Vec<String>,
}

impl LlmModel {
    pub fn supports_effort(&self, effort: &str) -> bool {
        self.efforts.iter().any(|e| e == effort)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LlmProvider {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub protocol: LlmProtocol,
    /// Opaque credential generation. Rotating a key invalidates old delivery targets.
    pub version: String,
    pub connected: bool,
    pub models: Vec<LlmModel>,
}

/// Known capabilities apply only to the official preset. An older gateway
/// using the same model IDs retains its user-configured metadata.
pub fn deepseek_model(id: &str) -> Option<LlmModel> {
    let (name, vision) = match id {
        "deepseek-flash" => ("DeepSeek Flash", true),
        "deepseek-v4-pro" => ("DeepSeek V4 Pro", false),
        _ => return None,
    };
    Some(LlmModel {
        id: id.into(),
        name: name.into(),
        context: 1_048_576,
        tools: true,
        enabled: true,
        vision,
        efforts: DEEPSEEK_EFFORTS.into_iter().map(str::to_owned).collect(),
    })
}

impl LlmProvider {
    pub fn effort_options(&self) -> &'static [&'static str] {
        if self.id == DEEPSEEK_PROVIDER_ID {
            &DEEPSEEK_EFFORTS
        } else {
            &EFFORTS
        }
    }

    /// Matches JSON.stringify([provider.id, provider.version, model.id]) in the UI.
    pub fn model_key(&self, model: &LlmModel) -> String {
        serde_json::json!([self.id, self.version, model.id]).to_string()
    }
}

/// The opaque, local account selector is distinct from the OAuth client ID.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatgptAccount {
    pub id: String,
    pub label: String,
    pub signed_in: bool,
    pub sharing: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatgptStatus {
    pub accounts: Vec<ChatgptAccount>,
    pub active_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatgptResult {
    pub config: LlmConfig,
    pub welcome: bool,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfig {
    #[serde(default)]
    pub chatgpt: ChatgptStatus,
    pub providers: Vec<LlmProvider>,
    pub primary: String,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

fn preset(
    id: &str,
    name: &str,
    url: &str,
    protocol: LlmProtocol,
    model_id: &str,
    model_name: &str,
    context: u32,
) -> LlmProvider {
    LlmProvider {
        id: id.into(),
        name: name.into(),
        url: url.into(),
        protocol,
        connected: false,
        version: String::new(),
        models: vec![LlmModel {
            id: model_id.into(),
            name: model_name.into(),
            context,
            tools: true,
            vision: true,
            enabled: true,
            efforts: EFFORTS.into_iter().map(str::to_owned).collect(),
        }],
    }
}

impl Default for LlmConfig {
    fn default() -> Self {
        Self {
            chatgpt: ChatgptStatus::default(),
            primary: String::new(),
            reasoning_effort: None,
            providers: vec![
                preset(
                    "openai",
                    "OpenAI",
                    OPENAI_BASE_URL,
                    LlmProtocol::OpenaiResponses,
                    "gpt-5.4-mini",
                    "GPT-5.4 mini",
                    400_000,
                ),
                preset(
                    "anthropic",
                    "Anthropic",
                    "https://api.anthropic.com/v1",
                    LlmProtocol::AnthropicMessages,
                    "claude-sonnet-4-6",
                    "Claude Sonnet 4.6",
                    1_000_000,
                ),
                preset(
                    "google",
                    "Google",
                    "https://generativelanguage.googleapis.com/v1beta",
                    LlmProtocol::GoogleGenerativeAi,
                    "gemini-3.5-flash-lite",
                    "Gemini 3.5 Flash-Lite",
                    1_048_576,
                ),
                LlmProvider {
                    id: CHATGPT_PROVIDER_ID.into(),
                    name: "ChatGPT".into(),
                    url: OPENAI_BASE_URL.into(),
                    protocol: LlmProtocol::OpenaiResponses,
                    connected: false,
                    version: String::new(),
                    models: vec![],
                },
                LlmProvider {
                    id: DEEPSEEK_PROVIDER_ID.into(),
                    name: "DeepSeek".into(),
                    url: DEEPSEEK_BASE_URL.into(),
                    protocol: LlmProtocol::OpenaiCompletions,
                    connected: false,
                    version: String::new(),
                    models: ["deepseek-flash", "deepseek-v4-pro"]
                        .into_iter()
                        .filter_map(deepseek_model)
                        .collect(),
                },
            ],
        }
    }
}

impl LlmConfig {
    /// Keep saved provider order, versioned targets and user edits across upgrades.
    pub fn ensure_presets(&mut self) {
        for preset in Self::default().providers {
            if !self.providers.iter().any(|p| p.id == preset.id) {
                self.providers.push(preset);
            }
        }
    }

    pub fn resolve(&self, key: &str) -> Option<(&LlmProvider, &LlmModel)> {
        let [id, version, model_id]: [String; 3] = serde_json::from_str(key).ok()?;
        if id == CHATGPT_PROVIDER_ID
            && !self.chatgpt.accounts.iter().any(|account| {
                Some(&account.id) == self.chatgpt.active_id.as_ref()
                    && account.signed_in
                    && account.sharing
            })
        {
            return None;
        }
        let p = self
            .providers
            .iter()
            .find(|p| p.id == id && p.connected && !version.is_empty() && p.version == version)?;
        let m = p.models.iter().find(|m| m.enabled && m.id == model_id)?;
        (p.model_key(m) == key).then_some((p, m))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn p0_connection_keeps_its_protocol_identity_and_capabilities() {
        let key = r#"["openai","old","gpt-4.1-mini"]"#;
        let mut config: LlmConfig = serde_json::from_value(serde_json::json!({
            "primary": key, "providers": [{
                "id":"openai", "name":"OpenAI","url":OPENAI_BASE_URL,
                "version":"old","connected":true,"models":[{
                    "id":"gpt-4.1-mini","name":"My model","context":8192,"enabled":true,"tools":true
                }]
            }]
        }))
        .unwrap();
        config.ensure_presets();
        config.ensure_presets();
        assert_eq!(config.providers.len(), 5);
        assert_eq!(config.primary, key);
        assert_eq!(config.reasoning_effort, None);
        let (p, m) = config.resolve(key).unwrap();
        assert_eq!(p.protocol, LlmProtocol::OpenaiCompletions);
        assert_eq!(m.context, 8192);
        assert!(m.tools && !m.vision && m.efforts.is_empty());
        assert_eq!(
            serde_json::to_value(p.protocol).unwrap(),
            "openai-completions"
        );
    }

    #[test]
    fn deepseek_preset_does_not_take_over_a_saved_gateway() {
        let mut config = LlmConfig::default();
        let mut custom = config.providers.pop().unwrap();
        assert_eq!(custom.id, DEEPSEEK_PROVIDER_ID);
        assert_eq!(custom.models.len(), 2);
        assert!(custom.models[0].vision && !custom.models[1].vision);
        custom.id = "f20358c6-b53c-438c-9e8d-7513eca1e844".into();
        custom.url = "https://gateway.example/v1".into();
        custom.connected = true;
        custom.version = "old".into();
        custom.models[0].efforts = vec!["medium".into()];
        config.primary = custom.model_key(&custom.models[0]);
        config.providers.push(custom.clone());
        config.ensure_presets();
        config.ensure_presets();
        let (saved, m) = config.resolve(&config.primary).unwrap();
        assert_eq!(saved, &custom);
        assert!(m.supports_effort("medium"));
        let preset = config.providers.last().unwrap();
        assert_eq!(config.providers.len(), 6);
        assert_eq!(preset.id, DEEPSEEK_PROVIDER_ID);
        assert!(!preset.connected && preset.version.is_empty());
        assert_eq!(preset.url, DEEPSEEK_BASE_URL);
        assert!(preset
            .models
            .iter()
            .all(|m| m.tools && m.context == 1_048_576 && m.efforts == DEEPSEEK_EFFORTS));
    }

    #[test]
    fn new_presets_have_explicit_protocols_and_no_keys() {
        let config = LlmConfig::default();
        assert!(config.primary.is_empty());
        assert!(config
            .providers
            .iter()
            .all(|p| !p.connected && p.version.is_empty()));
        let protocols: Vec<_> = config.providers.iter().map(|p| p.protocol).collect();
        assert_eq!(
            serde_json::to_value(protocols).unwrap(),
            serde_json::json!([
                "openai-responses",
                "anthropic-messages",
                "google-generative-ai",
                "openai-responses",
                "openai-completions"
            ])
        );
    }
}
