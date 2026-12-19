use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use crate::error::{CoreError, CoreResult};

pub const DEFAULT_DB_FILENAME: &str = "notebook.nb";
pub const DEFAULT_CONFIG_FILENAME: &str = "config.json";

/// Self-contained portable directory layout next to the application executable
/// (or an explicit base directory). Never resolves to OS AppData / Roaming / LocalAppData.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortablePaths {
    base_dir: PathBuf,
    db_file_override: Option<PathBuf>,
}

impl PortablePaths {
    /// Construct portable paths rooted at an explicit base directory.
    pub fn from_base_dir(base_dir: impl Into<PathBuf>) -> Self {
        Self {
            base_dir: base_dir.into(),
            db_file_override: None,
        }
    }

    /// Resolve portable paths relative to the current executable's parent directory.
    pub fn from_current_exe() -> CoreResult<Self> {
        let exe = std::env::current_exe()?;
        let base_dir = exe
            .parent()
            .ok_or_else(|| {
                CoreError::Config("Unable to determine parent directory of executable".to_string())
            })?
            .to_path_buf();
        Ok(Self::from_base_dir(base_dir))
    }

    /// Resolve paths for CLI usage:
    /// - `base_override` overrides the base directory (defaults to current exe directory).
    /// - `db_file_override` (`--file <path>`) targets a specific `.nb` file while keeping config next to the app.
    pub fn resolve_for_cli(
        db_file_override: Option<PathBuf>,
        base_override: Option<PathBuf>,
    ) -> CoreResult<Self> {
        let mut paths = match base_override {
            Some(base) => Self::from_base_dir(base),
            None => Self::from_current_exe()?,
        };
        paths.db_file_override = db_file_override;
        Ok(paths)
    }

    /// Override only the `.nb` database file path (e.g. CLI `--file`).
    pub fn with_db_file(mut self, db_file: impl Into<PathBuf>) -> Self {
        self.db_file_override = Some(db_file.into());
        self
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    pub fn data_dir(&self) -> PathBuf {
        self.base_dir.join("data")
    }

    pub fn db_file(&self) -> PathBuf {
        self.db_file_override
            .clone()
            .unwrap_or_else(|| self.data_dir().join(DEFAULT_DB_FILENAME))
    }

    pub fn config_file(&self) -> PathBuf {
        self.data_dir().join(DEFAULT_CONFIG_FILENAME)
    }

    pub fn cache_dir(&self) -> PathBuf {
        self.base_dir.join("cache")
    }

    /// Explicit WebView2 user-data & cache directory (`<base_dir>/cache/webview`).
    pub fn webview_cache_dir(&self) -> PathBuf {
        self.cache_dir().join("webview")
    }

    pub fn skills_dir(&self) -> PathBuf {
        self.base_dir.join("skills")
    }

    pub fn cli_executable(&self) -> PathBuf {
        #[cfg(windows)]
        {
            self.base_dir.join("nb.exe")
        }
        #[cfg(not(windows))]
        {
            self.base_dir.join("nb")
        }
    }

    /// Ensure `<base_dir>/data/` and `<base_dir>/cache/webview/` (and db parent dir if overridden) exist.
    pub fn ensure_dirs(&self) -> CoreResult<()> {
        fs::create_dir_all(self.data_dir())?;
        fs::create_dir_all(self.webview_cache_dir())?;
        if let Some(parent) = self.db_file().parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        Ok(())
    }
}

/// Build a SQLite sidecar path (`-wal`, `-shm`, `-journal`) by appending `suffix` directly to `db_path`.
pub fn db_sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os: OsString = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn lexically_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn normalize_path_for_compare(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return canon;
    }
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(path)
    } else {
        path.to_path_buf()
    };
    let clean = lexically_normalize(&abs);
    let mut suffix: Vec<OsString> = Vec::new();
    let mut cursor = clean.as_path();
    while !cursor.exists() {
        if let Some(name) = cursor.file_name() {
            suffix.push(name.to_os_string());
        } else {
            break;
        }
        match cursor.parent() {
            Some(p) if !p.as_os_str().is_empty() && p != cursor => cursor = p,
            _ => break,
        }
    }
    let mut base = fs::canonicalize(cursor).unwrap_or_else(|_| cursor.to_path_buf());
    for seg in suffix.into_iter().rev() {
        base.push(seg);
    }
    base
}

fn canonical_compare_key(path: &Path) -> String {
    let norm = normalize_path_for_compare(path);
    let raw = norm.to_string_lossy().replace('\\', "/");
    let stripped = raw
        .strip_prefix("//?/")
        .unwrap_or(raw.as_str())
        .trim_end_matches('/');
    #[cfg(windows)]
    {
        stripped.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        stripped.to_string()
    }
}

