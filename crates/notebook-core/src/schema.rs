use rusqlite::{Connection, TransactionBehavior};

use crate::error::CoreResult;
use crate::id::now_ms;

pub const FORMAT_ID: &str = "notebook_v1";
pub const CURRENT_SCHEMA_VERSION: u32 = 1;

const SCHEMA_V1_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS groups (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    sort_order  REAL NOT NULL DEFAULT 0.0,
    collapsed   INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
    deleted_at  INTEGER,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_groups_deleted_sort
    ON groups(deleted_at, sort_order);

CREATE TABLE IF NOT EXISTS pages (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    group_id    TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    parent_id   TEXT REFERENCES pages(id) ON DELETE CASCADE,
    sort_order  REAL NOT NULL DEFAULT 0.0,
    icon        TEXT,
    -- Retained solely for v0.1.0 .nb schema backward compatibility; unused by application logic.
    pinned      INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    full_width  INTEGER NOT NULL DEFAULT 0 CHECK (full_width IN (0, 1)),
    version     INTEGER NOT NULL DEFAULT 1,
    deleted_at  INTEGER,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pages_parent_sort
    ON pages(parent_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_pages_group_parent_sort
    ON pages(group_id, parent_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_pages_name
    ON pages(name);
CREATE INDEX IF NOT EXISTS idx_pages_deleted
    ON pages(deleted_at);

CREATE TABLE IF NOT EXISTS blocks (
    id              TEXT PRIMARY KEY,
    page_id         TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    parent_block_id TEXT REFERENCES blocks(id) ON DELETE CASCADE,
    type            TEXT NOT NULL,
    sort_order      REAL NOT NULL DEFAULT 0.0,
    props_json      TEXT NOT NULL DEFAULT '{}',
    content_json    TEXT NOT NULL DEFAULT '[]',
    plain_text      TEXT NOT NULL DEFAULT '',
    updated_at      INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_blocks_page_parent_sort
    ON blocks(page_id, parent_block_id, sort_order);

CREATE TABLE IF NOT EXISTS asset_blobs (
    hash        TEXT PRIMARY KEY,
    mime        TEXT NOT NULL,
    filename    TEXT NOT NULL DEFAULT '',
    size_bytes  INTEGER NOT NULL,
    data        BLOB NOT NULL,
    created_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS page_snapshots (
    id          TEXT PRIMARY KEY,
    page_id     TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    source      TEXT NOT NULL CHECK (source IN ('cli', 'manual', 'auto')),
    note        TEXT NOT NULL DEFAULT '',
    blocks_zstd BLOB NOT NULL,
    created_at  INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_snapshots_page_created
    ON page_snapshots(page_id, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
    page_id UNINDEXED,
    block_id UNINDEXED,
    page_name,
    plain_text,
    tokenize='trigram'
);

CREATE TABLE IF NOT EXISTS app_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) STRICT;
"#;

/// Apply standard NoteBook SQLite PRAGMAs (foreign_keys, WAL, busy_timeout = 5000).
pub fn configure_connection(conn: &Connection, enable_wal: bool) -> CoreResult<()> {
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "busy_timeout", 5000_i64)?;
    if enable_wal {
        let _: String = conn.pragma_update_and_check(None, "journal_mode", "WAL", |row| {
            row.get(0)
        })?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
    }
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    Ok(())
}

/// Run idempotent schema initialization / migration creating all 7 NoteBook tables.
pub fn migrate(conn: &mut Connection) -> CoreResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(SCHEMA_V1_SQL)?;

    let ts = now_ms().to_string();
    tx.execute(
        "INSERT OR IGNORE INTO app_meta (key, value) VALUES ('format_id', ?1)",
        [FORMAT_ID],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO app_meta (key, value) VALUES ('schema_version', ?1)",
        [CURRENT_SCHEMA_VERSION.to_string()],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO app_meta (key, value) VALUES ('created_at', ?1)",
        [&ts],
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO app_meta (key, value) VALUES ('app_version', ?1)",
        [env!("CARGO_PKG_VERSION")],
    )?;

    tx.commit()?;
    Ok(())
}
