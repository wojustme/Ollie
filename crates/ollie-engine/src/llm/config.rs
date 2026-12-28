use super::{runner, Target};
#[path = "catalog.rs"]
mod catalog;
#[path = "chatgpt/mod.rs"]
mod chatgpt;
use ollie_core::{deepseek_model, CHATGPT_PROVIDER_ID, DEEPSEEK_PROVIDER_ID};
#[cfg(test)]
#[path = "integration_tests.rs"]
mod integration_tests;
use crate::OllieEngine;
use ollie_core::{LlmConfig, LlmModel, LlmProtocol, LlmProvider, OllieError, OllieResult};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    sync::Arc,
    time::{Duration, Instant},
};
use url::{Host, Url};
use uuid::Uuid;

const STALE: &str =
    "模型或连接已变更，请重新选择。 / Model or connection changed. Select it again.";
const VERIFY: &str = "请先测试当前连接。 / Test this connection before saving.";
const KEYCHAIN: &str = "无法访问系统凭据库，请解锁后重试。 / System credential store unavailable. Unlock it and try again.";

struct Verification {
    ticket: String,
    fingerprint: [u8; 32],
    created: Instant,
}

#[derive(Default)]
pub(crate) struct State {
    // Serialize credential and database changes. Never hold this guard during HTTP.
    verified: Mutex<Option<Verification>>,
    vault: Vault,
    chatgpt: chatgpt::Sessions,
}

fn invalid(msg: &str) -> OllieError {
    OllieError::InvalidInput(msg.into())
}

fn validate_url(value: &str) -> OllieResult<()> {
    let bad = || {
        invalid("请使用不含凭据、查询参数或锚点的 HTTPS 地址。 / Use HTTPS without credentials, query or fragment.")
    };
    if value.len() > 2048
        || value.contains(['\\', '?', '#'])
        || value
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(bad());
    }
    let authority = value
        .split_once("://")
        .and_then(|(_, rest)| rest.split('/').next())
        .ok_or_else(bad)?;
    if authority.is_empty() || authority.contains('@') {
        return Err(bad());
    }
    let url = Url::parse(value).map_err(|_| bad())?;
    let local = match url.host().ok_or_else(bad)? {
        Host::Domain(name) => name == "localhost",
        Host::Ipv4(ip) => ip.is_loopback(),
        Host::Ipv6(ip) => ip.is_loopback(),
    };
    let dev_loopback = cfg!(any(debug_assertions, test)) && local && url.scheme() == "http";
    if url.scheme() != "https" && !dev_loopback {
        return Err(bad());
    }
    Ok(())
}

fn valid_label(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.trim() == value
        && value.chars().count() <= max
        && !value.chars().any(char::is_control)
}

fn valid_model_id(protocol: LlmProtocol, id: &str) -> bool {
    valid_label(id, 200)
        && !id.chars().any(char::is_whitespace)
        && (protocol != LlmProtocol::GoogleGenerativeAi
            || (!matches!(id, "." | "..")
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))))
}

fn validate(p: &LlmProvider) -> OllieResult<()> {
    validate_url(&p.url)?;
    let permitted = match LlmConfig::default()
        .providers
        .iter()
        .find(|preset| preset.id == p.id)
    {
        Some(preset) => {
            let endpoint = match p.id.as_str() {
                DEEPSEEK_PROVIDER_ID => p.protocol.deepseek_base_url(),
                "openai" if p.protocol == LlmProtocol::OpenaiCompletions => {
                    Some(preset.url.as_str())
                }
                _ if p.protocol == preset.protocol => Some(preset.url.as_str()),
                _ => None,
            };
            p.name == preset.name && endpoint == Some(p.url.as_str())
        }
        None => Uuid::parse_str(&p.id).is_ok(),
    };
    if !permitted || !valid_label(&p.name, 60) || p.models.len() > 128 {
        return Err(invalid("Invalid service provider."));
    }
    let mut ids = HashSet::new();
    for m in &p.models {
        if !valid_model_id(p.protocol, &m.id)
            || !valid_label(&m.name, 100)
            || !(1024..=10_000_000).contains(&m.context)
            || !ids.insert(&m.id)
        {
            return Err(invalid(
                "Invalid model ID, name or context size, or duplicate model ID.",
            ));
        }
        if p.id == DEEPSEEK_PROVIDER_ID
            && deepseek_model(&m.id)
                .is_some_and(|known| (m.vision && !known.vision) || m.context > known.context)
        {
            return Err(invalid("该 DeepSeek 模型不支持此图片或上下文配置。 / Unsupported vision or context setting for this DeepSeek model."));
        }
        if m.efforts.len() > p.effort_options().len()
            || m.efforts.iter().enumerate().any(|(index, level)| {
                !p.effort_options().contains(&level.as_str()) || m.efforts[..index].contains(level)
            })
        {
            return Err(invalid("Unsupported or duplicate reasoning effort."));
        }
    }
    Ok(())
}

