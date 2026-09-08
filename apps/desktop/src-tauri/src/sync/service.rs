use super::*;

impl SyncService {
    pub fn new(config_path: PathBuf) -> Self {
        Self {
            config_path,
            sync_lock: Mutex::new(()),
        }
    }

    pub fn get_config(&self) -> Result<SyncConfig, String> {
        if !self.config_path.exists() {
            let config = SyncConfig::default();
            let data = serde_json::to_vec_pretty(&config).map_err(|e| e.to_string())?;
            std::fs::write(&self.config_path, data)
                .map_err(|e| format!("Failed to initialize sync config: {e}"))?;
            return Ok(config);
        }
        let data = std::fs::read(&self.config_path)
            .map_err(|e| format!("Failed to read sync config: {e}"))?;
        serde_json::from_slice(&data).map_err(|e| format!("Invalid sync config: {e}"))
    }

    pub fn set_config(
        &self,
        input: SyncConfigInput,
        local_inventory_count: i64,
    ) -> Result<SyncConfig, String> {
        if input.provider != PROVIDER_NAME && !input.provider.is_empty() {
            return Err(format!("Unsupported sync provider: {}", input.provider));
        }
        let endpoint = input.endpoint.trim().trim_end_matches('/').to_string();
        let username = input.username.trim().to_string();
        let cloud_url = input.cloud_url.trim().trim_end_matches('/').to_string();
        let cloud_email = input.cloud_email.trim().to_string();
        if input.enabled
            && (!endpoint.starts_with("https://") && !endpoint.starts_with("http://")
                || username.is_empty())
        {
            return Err("WebDAV sync requires an HTTP(S) endpoint and username".to_string());
        }
        if input.cloud_enabled && input.enabled {
            return Err("Cloud mode and direct WebDAV mode are mutually exclusive".to_string());
        }
        if input.cloud_enabled
            && (!cloud_url.starts_with("https://") && !cloud_url.starts_with("http://")
                || cloud_email.is_empty())
        {
            return Err("Cloud sync requires an HTTP(S) URL and email".to_string());
        }

        let existing = self.get_config().unwrap_or_default();
        let webdav_identity_changed =
            existing.endpoint != endpoint || existing.username != username;
        let cloud_identity_changed =
            existing.cloud_url != cloud_url || existing.cloud_email != cloud_email;
        let cloud_scope = cloud_bootstrap_scope_for(&cloud_url, &cloud_email);
        let authority_changed = existing.cloud_authority_scope != cloud_scope;
        if input.cloud_enabled
            && authority_changed
            && local_inventory_count > 0
            && !input.confirm_cloud_merge
        {
            return Err(format!(
                "启用新云账号将合并本机的 {local_inventory_count} 项数据；请先明确确认合并"
            ));
        }
        let mut config = SyncConfig {
            enabled: input.enabled,
            provider: input.provider,
            endpoint,
            username,
            device_id: existing.device_id.clone(),
            cloud_enabled: input.cloud_enabled,
            cloud_url,
            cloud_email,
            cloud_cursor_seq: if cloud_identity_changed {
                0
            } else {
                existing.cloud_cursor_seq
            },
            cloud_token_created_at: if cloud_identity_changed {
                0
            } else {
                existing.cloud_token_created_at
            },
            cloud_authority_scope: if input.cloud_enabled
                && (input.confirm_cloud_merge || local_inventory_count == 0)
            {
                cloud_scope
            } else {
                existing.cloud_authority_scope.clone()
            },
            password_salt: existing.password_salt.clone(),
            webdav_password_encrypted: existing.webdav_password_encrypted.clone(),
            cloud_password_encrypted: existing.cloud_password_encrypted.clone(),
            cloud_token_encrypted: existing.cloud_token_encrypted.clone(),
        };
        if let Some(password) = input.password.filter(|value| !value.is_empty()) {
            store_webdav_password(&mut config, &password)?;
        } else if config.enabled {
            if webdav_identity_changed {
                if let Ok(old_password) = get_webdav_password(&existing) {
                    store_webdav_password(&mut config, &old_password)?;
                } else {
                    return Err(
                        "WebDAV endpoint or username changed; please re-enter the password"
                            .to_string(),
                    );
                }
            } else {
                get_webdav_password(&config)?;
            }
        }
        let has_new_cloud_password = input
            .cloud_password
            .as_deref()
            .is_some_and(|value| !value.is_empty());
        if let Some(cloud_pw) = input
            .cloud_password
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            if !config.cloud_url.is_empty() && !config.cloud_email.is_empty() {
                store_cloud_password(&mut config, cloud_pw)?;
                delete_cloud_token(&mut config);
            }
        } else if config.cloud_enabled {
            if cloud_identity_changed {
                if let Ok(old_password) = get_cloud_password(&existing) {
                    store_cloud_password(&mut config, &old_password)?;
                } else {
                    return Err(
                        "Cloud account changed; please re-enter the cloud password".to_string()
                    );
                }
            } else {
                get_cloud_password(&config)?;
            }
        }
        if cloud_identity_changed && !has_new_cloud_password {
            delete_cloud_token(&mut config);
        }
        let data = serde_json::to_vec_pretty(&config).map_err(|e| e.to_string())?;
        std::fs::write(&self.config_path, data)
            .map_err(|e| format!("Failed to write sync config: {e}"))?;
        Ok(config)
    }

    pub async fn sync(&self, db: &Database, attachments_dir: &Path) -> Result<SyncReport, String> {
        let _guard = self.sync_lock.lock().await;
        let mut config = self.get_config()?;

        let mut total_pushed = 0;
        let mut total_pulled = 0;
        let mut total_conflicts = 0;

        // Cloud sync path
        if config.cloud_enabled && !config.cloud_url.is_empty() {
            let cloud_token = self.get_cloud_token(&mut config).await?;
            let cloud = cloud::CloudProvider::new(&config.cloud_url, &cloud_token)?;
            db.ensure_sync_bootstrap(&cloud_bootstrap_scope(&config))
                .map_err(|e| e.to_string())?;

            // Upload every local batch before pulling so weak downstream bandwidth cannot
            // indefinitely delay publishing this device's changes.
            loop {
                let changes = db.list_pending_changes(500).map_err(|e| e.to_string())?;
                if changes.is_empty() {
                    break;
                }
                let mut cloud_envelopes = Vec::with_capacity(changes.len());
                for change in &changes {
                    let mut envelope = build_envelope(db, change, &config.device_id)?;
                    if envelope.document_manifest.is_some() {
                        envelope.document_blocks = db
                            .unannounced_document_blocks(
                                &cloud_block_scope(&config),
                                &change.entity_id,
                            )
                            .map_err(|e| e.to_string())?;
                    }
                    if let Some(attachment) = &envelope.attachment {
                        let bytes = std::fs::read(attachments_dir.join(&attachment.relative_path))
                            .map_err(|error| {
                                format!("Failed to read attachment {}: {error}", attachment.id)
                            })?;
                        cloud
                            .put(
                                &format!("attachments/{}", attachment.id),
                                bytes,
                                &attachment.mime_type,
                            )
                            .await?;
                    }
                    cloud_envelopes.push(envelope);
                }

                let response = cloud.push(&cloud_envelopes).await?;
                total_pushed += response.accepted;
                total_conflicts += response.conflicts;
                if response.acknowledged_sequences.is_empty() {
                    return Err("Cloud did not acknowledge the pending sync batch".to_string());
                }
                for sequence in response.acknowledged_sequences {
                    db.mark_change_synced(sequence)
                        .map_err(|error| error.to_string())?;
                }
                if response.conflicts == 0 {
                    let hashes = cloud_envelopes
                        .iter()
                        .flat_map(|envelope| {
                            envelope
                                .document_blocks
                                .iter()
                                .map(|block| block.hash.clone())
                        })
                        .collect::<Vec<_>>();
                    db.mark_document_blocks_announced(&cloud_block_scope(&config), &hashes)
                        .map_err(|e| e.to_string())?;
                }
            }

            let (envelopes, server_seq) = cloud.pull(config.cloud_cursor_seq).await?;
            for envelope in &envelopes {
                let (changed, conflict) =
                    apply_envelope(&cloud, db, attachments_dir, envelope, &config.device_id)
                        .await?;
                if changed {
                    total_pulled += 1;
                }
                if conflict {
                    total_conflicts += 1;
                }
            }
            config.cloud_cursor_seq = server_seq;

            // Save updated cursor
            self.save_config(&config)?;
        } else if config.enabled {
            // WebDAV-only sync (existing logic)
            let (wp, (pulled, conflicts)) = tokio::time::timeout(
                WEBDAV_SYNC_BUDGET,
                self.webdav_sync(db, attachments_dir, &config),
            )
            .await
            .map_err(|_| {
                "WebDAV sync paused after 60 seconds; remaining changes will resume automatically"
                    .to_string()
            })??;
            total_pushed = wp;
            total_pulled = pulled;
            total_conflicts = conflicts;
        } else {
            return Err("Sync is not enabled".to_string());
        }

        Ok(SyncReport {
            pushed: total_pushed,
            pulled: total_pulled,
            conflicts: total_conflicts,
        })
    }

    pub async fn has_remote_changes(&self, db: &Database) -> Result<bool, String> {
        let _guard = self.sync_lock.lock().await;
        let mut config = self.get_config()?;
        if config.cloud_enabled && !config.cloud_url.is_empty() {
            let cloud_token = self.get_cloud_token(&mut config).await?;
            self.save_config(&config)?;
            let cloud = cloud::CloudProvider::new(&config.cloud_url, &cloud_token)?;
            return cloud.has_changes(config.cloud_cursor_seq).await;
        }
        if config.enabled {
            let password = get_webdav_password(&config)?;
            let provider = WebDavProvider::new(&config.endpoint, &config.username, &password)?;
            let workspace = v4::ensure_workspace(&provider, &config.device_id).await?;
            return v4::has_remote_changes(&provider, db, &config, &workspace).await;
        }
        Ok(false)
    }

    pub async fn cloud_collaboration_url(&self, note_id: &str) -> Result<Option<String>, String> {
        let _guard = self.sync_lock.lock().await;
        let mut config = self.get_config()?;
        if !config.cloud_enabled || config.cloud_url.is_empty() {
            return Ok(None);
        }
        let token = self.get_cloud_token(&mut config).await?;
        self.save_config(&config)?;
        let socket_base = if let Some(rest) = config.cloud_url.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = config.cloud_url.strip_prefix("http://") {
            format!("ws://{rest}")
        } else {
            return Err("Cloud collaboration requires an HTTP(S) URL".to_string());
        };
        use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
        let note = utf8_percent_encode(note_id, NON_ALPHANUMERIC);
        let token = utf8_percent_encode(&token, NON_ALPHANUMERIC);
        let client = utf8_percent_encode(&config.device_id, NON_ALPHANUMERIC);
        Ok(Some(format!(
            "{socket_base}/api/collab/notes/{note}/ws?token={token}&client_id={client}"
        )))
    }

    pub async fn webdav_storage_status(&self) -> Result<WebDavStorageStatus, String> {
        let _guard = self.sync_lock.lock().await;
        let config = self.get_config()?;
        if !config.enabled {
            return Err("WebDAV sync is not enabled".to_string());
        }
        let password = get_webdav_password(&config)?;
        let provider = WebDavProvider::new(&config.endpoint, &config.username, &password)?;
        let workspace = v4::ensure_workspace(&provider, &config.device_id).await?;
        v4::storage_status(&provider, &workspace).await
    }

    pub async fn run_webdav_gc(&self) -> Result<WebDavGcReport, String> {
        let _guard = self.sync_lock.lock().await;
        let config = self.get_config()?;
        if !config.enabled {
            return Err("WebDAV sync is not enabled".to_string());
        }
        let password = get_webdav_password(&config)?;
        let provider = WebDavProvider::new(&config.endpoint, &config.username, &password)?;
        let workspace = v4::ensure_workspace(&provider, &config.device_id).await?;
        let deleted_objects = v4::run_gc(&provider, &workspace, v4::GC_GRACE_SECONDS).await?;
        let status = v4::storage_status(&provider, &workspace).await?;
        Ok(WebDavGcReport {
            deleted_objects,
            status,
        })
    }

    async fn webdav_sync(
        &self,
        db: &Database,
        attachments_dir: &Path,
        config: &SyncConfig,
    ) -> Result<(usize, (usize, usize)), String> {
        let password = get_webdav_password(config)?;
        let provider = WebDavProvider::new(&config.endpoint, &config.username, &password)?;
        let workspace = v4::ensure_workspace(&provider, &config.device_id).await?;
        db.ensure_sync_bootstrap(&format!(
            "webdav-v4:{}:{}:{}",
            config.endpoint, workspace.workspace_id, workspace.epoch
        ))
        .map_err(|e| e.to_string())?;

        // Commit local work first, then merge peers, and immediately publish any concurrent
        // merge result. Production WebDAV no longer reads or writes the append-only v3 tree.
        let mut pushed = v4::push(&provider, db, attachments_dir, config, &workspace).await?;
        let pulled_conflicts = v4::pull(&provider, db, attachments_dir, config, &workspace).await?;
        pushed += v4::push(&provider, db, attachments_dir, config, &workspace).await?;
        let _ = v4::maybe_run_gc(&provider, db, config, &workspace).await?;
        Ok((pushed, pulled_conflicts))
    }

    async fn get_cloud_token(&self, config: &mut SyncConfig) -> Result<String, String> {
        let now = chrono::Utc::now().timestamp();
        if now - config.cloud_token_created_at < 6 * 24 * 60 * 60 {
            if let Ok(token) = get_cloud_token_from_config(config) {
                return Ok(token);
            }
        }
        let password = get_cloud_password(config)?;
        let login =
            cloud::CloudProvider::login(&config.cloud_url, &config.cloud_email, &password).await?;
        store_cloud_token(config, &login.token)?;
        config.cloud_token_created_at = now;
        Ok(login.token)
    }

    fn save_config(&self, config: &SyncConfig) -> Result<(), String> {
        let data = serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?;
        std::fs::write(&self.config_path, data)
            .map_err(|e| format!("Failed to save sync config: {e}"))?;
        Ok(())
    }

    /// Test the stored WebDAV connection using the saved encrypted password.
    pub async fn test_stored_webdav(&self) -> Result<(), String> {
        let config = self.get_config()?;
        if !config.enabled {
            return Err("WebDAV sync is not enabled".to_string());
        }
        let password = get_webdav_password(&config)?;
        test_webdav_connection(&config.endpoint, &config.username, &password).await
    }
}

