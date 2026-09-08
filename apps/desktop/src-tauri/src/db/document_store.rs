use super::*;
use quicknote_protocol::document::{split_document, DocumentBlock, TextPatch};
use quicknote_protocol::DocumentManifest;
use std::collections::HashMap;

pub(super) fn initialize_document_store(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS document_blocks (
            hash TEXT PRIMARY KEY,
            content TEXT NOT NULL,
            byte_len INTEGER NOT NULL,
            utf16_len INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS note_document_blocks (
            note_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            block_hash TEXT NOT NULL REFERENCES document_blocks(hash),
            PRIMARY KEY(note_id, ordinal)
        );
        CREATE INDEX IF NOT EXISTS idx_note_document_hash ON note_document_blocks(block_hash);
        CREATE TABLE IF NOT EXISTS version_document_blocks (
            version_id INTEGER NOT NULL,
            ordinal INTEGER NOT NULL,
            block_hash TEXT NOT NULL REFERENCES document_blocks(hash),
            PRIMARY KEY(version_id, ordinal)
        );
        CREATE INDEX IF NOT EXISTS idx_version_document_hash ON version_document_blocks(block_hash);
        CREATE TABLE IF NOT EXISTS sync_announced_blocks (
            scope TEXT NOT NULL,
            block_hash TEXT NOT NULL,
            PRIMARY KEY(scope,block_hash)
        );
        DROP TABLE IF EXISTS note_block_fts_v2;
        CREATE VIRTUAL TABLE IF NOT EXISTS document_block_fts USING fts5(
            block_hash UNINDEXED, content
        );
        CREATE TRIGGER IF NOT EXISTS note_document_owner_deleted
            AFTER DELETE ON notes BEGIN
                DELETE FROM note_document_blocks WHERE note_id=old.id;
            END;
        CREATE TRIGGER IF NOT EXISTS version_document_owner_deleted
            AFTER DELETE ON note_versions BEGIN
                DELETE FROM version_document_blocks WHERE version_id=old.id;
            END;",
    )?;
    let mut stmt = conn.prepare(
        "SELECT id, content FROM notes n WHERE content != '' AND NOT EXISTS(
            SELECT 1 FROM note_document_blocks b WHERE b.note_id=n.id)",
    )?;
    let notes = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>>>()?;
    drop(stmt);
    for (id, content) in notes {
        store_note_document(conn, &id, &content)?;
        conn.execute("UPDATE notes SET content='' WHERE id=?1", params![id])?;
    }
    let mut stmt = conn.prepare(
        "SELECT id, content FROM note_versions v WHERE content != '' AND NOT EXISTS(
            SELECT 1 FROM version_document_blocks b WHERE b.version_id=v.id)",
    )?;
    let versions = stmt
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>>>()?;
    drop(stmt);
    for (id, content) in versions {
        store_version_document(conn, id, &content)?;
        conn.execute(
            "UPDATE note_versions SET content='' WHERE id=?1",
            params![id],
        )?;
    }
    let mut stmt = conn.prepare(
        "SELECT hash,content FROM document_blocks b
         WHERE NOT EXISTS(SELECT 1 FROM document_block_fts f WHERE f.block_hash=b.hash)",
    )?;
    let missing = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>>>()?;
    drop(stmt);
    for (hash, content) in missing {
        conn.execute(
            "INSERT INTO document_block_fts(block_hash,content) VALUES(?1,?2)",
            params![hash, searchable_text(&content)],
        )?;
    }
    Ok(())
}

pub(super) fn store_note_document(conn: &Connection, note_id: &str, content: &str) -> Result<()> {
    let blocks = split_document(content);
    conn.execute(
        "DELETE FROM note_document_blocks WHERE note_id=?1",
        params![note_id],
    )?;
    insert_blocks(conn, &blocks)?;
    for (ordinal, block) in blocks.iter().enumerate() {
        conn.execute(
            "INSERT INTO note_document_blocks(note_id,ordinal,block_hash) VALUES(?1,?2,?3)",
            params![note_id, ordinal as i64, block.hash],
        )?;
    }
    collect_unreferenced_blocks(conn)?;
    Ok(())
}

