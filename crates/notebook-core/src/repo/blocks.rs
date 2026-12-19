use std::collections::{HashMap, HashSet, VecDeque};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;

use crate::config::AdvancedConfig;
use crate::error::{CoreError, CoreResult};
use crate::id::{new_block_id, now_ms};
use crate::models::{
    Block, BlockMutationResult, BlockUpsertInput, InsertBlockInput, MoveBlockInput,
    SavePageBlocksInput, SavePageBlocksResult, SnapshotSource, TocItem, UpdateBlockInput,
};
use crate::repo::pages::get_page_by_id;
use crate::repo::snapshots::maybe_create_prewrite_snapshot_in_tx;
use crate::repo::{
    collect_explicit_block_asset_hashes, extract_plain_text, is_block_collapsed, reindex_page_fts,
};

/// Return true if a block type is a valid container capable of holding child blocks.
pub fn is_container_block_type(block_type: &str) -> bool {
    matches!(
        block_type,
        "toggle" | "toggle_heading" | "callout" | "quote"
    )
}

/// Validate that a `table` block has either a non-empty TipTap `tableRow` array
/// (each row containing `tableCell` or `tableHeader` cells) or a valid non-empty
/// 2D `props_json.table_data` array. Rejects plain-text pseudo-tables such as
/// `[{"type":"text","text":"..."}]`.
pub fn validate_table_block_structure(props_json: &str, content_json: &str) -> CoreResult<()> {
    let content_val: Value = serde_json::from_str(content_json)
        .map_err(|e| CoreError::Validation(format!("Invalid content_json JSON: {e}")))?;
    let props_val: Value = serde_json::from_str(props_json)
        .map_err(|e| CoreError::Validation(format!("Invalid props_json JSON: {e}")))?;

    let valid_tiptap = content_val.as_array().is_some_and(|rows| {
        !rows.is_empty()
            && rows.iter().all(|row| {
                row.get("type").and_then(Value::as_str) == Some("tableRow")
                    && row.get("content").and_then(Value::as_array).is_some_and(|cells| {
                        !cells.is_empty()
                            && cells.iter().all(|cell| {
                                matches!(
                                    cell.get("type").and_then(Value::as_str),
                                    Some("tableCell" | "tableHeader")
                                )
                            })
                    })
            })
    });

    if valid_tiptap {
        return Ok(());
    }

    let valid_table_data = props_val
        .get("table_data")
        .and_then(Value::as_array)
        .is_some_and(|rows| {
            !rows.is_empty()
                && rows
                    .iter()
                    .all(|r| r.as_array().is_some_and(|cells| !cells.is_empty()))
        });

    if valid_table_data {
        return Ok(());
    }

    Err(CoreError::Validation(
        "Invalid table block structure: content_json must be a non-empty array of TipTap 'tableRow' nodes containing 'tableCell'/'tableHeader' cells, or props_json must provide a non-empty 2D 'table_data' array"
            .into(),
    ))
}

fn validate_explicit_image_assets_exist(conn: &Connection, blocks: &[Block]) -> CoreResult<()> {
    let mut required = HashSet::new();
    for b in blocks {
        collect_explicit_block_asset_hashes(&b.block_type, &b.props_json, &mut required);
    }
    if required.is_empty() {
        return Ok(());
    }
    let mut stmt = conn.prepare("SELECT 1 FROM asset_blobs WHERE hash = ?1 LIMIT 1")?;
    let mut sorted: Vec<String> = required.into_iter().collect();
    sorted.sort();
    for hash in sorted {
        let exists = stmt
            .query_row([&hash], |_| Ok(()))
            .optional()?
            .is_some();
        if !exists {
            return Err(CoreError::Validation(format!(
                "Referenced image asset '{hash}' does not exist in asset_blobs"
            )));
        }
    }
    Ok(())
}

fn strip_transient_preserve_prop(props_json: &str) -> String {
    if !props_json.contains("preserve_unloaded_children") {
        return props_json.to_string();
    }
    if let Ok(mut val) = serde_json::from_str::<Value>(props_json) {
        if let Some(obj) = val.as_object_mut() {
            if obj.remove("preserve_unloaded_children").is_some() {
                return val.to_string();
            }
        }
    }
    props_json.to_string()
}

pub(crate) fn row_to_block(row: &rusqlite::Row<'_>) -> rusqlite::Result<Block> {
    Ok(Block {
        id: row.get("id")?,
        page_id: row.get("page_id")?,
        parent_block_id: row.get("parent_block_id")?,
        block_type: row.get("type")?,
        sort_order: row.get("sort_order")?,
        props_json: row.get("props_json")?,
        content_json: row.get("content_json")?,
        plain_text: row.get("plain_text")?,
        updated_at: row.get("updated_at")?,
        has_children: false,
        child_count: 0,
    })
}