fn existing<'a>(config: &'a LlmConfig, p: &LlmProvider) -> OllieResult<Option<&'a LlmProvider>> {
    if p.id == CHATGPT_PROVIDER_ID {
        return Err(invalid(
            "请通过 ChatGPT 登录管理订阅。 / Use Sign in with ChatGPT to manage this connection.",
        ));
    }
    validate(p)?;
    let old = config.providers.iter().find(|q| q.id == p.id);
    // A pre-existing custom provider may already use a newly added preset name.
    if old.is_none_or(|q| q.name != p.name)
        && config
            .providers
            .iter()
            .any(|q| q.id != p.id && q.name.to_lowercase() == p.name.to_lowercase())
    {
        return Err(invalid("Provider name already in use."));
    }
    if old.map_or("", |q| q.version.as_str()) != p.version
        || old.is_some_and(|q| q.connected) != p.connected
    {
        return Err(invalid(STALE));
    }
    Ok(old)
}

fn key_input(key: Option<String>) -> OllieResult<Option<String>> {
    let Some(key) = key else { return Ok(None) };
    let key = key.trim();
    if key.is_empty() || key.len() > 2000 || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(invalid("Invalid API key."));
    }
    Ok(Some(key.to_owned()))
}

// Bind the system credential to an exact endpoint as well as the random generation.
// Neither changing a persisted URL nor changing a provider ID can redirect a stored key.
fn credential_id(p: &LlmProvider) -> String {
    let mut hash = Sha256::new();
    hash.update(p.version.as_bytes());
    hash.update([0]);
    hash.update(p.id.as_bytes());
    hash.update([0]);
    hash.update(p.url.as_bytes());
    // Preserve the original byte sequence for existing Chat Completions keys.
    match p.protocol {
        LlmProtocol::OpenaiCompletions => {}
        LlmProtocol::OpenaiResponses => hash.update(b"\0responses"),
        LlmProtocol::AnthropicMessages => hash.update(b"\0anthropic"),
        LlmProtocol::GoogleGenerativeAi => hash.update(b"\0google"),
    }
    hex::encode(hash.finalize())
}

#[cfg(not(test))]
type Vault = SystemVault;

#[cfg(any(not(test), target_os = "macos", windows))]
#[derive(Default)]
struct SystemVault;

#[cfg(any(not(test), target_os = "macos", windows))]
impl SystemVault {
    fn entry(p: &LlmProvider) -> OllieResult<keyring::Entry> {
        keyring::Entry::new("dev.ollie.desktop.llm", &credential_id(p))
            .map_err(|_| OllieError::Config(KEYCHAIN.into()))
    }
    fn read(&self, p: &LlmProvider) -> OllieResult<String> {
        Self::entry(p)?.get_password().map_err(|e| match e {
            keyring::Error::NoEntry => {
                invalid("未找到密钥，请重新连接。 / API key missing. Reconnect this provider.")
            }
            _ => OllieError::Config(KEYCHAIN.into()),
        })
    }
    fn write(&self, p: &LlmProvider, key: &str) -> OllieResult<()> {
        Self::entry(p)?
            .set_password(key)
            .map_err(|_| OllieError::Config(KEYCHAIN.into()))
    }
    fn remove(&self, p: &LlmProvider) -> OllieResult<()> {
        match Self::entry(p)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(OllieError::Config(KEYCHAIN.into())),
        }
    }
}

// The normal test suite never touches a developer's system credentials.
#[cfg(test)]
#[derive(Default)]
struct Vault {
    entries: Mutex<std::collections::HashMap<String, String>>,
    fail_write: std::sync::atomic::AtomicBool,
    fail_remove: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
impl Vault {
    fn read(&self, p: &LlmProvider) -> OllieResult<String> {
        self.entries
            .lock()
            .get(&credential_id(p))
            .cloned()
            .ok_or_else(|| invalid(KEYCHAIN))
    }
    fn write(&self, p: &LlmProvider, key: &str) -> OllieResult<()> {
        if self.fail_write.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(invalid(KEYCHAIN));
        }
        self.entries.lock().insert(credential_id(p), key.into());
        Ok(())
    }
    fn remove(&self, p: &LlmProvider) -> OllieResult<()> {
        if self.fail_remove.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(invalid(KEYCHAIN));
        }
        self.entries.lock().remove(&credential_id(p));
        Ok(())
    }
}

fn fingerprint(p: &LlmProvider, key: &str) -> OllieResult<[u8; 32]> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(p)?);
    hash.update(key.as_bytes());
    Ok(hash.finalize().into())
}

