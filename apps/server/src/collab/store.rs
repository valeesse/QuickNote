use crate::error::AppError;
use crate::models::Note;
use crate::models::TextPatch;
use crate::routes::notes::{
    load_note_document, patch_note_document, snapshot_note_blocks, store_note_document,
    sync_note_prefix,
};
use crate::routes::sync::{append_change, ChangePayload};
use crate::AppState;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Doc, ReadTxn, StateVector, Text, Transact, Update};

pub type StoredYjsState = (
    Option<Vec<u8>>,
    i64,
    Option<chrono::DateTime<chrono::Utc>>,
    Option<Vec<u8>>,
    i64,
    Option<Vec<u8>>,
);
type LockedYjsMetadata = (i64, Option<Vec<u8>>, i64, i64, i64);

const YJS_COMPACT_UPDATE_COUNT: i64 = 128;
const YJS_COMPACT_UPDATE_BYTES: i64 = 4 * 1024 * 1024;

pub enum ProjectionResult {
    Accepted(i64),
    Stale(i64),
}

pub async fn load_note_state(
    state: &AppState,
    user_id: Uuid,
    note_id: &str,
) -> Result<Option<(Vec<u8>, i64, bool)>, AppError> {
    let mut tx = state.db.inner().begin().await?;
    let stored: Option<StoredYjsState> = sqlx::query_as(
        "SELECT yjs_state,yjs_state_version,yjs_bootstrap_at,yjs_projection_vector,
                yjs_snapshot_update_id,yjs_current_vector
         FROM notes WHERE user_id=$1 AND id=$2 AND is_deleted=false FOR UPDATE",
    )
    .bind(user_id)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((stored, version, _bootstrap_at, projection_vector, snapshot_id, current_vector)) =
        stored
    else {
        tx.rollback().await?;
        return Ok(None);
    };
    let (bytes, version) = if version == 0 || stored.is_none() {
        let markdown = load_note_document(&mut tx, user_id, note_id).await?;
        let bytes = markdown_yjs_state(&markdown);
        let vector = state_vector(&bytes)?.encode_v1();
        sqlx::query(
            "UPDATE notes SET yjs_state=$3,yjs_state_version=1,yjs_bootstrap_at=NOW(),
                    yjs_projection_vector=$4,yjs_current_vector=$4,
                    yjs_snapshot_update_id=0,yjs_tail_count=0,yjs_tail_bytes=0
             WHERE user_id=$1 AND id=$2",
        )
        .bind(user_id)
        .bind(note_id)
        .bind(&bytes)
        .bind(vector)
        .execute(&mut *tx)
        .await?;
        (bytes, 1)
    } else {
        let snapshot = stored.unwrap_or_else(empty_yjs_state);
        let tail: Vec<(i64, Vec<u8>)> = sqlx::query_as(
            "SELECT id,update FROM yjs_updates WHERE user_id=$1 AND note_id=$2 AND id>$3 ORDER BY id"
        )
        .bind(user_id)
        .bind(note_id)
        .bind(snapshot_id)
        .fetch_all(&mut *tx)
        .await?;
        let bytes = merge_updates(
            Some(&snapshot),
            tail.iter().map(|(_, update)| update.as_slice()),
        )?;
        if projection_vector.is_none() || current_vector.is_none() {
            let vector = state_vector(&bytes)?.encode_v1();
            sqlx::query("UPDATE notes SET yjs_projection_vector=COALESCE(yjs_projection_vector,$3),yjs_current_vector=$3 WHERE user_id=$1 AND id=$2")
                .bind(user_id)
                .bind(note_id)
                .bind(vector)
                .execute(&mut *tx)
                .await?;
        }
        (bytes, version)
    };
    tx.commit().await?;
    Ok(Some((bytes, version, false)))
}