/// Return `true` if `a` and `b` resolve to the same file path, even when one or both paths do not
/// yet exist on disk (e.g. SQLite `-wal`/`-shm`/`-journal` sidecars or an uncreated `config.json`).
pub fn paths_refer_to_same_target(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    canonical_compare_key(a) == canonical_compare_key(b)
}

/// Validate that a file output path does not point to an existing directory, the active `.nb`
/// database file, its `-wal`/`-shm`/`-journal` sidecar files, or the active `config.json` file.
pub fn validate_protected_output_file(
    dest_path: &Path,
    db_file: Option<&Path>,
    config_file: Option<&Path>,
) -> CoreResult<()> {
    if dest_path.as_os_str().is_empty() {
        return Err(CoreError::Validation(
            "Output destination path cannot be empty".into(),
        ));
    }
    if dest_path.to_string_lossy().contains('\0') {
        return Err(CoreError::Validation(
            "Output destination path contains an invalid NUL character".into(),
        ));
    }
    if dest_path.exists() && dest_path.is_dir() {
        return Err(CoreError::Validation(format!(
            "Output destination is an existing directory, expected a file path: {}",
            dest_path.display()
        )));
    }

    if let Some(db) = db_file {
        if paths_refer_to_same_target(dest_path, db) {
            return Err(CoreError::Validation(format!(
                "Refusing to overwrite protected notebook database file: {}",
                db.display()
            )));
        }
        for suffix in ["-wal", "-shm", "-journal"] {
            let sidecar = db_sidecar_path(db, suffix);
            if paths_refer_to_same_target(dest_path, &sidecar) {
                return Err(CoreError::Validation(format!(
                    "Refusing to overwrite protected SQLite sidecar file ({suffix}): {}",
                    sidecar.display()
                )));
            }
        }
    }

    if let Some(cfg) = config_file {
        if paths_refer_to_same_target(dest_path, cfg) {
            return Err(CoreError::Validation(format!(
                "Refusing to overwrite protected configuration file: {}",
                cfg.display()
            )));
        }
    }

    Ok(())
}

/// Allocate a unique sibling temporary path in the same directory as `dest_path`.
pub(crate) fn unique_sibling_temp_path(dest_path: &Path, tag: &str) -> CoreResult<PathBuf> {
    let parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = dest_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("output");
    for _ in 0..16 {
        let unique = rand::random::<u64>();
        let candidate = parent.join(format!(
            ".{file_name}.{tag}-{}-{unique:016x}",
            std::process::id()
        ));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(CoreError::Validation(
        "Unable to allocate a unique temporary output path".into(),
    ))
}

/// Replace `dest_path` with `temp_path` (which must live on the same filesystem), falling back to
/// backup-and-swap on platforms where renaming over an existing file fails.
pub(crate) fn install_temp_file(temp_path: &Path, dest_path: &Path) -> CoreResult<()> {
    match fs::rename(temp_path, dest_path) {
        Ok(()) => Ok(()),
        Err(first_err) => {
            if !dest_path.exists() {
                return Err(CoreError::Io(first_err));
            }
            let backup_path = unique_sibling_temp_path(dest_path, "backup")?;
            fs::rename(dest_path, &backup_path)?;
            match fs::rename(temp_path, dest_path) {
                Ok(()) => {
                    let _ = fs::remove_file(&backup_path);
                    Ok(())
                }
                Err(install_err) => match fs::rename(&backup_path, dest_path) {
                    Ok(()) => Err(CoreError::Io(install_err)),
                    Err(restore_err) => Err(CoreError::Validation(format!(
                        "Failed to replace destination: {install_err}; restoring previous file also failed: {restore_err} (previous file preserved at {})",
                        backup_path.display()
                    ))),
                },
            }
        }
    }
}

/// Atomically write `bytes` to `dest_path` using a sibling temporary file + rename/swap so failed
/// writes never corrupt an existing file or leave partial outputs behind.
pub fn atomic_write_file(dest_path: &Path, bytes: &[u8]) -> CoreResult<()> {
    if dest_path.exists() && dest_path.is_dir() {
        return Err(CoreError::Validation(format!(
            "Output destination is an existing directory, expected a file path: {}",
            dest_path.display()
        )));
    }
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let temp_path = unique_sibling_temp_path(dest_path, "tmp")?;
    let write_res = (|| -> CoreResult<()> {
        let mut f = fs::File::create(&temp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp_path);
        return Err(err);
    }
    if let Err(err) = install_temp_file(&temp_path, dest_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(err);
    }
    Ok(())
}
