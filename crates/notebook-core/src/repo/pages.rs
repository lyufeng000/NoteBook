use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use crate::error::{CoreError, CoreResult};
use crate::id::{new_page_id, now_ms};
use crate::models::{
    AmbiguousPageCandidate, CreatePageInput, Group, GroupTree, MovePageInput, Page,
    PageBreadcrumbItem, PageTreeNode, UpdatePageInput, WorkspaceTree,
};
use crate::repo::groups::list_groups;
use crate::repo::{collect_descendant_page_ids, reindex_page_fts};

pub(crate) fn row_to_page(row: &rusqlite::Row<'_>) -> rusqlite::Result<Page> {
    Ok(Page {
        id: row.get("id")?,
        name: row.get("name")?,
        group_id: row.get("group_id")?,
        parent_id: row.get("parent_id")?,
        sort_order: row.get("sort_order")?,
        icon: row.get("icon")?,
        pinned: row.get::<_, i64>("pinned")? != 0,
        full_width: row.get::<_, i64>("full_width")? != 0,
        version: row.get("version")?,
        deleted_at: row.get("deleted_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

pub fn get_page_by_id(conn: &Connection, id: &str) -> CoreResult<Page> {
    conn.query_row(
        "SELECT id, name, group_id, parent_id, sort_order, icon, pinned, full_width,
                version, deleted_at, created_at, updated_at
         FROM pages WHERE id = ?1",
        [id],
        row_to_page,
    )
    .optional()?
    .ok_or_else(|| CoreError::PageNotFound {
        query: id.to_string(),
    })
}

pub fn list_pages(conn: &Connection, include_deleted: bool) -> CoreResult<Vec<Page>> {
    let sql = if include_deleted {
        "SELECT id, name, group_id, parent_id, sort_order, icon, pinned, full_width,
                version, deleted_at, created_at, updated_at
         FROM pages ORDER BY sort_order ASC, created_at ASC"
    } else {
        "SELECT p.id, p.name, p.group_id, p.parent_id, p.sort_order, p.icon, p.pinned, p.full_width,
                p.version, p.deleted_at, p.created_at, p.updated_at
         FROM pages p
         JOIN groups g ON g.id = p.group_id
         WHERE p.deleted_at IS NULL AND g.deleted_at IS NULL
         ORDER BY p.sort_order ASC, p.created_at ASC"
    };
    let mut stmt = conn.prepare(sql)?;
    let pages = stmt
        .query_map([], row_to_page)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(pages)
}

pub fn list_pinned_pages(conn: &Connection) -> CoreResult<Vec<Page>> {
    let mut stmt = conn.prepare(
        "SELECT p.id, p.name, p.group_id, p.parent_id, p.sort_order, p.icon, p.pinned, p.full_width,
                p.version, p.deleted_at, p.created_at, p.updated_at
         FROM pages p
         JOIN groups g ON g.id = p.group_id
         WHERE p.deleted_at IS NULL AND g.deleted_at IS NULL AND p.pinned = 1
         ORDER BY p.updated_at DESC, p.sort_order ASC",
    )?;
    let pages = stmt
        .query_map([], row_to_page)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(pages)
}

/// Build the full sidebar workspace tree (active groups + nested page trees + pinned pages).
pub fn get_workspace_tree(conn: &Connection) -> CoreResult<WorkspaceTree> {
    let groups = list_groups(conn, false)?;
    let pages = list_pages(conn, false)?;
    let pinned_pages: Vec<Page> = pages.iter().filter(|p| p.pinned).cloned().collect();

    let mut by_group_and_parent: HashMap<(String, Option<String>), Vec<Page>> = HashMap::new();
    for page in pages {
        by_group_and_parent
            .entry((page.group_id.clone(), page.parent_id.clone()))
            .or_default()
            .push(page);
    }

    fn build_nodes(
        group_id: &str,
        parent_id: Option<String>,
        map: &HashMap<(String, Option<String>), Vec<Page>>,
    ) -> Vec<PageTreeNode> {
        let Some(siblings) = map.get(&(group_id.to_string(), parent_id)) else {
            return Vec::new();
        };
        siblings
            .iter()
            .map(|p| PageTreeNode {
                page: p.clone(),
                children: build_nodes(group_id, Some(p.id.clone()), map),
            })
            .collect()
    }

    let group_trees = groups
        .into_iter()
        .map(|g| {
            let pages = build_nodes(&g.id, None, &by_group_and_parent);
            GroupTree { group: g, pages }
        })
        .collect();

    Ok(WorkspaceTree {
        groups: group_trees,
        pinned_pages,
    })
}

/// Compute breadcrumb chain from root ancestor down to `page_id` (inclusive).
pub fn get_page_breadcrumbs(conn: &Connection, page_id: &str) -> CoreResult<Vec<PageBreadcrumbItem>> {
    let mut chain = Vec::new();
    let mut current_id = Some(page_id.to_string());
    let mut visited = HashSet::new();

    while let Some(id) = current_id {
        if !visited.insert(id.clone()) {
            break;
        }
        let page = get_page_by_id(conn, &id)?;
        chain.push(PageBreadcrumbItem {
            id: page.id,
            name: page.name,
            icon: page.icon,
        });
        current_id = page.parent_id;
    }
    chain.reverse();
    Ok(chain)
}

/// Compute human-readable hierarchy segments for a page using preloaded maps.
pub(crate) fn compute_page_path_segments(
    page_id: &str,
    pages_by_id: &HashMap<String, Page>,
) -> Vec<String> {
    let mut segs = Vec::new();
    let mut curr = Some(page_id.to_string());
    let mut visited = HashSet::new();
    while let Some(id) = curr {
        if !visited.insert(id.clone()) {
            break;
        }
        if let Some(p) = pages_by_id.get(&id) {
            segs.push(p.name.clone());
            curr = p.parent_id.clone();
        } else {
            break;
        }
    }
    segs.reverse();
    segs
}

/// Dual-identifier page resolver supporting:
/// 1. Exact immutable short `id` match (e.g. `pg_k9x2m4q1`).
/// 2. Hierarchy path disambiguation (`父页面/子页面` or `分组名/父页面/子页面`, exact or suffix).
/// 3. Exact `name` match.
///
/// Never guesses when multiple pages match; returns `CoreError::AmbiguousPage`
/// with structured candidate `id`s and full hierarchy paths.
pub fn resolve_page(
    conn: &Connection,
    identifier: &str,
    include_deleted: bool,
) -> CoreResult<Page> {
    let trimmed = identifier.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Err(CoreError::Validation(
            "Page identifier cannot be empty".into(),
        ));
    }

    // 1. Exact immutable ID match first.
    if let Ok(page) = get_page_by_id(conn, trimmed) {
        if include_deleted || page.deleted_at.is_none() {
            // Also verify owning group is not deleted when include_deleted is false.
            if include_deleted {
                return Ok(page);
            }
            let group_deleted: Option<i64> = conn
                .query_row(
                    "SELECT deleted_at FROM groups WHERE id = ?1",
                    [&page.group_id],
                    |row| row.get(0),
                )
                .optional()?
                .flatten();
            if group_deleted.is_none() {
                return Ok(page);
            }
        }
    }

    let all_pages = list_pages(conn, include_deleted)?;
    let all_groups = list_groups(conn, true)?;
    let group_names: HashMap<String, String> = all_groups
        .into_iter()
        .map(|g: Group| (g.id, g.name))
        .collect();
    let pages_by_id: HashMap<String, Page> = all_pages
        .iter()
        .map(|p| (p.id.clone(), p.clone()))
        .collect();

    let to_candidate = |p: &Page| -> AmbiguousPageCandidate {
        let segs = compute_page_path_segments(&p.id, &pages_by_id);
        let group_name = group_names
            .get(&p.group_id)
            .cloned()
            .unwrap_or_default();
        let path = segs.join("/");
        let full_path = if group_name.is_empty() {
            path.clone()
        } else {
            format!("{group_name}/{path}")
        };
        AmbiguousPageCandidate {
            id: p.id.clone(),
            name: p.name.clone(),
            group_id: p.group_id.clone(),
            group_name,
            path,
            full_path,
        }
    };

    // 2. Path disambiguation when `/` is present.
    if trimmed.contains('/') {
        let query_segs: Vec<&str> = trimmed
            .split('/')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if query_segs.is_empty() {
            return Err(CoreError::Validation(
                "Page identifier path cannot be empty".into(),
            ));
        }

        let mut exact_matches: Vec<&Page> = Vec::new();
        let mut suffix_matches: Vec<&Page> = Vec::new();

        for p in &all_pages {
            let page_segs = compute_page_path_segments(&p.id, &pages_by_id);
            let group_name = group_names
                .get(&p.group_id)
                .map(String::as_str)
                .unwrap_or("");
            let mut full_segs: Vec<&str> = Vec::with_capacity(page_segs.len() + 1);
            if !group_name.is_empty() {
                full_segs.push(group_name);
            }
            for s in &page_segs {
                full_segs.push(s.as_str());
            }

            let page_segs_ref: Vec<&str> = page_segs.iter().map(String::as_str).collect();
            if page_segs_ref == query_segs || full_segs == query_segs {
                exact_matches.push(p);
            } else if full_segs.len() >= query_segs.len()
                && full_segs[full_segs.len() - query_segs.len()..] == query_segs[..]
            {
                suffix_matches.push(p);
            }
        }

        let matched = if !exact_matches.is_empty() {
            exact_matches
        } else {
            suffix_matches
        };

        return match matched.len() {
            0 => Err(CoreError::PageNotFound {
                query: identifier.to_string(),
            }),
            1 => Ok(matched[0].clone()),
            _ => Err(CoreError::AmbiguousPage {
                query: identifier.to_string(),
                candidates: matched.into_iter().map(to_candidate).collect(),
            }),
        };
    }

    // 3. Plain exact name match (never guess on duplicates).
    let matched: Vec<&Page> = all_pages.iter().filter(|p| p.name == trimmed).collect();
    match matched.len() {
        0 => Err(CoreError::PageNotFound {
            query: identifier.to_string(),
        }),
        1 => Ok(matched[0].clone()),
        _ => Err(CoreError::AmbiguousPage {
            query: identifier.to_string(),
            candidates: matched.into_iter().map(to_candidate).collect(),
        }),
    }
}

pub fn create_page(conn: &mut Connection, input: CreatePageInput) -> CoreResult<Page> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(CoreError::Validation("Page name cannot be empty".into()));
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

    // Ensure group exists and is active.
    let group_deleted: Option<Option<i64>> = tx
        .query_row(
            "SELECT deleted_at FROM groups WHERE id = ?1",
            [&input.group_id],
            |row| row.get(0),
        )
        .optional()?;
    match group_deleted {
        None => {
            return Err(CoreError::GroupNotFound {
                id: input.group_id,
            })
        }
        Some(Some(_)) => {
            return Err(CoreError::Validation(
                "Cannot create page inside a deleted group".into(),
            ))
        }
        Some(None) => {}
    }

    // Ensure parent page (if specified) exists, is active, and belongs to the same group.
    if let Some(ref pid) = input.parent_id {
        let parent = get_page_by_id(&tx, pid)?;
        if parent.deleted_at.is_some() {
            return Err(CoreError::Validation(
                "Cannot create child page under a deleted parent page".into(),
            ));
        }
        if parent.group_id != input.group_id {
            return Err(CoreError::Validation(
                "Parent page belongs to a different group".into(),
            ));
        }
    }

    let sort_order = match input.sort_order {
        Some(v) => v,
        None => {
            let max_order: Option<f64> = match &input.parent_id {
                Some(pid) => tx.query_row(
                    "SELECT MAX(sort_order) FROM pages WHERE parent_id = ?1 AND deleted_at IS NULL",
                    [pid],
                    |row| row.get(0),
                )?,
                None => tx.query_row(
                    "SELECT MAX(sort_order) FROM pages WHERE group_id = ?1 AND parent_id IS NULL AND deleted_at IS NULL",
                    [&input.group_id],
                    |row| row.get(0),
                )?,
            };
            max_order.map(|m| m + 1000.0).unwrap_or(1000.0)
        }
    };

    let now = now_ms();
    let id = new_page_id();
    let pinned = if input.pinned.unwrap_or(false) { 1_i64 } else { 0_i64 };
    let full_width = if input.full_width.unwrap_or(false) { 1_i64 } else { 0_i64 };

    tx.execute(
        "INSERT INTO pages (
            id, name, group_id, parent_id, sort_order, icon, pinned, full_width,
            version, deleted_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, NULL, ?9, ?9)",
        params![
            id,
            name,
            input.group_id,
            input.parent_id,
            sort_order,
            input.icon,
            pinned,
            full_width,
            now
        ],
    )?;

    reindex_page_fts(&tx, &id)?;
    let created = get_page_by_id(&tx, &id)?;
    tx.commit()?;
    Ok(created)
}

pub fn update_page(conn: &mut Connection, id: &str, input: UpdatePageInput) -> CoreResult<Page> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let existing = get_page_by_id(&tx, id)?;
    if existing.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot update a page in trash; restore it first".into(),
        ));
    }
    if let Some(expected) = input.expected_version {
        if existing.version != expected {
            return Err(CoreError::VersionConflict {
                page_id: id.to_string(),
                expected_version: expected,
                actual_version: existing.version,
            });
        }
    }

    let name_changed = input.name.is_some();
    let next_name = match input.name {
        Some(ref n) => {
            let trimmed = n.trim();
            if trimmed.is_empty() {
                return Err(CoreError::Validation("Page name cannot be empty".into()));
            }
            trimmed.to_string()
        }
        None => existing.name,
    };
    let next_icon = match input.icon {
        Some(v) => v,
        None => existing.icon,
    };
    let next_pinned = input.pinned.unwrap_or(existing.pinned);
    let next_full_width = input.full_width.unwrap_or(existing.full_width);
    let next_sort = input.sort_order.unwrap_or(existing.sort_order);
    let now = now_ms();

    tx.execute(
        "UPDATE pages
         SET name = ?1, icon = ?2, pinned = ?3, full_width = ?4, sort_order = ?5,
             version = version + 1, updated_at = ?6
         WHERE id = ?7",
        params![
            next_name,
            next_icon,
            if next_pinned { 1_i64 } else { 0_i64 },
            if next_full_width { 1_i64 } else { 0_i64 },
            next_sort,
            now,
            id
        ],
    )?;

    if name_changed {
        reindex_page_fts(&tx, id)?;
    }

    let updated = get_page_by_id(&tx, id)?;
    tx.commit()?;
    Ok(updated)
}

