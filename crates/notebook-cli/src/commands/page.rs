use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use notebook_core::io::markdown::parse_markdown_to_blocks;
use notebook_core::io::{
    infer_mime_from_path, is_image_or_media_extension, percent_decode_path,
    MAX_LOCAL_IMPORT_FILE_BYTES,
};
use notebook_core::{
    db_sidecar_path, rewrite_markdown_links_against_store, sha256_hex, BlockUpsertInput, CoreError,
    CreateGroupInput, CreatePageInput, MovePageInput, PageBreadcrumbItem, SavePageBlocksInput,
    SnapshotSource, UpdateGroupInput, UpdatePageInput,
};
use serde::Serialize;

use crate::cli::{GroupAction, GroupCmd, PageAction, PageCmd, PageGetFormat};
use crate::commands::{
    compute_page_paths, open_store, open_store_existing, open_store_existing_writable,
    resolve_cli_paths, resolve_group, resolve_or_create_group_tracked,
};
use crate::error::{CliError, CliResult};
use crate::markdown::render_page_markdown;
use crate::output::{format_timestamp_ms, print_json, BlockView, PageSummaryView};

// ============================================================================
// `nb group ...`
// ============================================================================

pub fn run_group(
    cmd: &GroupCmd,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json: bool,
) -> CliResult<()> {
    let (mut store, _) = match &cmd.action {
        GroupAction::List => open_store_existing(db_override, base_dir)?,
        GroupAction::Create { .. } => open_store(db_override, base_dir)?,
        GroupAction::Update { .. } | GroupAction::Delete { .. } => {
            open_store_existing_writable(db_override, base_dir)?
        }
    };

    match &cmd.action {
        GroupAction::List => {
            let groups = store.list_groups(false)?;
            if json {
                print_json(&groups)?;
                return Ok(());
            }
            if groups.is_empty() {
                println!("(no groups)");
                return Ok(());
            }
            for g in &groups {
                println!("{}  {}", g.id, g.name);
            }
        }
        GroupAction::Create { name } => {
            let created = store.create_group(CreateGroupInput {
                name: name.clone(),
                sort_order: None,
            })?;
            if json {
                print_json(&created)?;
            } else {
                println!("Created group '{}' ({})", created.name, created.id);
            }
        }
        GroupAction::Update {
            target,
            name,
            collapsed,
        } => {
            if name.is_none() && collapsed.is_none() {
                return Err(CliError::Validation(
                    "Specify at least one of --name or --collapsed".into(),
                ));
            }
            let group = resolve_group(&store, target)?;
            let updated = store.update_group(
                &group.id,
                UpdateGroupInput {
                    name: name.clone(),
                    sort_order: None,
                    collapsed: *collapsed,
                },
            )?;
            if json {
                print_json(&updated)?;
            } else {
                println!("Updated group '{}' ({})", updated.name, updated.id);
            }
        }
        GroupAction::Delete { target } => {
            let group = resolve_group(&store, target)?;
            let res = store.soft_delete_group(&group.id)?;
            if json {
                print_json(&serde_json::json!({
                    "group_id": group.id,
                    "name": group.name,
                    "affected_groups": res.affected_groups,
                    "affected_pages": res.affected_pages,
                    "deleted_at": res.deleted_at,
                }))?;
            } else {
                println!(
                    "Moved group '{}' ({}) and {} page(s) to 30-day trash.",
                    group.name, group.id, res.affected_pages
                );
            }
        }
    }

    Ok(())
}

/// Resolve a Markdown-local attachment relative to the canonical Markdown parent directory.
/// Absolute paths, parent-directory traversal, and symlink escapes are rejected; unreadable
/// or missing targets return None so callers skip them.
fn resolve_local_attachment(canonical_base: &Path, relative_ref: &str) -> Option<PathBuf> {
    let relative = Path::new(relative_ref);
    if relative_ref.is_empty() || relative.is_absolute() {
        return None;
    }
    let mut has_normal_component = false;
    for component in relative.components() {
        match component {
            Component::Normal(_) => has_normal_component = true,
            Component::CurDir => {}
            Component::Prefix(_) | Component::RootDir | Component::ParentDir => return None,
        }
    }
    if !has_normal_component {
        return None;
    }
    let canonical_candidate = fs::canonicalize(canonical_base.join(relative)).ok()?;
    if !canonical_candidate.starts_with(canonical_base) || !canonical_candidate.is_file() {
        return None;
    }
    let ext = canonical_candidate.extension().and_then(|s| s.to_str())?;
    if !is_image_or_media_extension(ext) {
        return None;
    }
    let len = fs::metadata(&canonical_candidate).ok()?.len();
    if len > MAX_LOCAL_IMPORT_FILE_BYTES {
        return None;
    }
    Some(canonical_candidate)
}

