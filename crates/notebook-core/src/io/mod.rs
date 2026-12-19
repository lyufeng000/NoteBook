pub mod export_html;
pub mod export_markdown;
pub mod import_nb;
pub mod import_notion;
pub mod import_obsidian;
pub mod markdown;

use std::fs;
use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// Maximum size of a single local import source file (Markdown note or attachment).
pub const MAX_LOCAL_IMPORT_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Maximum cumulative size of local files inspected by one directory import.
pub const MAX_LOCAL_IMPORT_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

/// Read a local file with a hard upper bound, never buffering more than `max_bytes + 1`.
pub(crate) fn read_file_limited(path: &Path, max_bytes: u64) -> crate::error::CoreResult<Vec<u8>> {
    let meta = fs::metadata(path)?;
    if meta.len() > max_bytes {
        return Err(crate::error::CoreError::Validation(format!(
            "Import source file exceeds size limit ({} bytes > {} bytes): {}",
            meta.len(),
            max_bytes,
            path.display()
        )));
    }
    let file = fs::File::open(path)?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)?;
    if buf.len() as u64 > max_bytes {
        return Err(crate::error::CoreError::Validation(format!(
            "Import source file exceeds size limit ({} bytes): {}",
            max_bytes,
            path.display()
        )));
    }
    Ok(buf)
}

/// Tracks rows/assets created during an import so a failed write phase can be rolled back.
#[derive(Default)]
pub(crate) struct ImportRollback {
    pub group_ids: Vec<String>,
    pub page_ids: Vec<String>,
    pub asset_hashes: Vec<String>,
}

impl ImportRollback {
    pub fn record_group(&mut self, id: &str) {
        self.group_ids.push(id.to_string());
    }

    pub fn record_page(&mut self, id: &str) {
        self.page_ids.push(id.to_string());
    }

    pub fn put_asset(
        &mut self,
        store: &mut crate::NotebookStore,
        bytes: &[u8],
        mime: &str,
        filename: Option<&str>,
    ) -> crate::error::CoreResult<crate::models::AssetMeta> {
        let hash = crate::repo::assets::sha256_hex(bytes);
        let existed: bool = store
            .db()
            .conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM asset_blobs WHERE hash = ?1)",
                [&hash],
                |row| row.get(0),
            )
            .unwrap_or(false);
        let meta = store.put_asset(bytes, mime, filename)?;
        if !existed {
            self.asset_hashes.push(meta.hash.clone());
        }
        Ok(meta)
    }

    /// Best-effort cleanup after a failed import write phase.
    pub fn cleanup(self, store: &mut crate::NotebookStore) {
        let conn = store.db().conn();
        for gid in &self.group_ids {
            if let Ok(mut stmt) = conn.prepare("SELECT id FROM pages WHERE group_id = ?1") {
                if let Ok(rows) = stmt.query_map([gid], |row| row.get::<_, String>(0)) {
                    for pid in rows.flatten() {
                        let _ = crate::repo::delete_page_fts(conn, &pid);
                    }
                }
            }
            let _ = conn.execute("DELETE FROM groups WHERE id = ?1", [gid]);
        }
        for pid in &self.page_ids {
            let _ = crate::repo::delete_page_fts(conn, pid);
            let _ = conn.execute("DELETE FROM pages WHERE id = ?1", [pid]);
        }
        for hash in &self.asset_hashes {
            let _ = conn.execute("DELETE FROM asset_blobs WHERE hash = ?1", [hash]);
        }
    }
}

/// Common options for importing Notion, Obsidian, or external `.nb` files.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ImportOptions {
    /// Target group ID to import into. If `None`, creates a dedicated imported group
    /// (or reuses the first active group when `target_parent_page_id` is set).
    pub target_group_id: Option<String>,
    /// Optional parent page ID (or name/path) under which imported pages will be nested.
    pub target_parent_page_id: Option<String>,
    /// Optional custom name for the newly created group when `target_group_id` is `None`.
    pub group_name: Option<String>,
}

/// Summary returned by all M4 import operations.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImportResult {
    pub format: String,
    pub group_id: String,
    pub imported_pages: usize,
    pub imported_blocks: usize,
    pub imported_assets: usize,
    pub root_page_ids: Vec<String>,
    pub warnings: Vec<String>,
}

