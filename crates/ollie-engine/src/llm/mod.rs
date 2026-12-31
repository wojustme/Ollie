//! Local, in-process agent. The HTTP target is never passed to the CLI or SSH runtime.
mod config;
mod documents;
mod memory;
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
    pub(super) documents: String,
    pub(super) external: Option<Box<runner::External>>,
    pub(super) prototype_store: Option<std::sync::Arc<ollie_storage::OllieStore>>,
    pub(super) prototype_publish: bool,
    pub(super) api_key: String,
    pub(super) model: LlmModel,
    pub(super) allow_read: bool,
    pub(super) extended_read: bool,
    pub(super) allow_actions: bool,
    pub(super) planning: bool,
    pub(super) remote_session: Option<std::sync::Arc<crate::remote::RemoteAgentSession>>,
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
        if !file.mime_type.starts_with("image/") {
            documents::validate(file)?;
            continue;
        }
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
                "使用 Anthropic 格式时，单张图片不能超过 7.5 MB。 / The Anthropic format allows up to 7.5 MB per image.".into(),
            ));
        }
    }
    Ok(())
}

impl Target {
    pub(super) fn has_tools(&self) -> bool {
        self.model.tools
            && (self.allow_read
                || self.external.is_some()
                || self.planning
                || self.prototype_store.is_some())
    }

    // Plain chat keeps its role-preserving history and small prompt. Decide
    // from the user's text only, before injecting memory or attachments.
    pub(super) fn plan_for(&mut self, prompt: &str) {
        let text = prompt.to_lowercase();
        self.planning = self.can_plan()
            && (self.has_tools()
                || text.chars().nth(120).is_some()
                || text
                    .lines()
                    .filter(|line| !line.trim().is_empty())
                    .take(3)
                    .count()
                    == 3
                || [
                    "计划",
                    "规划",
                    "拆解",
                    "分步",
                    "步骤",
                    "先",
                    "然后",
                    "最后",
                    "并行",
                    "待办",
                    "todo",
                    "checklist",
                    "step by step",
                    "break down",
                    "first ",
                    "then ",
                    "and verify",
                ]
                .iter()
                .any(|s| text.contains(s))
                || text
                    .split(|c: char| !c.is_alphabetic())
                    .any(|word| matches!(word, "plan" | "steps" | "tasks")));
    }

    pub(super) fn can_plan(&self) -> bool {
        // Preserve the exact scope of legacy project messages. Planning has
        // no I/O and never grants any other tool.
        self.model.tools && (!self.allow_read || self.extended_read)
    }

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
            (self.images, self.documents) = tokio::task::spawn_blocking(move || {
                let mut images = Vec::new();
                let mut text = String::new();
                for file in &files {
                    let bytes = read_blob(file)?;
                    if file.mime_type.starts_with("image/") {
                        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
                        images.push(format!("data:{};base64,{data}", file.mime_type));
                    } else {
                        let part = documents::extract(file, &bytes)?;
                        text.push_str(&part);
                        if text.len() as u64 > ollie_core::attachments::MAX_INLINE_TEXT_TOTAL_BYTES {
                            return Err(OllieError::InvalidInput(
                                "附件提取的文字合计超过 128 KiB，请分开发送。 / Extracted text exceeds 128 KiB. Send fewer files.".into()
                            ));
                        }
                    }
                }
                Ok((images, text))
            })
            .await
            .map_err(|_| OllieError::Storage("无法解析附件。 / Cannot process attachments.".into()))??;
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
