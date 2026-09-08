CREATE TABLE IF NOT EXISTS document_imports (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    note_id VARCHAR(64) NOT NULL,
    base_version BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY(user_id,note_id) REFERENCES notes(user_id,id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS document_import_blocks (
    import_id UUID NOT NULL REFERENCES document_imports(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    block_hash VARCHAR(64) NOT NULL,
    PRIMARY KEY(import_id,block_hash),
    FOREIGN KEY(user_id,block_hash) REFERENCES document_blocks(user_id,hash) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_document_import_expiry ON document_imports(created_at);
