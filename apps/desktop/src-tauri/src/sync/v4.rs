use super::*;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

const SCHEMA_VERSION: u32 = 4;
const ROOT_PATH: &str = "v4";
const PUSH_BATCH_LIMIT: i64 = 500;
pub(super) const GC_GRACE_SECONDS: i64 = 7 * 24 * 60 * 60;
const AUTO_GC_INTERVAL_SECONDS: i64 = 6 * 60 * 60;
const AUTO_GC_PREFIXES_PER_RUN: u16 = 8;
const AUTO_GC_MAX_DELETES: usize = 256;
const ATTACHMENT_CHUNK_THRESHOLD: usize = 4 * 1024 * 1024;
const ATTACHMENT_CHUNK_SIZE: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Workspace {
    pub schema_version: u32,
    pub workspace_id: String,
    pub epoch: u64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct DeviceHead {
    pub schema_version: u32,
    pub workspace_id: String,
    pub epoch: u64,
    pub device_id: String,
    pub generation: u64,
    pub root_hash: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StateRoot {
    schema_version: u32,
    workspace_id: String,
    epoch: u64,
    device_id: String,
    generation: u64,
    shards: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct StateShard {
    schema_version: u32,
    entries: BTreeMap<String, StateEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StateEntry {
    object_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredObject {
    schema_version: u32,
    envelope: SyncEnvelope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    yjs_state_base64: Option<String>,
}

impl StoredObject {
    fn from_envelope(mut envelope: SyncEnvelope) -> Result<Self, String> {
        if let Some(note) = envelope.note.as_mut() {
            // WebDAV is an asynchronous Markdown/block transport, not a live
            // CRDT relay. Persisting a compacted Yjs snapshot duplicates the
            // whole large document on every edit. A live session rebuilds its
            // Y.Text from the synchronized Markdown blocks instead.
            note.yjs_state = None;
            note.yjs_state_version = 0;
        }
        Ok(Self {
            schema_version: SCHEMA_VERSION,
            envelope,
            yjs_state_base64: None,
        })
    }

    fn into_envelope(mut self) -> Result<SyncEnvelope, String> {
        if self.schema_version != SCHEMA_VERSION {
            return Err("Unsupported WebDAV v4 object".to_string());
        }
        // Ignore legacy v4 Yjs payloads. The Markdown document manifest is the
        // cross-device authority and prevents stale CRDT history from merging
        // over a newer causal version.
        self.yjs_state_base64 = None;
        if let Some(note) = self.envelope.note.as_mut() {
            note.yjs_state = None;
            note.yjs_state_version = 0;
        }
        Ok(self.envelope)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct GcCandidate {
    schema_version: u32,
    workspace_id: String,
    epoch: u64,
    target_path: String,
    first_seen_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct GcBucket {
    schema_version: u32,
    workspace_id: String,
    epoch: u64,
    prefix: String,
    candidates: BTreeMap<String, i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct V4AttachmentManifest {
    schema_version: u32,
    id: String,
    size: usize,
    chunk_size: usize,
    chunks: Vec<String>,
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn hash_prefix(hash: &str) -> Result<&str, String> {
    if hash.len() != 64 || !hash.bytes().all(|value| value.is_ascii_hexdigit()) {
        return Err("Invalid content hash".to_string());
    }
    Ok(&hash[..2])
}

fn entity_key(entity_type: &str, entity_id: &str) -> String {
    format!("{entity_type}:{entity_id}")
}

fn shard_id(key: &str) -> String {
    digest(key.as_bytes())[..2].to_string()
}

fn content_path(kind: &str, hash: &str, extension: &str) -> Result<String, String> {
    Ok(format!(
        "{ROOT_PATH}/{kind}/{}/{}{}",
        hash_prefix(hash)?,
        hash,
        extension
    ))
}

async fn put_content(
    provider: &dyn SyncProvider,
    kind: &str,
    bytes: Vec<u8>,
    extension: &str,
    content_type: &str,
) -> Result<String, String> {
    let hash = digest(&bytes);
    let prefix = hash_prefix(&hash)?;
    provider
        .ensure_collection(&format!("{ROOT_PATH}/{kind}/{prefix}"))
        .await?;
    provider
        .put(&content_path(kind, &hash, extension)?, bytes, content_type)
        .await?;
    Ok(hash)
}

async fn get_content(
    provider: &dyn SyncProvider,
    kind: &str,
    hash: &str,
    extension: &str,
) -> Result<Vec<u8>, String> {
    let path = content_path(kind, hash, extension)?;
    let bytes = provider
        .get(&path)
        .await?
        .ok_or_else(|| format!("Missing WebDAV v4 object {path}"))?;
    if digest(&bytes) != hash {
        return Err(format!("WebDAV v4 integrity check failed for {path}"));
    }
    Ok(bytes)
}

async fn try_get_content(
    provider: &dyn SyncProvider,
    kind: &str,
    hash: &str,
    extension: &str,
) -> Result<Option<Vec<u8>>, String> {
    let path = content_path(kind, hash, extension)?;
    let Some(bytes) = provider.get(&path).await? else {
        return Ok(None);
    };
    if digest(&bytes) != hash {
        return Err(format!("WebDAV v4 integrity check failed for {path}"));
    }
    Ok(Some(bytes))
}

async fn upload_document_blocks(
    provider: &dyn SyncProvider,
    db: &Database,
    announcement_scope: &str,
    envelope: &mut SyncEnvelope,
) -> Result<(), String> {
    use futures::{stream, TryStreamExt};
    let blocks = std::mem::take(&mut envelope.document_blocks);
    for batch in blocks.chunks(8) {
        stream::iter(batch.iter().cloned().map(Ok::<_, String>))
            .map_ok(|block| async move {
                let expected = block.hash;
                let hash = put_content(
                    provider,
                    "document-blocks",
                    block.text.into_bytes(),
                    ".txt",
                    "text/plain; charset=utf-8",
                )
                .await?;
                if hash != expected {
                    return Err("Document block hash mismatch".into());
                }
                Ok(hash)
            })
            .try_buffer_unordered(8)
            .try_collect::<Vec<_>>()
            .await
            .and_then(|hashes| {
                db.mark_document_blocks_announced(announcement_scope, &hashes)
                    .map_err(|error| error.to_string())
            })?;
    }
    envelope.document_blocks.clear();
    Ok(())
}

async fn hydrate_document_blocks(
    provider: &dyn SyncProvider,
    db: &Database,
    envelope: &mut SyncEnvelope,
) -> Result<(), String> {
    let Some(manifest) = envelope.document_manifest.as_ref() else {
        return Ok(());
    };
    use futures::{stream, TryStreamExt};
    let missing = db
        .missing_document_block_hashes(manifest)
        .map_err(|error| error.to_string())?;
    let blocks = stream::iter(missing.into_iter().map(Ok::<_, String>))
        .map_ok(|hash| async move {
            let bytes = get_content(provider, "document-blocks", &hash, ".txt").await?;
            let text = String::from_utf8(bytes)
                .map_err(|_| "Document block is not valid UTF-8".to_string())?;
            Ok(quicknote_protocol::DocumentBlock {
                hash,
                byte_len: text.len(),
                utf16_len: text.encode_utf16().count(),
                text,
            })
        })
        .try_buffer_unordered(8)
        .try_collect::<Vec<_>>()
        .await?;
    envelope.document_blocks = blocks;
    Ok(())
}

async fn put_gzip<T: Serialize>(
    provider: &dyn SyncProvider,
    kind: &str,
    value: &T,
) -> Result<String, String> {
    put_content(
        provider,
        kind,
        gzip_json(value)?,
        ".json.gz",
        "application/gzip",
    )
    .await
}

async fn get_gzip<T: for<'de> Deserialize<'de>>(
    provider: &dyn SyncProvider,
    kind: &str,
    hash: &str,
) -> Result<T, String> {
    gunzip_json(&get_content(provider, kind, hash, ".json.gz").await?)
}

async fn try_get_gzip<T: for<'de> Deserialize<'de>>(
    provider: &dyn SyncProvider,
    kind: &str,
    hash: &str,
) -> Result<Option<T>, String> {
    match try_get_content(provider, kind, hash, ".json.gz").await? {
        Some(bytes) => gunzip_json(&bytes).map(Some),
        None => Ok(None),
    }
}

pub(super) async fn ensure_workspace(
    provider: &dyn SyncProvider,
    device_id: &str,
) -> Result<Workspace, String> {
    provider.prepare(device_id).await?;
    if let Some(bytes) = provider.get("v4/workspace.json").await? {
        return validate_workspace(&bytes);
    }
    let workspace = Workspace {
        schema_version: SCHEMA_VERSION,
        workspace_id: Uuid::new_v4().to_string(),
        epoch: 1,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    let bytes = serde_json::to_vec_pretty(&workspace).map_err(|error| error.to_string())?;
    if let Err(error) = provider
        .put("v4/workspace.json", bytes, "application/json")
        .await
    {
        if let Some(existing) = provider.get("v4/workspace.json").await? {
            return validate_workspace(&existing);
        }
        return Err(error);
    }
    Ok(workspace)
}

fn validate_workspace(bytes: &[u8]) -> Result<Workspace, String> {
    let workspace: Workspace =
        serde_json::from_slice(bytes).map_err(|error| format!("Invalid v4 workspace: {error}"))?;
    if workspace.schema_version != SCHEMA_VERSION
        || workspace.epoch == 0
        || !is_safe_path_segment(&workspace.workspace_id)
    {
        return Err("Unsupported or invalid WebDAV v4 workspace".to_string());
    }
    Ok(workspace)
}

fn head_path(device_id: &str) -> String {
    format!("v4/heads/{device_id}.json")
}

pub(super) async fn read_head(
    provider: &dyn SyncProvider,
    workspace: &Workspace,
    device_id: &str,
) -> Result<Option<DeviceHead>, String> {
    let Some(bytes) = provider.get(&head_path(device_id)).await? else {
        return Ok(None);
    };
    let head: DeviceHead = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid WebDAV v4 head for {device_id}: {error}"))?;
    if head.schema_version != SCHEMA_VERSION
        || head.workspace_id != workspace.workspace_id
        || head.epoch != workspace.epoch
        || head.device_id != device_id
    {
        return Err(format!("WebDAV v4 head identity mismatch for {device_id}"));
    }
    Ok(Some(head))
}

async fn load_root(
    provider: &dyn SyncProvider,
    workspace: &Workspace,
    head: &DeviceHead,
) -> Result<StateRoot, String> {
    let root: StateRoot = get_gzip(provider, "roots", &head.root_hash).await?;
    if root.schema_version != SCHEMA_VERSION
        || root.workspace_id != workspace.workspace_id
        || root.epoch != workspace.epoch
        || root.device_id != head.device_id
        || root.generation != head.generation
    {
        return Err(format!(
            "WebDAV v4 root identity mismatch for {}",
            head.device_id
        ));
    }
    Ok(root)
}

async fn load_shard(
    provider: &dyn SyncProvider,
    hash: Option<&String>,
) -> Result<StateShard, String> {
    match hash {
        Some(hash) => {
            let shard: StateShard = get_gzip(provider, "shards", hash).await?;
            if shard.schema_version != SCHEMA_VERSION {
                return Err("Unsupported WebDAV v4 shard".to_string());
            }
            Ok(shard)
        }
        None => Ok(StateShard {
            schema_version: SCHEMA_VERSION,
            entries: BTreeMap::new(),
        }),
    }
}

async fn upload_attachment_v4(
    provider: &dyn SyncProvider,
    attachments_dir: &Path,
    attachment: &AttachmentRecord,
) -> Result<(), String> {
    let bytes = std::fs::read(attachments_dir.join(&attachment.relative_path))
        .map_err(|error| format!("Failed to read attachment {}: {error}", attachment.id))?;
    if bytes.len() != attachment.size as usize || digest(&bytes) != attachment.id {
        return Err(format!(
            "Attachment {} failed integrity validation",
            attachment.id
        ));
    }
    if bytes.len() < ATTACHMENT_CHUNK_THRESHOLD {
        let uploaded = put_content(
            provider,
            "attachments",
            bytes,
            ".bin",
            &attachment.mime_type,
        )
        .await?;
        if uploaded != attachment.id {
            return Err(format!("Attachment {} hash mismatch", attachment.id));
        }
        return Ok(());
    }

    let mut chunks = Vec::new();
    for chunk in bytes.chunks(ATTACHMENT_CHUNK_SIZE) {
        chunks.push(
            put_content(
                provider,
                "attachment-chunks",
                chunk.to_vec(),
                ".bin",
                "application/octet-stream",
            )
            .await?,
        );
    }
    let prefix = hash_prefix(&attachment.id)?;
    provider
        .ensure_collection(&format!("v4/attachment-manifests/{prefix}"))
        .await?;
    let manifest = V4AttachmentManifest {
        schema_version: SCHEMA_VERSION,
        id: attachment.id.clone(),
        size: bytes.len(),
        chunk_size: ATTACHMENT_CHUNK_SIZE,
        chunks,
    };
    provider
        .put(
            &format!("v4/attachment-manifests/{prefix}/{}.json", attachment.id),
            serde_json::to_vec(&manifest).map_err(|error| error.to_string())?,
            "application/json",
        )
        .await?;
    Ok(())
}

pub(super) async fn download_attachment(
    provider: &dyn SyncProvider,
    attachment: &AttachmentRecord,
) -> Result<Option<Vec<u8>>, String> {
    let prefix = hash_prefix(&attachment.id)?;
    if let Some(bytes) = provider
        .get(&format!("v4/attachments/{prefix}/{}.bin", attachment.id))
        .await?
    {
        return Ok(Some(bytes));
    }
    let Some(manifest_bytes) = provider
        .get(&format!(
            "v4/attachment-manifests/{prefix}/{}.json",
            attachment.id
        ))
        .await?
    else {
        return Ok(None);
    };
    let manifest: V4AttachmentManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|error| format!("Invalid WebDAV v4 attachment manifest: {error}"))?;
    if manifest.schema_version != SCHEMA_VERSION
        || manifest.id != attachment.id
        || manifest.size != attachment.size as usize
        || manifest.chunk_size != ATTACHMENT_CHUNK_SIZE
        || manifest.chunks.is_empty()
    {
        return Err(format!(
            "Invalid WebDAV v4 attachment manifest for {}",
            attachment.id
        ));
    }
    let mut bytes = Vec::with_capacity(manifest.size);
    for hash in manifest.chunks {
        bytes.extend_from_slice(&get_content(provider, "attachment-chunks", &hash, ".bin").await?);
    }
    if bytes.len() != manifest.size || digest(&bytes) != attachment.id {
        return Err(format!(
            "WebDAV v4 attachment {} failed integrity validation",
            attachment.id
        ));
    }
    Ok(Some(bytes))
}

pub(super) async fn push(
    provider: &dyn SyncProvider,
    db: &Database,
    attachments_dir: &Path,
    config: &SyncConfig,
    workspace: &Workspace,
) -> Result<usize, String> {
    let mut pushed = 0usize;
    loop {
        let changes = db
            .list_pending_changes(PUSH_BATCH_LIMIT)
            .map_err(|error| error.to_string())?;
        if changes.is_empty() {
            break;
        }

        let current_head = read_head(provider, workspace, &config.device_id).await?;
        let mut root = if let Some(head) = &current_head {
            load_root(provider, workspace, head).await?
        } else {
            StateRoot {
                schema_version: SCHEMA_VERSION,
                workspace_id: workspace.workspace_id.clone(),
                epoch: workspace.epoch,
                device_id: config.device_id.clone(),
                generation: 0,
                shards: BTreeMap::new(),
            }
        };
        let mut seen = HashSet::new();
        let entities: Vec<(String, String)> = changes
            .iter()
            .filter_map(|change| {
                let key = (change.entity_type.clone(), change.entity_id.clone());
                seen.insert(key.clone()).then_some(key)
            })
            .collect();
        let mut changed_shards: HashMap<String, StateShard> = HashMap::new();
        let mut any_changed = false;
        let announcement_scope = format!(
            "webdav-v4:{}:{}:{}",
            config.endpoint, workspace.workspace_id, workspace.epoch
        );

        for (entity_type, entity_id) in &entities {
            let mut envelope = build_state_envelope(db, entity_type, entity_id, &config.device_id)?;
            if envelope.document_manifest.is_some() {
                envelope.document_blocks = db
                    .unannounced_document_blocks(&announcement_scope, entity_id)
                    .map_err(|error| error.to_string())?;
            }
            if let Some(attachment) = &envelope.attachment {
                upload_attachment_v4(provider, attachments_dir, attachment).await?;
            }
            upload_document_blocks(provider, db, &announcement_scope, &mut envelope).await?;
            let object_hash =
                put_gzip(provider, "objects", &StoredObject::from_envelope(envelope)?).await?;
            let key = entity_key(entity_type, entity_id);
            let shard_key = shard_id(&key);
            if !changed_shards.contains_key(&shard_key) {
                let shard = load_shard(provider, root.shards.get(&shard_key)).await?;
                changed_shards.insert(shard_key.clone(), shard);
            }
            let shard = changed_shards.get_mut(&shard_key).unwrap();
            if shard
                .entries
                .get(&key)
                .is_none_or(|entry| entry.object_hash != object_hash)
            {
                shard.entries.insert(key, StateEntry { object_hash });
                any_changed = true;
            }
        }

        if any_changed {
            for (shard_key, shard) in changed_shards {
                root.shards
                    .insert(shard_key, put_gzip(provider, "shards", &shard).await?);
            }
            root.generation = current_head.as_ref().map_or(1, |head| head.generation + 1);
            let root_hash = put_gzip(provider, "roots", &root).await?;
            let head = DeviceHead {
                schema_version: SCHEMA_VERSION,
                workspace_id: workspace.workspace_id.clone(),
                epoch: workspace.epoch,
                device_id: config.device_id.clone(),
                generation: root.generation,
                root_hash,
                updated_at: chrono::Utc::now().to_rfc3339(),
            };
            provider
                .put(
                    &head_path(&config.device_id),
                    serde_json::to_vec(&head).map_err(|error| error.to_string())?,
                    "application/json",
                )
                .await?;
        }

        let included: HashSet<_> = entities.iter().cloned().collect();
        for change in &changes {
            if included.contains(&(change.entity_type.clone(), change.entity_id.clone())) {
                db.mark_change_synced(change.seq)
                    .map_err(|error| error.to_string())?;
            }
        }
        pushed += entities.len();
        db.prune_synced_changes()
            .map_err(|error| error.to_string())?;
    }
    Ok(pushed)
}

pub(super) async fn pull(
    provider: &dyn SyncProvider,
    db: &Database,
    attachments_dir: &Path,
    config: &SyncConfig,
    workspace: &Workspace,
) -> Result<(usize, usize), String> {
    let mut pulled = 0;
    let mut conflicts = 0;
    let scope = format!(
        "webdav-v4:{}:{}:{}",
        config.endpoint, workspace.workspace_id, workspace.epoch
    );
    for file in provider.list("v4/heads").await? {
        let Some(device_id) = file.strip_suffix(".json") else {
            continue;
        };
        if device_id == config.device_id || !is_safe_path_segment(device_id) {
            continue;
        }
        let Some(head) = read_head(provider, workspace, device_id).await? else {
            continue;
        };
        let cursor = db
            .get_sync_cursor_value(&scope, device_id)
            .map_err(|error| error.to_string())?
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        if head.generation <= cursor {
            continue;
        }
        let root = load_root(provider, workspace, &head).await?;
        let shard_cursor_key = format!("{device_id}:shards");
        let previous_shards = db
            .get_sync_cursor_value(&scope, &shard_cursor_key)
            .map_err(|error| error.to_string())?
            .and_then(|value| serde_json::from_str::<BTreeMap<String, String>>(&value).ok())
            .unwrap_or_default();
        let mut object_hashes = BTreeSet::new();
        for (shard_id, shard_hash) in &root.shards {
            let previous_hash = previous_shards.get(shard_id);
            if previous_hash == Some(shard_hash) {
                continue;
            }
            let shard = load_shard(provider, Some(shard_hash)).await?;
            let previous = match previous_hash {
                Some(hash) => {
                    let previous = try_get_gzip::<StateShard>(provider, "shards", hash).await?;
                    if previous
                        .as_ref()
                        .is_some_and(|value| value.schema_version != SCHEMA_VERSION)
                    {
                        return Err("Unsupported WebDAV v4 shard".to_string());
                    }
                    previous
                }
                None => None,
            };
            for (key, entry) in &shard.entries {
                if previous
                    .as_ref()
                    .and_then(|old| old.entries.get(key))
                    .is_some_and(|old| old.object_hash == entry.object_hash)
                {
                    continue;
                }
                object_hashes.insert(entry.object_hash.clone());
            }
        }
        for object_hash in object_hashes {
            let mut envelope = get_gzip::<StoredObject>(provider, "objects", &object_hash)
                .await?
                .into_envelope()?;
            validate_envelope(&envelope, device_id)?;
            hydrate_document_blocks(provider, db, &mut envelope).await?;
            let (changed, conflict) =
                apply_envelope(provider, db, attachments_dir, &envelope, &config.device_id).await?;
            pulled += usize::from(changed);
            conflicts += usize::from(conflict);
        }
        db.set_sync_cursor_value(
            &scope,
            &shard_cursor_key,
            &serde_json::to_string(&root.shards).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
        db.set_sync_cursor_value(&scope, device_id, &head.generation.to_string())
            .map_err(|error| error.to_string())?;
    }
    Ok((pulled, conflicts))
}

pub(super) async fn has_remote_changes(
    provider: &dyn SyncProvider,
    db: &Database,
    config: &SyncConfig,
    workspace: &Workspace,
) -> Result<bool, String> {
    let scope = format!(
        "webdav-v4:{}:{}:{}",
        config.endpoint, workspace.workspace_id, workspace.epoch
    );
    for file in provider.list("v4/heads").await? {
        let Some(device_id) = file.strip_suffix(".json") else {
            continue;
        };
        if device_id == config.device_id || !is_safe_path_segment(device_id) {
            continue;
        }
        let Some(head) = read_head(provider, workspace, device_id).await? else {
            continue;
        };
        let cursor = db
            .get_sync_cursor_value(&scope, device_id)
            .map_err(|error| error.to_string())?
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        if head.generation > cursor {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn list_content_paths(
    provider: &dyn SyncProvider,
    kind: &str,
) -> Result<Vec<String>, String> {
    let mut paths = Vec::new();
    let base = format!("v4/{kind}");
    for prefix in provider.list(&base).await? {
        if prefix.len() != 2 || !prefix.bytes().all(|value| value.is_ascii_hexdigit()) {
            continue;
        }
        for file in provider.list(&format!("{base}/{prefix}")).await? {
            if file.contains('/') || file.contains('\\') || file == "." || file == ".." {
                continue;
            }
            paths.push(format!("{base}/{prefix}/{file}"));
        }
    }
    Ok(paths)
}

async fn reachable_paths(
    provider: &dyn SyncProvider,
    workspace: &Workspace,
) -> Result<HashSet<String>, String> {
    let mut reachable = HashSet::new();
    let mut object_hashes = HashSet::new();
    for file in provider.list("v4/heads").await? {
        let Some(device_id) = file.strip_suffix(".json") else {
            continue;
        };
        if !is_safe_path_segment(device_id) {
            continue;
        }
        let Some(head) = read_head(provider, workspace, device_id).await? else {
            continue;
        };
        reachable.insert(content_path("roots", &head.root_hash, ".json.gz")?);
        let root = load_root(provider, workspace, &head).await?;
        for shard_hash in root.shards.values() {
            reachable.insert(content_path("shards", shard_hash, ".json.gz")?);
            let shard = load_shard(provider, Some(shard_hash)).await?;
            object_hashes.extend(
                shard
                    .entries
                    .values()
                    .map(|entry| entry.object_hash.clone()),
            );
        }
    }
    for object_hash in object_hashes {
        reachable.insert(content_path("objects", &object_hash, ".json.gz")?);
        let envelope = get_gzip::<StoredObject>(provider, "objects", &object_hash)
            .await?
            .into_envelope()?;
        if let Some(manifest) = envelope.document_manifest.as_ref() {
            for hash in &manifest.blocks {
                reachable.insert(content_path("document-blocks", hash, ".txt")?);
            }
        }
        if envelope.operation != "delete" {
            if let Some(attachment) = envelope.attachment {
                let direct_path = content_path("attachments", &attachment.id, ".bin")?;
                if provider.get(&direct_path).await?.is_some() {
                    reachable.insert(direct_path);
                    continue;
                }
                let prefix = hash_prefix(&attachment.id)?;
                let manifest_path =
                    format!("v4/attachment-manifests/{prefix}/{}.json", attachment.id);
                if let Some(bytes) = provider.get(&manifest_path).await? {
                    let manifest: V4AttachmentManifest =
                        serde_json::from_slice(&bytes).map_err(|error| {
                            format!("Invalid WebDAV v4 attachment manifest: {error}")
                        })?;
                    reachable.insert(manifest_path);
                    for chunk in manifest.chunks {
                        reachable.insert(content_path("attachment-chunks", &chunk, ".bin")?);
                    }
                }
            }
        }
    }
    Ok(reachable)
}

async fn head_fingerprint(
    provider: &dyn SyncProvider,
    workspace: &Workspace,
) -> Result<BTreeMap<String, (u64, String)>, String> {
    let mut heads = BTreeMap::new();
    for file in provider.list("v4/heads").await? {
        let Some(device_id) = file.strip_suffix(".json") else {
            continue;
        };
        if !is_safe_path_segment(device_id) {
            continue;
        }
        if let Some(head) = read_head(provider, workspace, device_id).await? {
            heads.insert(device_id.to_string(), (head.generation, head.root_hash));
        }
    }
    Ok(heads)
}

fn candidate_path(target_path: &str) -> String {
    format!("v4/gc/candidates/{}.json", digest(target_path.as_bytes()))
}

fn gc_bucket_path(prefix: &str) -> String {
    format!("v4/gc/buckets/{prefix}.json")
}

async fn load_gc_bucket(
    provider: &dyn SyncProvider,
    workspace: &Workspace,
    prefix: &str,
) -> Result<GcBucket, String> {
    let path = gc_bucket_path(prefix);
    let Some(bytes) = provider.get(&path).await? else {
        return Ok(GcBucket {
            schema_version: SCHEMA_VERSION,
            workspace_id: workspace.workspace_id.clone(),
            epoch: workspace.epoch,
            prefix: prefix.to_string(),
            candidates: BTreeMap::new(),
        });
    };
    let bucket: GcBucket = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid WebDAV v4 GC bucket: {error}"))?;
    if bucket.schema_version != SCHEMA_VERSION
        || bucket.workspace_id != workspace.workspace_id
        || bucket.epoch != workspace.epoch
        || bucket.prefix != prefix
    {
        return Err("WebDAV v4 GC bucket identity mismatch".to_string());
    }
    Ok(bucket)
}

/// Scan a bounded slice of the content-address space. The reachable traversal is
/// proportional to current live state, while historical garbage discovery is
/// capped by prefix and deletion budgets. At eight prefixes per six-hour run a
/// complete sweep finishes in eight days without a sync-time full remote scan.
pub(super) async fn run_gc_slice(
    provider: &dyn SyncProvider,
    workspace: &Workspace,
    start_prefix: u16,
    prefix_count: u16,
    max_deletes: usize,
    grace_seconds: i64,
) -> Result<(usize, u16), String> {
    let initial_heads = head_fingerprint(provider, workspace).await?;
    let reachable = reachable_paths(provider, workspace).await?;
    let kinds = [
        "roots",
        "shards",
        "objects",
        "attachments",
        "attachment-manifests",
        "attachment-chunks",
        "document-blocks",
    ];
    let selected = (0..prefix_count)
        .map(|offset| ((start_prefix + offset) % 256) as u8)
        .collect::<Vec<_>>();
    let selected_names = selected
        .iter()
        .map(|value| format!("{value:02x}"))
        .collect::<HashSet<_>>();
    let mut stored_by_prefix: HashMap<String, HashSet<String>> = selected_names
        .iter()
        .map(|prefix| (prefix.clone(), HashSet::new()))
        .collect();

    for kind in kinds {
        let base = format!("v4/{kind}");
        let existing = provider.list(&base).await?;
        for prefix in existing
            .into_iter()
            .filter(|prefix| selected_names.contains(prefix))
        {
            for file in provider.list(&format!("{base}/{prefix}")).await? {
                if file.contains('/') || file.contains('\\') || file == "." || file == ".." {
                    continue;
                }
                stored_by_prefix
                    .get_mut(&prefix)
                    .unwrap()
                    .insert(format!("{base}/{prefix}/{file}"));
            }
        }
    }

    provider.ensure_collection("v4/gc/buckets").await?;
    let now = chrono::Utc::now().timestamp();
    let mut deleted = 0usize;
    let mut heads_verified = false;
    for prefix in selected_names {
        let stored = stored_by_prefix.remove(&prefix).unwrap_or_default();
        let mut bucket = load_gc_bucket(provider, workspace, &prefix).await?;
        bucket
            .candidates
            .retain(|path, _| stored.contains(path) && !reachable.contains(path));
        // Eligibility is evaluated before this scan adds newly discovered
        // candidates, preserving the two-observation deletion guarantee even
        // when tests or administrators configure a zero-second grace period.
        let eligible = bucket
            .candidates
            .iter()
            .filter(|(_, first_seen)| now.saturating_sub(**first_seen) >= grace_seconds)
            .map(|(path, _)| path.clone())
            .take(max_deletes.saturating_sub(deleted))
            .collect::<Vec<_>>();
        for path in &stored {
            if !reachable.contains(path) {
                bucket.candidates.entry(path.clone()).or_insert(now);
            }
        }
        if !eligible.is_empty() && !heads_verified {
            if head_fingerprint(provider, workspace).await? != initial_heads {
                return Ok((deleted, start_prefix));
            }
            heads_verified = true;
        }
        for path in eligible {
            provider.delete(&path).await?;
            bucket.candidates.remove(&path);
            deleted += 1;
        }

        let path = gc_bucket_path(&prefix);
        if bucket.candidates.is_empty() {
            if provider.get(&path).await?.is_some() {
                provider.delete(&path).await?;
            }
        } else {
            provider
                .put(
                    &path,
                    serde_json::to_vec(&bucket).map_err(|error| error.to_string())?,
                    "application/json",
                )
                .await?;
        }
    }
    Ok((deleted, (start_prefix + prefix_count) % 256))
}

/// Two-phase mark-and-sweep. Newly unreachable objects are only marked; a later scan must
/// observe them unreachable again after the grace period before deletion.
pub(super) async fn run_gc(
    provider: &dyn SyncProvider,
    workspace: &Workspace,
    grace_seconds: i64,
) -> Result<usize, String> {
    let initial_heads = head_fingerprint(provider, workspace).await?;
    let reachable = reachable_paths(provider, workspace).await?;
    let mut stored = Vec::new();
    for kind in [
        "roots",
        "shards",
        "objects",
        "attachments",
        "attachment-manifests",
        "attachment-chunks",
        "document-blocks",
    ] {
        stored.extend(list_content_paths(provider, kind).await?);
    }
    let now = chrono::Utc::now().timestamp();
    let mut deleted = 0;
    for target_path in stored {
        let marker_path = candidate_path(&target_path);
        if reachable.contains(&target_path) {
            if provider.get(&marker_path).await?.is_some() {
                provider.delete(&marker_path).await?;
            }
            continue;
        }
        let marker = provider.get(&marker_path).await?;
        if let Some(bytes) = marker {
            let candidate: GcCandidate = serde_json::from_slice(&bytes)
                .map_err(|error| format!("Invalid WebDAV v4 GC marker: {error}"))?;
            if candidate.schema_version != SCHEMA_VERSION
                || candidate.workspace_id != workspace.workspace_id
                || candidate.epoch != workspace.epoch
                || candidate.target_path != target_path
            {
                return Err("WebDAV v4 GC marker identity mismatch".to_string());
            }
            if now.saturating_sub(candidate.first_seen_at) >= grace_seconds {
                // Abort the sweep if any head moved after mark traversal. Comparing heads before
                // every destructive operation is cheap and prevents a concurrent commit from
                // making a candidate reachable between the scan and its deletion.
                if head_fingerprint(provider, workspace).await? != initial_heads {
                    return Ok(deleted);
                }
                provider.delete(&target_path).await?;
                provider.delete(&marker_path).await?;
                deleted += 1;
            }
        } else {
            let candidate = GcCandidate {
                schema_version: SCHEMA_VERSION,
                workspace_id: workspace.workspace_id.clone(),
                epoch: workspace.epoch,
                target_path,
                first_seen_at: now,
            };
            provider
                .put(
                    &marker_path,
                    serde_json::to_vec(&candidate).map_err(|error| error.to_string())?,
                    "application/json",
                )
                .await?;
        }
    }
    Ok(deleted)
}

pub(super) async fn maybe_run_gc(
    provider: &dyn SyncProvider,
    db: &Database,
    config: &SyncConfig,
    workspace: &Workspace,
) -> Result<usize, String> {
    let scope = format!(
        "webdav-v4-gc:{}:{}:{}",
        config.endpoint, workspace.workspace_id, workspace.epoch
    );
    let now = chrono::Utc::now().timestamp();
    let last = db
        .get_sync_cursor_value(&scope, "last-run")
        .map_err(|error| error.to_string())?
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    if now.saturating_sub(last) < AUTO_GC_INTERVAL_SECONDS {
        return Ok(0);
    }
    let next_prefix = db
        .get_sync_cursor_value(&scope, "next-prefix")
        .map_err(|error| error.to_string())?
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|value| *value < 256)
        .unwrap_or(0);
    let (deleted, next_prefix) = run_gc_slice(
        provider,
        workspace,
        next_prefix,
        AUTO_GC_PREFIXES_PER_RUN,
        AUTO_GC_MAX_DELETES,
        GC_GRACE_SECONDS,
    )
    .await?;
    db.set_sync_cursor_value(&scope, "next-prefix", &next_prefix.to_string())
        .map_err(|error| error.to_string())?;
    db.set_sync_cursor_value(&scope, "last-run", &now.to_string())
        .map_err(|error| error.to_string())?;
    Ok(deleted)
}

pub(super) async fn storage_status(
    provider: &dyn SyncProvider,
    workspace: &Workspace,
) -> Result<WebDavStorageStatus, String> {
    let reachable = reachable_paths(provider, workspace).await?;
    let mut stored = Vec::new();
    for kind in [
        "roots",
        "shards",
        "objects",
        "attachments",
        "attachment-manifests",
        "attachment-chunks",
        "document-blocks",
    ] {
        stored.extend(list_content_paths(provider, kind).await?);
    }
    let mut stored_bytes = 0usize;
    for path in &stored {
        if let Some(bytes) = provider.get(path).await? {
            stored_bytes = stored_bytes.saturating_add(bytes.len());
        }
    }
    let legacy_candidates = provider
        .list("v4/gc/candidates")
        .await?
        .into_iter()
        .filter(|file| file.ends_with(".json"))
        .count();
    let mut bucket_candidates = 0usize;
    for file in provider.list("v4/gc/buckets").await? {
        let Some(prefix) = file.strip_suffix(".json") else {
            continue;
        };
        if prefix.len() != 2 || !prefix.bytes().all(|value| value.is_ascii_hexdigit()) {
            continue;
        }
        if let Some(bytes) = provider.get(&gc_bucket_path(prefix)).await? {
            let bucket: GcBucket = serde_json::from_slice(&bytes)
                .map_err(|error| format!("Invalid WebDAV v4 GC bucket: {error}"))?;
            bucket_candidates = bucket_candidates.saturating_add(bucket.candidates.len());
        }
    }
    Ok(WebDavStorageStatus {
        protocol_version: SCHEMA_VERSION,
        workspace_id: workspace.workspace_id.clone(),
        epoch: workspace.epoch,
        devices: provider
            .list("v4/heads")
            .await?
            .into_iter()
            .filter(|file| file.ends_with(".json"))
            .count(),
        stored_objects: stored.len(),
        reachable_objects: reachable.len(),
        pending_gc_objects: legacy_candidates.saturating_add(bucket_candidates),
        stored_bytes,
    })
}