fn load_child_counts(conn: &Connection, page_id: &str) -> CoreResult<HashMap<String, i64>> {
    let mut stmt = conn.prepare(
        "SELECT parent_block_id, COUNT(*)
         FROM blocks
         WHERE page_id = ?1 AND parent_block_id IS NOT NULL
         GROUP BY parent_block_id",
    )?;
    let mut counts = HashMap::new();
    let rows = stmt.query_map([page_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    for row in rows {
        let (pid, cnt) = row?;
        counts.insert(pid, cnt);
    }
    Ok(counts)
}

fn attach_child_counts(blocks: &mut [Block], counts: &HashMap<String, i64>) {
    for b in blocks.iter_mut() {
        let cnt = counts.get(&b.id).copied().unwrap_or(0);
        b.child_count = cnt;
        b.has_children = cnt > 0;
    }
}

/// Return all blocks of a page in visual DFS pre-order (ordered by `sort_order` at each parent).
pub fn get_page_blocks(conn: &Connection, page_id: &str) -> CoreResult<Vec<Block>> {
    let _ = get_page_by_id(conn, page_id)?;
    let mut stmt = conn.prepare(
        "SELECT id, page_id, parent_block_id, type, sort_order, props_json, content_json, plain_text, updated_at
         FROM blocks
         WHERE page_id = ?1
         ORDER BY sort_order ASC, id ASC",
    )?;
    let mut all = stmt
        .query_map([page_id], row_to_block)?
        .collect::<Result<Vec<_>, _>>()?;
    let counts = load_child_counts(conn, page_id)?;
    attach_child_counts(&mut all, &counts);

    Ok(order_blocks_dfs(all))
}

/// Lazy-load blocks for a page: fetches root blocks and recursively descends ONLY into
/// expanded blocks (`collapsed != true`). Collapsed toggle headings / toggles / callouts
/// do NOT have their subtrees loaded from SQLite, while still reporting accurate `has_children`
/// and `child_count`.
pub fn get_page_blocks_lazy(conn: &Connection, page_id: &str) -> CoreResult<Vec<Block>> {
    let _ = get_page_by_id(conn, page_id)?;
    let counts = load_child_counts(conn, page_id)?;

    let mut stmt = conn.prepare(
        "SELECT id, page_id, parent_block_id, type, sort_order, props_json, content_json, plain_text, updated_at
         FROM blocks
         WHERE page_id = ?1 AND parent_block_id IS NULL
         ORDER BY sort_order ASC, id ASC",
    )?;
    let mut roots = stmt
        .query_map([page_id], row_to_block)?
        .collect::<Result<Vec<_>, _>>()?;
    attach_child_counts(&mut roots, &counts);

    let mut loaded: Vec<Block> = Vec::new();
    let mut expand_queue: VecDeque<String> = VecDeque::new();

    for b in roots {
        if b.has_children && !is_block_collapsed(&b.props_json) {
            expand_queue.push_back(b.id.clone());
        }
        loaded.push(b);
    }

    let mut child_stmt = conn.prepare(
        "SELECT id, page_id, parent_block_id, type, sort_order, props_json, content_json, plain_text, updated_at
         FROM blocks
         WHERE page_id = ?1 AND parent_block_id = ?2
         ORDER BY sort_order ASC, id ASC",
    )?;

    while let Some(parent_id) = expand_queue.pop_front() {
        let mut children = child_stmt
            .query_map(params![page_id, &parent_id], row_to_block)?
            .collect::<Result<Vec<_>, _>>()?;
        attach_child_counts(&mut children, &counts);
        for child in children {
            if child.has_children && !is_block_collapsed(&child.props_json) {
                expand_queue.push_back(child.id.clone());
            }
            loaded.push(child);
        }
    }

    Ok(order_blocks_dfs(loaded))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ChildrenRecursion {
    DirectOnly,
    RecursiveExpanded,
    RecursiveAll,
}

/// Lazy-load children of a specific collapsed block when expanded.
/// If `recursive_expanded` is true, also descends into any already-expanded nested sub-blocks.
pub fn get_block_children(
    conn: &Connection,
    page_id: &str,
    parent_block_id: &str,
    recursive_expanded: bool,
) -> CoreResult<Vec<Block>> {
    let mode = if recursive_expanded {
        ChildrenRecursion::RecursiveExpanded
    } else {
        ChildrenRecursion::DirectOnly
    };
    get_block_children_inner(conn, page_id, parent_block_id, mode)
}

/// Recursively load ALL descendant blocks of `parent_block_id` in DFS visual order,
/// ignoring `collapsed: true` on nested containers (used for full subtree copy/duplication).
pub fn get_block_children_full(
    conn: &Connection,
    page_id: &str,
    parent_block_id: &str,
) -> CoreResult<Vec<Block>> {
    get_block_children_inner(conn, page_id, parent_block_id, ChildrenRecursion::RecursiveAll)
}

fn get_block_children_inner(
    conn: &Connection,
    page_id: &str,
    parent_block_id: &str,
    mode: ChildrenRecursion,
) -> CoreResult<Vec<Block>> {
    // Verify parent block exists on page.
    let exists: Option<String> = conn
        .query_row(
            "SELECT id FROM blocks WHERE id = ?1 AND page_id = ?2",
            params![parent_block_id, page_id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CoreError::BlockNotFound {
            id: parent_block_id.to_string(),
        });
    }

    let counts = load_child_counts(conn, page_id)?;
    let mut child_stmt = conn.prepare(
        "SELECT id, page_id, parent_block_id, type, sort_order, props_json, content_json, plain_text, updated_at
         FROM blocks
         WHERE page_id = ?1 AND parent_block_id = ?2
         ORDER BY sort_order ASC, id ASC",
    )?;

    let mut loaded = Vec::new();
    let mut queue = VecDeque::new();
    let mut visited_parents = HashSet::new();
    let mut seen_blocks = HashSet::new();
    visited_parents.insert(parent_block_id.to_string());
    queue.push_back(parent_block_id.to_string());

    while let Some(pid) = queue.pop_front() {
        let mut children = child_stmt
            .query_map(params![page_id, &pid], row_to_block)?
            .collect::<Result<Vec<_>, _>>()?;
        attach_child_counts(&mut children, &counts);
        for child in children {
            if !seen_blocks.insert(child.id.clone()) {
                continue;
            }
            let should_descend = match mode {
                ChildrenRecursion::DirectOnly => false,
                ChildrenRecursion::RecursiveExpanded => {
                    child.has_children && !is_block_collapsed(&child.props_json)
                }
                ChildrenRecursion::RecursiveAll => child.has_children,
            };
            if should_descend && visited_parents.insert(child.id.clone()) {
                queue.push_back(child.id.clone());
            }
            loaded.push(child);
        }
    }

    // Order children in DFS starting from `parent_block_id`.
    let mut by_parent: HashMap<String, Vec<Block>> = HashMap::new();
    for b in loaded {
        if let Some(ref pid) = b.parent_block_id {
            by_parent.entry(pid.clone()).or_default().push(b);
        }
    }
    for list in by_parent.values_mut() {
        list.sort_by(|a, b| {
            a.sort_order
                .partial_cmp(&b.sort_order)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.id.cmp(&b.id))
        });
    }

    let mut ordered = Vec::new();
    let mut dfs_visited = HashSet::new();
    fn dfs_sub(
        pid: &str,
        map: &HashMap<String, Vec<Block>>,
        visited: &mut HashSet<String>,
        out: &mut Vec<Block>,
    ) {
        if let Some(children) = map.get(pid) {
            for c in children {
                if !visited.insert(c.id.clone()) {
                    continue;
                }
                let cid = c.id.clone();
                out.push(c.clone());
                dfs_sub(&cid, map, visited, out);
            }
        }
    }
    dfs_sub(parent_block_id, &by_parent, &mut dfs_visited, &mut ordered);
    Ok(ordered)
}

/// Return ancestor `parent_block_id` chain from outermost ancestor to immediate parent.
pub fn get_block_ancestor_ids(
    conn: &Connection,
    page_id: &str,
    block_id: &str,
) -> CoreResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT id, parent_block_id FROM blocks WHERE page_id = ?1")?;
    let parent_map: HashMap<String, Option<String>> = stmt
        .query_map([page_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?
        .collect::<Result<HashMap<_, _>, _>>()?;

    if !parent_map.contains_key(block_id) {
        return Err(CoreError::BlockNotFound {
            id: block_id.to_string(),
        });
    }

    let mut ancestors = Vec::new();
    let mut curr = parent_map.get(block_id).and_then(|p| p.clone());
    let mut visited = HashSet::new();
    while let Some(pid) = curr {
        if !visited.insert(pid.clone()) {
            break;
        }
        ancestors.push(pid.clone());
        curr = parent_map.get(&pid).and_then(|p| p.clone());
    }
    ancestors.reverse();
    Ok(ancestors)
}

/// Extract automatic Table of Contents (H1–H4 headings and toggle_headings) in visual DFS order,
/// including ancestor block IDs so clicking any TOC entry can auto-expand collapsed parents.
pub fn get_page_toc(conn: &Connection, page_id: &str) -> CoreResult<Vec<TocItem>> {
    let blocks = get_page_blocks(conn, page_id)?;
    let parent_map: HashMap<String, Option<String>> = blocks
        .iter()
        .map(|b| (b.id.clone(), b.parent_block_id.clone()))
        .collect();

    let mut toc = Vec::new();
    for b in &blocks {
        if b.block_type != "heading" && b.block_type != "toggle_heading" {
            continue;
        }
        let props: Value = serde_json::from_str(&b.props_json).unwrap_or(Value::Null);
        let level = props
            .get("level")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .clamp(1, 4) as u8;
        let is_toggle = b.block_type == "toggle_heading"
            || props
                .get("toggleable")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            || props
                .get("is_toggle")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            || props
                .get("isToggle")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let collapsed = props
            .get("collapsed")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let mut ancestors = Vec::new();
        let mut curr = parent_map.get(&b.id).and_then(|p| p.clone());
        let mut visited = HashSet::new();
        while let Some(pid) = curr {
            if !visited.insert(pid.clone()) {
                break;
            }
            ancestors.push(pid.clone());
            curr = parent_map.get(&pid).and_then(|p| p.clone());
        }
        ancestors.reverse();

        toc.push(TocItem {
            block_id: b.id.clone(),
            level,
            text: b.plain_text.clone(),
            is_toggle,
            collapsed,
            ancestor_block_ids: ancestors,
        });
    }
    Ok(toc)
}

pub(crate) fn order_blocks_dfs(blocks: Vec<Block>) -> Vec<Block> {
    let present_ids: HashSet<String> = blocks.iter().map(|b| b.id.clone()).collect();
    let mut by_parent: HashMap<Option<String>, Vec<Block>> = HashMap::new();
    for b in blocks {
        let key = match &b.parent_block_id {
            Some(pid) if present_ids.contains(pid) => Some(pid.clone()),
            _ => None,
        };
        by_parent.entry(key).or_default().push(b);
    }
    for list in by_parent.values_mut() {
        list.sort_by(|a, b| {
            a.sort_order
                .partial_cmp(&b.sort_order)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.id.cmp(&b.id))
        });
    }

    let mut out = Vec::new();
    fn walk(key: Option<String>, map: &HashMap<Option<String>, Vec<Block>>, out: &mut Vec<Block>) {
        if let Some(children) = map.get(&key) {
            for child in children {
                let id = child.id.clone();
                out.push(child.clone());
                walk(Some(id), map, out);
            }
        }
    }
    walk(None, &by_parent, &mut out);
    out
}

fn validate_json_str(label: &str, raw: &str) -> CoreResult<()> {
    serde_json::from_str::<Value>(raw)
        .map(|_| ())
        .map_err(|e| CoreError::Validation(format!("Invalid {label} JSON: {e}")))
}

/// Validate and normalize incoming blocks, returning them topologically sorted (parents before children).
fn normalize_and_topo_sort(
    page_id: &str,
    inputs: Vec<BlockUpsertInput>,
    now: i64,
) -> CoreResult<Vec<Block>> {
    let mut normalized: Vec<Block> = Vec::with_capacity(inputs.len());
    let mut seen_ids = HashSet::new();

    for inp in inputs {
        let btype = inp.block_type.trim();
        if btype.is_empty() {
            return Err(CoreError::Validation("Block type cannot be empty".into()));
        }
        if !inp.sort_order.is_finite() {
            return Err(CoreError::Validation("Block sort_order must be finite".into()));
        }
        validate_json_str("props_json", &inp.props_json)?;
        validate_json_str("content_json", &inp.content_json)?;
        if btype == "table" {
            validate_table_block_structure(&inp.props_json, &inp.content_json)?;
        }

        let id = match inp.id {
            Some(s) if !s.trim().is_empty() => s.trim().to_string(),
            _ => new_block_id(),
        };
        if !seen_ids.insert(id.clone()) {
            return Err(CoreError::Validation(format!(
                "Duplicate block id '{id}' in batch save"
            )));
        }

        let plain_text = match inp.plain_text {
            Some(ref s) if !s.trim().is_empty() => s.clone(),
            _ => extract_plain_text(btype, &inp.props_json, &inp.content_json),
        };

        normalized.push(Block {
            id,
            page_id: page_id.to_string(),
            parent_block_id: inp.parent_block_id,
            block_type: btype.to_string(),
            sort_order: inp.sort_order,
            props_json: inp.props_json,
            content_json: inp.content_json,
            plain_text,
            updated_at: now,
            has_children: false,
            child_count: 0,
        });
    }

    // Validate all parent_block_id references exist in batch and detect cycles via Kahn's topo sort.
    let mut children_map: HashMap<Option<String>, Vec<usize>> = HashMap::new();
    for (idx, b) in normalized.iter().enumerate() {
        if let Some(ref pid) = b.parent_block_id {
            if pid == &b.id {
                return Err(CoreError::Validation(format!(
                    "Block '{}' cannot be its own parent",
                    b.id
                )));
            }
            if !seen_ids.contains(pid) {
                return Err(CoreError::Validation(format!(
                    "Block '{}' references unknown parent_block_id '{pid}'",
                    b.id
                )));
            }
        }
        children_map
            .entry(b.parent_block_id.clone())
            .or_default()
            .push(idx);
    }

    let mut ordered_indices = Vec::with_capacity(normalized.len());
    let mut queue: VecDeque<Option<String>> = VecDeque::new();
    queue.push_back(None);
    while let Some(parent_key) = queue.pop_front() {
        if let Some(indices) = children_map.get(&parent_key) {
            for &idx in indices {
                ordered_indices.push(idx);
                queue.push_back(Some(normalized[idx].id.clone()));
            }
        }
    }

    if ordered_indices.len() != normalized.len() {
        return Err(CoreError::Validation(
            "Cycle detected in block parent_block_id hierarchy".into(),
        ));
    }

    let mut opt_blocks: Vec<Option<Block>> = normalized.into_iter().map(Some).collect();
    let topo: Vec<Block> = ordered_indices
        .into_iter()
        .map(|i| opt_blocks[i].take().unwrap())
        .collect();
    Ok(topo)
}

/// Merge existing on-disk child subtrees for collapsed blocks whose children were not loaded
/// (lazy-load save safety). Prevents editing another block on a lazily-loaded page from wiping
/// unexpanded collapsed toggle headings / toggles / callouts on disk.
fn preserve_unloaded_collapsed_subtrees(existing_blocks: &[Block], topo_blocks: &mut Vec<Block>) {
    if existing_blocks.is_empty() || topo_blocks.is_empty() {
        return;
    }

    let existing_by_id: HashMap<&str, &Block> =
        existing_blocks.iter().map(|b| (b.id.as_str(), b)).collect();

    let mut disk_children_by_parent: HashMap<&str, Vec<&Block>> = HashMap::new();
    for b in existing_blocks {
        if let Some(ref pid) = b.parent_block_id {
            disk_children_by_parent
                .entry(pid.as_str())
                .or_default()
                .push(b);
        }
    }

    let mut incoming_ids: HashSet<String> = topo_blocks.iter().map(|b| b.id.clone()).collect();
    let incoming_parents_with_children: HashSet<String> = topo_blocks
        .iter()
        .filter_map(|b| b.parent_block_id.clone())
        .collect();

    let mut roots_to_preserve: Vec<String> = Vec::new();
    for b in topo_blocks.iter() {
        // If caller already supplied children for this parent, respect the caller's subtree.
        if incoming_parents_with_children.contains(&b.id) {
            continue;
        }
        let Some(disk_block) = existing_by_id.get(b.id.as_str()) else {
            continue;
        };
        if !disk_children_by_parent.contains_key(b.id.as_str()) {
            continue;
        }

        let props: Value = serde_json::from_str(&b.props_json).unwrap_or(Value::Null);
        let props_collapsed = props
            .get("collapsed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let props_has_children = props.get("has_children").and_then(Value::as_bool);
        let props_children_count = props
            .get("children_count")
            .or_else(|| props.get("child_count"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let props_preserve = props
            .get("preserve_unloaded_children")
            .and_then(Value::as_bool);

        let is_container = is_container_block_type(&b.block_type)
            || is_container_block_type(&disk_block.block_type);

        // Preserve disk subtree when:
        // 1. Explicitly flagged in `props_json` via `preserve_unloaded_children: true` (highest priority), OR
        // 2. Caller did NOT explicitly assert empty/loaded children (`preserve_unloaded_children: false`
        //    or `has_children: false`) AND block is collapsed (`collapsed: true`) and either:
        //    - is a container block (`callout`, `quote`, `toggle`, `toggle_heading`), OR
        //    - signals unloaded children (`has_children: true` / `children_count > 0`), OR
        //    - was already collapsed on disk.
        let should_preserve = match props_preserve {
            Some(true) => true,
            Some(false) => false,
            None => {
                if props_has_children == Some(false) {
                    false
                } else {
                    (props_collapsed && is_container)
                        || (props_collapsed
                            && (props_has_children == Some(true) || props_children_count > 0))
                        || (props_collapsed && is_block_collapsed(&disk_block.props_json))
                }
            }
        };

        if should_preserve {
            roots_to_preserve.push(b.id.clone());
        }
    }

    // Strip transient save hint `preserve_unloaded_children` before persisting to SQLite.
    for b in topo_blocks.iter_mut() {
        b.props_json = strip_transient_preserve_prop(&b.props_json);
    }

    if roots_to_preserve.is_empty() {
        return;
    }

    // Append preserved disk subtrees in BFS parent-before-child order so FK constraints always hold.
    let mut preserved: Vec<Block> = Vec::new();
    let mut queue: VecDeque<&str> = roots_to_preserve.iter().map(String::as_str).collect();
    while let Some(pid) = queue.pop_front() {
        if let Some(children) = disk_children_by_parent.get(pid) {
            for child in children {
                if incoming_ids.insert(child.id.clone()) {
                    preserved.push((*child).clone());
                    queue.push_back(child.id.as_str());
                }
            }
        }
    }

    topo_blocks.extend(preserved);
}

/// Atomically replace a page's entire block tree with optimistic lock (`expected_version`),
/// automatic snapshot policy (CLI mandatory / Manual throttled), lazy-collapsed subtree
/// preservation, and FTS5 sync.
pub fn save_page_blocks(
    conn: &mut Connection,
    input: SavePageBlocksInput,
    advanced: &AdvancedConfig,
    now_override: Option<i64>,
) -> CoreResult<SavePageBlocksResult> {
    let now = now_override.unwrap_or_else(now_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

    let page = get_page_by_id(&tx, &input.page_id)?;
    if page.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot edit blocks of a page in trash; restore it first".into(),
        ));
    }
    if page.version != input.expected_version {
        return Err(CoreError::VersionConflict {
            page_id: page.id,
            expected_version: input.expected_version,
            actual_version: page.version,
        });
    }

    let mut topo_blocks = normalize_and_topo_sort(&page.id, input.blocks, now)?;

    // Preserve any unexpanded collapsed block subtrees that were not transmitted in a lazy save.
    let existing_blocks = get_page_blocks(&tx, &page.id)?;
    preserve_unloaded_collapsed_subtrees(&existing_blocks, &mut topo_blocks);

    // Ensure every explicitly referenced image asset exists in `asset_blobs`.
    validate_explicit_image_assets_exist(&tx, &topo_blocks)?;

    // Trigger pre-write snapshot according to source & config BEFORE mutating blocks.
    let snapshot_created = maybe_create_prewrite_snapshot_in_tx(
        &tx,
        &page,
        &topo_blocks,
        input.source,
        input.snapshot_note.as_deref(),
        input.force_snapshot,
        advanced,
        now,
    )?;

    tx.execute("DELETE FROM blocks WHERE page_id = ?1", [&page.id])?;

    {
        let mut stmt = tx.prepare(
            "INSERT INTO blocks (
                id, page_id, parent_block_id, type, sort_order,
                props_json, content_json, plain_text, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?;
        for b in &topo_blocks {
            stmt.execute(params![
                b.id,
                b.page_id,
                b.parent_block_id,
                b.block_type,
                b.sort_order,
                b.props_json,
                b.content_json,
                b.plain_text,
                b.updated_at
            ])?;
        }
    }

    let new_version = page.version + 1;
    tx.execute(
        "UPDATE pages SET version = ?1, updated_at = ?2 WHERE id = ?3",
        params![new_version, now, &page.id],
    )?;

    reindex_page_fts(&tx, &page.id)?;
    let saved_blocks = get_page_blocks(&tx, &page.id)?;
    tx.commit()?;

    Ok(SavePageBlocksResult {
        page_id: page.id,
        new_version,
        updated_at: now,
        saved_count: saved_blocks.len(),
        blocks: saved_blocks,
        snapshot_created,
    })
}

/// Insert a single block into a page with optimistic locking, snapshot protection, and FTS sync.
pub fn insert_block(
    conn: &mut Connection,
    input: InsertBlockInput,
    advanced: &AdvancedConfig,
    now_override: Option<i64>,
) -> CoreResult<BlockMutationResult> {
    let now = now_override.unwrap_or_else(now_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let page = get_page_by_id(&tx, &input.page_id)?;
    if page.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot insert block into a page in trash".into(),
        ));
    }
    if page.version != input.expected_version {
        return Err(CoreError::VersionConflict {
            page_id: page.id,
            expected_version: input.expected_version,
            actual_version: page.version,
        });
    }

    let btype = input.block.block_type.trim();
    if btype.is_empty() {
        return Err(CoreError::Validation("Block type cannot be empty".into()));
    }
    if !input.block.sort_order.is_finite() {
        return Err(CoreError::Validation("Block sort_order must be finite".into()));
    }
    validate_json_str("props_json", &input.block.props_json)?;
    validate_json_str("content_json", &input.block.content_json)?;
    if btype == "table" {
        validate_table_block_structure(&input.block.props_json, &input.block.content_json)?;
    }

    if let Some(ref pid) = input.block.parent_block_id {
        let exists: Option<String> = tx
            .query_row(
                "SELECT id FROM blocks WHERE id = ?1 AND page_id = ?2",
                params![pid, &page.id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(CoreError::BlockNotFound { id: pid.clone() });
        }
    }

    let block_id = match input.block.id {
        Some(s) if !s.trim().is_empty() => s.trim().to_string(),
        _ => new_block_id(),
    };
    let plain_text = match input.block.plain_text {
        Some(ref s) if !s.trim().is_empty() => s.clone(),
        _ => extract_plain_text(btype, &input.block.props_json, &input.block.content_json),
    };

    let mut next_blocks = get_page_blocks(&tx, &page.id)?;
    let new_block = Block {
        id: block_id.clone(),
        page_id: page.id.clone(),
        parent_block_id: input.block.parent_block_id.clone(),
        block_type: btype.to_string(),
        sort_order: input.block.sort_order,
        props_json: input.block.props_json.clone(),
        content_json: input.block.content_json.clone(),
        plain_text: plain_text.clone(),
        updated_at: now,
        has_children: false,
        child_count: 0,
    };
    validate_explicit_image_assets_exist(&tx, std::slice::from_ref(&new_block))?;
    next_blocks.push(new_block.clone());

    let snapshot_created = maybe_create_prewrite_snapshot_in_tx(
        &tx,
        &page,
        &next_blocks,
        input.source,
        input.snapshot_note.as_deref(),
        None,
        advanced,
        now,
    )?;

    tx.execute(
        "INSERT INTO blocks (
            id, page_id, parent_block_id, type, sort_order,
            props_json, content_json, plain_text, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            block_id,
            page.id,
            input.block.parent_block_id,
            btype,
            input.block.sort_order,
            input.block.props_json,
            input.block.content_json,
            plain_text,
            now
        ],
    )?;

    let new_version = page.version + 1;
    tx.execute(
        "UPDATE pages SET version = ?1, updated_at = ?2 WHERE id = ?3",
        params![new_version, now, &page.id],
    )?;
    reindex_page_fts(&tx, &page.id)?;
    tx.commit()?;

    Ok(BlockMutationResult {
        page_id: page.id,
        new_version,
        block: Some(new_block),
        snapshot_created,
    })
}

/// Update a single block's content/props/type/sort_order with optimistic lock & snapshot protection.
pub fn update_block(
    conn: &mut Connection,
    input: UpdateBlockInput,
    advanced: &AdvancedConfig,
    now_override: Option<i64>,
) -> CoreResult<BlockMutationResult> {
    let now = now_override.unwrap_or_else(now_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let page = get_page_by_id(&tx, &input.page_id)?;
    if page.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot update block in a trashed page".into(),
        ));
    }
    if page.version != input.expected_version {
        return Err(CoreError::VersionConflict {
            page_id: page.id,
            expected_version: input.expected_version,
            actual_version: page.version,
        });
    }

    let existing = tx
        .query_row(
            "SELECT id, page_id, parent_block_id, type, sort_order, props_json, content_json, plain_text, updated_at
             FROM blocks WHERE id = ?1 AND page_id = ?2",
            params![&input.block_id, &page.id],
            row_to_block,
        )
        .optional()?
        .ok_or_else(|| CoreError::BlockNotFound {
            id: input.block_id.clone(),
        })?;

    let only_sort_changed = input.block_type.is_none()
        && input.props_json.is_none()
        && input.content_json.is_none()
        && input.plain_text.is_none();

    let next_type = match input.block_type {
        Some(ref t) => {
            let trimmed = t.trim();
            if trimmed.is_empty() {
                return Err(CoreError::Validation("Block type cannot be empty".into()));
            }
            trimmed.to_string()
        }
        None => existing.block_type.clone(),
    };
    let next_sort = input.sort_order.unwrap_or(existing.sort_order);
    if !next_sort.is_finite() {
        return Err(CoreError::Validation("Block sort_order must be finite".into()));
    }
    let next_props = input
        .props_json
        .unwrap_or_else(|| existing.props_json.clone());
    let next_content = input
        .content_json
        .unwrap_or_else(|| existing.content_json.clone());
    validate_json_str("props_json", &next_props)?;
    validate_json_str("content_json", &next_content)?;

    // Reject lossy conversion of a container block to a non-container type while it still has children.
    if next_type != existing.block_type && !is_container_block_type(&next_type) {
        let child_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM blocks WHERE parent_block_id = ?1 AND page_id = ?2",
            params![&existing.id, &page.id],
            |row| row.get(0),
        )?;
        if child_count > 0 {
            return Err(CoreError::Validation(format!(
                "Cannot convert block '{}' to non-container type '{}' while it still has {} child block(s)",
                existing.id, next_type, child_count
            )));
        }
    }

    if next_type == "table" {
        validate_table_block_structure(&next_props, &next_content)?;
    }

    if next_type == "image" {
        let probe = Block {
            id: existing.id.clone(),
            page_id: page.id.clone(),
            parent_block_id: existing.parent_block_id.clone(),
            block_type: next_type.clone(),
            sort_order: next_sort,
            props_json: next_props.clone(),
            content_json: next_content.clone(),
            plain_text: String::new(),
            updated_at: now,
            has_children: false,
            child_count: 0,
        };
        validate_explicit_image_assets_exist(&tx, &[probe])?;
    }

    let next_plain = match input.plain_text {
        Some(ref s) if !s.trim().is_empty() => s.clone(),
        Some(_) => extract_plain_text(&next_type, &next_props, &next_content),
        None if only_sort_changed => existing.plain_text.clone(),
        None => extract_plain_text(&next_type, &next_props, &next_content),
    };

    let mut next_blocks = get_page_blocks(&tx, &page.id)?;
    for b in &mut next_blocks {
        if b.id == existing.id {
            b.block_type = next_type.clone();
            b.sort_order = next_sort;
            b.props_json = next_props.clone();
            b.content_json = next_content.clone();
            b.plain_text = next_plain.clone();
            b.updated_at = now;
        }
    }

    let snapshot_created = maybe_create_prewrite_snapshot_in_tx(
        &tx,
        &page,
        &next_blocks,
        input.source,
        input.snapshot_note.as_deref(),
        None,
        advanced,
        now,
    )?;

    tx.execute(
        "UPDATE blocks
         SET type = ?1, sort_order = ?2, props_json = ?3, content_json = ?4, plain_text = ?5, updated_at = ?6
         WHERE id = ?7 AND page_id = ?8",
        params![
            next_type,
            next_sort,
            next_props,
            next_content,
            next_plain,
            now,
            &existing.id,
            &page.id
        ],
    )?;

    let new_version = page.version + 1;
    tx.execute(
        "UPDATE pages SET version = ?1, updated_at = ?2 WHERE id = ?3",
        params![new_version, now, &page.id],
    )?;
    reindex_page_fts(&tx, &page.id)?;

    let counts = load_child_counts(&tx, &page.id)?;
    let mut updated = tx.query_row(
        "SELECT id, page_id, parent_block_id, type, sort_order, props_json, content_json, plain_text, updated_at
         FROM blocks WHERE id = ?1",
        [&existing.id],
        row_to_block,
    )?;
    let cnt = counts.get(&updated.id).copied().unwrap_or(0);
    updated.child_count = cnt;
    updated.has_children = cnt > 0;

    tx.commit()?;

    Ok(BlockMutationResult {
        page_id: page.id,
        new_version,
        block: Some(updated),
        snapshot_created,
    })
}