/// Install a synchronized manifest directly into the block mapping. This keeps
/// the common remote-update path O(changed block bodies + manifest entries)
/// instead of joining and re-splitting the entire document.
pub(super) fn store_sync_note_document(
    conn: &Connection,
    note_id: &str,
    manifest: &DocumentManifest,
    incoming: &[DocumentBlock],
) -> Result<String> {
    if manifest.schema_version != 1 {
        return Err(rusqlite::Error::InvalidParameterName(
            "unsupported sync document manifest".into(),
        ));
    }
    for block in incoming {
        if quicknote_protocol::document::block_hash(&block.text) != block.hash
            || block.byte_len != block.text.len()
            || block.utf16_len != block.text.encode_utf16().count()
        {
            return Err(rusqlite::Error::InvalidParameterName(
                "invalid sync document block".into(),
            ));
        }
    }
    insert_blocks(conn, incoming)?;

    let mut metadata =
        conn.prepare("SELECT byte_len,utf16_len FROM document_blocks WHERE hash=?1")?;
    let mut byte_len = 0usize;
    let mut utf16_len = 0usize;
    for hash in &manifest.blocks {
        let (bytes, utf16): (i64, i64) = metadata
            .query_row(params![hash], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|_| {
                rusqlite::Error::InvalidParameterName(format!("missing sync document block {hash}"))
            })?;
        byte_len = byte_len.saturating_add(bytes as usize);
        utf16_len = utf16_len.saturating_add(utf16 as usize);
    }
    drop(metadata);
    if byte_len != manifest.byte_len || utf16_len != manifest.utf16_len {
        return Err(rusqlite::Error::InvalidParameterName(
            "sync document manifest length mismatch".into(),
        ));
    }

    conn.execute(
        "DELETE FROM note_document_blocks WHERE note_id=?1",
        params![note_id],
    )?;
    for (ordinal, hash) in manifest.blocks.iter().enumerate() {
        conn.execute(
            "INSERT INTO note_document_blocks(note_id,ordinal,block_hash) VALUES(?1,?2,?3)",
            params![note_id, ordinal as i64, hash],
        )?;
    }
    let prefix = note_prefix(conn, note_id, 32 * 1024)?;
    collect_unreferenced_blocks(conn)?;
    Ok(prefix)
}

pub(super) fn store_version_document(
    conn: &Connection,
    version_id: i64,
    content: &str,
) -> Result<()> {
    let blocks = split_document(content);
    insert_blocks(conn, &blocks)?;
    conn.execute(
        "DELETE FROM version_document_blocks WHERE version_id=?1",
        params![version_id],
    )?;
    for (ordinal, block) in blocks.iter().enumerate() {
        conn.execute(
            "INSERT INTO version_document_blocks(version_id,ordinal,block_hash) VALUES(?1,?2,?3)",
            params![version_id, ordinal as i64, block.hash],
        )?;
    }
    Ok(())
}

pub(super) fn snapshot_note_blocks(
    conn: &Connection,
    note_id: &str,
    version_id: i64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO version_document_blocks(version_id,ordinal,block_hash)
         SELECT ?1,ordinal,block_hash FROM note_document_blocks WHERE note_id=?2",
        params![version_id, note_id],
    )?;
    Ok(())
}

pub(super) fn restore_version_blocks(
    conn: &Connection,
    note_id: &str,
    version_id: i64,
) -> Result<()> {
    conn.execute(
        "DELETE FROM note_document_blocks WHERE note_id=?1",
        params![note_id],
    )?;
    conn.execute(
        "INSERT INTO note_document_blocks(note_id,ordinal,block_hash)
         SELECT ?1,ordinal,block_hash FROM version_document_blocks WHERE version_id=?2",
        params![note_id, version_id],
    )?;
    Ok(())
}

pub(super) fn load_note_document(conn: &Connection, note_id: &str) -> Result<String> {
    load_mapped_document(
        conn,
        "note_document_blocks",
        "note_id",
        &note_id.to_string(),
    )
}

pub(super) fn version_prefix(
    conn: &Connection,
    version_id: i64,
    max_bytes: usize,
) -> Result<String> {
    mapped_prefix(
        conn,
        "version_document_blocks",
        "version_id",
        &version_id,
        max_bytes,
    )
}

