-- The readable Markdown block projection advances independently from durable
-- Yjs updates. This vector identifies the exact CRDT state represented by the
-- current blocks, allowing ordinary collaboration edits to send tiny patches.
ALTER TABLE notes ADD COLUMN IF NOT EXISTS yjs_projection_vector BYTEA;

-- One destructive compatibility boundary: rebuild CRDT history from the
-- readable Markdown blocks so the first projection vector is guaranteed to
-- describe those exact blocks.
DELETE FROM yjs_updates;
UPDATE notes
SET yjs_state = NULL,
    yjs_state_version = 0,
    yjs_bootstrap_at = NULL,
    yjs_projection_vector = NULL;
