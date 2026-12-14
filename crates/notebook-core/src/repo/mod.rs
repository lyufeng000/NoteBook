pub mod assets;
pub mod blocks;
pub mod export;
pub mod groups;
pub mod pages;
pub mod search;
pub mod snapshots;
pub mod trash;

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection};
use serde_json::Value;

use crate::error::CoreResult;

/// Extract searchable plain text from `content_json` and `props_json`.
pub fn extract_plain_text(block_type: &str, props_json: &str, content_json: &str) -> String {
    let mut parts: Vec<String> = Vec::new();

    if let Ok(content_val) = serde_json::from_str::<Value>(content_json) {
        collect_text_from_value(&content_val, &mut parts);
    }

    if let Ok(props_val) = serde_json::from_str::<Value>(props_json) {
        if let Some(obj) = props_val.as_object() {
            for key in ["latex", "code", "title", "caption", "alt", "text"] {
                if let Some(s) = obj.get(key).and_then(Value::as_str) {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        parts.push(trimmed.to_string());
                    }
                }
            }
            if block_type == "table" {
                for key in ["rows", "cells", "headers", "table_data"] {
                    if let Some(v) = obj.get(key) {
                        collect_text_from_value(v, &mut parts);
                    }
                }
            }
            if let Some(embed) = obj.get("html_embed").and_then(Value::as_object) {
                if let Some(s) = embed.get("title").and_then(Value::as_str) {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        parts.push(trimmed.to_string());
                    }
                }
            }
        }
    }

    // Deduplicate adjacent identical fragments and collapse whitespace cleanly.
    let mut joined = String::new();
    for part in parts {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        if !joined.is_empty() {
            joined.push(' ');
        }
        joined.push_str(p);
    }
    joined
}

fn collect_text_from_value(val: &Value, out: &mut Vec<String>) {
    match val {
        Value::String(s) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_text_from_value(item, out);
            }
        }
        Value::Object(map) => {
            if let Some(t) = map.get("text").and_then(Value::as_str) {
                let trimmed = t.trim();
                if !trimmed.is_empty() {
                    out.push(trimmed.to_string());
                }
            }
            if let Some(l) = map.get("latex").and_then(Value::as_str) {
                let trimmed = l.trim();
                if !trimmed.is_empty() {
                    out.push(trimmed.to_string());
                }
            }
            if let Some(attrs) = map.get("attrs").and_then(Value::as_object) {
                for key in ["latex", "alt", "title", "caption"] {
                    if let Some(s) = attrs.get(key).and_then(Value::as_str) {
                        let trimmed = s.trim();
                        if !trimmed.is_empty() {
                            out.push(trimmed.to_string());
                        }
                    }
                }
            }
            for child_key in ["content", "children", "rows", "cells"] {
                if let Some(child) = map.get(child_key) {
                    collect_text_from_value(child, out);
                }
            }
        }
        _ => {}
    }
}

/// Check if a block's `props_json` indicates it is collapsed (`"collapsed": true`).
pub fn is_block_collapsed(props_json: &str) -> bool {
    serde_json::from_str::<Value>(props_json)
        .ok()
        .and_then(|v| v.get("collapsed").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// Extract all 64-character hex substrings (SHA-256 hashes) from arbitrary text/JSON.
/// Both lowercase and uppercase (or mixed-case) hex digits are recognized and normalized
/// to lowercase so callers can compare them directly against content-addressed storage.
pub fn extract_sha256_hashes(text: &str, out: &mut HashSet<String>) {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        if bytes[i].is_ascii_hexdigit() {
            let start = i;
            while i < len && bytes[i].is_ascii_hexdigit() {
                i += 1;
            }
            if i - start == 64 {
                let normalized: String = bytes[start..i]
                    .iter()
                    .map(|b| b.to_ascii_lowercase() as char)
                    .collect();
                out.insert(normalized);
            }
        } else {
            i += 1;
        }
    }
}

/// Rebuild all `search_fts` rows for a single page inside an active connection/transaction.
/// Skips indexing if the page is soft-deleted (removes any existing FTS entries).
pub fn reindex_page_fts(conn: &Connection, page_id: &str) -> CoreResult<()> {
    conn.execute("DELETE FROM search_fts WHERE page_id = ?1", [page_id])?;

    let page_info: Option<(String, Option<i64>, Option<i64>)> = {
        let mut stmt = conn.prepare(
            "SELECT p.name, p.deleted_at, g.deleted_at
             FROM pages p
             JOIN groups g ON g.id = p.group_id
             WHERE p.id = ?1",
        )?;
        let mut rows = stmt.query([page_id])?;
        if let Some(row) = rows.next()? {
            Some((row.get(0)?, row.get(1)?, row.get(2)?))
        } else {
            None
        }
    };

    let Some((page_name, page_deleted, group_deleted)) = page_info else {
        return Ok(());
    };
    if page_deleted.is_some() || group_deleted.is_some() {
        return Ok(());
    }

    // Index page title row (block_id = '') so empty pages are also searchable by title.
    conn.execute(
        "INSERT INTO search_fts (page_id, block_id, page_name, plain_text) VALUES (?1, '', ?2, '')",
        params![page_id, &page_name],
    )?;

    let mut stmt = conn
        .prepare("SELECT id, plain_text FROM blocks WHERE page_id = ?1 ORDER BY sort_order ASC")?;
    let block_rows: Vec<(String, String)> = stmt
        .query_map([page_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;

    let mut insert_stmt = conn.prepare(
        "INSERT INTO search_fts (page_id, block_id, page_name, plain_text) VALUES (?1, ?2, ?3, ?4)",
    )?;
    for (block_id, plain_text) in block_rows {
        if !plain_text.trim().is_empty() {
            insert_stmt.execute(params![page_id, block_id, &page_name, plain_text])?;
        }
    }

    Ok(())
}

/// Remove all `search_fts` entries for a page.
pub fn delete_page_fts(conn: &Connection, page_id: &str) -> CoreResult<()> {
    conn.execute("DELETE FROM search_fts WHERE page_id = ?1", [page_id])?;
    Ok(())
}

/// Collect all descendant page IDs of `root_page_id` (optionally filtered by active-only).
pub fn collect_descendant_page_ids(
    conn: &Connection,
    root_page_id: &str,
    active_only: bool,
) -> CoreResult<Vec<String>> {
    let sql = if active_only {
        "SELECT id, parent_id FROM pages WHERE deleted_at IS NULL"
    } else {
        "SELECT id, parent_id FROM pages"
    };
    let mut stmt = conn.prepare(sql)?;
    let mut children_map: HashMap<String, Vec<String>> = HashMap::new();
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    for row in rows {
        let (id, parent_id) = row?;
        if let Some(pid) = parent_id {
            children_map.entry(pid).or_default().push(id);
        }
    }

    let mut result = Vec::new();
    let mut stack = vec![root_page_id.to_string()];
    let mut visited = HashSet::new();
    visited.insert(root_page_id.to_string());

    while let Some(curr) = stack.pop() {
        if let Some(children) = children_map.get(&curr) {
            for child in children {
                if visited.insert(child.clone()) {
                    result.push(child.clone());
                    stack.push(child.clone());
                }
            }
        }
    }
    Ok(result)
}