struct PendingLocalAsset {
    bytes: Vec<u8>,
    mime: &'static str,
    filename: Option<String>,
}

struct PreparedCreateMarkdown {
    blocks: Vec<BlockUpsertInput>,
    pending_assets: HashMap<String, PendingLocalAsset>,
}

/// Pre-read and parse `--markdown-file` or `--markdown` (plus any local image attachments)
/// strictly BEFORE opening or creating the database or any group.
fn prepare_create_markdown(
    markdown_file: Option<&PathBuf>,
    markdown: Option<&String>,
) -> CliResult<Option<PreparedCreateMarkdown>> {
    match (markdown_file, markdown) {
        (Some(_), Some(_)) => Err(CliError::Validation(
            "--markdown and --markdown-file cannot be used together".into(),
        )),
        (Some(path), None) => {
            let meta = fs::metadata(path)?;
            if !meta.is_file() {
                return Err(CliError::Validation(format!(
                    "Markdown file path is not a regular file: {}",
                    path.display()
                )));
            }
            if meta.len() > MAX_LOCAL_IMPORT_FILE_BYTES {
                return Err(CliError::Validation(format!(
                    "Markdown file exceeds size limit ({} bytes > {} bytes): {}",
                    meta.len(),
                    MAX_LOCAL_IMPORT_FILE_BYTES,
                    path.display()
                )));
            }
            let parent = path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            let canonical_parent = fs::canonicalize(parent)?;
            let content = fs::read_to_string(path)?;

            let mut pending_assets: HashMap<String, PendingLocalAsset> = HashMap::new();
            let mut resolver = |asset_ref: &str| -> Option<String> {
                let trimmed = asset_ref.trim();
                if trimmed.is_empty()
                    || trimmed.starts_with("http://")
                    || trimmed.starts_with("https://")
                    || trimmed.starts_with("data:")
                    || trimmed.starts_with("nb-asset://")
                {
                    return None;
                }
                let clean_ref = trimmed
                    .split('#')
                    .next()
                    .unwrap_or(trimmed)
                    .split('?')
                    .next()
                    .unwrap_or(trimmed)
                    .trim();
                if clean_ref.is_empty() {
                    return None;
                }
                let decoded = percent_decode_path(clean_ref);
                let candidate = [decoded.as_str(), clean_ref]
                    .into_iter()
                    .find_map(|rel| resolve_local_attachment(&canonical_parent, rel))?;
                let bytes = {
                    let f = fs::File::open(&candidate).ok()?;
                    let mut buf = Vec::new();
                    f.take(MAX_LOCAL_IMPORT_FILE_BYTES + 1)
                        .read_to_end(&mut buf)
                        .ok()?;
                    if buf.len() as u64 > MAX_LOCAL_IMPORT_FILE_BYTES {
                        return None;
                    }
                    buf
                };
                let hash = sha256_hex(&bytes);
                let mime = infer_mime_from_path(&candidate);
                let filename = candidate
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(String::from);
                pending_assets
                    .entry(hash.clone())
                    .or_insert_with(|| PendingLocalAsset {
                        bytes,
                        mime,
                        filename,
                    });
                Some(hash)
            };
            let parsed = parse_markdown_to_blocks(&content, &mut resolver);
            Ok(Some(PreparedCreateMarkdown {
                blocks: parsed.blocks,
                pending_assets,
            }))
        }
        (None, Some(text)) => {
            let mut no_assets = |_: &str| None;
            let parsed = parse_markdown_to_blocks(text, &mut no_assets);
            Ok(Some(PreparedCreateMarkdown {
                blocks: parsed.blocks,
                pending_assets: HashMap::new(),
            }))
        }
        (None, None) => Ok(None),
    }
}

