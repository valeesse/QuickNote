use super::*;

fn database() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::new(dir.path().to_path_buf()).unwrap();
    (dir, db)
}

mod clipboard_cases;
mod note_cases;

#[test]
fn large_document_patch_is_block_local_and_space_bounded() {
    use std::time::Instant;
    let (dir, db) = database();
    let line = "## 二级标题\n正文含图片 ![示例](https://example.com/image.png) 与链接 https://example.com\n";
    let target = 45 * 1024 * 1024;
    let mut content = String::with_capacity(target + line.len());
    content.push_str("# 大文档性能测试\n");
    while content.len() < target {
        content.push_str(line);
    }

    let started = Instant::now();
    let note = db.create_note(&content).unwrap();
    let import_elapsed = started.elapsed();
    let edit_at = content.encode_utf16().count() / 2;
    let started = Instant::now();
    let ack = db
        .patch_note(&note.id, note.version, &[(edit_at, edit_at, "增量".into())])
        .unwrap()
        .unwrap();
    let patch_elapsed = started.elapsed();
    assert_eq!(ack.version, 2);
    let loaded = db.get_note(&note.id).unwrap().unwrap();
    assert_eq!(
        loaded.content.encode_utf16().count(),
        content.encode_utf16().count() + 2
    );

    let conn = db.conn.lock().unwrap();
    let legacy_bytes: i64 = conn
        .query_row(
            "SELECT length(content)+length(plain_text) FROM notes WHERE id=?1",
            params![note.id],
            |row| row.get(0),
        )
        .unwrap();
    let block_bytes: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(byte_len),0) FROM document_blocks",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let block_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM note_document_blocks WHERE note_id=?1",
            params![note.id],
            |row| row.get(0),
        )
        .unwrap();
    let pages: i64 = conn
        .query_row("PRAGMA page_count", [], |row| row.get(0))
        .unwrap();
    let free_pages: i64 = conn
        .query_row("PRAGMA freelist_count", [], |row| row.get(0))
        .unwrap();
    assert_eq!(legacy_bytes, 0);
    assert!(block_bytes <= loaded.content.len() as i64 + 128 * 1024);
    assert!(block_count > 600 && block_count < 1500);
    assert!(
        patch_elapsed.as_secs_f32() < 2.0,
        "45MB patch took {patch_elapsed:?}"
    );
    eprintln!("large-db import={import_elapsed:?} patch={patch_elapsed:?} blocks={block_count} logical={} stored={block_bytes} db={} pages={pages} free_pages={free_pages}", loaded.content.len(), dir.path().join("notes.db").metadata().unwrap().len());
}

#[test]
fn reclaimed_document_blocks_also_reclaim_announcement_cache() {
    let (_dir, db) = database();
    let note = db.create_note("unique block content").unwrap();
    let (manifest, _) = db.document_sync_payload(&note.id).unwrap();
    db.mark_document_blocks_announced("test-scope", &manifest.blocks)
        .unwrap();
    assert!(db.purge_note(&note.id).unwrap());

    let conn = db.conn.lock().unwrap();
    let orphaned: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sync_announced_blocks a WHERE NOT EXISTS(
                SELECT 1 FROM document_blocks b WHERE b.hash=a.block_hash)",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(orphaned, 0);
}
