use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::error::CoreResult;
use crate::schema;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct CheckpointStats {
    pub busy: i64,
    pub log_frames: i64,
    pub checkpointed_frames: i64,
}

/// Low-level SQLite connection wrapper ensuring foreign keys, WAL, busy_timeout,
/// and graceful `wal_checkpoint(TRUNCATE)` on shutdown.
pub struct NotebookDb {
    conn: Connection,
    path: Option<PathBuf>,
}

impl NotebookDb {
    /// Open or create a file-backed `.nb` SQLite database.
    pub fn open_file(path: impl AsRef<Path>) -> CoreResult<Self> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let mut conn = Connection::open_with_flags(&path, flags)?;
        schema::configure_connection(&conn, true)?;
        schema::migrate(&mut conn)?;
        Ok(Self {
            conn,
            path: Some(path),
        })
    }

    /// Open an in-memory SQLite database (useful for tests and staging exports).
    pub fn open_in_memory() -> CoreResult<Self> {
        let mut conn = Connection::open_in_memory()?;
        schema::configure_connection(&conn, false)?;
        schema::migrate(&mut conn)?;
        Ok(Self { conn, path: None })
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn conn_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// Read SQLite `PRAGMA data_version` to detect writes committed by external processes (e.g. `nb` CLI).
    pub fn data_version(&self) -> CoreResult<i64> {
        let v: i64 = self
            .conn
            .query_row("PRAGMA data_version", [], |row| row.get(0))?;
        Ok(v)
    }

    /// Read a key from `app_meta`.
    pub fn get_meta(&self, key: &str) -> CoreResult<Option<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT value FROM app_meta WHERE key = ?1")?;
        let mut rows = stmt.query([key])?;
        if let Some(row) = rows.next()? {
            Ok(Some(row.get(0)?))
        } else {
            Ok(None)
        }
    }

    /// Set a key in `app_meta`.
    pub fn set_meta(&self, key: &str, value: &str) -> CoreResult<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO app_meta (key, value) VALUES (?1, ?2)",
            [key, value],
        )?;
        Ok(())
    }

    /// Execute `PRAGMA wal_checkpoint(TRUNCATE)` so idle/exiting storage stays a clean single `.nb` file.
    pub fn checkpoint_truncate(&self) -> CoreResult<CheckpointStats> {
        let stats = self.conn.query_row(
            "PRAGMA wal_checkpoint(TRUNCATE)",
            [],
            |row| {
                Ok(CheckpointStats {
                    busy: row.get(0)?,
                    log_frames: row.get(1)?,
                    checkpointed_frames: row.get(2)?,
                })
            },
        )?;
        Ok(stats)
    }

    /// Run `VACUUM` followed by `wal_checkpoint(TRUNCATE)`.
    pub fn vacuum(&self) -> CoreResult<()> {
        self.conn.execute_batch("VACUUM;")?;
        if self.path.is_some() {
            let _ = self.checkpoint_truncate()?;
        }
        Ok(())
    }

    /// Explicitly checkpoint and close the database connection.
    pub fn close(self) -> CoreResult<()> {
        if self.path.is_some() {
            let _ = self.checkpoint_truncate();
        }
        Ok(())
    }
}

impl Drop for NotebookDb {
    fn drop(&mut self) {
        if self.path.is_some() {
            let _ = self.checkpoint_truncate();
        }
    }
}
