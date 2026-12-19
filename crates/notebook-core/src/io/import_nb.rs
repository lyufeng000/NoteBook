use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use serde_json::Value;

use crate::db::ReadTransactionGuard;
use crate::error::{CoreError, CoreResult};
use crate::id::new_block_id;
use crate::io::{ImportOptions, ImportResult, ImportRollback};
use crate::models::{
    AssetBlob, Block, BlockUpsertInput, CreateGroupInput, CreatePageInput, Group, Page,
    SavePageBlocksInput, SnapshotSource,
};
use crate::repo::extract_sha256_hashes;
use crate::NotebookStore;

struct SourceNbSnapshot {
    groups: Vec<Group>,
    pages: Vec<Page>,
    blocks_by_page: HashMap<String, Vec<Block>>,
    assets: Vec<AssetBlob>,
}

/// Merge an external NoteBook `.nb` single-file database into the current notebook.
///
/// - Safely remaps every `group_id`, `page_id`, and `block_id` so repeated or conflicting imports never collide
/// - Rewrites all internal page references (`target_page_id`, `targetPageId`, `nb-page://<old_id>`)
///   inside `props_json` and `content_json` to the remapped page IDs
/// - Deduplicates and imports all referenced `asset_blobs` (SHA-256)
pub fn import_notebook_file(
    store: &mut NotebookStore,
    src_nb: &Path,
    opts: &ImportOptions,
) -> CoreResult<ImportResult> {
    if !src_nb.exists() || !src_nb.is_file() {
        return Err(CoreError::Validation(format!(
            "Source .nb file does not exist: {}",
            src_nb.display()
        )));
    }
    if let Some(current) = store.db().path() {
        if let (Ok(c1), Ok(c2)) = (fs::canonicalize(current), fs::canonicalize(src_nb)) {
            if c1 == c2 {
                return Err(CoreError::Validation(
                    "Cannot import the currently open notebook into itself".into(),
                ));
            }
        }
    }

    // Strictly read-only: never creates/migrates the source or switches it to WAL.
    // Read all groups, pages, blocks, and referenced assets under a single read transaction
    // so the imported snapshot is internally consistent even if the source is live.
    let SourceNbSnapshot {
        groups: src_groups,
        pages: src_pages,
        blocks_by_page: src_blocks_by_page,
        assets: src_assets,
    } = {
        let src = NotebookStore::open_file_read_only(src_nb)?;
        let _read_tx = ReadTransactionGuard::begin(src.db().conn())?;

        let groups = src.list_groups(false)?;
        let pages = src.list_pages(false)?;
        if pages.is_empty() {
            return Err(CoreError::Validation(
                "Source .nb file contains no active pages to import".into(),
            ));
        }

        let mut blocks_map: HashMap<String, Vec<Block>> = HashMap::with_capacity(pages.len());
        let mut referenced_hashes: HashSet<String> = HashSet::new();
        for p in &pages {
            if let Some(ref icon) = p.icon {
                extract_sha256_hashes(icon, &mut referenced_hashes);
            }
            let blocks = src.get_page_blocks(&p.id)?;
            for b in &blocks {
                extract_sha256_hashes(&b.props_json, &mut referenced_hashes);
                extract_sha256_hashes(&b.content_json, &mut referenced_hashes);
            }
            blocks_map.insert(p.id.clone(), blocks);
        }

        let mut sorted_hashes: Vec<String> = referenced_hashes.into_iter().collect();
        sorted_hashes.sort();
        let mut blobs = Vec::with_capacity(sorted_hashes.len());
        for hash in sorted_hashes {
            if let Ok(blob) = src.get_asset(&hash) {
                blobs.push(blob);
            }
        }
        SourceNbSnapshot {
            groups,
            pages,
            blocks_by_page: blocks_map,
            assets: blobs,
        }
    };

    // Resolve destination group & optional parent page.
    let explicit_parent: Option<(String, String)> = match opts.target_parent_page_id.as_deref() {
        Some(ident) if !ident.trim().is_empty() => {
            let parent = store.resolve_page(ident.trim())?;
            if let Some(ref gid) = opts.target_group_id {
                if !gid.trim().is_empty() && gid.trim() != parent.group_id {
                    return Err(CoreError::Validation(
                        "target_parent_page_id does not belong to target_group_id".into(),
                    ));
                }
            }
            Some((parent.group_id, parent.id))
        }
        _ => None,
    };

    let explicit_group_id: Option<String> = if let Some((ref gid, _)) = explicit_parent {
        Some(gid.clone())
    } else if let Some(ref gid) = opts.target_group_id {
        let trimmed = gid.trim();
        if !trimmed.is_empty() {
            let g = store.get_group(trimmed)?;
            if g.deleted_at.is_some() {
                return Err(CoreError::Validation(
                    "Cannot import into a trashed group".into(),
                ));
            }
            Some(g.id)
        } else {
            None
        }
    } else {
        None
    };

    let active_src_group_ids: HashSet<String> =
        src_pages.iter().map(|p| p.group_id.clone()).collect();
    let non_empty_src_groups: Vec<Group> = src_groups
        .into_iter()
        .filter(|g| active_src_group_ids.contains(&g.id))
        .collect();

    // Topologically order source pages (parents before children) before mutating target DB.
    let mut remaining: HashMap<String, Page> =
        src_pages.into_iter().map(|p| (p.id.clone(), p)).collect();
    let all_src_ids: HashSet<String> = remaining.keys().cloned().collect();
    let mut ordered_pages: Vec<Page> = Vec::with_capacity(remaining.len());
    let mut placed: HashSet<String> = HashSet::new();

    while !remaining.is_empty() {
        let mut ready: Vec<Page> = remaining
            .values()
            .filter(|p| match &p.parent_id {
                None => true,
                Some(pid) => !all_src_ids.contains(pid) || placed.contains(pid),
            })
            .cloned()
            .collect();
        if ready.is_empty() {
            ready = remaining.values().cloned().collect();
            for p in &mut ready {
                p.parent_id = None;
            }
        }
        ready.sort_by(|a, b| {
            a.sort_order
                .partial_cmp(&b.sort_order)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.id.cmp(&b.id))
        });
        for p in ready {
            remaining.remove(&p.id);
            placed.insert(p.id.clone());
            ordered_pages.push(p);
        }
    }

    let mut rollback = ImportRollback::default();
    let write_result: CoreResult<ImportResult> = (|| {
        // Map each source group_id -> destination group_id.
        let mut group_id_map: HashMap<String, String> = HashMap::new();
        let mut primary_group_id = String::new();

        if let Some(ref target_gid) = explicit_group_id {
            primary_group_id = target_gid.clone();
            for g in &non_empty_src_groups {
                group_id_map.insert(g.id.clone(), target_gid.clone());
            }
        } else if let Some(custom_name) = opts
            .group_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let created = store.create_group(CreateGroupInput {
                name: custom_name.to_string(),
                sort_order: None,
            })?;
            rollback.record_group(&created.id);
            primary_group_id = created.id.clone();
            for g in &non_empty_src_groups {
                group_id_map.insert(g.id.clone(), created.id.clone());
            }
        } else {
            for g in &non_empty_src_groups {
                let created = store.create_group(CreateGroupInput {
                    name: g.name.clone(),
                    sort_order: None,
                })?;
                rollback.record_group(&created.id);
                if primary_group_id.is_empty() {
                    primary_group_id = created.id.clone();
                }
                group_id_map.insert(g.id.clone(), created.id);
            }
        }

        // Pass 1: Create all pages with fresh IDs and build `old_page_id -> new_page_id` map.
        let mut page_id_map: HashMap<String, String> = HashMap::new();
        let mut root_page_ids: Vec<String> = Vec::new();
        let root_parent_id = explicit_parent.as_ref().map(|(_, pid)| pid.clone());

        for src_page in &ordered_pages {
            let dest_group_id = group_id_map
                .get(&src_page.group_id)
                .cloned()
                .unwrap_or_else(|| primary_group_id.clone());
            let dest_parent_id = match &src_page.parent_id {
                Some(old_pid) => page_id_map
                    .get(old_pid)
                    .cloned()
                    .or_else(|| root_parent_id.clone()),
                None => root_parent_id.clone(),
            };

            let created = store.create_page(CreatePageInput {
                name: src_page.name.clone(),
                group_id: dest_group_id,
                parent_id: dest_parent_id.clone(),
                sort_order: None,
                icon: src_page.icon.clone(),
                full_width: Some(src_page.full_width),
            })?;
            rollback.record_page(&created.id);
            if dest_parent_id == root_parent_id {
                root_page_ids.push(created.id.clone());
            }
            page_id_map.insert(src_page.id.clone(), created.id);
        }

        // Pass 2: Deduplicate and merge all referenced assets from source `.nb` BEFORE saving
        // blocks so every image block's `asset_hash` passes reference integrity checks.
        let mut imported_assets = 0_usize;
        for blob in &src_assets {
            let fname = if blob.meta.filename.is_empty() {
                None
            } else {
                Some(blob.meta.filename.as_str())
            };
            let _ = rollback.put_asset(store, &blob.data, &blob.meta.mime, fname)?;
            imported_assets += 1;
        }

        // Pass 3: Remap all blocks (fresh block IDs + rewritten internal page links) & save them.
        let mut imported_blocks = 0_usize;

        for src_page in &ordered_pages {
            let Some(new_page_id) = page_id_map.get(&src_page.id) else {
                continue;
            };
            let Some(src_blocks) = src_blocks_by_page.get(&src_page.id) else {
                continue;
            };
            if src_blocks.is_empty() {
                continue;
            }

            // Assign fresh block IDs for this page.
            let mut block_id_map: HashMap<String, String> =
                HashMap::with_capacity(src_blocks.len());
            for b in src_blocks {
                block_id_map.insert(b.id.clone(), new_block_id());
            }

            let mut remapped_inputs: Vec<BlockUpsertInput> = Vec::with_capacity(src_blocks.len());
            for b in src_blocks {
                let new_id = block_id_map.get(&b.id).cloned();
                let new_parent = b
                    .parent_block_id
                    .as_ref()
                    .and_then(|pid| block_id_map.get(pid).cloned());
                let new_props = remap_page_refs_in_json(&b.props_json, &page_id_map);
                let new_content = remap_page_refs_in_json(&b.content_json, &page_id_map);

                remapped_inputs.push(BlockUpsertInput {
                    id: new_id,
                    parent_block_id: new_parent,
                    block_type: b.block_type.clone(),
                    sort_order: b.sort_order,
                    props_json: new_props,
                    content_json: new_content,
                    plain_text: if b.plain_text.is_empty() {
                        None
                    } else {
                        Some(b.plain_text.clone())
                    },
                });
            }

            let dest_page = store.get_page(new_page_id)?;
            let saved = store.save_page_blocks(SavePageBlocksInput {
                page_id: dest_page.id,
                expected_version: dest_page.version,
                blocks: remapped_inputs,
                source: SnapshotSource::Auto,
                snapshot_note: Some("External .nb import".to_string()),
                force_snapshot: Some(false),
            })?;
            imported_blocks += saved.saved_count;
        }

        Ok(ImportResult {
            format: "nb".to_string(),
            group_id: primary_group_id,
            imported_pages: ordered_pages.len(),
            imported_blocks,
            imported_assets,
            root_page_ids,
            warnings: Vec::new(),
        })
    })();

    match write_result {
        Ok(res) => Ok(res),
        Err(err) => {
            rollback.cleanup(store);
            Err(err)
        }
    }
}

fn remap_page_refs_in_json(raw: &str, page_id_map: &HashMap<String, String>) -> String {
    let Ok(mut val) = serde_json::from_str::<Value>(raw) else {
        return raw.to_string();
    };
    remap_value_recursive(&mut val, page_id_map);
    val.to_string()
}

fn remap_value_recursive(val: &mut Value, page_id_map: &HashMap<String, String>) {
    match val {
        Value::Array(arr) => {
            for item in arr {
                remap_value_recursive(item, page_id_map);
            }
        }
        Value::Object(map) => {
            for key in ["target_page_id", "targetPageId"] {
                if let Some(Value::String(old_id)) = map.get_mut(key) {
                    if let Some(new_id) = page_id_map.get(old_id.as_str()) {
                        *old_id = new_id.clone();
                    }
                }
            }
            if let Some(Value::String(href)) = map.get_mut("href") {
                if let Some(old_id) = href.strip_prefix("nb-page://") {
                    if let Some(new_id) = page_id_map.get(old_id) {
                        *href = format!("nb-page://{new_id}");
                    }
                }
            }
            for (_, v) in map.iter_mut() {
                remap_value_recursive(v, page_id_map);
            }
        }
        _ => {}
    }
}
