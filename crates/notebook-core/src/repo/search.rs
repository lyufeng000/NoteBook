use std::collections::{HashMap, HashSet};

use rusqlite::{params_from_iter, types::Value as SqlValue, Connection};

use crate::error::CoreResult;
use crate::models::{
    Block, InPageMatch, InPageSearchResult, Page, SearchHit, SearchMatchLocation, SearchOptions,
};
use crate::repo::blocks::get_page_blocks;
use crate::repo::groups::list_groups;
use crate::repo::is_block_collapsed;
use crate::repo::pages::{compute_page_path_segments, list_pages};

/// Global search powered by SQLite FTS5 (`trigram` tokenizer) with transparent fallback
/// for 1–2 character CJK/symbol terms that trigram alone cannot tokenize.
/// Excludes soft-deleted pages/groups and populates `ancestor_block_ids` so hits deep inside
/// collapsed blocks can be expanded on click.
pub fn search_global(
    conn: &Connection,
    query: &str,
    options: &SearchOptions,
) -> CoreResult<Vec<SearchHit>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let limit = options.limit.clamp(1, 200);
    let terms: Vec<&str> = trimmed.split_whitespace().collect();
    if terms.is_empty() {
        return Ok(Vec::new());
    }

    let can_use_fts_trigram = terms.iter().all(|t| t.chars().count() >= 3);

    let raw_rows: Vec<(String, String, String, String, f64)> = if can_use_fts_trigram {
        let fts_expr = terms
            .iter()
            .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" ");

        let mut sql = String::from(
            "SELECT f.page_id, f.block_id, f.page_name, f.plain_text,
                    bm25(search_fts, 0.0, 0.0, 5.0, 1.0) AS score
             FROM search_fts f
             JOIN pages p ON p.id = f.page_id
             JOIN groups g ON g.id = p.group_id
             WHERE search_fts MATCH ?1
               AND p.deleted_at IS NULL
               AND g.deleted_at IS NULL",
        );
        let mut bind: Vec<SqlValue> = vec![SqlValue::Text(fts_expr)];
        if let Some(ref gid) = options.group_id {
            sql.push_str(" AND p.group_id = ?2");
            bind.push(SqlValue::Text(gid.clone()));
            sql.push_str(" ORDER BY score ASC, p.updated_at DESC LIMIT ?3");
            bind.push(SqlValue::Integer(limit as i64));
        } else {
            sql.push_str(" ORDER BY score ASC, p.updated_at DESC LIMIT ?2");
            bind.push(SqlValue::Integer(limit as i64));
        }

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(bind.iter()), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, f64>(4)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    } else {
        // Fallback for 1-2 char queries (e.g. "高数", "矩阵", "π", "AI").
        let mut sql = String::from(
            "SELECT f.page_id, f.block_id, f.page_name, f.plain_text,
                    CASE WHEN INSTR(LOWER(f.page_name), LOWER(?1)) > 0 AND f.block_id = '' THEN -10.0
                         WHEN INSTR(LOWER(f.page_name), LOWER(?1)) > 0 THEN -5.0
                         ELSE -1.0 END AS score
             FROM search_fts f
             JOIN pages p ON p.id = f.page_id
             JOIN groups g ON g.id = p.group_id
             WHERE p.deleted_at IS NULL AND g.deleted_at IS NULL",
        );
        let mut bind: Vec<SqlValue> = vec![SqlValue::Text(terms[0].to_string())];
        for term in &terms {
            let idx = bind.len() + 1;
            sql.push_str(&format!(
                " AND (INSTR(LOWER(f.page_name), LOWER(?{idx})) > 0 OR INSTR(LOWER(f.plain_text), LOWER(?{idx})) > 0)"
            ));
            bind.push(SqlValue::Text((*term).to_string()));
        }
        if let Some(ref gid) = options.group_id {
            let idx = bind.len() + 1;
            sql.push_str(&format!(" AND p.group_id = ?{idx}"));
            bind.push(SqlValue::Text(gid.clone()));
        }
        let lim_idx = bind.len() + 1;
        sql.push_str(&format!(
            " ORDER BY score ASC, p.updated_at DESC LIMIT ?{lim_idx}"
        ));
        bind.push(SqlValue::Integer(limit as i64));

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(bind.iter()), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, f64>(4)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    if raw_rows.is_empty() {
        return Ok(Vec::new());
    }

    // Build lookup maps for group names, page paths, and block ancestry.
    let active_pages = list_pages(conn, false)?;
    let pages_by_id: HashMap<String, Page> = active_pages
        .into_iter()
        .map(|p| (p.id.clone(), p))
        .collect();
    let group_names: HashMap<String, String> = list_groups(conn, true)?
        .into_iter()
        .map(|g| (g.id, g.name))
        .collect();

    // Cache block parent/type maps per hit page.
    let hit_page_ids: HashSet<String> = raw_rows.iter().map(|r| r.0.clone()).collect();
    let mut block_meta_by_page: HashMap<String, HashMap<String, (Option<String>, String)>> =
        HashMap::new();
    for pid in hit_page_ids {
        let mut stmt =
            conn.prepare("SELECT id, parent_block_id, type FROM blocks WHERE page_id = ?1")?;
        let map = stmt
            .query_map([&pid], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (row.get::<_, Option<String>>(1)?, row.get::<_, String>(2)?),
                ))
            })?
            .collect::<Result<HashMap<_, _>, _>>()?;
        block_meta_by_page.insert(pid, map);
    }

    let mut hits = Vec::with_capacity(raw_rows.len());
    let mut seen_title_pages: HashSet<String> = HashSet::new();

    for (page_id, block_id, page_name, plain_text, score) in raw_rows {
        let Some(page) = pages_by_id.get(&page_id) else {
            continue;
        };
        let group_name = group_names
            .get(&page.group_id)
            .cloned()
            .unwrap_or_default();
        let page_path = compute_page_path_segments(&page_id, &pages_by_id).join("/");

        let is_title_row = block_id.is_empty();
        if is_title_row {
            if !seen_title_pages.insert(page_id.clone()) {
                continue;
            }
            hits.push(SearchHit {
                page_id,
                page_name: page_name.clone(),
                group_id: page.group_id.clone(),
                group_name,
                page_path,
                block_id: None,
                block_type: None,
                matched_in: SearchMatchLocation::Title,
                snippet: make_snippet(&page_name, terms[0], 40),
                score,
                ancestor_block_ids: Vec::new(),
            });
        } else {
            // Skip duplicate block hits that only matched on page_name when plain_text doesn't contain any term.
            let text_lower = plain_text.to_lowercase();
            let text_matches = terms.iter().any(|t| text_lower.contains(&t.to_lowercase()));
            if !text_matches {
                if seen_title_pages.insert(page_id.clone()) {
                    hits.push(SearchHit {
                        page_id,
                        page_name: page_name.clone(),
                        group_id: page.group_id.clone(),
                        group_name,
                        page_path,
                        block_id: None,
                        block_type: None,
                        matched_in: SearchMatchLocation::Title,
                        snippet: make_snippet(&page_name, terms[0], 40),
                        score,
                        ancestor_block_ids: Vec::new(),
                    });
                }
                continue;
            }

            let mut block_type = None;
            let mut ancestors = Vec::new();
            if let Some(bmap) = block_meta_by_page.get(&page_id) {
                if let Some((parent, btype)) = bmap.get(&block_id) {
                    block_type = Some(btype.clone());
                    let mut curr = parent.clone();
                    let mut visited = HashSet::new();
                    while let Some(anc_id) = curr {
                        if !visited.insert(anc_id.clone()) {
                            break;
                        }
                        ancestors.push(anc_id.clone());
                        curr = bmap.get(&anc_id).and_then(|(p, _)| p.clone());
                    }
                    ancestors.reverse();
                }
            }

            hits.push(SearchHit {
                page_id,
                page_name,
                group_id: page.group_id.clone(),
                group_name,
                page_path,
                block_id: Some(block_id),
                block_type,
                matched_in: SearchMatchLocation::Content,
                snippet: make_snippet(&plain_text, terms[0], 48),
                score,
                ancestor_block_ids: ancestors,
            });
        }
    }

    Ok(hits)
}

