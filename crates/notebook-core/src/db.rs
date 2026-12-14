use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};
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
    read_only: bool,
    checkpointed: bool,
    _temp_dir: Option<TempImportDir>,
}

struct TempImportDir {
    path: PathBuf,
}

impl Drop for TempImportDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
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
            read_only: false,
            checkpointed: false,
            _temp_dir: None,
        })
    }

    /// Open an existing `.nb` database strictly read-only.
    ///
    /// The file is never created, migrated, switched to WAL, or checkpointed. Format id,
    /// schema version and required table columns are validated instead of running migrations.
    pub fn open_file_read_only(path: impl AsRef<Path>) -> CoreResult<Self> {
        let path = path.as_ref().to_path_buf();
        if !path.exists() {
            return Err(CoreError::Validation(format!(
                "Notebook file does not exist: {}",
                path.display()
            )));
        }
        if !path.is_file() {
            return Err(CoreError::Validation(format!(
                "Notebook path is not a file: {}",
                path.display()
            )));
        }
        let has_live_sidecar = ["-wal", "-journal"].iter().any(|suffix| {
            let side = sidecar_path(&path, suffix);
            fs::metadata(&side).map(|m| m.len() > 0).unwrap_or(false)
        });
        if has_live_sidecar {
            // Uncheckpointed WAL/journal contents live in sidecar files. Work on a private copy
            // so SQLite recovery can include them without creating/modifying any source sidecar.
            let temp_dir = std::env::temp_dir().join(format!(
                "notebook-readonly-{}-{:016x}",
                std::process::id(),
                rand::random::<u64>()
            ));
            fs::create_dir_all(&temp_dir)?;
            let copy_main = temp_dir.join("snapshot.nb");
            fs::copy(&path, &copy_main)?;
            for suffix in ["-wal", "-shm", "-journal"] {
                let side = sidecar_path(&path, suffix);
                if side.exists() {
                    let dest = sidecar_path(&copy_main, suffix);
                    fs::copy(&side, dest)?;
                }
            }
            let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            let mut conn = Connection::open_with_flags(&copy_main, flags).map_err(|e| {
                let _ = fs::remove_dir_all(&temp_dir);
                CoreError::Validation(format!(
                    "Unable to open notebook read-only {}: {e}",
                    path.display()
                ))
            })?;
            if let Err(err) = (|| -> CoreResult<()> {
                schema::configure_connection(&conn, true)?;
                schema::validate_existing_schema(&conn)?;
                conn.execute_batch("PRAGMA query_only = ON;")?;
                Ok(())
            })() {
                drop(conn);
                let _ = fs::remove_dir_all(&temp_dir);
                return Err(err);
            }
            let _ = &mut conn;
            return Ok(Self {
                conn,
                path: Some(path),
                read_only: true,
                checkpointed: true,
                _temp_dir: Some(TempImportDir { path: temp_dir }),
            });
        }
        // Single self-contained file: SQLite immutable=1 opens it without locks, WAL recovery
        // sidecars, or journal writes even if the database header records journal_mode=WAL.
        let uri = sqlite_immutable_uri(&path);
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_URI;
        let conn = Connection::open_with_flags(&uri, flags).map_err(|e| {
            CoreError::Validation(format!(
                "Unable to open notebook read-only {}: {e}",
                path.display()
            ))
        })?;
        schema::configure_read_only_connection(&conn)?;
        schema::validate_existing_schema(&conn)?;
        Ok(Self {
            conn,
            path: Some(path),
            read_only: true,
            checkpointed: true,
            _temp_dir: None,
        })
    }

    /// Open an in-memory SQLite database (useful for tests and staging exports).
    pub fn open_in_memory() -> CoreResult<Self> {
        let mut conn = Connection::open_in_memory()?;
        schema::configure_connection(&conn, false)?;
        schema::migrate(&mut conn)?;
        Ok(Self {
            conn,
            path: None,
            read_only: false,
            checkpointed: false,
            _temp_dir: None,
        })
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
        let stats = self
            .conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                Ok(CheckpointStats {
                    busy: row.get(0)?,
                    log_frames: row.get(1)?,
                    checkpointed_frames: row.get(2)?,
                })
            })?;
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
    pub fn close(mut self) -> CoreResult<()> {
        if self.path.is_some() && !self.read_only && !self.checkpointed {
            self.checkpointed = true;
            let _ = self.checkpoint_truncate();
        }
        Ok(())
    }
}

impl Drop for NotebookDb {
    fn drop(&mut self) {
        if self.path.is_some() && !self.read_only && !self.checkpointed {
            self.checkpointed = true;
            let _ = self.checkpoint_truncate();
        }
    }
}

fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn sqlite_immutable_uri(path: &Path) -> String {
    let abs = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = abs.to_string_lossy().replace('\\', "/");
    let (is_unc, body) = if let Some(rest) = raw.strip_prefix("//?/UNC/") {
        (true, rest)
    } else if let Some(rest) = raw.strip_prefix("//?/") {
        (false, rest)
    } else if let Some(rest) = raw.strip_prefix("//") {
        (true, rest)
    } else {
        (false, raw.as_str())
    };
    let mut encoded = String::with_capacity(body.len() + 8);
    for b in body.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(*b, b'/' | b':' | b'-' | b'_' | b'.' | b'~') {
            encoded.push(*b as char);
        } else {
            encoded.push_str(&format!("%{b:02X}"));
        }
    }
    if is_unc {
        format!(
            "file://{}?mode=ro&immutable=1",
            encoded.trim_start_matches('/')
        )
    } else {
        format!(
            "file:///{}?mode=ro&immutable=1",
            encoded.trim_start_matches('/')
        )
    }
}
