use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use rusqlite::backup::Backup;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};
use crate::paths::db_sidecar_path;
use crate::schema;

/// RAII guard for a SQLite read-only snapshot transaction (`BEGIN DEFERRED` ... `ROLLBACK`).
///
/// Ensures multi-step reads (page tree + blocks + assets during export or `.nb` import) observe
/// a single consistent database snapshot, even while another process writes concurrently.
pub struct ReadTransactionGuard<'a> {
    conn: &'a Connection,
    active: bool,
}

impl<'a> ReadTransactionGuard<'a> {
    pub fn begin(conn: &'a Connection) -> CoreResult<Self> {
        if conn.is_autocommit() {
            conn.execute_batch("BEGIN DEFERRED;")?;
            Ok(Self { conn, active: true })
        } else {
            Ok(Self {
                conn,
                active: false,
            })
        }
    }
}

impl Drop for ReadTransactionGuard<'_> {
    fn drop(&mut self) {
        if self.active && !self.conn.is_autocommit() {
            let _ = self.conn.execute_batch("ROLLBACK;");
        }
    }
}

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
    ///
    /// If the target file already exists and is non-empty, its NoteBook schema/format is validated
    /// read-only BEFORE switching `journal_mode` to WAL or executing any writes. Foreign SQLite
    /// databases and non-SQLite files are therefore rejected without modifying a single byte or
    /// creating `-wal`/`-shm` sidecars.
    pub fn open_file(path: impl AsRef<Path>) -> CoreResult<Self> {
        let path = path.as_ref().to_path_buf();
        if path.exists() {
            if !path.is_file() {
                return Err(CoreError::Validation(format!(
                    "Notebook path is not a file: {}",
                    path.display()
                )));
            }
            let file_len = fs::metadata(&path)?.len();
            if file_len > 0 {
                preflight_validate_existing_file(&path)?;
            }
        }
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
        let has_live_sidecar = has_non_empty_sidecar(&path);
        if has_live_sidecar {
            let (conn, temp_dir) = snapshot_live_db_read_only(&path, true)?;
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

fn has_non_empty_sidecar(path: &Path) -> bool {
    ["-wal", "-journal"].iter().any(|suffix| {
        let side = db_sidecar_path(path, suffix);
        fs::metadata(&side).map(|m| m.len() > 0).unwrap_or(false)
    })
}

/// Validate an existing non-empty file BEFORE opening it read-write or switching to WAL.
fn preflight_validate_existing_file(path: &Path) -> CoreResult<()> {
    if !has_non_empty_sidecar(path) {
        let uri = sqlite_immutable_uri(path);
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_URI;
        let conn = Connection::open_with_flags(&uri, flags).map_err(|e| {
            CoreError::Validation(format!(
                "Invalid NoteBook database {}: {e}",
                path.display()
            ))
        })?;
        schema::configure_read_only_connection(&conn)?;
        schema::validate_file_for_open(&conn)?;
        return Ok(());
    }

    // Live WAL/journal sidecars exist: open read-only (or isolated snapshot) without mutating source.
    let ro_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if let Ok(conn) = Connection::open_with_flags(path, ro_flags) {
        if schema::configure_read_only_connection(&conn).is_ok() {
            let res = schema::validate_file_for_open(&conn);
            if !matches!(res, Err(CoreError::Validation(ref msg)) if msg.contains("readonly") || msg.contains("unable to open")) {
                return res;
            }
        }
    }

    let (conn, temp_dir) = snapshot_live_db_read_only(path, false)?;
    drop(conn);
    let _ = fs::remove_dir_all(&temp_dir);
    Ok(())
}

#[derive(PartialEq, Eq)]
struct FileFingerprint {
    exists: bool,
    len: u64,
    modified: Option<SystemTime>,
}

fn fingerprint_file(path: &Path) -> FileFingerprint {
    match fs::metadata(path) {
        Ok(m) => FileFingerprint {
            exists: true,
            len: m.len(),
            modified: m.modified().ok(),
        },
        Err(_) => FileFingerprint {
            exists: false,
            len: 0,
            modified: None,
        },
    }
}

fn fingerprint_db_bundle(path: &Path) -> Vec<FileFingerprint> {
    vec![
        fingerprint_file(path),
        fingerprint_file(&db_sidecar_path(path, "-wal")),
        fingerprint_file(&db_sidecar_path(path, "-shm")),
        fingerprint_file(&db_sidecar_path(path, "-journal")),
    ]
}

/// Snapshot a database with live `-wal`/`-journal` sidecars into an isolated temporary file
/// without modifying the source database or forcing a checkpoint on it.
///
/// Primary path: SQLite Online Backup API (`rusqlite::backup::Backup`) from a `SQLITE_OPEN_READ_ONLY`
/// connection, which coordinates via SQLite locks and never produces torn pages under concurrent
/// writes/checkpoints.
/// Fallback path (only when `SQLITE_OPEN_READ_ONLY` cannot open an orphaned WAL, e.g. missing `-shm`
/// on read-only media): verified copy checking pre/post metadata fingerprints + `PRAGMA integrity_check`.
fn snapshot_live_db_read_only(
    path: &Path,
    require_full_schema: bool,
) -> CoreResult<(Connection, PathBuf)> {
    let temp_dir = std::env::temp_dir().join(format!(
        "notebook-readonly-{}-{:016x}",
        std::process::id(),
        rand::random::<u64>()
    ));
    fs::create_dir_all(&temp_dir)?;
    let copy_main = temp_dir.join("snapshot.nb");

    // 1. Preferred: SQLite Online Backup API via read-only source connection.
    let backup_attempt = (|| -> CoreResult<Connection> {
        let src_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let src_conn = Connection::open_with_flags(path, src_flags)?;
        schema::configure_read_only_connection(&src_conn)?;

        let dst_flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let mut dst_conn = Connection::open_with_flags(&copy_main, dst_flags)?;
        {
            let backup = Backup::new(&src_conn, &mut dst_conn)?;
            backup.run_to_completion(100, Duration::from_millis(10), None)?;
        }
        drop(src_conn);

        schema::configure_read_only_connection(&dst_conn)?;
        if require_full_schema {
            schema::validate_existing_schema(&dst_conn)?;
        } else {
            schema::validate_file_for_open(&dst_conn)?;
        }
        Ok(dst_conn)
    })();

    match backup_attempt {
        Ok(conn) => return Ok((conn, temp_dir)),
        Err(CoreError::Validation(msg)) => {
            let _ = fs::remove_dir_all(&temp_dir);
            return Err(CoreError::Validation(msg));
        }
        Err(_) => {
            // Clean any partial backup file before attempting verified copy fallback.
            let _ = fs::remove_file(&copy_main);
            for suffix in ["-wal", "-shm", "-journal"] {
                let _ = fs::remove_file(db_sidecar_path(&copy_main, suffix));
            }
        }
    }

    // 2. Safe fallback for unopenable orphan WAL (e.g. read-only directory without -shm):
    // copy while verifying file fingerprints stay unchanged, then verify `PRAGMA integrity_check`.
    let mut last_err: Option<CoreError> = None;
    for _ in 0..3 {
        let before = fingerprint_db_bundle(path);
        let copy_res = (|| -> CoreResult<()> {
            let _ = fs::remove_file(&copy_main);
            for suffix in ["-wal", "-shm", "-journal"] {
                let _ = fs::remove_file(db_sidecar_path(&copy_main, suffix));
            }
            fs::copy(path, &copy_main)?;
            for suffix in ["-wal", "-shm", "-journal"] {
                let side = db_sidecar_path(path, suffix);
                if side.exists() {
                    fs::copy(&side, db_sidecar_path(&copy_main, suffix))?;
                }
            }
            Ok(())
        })();
        if let Err(e) = copy_res {
            last_err = Some(e);
            continue;
        }
        let after = fingerprint_db_bundle(path);
        if before != after {
            last_err = Some(CoreError::Validation(format!(
                "Database '{}' was modified concurrently while creating a read-only snapshot",
                path.display()
            )));
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }

        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = match Connection::open_with_flags(&copy_main, flags) {
            Ok(c) => c,
            Err(e) => {
                last_err = Some(CoreError::Validation(format!(
                    "Unable to open notebook read-only {}: {e}",
                    path.display()
                )));
                continue;
            }
        };

        let check = (|| -> CoreResult<()> {
            schema::configure_connection(&conn, true)?;
            let integrity: String =
                conn.query_row("PRAGMA integrity_check(1)", [], |row| row.get(0))?;
            if !integrity.eq_ignore_ascii_case("ok") {
                return Err(CoreError::Validation(format!(
                    "Snapshot integrity check failed for {}: {integrity}",
                    path.display()
                )));
            }
            if require_full_schema {
                schema::validate_existing_schema(&conn)?;
            } else {
                schema::validate_file_for_open(&conn)?;
            }
            conn.execute_batch("PRAGMA query_only = ON;")?;
            Ok(())
        })();

        match check {
            Ok(()) => return Ok((conn, temp_dir)),
            Err(err) => {
                drop(conn);
                last_err = Some(err);
            }
        }
    }

    let _ = fs::remove_dir_all(&temp_dir);
    Err(last_err.unwrap_or_else(|| {
        CoreError::Validation(format!(
            "Unable to create consistent read-only snapshot of {}",
            path.display()
        ))
    }))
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
