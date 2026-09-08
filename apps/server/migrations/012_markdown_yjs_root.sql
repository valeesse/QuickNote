-- v12 changes the collaborative root from a ProseMirror XML fragment to
-- Y.Text("markdown"). Keep the readable Markdown projection and lease it to
-- one client for deterministic bootstrap.
DELETE FROM yjs_updates;
UPDATE notes
SET yjs_state = NULL,
    yjs_state_version = 0,
    yjs_bootstrap_at = NULL;

