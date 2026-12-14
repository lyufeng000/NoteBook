use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::Path;

use serde_json::Value;
use walkdir::WalkDir;
use zip::ZipArchive;

use crate::error::{CoreError, CoreResult};
use crate::io::markdown::parse_markdown_to_blocks;
use crate::io::{
    infer_mime_from_path, percent_decode_path, read_file_limited, strip_notion_hex_id,
    ImportOptions, ImportResult, ImportRollback, MAX_LOCAL_IMPORT_FILE_BYTES,
    MAX_LOCAL_IMPORT_TOTAL_BYTES,
};
use crate::models::{
    BlockUpsertInput, CreateGroupInput, CreatePageInput, SavePageBlocksInput, SnapshotSource,
};
use crate::NotebookStore;

/// Maximum number of entries (files + folders, including nested archives) accepted in a Notion ZIP import.
pub const MAX_NOTION_ZIP_ENTRIES: usize = 10_000;
/// Maximum uncompressed size of a single ZIP entry.
pub const MAX_NOTION_ZIP_ENTRY_BYTES: u64 = 64 * 1024 * 1024;
/// Maximum cumulative uncompressed bytes read from a ZIP import (including nested archives).
pub const MAX_NOTION_ZIP_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
/// Maximum nested Notion part-zip depth (deeper archives are skipped with a warning).
pub const MAX_NOTION_ZIP_NESTED_DEPTH: u8 = 3;
/// Maximum compressed `.zip` source size accepted for import.
pub const MAX_NOTION_ZIP_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;

struct PendingAsset {
    bytes: Vec<u8>,
    mime: &'static str,
    filename: Option<String>,
}

struct PreparedNotionPage {
    md_path: String,
    base_dir: String,
    blocks: Vec<BlockUpsertInput>,
}