pub async fn persist_update(
    state: &AppState,
    user_id: Uuid,
    note_id: &str,
    client_id: &str,
    update_id: Uuid,
    update: &[u8],
) -> Result<i64, AppError> {
    let mut tx = state.db.inner().begin().await?;
    let existing: Option<LockedYjsMetadata> = sqlx::query_as(
        "SELECT yjs_state_version,yjs_current_vector,yjs_snapshot_update_id,yjs_tail_count,yjs_tail_bytes FROM notes
         WHERE user_id=$1 AND id=$2 AND is_deleted=false FOR UPDATE",
    )
    .bind(user_id)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((version, current_vector, snapshot_id, tail_count, tail_bytes)) = existing else {
        tx.rollback().await?;
        return Err(AppError::NotFound);
    };
    let delivered: Option<i32> = sqlx::query_scalar(
        "INSERT INTO yjs_deliveries(user_id,note_id,update_id) VALUES($1,$2,$3)
         ON CONFLICT DO NOTHING RETURNING 1",
    )
    .bind(user_id)
    .bind(note_id)
    .bind(update_id)
    .fetch_optional(&mut *tx)
    .await?;
    if delivered.is_none() {
        tx.commit().await?;
        return Ok(version);
    }
    let update_vector = Update::decode_v1(update)
        .map_err(invalid_update)?
        .state_vector();
    let mut merged_vector = current_vector
        .as_deref()
        .map(StateVector::decode_v1)
        .transpose()
        .map_err(invalid_update)?
        .unwrap_or_default();
    merged_vector.merge(update_vector);
    let merged_vector = merged_vector.encode_v1();
    let update_seq: i64 = sqlx::query_scalar(
        "INSERT INTO yjs_updates(user_id,note_id,update,source_client_id,update_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING id",
    )
    .bind(user_id)
    .bind(note_id)
    .bind(update)
    .bind(client_id)
    .bind(update_id)
    .fetch_one(&mut *tx)
    .await?;
    let next_version = version + 1;
    let next_tail_count = tail_count + 1;
    let next_tail_bytes = tail_bytes + update.len() as i64;
    if next_tail_count >= YJS_COMPACT_UPDATE_COUNT || next_tail_bytes >= YJS_COMPACT_UPDATE_BYTES {
        let snapshot: Option<Vec<u8>> =
            sqlx::query_scalar("SELECT yjs_state FROM notes WHERE user_id=$1 AND id=$2")
                .bind(user_id)
                .bind(note_id)
                .fetch_one(&mut *tx)
                .await?;
        let tail: Vec<Vec<u8>> = sqlx::query_scalar(
            "SELECT update FROM yjs_updates WHERE user_id=$1 AND note_id=$2 AND id>$3 AND id<=$4 ORDER BY id"
        ).bind(user_id).bind(note_id).bind(snapshot_id).bind(update_seq)
            .fetch_all(&mut *tx).await?;
        let compacted = merge_updates(snapshot.as_deref(), tail.iter().map(Vec::as_slice))?;
        sqlx::query(
            "UPDATE notes SET yjs_state=$3,yjs_state_version=$4,updated_at=$5,updated_by=$1,
                    yjs_current_vector=$6,yjs_snapshot_update_id=$7,yjs_tail_count=0,yjs_tail_bytes=0
             WHERE user_id=$1 AND id=$2",
        )
        .bind(user_id)
        .bind(note_id)
        .bind(compacted)
        .bind(next_version)
        .bind(chrono::Utc::now().to_rfc3339())
        .bind(&merged_vector)
        .bind(update_seq)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM yjs_updates WHERE user_id=$1 AND note_id=$2 AND id<=$3")
            .bind(user_id)
            .bind(note_id)
            .bind(update_seq)
            .execute(&mut *tx)
            .await?;
    } else {
        sqlx::query(
            "UPDATE notes SET yjs_state_version=$3,updated_at=$4,updated_by=$1,
                    yjs_current_vector=$5,yjs_tail_count=$6,yjs_tail_bytes=$7
             WHERE user_id=$1 AND id=$2",
        )
        .bind(user_id)
        .bind(note_id)
        .bind(next_version)
        .bind(chrono::Utc::now().to_rfc3339())
        .bind(&merged_vector)
        .bind(next_tail_count)
        .bind(next_tail_bytes)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("DELETE FROM yjs_deliveries WHERE delivered_at<NOW()-INTERVAL '7 days'")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(next_version)
}

pub async fn persist_projection(
    state: &AppState,
    user_id: Uuid,
    note_id: &str,
    markdown: String,
    encoded_vector: &str,
) -> Result<ProjectionResult, AppError> {
    let requested_vector_bytes = STANDARD
        .decode(encoded_vector)
        .map_err(|_| AppError::BadRequest("Invalid Yjs state vector".into()))?;
    let requested_vector = StateVector::decode_v1(&requested_vector_bytes)
        .map_err(|_| AppError::BadRequest("Invalid Yjs state vector".into()))?;
    let mut tx = state.db.inner().begin().await?;
    let stored: Option<(Vec<u8>, i64)> = sqlx::query_as(
        "SELECT yjs_current_vector,yjs_state_version FROM notes
         WHERE user_id=$1 AND id=$2 AND is_deleted=false AND yjs_current_vector IS NOT NULL FOR UPDATE",
    )
    .bind(user_id)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((stored, state_version)) = stored else {
        tx.rollback().await?;
        return Err(AppError::NotFound);
    };
    if StateVector::decode_v1(&stored).map_err(invalid_update)? != requested_vector {
        tx.rollback().await?;
        return Ok(ProjectionResult::Stale(state_version));
    }
    save_projection(&mut tx, user_id, note_id, markdown, &requested_vector_bytes).await?;
    tx.commit().await?;
    let _ = state.event_tx.send(crate::models::SyncEvent {
        user_id,
        entity_type: "note".into(),
        entity_id: note_id.into(),
        operation: "upsert".into(),
    });
    Ok(ProjectionResult::Accepted(state_version))
}

async fn save_projection(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: Uuid,
    note_id: &str,
    markdown: String,
    projection_vector: &[u8],
) -> Result<(), AppError> {
    let (title, preview) = projection_text(&markdown);
    snapshot_projection_version(tx, user_id, note_id).await?;
    store_note_document(tx, user_id, note_id, &markdown).await?;
    finalize_projection(tx, user_id, note_id, title, preview, projection_vector).await
}

pub async fn persist_projection_patch(
    state: &AppState,
    user_id: Uuid,
    note_id: &str,
    patches: Vec<TextPatch>,
    encoded_base_vector: &str,
    encoded_target_vector: &str,
) -> Result<ProjectionResult, AppError> {
    let base_vector = STANDARD
        .decode(encoded_base_vector)
        .map_err(|_| AppError::BadRequest("Invalid base Yjs state vector".into()))?;
    let target_vector = STANDARD
        .decode(encoded_target_vector)
        .map_err(|_| AppError::BadRequest("Invalid target Yjs state vector".into()))?;
    let target = StateVector::decode_v1(&target_vector)
        .map_err(|_| AppError::BadRequest("Invalid target Yjs state vector".into()))?;
    let mut tx = state.db.inner().begin().await?;
    let stored: Option<(Vec<u8>, i64, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT yjs_current_vector,yjs_state_version,yjs_projection_vector FROM notes
         WHERE user_id=$1 AND id=$2 AND is_deleted=false AND yjs_current_vector IS NOT NULL FOR UPDATE",
    )
    .bind(user_id)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((stored, state_version, projection_vector)) = stored else {
        tx.rollback().await?;
        return Err(AppError::NotFound);
    };
    if StateVector::decode_v1(&stored).map_err(invalid_update)? != target
        || projection_vector.as_deref() != Some(base_vector.as_slice())
    {
        tx.rollback().await?;
        return Ok(ProjectionResult::Stale(state_version));
    }
    snapshot_projection_version(&mut tx, user_id, note_id).await?;
    patch_note_document(&mut tx, user_id, note_id, &patches).await?;
    let prefix = sync_note_prefix(&mut tx, user_id, note_id, 32 * 1024).await?;
    let (title, preview) = projection_text(&prefix);
    finalize_projection(&mut tx, user_id, note_id, title, preview, &target_vector).await?;
    tx.commit().await?;
    let _ = state.event_tx.send(crate::models::SyncEvent {
        user_id,
        entity_type: "note".into(),
        entity_id: note_id.into(),
        operation: "upsert".into(),
    });
    Ok(ProjectionResult::Accepted(state_version))
}

async fn snapshot_projection_version(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: Uuid,
    note_id: &str,
) -> Result<(), AppError> {
    let version_id: Option<i64> = sqlx::query_scalar(
        "INSERT INTO note_versions
         (note_id,user_id,title,content,version,created_at,updated_at,is_pinned,created_by,updated_by)
         SELECT id,user_id,title,content,version,updated_at,updated_at,false,$1,$1 FROM notes n
         WHERE user_id=$1 AND id=$2 AND NOT EXISTS (SELECT 1 FROM note_versions v
         WHERE v.user_id=$1 AND v.note_id=$2 AND v.created_at::timestamptz>NOW()-INTERVAL '30 seconds')
         RETURNING id",
    )
    .bind(user_id)
    .bind(note_id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(version_id) = version_id {
        snapshot_note_blocks(tx, user_id, note_id, version_id).await?;
    }
    Ok(())
}

async fn finalize_projection(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: Uuid,
    note_id: &str,
    title: String,
    preview: String,
    projection_vector: &[u8],
) -> Result<(), AppError> {
    let now = chrono::Utc::now().to_rfc3339();
    let note: Note = sqlx::query_as(
        "UPDATE notes SET content='',title=$3,search_text='',preview=$4,updated_at=$5,version=version+1,updated_by=$1,yjs_projection_vector=$6
         WHERE user_id=$1 AND id=$2 RETURNING id,title,content,yjs_state,yjs_state_version,is_pinned,
         sort_order,created_at,updated_at,version,is_deleted,ARRAY[]::TEXT[] AS tags",
    )
    .bind(user_id)
    .bind(note_id)
    .bind(title)
    .bind(preview)
    .bind(now)
    .bind(projection_vector)
    .fetch_one(&mut **tx)
    .await?;
    append_change(
        tx,
        user_id,
        "note",
        note_id,
        "upsert",
        ChangePayload::Note(note),
    )
    .await?;
    Ok(())
}

fn empty_yjs_state() -> Vec<u8> {
    Doc::new()
        .transact()
        .encode_state_as_update_v1(&StateVector::default())
}

fn markdown_yjs_state(markdown: &str) -> Vec<u8> {
    let doc = Doc::new();
    let text = doc.get_or_insert_text("markdown");
    if !markdown.is_empty() {
        text.insert(&mut doc.transact_mut(), 0, markdown);
    }
    let encoded = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    encoded
}

fn state_vector(update: &[u8]) -> Result<StateVector, AppError> {
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(update).map_err(invalid_update)?)
        .map_err(|error| AppError::Internal(format!("Apply stored Yjs state failed: {error}")))?;
    let vector = doc.transact().state_vector();
    Ok(vector)
}

fn merge_updates<'a>(
    existing: Option<&[u8]>,
    incoming: impl IntoIterator<Item = &'a [u8]>,
) -> Result<Vec<u8>, AppError> {
    let doc = Doc::new();
    if let Some(existing) = existing {
        doc.transact_mut()
            .apply_update(Update::decode_v1(existing).map_err(invalid_update)?)
            .map_err(|error| {
                AppError::Internal(format!("Apply stored Yjs state failed: {error}"))
            })?;
    }
    for update in incoming {
        doc.transact_mut()
            .apply_update(Update::decode_v1(update).map_err(invalid_update)?)
            .map_err(|error| AppError::BadRequest(format!("Apply Yjs update failed: {error}")))?;
    }
    let compacted = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    Ok(compacted)
}

