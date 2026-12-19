use rusqlite::{Connection, OptionalExtension, TransactionBehavior};

use crate::error::{CoreError, CoreResult};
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
CREATE INDEX IF NOT EXISTS idx_blocks_parent
    ON blocks(parent_block_id);

CREATE TABLE IF NOT EXISTS search_fts_map (
    block_id  TEXT PRIMARY KEY,
    page_id   TEXT NOT NULL DEFAULT '',
    fts_rowid INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_search_fts_map_page
    ON search_fts_map(page_id);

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
        let current_mode: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
        if !current_mode.eq_ignore_ascii_case("wal") {
            let _: String =
                conn.pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0))?;
        }
        conn.pragma_update(None, "synchronous", "NORMAL")?;
    }
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    Ok(())
}

/// Configure an already-open read-only connection without touching journal mode or schema.
pub fn configure_read_only_connection(conn: &Connection) -> CoreResult<()> {
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "busy_timeout", 5000_i64)?;
    conn.pragma_update(None, "query_only", "ON")?;
    Ok(())
}

/// Validate that an existing database has the expected NoteBook format and schema.
/// Never migrates, creates tables, or writes to the database.
pub fn validate_existing_schema(conn: &Connection) -> CoreResult<()> {
    validate_existing_schema_inner(conn).map_err(|err| match err {
        CoreError::Database(db_err) => {
            CoreError::Validation(format!("Invalid NoteBook database: {db_err}"))
        }
        other => other,
    })
}

fn validate_existing_schema_inner(conn: &Connection) -> CoreResult<()> {
    let required_columns: &[(&str, &[&str])] = &[
        (
            "groups",
            &[
                "id",
                "name",
                "sort_order",
                "collapsed",
                "deleted_at",
                "created_at",
                "updated_at",
            ],
        ),
        (
            "pages",
            &[
                "id",
                "name",
                "group_id",
                "parent_id",
                "sort_order",
                "icon",
                "full_width",
                "version",
                "deleted_at",
                "created_at",
                "updated_at",
            ],
        ),
        (
            "blocks",
            &[
                "id",
                "page_id",
                "parent_block_id",
                "type",
                "sort_order",
                "props_json",
                "content_json",
                "plain_text",
                "updated_at",
            ],
        ),
        (
            "asset_blobs",
            &[
                "hash",
                "mime",
                "filename",
                "size_bytes",
                "data",
                "created_at",
            ],
        ),
        (
            "page_snapshots",
            &[
                "id",
                "page_id",
                "source",
                "note",
                "blocks_zstd",
                "created_at",
            ],
        ),
        (
            "search_fts",
            &["page_id", "block_id", "page_name", "plain_text"],
        ),
        ("app_meta", &["key", "value"]),
    ];

    let tables: std::collections::HashSet<String> = {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<_, _>>()?
    };
    for (table, cols) in required_columns {
        if !tables.contains(*table) {
            return Err(CoreError::Validation(format!(
                "Invalid NoteBook database: missing required table '{table}'"
            )));
        }
        let existing_cols: std::collections::HashSet<String> = {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info('{table}')"))?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            rows.collect::<Result<_, _>>()?
        };
        for col in *cols {
            if !existing_cols.contains(*col) {
                return Err(CoreError::Validation(format!(
                    "Invalid NoteBook database: table '{table}' is missing required column '{col}'"
                )));
            }
        }
    }

    let format_id: Option<String> = conn
        .query_row(
            "SELECT value FROM app_meta WHERE key = 'format_id'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    match format_id.as_deref() {
        Some(fmt) if fmt == FORMAT_ID => {}
        Some(fmt) => {
            return Err(CoreError::Validation(format!(
                "Unsupported .nb format_id '{fmt}' (expected '{FORMAT_ID}')"
            )))
        }
        None => {
            return Err(CoreError::Validation(format!(
                "Invalid NoteBook database: missing format_id (expected '{FORMAT_ID}')"
            )))
        }
    }
    let version: Option<String> = conn
        .query_row(
            "SELECT value FROM app_meta WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    match version
        .as_deref()
        .and_then(|v| v.trim().parse::<u32>().ok())
    {
        Some(v) if v == CURRENT_SCHEMA_VERSION => Ok(()),
        Some(v) => Err(CoreError::Validation(format!(
            "Unsupported NoteBook schema_version {v} (supported: {CURRENT_SCHEMA_VERSION})"
        ))),
        None => Err(CoreError::Validation(
            "Invalid NoteBook database: missing or invalid schema_version".into(),
        )),
    }
}

/// Read-only preflight check run BEFORE enabling WAL or opening a file for writing.
/// Allows empty 0-table SQLite databases (to be initialized by `migrate`), but rejects
/// non-SQLite files, foreign SQLite databases, and unsupported format/schema versions
/// without modifying the file or its journal mode.
pub fn validate_file_for_open(conn: &Connection) -> CoreResult<()> {
    validate_file_for_open_inner(conn).map_err(|err| match err {
        CoreError::Database(db_err) => {
            CoreError::Validation(format!("Invalid NoteBook database: {db_err}"))
        }
        other => other,
    })
}

fn validate_file_for_open_inner(conn: &Connection) -> CoreResult<()> {
    let existing_table_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'",
        [],
        |row| row.get(0),
    )?;
    if existing_table_count == 0 {
        return Ok(());
    }

    let has_app_meta: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_meta')",
        [],
        |row| row.get(0),
    )?;
    if !has_app_meta {
        return Err(CoreError::Validation(
            "Invalid NoteBook database: existing database is missing NoteBook schema".into(),
        ));
    }

    let format_id: Option<String> = conn
        .query_row(
            "SELECT value FROM app_meta WHERE key = 'format_id'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    match format_id.as_deref() {
        Some(fmt) if fmt == FORMAT_ID => {}
        Some(fmt) => {
            return Err(CoreError::Validation(format!(
                "Unsupported .nb format_id '{fmt}' (expected '{FORMAT_ID}')"
            )))
        }
        None => {
            return Err(CoreError::Validation(format!(
                "Invalid NoteBook database: missing format_id (expected '{FORMAT_ID}')"
            )))
        }
    }

    let version: Option<String> = conn
        .query_row(
            "SELECT value FROM app_meta WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    match version
        .as_deref()
        .and_then(|v| v.trim().parse::<u32>().ok())
    {
        Some(v) if v == CURRENT_SCHEMA_VERSION => Ok(()),
        Some(v) => Err(CoreError::Validation(format!(
            "Unsupported NoteBook schema_version {v} (supported: {CURRENT_SCHEMA_VERSION})"
        ))),
        None => Err(CoreError::Validation(
            "Invalid NoteBook database: missing or invalid schema_version".into(),
        )),
    }
}

