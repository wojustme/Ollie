//! Authenticate attachment receipts before any snapshot, CLI process or model request.
use ollie_core::{
    attachments::validate_limits, AttachmentRef, OllieError, OlliePaths, OllieResult,
};
use ollie_storage::OllieStore;
use std::sync::Arc;

pub(super) async fn validate_attachments(
    paths: &OlliePaths,
    store: &Arc<OllieStore>,
    attachments: &[AttachmentRef],
) -> OllieResult<()> {
    if attachments.is_empty() {
        return Ok(());
    }
    validate_limits(attachments)?;
    let store = Arc::clone(store);
    let dir = paths.blobs_dir();
    let attachments = attachments.to_owned();
    tokio::task::spawn_blocking(move || store.validate_staged_attachments(&dir, &attachments))
        .await
        .map_err(|error| OllieError::Storage(error.to_string()))?
}
