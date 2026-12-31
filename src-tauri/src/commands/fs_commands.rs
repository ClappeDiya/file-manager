use crate::commands::file_ops_commands::{record_fs_ok, with_fs_failure_record};
use crate::core::error::AppError;
use crate::core::types::FileEntry;
use crate::fs_engine;
use crate::ledger::OperationLedger;

/// List directory contents, returning file entries sorted by name.
/// Delegates to the fs_engine module for actual filesystem access.
#[tauri::command]
pub async fn list_directory(path: String) -> Result<Vec<FileEntry>, AppError> {
    // Delegate to fs_engine (which implements FsOperations trait)
    fs_engine::list_directory_impl(&path)
}

/// Open a native folder picker dialog and return the selected path.
/// Uses the async callback pattern with a oneshot channel to avoid
/// blocking the tokio runtime (which deadlocks NSOpenPanel on macOS).
#[tauri::command]
pub async fn pick_folder(
    window: tauri::Window,
    title: Option<String>,
    default_path: Option<String>,
) -> Result<Option<String>, AppError> {
    use tauri_plugin_dialog::DialogExt;
    use tauri::Manager;

    let dialog = window.app_handle().dialog().file();

    // Set parent window — critical on macOS so the dialog appears
    // attached to the app window instead of behind it.
    #[cfg(any(windows, target_os = "macos"))]
    let dialog = dialog.set_parent(&window);

    let dialog = if let Some(t) = title {
        dialog.set_title(t)
    } else {
        dialog
    };
    // Open in the user's default folder (Settings › General) when given.
    let dialog = match default_path.filter(|p| std::path::Path::new(p).is_dir()) {
        Some(p) => dialog.set_directory(p),
        None => dialog,
    };

    // Use async pick_folder with a oneshot channel so we don't block
    // the tokio thread. blocking_pick_folder() can deadlock on macOS
    // when called from an async Tauri command.
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |folder| {
        let _ = tx.send(folder.map(|p| p.to_string()));
    });

    rx.await.map_err(|_| AppError::Internal {
        message: "Folder picker was cancelled or failed to respond".to_string(),
    })
}

/// Open a native file picker (multi-select) and return the chosen paths;
/// an empty list means the user cancelled. Same oneshot pattern as `pick_folder`.
#[tauri::command]
pub async fn pick_files(
    window: tauri::Window,
    title: Option<String>,
    default_path: Option<String>,
) -> Result<Vec<String>, AppError> {
    use tauri::Manager;
    use tauri_plugin_dialog::DialogExt;

    let dialog = window.app_handle().dialog().file();
    #[cfg(any(windows, target_os = "macos"))]
    let dialog = dialog.set_parent(&window);
    let dialog = if let Some(t) = title { dialog.set_title(t) } else { dialog };
    let dialog = match default_path.filter(|p| std::path::Path::new(p).is_dir()) {
        Some(p) => dialog.set_directory(p),
        None => dialog,
    };

    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.pick_files(move |files| {
        let _ = tx.send(files.unwrap_or_default().into_iter().map(|p| p.to_string()).collect::<Vec<_>>());
    });
    rx.await.map_err(|_| AppError::Internal {
        message: "File picker was cancelled or failed to respond".to_string(),
    })
}