/// Import a Notion export (`.zip` archive, including nested Notion part zips, OR an extracted folder).
///
/// - Strips trailing 32-hex Notion UUIDs from page/folder names
/// - Restores parent-child page hierarchy (`Page <id>.md` <-> `Page <id>/...`)
/// - Parses `<details><summary>` toggles & H1–H4 toggle headings, `<aside>` / `> [!callout]`,
///   KaTeX formulas, GFM tables with inline formulas, and fenced code blocks
/// - Packs local images/attachments into `asset_blobs` (SHA-256 deduplicated)
/// - Rewrites internal `.md` links to `subpage_link` blocks & `nb-page://<page_id>` inline links
pub fn import_notion(
    store: &mut NotebookStore,
    source_path: &Path,
    opts: &ImportOptions,
) -> CoreResult<ImportResult> {
    if !source_path.exists() {
        return Err(CoreError::Validation(format!(
            "Notion import source does not exist: {}",
            source_path.display()
        )));
    }

    let mut warnings = Vec::new();
    let mut files: BTreeMap<String, Vec<u8>> = BTreeMap::new();

    if source_path.is_file() {
        let ext = source_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase());
        if ext.as_deref() != Some("zip") {
            return Err(CoreError::Validation(format!(
                "Notion import file must be a .zip archive or extracted directory: {}",
                source_path.display()
            )));
        }
        let archive_len = fs::metadata(source_path)?.len();
        if archive_len > MAX_NOTION_ZIP_ARCHIVE_BYTES {
            return Err(CoreError::Validation(format!(
                "ZIP import limit exceeded: archive size {archive_len} bytes exceeds limit {MAX_NOTION_ZIP_ARCHIVE_BYTES} bytes"
            )));
        }
        let raw_bytes = fs::read(source_path)?;
        unpack_zip_bytes(&raw_bytes, "", &mut files, &mut warnings, 0)?;
    } else {
        let mut total_dir_bytes = 0_u64;
        for entry in WalkDir::new(source_path).into_iter().filter_map(Result::ok) {
            if !entry.file_type().is_file() {
                continue;
            }
            let rel = match entry.path().strip_prefix(source_path) {
                Ok(r) => normalize_rel_path(&r.to_string_lossy()),
                Err(_) => continue,
            };
            if should_skip_entry(&rel) {
                continue;
            }
            let meta = fs::metadata(entry.path())?;
            if meta.len() > MAX_LOCAL_IMPORT_FILE_BYTES {
                return Err(CoreError::Validation(format!(
                    "Notion import source file exceeds size limit ({} bytes > {} bytes): {}",
                    meta.len(),
                    MAX_LOCAL_IMPORT_FILE_BYTES,
                    entry.path().display()
                )));
            }
            total_dir_bytes = total_dir_bytes.saturating_add(meta.len());
            if total_dir_bytes > MAX_LOCAL_IMPORT_TOTAL_BYTES {
                return Err(CoreError::Validation(format!(
                    "Notion import source directory exceeds total size limit ({} bytes)",
                    MAX_LOCAL_IMPORT_TOTAL_BYTES
                )));
            }
            let data = read_file_limited(entry.path(), MAX_LOCAL_IMPORT_FILE_BYTES)?;
            files.insert(rel, data);
        }
    }

    // Strip a single redundant outer wrapper directory if every file shares the same first segment
    // AND there is no sibling `.md` matching that outer directory name.
    strip_single_wrapper_dir(&mut files);

    // Separate Markdown pages and binary assets.
    let mut md_paths: Vec<String> = Vec::new();
    let mut asset_files: HashMap<String, String> = HashMap::new(); // lowercase path -> canonical key
    let mut asset_by_basename: HashMap<String, String> = HashMap::new();

    for path in files.keys() {
        if path.to_ascii_lowercase().ends_with(".md") {
            md_paths.push(path.clone());
        } else {
            asset_files.insert(path.to_ascii_lowercase(), path.clone());
            if let Some(base) = path.rsplit('/').next() {
                asset_by_basename
                    .entry(base.to_ascii_lowercase())
                    .or_insert_with(|| path.clone());
            }
        }
    }

    if md_paths.is_empty() {
        return Err(CoreError::Validation(
            "No Markdown (.md) pages found in Notion export".into(),
        ));
    }

    // Build folder-key -> md_path index so `A/B <id>.md` matches child directory `A/B <id>/...`.
    let mut folder_key_to_md: HashMap<String, String> = HashMap::new();
    for md in &md_paths {
        let stem_path = strip_md_ext(md);
        folder_key_to_md.insert(stem_path.to_string(), md.clone());
        // Also index stripped-hex version of the stem path for links/folders without hex ID.
        let cleaned = clean_notion_path(stem_path);
        folder_key_to_md
            .entry(cleaned)
            .or_insert_with(|| md.clone());
    }

    // Collect every virtual folder that has no matching `.md` page so we create container pages for them.
    let mut synthetic_dirs: BTreeSet<String> = BTreeSet::new();
    for md in &md_paths {
        let mut cur_dir = parent_dir(md);
        while !cur_dir.is_empty() {
            if !folder_key_to_md.contains_key(cur_dir)
                && !folder_key_to_md.contains_key(&clean_notion_path(cur_dir))
            {
                synthetic_dirs.insert(cur_dir.to_string());
            }
            cur_dir = parent_dir(cur_dir);
        }
    }

    // Build unified node list sorted by path depth (parents always created before children).
    #[derive(Clone)]
    struct NotionNode {
        key: String, // either md path or synthetic dir path
        title: String,
        parent_dir_key: String,
        md_path: Option<String>,
        depth: usize,
    }

    let mut nodes: Vec<NotionNode> = Vec::new();
    for dir in &synthetic_dirs {
        let seg = dir.rsplit('/').next().unwrap_or(dir);
        nodes.push(NotionNode {
            key: dir.clone(),
            title: strip_notion_hex_id(seg),
            parent_dir_key: parent_dir(dir).to_string(),
            md_path: None,
            depth: dir.matches('/').count(),
        });
    }
    for md in &md_paths {
        let stem = strip_md_ext(md);
        let file_stem = stem.rsplit('/').next().unwrap_or(stem);
        nodes.push(NotionNode {
            key: stem.to_string(),
            title: strip_notion_hex_id(file_stem),
            parent_dir_key: parent_dir(md).to_string(),
            md_path: Some(md.clone()),
            depth: md.matches('/').count(),
        });
    }
    nodes.sort_by(|a, b| a.depth.cmp(&b.depth).then_with(|| a.key.cmp(&b.key)));

    // Pre-parse every Markdown note and resolve referenced attachments purely in memory before
    // creating any group/page/asset rows. This guarantees parsing failures cannot leave partial imports.
    let mut pending_assets: HashMap<String, PendingAsset> = HashMap::new();
    let mut prepared_pages: Vec<PreparedNotionPage> = Vec::new();
    for node in &nodes {
        let Some(ref md_path) = node.md_path else {
            continue;
        };
        let Some(raw_bytes) = files.get(md_path) else {
            continue;
        };
        let md_text = String::from_utf8_lossy(raw_bytes);
        let base_dir = parent_dir(md_path).to_string();
        let mut resolver = |raw_href: &str| -> Option<String> {
            let no_frag = raw_href.split('#').next().unwrap_or(raw_href);
            let decoded = percent_decode_path(no_frag);
            let cleaned_ref = decoded.trim();
            let candidate_rel = resolve_relative_posix(&base_dir, cleaned_ref);
            let file_key = asset_files
                .get(&candidate_rel.to_ascii_lowercase())
                .or_else(|| asset_files.get(&cleaned_ref.to_ascii_lowercase()))
                .or_else(|| {
                    cleaned_ref
                        .rsplit('/')
                        .next()
                        .and_then(|b| asset_by_basename.get(&b.to_ascii_lowercase()))
                })?;
            let bytes = files.get(file_key)?;
            let path_obj = Path::new(file_key);
            let hash = crate::repo::assets::sha256_hex(bytes);
            pending_assets
                .entry(hash.clone())
                .or_insert_with(|| PendingAsset {
                    bytes: bytes.clone(),
                    mime: infer_mime_from_path(path_obj),
                    filename: path_obj
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(String::from),
                });
            Some(hash)
        };
        let parsed = parse_markdown_to_blocks(&md_text, &mut resolver);
        prepared_pages.push(PreparedNotionPage {
            md_path: md_path.clone(),
            base_dir,
            blocks: parsed.blocks,
        });
    }

    let mut rollback = ImportRollback::default();
    let write_result: CoreResult<ImportResult> = (|| {
        let (target_group_id, root_parent_id, created_group_id) = resolve_import_target_tracked(
            store,
            opts,
            opts.group_name.as_deref().unwrap_or("Notion 导入"),
        )?;
        if let Some(gid) = created_group_id {
            rollback.record_group(&gid);
        }

        // Pass 1: Create all pages in depth order.
        let mut key_to_page: HashMap<String, (String, String)> = HashMap::new(); // stem_or_dir -> (page_id, title)
        let mut md_to_page: HashMap<String, (String, String)> = HashMap::new(); // exact md path -> (page_id, title)
        let mut title_to_page: HashMap<String, (String, String)> = HashMap::new();
        let mut root_page_ids: Vec<String> = Vec::new();
        let mut imported_pages = 0_usize;

        for node in &nodes {
            let parent_page_id = if node.parent_dir_key.is_empty() {
                root_parent_id.clone()
            } else {
                key_to_page
                    .get(&node.parent_dir_key)
                    .or_else(|| key_to_page.get(&clean_notion_path(&node.parent_dir_key)))
                    .map(|(id, _)| id.clone())
                    .or_else(|| root_parent_id.clone())
            };

            let title = if node.title.trim().is_empty() {
                "Untitled".to_string()
            } else {
                node.title.clone()
            };

            let page = store.create_page(CreatePageInput {
                name: title.clone(),
                group_id: target_group_id.clone(),
                parent_id: parent_page_id.clone(),
                sort_order: None,
                icon: None,
                full_width: Some(store.config().appearance.default_full_width),
            })?;
            rollback.record_page(&page.id);
            imported_pages += 1;
            if parent_page_id == root_parent_id {
                root_page_ids.push(page.id.clone());
            }

            key_to_page.insert(node.key.clone(), (page.id.clone(), page.name.clone()));
            key_to_page
                .entry(clean_notion_path(&node.key))
                .or_insert_with(|| (page.id.clone(), page.name.clone()));
            if let Some(ref md) = node.md_path {
                md_to_page.insert(md.clone(), (page.id.clone(), page.name.clone()));
                md_to_page
                    .entry(md.to_ascii_lowercase())
                    .or_insert_with(|| (page.id.clone(), page.name.clone()));
            }
            title_to_page
                .entry(page.name.to_ascii_lowercase())
                .or_insert_with(|| (page.id.clone(), page.name.clone()));
        }

        // Import referenced assets (deduplicated) now that all pages exist.
        let mut imported_asset_hashes: HashSet<String> = HashSet::new();
        let mut sorted_asset_hashes: Vec<String> = pending_assets.keys().cloned().collect();
        sorted_asset_hashes.sort();
        for hash in sorted_asset_hashes {
            if let Some(asset) = pending_assets.get(&hash) {
                rollback.put_asset(store, &asset.bytes, asset.mime, asset.filename.as_deref())?;
                imported_asset_hashes.insert(hash);
            }
        }

        // Pass 2: Rewrite internal `.md` links in the already-parsed blocks and save them.
        let mut imported_blocks = 0_usize;

        for prepared in &mut prepared_pages {
            let Some((page_id, _)) = md_to_page.get(&prepared.md_path).cloned() else {
                continue;
            };
            // Rewrite internal Notion `.md` links and wikilinks into real page IDs.
            rewrite_internal_links(
                &mut prepared.blocks,
                &prepared.base_dir,
                &md_to_page,
                &key_to_page,
                &title_to_page,
            );

            let page = store.get_page(&page_id)?;
            let saved = store.save_page_blocks(SavePageBlocksInput {
                page_id: page.id,
                expected_version: page.version,
                blocks: std::mem::take(&mut prepared.blocks),
                source: SnapshotSource::Auto,
                snapshot_note: Some("Notion import".to_string()),
                force_snapshot: Some(false),
            })?;
            imported_blocks += saved.saved_count;
        }

        let _ = &mut rollback;
        Ok(ImportResult {
            format: "notion".to_string(),
            group_id: target_group_id,
            imported_pages,
            imported_blocks,
            imported_assets: imported_asset_hashes.len(),
            root_page_ids,
            warnings,
        })
    })();
    match write_result {
        Ok(result) => Ok(result),
        Err(err) => {
            rollback.cleanup(store);
            Err(err)
        }
    }
}

