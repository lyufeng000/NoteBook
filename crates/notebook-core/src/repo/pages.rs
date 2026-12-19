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
        full_width: row.get::<_, i64>("full_width")? != 0,
        version: row.get("version")?,
        deleted_at: row.get("deleted_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

pub fn get_page_by_id(conn: &Connection, id: &str) -> CoreResult<Page> {
    conn.query_row(
        "SELECT id, name, group_id, parent_id, sort_order, icon, full_width,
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
        "SELECT id, name, group_id, parent_id, sort_order, icon, full_width,
                version, deleted_at, created_at, updated_at
         FROM pages ORDER BY sort_order ASC, created_at ASC"
    } else {
        "SELECT p.id, p.name, p.group_id, p.parent_id, p.sort_order, p.icon, p.full_width,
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

/// Build the full sidebar workspace tree (active groups + nested page trees).
pub fn get_workspace_tree(conn: &Connection) -> CoreResult<WorkspaceTree> {
    let groups = list_groups(conn, false)?;
    let pages = list_pages(conn, false)?;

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
    })
}

/// Compute breadcrumb chain from root ancestor down to `page_id` (inclusive).
pub fn get_page_breadcrumbs(
    conn: &Connection,
    page_id: &str,
) -> CoreResult<Vec<PageBreadcrumbItem>> {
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

fn looks_like_page_id(s: &str) -> bool {
    match s.strip_prefix("pg_") {
        Some(rest) => {
            rest.len() >= 6 && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        }
        None => false,
    }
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
        if include_deleted {
            return Ok(page);
        }
        if page.deleted_at.is_some() {
            return Err(CoreError::PageNotFound {
                query: identifier.to_string(),
            });
        }
        let group_deleted: Option<i64> = conn
            .query_row(
                "SELECT deleted_at FROM groups WHERE id = ?1",
                [&page.group_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        if group_deleted.is_some() {
            return Err(CoreError::PageNotFound {
                query: identifier.to_string(),
            });
        }
        return Ok(page);
    }

    // Never fall through to title lookup when the query is shaped like an immutable page ID.
    if looks_like_page_id(trimmed) {
        return Err(CoreError::PageNotFound {
            query: identifier.to_string(),
        });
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
        let group_name = group_names.get(&p.group_id).cloned().unwrap_or_default();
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

            let joined_page_path = page_segs.join("/");
            let joined_full_path = full_segs.join("/");
            let page_segs_ref: Vec<&str> = page_segs.iter().map(String::as_str).collect();
            if page_segs_ref == query_segs
                || full_segs == query_segs
                || joined_page_path == trimmed
                || joined_full_path == trimmed
            {
                exact_matches.push(p);
            } else if (full_segs.len() >= query_segs.len()
                && full_segs[full_segs.len() - query_segs.len()..] == query_segs[..])
                || joined_full_path
                    .strip_suffix(trimmed)
                    .is_some_and(|prefix| prefix.ends_with('/'))
            {
                suffix_matches.push(p);
            }
        }

        let matched = if !exact_matches.is_empty() {
            exact_matches
        } else {
            suffix_matches
        };

        if !matched.is_empty() {
            return match matched.len() {
                1 => Ok(matched[0].clone()),
                _ => Err(CoreError::AmbiguousPage {
                    query: identifier.to_string(),
                    candidates: matched.into_iter().map(to_candidate).collect(),
                }),
            };
        }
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
    if let Some(v) = input.sort_order {
        if !v.is_finite() {
            return Err(CoreError::Validation("Page sort_order must be finite".into()));
        }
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
        None => return Err(CoreError::GroupNotFound { id: input.group_id }),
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
    let full_width = if input.full_width.unwrap_or(false) {
        1_i64
    } else {
        0_i64
    };

    tx.execute(
        "INSERT INTO pages (
            id, name, group_id, parent_id, sort_order, icon, full_width,
            version, deleted_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, NULL, ?8, ?8)",
        params![
            id,
            name,
            input.group_id,
            input.parent_id,
            sort_order,
            input.icon,
            full_width,
            now
        ],
    )?;

    reindex_page_fts(&tx, &id)?;
    let created = get_page_by_id(&tx, &id)?;
    tx.commit()?;
    Ok(created)
}

/// Resolve and validate metadata fields against the existing row without writing anything.
struct ResolvedMeta {
    name: String,
    icon: Option<String>,
    full_width: bool,
    name_changed: bool,
}

fn resolve_meta(existing: &Page, input: &UpdatePageInput) -> CoreResult<ResolvedMeta> {
    let name_changed = input.name.is_some();
    let name = match input.name.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(CoreError::Validation("Page name cannot be empty".into()));
            }
            trimmed.to_string()
        }
        None => existing.name.clone(),
    };
    Ok(ResolvedMeta {
        name,
        icon: input.icon.clone().unwrap_or_else(|| existing.icon.clone()),
        full_width: input.full_width.unwrap_or(existing.full_width),
        name_changed,
    })
}