/// Full-data in-page search (`Ctrl+F`) directly scanning ALL blocks of a page in SQLite,
/// penetrating collapsed toggle headings / toggles / callouts that may not be mounted in DOM.
/// Returns every occurrence with its `ancestor_block_ids` and `inside_collapsed` flag.
pub fn search_in_page(
    conn: &Connection,
    page_id: &str,
    query: &str,
    case_sensitive: bool,
) -> CoreResult<InPageSearchResult> {
    let trimmed_query = query;
    let all_blocks = get_page_blocks(conn, page_id)?;
    if trimmed_query.is_empty() {
        return Ok(InPageSearchResult {
            page_id: page_id.to_string(),
            query: trimmed_query.to_string(),
            total_matches: 0,
            matches: Vec::new(),
        });
    }

    let block_by_id: HashMap<String, &Block> =
        all_blocks.iter().map(|b| (b.id.clone(), b)).collect();

    let needle_chars: Vec<char> = if case_sensitive {
        trimmed_query.chars().collect()
    } else {
        trimmed_query.to_lowercase().chars().collect()
    };
    let needle_len = needle_chars.len();
    if needle_len == 0 {
        return Ok(InPageSearchResult {
            page_id: page_id.to_string(),
            query: trimmed_query.to_string(),
            total_matches: 0,
            matches: Vec::new(),
        });
    }

    let mut matches = Vec::new();

    for b in &all_blocks {
        if b.plain_text.is_empty() {
            continue;
        }
        let orig_chars: Vec<char> = b.plain_text.chars().collect();
        let hay_chars: Vec<char> = if case_sensitive {
            orig_chars.clone()
        } else {
            // Match char-by-char with lowercase fold while preserving char indices cleanly.
            orig_chars
                .iter()
                .map(|c| c.to_lowercase().next().unwrap_or(*c))
                .collect()
        };
        if hay_chars.len() < needle_len {
            continue;
        }

        // Compute ancestor chain & collapsed status lazily only when a block matches.
        let mut ancestors_cache: Option<(Vec<String>, bool)> = None;
        let mut idx = 0;
        let mut match_in_block = 0;
        while idx + needle_len <= hay_chars.len() {
            if hay_chars[idx..idx + needle_len] == needle_chars[..] {
                let (ancestors, inside_collapsed) = ancestors_cache.get_or_insert_with(|| {
                    let mut ancs = Vec::new();
                    let mut any_collapsed = false;
                    let mut curr = b.parent_block_id.clone();
                    let mut visited = HashSet::new();
                    while let Some(pid) = curr {
                        if !visited.insert(pid.clone()) {
                            break;
                        }
                        if let Some(parent_block) = block_by_id.get(&pid) {
                            if is_block_collapsed(&parent_block.props_json) {
                                any_collapsed = true;
                            }
                            ancs.push(pid.clone());
                            curr = parent_block.parent_block_id.clone();
                        } else {
                            break;
                        }
                    }
                    ancs.reverse();
                    (ancs, any_collapsed)
                });

                let snip_start = idx.saturating_sub(24);
                let snip_end = (idx + needle_len + 24).min(orig_chars.len());
                let mut snippet = String::new();
                if snip_start > 0 {
                    snippet.push_str("...");
                }
                for ch in &orig_chars[snip_start..snip_end] {
                    snippet.push(*ch);
                }
                if snip_end < orig_chars.len() {
                    snippet.push_str("...");
                }

                matches.push(InPageMatch {
                    block_id: b.id.clone(),
                    block_type: b.block_type.clone(),
                    plain_text: b.plain_text.clone(),
                    match_index_in_block: match_in_block,
                    char_start: idx,
                    char_end: idx + needle_len,
                    snippet,
                    ancestor_block_ids: ancestors.clone(),
                    inside_collapsed: *inside_collapsed,
                });

                match_in_block += 1;
                idx += needle_len;
            } else {
                idx += 1;
            }
        }
    }

    let total_matches = matches.len();
    Ok(InPageSearchResult {
        page_id: page_id.to_string(),
        query: trimmed_query.to_string(),
        total_matches,
        matches,
    })
}

fn make_snippet(text: &str, needle: &str, radius: usize) -> String {
    let orig: Vec<char> = text.chars().collect();
    if orig.len() <= radius * 2 + 12 {
        return text.to_string();
    }
    let hay_lower: Vec<char> = orig
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();
    let needle_lower: Vec<char> = needle.to_lowercase().chars().collect();

    let pos = if !needle_lower.is_empty() && hay_lower.len() >= needle_lower.len() {
        hay_lower
            .windows(needle_lower.len())
            .position(|w| w == needle_lower.as_slice())
            .unwrap_or(0)
    } else {
        0
    };

    let start = pos.saturating_sub(radius);
    let end = (pos + needle_lower.len() + radius).min(orig.len());
    let mut out = String::new();
    if start > 0 {
        out.push_str("...");
    }
    for ch in &orig[start..end] {
        out.push(*ch);
    }
    if end < orig.len() {
        out.push_str("...");
    }
    out
}
