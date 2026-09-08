use super::*;

impl Database {
    pub fn get_note_versions(&self, id: &str) -> Result<Vec<NoteVersion>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, note_id, title, content, version, created_at, is_pinned
             FROM note_versions
             WHERE note_id = ?1
             ORDER BY is_pinned DESC, version DESC
             LIMIT 50",
        )?;

        let mut versions = stmt
            .query_map(params![id], |row| {
                Ok(NoteVersion {
                    id: row.get(0)?,
                    note_id: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    version: row.get(4)?,
                    created_at: row.get(5)?,
                    is_pinned: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;

        for version in &mut versions {
            version.content =
                version_prefix(&conn, version.id, 32 * 1024).unwrap_or(version.content.clone());
        }
        Ok(versions)
    }

    pub fn toggle_version_pin(&self, version_id: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute(
            "UPDATE note_versions SET is_pinned = NOT is_pinned WHERE id = ?1",
            params![version_id],
        )?;
        Ok(rows > 0)
    }

    pub fn delete_note_version(&self, version_id: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute(
            "DELETE FROM note_versions WHERE id = ?1",
            params![version_id],
        )?;
        collect_unreferenced_blocks(&conn)?;
        Ok(rows > 0)
    }

    pub fn clear_note_versions(&self, note_id: &str) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute(
            "DELETE FROM note_versions WHERE note_id = ?1 AND is_pinned = 0",
            params![note_id],
        )?;
        collect_unreferenced_blocks(&conn)?;
        Ok(rows)
    }

    pub fn restore_note_version(&self, note_id: &str, version_id: i64) -> Result<Option<Note>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let version_exists = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM note_versions WHERE id=?1 AND note_id=?2)",
            params![version_id, note_id],
            |row| row.get::<_, bool>(0),
        )?;
        if !version_exists {
            return Ok(None);
        }
        let current = tx
            .query_row(
                "SELECT id, title, content, version FROM notes WHERE id = ?1 AND is_deleted = 0",
                params![note_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )
            .optional()?;

        let Some((id, title, _legacy_content, version)) = current else {
            return Ok(None);
        };

        let now = Utc::now().to_rfc3339();
        tx.execute(
            "INSERT INTO note_versions (note_id, title, content, version, created_at, is_pinned)
             VALUES (?1, ?2, ?3, ?4, ?5, 0)",
            params![id, title, "", version, now],
        )?;
        let snapshot_id = tx.last_insert_rowid();
        snapshot_note_blocks(&tx, note_id, snapshot_id)?;

        restore_version_blocks(&tx, note_id, version_id)?;
        let version_content = load_note_document(&tx, note_id)?;
        let restored_title = extract_title(&version_content);
        let preview = make_preview_without_title(&version_content);
        tx.execute(
            "UPDATE notes SET title = ?1, content = ?2, plain_text = ?3, preview = ?4,
                              updated_at = ?5, version = version + 1
             WHERE id = ?6 AND is_deleted = 0",
            params![restored_title, "", "", preview, now, note_id],
        )?;

        prune_unpinned_versions(&tx, note_id, UNPINNED_VERSION_LIMIT)?;
        enqueue_change(&tx, "note", note_id, "upsert", &now)?;
        let note = get_note_locked(&tx, note_id, false)?;
        tx.commit()?;
        Ok(note)
    }

    pub(super) fn snapshot_note_if_due_locked(
        &self,
        conn: &Connection,
        id: &str,
        now: &str,
    ) -> Result<()> {
        let current = conn
            .query_row(
                "SELECT title, version FROM notes WHERE id = ?1 AND is_deleted = 0",
                params![id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()?;

        let Some((title, version)) = current else {
            return Ok(());
        };
        let has_content: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM note_document_blocks WHERE note_id=?1)",
            params![id],
            |row| row.get(0),
        )?;
        if !has_content {
            return Ok(());
        }

        let latest = conn
            .query_row(
                "SELECT id, created_at FROM note_versions WHERE note_id = ?1 ORDER BY created_at DESC LIMIT 1",
                params![id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;

        if let Some((latest_id, latest_created_at)) = latest {
            let same_manifest: bool = conn.query_row(
                "SELECT NOT EXISTS(
                   SELECT ordinal,block_hash FROM note_document_blocks WHERE note_id=?1
                   EXCEPT SELECT ordinal,block_hash FROM version_document_blocks WHERE version_id=?2)
                 AND NOT EXISTS(
                   SELECT ordinal,block_hash FROM version_document_blocks WHERE version_id=?2
                   EXCEPT SELECT ordinal,block_hash FROM note_document_blocks WHERE note_id=?1)",
                params![id, latest_id], |row| row.get(0),
            )?;
            if same_manifest {
                return Ok(());
            }

            let latest_time = chrono::DateTime::parse_from_rfc3339(&latest_created_at)
                .map(|dt| dt.with_timezone(&Utc))
                .ok();
            let now_time = chrono::DateTime::parse_from_rfc3339(now)
                .map(|dt| dt.with_timezone(&Utc))
                .ok();

            if let (Some(latest_time), Some(now_time)) = (latest_time, now_time) {
                if (now_time - latest_time).num_seconds() < VERSION_SNAPSHOT_INTERVAL_SECONDS {
                    return Ok(());
                }
            }
        }

        conn.execute(
            "INSERT INTO note_versions (note_id, title, content, version, created_at, is_pinned)
             VALUES (?1, ?2, ?3, ?4, ?5, 0)",
            params![id, title, "", version, now],
        )?;
        snapshot_note_blocks(conn, id, conn.last_insert_rowid())?;

        prune_unpinned_versions(conn, id, UNPINNED_VERSION_LIMIT)?;

        Ok(())
    }
}
