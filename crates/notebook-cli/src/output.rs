use chrono::{DateTime, Local, TimeZone, Utc};
use notebook_core::{Block, Page};
use serde::Serialize;
use serde_json::Value;

use crate::error::CliResult;

/// Print compact JSON to stdout (token-efficient for AI Agents).
pub fn print_json<T: Serialize>(value: &T) -> CliResult<()> {
    let encoded = serde_json::to_string(value)?;
    println!("{encoded}");
    Ok(())
}

/// Print pretty JSON to stdout (used for human-readable `nb config get`).
pub fn print_pretty_json<T: Serialize>(value: &T) -> CliResult<()> {
    let encoded = serde_json::to_string_pretty(value)?;
    println!("{encoded}");
    Ok(())
}

/// Format epoch milliseconds as compact local-ish ISO-8601 UTC timestamp (`YYYY-MM-DD HH:MM:SSZ`).
pub fn format_timestamp_ms(ms: i64) -> String {
    match Utc.timestamp_millis_opt(ms).single() {
        Some(dt) => {
            let local: DateTime<Local> = dt.into();
            local.format("%Y-%m-%d %H:%M:%S").to_string()
        }
        None => ms.to_string(),
    }
}

/// Lean, token-efficient page node projection for `nb tree`.
#[derive(Debug, Clone, Serialize)]
pub struct TreePageView {
    pub id: String,
    pub name: String,
    pub path: String,
    pub full_path: String,
    pub pinned: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<TreePageView>,
}

/// Lean group projection for `nb tree`.
#[derive(Debug, Clone, Serialize)]
pub struct TreeGroupView {
    pub id: String,
    pub name: String,
    pub pages: Vec<TreePageView>,
}

/// Lean pinned page entry for `nb tree`.
#[derive(Debug, Clone, Serialize)]
pub struct PinnedPageView {
    pub id: String,
    pub name: String,
    pub path: String,
    pub full_path: String,
}

/// Top-level JSON output of `nb tree`.
#[derive(Debug, Clone, Serialize)]
pub struct TreeOutput {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pinned: Vec<PinnedPageView>,
    pub groups: Vec<TreeGroupView>,
}

/// Clean JSON projection for a single page (with computed hierarchy paths).
#[derive(Debug, Clone, Serialize)]
pub struct PageSummaryView {
    pub id: String,
    pub name: String,
    pub group_id: String,
    pub parent_id: Option<String>,
    pub icon: Option<String>,
    pub pinned: bool,
    pub full_width: bool,
    pub version: i64,
    pub path: String,
    pub full_path: String,
}

impl PageSummaryView {
    pub fn from_page(page: &Page, path: String, full_path: String) -> Self {
        Self {
            id: page.id.clone(),
            name: page.name.clone(),
            group_id: page.group_id.clone(),
            parent_id: page.parent_id.clone(),
            icon: page.icon.clone(),
            pinned: page.pinned,
            full_width: page.full_width,
            version: page.version,
            path,
            full_path,
        }
    }
}

/// Clean JSON projection for a block (with parsed `props` and `content` instead of double-escaped strings).
#[derive(Debug, Clone, Serialize)]
pub struct BlockView {
    pub id: String,
    pub page_id: String,
    pub parent_block_id: Option<String>,
    #[serde(rename = "type")]
    pub block_type: String,
    pub sort_order: f64,
    pub props: Value,
    pub content: Value,
    pub plain_text: String,
    pub has_children: bool,
    pub child_count: i64,
}

impl From<&Block> for BlockView {
    fn from(b: &Block) -> Self {
        Self {
            id: b.id.clone(),
            page_id: b.page_id.clone(),
            parent_block_id: b.parent_block_id.clone(),
            block_type: b.block_type.clone(),
            sort_order: b.sort_order,
            props: b.props_value(),
            content: b.content_value(),
            plain_text: b.plain_text.clone(),
            has_children: b.has_children,
            child_count: b.child_count,
        }
    }
}

/// Truncate a string to at most `max_chars` characters cleanly for human-mode previews.
pub fn truncate_preview(s: &str, max_chars: usize) -> String {
    let single_line = s.replace(['\r', '\n'], " ");
    let trimmed = single_line.trim();
    let count = trimmed.chars().count();
    if count <= max_chars {
        trimmed.to_string()
    } else {
        let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}