#[allow(dead_code)]
pub(crate) fn resolve_import_target(
    store: &mut NotebookStore,
    opts: &ImportOptions,
    default_group_name: &str,
) -> CoreResult<(String, Option<String>)> {
    let (gid, parent, _) = resolve_import_target_tracked(store, opts, default_group_name)?;
    Ok((gid, parent))
}

/// Resolve the destination group/parent, also returning a newly-created group id (for rollback).
pub(crate) fn resolve_import_target_tracked(
    store: &mut NotebookStore,
    opts: &ImportOptions,
    default_group_name: &str,
) -> CoreResult<(String, Option<String>, Option<String>)> {
    if let Some(ref parent_ident) = opts.target_parent_page_id {
        let trimmed = parent_ident.trim();
        if !trimmed.is_empty() {
            let parent = store.resolve_page(trimmed)?;
            if let Some(ref gid) = opts.target_group_id {
                if !gid.trim().is_empty() && gid.trim() != parent.group_id {
                    return Err(CoreError::Validation(
                        "target_parent_page_id does not belong to target_group_id".into(),
                    ));
                }
            }
            return Ok((parent.group_id, Some(parent.id), None));
        }
    }

    if let Some(ref gid) = opts.target_group_id {
        let trimmed = gid.trim();
        if !trimmed.is_empty() {
            let group = store.get_group(trimmed)?;
            if group.deleted_at.is_some() {
                return Err(CoreError::Validation(
                    "Cannot import into a trashed group".into(),
                ));
            }
            return Ok((group.id, None, None));
        }
    }

    let group_name = opts
        .group_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_group_name);
    let created = store.create_group(CreateGroupInput {
        name: group_name.to_string(),
        sort_order: None,
    })?;
    Ok((created.id.clone(), None, Some(created.id)))
}