pub fn move_page(conn: &mut Connection, input: MovePageInput) -> CoreResult<Page> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let existing = get_page_by_id(&tx, &input.page_id)?;
    if existing.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot move a page in trash; restore it first".into(),
        ));
    }

    // Verify target group exists and is active.
    let group_deleted: Option<Option<i64>> = tx
        .query_row(
            "SELECT deleted_at FROM groups WHERE id = ?1",
            [&input.target_group_id],
            |row| row.get(0),
        )
        .optional()?;
    match group_deleted {
        None => {
            return Err(CoreError::GroupNotFound {
                id: input.target_group_id,
            })
        }
        Some(Some(_)) => {
            return Err(CoreError::Validation(
                "Cannot move page into a deleted group".into(),
            ))
        }
        Some(None) => {}
    }

    // Prevent cycles when moving under a target parent.
    let descendants = collect_descendant_page_ids(&tx, &input.page_id, false)?;
    if let Some(ref target_pid) = input.target_parent_id {
        if target_pid == &input.page_id || descendants.contains(target_pid) {
            return Err(CoreError::Validation(
                "Cannot move a page into itself or one of its descendants".into(),
            ));
        }
        let target_parent = get_page_by_id(&tx, target_pid)?;
        if target_parent.deleted_at.is_some() {
            return Err(CoreError::Validation(
                "Cannot move page under a deleted parent page".into(),
            ));
        }
        if target_parent.group_id != input.target_group_id {
            return Err(CoreError::Validation(
                "Target parent page does not belong to target_group_id".into(),
            ));
        }
    }

    let sort_order = match input.sort_order {
        Some(v) => v,
        None => {
            let max_order: Option<f64> = match &input.target_parent_id {
                Some(pid) => tx.query_row(
                    "SELECT MAX(sort_order) FROM pages WHERE parent_id = ?1 AND deleted_at IS NULL",
                    [pid],
                    |row| row.get(0),
                )?,
                None => tx.query_row(
                    "SELECT MAX(sort_order) FROM pages WHERE group_id = ?1 AND parent_id IS NULL AND deleted_at IS NULL",
                    [&input.target_group_id],
                    |row| row.get(0),
                )?,
            };
            max_order.map(|m| m + 1000.0).unwrap_or(1000.0)
        }
    };

    let now = now_ms();
    tx.execute(
        "UPDATE pages
         SET group_id = ?1, parent_id = ?2, sort_order = ?3, version = version + 1, updated_at = ?4
         WHERE id = ?5",
        params![
            input.target_group_id,
            input.target_parent_id,
            sort_order,
            now,
            input.page_id
        ],
    )?;

    // Keep descendant pages' group_id consistent when moving across groups.
    if existing.group_id != input.target_group_id {
        for desc_id in descendants {
            tx.execute(
                "UPDATE pages SET group_id = ?1, updated_at = ?2 WHERE id = ?3",
                params![input.target_group_id, now, desc_id],
            )?;
        }
    }

    let updated = get_page_by_id(&tx, &input.page_id)?;
    tx.commit()?;
    Ok(updated)
}