// ============================================================================
// `nb page ...`
// ============================================================================

#[derive(Debug, Serialize)]
struct PageGetJsonOutput {
    page: PageSummaryView,
    breadcrumbs: Vec<PageBreadcrumbItem>,
    lazy: bool,
    blocks: Vec<BlockView>,
}

#[derive(Debug, Serialize)]
struct PageCreateJsonOutput {
    page: PageSummaryView,
    blocks_inserted: usize,
}

pub fn run_page(
    cmd: &PageCmd,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json: bool,
) -> CliResult<()> {
    // Handle `PageAction::Create` separately so parameter validation and `--markdown-file`
    // reading/parsing happen strictly BEFORE opening/creating the database or any group.
    if let PageAction::Create {
        name,
        parent,
        group,
        icon,
        full_width,
        standard_width,
        markdown_file,
        markdown,
    } = &cmd.action
    {
        if name.trim().is_empty() {
            return Err(CliError::Validation("Page name cannot be empty".into()));
        }
        if let Some(g) = group.as_deref() {
            if g.trim().is_empty() {
                return Err(CliError::Validation("Group name cannot be empty".into()));
            }
        }
        let mut prepared_md = prepare_create_markdown(markdown_file.as_ref(), markdown.as_ref())?;

        let resolved_paths = resolve_cli_paths(db_override.clone(), base_dir.clone())?;
        let db_existed_before = resolved_paths.db_file.exists();
        if let Some(parent_target) = parent.as_deref() {
            if !db_existed_before {
                return Err(CoreError::PageNotFound {
                    query: parent_target.to_string(),
                }
                .into());
            }
        }

        let (mut store, _) = open_store(db_override, base_dir)?;
        let mut created_group_id: Option<String> = None;
        let mut created_page_id: Option<String> = None;
        let mut created_asset_hashes: Vec<String> = Vec::new();

        let create_result: CliResult<(PageSummaryView, usize)> = (|| {
            let (group_id, parent_id) = if let Some(parent_target) = parent.as_deref() {
                let parent_page = store.resolve_page(parent_target)?;
                if let Some(group_target) = group.as_deref() {
                    let resolved_group = resolve_group(&store, group_target)?;
                    if resolved_group.id != parent_page.group_id {
                        return Err(CliError::Validation(format!(
                            "Parent page '{}' belongs to group '{}', not '{}'",
                            parent_page.name, parent_page.group_id, resolved_group.id
                        )));
                    }
                }
                (parent_page.group_id, Some(parent_page.id))
            } else {
                let (g, is_new) = resolve_or_create_group_tracked(&mut store, group.as_deref())?;
                if is_new {
                    created_group_id = Some(g.id.clone());
                }
                (g.id, None)
            };

            let eff_full_width = if *full_width {
                true
            } else if *standard_width {
                false
            } else {
                store.config().appearance.default_full_width
            };

            if let Some(ref prepared) = prepared_md {
                let mut hashes: Vec<&String> = prepared.pending_assets.keys().collect();
                hashes.sort();
                for hash in hashes {
                    if let Some(asset) = prepared.pending_assets.get(hash) {
                        let existed = store.get_asset_meta(hash).is_ok();
                        let meta = store.put_asset(
                            &asset.bytes,
                            asset.mime,
                            asset.filename.as_deref(),
                        )?;
                        if !existed {
                            created_asset_hashes.push(meta.hash);
                        }
                    }
                }
            }

            let mut page = store.create_page(CreatePageInput {
                name: name.clone(),
                group_id,
                parent_id,
                sort_order: None,
                icon: icon.clone(),
                full_width: Some(eff_full_width),
            })?;
            created_page_id = Some(page.id.clone());

            let mut blocks_inserted = 0_usize;
            if let Some(ref mut prepared) = prepared_md {
                let _warnings =
                    rewrite_markdown_links_against_store(&store, &mut prepared.blocks, name.trim());
                if !prepared.blocks.is_empty() {
                    let saved = store.save_page_blocks(SavePageBlocksInput {
                        page_id: page.id.clone(),
                        expected_version: page.version,
                        blocks: std::mem::take(&mut prepared.blocks),
                        source: SnapshotSource::Cli,
                        snapshot_note: Some("cli: page create markdown".to_string()),
                        force_snapshot: Some(false),
                    })?;
                    blocks_inserted = saved.saved_count;
                    page = store.get_page(&page.id)?;
                }
            }

            let (path, full_path) = compute_page_paths(&store, &page)?;
            let summary = PageSummaryView::from_page(&page, path, full_path);
            Ok((summary, blocks_inserted))
        })();

        let (summary, blocks_inserted) = match create_result {
            Ok(ok) => ok,
            Err(err) => {
                // Roll back any partially created page, group, or assets so failure leaves zero residue.
                {
                    let conn = store.db().conn();
                    if let Some(ref pid) = created_page_id {
                        let _ = notebook_core::repo::delete_page_fts(conn, pid);
                        let _ = conn.execute("DELETE FROM pages WHERE id = ?1", [pid]);
                    }
                    if let Some(ref gid) = created_group_id {
                        let _ = conn.execute("DELETE FROM groups WHERE id = ?1", [gid]);
                    }
                    for hash in &created_asset_hashes {
                        let _ = conn.execute("DELETE FROM asset_blobs WHERE hash = ?1", [hash]);
                    }
                }
                if !db_existed_before {
                    drop(store);
                    let _ = fs::remove_file(&resolved_paths.db_file);
                    for suffix in ["-wal", "-shm", "-journal"] {
                        let _ = fs::remove_file(db_sidecar_path(&resolved_paths.db_file, suffix));
                    }
                }
                return Err(err);
            }
        };

        if json {
            print_json(&PageCreateJsonOutput {
                page: summary,
                blocks_inserted,
            })?;
        } else {
            println!(
                "Created page '{}' ({}) [{}] v{} ({} block(s))",
                summary.name, summary.id, summary.full_path, summary.version, blocks_inserted
            );
        }
        return Ok(());
    }

    let (mut store, _) = match &cmd.action {
        PageAction::Get { .. } | PageAction::Snapshots { .. } => {
            open_store_existing(db_override, base_dir)?
        }
        PageAction::Create { .. } => unreachable!(),
        PageAction::Update { .. }
        | PageAction::Move { .. }
        | PageAction::Delete { .. }
        | PageAction::Rollback { .. } => open_store_existing_writable(db_override, base_dir)?,
    };

    match &cmd.action {
        PageAction::Get {
            target,
            format,
            lazy,
            include_html,
        } => {
            let detail = store.get_page_with_blocks(target, *lazy)?;
            let (path, full_path) = compute_page_paths(&store, &detail.page)?;

            if json || *format == PageGetFormat::Json {
                let out = PageGetJsonOutput {
                    page: PageSummaryView::from_page(&detail.page, path, full_path),
                    breadcrumbs: detail.breadcrumbs,
                    lazy: detail.lazy,
                    blocks: detail.blocks.iter().map(BlockView::from).collect(),
                };
                print_json(&out)?;
            } else {
                let md = render_page_markdown(&detail, &full_path, *include_html);
                print!("{md}");
            }
        }

        PageAction::Create { .. } => unreachable!(),

        PageAction::Update {
            target,
            name,
            icon,
            clear_icon,
            full_width,
            standard_width,
            expected_version,
        } => {
            if name.is_none()
                && icon.is_none()
                && !clear_icon
                && !full_width
                && !standard_width
            {
                return Err(CliError::Validation(
                    "Specify at least one field to update (--name, --icon, --clear-icon, --full-width/--standard-width)".into(),
                ));
            }

            let existing = store.resolve_page(target)?;
            let icon_update = if *clear_icon {
                Some(None)
            } else {
                icon.as_ref().map(|v| Some(v.clone()))
            };
            let full_width_update = if *full_width {
                Some(true)
            } else if *standard_width {
                Some(false)
            } else {
                None
            };

            let updated = store.update_page(
                &existing.id,
                UpdatePageInput {
                    name: name.clone(),
                    icon: icon_update,
                    full_width: full_width_update,
                    sort_order: None,
                    expected_version: *expected_version,
                },
            )?;

            let (path, full_path) = compute_page_paths(&store, &updated)?;
            let summary = PageSummaryView::from_page(&updated, path, full_path);

            if json {
                print_json(&summary)?;
            } else {
                println!(
                    "Updated page '{}' ({}) [{}] v{}",
                    summary.name, summary.id, summary.full_path, summary.version
                );
            }
        }

        PageAction::Move {
            target,
            parent,
            root,
            group,
        } => {
            if parent.is_none() && !root && group.is_none() {
                return Err(CliError::Validation(
                    "Specify at least one of --parent, --root, or --group".into(),
                ));
            }

            let existing = store.resolve_page(target)?;

            let (target_group_id, target_parent_id) = if let Some(parent_target) = parent.as_deref()
            {
                let parent_page = store.resolve_page(parent_target)?;
                if let Some(group_target) = group.as_deref() {
                    let resolved_group = resolve_group(&store, group_target)?;
                    if resolved_group.id != parent_page.group_id {
                        return Err(CliError::Validation(format!(
                            "Target parent '{}' belongs to group '{}', not '{}'",
                            parent_page.name, parent_page.group_id, resolved_group.id
                        )));
                    }
                }
                (parent_page.group_id, Some(parent_page.id))
            } else if let Some(group_target) = group.as_deref() {
                let resolved_group = resolve_group(&store, group_target)?;
                // Moving across groups promotes the page to root of the destination group
                // unless --parent in that group was specified.
                let next_parent = if *root || resolved_group.id != existing.group_id {
                    None
                } else {
                    existing.parent_id.clone()
                };
                (resolved_group.id, next_parent)
            } else {
                // --root within current group
                (existing.group_id.clone(), None)
            };

            let moved = store.move_page(MovePageInput {
                page_id: existing.id,
                target_group_id,
                target_parent_id,
                sort_order: None,
            })?;

            let (path, full_path) = compute_page_paths(&store, &moved)?;
            let summary = PageSummaryView::from_page(&moved, path, full_path);

            if json {
                print_json(&summary)?;
            } else {
                println!(
                    "Moved page '{}' ({}) -> [{}] v{}",
                    summary.name, summary.id, summary.full_path, summary.version
                );
            }
        }

        PageAction::Delete { target } => {
            let existing = store.resolve_page(target)?;
            let res = store.soft_delete_page(&existing.id)?;
            if json {
                print_json(&serde_json::json!({
                    "page_id": existing.id,
                    "name": existing.name,
                    "affected_pages": res.affected_pages,
                    "deleted_at": res.deleted_at,
                }))?;
            } else {
                println!(
                    "Moved page '{}' ({}) ({} page(s) total) to 30-day trash.",
                    existing.name, existing.id, res.affected_pages
                );
            }
        }

        PageAction::Snapshots { target } => {
            let page = store.resolve_page(target)?;
            let snapshots = store.list_snapshots(&page.id)?;
            if json {
                print_json(&serde_json::json!({
                    "page_id": page.id,
                    "page_name": page.name,
                    "version": page.version,
                    "snapshots": snapshots,
                }))?;
                return Ok(());
            }
            if snapshots.is_empty() {
                println!("No snapshots for '{}' ({}).", page.name, page.id);
                return Ok(());
            }
            println!(
                "Snapshots for '{}' ({}, v{}):",
                page.name, page.id, page.version
            );
            for s in &snapshots {
                let note = if s.note.is_empty() {
                    String::new()
                } else {
                    format!("  note=\"{}\"", s.note)
                };
                println!(
                    "  {}  [{}]  {}  {}B{}",
                    s.id,
                    s.source.as_str(),
                    format_timestamp_ms(s.created_at),
                    s.compressed_bytes,
                    note
                );
            }
        }

        PageAction::Rollback {
            target,
            snapshot_id,
        } => {
            let page = store.resolve_page(target)?;
            let res = store.rollback_snapshot(&page.id, snapshot_id)?;
            if json {
                print_json(&res)?;
            } else {
                println!(
                    "Rolled back '{}' ({}) to snapshot {} -> v{} ({} block(s); pre-rollback backup: {})",
                    page.name,
                    res.page_id,
                    res.restored_from_snapshot_id,
                    res.new_version,
                    res.block_count,
                    res.backup_snapshot_id
                );
            }
        }
    }

    Ok(())
}