/// Move a block (changing parent_block_id and/or sort_order) with cycle detection and optimistic locking.
pub fn move_block(
    conn: &mut Connection,
    input: MoveBlockInput,
    advanced: &AdvancedConfig,
    now_override: Option<i64>,
) -> CoreResult<BlockMutationResult> {
    if !input.new_sort_order.is_finite() {
        return Err(CoreError::Validation("Block sort_order must be finite".into()));
    }
    let now = now_override.unwrap_or_else(now_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let page = get_page_by_id(&tx, &input.page_id)?;
    if page.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot move block in a trashed page".into(),
        ));
    }
    if page.version != input.expected_version {
        return Err(CoreError::VersionConflict {
            page_id: page.id,
            expected_version: input.expected_version,
            actual_version: page.version,
        });
    }

    let all_blocks = get_page_blocks(&tx, &page.id)?;
    if !all_blocks.iter().any(|b| b.id == input.block_id) {
        return Err(CoreError::BlockNotFound {
            id: input.block_id.clone(),
        });
    }

    if let Some(ref target_pid) = input.new_parent_block_id {
        if target_pid == &input.block_id {
            return Err(CoreError::Validation(
                "Cannot move block inside itself".into(),
            ));
        }
        if !all_blocks.iter().any(|b| b.id == *target_pid) {
            return Err(CoreError::BlockNotFound {
                id: target_pid.clone(),
            });
        }
        // Check target_pid is not a descendant of input.block_id.
        let ancestors_of_target = get_block_ancestor_ids(&tx, &page.id, target_pid)?;
        if ancestors_of_target.contains(&input.block_id) {
            return Err(CoreError::Validation(
                "Cannot move block into one of its descendants".into(),
            ));
        }
    }

    let mut next_blocks = all_blocks;
    for b in &mut next_blocks {
        if b.id == input.block_id {
            b.parent_block_id = input.new_parent_block_id.clone();
            b.sort_order = input.new_sort_order;
            b.updated_at = now;
        }
    }

    let snapshot_created = maybe_create_prewrite_snapshot_in_tx(
        &tx,
        &page,
        &next_blocks,
        input.source,
        input.snapshot_note.as_deref(),
        None,
        advanced,
        now,
    )?;

    tx.execute(
        "UPDATE blocks SET parent_block_id = ?1, sort_order = ?2, updated_at = ?3 WHERE id = ?4 AND page_id = ?5",
        params![
            input.new_parent_block_id,
            input.new_sort_order,
            now,
            &input.block_id,
            &page.id
        ],
    )?;

    let new_version = page.version + 1;
    tx.execute(
        "UPDATE pages SET version = ?1, updated_at = ?2 WHERE id = ?3",
        params![new_version, now, &page.id],
    )?;

    let counts = load_child_counts(&tx, &page.id)?;
    let mut updated = tx.query_row(
        "SELECT id, page_id, parent_block_id, type, sort_order, props_json, content_json, plain_text, updated_at
         FROM blocks WHERE id = ?1",
        [&input.block_id],
        row_to_block,
    )?;
    let cnt = counts.get(&updated.id).copied().unwrap_or(0);
    updated.child_count = cnt;
    updated.has_children = cnt > 0;
    tx.commit()?;

    Ok(BlockMutationResult {
        page_id: page.id,
        new_version,
        block: Some(updated),
        snapshot_created,
    })
}