fn load_mapped_document<T: rusqlite::ToSql + ?Sized>(
    conn: &Connection,
    table: &str,
    key: &str,
    value: &T,
) -> Result<String> {
    let sql = format!(
        "SELECT b.content FROM {table} m JOIN document_blocks b ON b.hash=m.block_hash
         WHERE m.{key}=?1 ORDER BY m.ordinal"
    );
    let mut stmt = conn.prepare(&sql)?;
    let parts = stmt
        .query_map([value], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>>>()?;
    let capacity = parts.iter().map(String::len).sum();
    let mut content = String::with_capacity(capacity);
    for part in parts {
        content.push_str(&part);
    }
    Ok(content)
}

pub(super) fn patch_note_blocks(
    conn: &Connection,
    note_id: &str,
    patches: &[(usize, usize, String)],
) -> Result<()> {
    let mut ordered = patches.to_vec();
    ordered.sort_by_key(|patch| std::cmp::Reverse(patch.0));
    for (from, to, insert) in ordered {
        if from > to {
            return Err(rusqlite::Error::InvalidParameterName(
                "invalid patch range".into(),
            ));
        }
        let metadata = block_metadata(conn, note_id)?;
        let (start_index, start_local) = locate(&metadata, from, false)?;
        let (end_index, end_local) = locate(&metadata, to, true)?;
        let affected = load_block_range(conn, note_id, start_index, end_index)?;
        let old_hashes = affected
            .iter()
            .map(|block| block.hash.clone())
            .collect::<Vec<_>>();
        let local_from = start_local;
        let local_to = affected
            .iter()
            .take(end_index - start_index)
            .map(|b| b.utf16_len)
            .sum::<usize>()
            + end_local;
        let mut replacement = affected;
        quicknote_protocol::document::apply_patches(
            &mut replacement,
            &[TextPatch {
                from: local_from,
                to: local_to,
                insert,
            }],
        )
        .map_err(|error| rusqlite::Error::InvalidParameterName(error.to_string()))?;
        replace_block_range(
            conn,
            note_id,
            start_index,
            end_index,
            &old_hashes,
            &replacement,
        )?;
    }
    collect_unreferenced_blocks(conn)
}

pub(super) fn note_prefix(conn: &Connection, note_id: &str, max_bytes: usize) -> Result<String> {
    mapped_prefix(conn, "note_document_blocks", "note_id", note_id, max_bytes)
}

fn mapped_prefix<T: rusqlite::ToSql + ?Sized>(
    conn: &Connection,
    table: &str,
    key: &str,
    value: &T,
    max_bytes: usize,
) -> Result<String> {
    let sql = format!(
        "SELECT b.content FROM {table} m JOIN document_blocks b ON b.hash=m.block_hash
         WHERE m.{key}=?1 ORDER BY m.ordinal LIMIT 4"
    );
    let mut stmt = conn.prepare(&sql)?;
    let parts = stmt
        .query_map([value], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>>>()?;
    let mut result = String::new();
    for part in parts {
        result.push_str(&part);
        if result.len() >= max_bytes {
            break;
        }
    }
    if result.len() > max_bytes {
        let mut end = max_bytes;
        while !result.is_char_boundary(end) {
            end -= 1;
        }
        result.truncate(end);
    }
    Ok(result)
}

fn insert_blocks(conn: &Connection, blocks: &[DocumentBlock]) -> Result<()> {
    for block in blocks {
        let inserted = conn.execute(
            "INSERT OR IGNORE INTO document_blocks(hash,content,byte_len,utf16_len) VALUES(?1,?2,?3,?4)",
            params![block.hash, block.text, block.byte_len as i64, block.utf16_len as i64],
        )?;
        if inserted > 0 {
            conn.execute(
                "INSERT INTO document_block_fts(block_hash,content) VALUES(?1,?2)",
                params![block.hash, searchable_text(&block.text)],
            )?;
        }
    }
    Ok(())
}

fn block_metadata(conn: &Connection, note_id: &str) -> Result<Vec<(usize, usize)>> {
    let mut stmt = conn.prepare(
        "SELECT b.utf16_len,b.byte_len FROM note_document_blocks m
         JOIN document_blocks b ON b.hash=m.block_hash WHERE m.note_id=?1 ORDER BY m.ordinal",
    )?;
    let rows = stmt
        .query_map(params![note_id], |row| {
            Ok((
                row.get::<_, i64>(0)? as usize,
                row.get::<_, i64>(1)? as usize,
            ))
        })?
        .collect();
    rows
}

fn locate(metadata: &[(usize, usize)], offset: usize, previous: bool) -> Result<(usize, usize)> {
    let mut cursor = 0;
    for (index, (utf16_len, _)) in metadata.iter().enumerate() {
        let end = cursor + utf16_len;
        if offset < end || (offset == end && (previous || index + 1 == metadata.len())) {
            return Ok((index, offset - cursor));
        }
        cursor = end;
    }
    Err(rusqlite::Error::InvalidParameterName(
        "patch offset out of bounds".into(),
    ))
}

fn load_block_range(
    conn: &Connection,
    note_id: &str,
    start: usize,
    end: usize,
) -> Result<Vec<DocumentBlock>> {
    let mut stmt = conn.prepare(
        "SELECT b.hash,b.content,b.utf16_len,b.byte_len FROM note_document_blocks m
         JOIN document_blocks b ON b.hash=m.block_hash WHERE m.note_id=?1
         AND m.ordinal BETWEEN ?2 AND ?3 ORDER BY m.ordinal",
    )?;
    let rows = stmt
        .query_map(params![note_id, start as i64, end as i64], |row| {
            Ok(DocumentBlock {
                hash: row.get(0)?,
                text: row.get(1)?,
                utf16_len: row.get::<_, i64>(2)? as usize,
                byte_len: row.get::<_, i64>(3)? as usize,
            })
        })?
        .collect();
    rows
}

fn replace_block_range(
    conn: &Connection,
    note_id: &str,
    start: usize,
    end: usize,
    _old_hashes: &[String],
    blocks: &[DocumentBlock],
) -> Result<()> {
    insert_blocks(conn, blocks)?;
    let delta = blocks.len() as i64 - (end - start + 1) as i64;
    conn.execute(
        "DELETE FROM note_document_blocks WHERE note_id=?1 AND ordinal BETWEEN ?2 AND ?3",
        params![note_id, start as i64, end as i64],
    )?;
    if delta != 0 {
        conn.execute("UPDATE note_document_blocks SET ordinal=ordinal+1000000000 WHERE note_id=?1 AND ordinal>?2",
            params![note_id, end as i64])?;
        conn.execute("UPDATE note_document_blocks SET ordinal=ordinal-1000000000+?3 WHERE note_id=?1 AND ordinal>1000000000",
            params![note_id, end as i64, delta])?;
    }
    for (offset, block) in blocks.iter().enumerate() {
        conn.execute(
            "INSERT INTO note_document_blocks(note_id,ordinal,block_hash) VALUES(?1,?2,?3)",
            params![note_id, (start + offset) as i64, block.hash],
        )?;
    }
    Ok(())
}

fn searchable_text(content: &str) -> String {
    content
        .lines()
        .map(|line| line.trim_start_matches('#').trim())
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn collect_unreferenced_blocks(conn: &Connection) -> Result<()> {
    conn.execute(
        "DELETE FROM document_block_fts WHERE block_hash IN(
           SELECT hash FROM document_blocks WHERE NOT EXISTS(
             SELECT 1 FROM note_document_blocks n WHERE n.block_hash=document_blocks.hash)
           AND NOT EXISTS(
             SELECT 1 FROM version_document_blocks v WHERE v.block_hash=document_blocks.hash))",
        [],
    )?;
    conn.execute(
        "DELETE FROM document_blocks WHERE NOT EXISTS(
            SELECT 1 FROM note_document_blocks n WHERE n.block_hash=document_blocks.hash)
          AND NOT EXISTS(
            SELECT 1 FROM version_document_blocks v WHERE v.block_hash=document_blocks.hash)",
        [],
    )?;
    // Announcement rows are a disposable upload cache. Keeping hashes after the
    // corresponding local block has been reclaimed makes this table grow with
    // lifetime edit count instead of current/versioned document size.
    conn.execute(
        "DELETE FROM sync_announced_blocks WHERE NOT EXISTS(
            SELECT 1 FROM document_blocks b WHERE b.hash=sync_announced_blocks.block_hash)",
        [],
    )?;
    Ok(())
}