/// Native "save as" dialog; `None` when cancelled. `default_name` pre-fills
/// the file name; `extensions` limits the file types offered.
#[tauri::command]
pub async fn pick_save_file(
    window: tauri::Window,
    title: Option<String>,
    default_name: Option<String>,
    extensions: Option<Vec<String>>,
) -> Result<Option<String>, AppError> {
    use tauri::Manager;
    use tauri_plugin_dialog::DialogExt;

    let dialog = window.app_handle().dialog().file();
    #[cfg(any(windows, target_os = "macos"))]
    let dialog = dialog.set_parent(&window);
    let dialog = if let Some(t) = title { dialog.set_title(t) } else { dialog };
    let dialog = if let Some(n) = default_name.filter(|n| !n.is_empty()) { dialog.set_file_name(n) } else { dialog };
    let exts: Vec<String> = extensions.unwrap_or_default();
    let dialog = if exts.is_empty() {
        dialog
    } else {
        let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
        dialog.add_filter("Archive", &refs)
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.save_file(move |path| {
        let _ = tx.send(path.map(|p| p.to_string()));
    });
    rx.await.map_err(|_| AppError::Internal { message: "Save dialog was cancelled or failed to respond".to_string() })
}

/// Maximum byte size for full-content text read/write. Matches the
/// `MAX_FILE_SIZE` constant in `src/components/text-editor.tsx` so
/// the backend and frontend agree on the 1 MB in-app-editor ceiling.
const TEXT_EDITOR_MAX_BYTES: u64 = 1024 * 1024;

/// Read a text file fully into a string for the in-app text editor
/// (iter 32). The 1 MB cap matches the editor's own limit and keeps
/// the tokio runtime from stalling on huge files. Invalid UTF-8 is
/// returned as lossy-decoded text so the editor can still display
/// and re-save it, but the caller should treat round-trip loss as a
/// known risk. File I/O runs on `spawn_blocking` to avoid blocking
/// async executors.
#[tauri::command]
pub async fn read_text_file_full(path: String) -> Result<String, AppError> {
    tokio::task::spawn_blocking(move || -> Result<String, AppError> {
        let p = std::path::Path::new(&path);
        let meta = std::fs::metadata(p).map_err(|e| {
            AppError::file_op(
                format!("Cannot read file metadata: {e}"),
                "Check that the file exists and is readable.",
            )
        })?;
        if meta.len() > TEXT_EDITOR_MAX_BYTES {
            return Err(AppError::validation(format!(
                "File too large for in-app editor: {} bytes (max {} bytes). Use an external editor.",
                meta.len(),
                TEXT_EDITOR_MAX_BYTES
            )));
        }
        let bytes = std::fs::read(p).map_err(|e| {
            AppError::file_op(
                format!("Cannot read file: {e}"),
                "Check file permissions and that the file is not locked.",
            )
        })?;
        Ok(String::from_utf8_lossy(&bytes).to_string())
    })
    .await
    .map_err(|e| AppError::internal(format!("Text-file read task failed: {e}")))?
}

/// Write a text file fully for the in-app editor (iter 32). Uses a
/// write-then-rename pattern so a crash mid-save leaves the original
/// file untouched rather than a zero-byte or half-written stub. The
/// temp file lives in the SAME directory as the destination so the
/// rename is guaranteed to be atomic on every POSIX filesystem and
/// on NTFS. The caller must pre-validate the 1 MB cap, but the
/// backend double-checks as a defence-in-depth gate.
///
/// Iter 35: now records every successful save in the unified
/// `OperationLedger` under kind `"edit_text"`. This makes in-app
/// edits visible to:
///   - the activity-timeline panel (iter 20 ledger tail poll)
///   - cross-pane refresh (same tail poll fires `dispatchRefresh`
///     on the path, so every pane viewing the file's parent dir
///     picks up the new mtime automatically)
///   - audit exports / undo history
/// The recording is fail-open by construction (see `record_fs_ok`),
/// so a transient ledger DB hiccup can never block the user's save.
/// Iter 36: a failed save is now recorded too, via the same
/// `_impl` + wrapper split the rest of the FS commands use.
#[tauri::command]
pub async fn write_text_file_full(
    path: String,
    content: String,
    ledger: tauri::State<'_, OperationLedger>,
) -> Result<(), AppError> {
    let paths = vec![path.clone()];
    let outcome = write_text_file_full_impl(path, content, &ledger).await;
    with_fs_failure_record(&ledger, "edit_text", &paths, outcome).await
}

pub async fn write_text_file_full_impl(
    path: String,
    content: String,
    ledger: &OperationLedger,
) -> Result<(), AppError> {
    if content.len() as u64 > TEXT_EDITOR_MAX_BYTES {
        return Err(AppError::validation(format!(
            "Content too large for in-app editor: {} bytes (max {} bytes).",
            content.len(),
            TEXT_EDITOR_MAX_BYTES
        )));
    }
    save_text_atomic(path, content, ledger).await
}

/// A transfer report can cover up to 100,000 files. Keep the editor's
/// smaller limit for interactive documents and bound report writes separately.
#[tauri::command]
pub async fn save_transfer_report(
    path: String,
    content: String,
    ledger: tauri::State<'_, OperationLedger>,
) -> Result<(), AppError> {
    let paths = [path.clone()];
    let outcome = save_transfer_report_impl(path, content, &ledger).await;
    with_fs_failure_record(&ledger, "edit_text", &paths, outcome).await
}

async fn save_transfer_report_impl(
    path: String,
    content: String,
    ledger: &OperationLedger,
) -> Result<(), AppError> {
    if !std::path::Path::new(&path)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return Err(AppError::validation(
            "Save the transfer report as a .json file.",
        ));
    }
    if content.len() > 256 * 1024 * 1024 {
        return Err(AppError::validation(
            "Report exceeds 256 MiB. Select a smaller transfer to export.",
        ));
    }
    save_text_atomic(path, content, ledger).await
}