/// Delete a block (and cascade-delete its child blocks) with optimistic lock & snapshot protection.
#[allow(clippy::too_many_arguments)]
pub fn delete_block(
    conn: &mut Connection,
    page_id: &str,
    block_id: &str,
    expected_version: i64,
    source: SnapshotSource,
    snapshot_note: Option<&str>,
    advanced: &AdvancedConfig,
    now_override: Option<i64>,
) -> CoreResult<BlockMutationResult> {
    let now = now_override.unwrap_or_else(now_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let page = get_page_by_id(&tx, page_id)?;
    if page.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot delete block from a trashed page".into(),
        ));
    }
    if page.version != expected_version {
        return Err(CoreError::VersionConflict {
            page_id: page.id,
            expected_version,
            actual_version: page.version,
        });
    }

    let existing_blocks = get_page_blocks(&tx, &page.id)?;
    if !existing_blocks.iter().any(|b| b.id == block_id) {
        return Err(CoreError::BlockNotFound {
            id: block_id.to_string(),
        });
    }

    // Build preview of remaining blocks for snapshot diff comparison.
    let mut to_remove = HashSet::new();
    to_remove.insert(block_id.to_string());
    let mut changed = true;
    while changed {
        changed = false;
        for b in &existing_blocks {
            if let Some(ref pid) = b.parent_block_id {
                if to_remove.contains(pid) && to_remove.insert(b.id.clone()) {
                    changed = true;
                }
            }
        }
    }
    let remaining_blocks: Vec<Block> = existing_blocks
        .into_iter()
        .filter(|b| !to_remove.contains(&b.id))
        .collect();

    let snapshot_created = maybe_create_prewrite_snapshot_in_tx(
        &tx,
        &page,
        &remaining_blocks,
        source,
        snapshot_note,
        None,
        advanced,
        now,
    )?;

    tx.execute(
        "DELETE FROM blocks WHERE id = ?1 AND page_id = ?2",
        params![block_id, &page.id],
    )?;

    let new_version = page.version + 1;
    tx.execute(
        "UPDATE pages SET version = ?1, updated_at = ?2 WHERE id = ?3",
        params![new_version, now, &page.id],
    )?;
    reindex_page_fts(&tx, &page.id)?;
    tx.commit()?;

    Ok(BlockMutationResult {
        page_id: page.id,
        new_version,
        block: None,
        snapshot_created,
    })
}
