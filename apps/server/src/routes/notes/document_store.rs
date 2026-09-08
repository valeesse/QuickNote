use super::*;
use quicknote_protocol::document::{split_document, DocumentBlock, DocumentManifest, TextPatch};
use sqlx::{Postgres, Transaction};

pub(crate) async fn store_note_document(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    note_id: &str,
    content: &str,
) -> Result<(), AppError> {
    let blocks = split_document(content);
    insert_blocks(tx, user_id, &blocks).await?;
    sqlx::query("DELETE FROM note_document_blocks WHERE user_id=$1 AND note_id=$2")
        .bind(user_id)
        .bind(note_id)
        .execute(&mut **tx)
        .await?;
    for (ordinal, block) in blocks.iter().enumerate() {
        sqlx::query("INSERT INTO note_document_blocks(user_id,note_id,ordinal,block_hash) VALUES($1,$2,$3,$4)")
            .bind(user_id).bind(note_id).bind(ordinal as i64).bind(&block.hash)
            .execute(&mut **tx).await?;
    }
    collect_unreferenced_blocks(tx, user_id).await
}

pub(crate) async fn load_note_document(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    note_id: &str,
) -> Result<String, AppError> {
    load_mapped_document(tx, user_id, "note_document_blocks", "note_id", note_id).await
}

async fn load_mapped_document(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    table: &str,
    key: &str,
    value: &str,
) -> Result<String, AppError> {
    let query = format!(
        "SELECT b.content FROM {table} m JOIN document_blocks b
         ON b.user_id=m.user_id AND b.hash=m.block_hash
         WHERE m.user_id=$1 AND m.{key}::text=$2 ORDER BY m.ordinal"
    );
    let parts: Vec<String> = sqlx::query_scalar(&query)
        .bind(user_id)
        .bind(value)
        .fetch_all(&mut **tx)
        .await?;
    let mut content = String::with_capacity(parts.iter().map(String::len).sum());
    for part in parts {
        content.push_str(&part);
    }
    Ok(content)
}