struct MovePlan {
    descendants: Vec<String>,
    auto_sort_order: Option<f64>,
}

/// Validate a requested move (target group, cycle/parent checks, default sort order) using only reads.
fn validate_move(tx: &Connection, existing: &Page, input: &MovePageInput) -> CoreResult<MovePlan> {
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
                id: input.target_group_id.clone(),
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
    let descendants = collect_descendant_page_ids(tx, &existing.id, false)?;
    if let Some(ref target_pid) = input.target_parent_id {
        if target_pid == &existing.id || descendants.contains(target_pid) {
            return Err(CoreError::Validation(
                "Cannot move a page into itself or one of its descendants".into(),
            ));
        }
        let target_parent = get_page_by_id(tx, target_pid)?;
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

    let auto_sort_order = if input.sort_order.is_some() {
        None
    } else {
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
        Some(max_order.map(|m| m + 1000.0).unwrap_or(1000.0))
    };

    Ok(MovePlan {
        descendants,
        auto_sort_order,
    })
}

/// Atomically update page metadata and (optionally) move the page in a single SQLite transaction.
///
/// All metadata and move validations run before the first write, so any validation error leaves
/// the page (and its descendants) completely untouched. On success the page version increments
/// exactly once regardless of whether only metadata, only a move, or both were requested.
///
/// `sort_order` precedence: explicit move sort order, then explicit metadata sort order, then the
/// automatically computed end-of-list position for moves, or the existing value for metadata-only
/// updates.
pub fn update_page_with_move(
    conn: &mut Connection,
    id: &str,
    meta: UpdatePageInput,
    move_input: Option<MovePageInput>,
) -> CoreResult<Page> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let existing = get_page_by_id(&tx, id)?;
    if existing.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot update a page in trash; restore it first".into(),
        ));
    }
    if let Some(expected) = meta.expected_version {
        if existing.version != expected {
            return Err(CoreError::VersionConflict {
                page_id: id.to_string(),
                expected_version: expected,
                actual_version: existing.version,
            });
        }
    }

    // ---- Validation phase: every field is checked before the first write. ----
    let resolved = resolve_meta(&existing, &meta)?;
    let move_plan = match move_input.as_ref() {
        Some(mi) => {
            if mi.page_id != id {
                return Err(CoreError::Validation(
                    "MovePageInput.page_id does not match the page being updated".into(),
                ));
            }
            Some(validate_move(&tx, &existing, mi)?)
        }
        None => None,
    };

    // ---- Resolve final placement and sort order. ----
    let (next_group_id, next_parent_id, next_sort_order) = match (&move_input, &move_plan) {
        (Some(mi), Some(plan)) => {
            let sort = mi
                .sort_order
                .or(meta.sort_order)
                .or(plan.auto_sort_order)
                .unwrap_or(existing.sort_order);
            (
                mi.target_group_id.clone(),
                mi.target_parent_id.clone(),
                sort,
            )
        }
        _ => (
            existing.group_id.clone(),
            existing.parent_id.clone(),
            meta.sort_order.unwrap_or(existing.sort_order),
        ),
    };

    let now = now_ms();
    tx.execute(
        "UPDATE pages
         SET name = ?1, icon = ?2, full_width = ?3, group_id = ?4, parent_id = ?5,
             sort_order = ?6, version = version + 1, updated_at = ?7
         WHERE id = ?8",
        params![
            resolved.name,
            resolved.icon,
            if resolved.full_width { 1_i64 } else { 0_i64 },
            next_group_id,
            next_parent_id,
            next_sort_order,
            now,
            id
        ],
    )?;

    // Keep descendant pages' group_id consistent when moving across groups.
    if let (Some(mi), Some(plan)) = (&move_input, &move_plan) {
        if existing.group_id != mi.target_group_id {
            for desc_id in &plan.descendants {
                tx.execute(
                    "UPDATE pages SET group_id = ?1, updated_at = ?2 WHERE id = ?3",
                    params![mi.target_group_id.as_str(), now, desc_id.as_str()],
                )?;
            }
        }
    }

    if resolved.name_changed {
        reindex_page_fts(&tx, id)?;
    }

    let updated = get_page_by_id(&tx, id)?;
    tx.commit()?;
    Ok(updated)
}

