use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use crate::models::AmbiguousPageCandidate;

pub type CoreResult<T> = Result<T, CoreError>;

/// Structured JSON error payload returned over Tauri IPC and CLI `--json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorPayload {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("Page not found: {query}")]
    PageNotFound { query: String },

    #[error("Ambiguous page identifier '{query}': matched {count} pages", count = candidates.len())]
    AmbiguousPage {
        query: String,
        candidates: Vec<AmbiguousPageCandidate>,
    },

    #[error("Group not found: {id}")]
    GroupNotFound { id: String },

    #[error("Block not found: {id}")]
    BlockNotFound { id: String },

    #[error("Asset not found: {hash}")]
    AssetNotFound { hash: String },

    #[error("Snapshot not found: {id}")]
    SnapshotNotFound { id: String },

    #[error("Optimistic lock conflict on page '{page_id}': expected version {expected_version}, actual version {actual_version}")]
    VersionConflict {
        page_id: String,
        expected_version: i64,
        actual_version: i64,
    },

    #[error("Validation error: {0}")]
    Validation(String),

    #[error("{message}")]
    FileConflict {
        message: String,
        conflicts: Vec<String>,
    },

    #[error("Config error: {0}")]
    Config(String),

    #[error("Compression error: {0}")]
    Compression(String),

    #[error("Database error: {0}")]
    Database(#[from] rusqlite::Error),

    #[error("JSON serialization error: {0}")]
    SerdeJson(#[from] serde_json::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl CoreError {
    pub fn code(&self) -> &'static str {
        match self {
            CoreError::PageNotFound { .. } => "PAGE_NOT_FOUND",
            CoreError::AmbiguousPage { .. } => "AMBIGUOUS_PAGE",
            CoreError::GroupNotFound { .. } => "GROUP_NOT_FOUND",
            CoreError::BlockNotFound { .. } => "BLOCK_NOT_FOUND",
            CoreError::AssetNotFound { .. } => "ASSET_NOT_FOUND",
            CoreError::SnapshotNotFound { .. } => "SNAPSHOT_NOT_FOUND",
            CoreError::VersionConflict { .. } => "VERSION_CONFLICT",
            CoreError::Validation(_) => "VALIDATION_ERROR",
            CoreError::FileConflict { .. } => "FILE_CONFLICT",
            CoreError::Config(_) => "CONFIG_ERROR",
            CoreError::Compression(_) => "COMPRESSION_ERROR",
            CoreError::Database(_) => "DATABASE_ERROR",
            CoreError::SerdeJson(_) => "JSON_ERROR",
            CoreError::Io(_) => "IO_ERROR",
        }
    }

    pub fn to_payload(&self) -> ErrorPayload {
        let details = match self {
            CoreError::AmbiguousPage { query, candidates } => Some(serde_json::json!({
                "query": query,
                "candidates": candidates,
            })),
            CoreError::VersionConflict {
                page_id,
                expected_version,
                actual_version,
            } => Some(serde_json::json!({
                "page_id": page_id,
                "expected_version": expected_version,
                "actual_version": actual_version,
            })),
            CoreError::PageNotFound { query } => Some(serde_json::json!({ "query": query })),
            CoreError::GroupNotFound { id } => Some(serde_json::json!({ "id": id })),
            CoreError::BlockNotFound { id } => Some(serde_json::json!({ "id": id })),
            CoreError::AssetNotFound { hash } => Some(serde_json::json!({ "hash": hash })),
            CoreError::SnapshotNotFound { id } => Some(serde_json::json!({ "id": id })),
            CoreError::FileConflict { conflicts, .. } => {
                Some(serde_json::json!({ "conflicts": conflicts }))
            }
            _ => None,
        };

        ErrorPayload {
            code: self.code().to_string(),
            message: self.to_string(),
            details,
        }
    }
}