/// Options for Markdown directory export.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarkdownExportOptions {
    /// Export only a specific page (and its sub-page tree when `include_children` is true;
    /// supports `id`, `name`, or path). When `None`, exports all active groups and pages.
    pub root_page_identifier: Option<String>,
    /// Include descendant subpages when `root_page_identifier` is provided (default `true`).
    #[serde(default = "default_true")]
    pub include_children: bool,
    /// Allow overwriting existing files inside `dest_dir` when path conflicts occur (default `false`).
    #[serde(default)]
    pub overwrite: bool,
    /// Optional custom filename (with or without `.md`) for single-page export
    /// (`root_page_identifier.is_some() && !include_children`). Falls back to the page title if blank.
    #[serde(default)]
    pub single_page_filename: Option<String>,
}

impl Default for MarkdownExportOptions {
    fn default() -> Self {
        Self {
            root_page_identifier: None,
            include_children: true,
            overwrite: false,
            single_page_filename: None,
        }
    }
}

/// Options for standalone offline static HTML export.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HtmlExportOptions {
    /// Export a specific page (and its descendants when `include_children` is true).
    /// When `None`, exports all active pages in the workspace into a single navigable HTML file.
    pub root_page_identifier: Option<String>,
    /// Include descendant subpages when `root_page_identifier` is provided (default `true`).
    #[serde(default = "default_true")]
    pub include_children: bool,
    /// Optional initial theme: `"light"` or `"dark"` (defaults to `"light"`).
    pub initial_theme: Option<String>,
    /// Optional custom document title.
    pub title: Option<String>,
}

impl Default for HtmlExportOptions {
    fn default() -> Self {
        Self {
            root_page_identifier: None,
            include_children: true,
            initial_theme: None,
            title: None,
        }
    }
}

fn default_true() -> bool {
    true
}

/// Summary returned by Markdown and static HTML export operations.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StaticExportResult {
    pub format: String,
    pub output_path: String,
    pub page_count: usize,
    pub block_count: usize,
    pub asset_count: usize,
    pub total_bytes: u64,
}

/// Strip a trailing Notion 32-character hexadecimal UUID suffix from a filename or folder name.
///
/// Examples:
/// - `"Linear Algebra 1a2b3c4d5e6f7890abcdef1234567890"` -> `"Linear Algebra"`
/// - `"高数笔记_a1b2c3d4e5f678901234567890abcdef"` -> `"高数笔记"`
/// - `"Regular Page 2026"` -> `"Regular Page 2026"`
pub fn strip_notion_hex_id(name: &str) -> String {
    let trimmed = name.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() > 32 {
        let suffix = &bytes[bytes.len() - 32..];
        if suffix.iter().all(|b| b.is_ascii_hexdigit()) {
            let sep = bytes[bytes.len() - 33];
            if sep == b' ' || sep == b'_' || sep == b'-' {
                let prefix = trimmed[..bytes.len() - 33].trim();
                if !prefix.is_empty() {
                    return prefix.to_string();
                }
            }
        }
    }
    trimmed.to_string()
}

/// Infer MIME type from file extension for imported/exported binary attachments.
pub fn infer_mime_from_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        Some("pdf") => "application/pdf",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// Infer file extension from MIME type when exporting assets.
pub fn extension_for_mime(mime: &str) -> &'static str {
    match mime.to_ascii_lowercase().as_str() {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "image/bmp" => "bmp",
        "image/x-icon" => "ico",
        "image/avif" => "avif",
        "application/pdf" => "pdf",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "audio/mpeg" => "mp3",
        "audio/wav" => "wav",
        _ => "bin",
    }
}

/// Check whether a file extension is a common binary image/media attachment.
pub fn is_image_or_media_extension(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "avif"
    )
}

/// Sanitize a page/group title into a safe Windows & POSIX filename stem.
pub fn sanitize_filename(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.trim().chars() {
        if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control() {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let mut cleaned: String = out
        .trim()
        .trim_end_matches(['.', ' '])
        .trim_start_matches('.')
        .chars()
        .take(120)
        .collect();
    cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if cleaned.is_empty() {
        return "untitled".to_string();
    }

    // Guard Windows reserved device names even with extensions or trailing spaces before dots (`CON.notes`, `CON .`).
    let is_reserved = |s: &str| {
        matches!(
            s.to_ascii_uppercase().as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        )
    };
    if let Some((stem, rest)) = cleaned.split_once('.') {
        let stem_clean = stem.trim_end_matches(['.', ' ']);
        if is_reserved(stem_clean) {
            return format!("{stem_clean}_.{rest}");
        }
    } else if is_reserved(&cleaned) {
        return format!("{cleaned}_");
    }
    cleaned
}

/// URL-decode a Markdown path segment (e.g. `My%20Note%20123.md` -> `My Note 123.md`).
pub fn percent_decode_path(raw: &str) -> String {
    percent_encoding::percent_decode_str(raw)
        .decode_utf8_lossy()
        .into_owned()
}
