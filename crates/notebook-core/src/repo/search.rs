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
    let clean_query: String = query.chars().filter(|c| *c != '\0').collect();
    let trimmed = clean_query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let limit = options.limit.clamp(1, 200);
    let terms: Vec<&str> = trimmed.split_whitespace().collect();
    if terms.is_empty() {
        return Ok(Vec::new());
    }

    let can_use_fts_trigram = terms.iter().all(|t| t.chars().count() >= 3);
    let lower_terms: Vec<String> = terms.iter().map(|t| fold_search_str(t)).collect();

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
        }
        sql.push_str(" ORDER BY score ASC, p.updated_at DESC");

        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(bind.iter()))?;
        let mut accepted = Vec::new();
        // Title rows are unique per page (block_id = ''), while every block is a unique content
        // candidate. Filter invalid "matched only via page_name" block rows in Rust before
        // applying the row limit so duplicate title-like rows can never crowd out real hits.
        while let Some(row) = rows.next()? {
            let page_id: String = row.get(0)?;
            let block_id: String = row.get(1)?;
            let page_name: String = row.get(2)?;
            let plain_text: String = row.get(3)?;
            let score: f64 = row.get(4)?;
            if !block_id.is_empty() {
                let text_lower = fold_search_str(&plain_text);
                if !lower_terms.iter().any(|t| text_lower.contains(t)) {
                    continue;
                }
            }
            accepted.push((page_id, block_id, page_name, plain_text, score));
            if accepted.len() >= limit {
                break;
            }
        }
        accepted
    } else {
        // Fallback for 1-2 char queries (e.g. "高数", "矩阵", "π", "AI").
        // SQLite's LOWER() only folds ASCII, so Unicode-aware case folding is performed in Rust.
        let mut sql = String::from(
            "SELECT f.page_id, f.block_id, f.page_name, f.plain_text, p.updated_at
             FROM search_fts f
             JOIN pages p ON p.id = f.page_id
             JOIN groups g ON g.id = p.group_id
             WHERE p.deleted_at IS NULL AND g.deleted_at IS NULL",
        );
        let mut bind: Vec<SqlValue> = Vec::new();
        if let Some(ref gid) = options.group_id {
            sql.push_str(" AND p.group_id = ?1");
            bind.push(SqlValue::Text(gid.clone()));
        }
        sql.push_str(" ORDER BY p.updated_at DESC");

        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(bind.iter()))?;
        let first_lower = lower_terms.first().map(String::as_str).unwrap_or("");
        let mut candidates: Vec<(String, String, String, String, f64, i64)> = Vec::new();
        while let Some(row) = rows.next()? {
            let page_id: String = row.get(0)?;
            let block_id: String = row.get(1)?;
            let page_name: String = row.get(2)?;
            let plain_text: String = row.get(3)?;
            let updated_at: i64 = row.get(4)?;
            let page_lower = fold_search_str(&page_name);
            let text_lower = fold_search_str(&plain_text);
            let (valid, score) = if block_id.is_empty() {
                let title_matches = lower_terms.iter().all(|t| page_lower.contains(t));
                (title_matches, -10.0_f64)
            } else {
                let row_matches = lower_terms
                    .iter()
                    .all(|t| page_lower.contains(t) || text_lower.contains(t));
                let text_matches = lower_terms.iter().any(|t| text_lower.contains(t));
                let score = if page_lower.contains(first_lower) {
                    -5.0_f64
                } else {
                    -1.0_f64
                };
                (row_matches && text_matches, score)
            };
            if valid {
                candidates.push((page_id, block_id, page_name, plain_text, score, updated_at));
            }
        }
        candidates.sort_by(|a, b| a.4.total_cmp(&b.4).then_with(|| b.5.cmp(&a.5)));
        candidates.truncate(limit);
        candidates
            .into_iter()
            .map(|(page_id, block_id, page_name, plain_text, score, _)| {
                (page_id, block_id, page_name, plain_text, score)
            })
            .collect()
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
        let group_name = group_names.get(&page.group_id).cloned().unwrap_or_default();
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
                snippet: make_snippet_for_terms(&page_name, &terms, 40),
                score,
                ancestor_block_ids: Vec::new(),
            });
        } else {
            // Skip duplicate block hits that only matched on page_name when plain_text doesn't contain any term.
            let text_lower = fold_search_str(&plain_text);
            let text_matches = lower_terms.iter().any(|t| text_lower.contains(t));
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
                        snippet: make_snippet_for_terms(&page_name, &terms, 40),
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
                snippet: make_snippet_for_terms(&plain_text, &terms, 48),
                score,
                ancestor_block_ids: ancestors,
            });
        }
    }

    Ok(hits)
}