pub(crate) async fn note_prefix(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    note_id: &str,
    max_bytes: usize,
) -> Result<String, AppError> {
    let parts: Vec<String> = sqlx::query_scalar(
        "SELECT b.content FROM note_document_blocks m JOIN document_blocks b
         ON b.user_id=m.user_id AND b.hash=m.block_hash
         WHERE m.user_id=$1 AND m.note_id=$2 ORDER BY m.ordinal LIMIT 4",
    )
    .bind(user_id)
    .bind(note_id)
    .fetch_all(&mut **tx)
    .await?;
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

pub(super) async fn version_prefix(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    version_id: i64,
    max_bytes: usize,
) -> Result<String, AppError> {
    let parts: Vec<String> = sqlx::query_scalar(
        "SELECT b.content FROM version_document_blocks m JOIN document_blocks b
         ON b.user_id=m.user_id AND b.hash=m.block_hash
         WHERE m.user_id=$1 AND m.version_id=$2 ORDER BY m.ordinal LIMIT 4",
    )
    .bind(user_id)
    .bind(version_id)
    .fetch_all(&mut **tx)
    .await?;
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

pub(crate) async fn snapshot_note_blocks(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    note_id: &str,
    version_id: i64,
) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO version_document_blocks(user_id,version_id,ordinal,block_hash)
         SELECT user_id,$3,ordinal,block_hash FROM note_document_blocks
         WHERE user_id=$1 AND note_id=$2",
    )
    .bind(user_id)
    .bind(note_id)
    .bind(version_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn restore_version_blocks(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    note_id: &str,
    version_id: i64,
) -> Result<(), AppError> {
    sqlx::query("DELETE FROM note_document_blocks WHERE user_id=$1 AND note_id=$2")
        .bind(user_id)
        .bind(note_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "INSERT INTO note_document_blocks(user_id,note_id,ordinal,block_hash)
         SELECT user_id,$2,ordinal,block_hash FROM version_document_blocks
         WHERE user_id=$1 AND version_id=$3",
    )
    .bind(user_id)
    .bind(note_id)
    .bind(version_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(crate) async fn patch_note_document(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    note_id: &str,
    patches: &[crate::models::TextPatch],
) -> Result<(), AppError> {
    let mut ordered = patches.to_vec();
    ordered.sort_by_key(|patch| std::cmp::Reverse(patch.from));
    for patch in ordered {
        if patch.from > patch.to {
            return Err(AppError::BadRequest("invalid text patch range".into()));
        }
        let metadata: Vec<(i64, i64)> = sqlx::query_as(
            "SELECT b.utf16_len,b.byte_len FROM note_document_blocks m JOIN document_blocks b
             ON b.user_id=m.user_id AND b.hash=m.block_hash
             WHERE m.user_id=$1 AND m.note_id=$2 ORDER BY m.ordinal",
        )
        .bind(user_id)
        .bind(note_id)
        .fetch_all(&mut **tx)
        .await?;
        let metadata = metadata
            .into_iter()
            .map(|(u, b)| (u as usize, b as usize))
            .collect::<Vec<_>>();
        let (start, start_local) = locate(&metadata, patch.from, false)?;
        let (end, end_local) = locate(&metadata, patch.to, true)?;
        let rows: Vec<(String,String,i64,i64)> = sqlx::query_as(
            "SELECT b.hash,b.content,b.utf16_len,b.byte_len FROM note_document_blocks m
             JOIN document_blocks b ON b.user_id=m.user_id AND b.hash=m.block_hash
             WHERE m.user_id=$1 AND m.note_id=$2 AND m.ordinal BETWEEN $3 AND $4 ORDER BY m.ordinal"
        ).bind(user_id).bind(note_id).bind(start as i64).bind(end as i64)
            .fetch_all(&mut **tx).await?;
        let old_hashes = rows.iter().map(|row| row.0.clone()).collect::<Vec<_>>();
        let mut affected = rows
            .into_iter()
            .map(|(hash, text, u, b)| DocumentBlock {
                hash,
                text,
                utf16_len: u as usize,
                byte_len: b as usize,
            })
            .collect::<Vec<_>>();
        let local_to = affected
            .iter()
            .take(end - start)
            .map(|block| block.utf16_len)
            .sum::<usize>()
            + end_local;
        quicknote_protocol::document::apply_patches(
            &mut affected,
            &[TextPatch {
                from: start_local,
                to: local_to,
                insert: patch.insert,
            }],
        )
        .map_err(|error| AppError::BadRequest(error.to_string()))?;
        replace_range(tx, user_id, note_id, start, end, &old_hashes, &affected).await?;
    }
    collect_unreferenced_blocks(tx, user_id).await
}

fn locate(
    metadata: &[(usize, usize)],
    offset: usize,
    previous: bool,
) -> Result<(usize, usize), AppError> {
    let mut cursor = 0;
    for (index, (length, _)) in metadata.iter().enumerate() {
        let end = cursor + length;
        if offset < end || (offset == end && (previous || index + 1 == metadata.len())) {
            return Ok((index, offset - cursor));
        }
        cursor = end;
    }
    Err(AppError::BadRequest(
        "text patch offset is out of bounds".into(),
    ))
}

async fn replace_range(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    note_id: &str,
    start: usize,
    end: usize,
    _old_hashes: &[String],
    blocks: &[DocumentBlock],
) -> Result<(), AppError> {
    insert_blocks(tx, user_id, blocks).await?;
    let delta = blocks.len() as i64 - (end - start + 1) as i64;
    sqlx::query("DELETE FROM note_document_blocks WHERE user_id=$1 AND note_id=$2 AND ordinal BETWEEN $3 AND $4")
        .bind(user_id).bind(note_id).bind(start as i64).bind(end as i64).execute(&mut **tx).await?;
    if delta != 0 {
        sqlx::query("UPDATE note_document_blocks SET ordinal=-ordinal-1 WHERE user_id=$1 AND note_id=$2 AND ordinal>$3")
            .bind(user_id).bind(note_id).bind(end as i64).execute(&mut **tx).await?;
        sqlx::query("UPDATE note_document_blocks SET ordinal=-ordinal-1+$3 WHERE user_id=$1 AND note_id=$2 AND ordinal<0")
            .bind(user_id).bind(note_id).bind(delta).execute(&mut **tx).await?;
    }
    for (offset, block) in blocks.iter().enumerate() {
        sqlx::query("INSERT INTO note_document_blocks(user_id,note_id,ordinal,block_hash) VALUES($1,$2,$3,$4)")
            .bind(user_id).bind(note_id).bind((start+offset) as i64).bind(&block.hash)
            .execute(&mut **tx).await?;
    }
    Ok(())
}

async fn insert_blocks(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    blocks: &[DocumentBlock],
) -> Result<(), AppError> {
    for block in blocks {
        sqlx::query(
            "INSERT INTO document_blocks(user_id,hash,content,byte_len,utf16_len)
                     VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id,hash) DO NOTHING",
        )
        .bind(user_id)
        .bind(&block.hash)
        .bind(&block.text)
        .bind(block.byte_len as i64)
        .bind(block.utf16_len as i64)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

pub(super) async fn collect_unreferenced_blocks(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
) -> Result<(), AppError> {
    sqlx::query(
        "DELETE FROM document_blocks b WHERE b.user_id=$1
         AND NOT EXISTS(SELECT 1 FROM note_document_blocks n WHERE n.user_id=b.user_id AND n.block_hash=b.hash)
         AND NOT EXISTS(SELECT 1 FROM version_document_blocks v WHERE v.user_id=b.user_id AND v.block_hash=b.hash)
         AND NOT EXISTS(SELECT 1 FROM document_import_blocks i WHERE i.user_id=b.user_id AND i.block_hash=b.hash)"
    ).bind(user_id).execute(&mut **tx).await?;
    Ok(())
}

pub(crate) async fn sync_document_payload(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    note_id: &str,
) -> Result<(DocumentManifest, Vec<DocumentBlock>), AppError> {
    let rows: Vec<(String, String, i64, i64)> = sqlx::query_as(
        "SELECT b.hash,b.content,b.utf16_len,b.byte_len FROM note_document_blocks m
         JOIN document_blocks b ON b.user_id=m.user_id AND b.hash=m.block_hash
         WHERE m.user_id=$1 AND m.note_id=$2 ORDER BY m.ordinal",
    )
    .bind(user_id)
    .bind(note_id)
    .fetch_all(&mut **tx)
    .await?;
    let all = rows
        .into_iter()
        .map(|(hash, text, u, b)| DocumentBlock {
            hash,
            text,
            utf16_len: u as usize,
            byte_len: b as usize,
        })
        .collect::<Vec<_>>();
    let manifest = quicknote_protocol::document::manifest(&all);
    let mut fresh = Vec::new();
    for block in all {
        let inserted=sqlx::query("INSERT INTO sync_announced_blocks(user_id,block_hash) VALUES($1,$2) ON CONFLICT DO NOTHING")
            .bind(user_id).bind(&block.hash).execute(&mut **tx).await?.rows_affected()>0;
        if inserted {
            fresh.push(block);
        }
    }
    Ok((manifest, fresh))
}

pub(crate) async fn store_synced_document(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    note_id: &str,
    manifest: &DocumentManifest,
    blocks: &[DocumentBlock],
) -> Result<(), AppError> {
    for block in blocks {
        if quicknote_protocol::document::block_hash(&block.text) != block.hash
            || block.byte_len != block.text.len()
            || block.utf16_len != block.text.encode_utf16().count()
        {
            return Err(AppError::BadRequest("invalid document block".into()));
        }
    }
    insert_blocks(tx, user_id, blocks).await?;
    let available: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM document_blocks WHERE user_id=$1 AND hash=ANY($2)",
    )
    .bind(user_id)
    .bind(&manifest.blocks)
    .fetch_one(&mut **tx)
    .await?;
    if available != manifest.blocks.len() as i64 {
        return Err(AppError::BadRequest(
            "document manifest references missing blocks".into(),
        ));
    }
    sqlx::query("DELETE FROM note_document_blocks WHERE user_id=$1 AND note_id=$2")
        .bind(user_id)
        .bind(note_id)
        .execute(&mut **tx)
        .await?;
    for (ordinal, hash) in manifest.blocks.iter().enumerate() {
        sqlx::query("INSERT INTO note_document_blocks(user_id,note_id,ordinal,block_hash) VALUES($1,$2,$3,$4)")
            .bind(user_id).bind(note_id).bind(ordinal as i64).bind(hash).execute(&mut **tx).await?;
    }
    Ok(())
}
