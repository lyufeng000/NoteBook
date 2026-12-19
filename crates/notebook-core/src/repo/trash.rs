use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use crate::error::{CoreError, CoreResult};
use crate::id::{new_group_id, now_ms};
use crate::models::{
    EmptyTrashResult, GcOptions, Group, Page, TrashItem, TrashItemKind, TrashMutationResult,
};
use crate::repo::assets::{gc_orphan_assets, gc_orphan_assets_with_protection};
use crate::repo::groups::get_group;
use crate::repo::pages::get_page_by_id;
use crate::repo::{collect_descendant_page_ids, delete_page_fts, reindex_page_fts};

const MS_PER_DAY: i64 = 86_400_000;

/// Soft-delete a page and its currently active descendant pages into the 30-day trash.
pub fn soft_delete_page(
    conn: &mut Connection,
    page_id: &str,
    now_override: Option<i64>,
) -> CoreResult<TrashMutationResult> {
    let now = now_override.unwrap_or_else(now_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let page = get_page_by_id(&tx, page_id)?;
    if page.deleted_at.is_some() {
        return Err(CoreError::Validation("Page is already in trash".into()));
    }

    let mut target_ids = vec![page.id.clone()];
    let active_descendants = collect_descendant_page_ids(&tx, &page.id, true)?;
    target_ids.extend(active_descendants);

    for pid in &target_ids {
        tx.execute(
            "UPDATE pages SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
            params![now, pid],
        )?;
        delete_page_fts(&tx, pid)?;
    }

    tx.commit()?;
    Ok(TrashMutationResult {
        affected_groups: 0,
        affected_pages: target_ids.len(),
        deleted_at: now,
    })
}

/// Soft-delete a group and all currently active pages inside it into the 30-day trash.
pub fn soft_delete_group(
    conn: &mut Connection,
    group_id: &str,
    now_override: Option<i64>,
) -> CoreResult<TrashMutationResult> {
    let now = now_override.unwrap_or_else(now_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let group = get_group(&tx, group_id)?;
    if group.deleted_at.is_some() {
        return Err(CoreError::Validation("Group is already in trash".into()));
    }

    let active_page_ids: Vec<String> = {
        let mut stmt =
            tx.prepare("SELECT id FROM pages WHERE group_id = ?1 AND deleted_at IS NULL")?;
        let rows = stmt
            .query_map([group_id], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    tx.execute(
        "UPDATE groups SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
        params![now, group_id],
    )?;

    for pid in &active_page_ids {
        tx.execute(
            "UPDATE pages SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
            params![now, pid],
        )?;
        delete_page_fts(&tx, pid)?;
    }

    tx.commit()?;
    Ok(TrashMutationResult {
        affected_groups: 1,
        affected_pages: active_page_ids.len(),
        deleted_at: now,
    })
}

/// List top-level trashed items (groups and pages) ordered by most recently deleted first.
pub fn list_trash(conn: &Connection, retention_days: u32) -> CoreResult<Vec<TrashItem>> {
    let retention_ms = (retention_days.max(1) as i64) * MS_PER_DAY;
    let mut items = Vec::new();

    // Load trashed groups.
    let mut trashed_groups: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, name, deleted_at FROM groups WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        for r in rows {
            let (id, name, deleted_at) = r?;
            trashed_groups.insert(id.clone(), deleted_at);
            let child_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM pages WHERE group_id = ?1 AND deleted_at = ?2",
                params![&id, deleted_at],
                |row| row.get(0),
            )?;
            items.push(TrashItem {
                kind: TrashItemKind::Group,
                id: id.clone(),
                name,
                group_id: id,
                parent_id: None,
                deleted_at,
                expires_at: deleted_at + retention_ms,
                child_page_count: child_count as usize,
            });
        }
    }

    // Load trashed pages and filter out children bundled with an ancestor/group deleted at the same timestamp.
    let mut trashed_pages: Vec<(String, String, String, Option<String>, i64)> = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, name, group_id, parent_id, deleted_at
             FROM pages WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })?;
        for r in rows {
            trashed_pages.push(r?);
        }
    }

    let page_del_map: HashMap<String, i64> = trashed_pages
        .iter()
        .map(|(id, _, _, _, del)| (id.clone(), *del))
        .collect();

    // Build children map for counting bundled descendants.
    let mut children_by_parent: HashMap<String, Vec<(String, i64)>> = HashMap::new();
    for (id, _, _, parent_id, del) in &trashed_pages {
        if let Some(pid) = parent_id {
            children_by_parent
                .entry(pid.clone())
                .or_default()
                .push((id.clone(), *del));
        }
    }

    for (id, name, group_id, parent_id, deleted_at) in trashed_pages {
        if trashed_groups.get(&group_id) == Some(&deleted_at) {
            continue;
        }
        if let Some(ref pid) = parent_id {
            if page_del_map.get(pid) == Some(&deleted_at) {
                continue;
            }
        }

        // Count descendants deleted together at `deleted_at`.
        let mut desc_count = 0_usize;
        let mut stack = vec![id.clone()];
        let mut visited = HashSet::new();
        visited.insert(id.clone());
        while let Some(curr) = stack.pop() {
            if let Some(kids) = children_by_parent.get(&curr) {
                for (kid_id, kid_del) in kids {
                    if *kid_del == deleted_at && visited.insert(kid_id.clone()) {
                        desc_count += 1;
                        stack.push(kid_id.clone());
                    }
                }
            }
        }

        items.push(TrashItem {
            kind: TrashItemKind::Page,
            id,
            name,
            group_id,
            parent_id,
            deleted_at,
            expires_at: deleted_at + retention_ms,
            child_page_count: desc_count,
        });
    }

    items.sort_by_key(|a| std::cmp::Reverse(a.deleted_at));
    Ok(items)
}