fn invalid_update(error: impl std::fmt::Display) -> AppError {
    AppError::BadRequest(format!("Invalid Yjs update: {error}"))
}

fn projection_text(markdown: &str) -> (String, String) {
    let syntax = regex::Regex::new(r#"!?\[([^\]]*)\]\([^)]*\)|[`*_~>#|]"#).expect("valid regex");
    let plain = syntax.replace_all(markdown, "$1");
    let lines = plain
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>();
    let title: String = lines
        .first()
        .copied()
        .unwrap_or("无标题")
        .chars()
        .take(100)
        .collect();
    let preview: String = lines
        .iter()
        .skip(1)
        .copied()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(200)
        .collect();
    (
        if title.is_empty() {
            "无标题".into()
        } else {
            title
        },
        preview,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::updates::decoder::Decode;
    use yrs::{GetString, Update};

    #[test]
    fn markdown_projection_derives_plain_title_and_preview() {
        let (title, preview) =
            projection_text("# **研究方法**\n\n正文包含 [链接](https://example.test) 和 `代码`。");
        assert_eq!(title, "研究方法");
        assert_eq!(preview, "正文包含 链接 和 代码。 ".trim());
    }

    #[test]
    fn markdown_yjs_state_uses_the_canonical_text_root() {
        let encoded = markdown_yjs_state("# 标题\n\n正文🙂");
        let doc = Doc::new();
        doc.transact_mut()
            .apply_update(Update::decode_v1(&encoded).unwrap())
            .unwrap();
        let text = doc.get_or_insert_text("markdown");
        assert_eq!(text.get_string(&doc.transact()), "# 标题\n\n正文🙂");
    }
}