impl Database {
    /// Build the transport manifest without materializing document block bodies.
    pub fn document_sync_manifest(&self, note_id: &str) -> Result<DocumentManifest> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT b.hash,b.utf16_len,b.byte_len FROM note_document_blocks m
             JOIN document_blocks b ON b.hash=m.block_hash WHERE m.note_id=?1 ORDER BY m.ordinal",
        )?;
        let rows = stmt
            .query_map(params![note_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? as usize,
                    row.get::<_, i64>(2)? as usize,
                ))
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(DocumentManifest {
            schema_version: 1,
            utf16_len: rows.iter().map(|row| row.1).sum(),
            byte_len: rows.iter().map(|row| row.2).sum(),
            blocks: rows.into_iter().map(|row| row.0).collect(),
        })
    }

    #[cfg(test)]
    pub fn document_sync_payload(
        &self,
        note_id: &str,
    ) -> Result<(DocumentManifest, Vec<DocumentBlock>)> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT b.hash,b.content,b.utf16_len,b.byte_len FROM note_document_blocks m
             JOIN document_blocks b ON b.hash=m.block_hash WHERE m.note_id=?1 ORDER BY m.ordinal",
        )?;
        let blocks = stmt
            .query_map(params![note_id], |row| {
                Ok(DocumentBlock {
                    hash: row.get(0)?,
                    text: row.get(1)?,
                    utf16_len: row.get::<_, i64>(2)? as usize,
                    byte_len: row.get::<_, i64>(3)? as usize,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok((quicknote_protocol::document::manifest(&blocks), blocks))
    }

    pub fn hydrate_sync_document(
        &self,
        manifest: &DocumentManifest,
        incoming: &[DocumentBlock],
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let mut available = HashMap::new();
        for block in incoming {
            if quicknote_protocol::document::block_hash(&block.text) != block.hash {
                return Err(rusqlite::Error::InvalidParameterName(
                    "invalid sync document block".into(),
                ));
            }
            available.insert(block.hash.clone(), block.text.clone());
        }
        let mut content = String::with_capacity(manifest.byte_len);
        for hash in &manifest.blocks {
            if let Some(text) = available.get(hash) {
                content.push_str(text);
                continue;
            }
            let text: String = conn
                .query_row(
                    "SELECT content FROM document_blocks WHERE hash=?1",
                    params![hash],
                    |row| row.get(0),
                )
                .map_err(|_| {
                    rusqlite::Error::InvalidParameterName(format!(
                        "missing sync document block {hash}"
                    ))
                })?;
            content.push_str(&text);
        }
        if content.len() != manifest.byte_len
            || content.encode_utf16().count() != manifest.utf16_len
        {
            return Err(rusqlite::Error::InvalidParameterName(
                "sync document manifest length mismatch".into(),
            ));
        }
        Ok(content)
    }

    #[cfg(test)]
    pub fn filter_unannounced_document_blocks(
        &self,
        scope: &str,
        blocks: Vec<DocumentBlock>,
    ) -> Result<Vec<DocumentBlock>> {
        let conn = self.conn.lock().unwrap();
        let mut result = Vec::new();
        for block in blocks {
            let known: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_announced_blocks WHERE scope=?1 AND block_hash=?2)",
                params![scope,block.hash], |row| row.get(0),
            )?;
            if !known {
                result.push(block);
            }
        }
        Ok(result)
    }

    /// Load only block bodies that have not been uploaded to this transport scope.
    /// The SQL anti-join avoids allocating a large document merely to discard its
    /// already announced blocks in Rust.
    pub fn unannounced_document_blocks(
        &self,
        scope: &str,
        note_id: &str,
    ) -> Result<Vec<DocumentBlock>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT b.hash,b.content,b.utf16_len,b.byte_len
             FROM document_blocks b
             WHERE b.hash IN(
                 SELECT DISTINCT m.block_hash FROM note_document_blocks m WHERE m.note_id=?2
             ) AND NOT EXISTS(
                 SELECT 1 FROM sync_announced_blocks a
                 WHERE a.scope=?1 AND a.block_hash=b.hash
             )",
        )?;
        let blocks = stmt
            .query_map(params![scope, note_id], |row| {
                Ok(DocumentBlock {
                    hash: row.get(0)?,
                    text: row.get(1)?,
                    utf16_len: row.get::<_, i64>(2)? as usize,
                    byte_len: row.get::<_, i64>(3)? as usize,
                })
            })?
            .collect();
        blocks
    }

    /// Return unique manifest hashes absent from the local block store. This is
    /// used before WebDAV hydration so an existing 45 MiB note only downloads
    /// the blocks introduced by the remote edit.
    pub fn missing_document_block_hashes(
        &self,
        manifest: &DocumentManifest,
    ) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT EXISTS(SELECT 1 FROM document_blocks WHERE hash=?1)")?;
        let mut seen = std::collections::HashSet::new();
        let mut missing = Vec::new();
        for hash in &manifest.blocks {
            if !seen.insert(hash.clone()) {
                continue;
            }
            let exists: bool = stmt.query_row(params![hash], |row| row.get(0))?;
            if !exists {
                missing.push(hash.clone());
            }
        }
        Ok(missing)
    }

    pub fn mark_document_blocks_announced(&self, scope: &str, hashes: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        for hash in hashes {
            conn.execute(
                "INSERT OR IGNORE INTO sync_announced_blocks(scope,block_hash) VALUES(?1,?2)",
                params![scope, hash],
            )?;
        }
        Ok(())
    }
}