struct ZipBudget {
    entries: usize,
    total_bytes: u64,
}

impl ZipBudget {
    fn count_entries(&mut self, count: usize) -> CoreResult<()> {
        self.entries = self.entries.saturating_add(count);
        if self.entries > MAX_NOTION_ZIP_ENTRIES {
            return Err(CoreError::Validation(format!(
                "ZIP import limit exceeded: entry count exceeds limit of {MAX_NOTION_ZIP_ENTRIES} entries"
            )));
        }
        Ok(())
    }

    fn account_bytes(&mut self, count: u64) -> CoreResult<()> {
        self.total_bytes = self.total_bytes.saturating_add(count);
        if self.total_bytes > MAX_NOTION_ZIP_TOTAL_BYTES {
            return Err(CoreError::Validation(format!(
                "ZIP import limit exceeded: decompressed total exceeds limit of {MAX_NOTION_ZIP_TOTAL_BYTES} bytes"
            )));
        }
        Ok(())
    }
}

fn unpack_zip_bytes(
    bytes: &[u8],
    prefix: &str,
    out: &mut BTreeMap<String, Vec<u8>>,
    warnings: &mut Vec<String>,
    depth: u8,
) -> CoreResult<()> {
    let mut budget = ZipBudget {
        entries: 0,
        total_bytes: 0,
    };
    unpack_zip_bytes_with_budget(bytes, prefix, out, warnings, depth, &mut budget)
}