fn same_connection(saved: &LlmProvider, draft: &LlmProvider) -> bool {
    saved.connected && saved.url == draft.url && saved.protocol == draft.protocol
}

fn clear_stale_defaults(config: &mut LlmConfig) {
    match config.resolve(&config.primary) {
        None => {
            config.primary.clear();
            config.reasoning_effort = None;
        }
        Some((_, model))
            if config
                .reasoning_effort
                .as_deref()
                .is_some_and(|level| !model.supports_effort(level)) =>
        {
            config.reasoning_effort = None;
        }
        _ => {}
    }
}

impl OllieEngine {
    pub fn get_llm_config(&self) -> OllieResult<LlmConfig> {
        self.store.llm_config()
    }

    // Keychain APIs can block for desktop authorization. Keep them off the UI and
    // streaming runtimes, including during first send and while another turn runs.
    pub(crate) async fn llm_blocking<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&Self) -> OllieResult<T> + Send + 'static,
    ) -> OllieResult<T> {
        let engine = Arc::clone(self);
        tokio::task::spawn_blocking(move || work(&engine))
            .await
            .map_err(|_| OllieError::Config(KEYCHAIN.into()))?
    }

    // Caller holds the configuration lock. Both the probe and model discovery
    // may use a saved key only for the connection originally verified.
    fn draft_key(&self, provider: &LlmProvider, input: Option<String>) -> OllieResult<String> {
        let config = self.get_llm_config()?;
        let old = existing(&config, provider)?;
        if let Some(key) = key_input(input)? {
            return Ok(key);
        }
        let saved = old.filter(|p| same_connection(p, provider))
            .ok_or_else(|| invalid("请为当前地址和协议输入 API Key。 / Enter an API key for this endpoint and protocol."))?;
        self.llm.vault.read(saved)
    }

    pub async fn list_llm_models(
        self: &Arc<Self>,
        provider: LlmProvider,
        api_key: Option<String>,
    ) -> OllieResult<Vec<LlmModel>> {
        let (provider, key) = self
            .llm_blocking(move |engine| {
                let _lock = engine.llm.verified.lock();
                let key = engine.draft_key(&provider, api_key)?;
                Ok((provider, key))
            })
            .await?;
        catalog::list(&provider, &key).await
    }

    pub async fn test_llm_connection(
        self: &Arc<Self>,
        provider: LlmProvider,
        api_key: Option<String>,
        model_id: String,
    ) -> OllieResult<String> {
        let (target, fingerprint) = self
            .llm_blocking(move |engine| {
                let _lock = engine.llm.verified.lock();
                let api_key = engine.draft_key(&provider, api_key)?;
                let model = provider
                    .models
                    .iter()
                    .find(|m| m.id == model_id)
                    .ok_or_else(|| invalid("Unknown probe model."))?
                    .clone();
                let fingerprint = fingerprint(&provider, &api_key)?;
                Ok((
                    Target {
                        deepseek: provider.id == DEEPSEEK_PROVIDER_ID,
                        chatgpt: false,
                        chatgpt_session: None,
                        url: provider.url.trim_end_matches('/').into(),
                        protocol: provider.protocol,
                        images: vec![],
                        api_key,
                        model,
                        allow_read: false,
                        extended_read: false,
                    },
                    fingerprint,
                ))
            })
            .await?;
        runner::probe(&target).await.map_err(OllieError::Agent)?;
        let ticket = Uuid::new_v4().to_string();
        *self.llm.verified.lock() = Some(Verification {
            ticket: ticket.clone(),
            fingerprint,
            created: Instant::now(),
        });
        Ok(ticket)
    }

    pub async fn save_llm_provider(
        self: &Arc<Self>,
        mut provider: LlmProvider,
        api_key: Option<String>,
        ticket: Option<String>,
    ) -> OllieResult<LlmConfig> {
        self.llm_blocking(move |engine| {
            let mut verified = engine.llm.verified.lock();
            let mut config = engine.get_llm_config()?;
            let old = existing(&config, &provider)?.cloned();
            let key = key_input(api_key)?;
            let reconnect =
                old.as_ref().is_none_or(|p| !same_connection(p, &provider)) || key.is_some();
            if reconnect {
                let key = key
                    .as_deref()
                    .ok_or_else(|| invalid("Enter a new API key for this connection."))?;
                let signature = fingerprint(&provider, key)?;
                if !verified.as_ref().is_some_and(|v| {
                    ticket.as_ref() == Some(&v.ticket)
                        && v.created.elapsed() < Duration::from_secs(600)
                        && signature == v.fingerprint
                }) {
                    return Err(invalid(VERIFY));
                }
                provider.version = Uuid::new_v4().to_string();
                engine.llm.vault.write(&provider, key)?;
            }
            // Trust storage and verified credentials only, never the client's connected flag.
            provider.connected = true;
            let first = !config.providers.iter().any(|p| p.connected);
            if let Some(existing) = config.providers.iter_mut().find(|p| p.id == provider.id) {
                *existing = provider.clone();
            } else {
                config.providers.push(provider.clone());
            }
            if first {
                config.primary = provider
                    .models
                    .iter()
                    .find(|m| m.enabled)
                    .map(|m| provider.model_key(m))
                    .unwrap_or_default();
            }
            clear_stale_defaults(&mut config);
            if let Err(err) = engine.store.save_llm_config(&config) {
                if reconnect {
                    let _ = engine.llm.vault.remove(&provider);
                }
                return Err(err);
            }
            *verified = None;
            if let Some(previous) = old.filter(|p| reconnect && p.connected) {
                if engine.llm.vault.remove(&previous).is_err() {
                    tracing::warn!("Could not remove an obsolete LLM credential generation");
                }
            }
            Ok(config)
        })
        .await
    }

    pub async fn remove_llm_connection(
        self: &Arc<Self>,
        id: String,
        delete: bool,
    ) -> OllieResult<LlmConfig> {
        self.llm_blocking(move |engine| {
            let mut verified = engine.llm.verified.lock();
            let original = engine.get_llm_config()?;
            let mut config = original.clone();
            if id == CHATGPT_PROVIDER_ID {
                return Err(invalid("请通过 ChatGPT 退出登录。 / Use ChatGPT sign out."));
            }
            if delete && LlmConfig::default().providers.iter().any(|p| p.id == id) {
                return Err(invalid("Cannot remove the built-in provider."));
            }
            let p = config
                .providers
                .iter_mut()
                .find(|p| p.id == id)
                .ok_or_else(|| invalid(STALE))?;
            let previous = p.connected.then(|| p.clone());
            p.connected = false;
            p.version.clear();
            if delete {
                config.providers.retain(|p| p.id != id);
            }
            clear_stale_defaults(&mut config);
            // Never delete the only credential while the persisted connection
            // still depends on it. Callers share the configuration lock.
            engine.store.save_llm_config(&config)?;
            if let Some(previous) = previous {
                if let Err(err) = engine.llm.vault.remove(&previous) {
                    // Keep the original generation available for a retry.
                    engine.store.save_llm_config(&original)?;
                    return Err(err);
                }
            }
            *verified = None;
            Ok(config)
        })
        .await
    }

    pub async fn set_llm_defaults(
        self: &Arc<Self>,
        primary: String,
        reasoning_effort: Option<String>,
    ) -> OllieResult<LlmConfig> {
        self.llm_blocking(move |engine| {
            let _lock = engine.llm.verified.lock();
            let mut config = engine.get_llm_config()?;
            if !primary.is_empty() || reasoning_effort.is_some() {
                let (provider, model) = config.resolve(&primary).ok_or_else(|| invalid(STALE))?;
                if reasoning_effort.as_deref().is_some_and(|level| {
                    !provider.effort_options().contains(&level) || !model.supports_effort(level)
                }) {
                    return Err(invalid(
                        "不支持此推理强度。 / Unsupported reasoning effort.",
                    ));
                }
            }
            config.primary = primary;
            config.reasoning_effort = reasoning_effort;
            engine.store.save_llm_config(&config)?;
            Ok(config)
        })
        .await
    }

    pub(crate) async fn llm_target(
        self: &Arc<Self>,
        key: String,
        allow_read: bool,
    ) -> OllieResult<Target> {
        let (provider, model, api_key) = self
            .llm_blocking(move |engine| {
                let _lock = engine.llm.verified.lock();
                let config = engine.get_llm_config()?;
                let (p, m) = config.resolve(&key).ok_or_else(|| invalid(STALE))?;
                validate(p)?;
                if allow_read && !m.tools {
                    return Err(invalid("This model does not support project tools."));
                }
                // A plan connection can never use a key from the API vault.
                let key = (p.id != CHATGPT_PROVIDER_ID)
                    .then(|| engine.llm.vault.read(p))
                    .transpose()?;
                Ok((p.clone(), m.clone(), key))
            })
            .await?;
        let Some(api_key) = api_key else {
            return self
                .chatgpt_target(provider.version, model, allow_read)
                .await;
        };
        Ok(Target {
            deepseek: provider.id == DEEPSEEK_PROVIDER_ID,
            chatgpt: false,
            chatgpt_session: None,
            url: provider.url.trim_end_matches('/').into(),
            protocol: provider.protocol,
            images: vec![],
            api_key,
            model,
            allow_read,
            extended_read: false,
        })
    }
}
