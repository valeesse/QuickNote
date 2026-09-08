use super::*;

#[tauri::command]
pub fn create_note(db: State<'_, DatabaseState>, content: String) -> Result<Note, String> {
    db.create_note(&content).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_note(db: State<'_, DatabaseState>, id: String) -> Result<Option<Note>, String> {
    db.get_note(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_notes(db: State<'_, DatabaseState>) -> Result<Vec<NoteSummary>, String> {
    db.list_notes().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_notes_by_tag(
    db: State<'_, DatabaseState>,
    tag: String,
) -> Result<Vec<NoteSummary>, String> {
    db.list_notes_by_tag(&tag).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_tags(db: State<'_, DatabaseState>) -> Result<Vec<TagSummary>, String> {
    db.list_tags().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_note_tags(
    db: State<'_, DatabaseState>,
    note_id: String,
    tags: Vec<String>,
) -> Result<Option<Note>, String> {
    db.set_note_tags(&note_id, &tags).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_note(
    db: State<'_, DatabaseState>,
    id: String,
    content: String,
    yjs_state: Option<Vec<u8>>,
) -> Result<Option<Note>, String> {
    db.update_note_with_yjs(&id, &content, yjs_state.as_deref())
        .map_err(|e| e.to_string())
}

#[derive(serde::Deserialize)]
pub struct TextPatch {
    from: usize,
    to: usize,
    insert: String,
}

#[derive(serde::Serialize)]
pub struct NotePatchAck {
    version: i64,
    title: String,
    preview: String,
    updated_at: String,
}

#[tauri::command]
pub fn patch_note(
    db: State<'_, DatabaseState>,
    id: String,
    base_version: i64,
    patches: Vec<TextPatch>,
) -> Result<Option<NotePatchAck>, String> {
    let patches = patches
        .into_iter()
        .map(|patch| (patch.from, patch.to, patch.insert))
        .collect::<Vec<_>>();
    db.patch_note(&id, base_version, &patches)
        .map(|metadata| {
            metadata.map(|metadata| NotePatchAck {
                version: metadata.version,
                title: metadata.title,
                preview: metadata.preview,
                updated_at: metadata.updated_at,
            })
        })
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn delete_note(db: State<'_, DatabaseState>, id: String) -> Result<bool, String> {
    db.delete_note(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn restore_note(db: State<'_, DatabaseState>, id: String) -> Result<bool, String> {
    db.restore_note(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn purge_note(db: State<'_, DatabaseState>, id: String) -> Result<bool, String> {
    db.purge_note(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_deleted_notes(db: State<'_, DatabaseState>) -> Result<Vec<NoteSummary>, String> {
    db.list_deleted_notes().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn toggle_pin(db: State<'_, DatabaseState>, id: String) -> Result<bool, String> {
    db.toggle_pin(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn reorder_notes(
    db: State<'_, DatabaseState>,
    ids: Vec<String>,
    is_pinned: bool,
) -> Result<(), String> {
    db.reorder_notes(&ids, is_pinned).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn search_notes(
    db: State<'_, DatabaseState>,
    query: String,
) -> Result<Vec<NoteSummary>, String> {
    db.search_notes(&query).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_note_versions(
    db: State<'_, DatabaseState>,
    id: String,
) -> Result<Vec<NoteVersion>, String> {
    db.get_note_versions(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn restore_note_version(
    db: State<'_, DatabaseState>,
    note_id: String,
    version_id: i64,
) -> Result<Option<Note>, String> {
    db.restore_note_version(&note_id, version_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn toggle_version_pin(db: State<'_, DatabaseState>, version_id: i64) -> Result<bool, String> {
    db.toggle_version_pin(version_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_note_version(db: State<'_, DatabaseState>, version_id: i64) -> Result<bool, String> {
    db.delete_note_version(version_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clear_note_versions(db: State<'_, DatabaseState>, note_id: String) -> Result<usize, String> {
    db.clear_note_versions(&note_id).map_err(|e| e.to_string())
}