fn unpack_zip_bytes_with_budget(
    bytes: &[u8],
    prefix: &str,
    out: &mut BTreeMap<String, Vec<u8>>,
    warnings: &mut Vec<String>,
    depth: u8,
    budget: &mut ZipBudget,
) -> CoreResult<()> {
    if depth > MAX_NOTION_ZIP_NESTED_DEPTH {
        warnings.push(format!(
            "Skipped nested zip deeper than {MAX_NOTION_ZIP_NESTED_DEPTH} levels"
        ));
        return Ok(());
    }
    let reader = Cursor::new(bytes);
    let mut archive = ZipArchive::new(reader)
        .map_err(|e| CoreError::Validation(format!("Invalid ZIP archive: {e}")))?;
    budget.count_entries(archive.len())?;

    for idx in 0..archive.len() {
        let mut entry = archive
            .by_index(idx)
            .map_err(|e| CoreError::Validation(format!("Failed reading ZIP entry: {e}")))?;
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry.name().to_string();
        let norm = normalize_rel_path(&raw_name);
        if norm.is_empty() || should_skip_entry(&norm) {
            continue;
        }
        if entry.size() > MAX_NOTION_ZIP_ENTRY_BYTES {
            return Err(CoreError::Validation(format!(
                "ZIP import limit exceeded: entry '{norm}' declares {} bytes (limit {MAX_NOTION_ZIP_ENTRY_BYTES} bytes)",
                entry.size()
            )));
        }
        // Never rely on the ZIP header size: read at most the remaining allowance + 1 byte.
        let remaining_total = MAX_NOTION_ZIP_TOTAL_BYTES.saturating_sub(budget.total_bytes);
        let read_ceiling = MAX_NOTION_ZIP_ENTRY_BYTES.min(remaining_total);
        let mut buf = Vec::new();
        (&mut entry)
            .take(read_ceiling.saturating_add(1))
            .read_to_end(&mut buf)?;
        let read_len = buf.len() as u64;
        if read_len > MAX_NOTION_ZIP_ENTRY_BYTES {
            return Err(CoreError::Validation(format!(
                "ZIP import limit exceeded: entry '{norm}' exceeds per-entry limit of {MAX_NOTION_ZIP_ENTRY_BYTES} bytes"
            )));
        }
        if budget.total_bytes.saturating_add(read_len) > MAX_NOTION_ZIP_TOTAL_BYTES {
            return Err(CoreError::Validation(format!(
                "ZIP import limit exceeded: decompressed total exceeds limit of {MAX_NOTION_ZIP_TOTAL_BYTES} bytes"
            )));
        }
        budget.account_bytes(read_len)?;

        // Notion sometimes wraps exports in nested `Export-Part-1.zip`.
        if norm.to_ascii_lowercase().ends_with(".zip") {
            let sub_prefix = if prefix.is_empty() {
                String::new()
            } else {
                prefix.to_string()
            };
            if let Err(err) =
                unpack_zip_bytes_with_budget(&buf, &sub_prefix, out, warnings, depth + 1, budget)
            {
                if matches!(&err, CoreError::Validation(msg) if msg.contains("ZIP import limit exceeded"))
                {
                    return Err(err);
                }
                warnings.push(format!("Skipped unreadable nested zip '{norm}': {err}"));
            }
            continue;
        }

        let full = if prefix.is_empty() {
            norm
        } else {
            format!("{prefix}/{norm}")
        };
        out.insert(full, buf);
    }
    Ok(())
}