/// Restore a soft-deleted page (and any descendants deleted together with it) from trash.
pub fn restore_page(conn: &mut Connection, page_id: &str) -> CoreResult<Page> {
    let now = now_ms();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let page = get_page_by_id(&tx, page_id)?;
    let Some(deleted_ts) = page.deleted_at else {
        return Err(CoreError::Validation("Page is not in trash".into()));
    };

    let mut to_restore: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    // If the owning group is in trash, restore it together with every page that was deleted
    // in the group's own trash batch (same deleted_at timestamp), so the group never comes
    // back partially populated while sibling pages from that batch linger in trash.
    let group_deleted: Option<i64> = tx
        .query_row(
            "SELECT deleted_at FROM groups WHERE id = ?1",
            [&page.group_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    if let Some(group_deleted_ts) = group_deleted {
        tx.execute(
            "UPDATE groups SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2",
            params![now, &page.group_id],
        )?;
        let group_batch_ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM pages
                 WHERE group_id = ?1 AND deleted_at = ?2
                 ORDER BY sort_order ASC, id ASC",
            )?;
            let rows = stmt
                .query_map(params![&page.group_id, group_deleted_ts], |row| row.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for pid in group_batch_ids {
            if seen.insert(pid.clone()) {
                to_restore.push(pid);
            }
        }
    }

    // Preserve this page's own restore batch semantics: the page itself and all descendants
    // that were soft-deleted together with it at `deleted_ts` are restored.
    if seen.insert(page.id.clone()) {
        to_restore.push(page.id.clone());
    }
    let all_descendants = collect_descendant_page_ids(&tx, &page.id, false)?;
    for desc_id in all_descendants {
        let desc_del: Option<i64> = tx
            .query_row(
                "SELECT deleted_at FROM pages WHERE id = ?1",
                [&desc_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        if desc_del == Some(deleted_ts) && seen.insert(desc_id.clone()) {
            to_restore.push(desc_id);
        }
    }

    // Decide detachment against the post-restore state: promote the requested page to a group
    // root only when its parent is missing or remains in trash after this restore. If the
    // parent is restored by this same operation (group batch or own batch), keep the link.
    let mut detach_parent = false;
    if let Some(ref pid) = page.parent_id {
        let parent_deleted: Option<Option<i64>> = tx
            .query_row("SELECT deleted_at FROM pages WHERE id = ?1", [pid], |row| {
                row.get(0)
            })
            .optional()?;
        match parent_deleted {
            None => detach_parent = true,
            Some(None) => {}
            Some(Some(_)) => {
                if !seen.contains(pid) {
                    detach_parent = true;
                }
            }
        }
    }

    for pid in &to_restore {
        if detach_parent && pid == &page.id {
            tx.execute(
                "UPDATE pages SET parent_id = NULL, deleted_at = NULL, updated_at = ?1 WHERE id = ?2",
                params![now, pid],
            )?;
        } else {
            tx.execute(
                "UPDATE pages SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2",
                params![now, pid],
            )?;
        }
    }

    for pid in &to_restore {
        reindex_page_fts(&tx, pid)?;
    }

    let restored = get_page_by_id(&tx, &page.id)?;
    tx.commit()?;
    Ok(restored)
}

/// Restore a soft-deleted group and all pages deleted together with it.
pub fn restore_group(conn: &mut Connection, group_id: &str) -> CoreResult<Group> {
    let now = now_ms();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let group = get_group(&tx, group_id)?;
    let Some(deleted_ts) = group.deleted_at else {
        return Err(CoreError::Validation("Group is not in trash".into()));
    };

    tx.execute(
        "UPDATE groups SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2",
        params![now, group_id],
    )?;

    let page_ids: Vec<String> = {
        let mut stmt =
            tx.prepare("SELECT id FROM pages WHERE group_id = ?1 AND deleted_at = ?2")?;
        let rows = stmt
            .query_map(params![group_id, deleted_ts], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    for pid in &page_ids {
        tx.execute(
            "UPDATE pages SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2",
            params![now, pid],
        )?;
    }
    for pid in &page_ids {
        reindex_page_fts(&tx, pid)?;
    }

    let restored = get_group(&tx, group_id)?;
    tx.commit()?;
    Ok(restored)
}

/// Ensure an active fallback group exists inside an active transaction, returning its `id`.
fn ensure_active_fallback_group_in_tx(
    tx: &Connection,
    exclude_group_ids: &HashSet<String>,
    now: i64,
) -> CoreResult<String> {
    let mut stmt = tx.prepare(
        "SELECT id FROM groups WHERE deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC",
    )?;
    let candidates = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(existing_id) = candidates
        .into_iter()
        .find(|id| !exclude_group_ids.contains(id))
    {
        return Ok(existing_id);
    }

    let id = new_group_id();
    tx.execute(
        "INSERT INTO groups (id, name, sort_order, collapsed, deleted_at, created_at, updated_at)
         VALUES (?1, ?2, 1000.0, 0, NULL, ?3, ?3)",
        params![&id, "默认笔记本", now],
    )?;
    Ok(id)
}

/// Permanently delete a single trashed page and ONLY the descendants deleted in the exact same
/// `deleted_at` batch (matching `list_trash`).
///
/// Any child page with a different `deleted_at` (e.g. deleted independently earlier) is detached
/// (`parent_id = NULL`) before deleting so SQLite `ON DELETE CASCADE` never destroys unrelated
/// trash items.
pub fn permanently_delete_page(conn: &mut Connection, page_id: &str) -> CoreResult<usize> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let page = get_page_by_id(&tx, page_id)?;
    let Some(target_deleted_at) = page.deleted_at else {
        return Err(CoreError::Validation(
            "Cannot permanently delete an active page; move it to trash first".into(),
        ));
    };

    // Load parent -> children graph to identify the exact same-batch subtree and boundary children.
    let mut children_by_parent: HashMap<String, Vec<(String, Option<i64>)>> = HashMap::new();
    {
        let mut stmt = tx.prepare("SELECT id, parent_id, deleted_at FROM pages")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        })?;
        for r in rows {
            let (id, parent_id, del) = r?;
            if let Some(pid) = parent_id {
                children_by_parent.entry(pid).or_default().push((id, del));
            }
        }
    }

    let mut batch_ids: Vec<String> = vec![page.id.clone()];
    let mut batch_set: HashSet<String> = HashSet::new();
    batch_set.insert(page.id.clone());

    let mut stack = vec![page.id.clone()];
    while let Some(curr) = stack.pop() {
        if let Some(kids) = children_by_parent.get(&curr) {
            for (kid_id, kid_del) in kids {
                if *kid_del == Some(target_deleted_at) && batch_set.insert(kid_id.clone()) {
                    batch_ids.push(kid_id.clone());
                    stack.push(kid_id.clone());
                }
            }
        }
    }

    // Detach any direct child of a batch page that does NOT belong to this batch
    // (different `deleted_at` or active), preventing SQLite `ON DELETE CASCADE` from deleting it.
    let mut detach_ids: Vec<String> = Vec::new();
    for pid in &batch_ids {
        if let Some(kids) = children_by_parent.get(pid) {
            for (kid_id, _) in kids {
                if !batch_set.contains(kid_id) {
                    detach_ids.push(kid_id.clone());
                }
            }
        }
    }
    for kid_id in &detach_ids {
        tx.execute("UPDATE pages SET parent_id = NULL WHERE id = ?1", [kid_id])?;
    }

    for pid in &batch_ids {
        delete_page_fts(&tx, pid)?;
    }
    tx.execute("DELETE FROM pages WHERE id = ?1", [&page.id])?;
    tx.commit()?;
    Ok(batch_ids.len())
}

/// Permanently delete a trashed group and ONLY the pages deleted in the exact same `deleted_at`
/// batch as the group (matching `list_trash`).
///
/// Pages inside the group that were soft-deleted independently at a different timestamp are
/// migrated to an existing active group (or a freshly created default group if none exists) with
/// their `deleted_at` intact and any parent pointer into the purged batch cleared (`parent_id = NULL`).
pub fn permanently_delete_group(conn: &mut Connection, group_id: &str) -> CoreResult<usize> {
    let now = now_ms();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let group = get_group(&tx, group_id)?;
    let Some(group_deleted_at) = group.deleted_at else {
        return Err(CoreError::Validation(
            "Cannot permanently delete an active group; move it to trash first".into(),
        ));
    };

    let group_pages: Vec<(String, Option<String>, Option<i64>)> = {
        let mut stmt =
            tx.prepare("SELECT id, parent_id, deleted_at FROM pages WHERE group_id = ?1")?;
        let rows = stmt
            .query_map([group_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    let mut batch_ids: Vec<String> = Vec::new();
    let mut batch_set: HashSet<String> = HashSet::new();
    let mut preserved: Vec<(String, Option<String>)> = Vec::new();

    for (pid, parent_id, del) in group_pages {
        if del == Some(group_deleted_at) {
            batch_set.insert(pid.clone());
            batch_ids.push(pid);
        } else {
            preserved.push((pid, parent_id));
        }
    }

    if !preserved.is_empty() {
        let mut excluded = HashSet::new();
        excluded.insert(group_id.to_string());
        let fallback_group_id = ensure_active_fallback_group_in_tx(&tx, &excluded, now)?;
        for (pid, parent_id) in &preserved {
            let clear_parent = parent_id
                .as_ref()
                .is_some_and(|p| batch_set.contains(p));
            if clear_parent {
                tx.execute(
                    "UPDATE pages SET group_id = ?1, parent_id = NULL WHERE id = ?2",
                    params![&fallback_group_id, pid],
                )?;
            } else {
                tx.execute(
                    "UPDATE pages SET group_id = ?1 WHERE id = ?2",
                    params![&fallback_group_id, pid],
                )?;
            }
        }
    }

    for pid in &batch_ids {
        delete_page_fts(&tx, pid)?;
    }
    tx.execute("DELETE FROM groups WHERE id = ?1", [group_id])?;
    tx.commit()?;
    Ok(batch_ids.len())
}

/// Permanently empty all items in the trash, optionally running orphan asset GC + VACUUM.
pub fn empty_trash(conn: &mut Connection, run_gc_and_vacuum: bool) -> CoreResult<EmptyTrashResult> {
    let empty_protected = HashSet::new();
    empty_trash_with_protection(conn, run_gc_and_vacuum, 0, &empty_protected)
}

/// Permanently empty all items in the trash, forwarding pending-asset protection parameters to GC.
pub fn empty_trash_with_protection(
    conn: &mut Connection,
    run_gc_and_vacuum: bool,
    min_age_ms: i64,
    protected_hashes: &HashSet<String>,
) -> CoreResult<EmptyTrashResult> {
    let (purged_groups, purged_pages) = {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let trashed_page_ids: Vec<String> = {
            let mut stmt = tx.prepare("SELECT id FROM pages WHERE deleted_at IS NOT NULL")?;
            let rows = stmt
                .query_map([], |row| row.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let trashed_group_count: usize = tx.query_row(
            "SELECT COUNT(*) FROM groups WHERE deleted_at IS NOT NULL",
            [],
            |row| row.get::<_, i64>(0),
        )? as usize;

        for pid in &trashed_page_ids {
            delete_page_fts(&tx, pid)?;
        }

        tx.execute("DELETE FROM pages WHERE deleted_at IS NOT NULL", [])?;
        tx.execute("DELETE FROM groups WHERE deleted_at IS NOT NULL", [])?;
        tx.commit()?;
        (trashed_group_count, trashed_page_ids.len())
    };

    let gc = if run_gc_and_vacuum {
        Some(gc_orphan_assets_with_protection(
            conn,
            GcOptions::default(),
            min_age_ms,
            protected_hashes,
            None,
        )?)
    } else {
        None
    };

    Ok(EmptyTrashResult {
        purged_groups,
        purged_pages,
        gc,
    })
}

/// Automatically purge soft-deleted groups and pages older than `retention_days` (default 30).
pub fn purge_expired_trash(
    conn: &mut Connection,
    retention_days: u32,
    now_override: Option<i64>,
    run_gc_and_vacuum: bool,
) -> CoreResult<EmptyTrashResult> {
    let now = now_override.unwrap_or_else(now_ms);
    let cutoff = now - (retention_days.max(1) as i64) * MS_PER_DAY;

    let (purged_groups, purged_pages) = {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let expired_pages: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM pages WHERE deleted_at IS NOT NULL AND deleted_at <= ?1",
            )?;
            let rows = stmt
                .query_map([cutoff], |row| row.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let expired_page_set: HashSet<String> = expired_pages.iter().cloned().collect();

        let expired_groups: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM groups WHERE deleted_at IS NOT NULL AND deleted_at <= ?1",
            )?;
            let rows = stmt
                .query_map([cutoff], |row| row.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let expired_group_set: HashSet<String> = expired_groups.iter().cloned().collect();

        // Protect any non-expired pages whose parent or group is expiring so CASCADE cannot delete them.
        if !expired_page_set.is_empty() || !expired_group_set.is_empty() {
            let all_non_expired: Vec<(String, String, Option<String>)> = {
                let mut stmt = tx.prepare(
                    "SELECT id, group_id, parent_id FROM pages WHERE deleted_at IS NULL OR deleted_at > ?1",
                )?;
                let rows = stmt
                    .query_map([cutoff], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };

            let needs_fallback_group = all_non_expired
                .iter()
                .any(|(_, gid, _)| expired_group_set.contains(gid));
            let fallback_group_id = if needs_fallback_group {
                Some(ensure_active_fallback_group_in_tx(
                    &tx,
                    &expired_group_set,
                    now,
                )?)
            } else {
                None
            };

            for (pid, gid, parent_id) in &all_non_expired {
                let detach_parent = parent_id
                    .as_ref()
                    .is_some_and(|p| expired_page_set.contains(p));
                let migrate_group = expired_group_set.contains(gid);
                match (migrate_group, detach_parent) {
                    (true, true) => {
                        tx.execute(
                            "UPDATE pages SET group_id = ?1, parent_id = NULL WHERE id = ?2",
                            params![fallback_group_id.as_deref().unwrap(), pid],
                        )?;
                    }
                    (true, false) => {
                        tx.execute(
                            "UPDATE pages SET group_id = ?1 WHERE id = ?2",
                            params![fallback_group_id.as_deref().unwrap(), pid],
                        )?;
                    }
                    (false, true) => {
                        tx.execute("UPDATE pages SET parent_id = NULL WHERE id = ?1", [pid])?;
                    }
                    (false, false) => {}
                }
            }
        }

        for pid in &expired_pages {
            delete_page_fts(&tx, pid)?;
        }

        tx.execute(
            "DELETE FROM pages WHERE deleted_at IS NOT NULL AND deleted_at <= ?1",
            [cutoff],
        )?;
        tx.execute(
            "DELETE FROM groups WHERE deleted_at IS NOT NULL AND deleted_at <= ?1",
            [cutoff],
        )?;
        tx.commit()?;
        (expired_groups.len(), expired_pages.len())
    };

    let gc = if run_gc_and_vacuum && (purged_groups > 0 || purged_pages > 0) {
        Some(gc_orphan_assets(conn, GcOptions::default())?)
    } else {
        None
    };

    Ok(EmptyTrashResult {
        purged_groups,
        purged_pages,
        gc,
    })
}