/// Run idempotent schema initialization / migration creating all NoteBook tables.
pub fn migrate(conn: &mut Connection) -> CoreResult<()> {
    let existing_table_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'",
        [],
        |row| row.get(0),
    )?;

    if existing_table_count > 0 {
        let has_app_meta: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_meta')",
            [],
            |row| row.get(0),
        )?;
        if !has_app_meta {
            return Err(CoreError::Validation(
                "Invalid NoteBook database: existing database is missing NoteBook schema".into(),
            ));
        }
        let format_id: Option<String> = conn
            .query_row(
                "SELECT value FROM app_meta WHERE key = 'format_id'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        match format_id.as_deref() {
            Some(fmt) if fmt == FORMAT_ID => {}
            Some(fmt) => {
                return Err(CoreError::Validation(format!(
                    "Unsupported .nb format_id '{fmt}' (expected '{FORMAT_ID}')"
                )))
            }
            None => {
                return Err(CoreError::Validation(format!(
                    "Invalid NoteBook database: missing format_id (expected '{FORMAT_ID}')"
                )))
            }
        }
        let version: Option<String> = conn
            .query_row(
                "SELECT value FROM app_meta WHERE key = 'schema_version'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        match version
            .as_deref()
            .and_then(|v| v.trim().parse::<u32>().ok())
        {
            Some(v) if v == CURRENT_SCHEMA_VERSION => {}
            Some(v) => {
                return Err(CoreError::Validation(format!(
                    "Unsupported NoteBook schema_version {v} (supported: {CURRENT_SCHEMA_VERSION})"
                )))
            }
            None => {
                return Err(CoreError::Validation(
                    "Invalid NoteBook database: missing or invalid schema_version".into(),
                ))
            }
        }

        let has_parent_idx: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_blocks_parent')",
            [],
            |row| row.get(0),
        )?;
        let has_fts_map: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_fts_map')",
            [],
            |row| row.get(0),
        )?;
        let has_fts_map_idx: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_search_fts_map_page')",
            [],
            |row| row.get(0),
        )?;
        let current_app_version: Option<String> = conn
            .query_row(
                "SELECT value FROM app_meta WHERE key = 'app_version'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if has_parent_idx
            && has_fts_map
            && has_fts_map_idx
            && current_app_version.as_deref() == Some(env!("CARGO_PKG_VERSION"))
        {
            return Ok(());
        }
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(SCHEMA_V1_SQL)?;

    // Backfill search_fts_map if opening a legacy v1 database that had FTS rows without map entries.
    let map_empty: bool = tx.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM search_fts_map LIMIT 1)",
        [],
        |row| row.get(0),
    )?;
    if map_empty {
        tx.execute(
            "INSERT OR REPLACE INTO search_fts_map (block_id, page_id, fts_rowid) \
             SELECT CASE WHEN block_id = '' THEN '__page__:' || page_id ELSE block_id END, page_id, rowid FROM search_fts",
            [],
        )?;
    }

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
    let existing_ver: Option<String> = tx
        .query_row(
            "SELECT value FROM app_meta WHERE key = 'app_version'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if existing_ver.as_deref() != Some(env!("CARGO_PKG_VERSION")) {
        tx.execute(
            "INSERT OR REPLACE INTO app_meta (key, value) VALUES ('app_version', ?1)",
            [env!("CARGO_PKG_VERSION")],
        )?;
    }

    tx.commit()?;
    Ok(())
}
