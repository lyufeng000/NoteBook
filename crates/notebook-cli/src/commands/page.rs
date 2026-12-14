use std::fs;
use std::path::{Component, Path, PathBuf};

use notebook_core::io::markdown::parse_markdown_to_blocks;
use notebook_core::io::{
    infer_mime_from_path, is_image_or_media_extension, percent_decode_path,
    MAX_LOCAL_IMPORT_FILE_BYTES,
};
use notebook_core::{
    CreateGroupInput, CreatePageInput, MovePageInput, PageBreadcrumbItem, SavePageBlocksInput,
    SnapshotSource, UpdateGroupInput, UpdatePageInput,
};
use serde::Serialize;

use crate::cli::{GroupAction, GroupCmd, PageAction, PageCmd, PageGetFormat};
use crate::commands::{
    compute_page_paths, open_store, open_store_existing, open_store_existing_writable,
    resolve_group, resolve_or_create_group,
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

fn clean_created_page_links(
    store: &notebook_core::NotebookStore,
    blocks: &mut [notebook_core::BlockUpsertInput],
) {
    use serde_json::{json, Value};

    let resolve_target = |raw: &str| -> Option<(String, String)> {
        let cleaned = raw.split('#').next().unwrap_or(raw).trim();
        if cleaned.is_empty() {
            return None;
        }
        let decoded = percent_decode_path(cleaned);
        let cand = decoded
            .strip_suffix(".md")
            .or_else(|| decoded.strip_suffix(".MD"))
            .unwrap_or(&decoded);
        store
            .resolve_page(cand)
            .or_else(|_| store.resolve_page(cleaned))
            .ok()
            .map(|p| (p.id, p.name))
    };

    fn scrub_inline_value(val: &mut Value, resolve: &dyn Fn(&str) -> Option<(String, String)>) {
        match val {
            Value::Array(arr) => {
                for item in arr {
                    scrub_inline_value(item, resolve);
                }
            }
            Value::Object(map) => {
                if let Some(Value::Array(marks)) = map.get_mut("marks") {
                    marks.retain_mut(|m| {
                        let is_link = m.get("type").and_then(Value::as_str) == Some("link");
                        if !is_link {
                            return true;
                        }
                        if let Some(href) = m
                            .get("attrs")
                            .and_then(|a| a.get("href"))
                            .and_then(Value::as_str)
                            .map(String::from)
                        {
                            if let Some(raw) = href
                                .strip_prefix("nb-wikilink://")
                                .or_else(|| href.strip_prefix("nb-mdlink://"))
                            {
                                if let Some((pid, _)) = resolve(raw) {
                                    if let Some(attrs) =
                                        m.get_mut("attrs").and_then(Value::as_object_mut)
                                    {
                                        attrs.insert(
                                            "href".to_string(),
                                            Value::String(format!("nb-page://{pid}")),
                                        );
                                    }
                                    return true;
                                }
                                return false;
                            }
                        }
                        true
                    });
                }
                for v in map.values_mut() {
                    scrub_inline_value(v, resolve);
                }
            }
            _ => {}
        }
    }

    for block in blocks.iter_mut() {
        if block.block_type == "subpage_link" {
            if let Ok(mut props) = serde_json::from_str::<Value>(&block.props_json) {
                if let Some(obj) = props.as_object_mut() {
                    let pending = obj
                        .remove("pending_mdlink")
                        .or_else(|| obj.remove("pending_wikilink"))
                        .and_then(|v| v.as_str().map(String::from));
                    if let Some(raw) = pending {
                        if let Some((pid, pname)) = resolve_target(&raw) {
                            obj.insert("target_page_id".to_string(), Value::String(pid));
                            obj.entry("target_page_name".to_string())
                                .or_insert_with(|| Value::String(pname));
                            block.props_json = props.to_string();
                        } else {
                            block.block_type = "paragraph".to_string();
                            block.props_json = "{}".to_string();
                            block.content_json =
                                json!([{ "type": "text", "text": raw }]).to_string();
                            block.plain_text = Some(raw);
                            continue;
                        }
                    }
                }
            }
        }
        if block.content_json.contains("nb-wikilink://")
            || block.content_json.contains("nb-mdlink://")
        {
            if let Ok(mut val) = serde_json::from_str::<Value>(&block.content_json) {
                scrub_inline_value(&mut val, &resolve_target);
                block.content_json = val.to_string();
            }
        }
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
    let (mut store, _) = match &cmd.action {
        PageAction::Get { .. } | PageAction::Snapshots { .. } => {
            open_store_existing(db_override, base_dir)?
        }
        PageAction::Create { .. } => open_store(db_override, base_dir)?,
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

        PageAction::Create {
            name,
            parent,
            group,
            icon,
            full_width,
            standard_width,
            markdown_file,
            markdown,
        } => {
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
                let g = resolve_or_create_group(&mut store, group.as_deref())?;
                (g.id, None)
            };

            let (initial_md, md_base_dir): (Option<String>, Option<PathBuf>) =
                match (markdown_file, markdown) {
                    (Some(path), None) => {
                        let parent = path
                            .parent()
                            .filter(|p| !p.as_os_str().is_empty())
                            .unwrap_or_else(|| Path::new("."));
                        let canonical_parent = fs::canonicalize(parent)?;
                        let content = fs::read_to_string(path)?;
                        (Some(content), Some(canonical_parent))
                    }
                    (None, Some(text)) => (Some(text.clone()), None),
                    _ => (None, None),
                };

            let eff_full_width = if *full_width {
                true
            } else if *standard_width {
                false
            } else {
                store.config().appearance.default_full_width
            };
            let mut page = store.create_page(CreatePageInput {
                name: name.clone(),
                group_id,
                parent_id,
                sort_order: None,
                icon: icon.clone(),
                full_width: Some(eff_full_width),
            })?;

            let mut blocks_inserted = 0_usize;
            if let Some(md) = initial_md {
                let mut resolver = |asset_ref: &str| -> Option<String> {
                    let base = md_base_dir.as_deref()?;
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
                        .find_map(|rel| resolve_local_attachment(base, rel))?;
                    let bytes = {
                        use std::io::Read;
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
                    let mime = infer_mime_from_path(&candidate);
                    let fname = candidate.file_name().and_then(|s| s.to_str());
                    store
                        .put_asset(&bytes, mime, fname)
                        .ok()
                        .map(|meta| meta.hash)
                };
                let mut parsed = parse_markdown_to_blocks(&md, &mut resolver);
                clean_created_page_links(&store, &mut parsed.blocks);
                if !parsed.blocks.is_empty() {
                    let saved = store.save_page_blocks(SavePageBlocksInput {
                        page_id: page.id.clone(),
                        expected_version: page.version,
                        blocks: parsed.blocks,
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
        }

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