async fn save_text_atomic(
    path: String,
    content: String,
    ledger: &OperationLedger,
) -> Result<(), AppError> {
    let path_for_rename = path.clone();
    tokio::task::spawn_blocking(move || -> Result<(), AppError> {
        let p = std::path::Path::new(&path_for_rename);
        let parent = p.parent().ok_or_else(|| {
            AppError::validation("Invalid file path: no parent directory".to_string())
        })?;
        use std::io::Write;
        // Each save owns a unique sibling. Dropping it cleans up failed writes.
        let write_error = |e: std::io::Error| {
            AppError::file_op(
                format!("Cannot write temp file: {e}"),
                "Check disk space and directory write permissions.",
            )
        };
        // Use normal file creation permissions, just like an editor save.
        let mut tmp = tempfile::Builder::new()
            .make_in(parent, |path| std::fs::File::create_new(path))
            .map_err(write_error)?;
        tmp.write_all(content.as_bytes()).map_err(write_error)?;
        tmp.persist(p).map_err(|e| {
            AppError::file_op(
                format!("Cannot replace file atomically: {}", e.error),
                "The original file is unchanged; check permissions on the destination.",
            )
        })?;
        Ok(())
    })
    .await
    .map_err(|e| AppError::internal(format!("Text-file write task failed: {e}")))??;

    // Record the successful save in the unified operation ledger
    // AFTER the rename lands on disk. A fresh correlation id per
    // save keeps every edit individually addressable in the
    // timeline (unlike batch operations which share an id across
    // paired records).
    let correlation_id = uuid::Uuid::new_v4().to_string();
    record_fs_ok(ledger, "edit_text", &[], &[path], &correlation_id).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Repository;

    #[tokio::test]
    async fn transfer_review_save_preserves_unrelated_sibling_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transfer.json");
        let sibling = dir
            .path()
            .join(format!(".transfer.json.{}.tmp", std::process::id()));
        std::fs::write(&sibling, "existing").unwrap();
        let repo = Repository::open_in_memory().await.unwrap();
        let ledger = OperationLedger::new(repo.pool().clone());
        save_transfer_report_impl(path.to_string_lossy().into_owned(), "{}".into(), &ledger)
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{}");
        assert_eq!(std::fs::read_to_string(sibling).unwrap(), "existing");
    }

    #[tokio::test]
    async fn transfer_report_can_exceed_the_editor_limit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("transfer.json")
            .to_string_lossy()
            .to_string();
        let repo = Repository::open_in_memory().await.unwrap();
        let ledger = OperationLedger::new(repo.pool().clone());
        let content = format!(
            r#"{{"jobs":[{}]}}"#,
            r#"{"status":"completed"},"#.repeat(50_000).trim_end_matches(',')
        );
        assert!(content.len() as u64 > TEXT_EDITOR_MAX_BYTES);
        assert!(
            write_text_file_full_impl(path.clone(), content.clone(), &ledger)
                .await
                .is_err()
        );
        assert!(!std::path::Path::new(&path).exists());
        assert!(
            save_transfer_report_impl(format!("{path}.txt"), content.clone(), &ledger)
                .await
                .is_err()
        );
        save_transfer_report_impl(path.clone(), content.clone(), &ledger)
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(path).unwrap(), content);
        assert_eq!(ledger.recent(10).await.unwrap().len(), 1);
    }
}