/// Folded character buffer plus, for every folded char, the index of the original char
/// that produced it. Lowercasing can expand one char into several (e.g. 'İ' -> 'i' + U+0307).
struct FoldedChars {
    chars: Vec<char>,
    owners: Vec<usize>,
}

fn fold_search_str(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| if c == 'ς' { 'σ' } else { c })
        .collect()
}

fn fold_chars(orig: &[char], case_sensitive: bool) -> FoldedChars {
    if case_sensitive {
        return FoldedChars {
            chars: orig.to_vec(),
            owners: (0..orig.len()).collect(),
        };
    }
    let mut chars = Vec::new();
    let mut owners = Vec::new();
    for (owner, &ch) in orig.iter().enumerate() {
        for lower in ch.to_lowercase() {
            chars.push(if lower == 'ς' { 'σ' } else { lower });
            owners.push(owner);
        }
    }
    FoldedChars { chars, owners }
}

/// Match `needle` at folded offset `start` and map the hit back to the original
/// char range `[start, end)`. A folded hit may cover only part of an expansion
/// (e.g. "i" inside 'İ' -> "i" + U+0307); it is attributed to the whole original char.
fn aligned_casefold_match(
    folded: &FoldedChars,
    start: usize,
    needle: &[char],
) -> Option<(usize, usize)> {
    let len = needle.len();
    if len == 0 {
        return None;
    }
    let end = start.checked_add(len)?;
    if end > folded.chars.len() {
        return None;
    }
    if &folded.chars[start..end] != needle {
        return None;
    }
    let orig_start = *folded.owners.get(start)?;
    let orig_last = *folded.owners.get(end - 1)?;
    Some((orig_start, orig_last + 1))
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
        fold_search_str(trimmed_query).chars().collect()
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

    const IN_PAGE_SNIPPET_RADIUS: usize = 48;
    let mut matches = Vec::new();

    for b in &all_blocks {
        if b.plain_text.is_empty() {
            continue;
        }
        let orig_chars: Vec<char> = b.plain_text.chars().collect();
        // Match over the fully lowercased text while tracking each folded char's owning
        // original char, so expansion characters never shift reported original offsets.
        let folded_hay = fold_chars(&orig_chars, case_sensitive);
        if folded_hay.chars.len() < needle_len {
            continue;
        }

        // Lazily computed once per matching block in O(N) time so UTF-16 offset lookup per
        // match is O(1) instead of O(N^2), and full `plain_text` is never cloned per match.
        let mut utf16_prefix: Option<Vec<usize>> = None;
        let mut ancestors_cache: Option<(Vec<String>, bool)> = None;
        let mut idx = 0_usize;
        let mut match_in_block = 0_usize;
        while idx + needle_len <= folded_hay.chars.len() {
            if let Some((orig_start, orig_end)) =
                aligned_casefold_match(&folded_hay, idx, &needle_chars)
            {
                let prefix = utf16_prefix.get_or_insert_with(|| {
                    let mut out = Vec::with_capacity(orig_chars.len() + 1);
                    let mut acc = 0_usize;
                    out.push(0);
                    for &ch in &orig_chars {
                        acc += ch.len_utf16();
                        out.push(acc);
                    }
                    out
                });
                let utf16_start = prefix[orig_start];
                let utf16_end = prefix[orig_end];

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

                let snip_start = orig_start.saturating_sub(IN_PAGE_SNIPPET_RADIUS);
                let snip_end = (orig_end + IN_PAGE_SNIPPET_RADIUS).min(orig_chars.len());
                let mut snippet = String::with_capacity((snip_end - snip_start) * 2 + 6);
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
                    match_index_in_block: match_in_block,
                    char_start: orig_start,
                    char_end: orig_end,
                    utf16_start,
                    utf16_end,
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

fn make_snippet_for_terms(text: &str, terms: &[&str], radius: usize) -> String {
    let orig: Vec<char> = text.chars().collect();
    if orig.len() <= radius * 2 + 12 {
        return text.to_string();
    }
    let folded = fold_chars(&orig, false);
    let mut match_range: Option<(usize, usize)> = None;
    for term in terms {
        let needle_chars: Vec<char> = fold_search_str(term).chars().collect();
        let nlen = needle_chars.len();
        if nlen == 0 {
            continue;
        }
        let mut idx = 0_usize;
        while idx + nlen <= folded.chars.len() {
            if let Some(range) = aligned_casefold_match(&folded, idx, &needle_chars) {
                match_range = Some(range);
                break;
            }
            idx += 1;
        }
        if match_range.is_some() {
            break;
        }
    }
    let (m_start, m_end) = match_range.unwrap_or((0, 0));
    let start = m_start.saturating_sub(radius);
    let end = (m_end + radius).min(orig.len());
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
