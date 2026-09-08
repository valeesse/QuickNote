use super::*;
use crate::models::{
    CommitDocumentImportRequest, DocumentImportSession, StartDocumentImportRequest,
};
use axum::body::Bytes;
use std::collections::{BTreeMap, BTreeSet};

const MAX_IMPORT_BLOCK_BYTES: usize = 128 * 1024;
const MAX_IMPORT_BLOCKS: usize = 1_000_000;

pub async fn start_document_import(
    State(state): State<Arc<AppState>>,
    AuthUser(user_id): AuthUser,
    Path(note_id): Path<String>,
    Json(request): Json<StartDocumentImportRequest>,
) -> Result<Json<DocumentImportSession>, AppError> {
    let mut tx = state.db.inner().begin().await?;
    sqlx::query("DELETE FROM document_imports WHERE created_at<NOW()-INTERVAL '24 hours'")
        .execute(&mut *tx)
        .await?;
    document_store::collect_unreferenced_blocks(&mut tx, user_id).await?;
    let version: Option<i64> = sqlx::query_scalar(
        "SELECT version FROM notes WHERE user_id=$1 AND id=$2 AND is_deleted=false",
    )
    .bind(user_id)
    .bind(&note_id)
    .fetch_optional(&mut *tx)
    .await?;
    let version = version.ok_or(AppError::NotFound)?;
    if request
        .base_version
        .is_some_and(|expected| expected != version)
    {
        return Err(AppError::Conflict(
            "note changed before the import session started".into(),
        ));
    }
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO document_imports(id,user_id,note_id,base_version) VALUES($1,$2,$3,$4)",
    )
    .bind(id)
    .bind(user_id)
    .bind(note_id)
    .bind(version)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(DocumentImportSession { id }))
}

pub async fn upload_document_import_block(
    State(state): State<Arc<AppState>>,
    AuthUser(user_id): AuthUser,
    Path((note_id, import_id, hash)): Path<(String, Uuid, String)>,
    body: Bytes,
) -> Result<Json<bool>, AppError> {
    if body.len() > MAX_IMPORT_BLOCK_BYTES || hash.len() != 64 {
        return Err(AppError::BadRequest("invalid document import block".into()));
    }
    let text = std::str::from_utf8(&body)
        .map_err(|_| AppError::BadRequest("document block is not UTF-8".into()))?;
    if quicknote_protocol::document::block_hash(text) != hash {
        return Err(AppError::BadRequest("document block hash mismatch".into()));
    }
    let mut tx = state.db.inner().begin().await?;
    let session_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM document_imports
         WHERE id=$1 AND user_id=$2 AND note_id=$3 AND created_at>=NOW()-INTERVAL '24 hours')",
    )
    .bind(import_id)
    .bind(user_id)
    .bind(&note_id)
    .fetch_one(&mut *tx)
    .await?;
    if !session_exists {
        return Err(AppError::NotFound);
    }
    sqlx::query(
        "INSERT INTO document_blocks(user_id,hash,content,byte_len,utf16_len)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id,hash) DO NOTHING",
    )
    .bind(user_id)
    .bind(&hash)
    .bind(text)
    .bind(text.len() as i64)
    .bind(text.encode_utf16().count() as i64)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO document_import_blocks(import_id,user_id,block_hash)
         VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    )
    .bind(import_id)
    .bind(user_id)
    .bind(hash)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(true))
}

