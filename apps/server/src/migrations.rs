use quicknote_protocol::document::split_document;
use sqlx::PgPool;

const MIGRATIONS: &[(&str, &str)] = &[
    ("001_initial", include_str!("../migrations/001_initial.sql")),
    ("002_sync", include_str!("../migrations/002_sync.sql")),
    ("003_billing", include_str!("../migrations/003_billing.sql")),
    (
        "004_audit_and_access",
        include_str!("../migrations/004_audit_and_access.sql"),
    ),
    (
        "005_free_history_7_days",
        include_str!("../migrations/005_free_history_7_days.sql"),
    ),
    (
        "006_yjs_collaboration",
        include_str!("../migrations/006_yjs_collaboration.sql"),
    ),
    ("007_tags", include_str!("../migrations/007_tags.sql")),
    (
        "008_search_projection",
        include_str!("../migrations/008_search_projection.sql"),
    ),
    (
        "009_yjs_bootstrap_lease",
        include_str!("../migrations/009_yjs_bootstrap_lease.sql"),
    ),
    (
        "010_yjs_delivery_ack",
        include_str!("../migrations/010_yjs_delivery_ack.sql"),
    ),
    (
        "011_chunked_documents",
        include_str!("../migrations/011_chunked_documents.sql"),
    ),
    (
        "012_markdown_yjs_root",
        include_str!("../migrations/012_markdown_yjs_root.sql"),
    ),
    (
        "013_yjs_projection_vector",
        include_str!("../migrations/013_yjs_projection_vector.sql"),
    ),
    (
        "014_incremental_yjs_log",
        include_str!("../migrations/014_incremental_yjs_log.sql"),
    ),
    (
        "015_document_import_sessions",
        include_str!("../migrations/015_document_import_sessions.sql"),
    ),
];

pub async fn run(pool: &PgPool) -> Result<(), sqlx::Error> {
    let mut transaction = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(731945120)")
        .execute(&mut *transaction)
        .await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS quicknote_schema_migrations (
         version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    )
    .execute(&mut *transaction)
    .await?;
    for (version, source) in MIGRATIONS {
        let applied: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM quicknote_schema_migrations WHERE version=$1)",
        )
        .bind(version)
        .fetch_one(&mut *transaction)
        .await?;
        if applied {
            continue;
        }
        sqlx::raw_sql(source).execute(&mut *transaction).await?;
        sqlx::query("INSERT INTO quicknote_schema_migrations(version) VALUES ($1)")
            .bind(version)
            .execute(&mut *transaction)
            .await?;
    }
    migrate_legacy_documents(&mut transaction).await?;
    transaction.commit().await
}

async fn migrate_legacy_documents(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), sqlx::Error> {
    loop {
        let row: Option<(uuid::Uuid,String,String,String)> = sqlx::query_as(
            "SELECT user_id,id,content,search_text FROM notes n WHERE content<>'' AND NOT EXISTS(
             SELECT 1 FROM note_document_blocks b WHERE b.user_id=n.user_id AND b.note_id=n.id) LIMIT 1"
        ).fetch_optional(&mut **tx).await?;
        let Some((user_id, id, content, search_text)) = row else {
            break;
        };
        for (ordinal, block) in split_document(&content).iter().enumerate() {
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
            sqlx::query("INSERT INTO note_document_blocks(user_id,note_id,ordinal,block_hash) VALUES($1,$2,$3,$4)")
                .bind(user_id).bind(&id).bind(ordinal as i64).bind(&block.hash).execute(&mut **tx).await?;
        }
        sqlx::query("UPDATE notes SET preview=LEFT($3,200),content='',search_text='' WHERE user_id=$1 AND id=$2")
            .bind(user_id).bind(&id).bind(search_text).execute(&mut **tx).await?;
    }
    loop {
        let row: Option<(uuid::Uuid,i64,String)> = sqlx::query_as(
            "SELECT user_id,id,content FROM note_versions v WHERE content<>'' AND NOT EXISTS(
             SELECT 1 FROM version_document_blocks b WHERE b.user_id=v.user_id AND b.version_id=v.id) LIMIT 1"
        ).fetch_optional(&mut **tx).await?;
        let Some((user_id, id, content)) = row else {
            break;
        };
        for (ordinal, block) in split_document(&content).iter().enumerate() {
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
            sqlx::query("INSERT INTO version_document_blocks(user_id,version_id,ordinal,block_hash) VALUES($1,$2,$3,$4)")
                .bind(user_id).bind(id).bind(ordinal as i64).bind(&block.hash).execute(&mut **tx).await?;
        }
        sqlx::query("UPDATE note_versions SET content='' WHERE user_id=$1 AND id=$2")
            .bind(user_id)
            .bind(id)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}
