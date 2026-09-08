ALTER TABLE notes ADD COLUMN IF NOT EXISTS preview TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS document_blocks (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    hash VARCHAR(64) NOT NULL,
    content TEXT NOT NULL,
    byte_len BIGINT NOT NULL,
    utf16_len BIGINT NOT NULL,
    search_vector TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
    PRIMARY KEY(user_id, hash)
);
CREATE INDEX IF NOT EXISTS idx_document_blocks_search
    ON document_blocks USING GIN(search_vector);

CREATE TABLE IF NOT EXISTS note_document_blocks (
    user_id UUID NOT NULL,
    note_id VARCHAR(64) NOT NULL,
    ordinal BIGINT NOT NULL,
    block_hash VARCHAR(64) NOT NULL,
    PRIMARY KEY(user_id, note_id, ordinal),
    FOREIGN KEY(user_id, note_id) REFERENCES notes(user_id, id) ON DELETE CASCADE,
    FOREIGN KEY(user_id, block_hash) REFERENCES document_blocks(user_id, hash) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_note_document_hash
    ON note_document_blocks(user_id, block_hash);

CREATE TABLE IF NOT EXISTS version_document_blocks (
    user_id UUID NOT NULL,
    version_id BIGINT NOT NULL REFERENCES note_versions(id) ON DELETE CASCADE,
    ordinal BIGINT NOT NULL,
    block_hash VARCHAR(64) NOT NULL,
    PRIMARY KEY(user_id, version_id, ordinal),
    FOREIGN KEY(user_id, block_hash) REFERENCES document_blocks(user_id, hash) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_version_document_hash
    ON version_document_blocks(user_id, block_hash);

-- A block body is attached to the first cloud change that references it. Later
-- changes carry only the small manifest, so the append-only change log does not
-- duplicate a 45MB document on every keystroke.
CREATE TABLE IF NOT EXISTS sync_announced_blocks (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    block_hash VARCHAR(64) NOT NULL,
    PRIMARY KEY(user_id, block_hash),
    FOREIGN KEY(user_id, block_hash) REFERENCES document_blocks(user_id, hash) ON DELETE CASCADE
);
