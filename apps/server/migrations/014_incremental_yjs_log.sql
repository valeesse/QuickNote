-- Persist collaboration as a compact snapshot plus an append-only tail. The
-- previous implementation rewrote the complete Yjs snapshot for every small
-- edit, which caused document-sized PostgreSQL/WAL traffic per keystroke.
ALTER TABLE notes ADD COLUMN IF NOT EXISTS yjs_snapshot_update_id BIGINT NOT NULL DEFAULT 0;
ALTER TABLE notes ADD COLUMN IF NOT EXISTS yjs_current_vector BYTEA;
ALTER TABLE notes ADD COLUMN IF NOT EXISTS yjs_tail_count BIGINT NOT NULL DEFAULT 0;
ALTER TABLE notes ADD COLUMN IF NOT EXISTS yjs_tail_bytes BIGINT NOT NULL DEFAULT 0;

UPDATE notes n
SET yjs_snapshot_update_id = COALESCE((
    SELECT MAX(u.id) FROM yjs_updates u
    WHERE u.user_id=n.user_id AND u.note_id=n.id
),0),
    yjs_tail_count = 0,
    yjs_tail_bytes = 0;

-- Delivery receipts are kept separately from update bodies so compacted
-- payloads can be deleted without losing retry idempotency.
CREATE TABLE IF NOT EXISTS yjs_deliveries (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    note_id VARCHAR(64) NOT NULL,
    update_id UUID NOT NULL,
    delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY(user_id,note_id,update_id)
);
CREATE INDEX IF NOT EXISTS idx_yjs_deliveries_expiry ON yjs_deliveries(delivered_at);

INSERT INTO yjs_deliveries(user_id,note_id,update_id,delivered_at)
SELECT user_id,note_id,update_id,created_at FROM yjs_updates WHERE update_id IS NOT NULL
ON CONFLICT DO NOTHING;
