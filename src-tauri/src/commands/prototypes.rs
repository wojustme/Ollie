//! Main-window preview, immutable restore and explicit native save dialog.
use crate::{commands::err_to_ipc, engine::OllieEngine};
use ollie_core::{
    slugify_prototype_filename, IpcError, PromotePrototypeResult, PrototypeRevision,
    PrototypeSummary,
};
use std::sync::Arc;
use tauri::{State, WebviewWindow};

fn ensure_main(window: &WebviewWindow) -> Result<(), IpcError> {
    if window.label() != "main" {
        return Err(IpcError::permission_denied(
            "Prototypes are only available in the main window.",
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn list_prototypes(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<Vec<PrototypeSummary>, IpcError> {
    ensure_main(&window)?;
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.list_prototypes(&thread_id))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn get_prototype(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    prototype_id: String,
    version: u32,
) -> Result<PrototypeRevision, IpcError> {
    ensure_main(&window)?;
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.get_prototype(&thread_id, &prototype_id, version))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn restore_prototype(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    prototype_id: String,
    version: u32,
    base_version: u32,
) -> Result<PrototypeSummary, IpcError> {
    ensure_main(&window)?;
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || {
        engine.restore_prototype(&thread_id, &prototype_id, version, base_version)
    })
    .await
    .map_err(IpcError::internal)?
    .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn rename_prototype(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    prototype_id: String,
    title: String,
) -> Result<PrototypeSummary, IpcError> {
    ensure_main(&window)?;
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.rename_prototype(&thread_id, &prototype_id, &title))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn delete_prototype(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    prototype_id: String,
) -> Result<usize, IpcError> {
    ensure_main(&window)?;
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.delete_prototype(&thread_id, &prototype_id))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn promote_prototype_to_project(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    prototype_id: String,
    version: u32,
    project_id: String,
    thread_title: Option<String>,
) -> Result<PromotePrototypeResult, IpcError> {
    ensure_main(&window)?;
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || {
        engine.promote_prototype_to_project(
            &thread_id,
            &prototype_id,
            version,
            &project_id,
            thread_title.as_deref(),
        )
    })
    .await
    .map_err(IpcError::internal)?
    .map_err(err_to_ipc)
}

fn export_bytes(html: &str, png: Option<String>) -> Result<(&'static str, Vec<u8>), IpcError> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    if let Some(png) = png {
        if png.len() > 6 * 1024 * 1024 {
            return Err(IpcError::invalid_input("PNG exceeds export size limit."));
        }
        let bytes = STANDARD.decode(png).map_err(IpcError::invalid_input)?;
        if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err(IpcError::invalid_input("Invalid PNG."));
        }
        return Ok(("png", bytes));
    }
    // Only encoded data crosses into the offline shell. Keep the sandbox and
    // run the document with the same policy as the custom-protocol response.
    let policy: serde_json::Value =
        serde_json::from_str(include_str!("../../../src/prototypes/policy.json"))
            .map_err(IpcError::internal)?;
    let runner = include_str!("../../../public/prototype-frame.html").replacen(
        "<head>",
        &format!(
            "<head><meta http-equiv=\"Content-Security-Policy\" content=\"{}\">",
            policy["csp"].as_str().unwrap()
        ),
        1,
    );
    let page = include_str!("../../../src/prototypes/standalone.html")
        .replace("__DOCUMENT__", &STANDARD.encode(html))
        .replace("__RUNNER__", &STANDARD.encode(runner));
    Ok(("html", page.into_bytes()))
}

#[tauri::command]
pub async fn export_prototype(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    prototype_id: String,
    version: u32,
    png: Option<String>,
) -> Result<bool, IpcError> {
    use tauri_plugin_dialog::DialogExt;
    ensure_main(&window)?;
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || {
        let item = engine
            .get_prototype(&thread_id, &prototype_id, version)
            .map_err(err_to_ipc)?;
        let (ext, bytes) = export_bytes(&item.html, png)?;
        let Some(file) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name(slugify_prototype_filename(&item.summary.title, version, ext))
            .add_filter(ext.to_uppercase(), &[ext])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = file.into_path().map_err(IpcError::invalid_input)?;
        if !path
            .extension()
            .is_some_and(|value| value.eq_ignore_ascii_case(ext))
        {
            return Err(IpcError::invalid_input(format!("Choose a .{ext} file.")));
        }
        std::fs::write(path, bytes).map_err(IpcError::internal)?;
        Ok(true)
    })
    .await
    .map_err(IpcError::internal)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_page_keeps_source_out_of_the_host() {
        let source = "</script><script>untrustedExample()</script>";
        let (ext, bytes) = export_bytes(source, None).unwrap();
        let page = String::from_utf8(bytes).unwrap();
        assert_eq!(ext, "html");
        assert!(page.contains("sandbox=\"allow-scripts\""));
        assert!(!page.contains("untrustedExample"));
        assert!(!page.contains("__DOCUMENT__"));
        assert!(export_bytes("", Some("YWJj".into())).is_err());
    }
}