fn cloud_bootstrap_scope_for(url: &str, email: &str) -> String {
    format!("cloud:{url}:{}", email.trim().to_ascii_lowercase())
}

fn cloud_block_scope(config: &SyncConfig) -> String {
    format!("{}:blocks", cloud_bootstrap_scope(config))
}

#[cfg(test)]
pub(super) async fn webdav_has_remote_changes(
    provider: &dyn SyncProvider,
    db: &Database,
    config: &SyncConfig,
) -> Result<bool, String> {
    let batch_cursor_scope = format!("webdav-v3:{}", config.endpoint);
    let mut batch_devices = std::collections::HashSet::new();
    for file in provider.list("device-heads").await? {
        let Some(device_id) = file.strip_suffix(".json") else {
            continue;
        };
        if device_id == config.device_id || !is_safe_path_segment(device_id) {
            continue;
        }
        let Some(head) = read_device_head(provider, device_id).await? else {
            continue;
        };
        batch_devices.insert(device_id.to_string());
        let cursor = db
            .get_sync_cursor_value(&batch_cursor_scope, device_id)
            .map_err(|error| error.to_string())?
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        if head.generation > cursor {
            return Ok(true);
        }
    }

    let cursor_scope = format!("webdav:{}", config.endpoint);
    for device_id in provider.list("state").await? {
        if device_id == config.device_id
            || !is_safe_path_segment(&device_id)
            || batch_devices.contains(&device_id)
        {
            continue;
        }
        let Some(body) = provider.get(&revision_file_path(&device_id)).await? else {
            return Ok(true);
        };
        let revision = String::from_utf8(body)
            .map_err(|_| format!("Invalid WebDAV revision for device {device_id}"))?;
        if db
            .get_sync_cursor_value(&cursor_scope, &device_id)
            .map_err(|error| error.to_string())?
            .as_deref()
            != Some(revision.as_str())
        {
            return Ok(true);
        }
    }
    Ok(false)
}
