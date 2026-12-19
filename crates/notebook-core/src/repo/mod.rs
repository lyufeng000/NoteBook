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
use crate::models::{Block, Page};

/// Extract searchable plain text from `content_json` and `props_json`.
pub fn extract_plain_text(block_type: &str, props_json: &str, content_json: &str) -> String {
    let mut parts: Vec<String> = Vec::new();

    if let Ok(content_val) = serde_json::from_str::<Value>(content_json) {
        if let Some(arr) = content_val.as_array() {
            let mut inline_buf = String::new();
            collect_inline_nodes(arr, &mut inline_buf);
            let trimmed = inline_buf.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed.to_string());
            }
        } else {
            collect_text_from_value(&content_val, &mut parts);
        }
    }

    if let Ok(props_val) = serde_json::from_str::<Value>(props_json) {
        if let Some(obj) = props_val.as_object() {
            for key in [
                "latex",
                "code",
                "title",
                "caption",
                "alt",
                "text",
                "target_page_name",
                "targetPageName",
            ] {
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

fn collect_inline_nodes(nodes: &[Value], out: &mut String) {
    for node in nodes {
        match node {
            Value::String(s) => out.push_str(s),
            Value::Object(map) => {
                let node_type = map.get("type").and_then(Value::as_str).unwrap_or("");
                if node_type == "hardBreak" {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    continue;
                }
                if let Some(t) = map.get("text").and_then(Value::as_str) {
                    out.push_str(t);
                }
                if let Some(l) = map.get("latex").and_then(Value::as_str) {
                    let trimmed = l.trim();
                    if !trimmed.is_empty() {
                        if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                            out.push(' ');
                        }
                        out.push_str(trimmed);
                        out.push(' ');
                    }
                }
                if let Some(attrs) = map.get("attrs").and_then(Value::as_object) {
                    for key in [
                        "latex",
                        "alt",
                        "title",
                        "caption",
                        "target_page_name",
                        "targetPageName",
                    ] {
                        if let Some(s) = attrs.get(key).and_then(Value::as_str) {
                            let trimmed = s.trim();
                            if !trimmed.is_empty() {
                                if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                                    out.push(' ');
                                }
                                out.push_str(trimmed);
                                out.push(' ');
                            }
                        }
                    }
                }
                if let Some(children) = map.get("content").and_then(Value::as_array) {
                    collect_inline_nodes(children, out);
                }
                if let Some(children) = map.get("children").and_then(Value::as_array) {
                    collect_inline_nodes(children, out);
                }
            }
            _ => {}
        }
    }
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
                for key in [
                    "latex",
                    "alt",
                    "title",
                    "caption",
                    "target_page_name",
                    "targetPageName",
                ] {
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

/// Extract a normalized lowercase hash from an explicit `nb-asset://` URL
/// (e.g. `nb-asset://<64-hex>` or `nb-asset://localhost/<64-hex>?v=1`).
pub fn extract_nb_asset_url_hash(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let prefix = trimmed.get(..11)?;
    if !prefix.eq_ignore_ascii_case("nb-asset://") {
        return None;
    }
    let rest = &trimmed[11..];
    let clean = rest
        .split(['?', '#'])
        .next()
        .unwrap_or(rest)
        .trim_matches('/');
    if clean.is_empty() {
        return None;
    }
    // Support both `nb-asset://<hash>` and `nb-asset://localhost/<hash>`.
    let candidate = clean.rsplit('/').next().unwrap_or(clean).trim();
    if candidate.is_empty() {
        return None;
    }
    Some(candidate.to_ascii_lowercase())
}

/// Extract explicit asset hash references from a single block (`block_type == "image"` only).
/// Never scans arbitrary text/paragraph/code content.
pub fn collect_explicit_block_asset_hashes(
    block_type: &str,
    props_json: &str,
    out: &mut HashSet<String>,
) {
    if block_type != "image" {
        return;
    }
    let Ok(props) = serde_json::from_str::<Value>(props_json) else {
        return;
    };
    let Some(obj) = props.as_object() else {
        return;
    };
    for key in ["asset_hash", "assetHash"] {
        if let Some(raw) = obj.get(key).and_then(Value::as_str) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                if let Some(h) = extract_nb_asset_url_hash(trimmed) {
                    out.insert(h);
                } else {
                    out.insert(trimmed.to_ascii_lowercase());
                }
            }
        }
    }
    for key in ["src", "url"] {
        if let Some(raw) = obj.get(key).and_then(Value::as_str) {
            if let Some(h) = extract_nb_asset_url_hash(raw) {
                out.insert(h);
            }
        }
    }
}

/// Collect explicitly referenced asset hashes for export (`.nb`, Markdown, HTML).
///
/// Unlike GC's conservative text-wide `extract_sha256_hashes`, export only reads structured
/// media references:
/// - `block_type == "image"`: `props_json.asset_hash`, `props_json.assetHash`, or `nb-asset://`
///   URLs in `props_json.src` / `props_json.url`
/// - `page.icon`: explicit `nb-asset://` URLs (regular emoji and HTTP(S) icons are ignored)
pub fn collect_explicit_asset_hashes_for_export(
    pages: &[Page],
    blocks: &[Block],
) -> HashSet<String> {
    let mut hashes = HashSet::new();
    for page in pages {
        if let Some(ref icon) = page.icon {
            if let Some(h) = extract_nb_asset_url_hash(icon) {
                hashes.insert(h);
            }
        }
    }
    for block in blocks {
        collect_explicit_block_asset_hashes(&block.block_type, &block.props_json, &mut hashes);
    }
    hashes
}

/// Extract all 64-character hex substrings (SHA-256 hashes) from arbitrary text/JSON.
/// Both lowercase and uppercase (or mixed-case) hex digits are recognized and normalized
/// to lowercase so callers can compare them directly against content-addressed storage.
pub fn extract_sha256_hashes(text: &str, out: &mut HashSet<String>) {
    scan_hex64_runs(text, out);
    if text.contains('%') {
        let decoded = percent_decode_ascii_lossy(text);
        scan_hex64_runs(&decoded, out);
    }
    if text.contains("\\u") {
        if let Ok(val) = serde_json::from_str::<Value>(text) {
            extract_sha256_from_json_value(&val, out);
        }
    }
}

fn scan_hex64_runs(text: &str, out: &mut HashSet<String>) {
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

fn percent_decode_ascii_lossy(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_sha256_from_json_value(val: &Value, out: &mut HashSet<String>) {
    match val {
        Value::String(s) => {
            scan_hex64_runs(s, out);
            if s.contains('%') {
                let decoded = percent_decode_ascii_lossy(s);
                scan_hex64_runs(&decoded, out);
            }
        }
        Value::Array(arr) => {
            for item in arr {
                extract_sha256_from_json_value(item, out);
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                extract_sha256_from_json_value(v, out);
            }
        }
        _ => {}
    }
}

/// Rebuild all `search_fts` rows for a single page inside an active connection/transaction.
/// Skips indexing if the page is soft-deleted (removes any existing FTS entries).
pub fn reindex_page_fts(conn: &Connection, page_id: &str) -> CoreResult<()> {
    delete_page_fts(conn, page_id)?;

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

    let mut del_fts_by_rowid = conn.prepare("DELETE FROM search_fts WHERE rowid = ?1")?;
    let mut old_map_rowid_stmt =
        conn.prepare("SELECT fts_rowid FROM search_fts_map WHERE block_id = ?1")?;
    let mut map_insert = conn.prepare(
        "INSERT OR REPLACE INTO search_fts_map (block_id, page_id, fts_rowid) VALUES (?1, ?2, ?3)",
    )?;

    // Index page title row (block_id = '') so empty pages are also searchable by title.
    let title_key = format!("__page__:{page_id}");
    conn.execute(
        "INSERT INTO search_fts (page_id, block_id, page_name, plain_text) VALUES (?1, '', ?2, '')",
        params![page_id, &page_name],
    )?;
    let title_rowid = conn.last_insert_rowid();
    map_insert.execute(params![&title_key, page_id, title_rowid])?;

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
            // If this block_id previously belonged to another page's FTS row, clean up that rowid too.
            let old_rowids: Vec<i64> = old_map_rowid_stmt
                .query_map([&block_id], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            for rid in old_rowids {
                del_fts_by_rowid.execute([rid])?;
            }
            insert_stmt.execute(params![page_id, &block_id, &page_name, plain_text])?;
            let fts_rowid = conn.last_insert_rowid();
            map_insert.execute(params![&block_id, page_id, fts_rowid])?;
        }
    }

    Ok(())
}

/// Remove all `search_fts` entries for a page using the indexed `search_fts_map` rowid lookup.
pub fn delete_page_fts(conn: &Connection, page_id: &str) -> CoreResult<()> {
    let has_map: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_fts_map')",
        [],
        |row| row.get(0),
    )?;
    if !has_map {
        conn.execute("DELETE FROM search_fts WHERE page_id = ?1", [page_id])?;
        return Ok(());
    }

    let rowids: Vec<i64> = {
        let mut stmt = conn.prepare("SELECT fts_rowid FROM search_fts_map WHERE page_id = ?1")?;
        let rows = stmt
            .query_map([page_id], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    if !rowids.is_empty() {
        let mut del_stmt = conn.prepare("DELETE FROM search_fts WHERE rowid = ?1")?;
        for rid in rowids {
            del_stmt.execute([rid])?;
        }
        conn.execute("DELETE FROM search_fts_map WHERE page_id = ?1", [page_id])?;
    }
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
