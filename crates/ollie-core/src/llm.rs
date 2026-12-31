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

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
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

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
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

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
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
    pub fn is_supported(&self) -> bool {
        matches!(self.id.as_str(), DEEPSEEK_PROVIDER_ID | CHATGPT_PROVIDER_ID)
    }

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
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatgptAccount {
    pub id: String,
    pub label: String,
    pub signed_in: bool,
    pub sharing: bool,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatgptStatus {
    pub accounts: Vec<ChatgptAccount>,
    pub active_id: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatgptResult {
    pub config: LlmConfig,
    pub welcome: bool,
    pub warning: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchProvider {
    Brave,
    Tavily,
}

/// Public identity of the optional search credential, including its generation.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchFallback {
    pub provider: SearchProvider,
    pub version: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfig {
    #[serde(default)]
    pub chatgpt: ChatgptStatus,
    pub providers: Vec<LlmProvider>,
    pub primary: String,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub search_fallback: Option<SearchFallback>,
}

impl Default for LlmConfig {
    fn default() -> Self {
        Self {
            chatgpt: ChatgptStatus::default(),
            primary: String::new(),
            reasoning_effort: None,
            search_fallback: None,
            providers: vec![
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
                LlmProvider {
                    id: CHATGPT_PROVIDER_ID.into(),
                    name: "ChatGPT".into(),
                    url: OPENAI_BASE_URL.into(),
                    protocol: LlmProtocol::OpenaiResponses,
                    connected: false,
                    version: String::new(),
                    models: vec![],
                },
            ],
        }
    }
}

impl LlmConfig {
    /// Expose only active presets. Never redirect a saved choice to a different account.
    pub fn ensure_presets(&mut self) {
        self.providers.retain(LlmProvider::is_supported);
        for preset in Self::default().providers {
            if !self.providers.iter().any(|p| p.id == preset.id) {
                self.providers.push(preset);
            }
        }
        self.clear_stale_defaults();
    }

    pub fn clear_stale_defaults(&mut self) {
        match self.resolve(&self.primary) {
            None => {
                self.primary.clear();
                self.reasoning_effort = None;
            }
            Some((_, model))
                if self
                    .reasoning_effort
                    .as_deref()
                    .is_some_and(|level| !model.supports_effort(level)) =>
            {
                self.reasoning_effort = None;
            }
            _ => {}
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
        let p = self.providers.iter().find(|p| {
            p.id == id
                && p.is_supported()
                && p.connected
                && !version.is_empty()
                && p.version == version
        })?;
        let m = p.models.iter().find(|m| m.enabled && m.id == model_id)?;
        (p.model_key(m) == key).then_some((p, m))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_connections_cannot_resolve_or_replace_a_preset() {
        for id in [
            "openai",
            "anthropic",
            "google",
            "f20358c6-b53c-438c-9e8d-7513eca1e844",
        ] {
            let mut config = LlmConfig::default();
            let mut legacy = config.providers.remove(0);
            legacy.id = id.into();
            legacy.version = "old".into();
            legacy.connected = true;
            config.primary = legacy.model_key(&legacy.models[0]);
            config.reasoning_effort = Some("high".into());
            config.providers.push(legacy);
            assert!(config.resolve(&config.primary).is_none());
            config.ensure_presets();
            config.ensure_presets();
            assert!(config.primary.is_empty() && config.reasoning_effort.is_none());
            assert_eq!(config.providers.len(), 2);
            assert_eq!(config.providers[1], LlmConfig::default().providers[0]);
        }
    }

    #[test]
    fn only_deepseek_and_chatgpt_are_available_on_first_use() {
        let config = LlmConfig::default();
        assert!(config.primary.is_empty());
        let [deepseek, chatgpt] = config.providers.as_slice() else {
            panic!("expected two presets");
        };
        assert!(config
            .providers
            .iter()
            .all(|p| !p.connected && p.version.is_empty()));
        assert_eq!(deepseek.id, DEEPSEEK_PROVIDER_ID);
        assert_eq!(deepseek.protocol, LlmProtocol::OpenaiCompletions);
        assert_eq!(deepseek.url, DEEPSEEK_BASE_URL);
        assert_eq!(deepseek.models.len(), 2);
        assert!(deepseek.models[0].vision && !deepseek.models[1].vision);
        assert!(deepseek
            .models
            .iter()
            .all(|m| m.tools && m.context == 1_048_576 && m.efforts == DEEPSEEK_EFFORTS));
        assert_eq!(chatgpt.id, CHATGPT_PROVIDER_ID);
        assert_eq!(chatgpt.protocol, LlmProtocol::OpenaiResponses);
        assert!(chatgpt.models.is_empty());
    }
}