fn should_skip_entry(rel: &str) -> bool {
    rel.split('/').any(|seg| {
        seg.is_empty()
            || seg == "__MACOSX"
            || seg == ".git"
            || seg == ".obsidian"
            || seg == ".DS_Store"
            || seg == "Thumbs.db"
    })
}

fn normalize_rel_path(raw: &str) -> String {
    let replaced = raw.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                // Reject path traversal escaping root cleanly by collapsing or skipping.
                if parts.pop().is_none() {
                    return String::new();
                }
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn strip_single_wrapper_dir(files: &mut BTreeMap<String, Vec<u8>>) {
    let first_segments: HashSet<String> = files
        .keys()
        .filter_map(|k| k.split('/').next().map(String::from))
        .collect();
    if first_segments.len() != 1 {
        return;
    }
    let only = first_segments.into_iter().next().unwrap();
    // Only strip if ALL files actually reside inside `<only>/...` (none at root).
    let prefix = format!("{only}/");
    if !files.keys().all(|k| k.starts_with(&prefix)) {
        return;
    }
    let old = std::mem::take(files);
    for (k, v) in old {
        if let Some(stripped) = k.strip_prefix(&prefix) {
            files.insert(stripped.to_string(), v);
        }
    }
}

fn strip_md_ext(path: &str) -> &str {
    let bytes = path.as_bytes();
    if bytes.len() >= 3
        && bytes[bytes.len() - 3] == b'.'
        && bytes[bytes.len() - 2].eq_ignore_ascii_case(&b'm')
        && bytes[bytes.len() - 1].eq_ignore_ascii_case(&b'd')
    {
        // Last three bytes are ASCII, therefore this is guaranteed to be a UTF-8 char boundary.
        &path[..path.len() - 3]
    } else {
        path
    }
}

fn parent_dir(path: &str) -> &str {
    match path.rfind('/') {
        Some(idx) => &path[..idx],
        None => "",
    }
}

fn clean_notion_path(path: &str) -> String {
    path.split('/')
        .map(strip_notion_hex_id)
        .collect::<Vec<_>>()
        .join("/")
}

pub(crate) fn resolve_relative_posix(base_dir: &str, rel: &str) -> String {
    let mut parts: Vec<String> = if rel.starts_with('/') {
        Vec::new()
    } else {
        base_dir
            .split('/')
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect()
    };
    for seg in rel.replace('\\', "/").split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other.to_string()),
        }
    }
    parts.join("/")
}

