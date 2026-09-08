use super::*;

#[derive(Debug, Serialize)]
pub struct BackupReport {
    pub path: String,
    pub database_bytes: u64,
    pub attachment_count: usize,
    pub attachment_bytes: u64,
}

#[tauri::command]
pub async fn create_local_backup(
    db: State<'_, DatabaseState>,
    paths: State<'_, Arc<AppPaths>>,
) -> Result<BackupReport, String> {
    let database = db.arc();
    let paths = paths.inner().clone();
    tauri::async_runtime::spawn_blocking(move || create_backup(&database, &paths))
        .await
        .map_err(|error| format!("Backup task failed: {error}"))?
}

fn create_backup(database: &Database, paths: &AppPaths) -> Result<BackupReport, String> {
    std::fs::create_dir_all(&paths.backups_dir)
        .map_err(|error| format!("Failed to create backup directory: {error}"))?;
    let name = format!(
        "{}-{}",
        chrono::Utc::now().format("%Y%m%d-%H%M%S"),
        uuid::Uuid::new_v4().simple()
    );
    let partial = paths.backups_dir.join(format!(".{name}.partial"));
    let destination = paths.backups_dir.join(&name);
    std::fs::create_dir(&partial)
        .map_err(|error| format!("Failed to create backup staging directory: {error}"))?;
    let result = (|| {
        let database_bytes = database
            .create_consistent_copy(&partial.join("notes.db"))
            .map_err(|error| format!("Failed to snapshot note database: {error}"))?;
        let attachment_target = partial.join("attachments");
        std::fs::create_dir(&attachment_target)
            .map_err(|error| format!("Failed to create attachment backup: {error}"))?;
        let mut attachment_count = 0usize;
        let mut attachment_bytes = 0u64;
        if paths.attachments_dir.exists() {
            for entry in std::fs::read_dir(&paths.attachments_dir)
                .map_err(|error| format!("Failed to list attachments: {error}"))?
            {
                let entry = entry.map_err(|error| format!("Failed to read attachment: {error}"))?;
                if !entry
                    .file_type()
                    .map_err(|error| error.to_string())?
                    .is_file()
                {
                    continue;
                }
                let copied = std::fs::copy(entry.path(), attachment_target.join(entry.file_name()))
                    .map_err(|error| format!("Failed to copy attachment: {error}"))?;
                attachment_count += 1;
                attachment_bytes += copied;
            }
        }
        let manifest = serde_json::json!({
            "schema_version": 1,
            "created_at": chrono::Utc::now().to_rfc3339(),
            "database_bytes": database_bytes,
            "attachment_count": attachment_count,
            "attachment_bytes": attachment_bytes,
        });
        std::fs::write(
            partial.join("manifest.json"),
            serde_json::to_vec_pretty(&manifest).map_err(|error| error.to_string())?,
        )
        .map_err(|error| format!("Failed to write backup manifest: {error}"))?;
        std::fs::rename(&partial, &destination)
            .map_err(|error| format!("Failed to finalize backup: {error}"))?;
        Ok(BackupReport {
            path: destination.to_string_lossy().into_owned(),
            database_bytes,
            attachment_count,
            attachment_bytes,
        })
    })();
    if result.is_err() && partial.starts_with(&paths.backups_dir) {
        let _ = std::fs::remove_dir_all(&partial);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_contains_a_consistent_database_manifest_and_attachments() {
        let directory = tempfile::tempdir().unwrap();
        let app_dir = directory.path().join("app");
        let attachments_dir = app_dir.join("attachments");
        let backups_dir = app_dir.join("backups");
        std::fs::create_dir_all(&attachments_dir).unwrap();
        let database = Database::new(app_dir.clone()).unwrap();
        database.create_note("# 可恢复\n\n正文").unwrap();
        std::fs::write(attachments_dir.join("image.bin"), b"attachment").unwrap();
        let report = create_backup(
            &database,
            &AppPaths {
                attachments_dir,
                backups_dir,
            },
        )
        .unwrap();
        let snapshot = std::path::Path::new(&report.path);
        assert!(snapshot.join("notes.db").is_file());
        assert!(snapshot.join("manifest.json").is_file());
        assert_eq!(
            std::fs::read(snapshot.join("attachments/image.bin")).unwrap(),
            b"attachment"
        );
        assert_eq!(report.attachment_count, 1);
        let restored = rusqlite::Connection::open(snapshot.join("notes.db")).unwrap();
        let count: i64 = restored
            .query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }
}