pub fn update_page(conn: &mut Connection, id: &str, input: UpdatePageInput) -> CoreResult<Page> {
    update_page_with_move(conn, id, input, None)
}

pub fn move_page(conn: &mut Connection, input: MovePageInput) -> CoreResult<Page> {
    let id = input.page_id.clone();
    update_page_with_move(conn, &id, UpdatePageInput::default(), Some(input))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CreateGroupInput, CreatePageInput, NotebookStore};

    fn new_store() -> NotebookStore {
        NotebookStore::open_in_memory().expect("in-memory store")
    }

    fn add_group(store: &mut NotebookStore, name: &str) -> Group {
        store
            .create_group(CreateGroupInput {
                name: name.to_string(),
                sort_order: None,
            })
            .expect("create group")
    }

    fn add_page(
        store: &mut NotebookStore,
        group_id: &str,
        parent_id: Option<&str>,
        name: &str,
    ) -> Page {
        store
            .create_page(CreatePageInput {
                name: name.to_string(),
                group_id: group_id.to_string(),
                parent_id: parent_id.map(str::to_string),
                sort_order: Some(1000.0),
                icon: Some("📓".to_string()),
                full_width: Some(false),
            })
            .expect("create page")
    }

    fn apply(
        store: &mut NotebookStore,
        id: &str,
        meta: UpdatePageInput,
        mv: Option<MovePageInput>,
    ) -> CoreResult<Page> {
        update_page_with_move(store.db_mut().conn_mut(), id, meta, mv)
    }

    #[test]
    fn failed_metadata_after_move_leaves_page_untouched() {
        let mut store = new_store();
        let ga = add_group(&mut store, "A");
        let gb = add_group(&mut store, "B");
        let parent_b = add_page(&mut store, &gb.id, None, "Parent B");
        let page = add_page(&mut store, &ga.id, None, "Doc");
        let before = store.get_page(&page.id).unwrap();

        let err = apply(
            &mut store,
            &page.id,
            UpdatePageInput {
                name: Some("   ".into()),
                icon: Some(Some("🔥".into())),
                full_width: Some(true),
                sort_order: Some(50.0),
                expected_version: None,
            },
            Some(MovePageInput {
                page_id: page.id.clone(),
                target_group_id: gb.id.clone(),
                target_parent_id: Some(parent_b.id.clone()),
                sort_order: Some(250.0),
            }),
        )
        .unwrap_err();
        assert!(
            matches!(err, CoreError::Validation(_)),
            "unexpected error: {err:?}"
        );

        let after = store.get_page(&page.id).unwrap();
        assert_eq!(before, after);
        assert_eq!(after.version, 1);
        assert_eq!(after.group_id, ga.id);
        assert_eq!(after.name, "Doc");
    }

    #[test]
    fn failed_move_after_valid_metadata_leaves_name_version_and_placement_untouched() {
        let mut store = new_store();
        let ga = add_group(&mut store, "A");
        let gb = add_group(&mut store, "B");
        let page = add_page(&mut store, &ga.id, None, "Doc");
        let before = store.get_page(&page.id).unwrap();

        // Self-parent move is rejected by move validation after metadata already validated.
        let err = apply(
            &mut store,
            &page.id,
            UpdatePageInput {
                name: Some("Renamed".into()),
                icon: Some(Some("🔥".into())),
                full_width: Some(true),
                sort_order: Some(50.0),
                expected_version: Some(1),
            },
            Some(MovePageInput {
                page_id: page.id.clone(),
                target_group_id: ga.id.clone(),
                target_parent_id: Some(page.id.clone()),
                sort_order: Some(250.0),
            }),
        )
        .unwrap_err();
        assert!(
            matches!(err, CoreError::Validation(_)),
            "unexpected error: {err:?}"
        );
        assert_eq!(before, store.get_page(&page.id).unwrap());

        // Missing target group is rejected without applying metadata.
        let err = apply(
            &mut store,
            &page.id,
            UpdatePageInput {
                name: Some("Renamed".into()),
                ..UpdatePageInput::default()
            },
            Some(MovePageInput {
                page_id: page.id.clone(),
                target_group_id: "grp_missing".into(),
                target_parent_id: None,
                sort_order: Some(250.0),
            }),
        )
        .unwrap_err();
        assert!(
            matches!(err, CoreError::GroupNotFound { .. }),
            "unexpected error: {err:?}"
        );
        assert_eq!(before, store.get_page(&page.id).unwrap());

        // Target parent in a different group than target_group_id is rejected.
        let parent_a = add_page(&mut store, &ga.id, None, "Parent A");
        let err = apply(
            &mut store,
            &page.id,
            UpdatePageInput {
                name: Some("Renamed".into()),
                ..UpdatePageInput::default()
            },
            Some(MovePageInput {
                page_id: page.id.clone(),
                target_group_id: gb.id.clone(),
                target_parent_id: Some(parent_a.id.clone()),
                sort_order: Some(250.0),
            }),
        )
        .unwrap_err();
        assert!(
            matches!(err, CoreError::Validation(_)),
            "unexpected error: {err:?}"
        );
        assert_eq!(before, store.get_page(&page.id).unwrap());
    }

    #[test]
    fn version_conflict_on_combined_update_leaves_page_untouched() {
        let mut store = new_store();
        let ga = add_group(&mut store, "A");
        let gb = add_group(&mut store, "B");
        let page = add_page(&mut store, &ga.id, None, "Doc");
        let before = store.get_page(&page.id).unwrap();

        let err = apply(
            &mut store,
            &page.id,
            UpdatePageInput {
                name: Some("Renamed".into()),
                expected_version: Some(before.version + 5),
                ..UpdatePageInput::default()
            },
            Some(MovePageInput {
                page_id: page.id.clone(),
                target_group_id: gb.id.clone(),
                target_parent_id: None,
                sort_order: Some(250.0),
            }),
        )
        .unwrap_err();
        match err {
            CoreError::VersionConflict {
                expected_version,
                actual_version,
                ..
            } => {
                assert_eq!(expected_version, before.version + 5);
                assert_eq!(actual_version, before.version);
            }
            other => panic!("unexpected error: {other:?}"),
        }
        assert_eq!(before, store.get_page(&page.id).unwrap());
    }

    #[test]
    fn combined_move_and_metadata_commits_once_and_increments_version_once() {
        let mut store = new_store();
        let ga = add_group(&mut store, "A");
        let gb = add_group(&mut store, "B");
        let parent_b = add_page(&mut store, &gb.id, None, "Parent B");
        let page = add_page(&mut store, &ga.id, None, "Doc");
        let child = add_page(&mut store, &ga.id, Some(&page.id), "Child");
        let before = store.get_page(&page.id).unwrap();

        let updated = apply(
            &mut store,
            &page.id,
            UpdatePageInput {
                name: Some("  Renamed  ".into()),
                icon: Some(Some("🔥".into())),
                full_width: Some(true),
                sort_order: Some(999.0),
                expected_version: Some(before.version),
            },
            Some(MovePageInput {
                page_id: page.id.clone(),
                target_group_id: gb.id.clone(),
                target_parent_id: Some(parent_b.id.clone()),
                sort_order: Some(250.0),
            }),
        )
        .expect("combined update should succeed");

        assert_eq!(
            updated.version,
            before.version + 1,
            "version must increment exactly once"
        );
        assert_eq!(updated.name, "Renamed");
        assert_eq!(updated.icon.as_deref(), Some("🔥"));
        assert!(updated.full_width);
        assert_eq!(updated.group_id, gb.id);
        assert_eq!(updated.parent_id.as_deref(), Some(parent_b.id.as_str()));
        assert_eq!(
            updated.sort_order, 250.0,
            "move sort order wins over metadata sort order"
        );
        assert!(updated.updated_at >= before.updated_at);

        let persisted = store.get_page(&page.id).unwrap();
        assert_eq!(persisted, updated);

        let child_after = store.get_page(&child.id).unwrap();
        assert_eq!(
            child_after.group_id, gb.id,
            "descendants follow cross-group moves"
        );
        assert_eq!(
            child_after.version, child.version,
            "descendant version is unchanged"
        );
    }

    #[test]
    fn supports_metadata_only_move_only_and_automatic_sort_order() {
        let mut store = new_store();
        let ga = add_group(&mut store, "A");
        let gb = add_group(&mut store, "B");
        let parent_b = add_page(&mut store, &gb.id, None, "Parent B");
        let page = add_page(&mut store, &ga.id, None, "Doc");

        // Metadata only: placement stays, version increments once, trims name.
        let meta_only = apply(
            &mut store,
            &page.id,
            UpdatePageInput {
                name: Some("  Meta only  ".into()),
                sort_order: Some(777.0),
                ..UpdatePageInput::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(meta_only.version, 2);
        assert_eq!(meta_only.name, "Meta only");
        assert_eq!(meta_only.group_id, ga.id);
        assert_eq!(meta_only.parent_id, None);
        assert_eq!(meta_only.sort_order, 777.0);
        assert_eq!(meta_only.icon.as_deref(), Some("📓"));

        // Move only: explicit sort order, metadata untouched, version increments once.
        let move_only = apply(
            &mut store,
            &page.id,
            UpdatePageInput::default(),
            Some(MovePageInput {
                page_id: page.id.clone(),
                target_group_id: gb.id.clone(),
                target_parent_id: Some(parent_b.id.clone()),
                sort_order: Some(321.0),
            }),
        )
        .unwrap();
        assert_eq!(move_only.version, 3);
        assert_eq!(move_only.name, "Meta only");
        assert_eq!(move_only.group_id, gb.id);
        assert_eq!(move_only.parent_id.as_deref(), Some(parent_b.id.as_str()));
        assert_eq!(move_only.sort_order, 321.0);
        assert_eq!(move_only.icon.as_deref(), Some("📓"));
        assert!(!move_only.full_width);

        // Clearing optional icon via Some(None) still works.
        let cleared = apply(
            &mut store,
            &page.id,
            UpdatePageInput {
                icon: Some(None),
                ..UpdatePageInput::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(cleared.version, 4);
        assert_eq!(cleared.icon, None);

        // Move without explicit sort order computes end-of-list order in the target group.
        let other = add_page(&mut store, &ga.id, None, "Other");
        let moved_auto = apply(
            &mut store,
            &other.id,
            UpdatePageInput::default(),
            Some(MovePageInput {
                page_id: other.id.clone(),
                target_group_id: gb.id.clone(),
                target_parent_id: None,
                sort_order: None,
            }),
        )
        .unwrap();
        assert_eq!(moved_auto.version, other.version + 1);
        assert_eq!(moved_auto.sort_order, 2000.0);
        assert_eq!(moved_auto.group_id, gb.id);
    }

    #[test]
    fn legacy_update_and_move_wrappers_keep_single_increment_semantics() {
        let mut store = new_store();
        let ga = add_group(&mut store, "A");
        let gb = add_group(&mut store, "B");
        let page = add_page(&mut store, &ga.id, None, "Doc");

        let renamed = update_page(
            store.db_mut().conn_mut(),
            &page.id,
            UpdatePageInput {
                name: Some("Renamed".into()),
                ..UpdatePageInput::default()
            },
        )
        .unwrap();
        assert_eq!(renamed.version, 2);
        assert_eq!(renamed.name, "Renamed");

        let moved = move_page(
            store.db_mut().conn_mut(),
            MovePageInput {
                page_id: page.id.clone(),
                target_group_id: gb.id.clone(),
                target_parent_id: None,
                sort_order: Some(500.0),
            },
        )
        .unwrap();
        assert_eq!(moved.version, 3);
        assert_eq!(moved.group_id, gb.id);
        assert_eq!(moved.sort_order, 500.0);
    }
}