pub(crate) fn rewrite_internal_links(
    blocks: &mut [BlockUpsertInput],
    base_dir: &str,
    md_to_page: &HashMap<String, (String, String)>,
    key_to_page: &HashMap<String, (String, String)>,
    title_to_page: &HashMap<String, (String, String)>,
) {
    let lookup_target = |raw_target: &str| -> Option<(String, String)> {
        let no_frag_raw = raw_target.split('#').next().unwrap_or(raw_target);
        let decoded = percent_decode_path(no_frag_raw);
        let no_frag = decoded.trim();
        if no_frag.is_empty() {
            return None;
        }
        let resolved_rel = resolve_relative_posix(base_dir, no_frag);
        let stem_rel = strip_md_ext(&resolved_rel);
        let cleaned_rel = clean_notion_path(stem_rel);
        let stem_only = strip_md_ext(no_frag);
        let cleaned_leaf = strip_notion_hex_id(stem_only.rsplit('/').next().unwrap_or(stem_only));

        md_to_page
            .get(&resolved_rel)
            .or_else(|| md_to_page.get(&resolved_rel.to_ascii_lowercase()))
            .or_else(|| key_to_page.get(stem_rel))
            .or_else(|| key_to_page.get(&cleaned_rel))
            .or_else(|| key_to_page.get(stem_only))
            .or_else(|| key_to_page.get(&clean_notion_path(stem_only)))
            .or_else(|| title_to_page.get(&cleaned_leaf.to_ascii_lowercase()))
            .cloned()
    };

    for block in blocks.iter_mut() {
        // Rewrite standalone `subpage_link` blocks created from `.md` or `[[wikilink]]` lines.
        if block.block_type == "subpage_link" {
            if let Ok(mut props) = serde_json::from_str::<Value>(&block.props_json) {
                if let Some(obj) = props.as_object_mut() {
                    let pending = obj
                        .remove("pending_mdlink")
                        .or_else(|| obj.remove("pending_wikilink"))
                        .and_then(|v| v.as_str().map(String::from));
                    if let Some(target) = pending {
                        if let Some((pid, pname)) = lookup_target(&target) {
                            obj.insert("target_page_id".to_string(), Value::String(pid));
                            if !obj.contains_key("target_page_name") {
                                obj.insert("target_page_name".to_string(), Value::String(pname));
                            }
                        }
                    }
                    block.props_json = props.to_string();
                }
            }
        }

        // Rewrite inline `nb-mdlink://` and `nb-wikilink://` marks inside `content_json`.
        if block.content_json.contains("nb-mdlink://")
            || block.content_json.contains("nb-wikilink://")
        {
            if let Ok(mut val) = serde_json::from_str::<Value>(&block.content_json) {
                rewrite_links_in_json(&mut val, &lookup_target);
                block.content_json = val.to_string();
            }
        }
    }
}

fn rewrite_links_in_json(val: &mut Value, lookup: &dyn Fn(&str) -> Option<(String, String)>) {
    match val {
        Value::Array(arr) => {
            for item in arr {
                rewrite_links_in_json(item, lookup);
            }
        }
        Value::Object(map) => {
            if let Some(Value::String(href)) = map.get_mut("href") {
                if let Some(raw) = href
                    .strip_prefix("nb-mdlink://")
                    .or_else(|| href.strip_prefix("nb-wikilink://"))
                {
                    if let Some((pid, _)) = lookup(raw) {
                        *href = format!("nb-page://{pid}");
                    }
                }
            }
            for (_, v) in map.iter_mut() {
                rewrite_links_in_json(v, lookup);
            }
        }
        _ => {}
    }
}