pub async fn commit_document_import(
    State(state): State<Arc<AppState>>,
    AuthUser(user_id): AuthUser,
    Path((note_id, import_id)): Path<(String, Uuid)>,
    Json(request): Json<CommitDocumentImportRequest>,
) -> Result<Json<NotePatchAck>, AppError> {
    let manifest = request.manifest;
    if manifest.schema_version != 1
        || manifest.blocks.is_empty()
        || manifest.blocks.len() > MAX_IMPORT_BLOCKS
    {
        return Err(AppError::BadRequest("invalid document manifest".into()));
    }
    let mut tx = state.db.inner().begin().await?;
    let base_version: Option<i64> = sqlx::query_scalar(
        "SELECT base_version FROM document_imports
         WHERE id=$1 AND user_id=$2 AND note_id=$3 AND created_at>=NOW()-INTERVAL '24 hours' FOR UPDATE",
    )
    .bind(import_id)
    .bind(user_id)
    .bind(&note_id)
    .fetch_optional(&mut *tx)
    .await?;
    let base_version = base_version.ok_or(AppError::NotFound)?;
    let current_version: Option<i64> = sqlx::query_scalar(
        "SELECT version FROM notes WHERE user_id=$1 AND id=$2 AND is_deleted=false FOR UPDATE",
    )
    .bind(user_id)
    .bind(&note_id)
    .fetch_optional(&mut *tx)
    .await?;
    if current_version != Some(base_version) {
        return Err(AppError::Conflict(
            "note changed while the import was uploading".into(),
        ));
    }

    let unique = manifest.blocks.iter().cloned().collect::<BTreeSet<_>>();
    let rows: Vec<(String, i64, i64)> = sqlx::query_as(
        "SELECT b.hash,b.byte_len,b.utf16_len FROM document_blocks b
         WHERE b.user_id=$1 AND b.hash=ANY($2)",
    )
    .bind(user_id)
    .bind(unique.iter().cloned().collect::<Vec<_>>())
    .fetch_all(&mut *tx)
    .await?;
    let lengths = rows
        .into_iter()
        .map(|(hash, bytes, utf16)| (hash, (bytes as usize, utf16 as usize)))
        .collect::<BTreeMap<_, _>>();
    if lengths.len() != unique.len() {
        return Err(AppError::BadRequest(
            "document manifest references missing blocks".into(),
        ));
    }
    let (byte_len, utf16_len) = manifest
        .blocks
        .iter()
        .try_fold((0usize, 0usize), |(bytes, utf16), hash| {
            lengths
                .get(hash)
                .map(|(block_bytes, block_utf16)| (bytes + block_bytes, utf16 + block_utf16))
        })
        .ok_or_else(|| AppError::BadRequest("invalid document manifest".into()))?;
    if byte_len != manifest.byte_len || utf16_len != manifest.utf16_len {
        return Err(AppError::BadRequest(
            "document manifest length mismatch".into(),
        ));
    }

    let version_id: i64 = sqlx::query_scalar(
        "INSERT INTO note_versions
         (note_id,user_id,title,content,version,created_at,updated_at,is_pinned,created_by,updated_by)
         SELECT id,user_id,title,'',version,updated_at,updated_at,false,$1,$1 FROM notes
         WHERE user_id=$1 AND id=$2 RETURNING id",
    )
    .bind(user_id)
    .bind(&note_id)
    .fetch_one(&mut *tx)
    .await?;
    snapshot_note_blocks(&mut tx, user_id, &note_id, version_id).await?;
    sqlx::query("DELETE FROM note_document_blocks WHERE user_id=$1 AND note_id=$2")
        .bind(user_id)
        .bind(&note_id)
        .execute(&mut *tx)
        .await?;
    for (ordinal, hash) in manifest.blocks.iter().enumerate() {
        sqlx::query(
            "INSERT INTO note_document_blocks(user_id,note_id,ordinal,block_hash) VALUES($1,$2,$3,$4)",
        )
        .bind(user_id).bind(&note_id).bind(ordinal as i64).bind(hash)
        .execute(&mut *tx).await?;
    }
    let prefix = note_prefix(&mut tx, user_id, &note_id, 32 * 1024).await?;
    let title = extract_title(&prefix);
    let preview: String = extract_plain_text(&prefix)
        .lines()
        .skip(1)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(200)
        .collect();
    let now = chrono::Utc::now().to_rfc3339();
    let note: Note = sqlx::query_as(&format!(
        "UPDATE notes SET content='',title=$3,search_text='',preview=$4,updated_at=$5,
         version=version+1,updated_by=$1,yjs_state=NULL,yjs_state_version=0,
         yjs_bootstrap_at=NULL,yjs_projection_vector=NULL,yjs_current_vector=NULL,
         yjs_snapshot_update_id=0,yjs_tail_count=0,yjs_tail_bytes=0
         WHERE user_id=$1 AND id=$2 AND version=$6 RETURNING {NOTE_COLUMNS}"
    ))
    .bind(user_id)
    .bind(&note_id)
    .bind(&title)
    .bind(&preview)
    .bind(&now)
    .bind(base_version)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::Conflict("note changed while committing import".into()))?;
    sqlx::query("DELETE FROM yjs_updates WHERE user_id=$1 AND note_id=$2")
        .bind(user_id)
        .bind(&note_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM yjs_deliveries WHERE user_id=$1 AND note_id=$2")
        .bind(user_id)
        .bind(&note_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM document_imports WHERE id=$1")
        .bind(import_id)
        .execute(&mut *tx)
        .await?;
    document_store::collect_unreferenced_blocks(&mut tx, user_id).await?;
    append_change(
        &mut tx,
        user_id,
        "note",
        &note_id,
        "upsert",
        ChangePayload::Note(note.clone()),
    )
    .await?;
    tx.commit().await?;
    notify(&state, user_id, &note_id, "upsert");
    Ok(Json(NotePatchAck {
        version: note.version,
        title,
        preview,
        updated_at: now,
    }))
}
