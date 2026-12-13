use std::fs;
use std::path::{Path, PathBuf};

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
