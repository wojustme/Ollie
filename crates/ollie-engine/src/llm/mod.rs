//! Local, in-process agent. The HTTP target is never passed to the CLI or SSH runtime.
mod config;
pub(super) mod runner;

use crate::OllieEngine;
use base64::Engine as _;
pub(super) use config::State;
use ollie_core::{
    attachments::{read_blob, validate_limits},
    AttachmentRef, LlmModel, LlmProtocol, OllieError, OllieResult, OLLIE_AGENT_ID,
};

// Deliberately neither Debug nor Serialize.
pub(super) struct Target {
    pub(super) deepseek: bool,
    pub(super) chatgpt: bool,
    pub(super) chatgpt_session: Option<ollie_agents::CancellationToken>,
    pub(super) protocol: LlmProtocol,
    pub(super) url: String,
    // Validated, ephemeral data URLs for this message only.
    pub(super) images: Vec<String>,
    pub(super) api_key: String,
    pub(super) model: LlmModel,
    pub(super) allow_read: bool,
    pub(super) extended_read: bool,
}

pub(super) fn validate_input(
    protocol: LlmProtocol,
    model: &LlmModel,
    effort: Option<&str>,
    files: &[AttachmentRef],
) -> OllieResult<()> {
    if effort.is_some_and(|e| !protocol.supports_effort(e) || !model.supports_effort(e)) {
        return Err(OllieError::InvalidInput(
            "此模型不支持所选推理强度。 / Unsupported reasoning effort for this model.".into(),
        ));
    }
    validate_limits(files)?;
    for file in files {
        if !model.vision
            || !matches!(
                file.mime_type.as_str(),
                "image/png" | "image/jpeg" | "image/webp"
            )
        {
            return Err(OllieError::InvalidInput(
                "请选择支持图片的模型并使用 PNG、JPEG 或 WebP 图片。 / Choose a vision model and attach PNG, JPEG or WebP images.".into(),
            ));
        }
        // The Messages API caps each encoded image at 10 MB.
        if protocol == LlmProtocol::AnthropicMessages && file.size_bytes > 7_500_000 {
            return Err(OllieError::InvalidInput(
                "Anthropic 图片大小不能超过 7.5 MB。 / Each Anthropic image must be at most 7.5 MB.".into(),
            ));
        }
    }
    Ok(())
}

impl Target {
    /// Only called after authenticating receipts against the local staging table.
    /// Hash the bytes we actually encode so a replaced file cannot be transmitted.
    pub(super) async fn prepare_input(
        &mut self,
        effort: Option<&str>,
        files: &[AttachmentRef],
    ) -> OllieResult<()> {
        validate_input(self.protocol, &self.model, effort, files)?;
        if !files.is_empty() {
            let files = files.to_vec();
            self.images = tokio::task::spawn_blocking(move || {
                files
                    .iter()
                    .map(|file| {
                        let bytes = read_blob(file)?;
                        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
                        Ok(format!("data:{};base64,{data}", file.mime_type))
                    })
                    .collect::<OllieResult<_>>()
            })
            .await
            .map_err(|_| OllieError::Storage("Cannot prepare attached images.".into()))??;
        }
        Ok(())
    }
}

impl OllieEngine {
    pub(super) fn is_llm_agent(&self, agent_id: &str) -> OllieResult<bool> {
        // An existing custom CLI with this ID retains its identity even if disabled.
        Ok(agent_id == OLLIE_AGENT_ID
            && !self
                .store
                .list_custom_agents()?
                .iter()
                .any(|a| a.agent_id == OLLIE_AGENT_ID))
    }
}
