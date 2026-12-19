use std::fmt;

use notebook_core::{CoreError, ErrorPayload};

/// Distinct non-zero exit codes for reliable scripting & Agent automation.
pub const EXIT_OK: i32 = 0;
pub const EXIT_GENERAL: i32 = 1;
pub const EXIT_VALIDATION: i32 = 2;
pub const EXIT_NOT_FOUND: i32 = 3;
pub const EXIT_AMBIGUOUS: i32 = 4;
pub const EXIT_VERSION_CONFLICT: i32 = 5;
pub const EXIT_CONFIG: i32 = 6;

#[derive(Debug)]
pub enum CliError {
    Core(CoreError),
    Validation(String),
    NotFound(String),
    Io(std::io::Error),
}

pub type CliResult<T> = Result<T, CliError>;

impl From<CoreError> for CliError {
    fn from(value: CoreError) -> Self {
        CliError::Core(value)
    }
}

impl From<std::io::Error> for CliError {
    fn from(value: std::io::Error) -> Self {
        CliError::Io(value)
    }
}

impl From<serde_json::Error> for CliError {
    fn from(value: serde_json::Error) -> Self {
        CliError::Core(CoreError::SerdeJson(value))
    }
}

impl fmt::Display for CliError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CliError::Core(err) => write!(f, "{err}"),
            CliError::Validation(msg) => write!(f, "Validation error: {msg}"),
            CliError::NotFound(msg) => write!(f, "Not found: {msg}"),
            CliError::Io(err) => write!(f, "I/O error: {err}"),
        }
    }
}

impl CliError {
    pub fn exit_code(&self) -> i32 {
        match self {
            CliError::Core(core) => match core {
                CoreError::PageNotFound { .. }
                | CoreError::GroupNotFound { .. }
                | CoreError::BlockNotFound { .. }
                | CoreError::AssetNotFound { .. }
                | CoreError::SnapshotNotFound { .. } => EXIT_NOT_FOUND,
                CoreError::AmbiguousPage { .. } => EXIT_AMBIGUOUS,
                CoreError::VersionConflict { .. } => EXIT_VERSION_CONFLICT,
                CoreError::Validation(_) | CoreError::FileConflict { .. } => EXIT_VALIDATION,
                CoreError::Config(_) => EXIT_CONFIG,
                _ => EXIT_GENERAL,
            },
            CliError::Validation(_) => EXIT_VALIDATION,
            CliError::NotFound(_) => EXIT_NOT_FOUND,
            CliError::Io(_) => EXIT_GENERAL,
        }
    }

    pub fn to_payload(&self) -> ErrorPayload {
        match self {
            CliError::Core(core) => core.to_payload(),
            CliError::Validation(msg) => ErrorPayload {
                code: "VALIDATION_ERROR".to_string(),
                message: msg.clone(),
                details: None,
            },
            CliError::NotFound(msg) => ErrorPayload {
                code: "NOT_FOUND".to_string(),
                message: msg.clone(),
                details: None,
            },
            CliError::Io(err) => ErrorPayload {
                code: "IO_ERROR".to_string(),
                message: err.to_string(),
                details: None,
            },
        }
    }

    /// Render a concise, actionable human-readable error message (including full candidate
    /// lists for ambiguous pages and expected/actual versions for optimistic lock conflicts).
    pub fn format_human(&self) -> String {
        match self {
            CliError::Core(CoreError::AmbiguousPage { query, candidates }) => {
                let mut out = format!(
                    "Error [AMBIGUOUS_PAGE]: '{}' matched {} pages. Disambiguate with page ID or hierarchy path:\n",
                    query,
                    candidates.len()
                );
                for c in candidates {
                    out.push_str(&format!(
                        "  - {}  path=\"{}\"  full_path=\"{}\"\n",
                        c.id, c.path, c.full_path
                    ));
                }
                out.trim_end().to_string()
            }
            CliError::Core(CoreError::VersionConflict {
                page_id,
                expected_version,
                actual_version,
            }) => {
                format!(
                    "Error [VERSION_CONFLICT]: page '{}' expected version {}, actual version {}. Re-read the page and retry.",
                    page_id, expected_version, actual_version
                )
            }
            CliError::Core(CoreError::FileConflict { message, conflicts }) => {
                let mut out = format!("Error [FILE_CONFLICT]: {message}");
                if !conflicts.is_empty() {
                    out.push('\n');
                    for c in conflicts {
                        out.push_str(&format!("  - {c}\n"));
                    }
                    out = out.trim_end().to_string();
                }
                out
            }
            _ => {
                let payload = self.to_payload();
                format!("Error [{}]: {}", payload.code, payload.message)
            }
        }
    }
}
