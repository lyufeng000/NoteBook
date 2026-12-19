use std::path::PathBuf;

use notebook_core::{
    load_config, patch_config_value, reset_config, CoreError, GcOptions, TrashItemKind,
};
use serde_json::{json, Value};

use crate::cli::{ConfigAction, ConfigCmd, TrashAction, TrashCmd, TrashKindArg, VacuumArgs};
use crate::commands::{open_store_existing, open_store_existing_writable, resolve_cli_paths};
use crate::error::{CliError, CliResult};
use crate::output::{format_timestamp_ms, print_json, print_pretty_json};

// ============================================================================
// `nb config get|set|reset`
// ============================================================================

pub fn run_config(
    cmd: &ConfigCmd,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json_out: bool,
) -> CliResult<()> {
    let resolved = resolve_cli_paths(db_override, base_dir)?;
    let config_path = &resolved.config_file;

    match &cmd.action {
        ConfigAction::Get { dot_path } => {
            let cfg = load_config(config_path)?;
            let root = serde_json::to_value(&cfg)?;
            let selected = match dot_path.as_deref() {
                Some(path) => lookup_dot_path(&root, path)?,
                None => &root,
            };

            if json_out {
                if let Some(path) = dot_path {
                    print_json(&json!({ "key": path, "value": selected }))?;
                } else {
                    print_json(selected)?;
                }
            } else if dot_path.is_some() {
                match selected {
                    Value::String(s) => println!("{s}"),
                    other => print_pretty_json(other)?,
                }
            } else {
                print_pretty_json(selected)?;
            }
        }

        ConfigAction::Set { dot_path, json_val } => {
            let current = load_config(config_path)?;
            let current_root = serde_json::to_value(&current)?;
            let existing_val = lookup_dot_path(&current_root, dot_path)?;

            let parsed_val: Value = match serde_json::from_str::<Value>(json_val) {
                Ok(v) => v,
                Err(parse_err) => {
                    // Ergonomic shell fallback: allow unquoted string values when the target key is a string.
                    if existing_val.is_string() {
                        Value::String(json_val.clone())
                    } else {
                        return Err(CoreError::Config(format!(
                            "Invalid JSON value '{}' for '{}': {parse_err}",
                            json_val, dot_path
                        ))
                        .into());
                    }
                }
            };

            let updated = patch_config_value(config_path, dot_path, parsed_val)?;
            let updated_root = serde_json::to_value(&updated)?;
            let new_val = lookup_dot_path(&updated_root, dot_path)?;

            if json_out {
                print_json(&json!({
                    "key": dot_path,
                    "value": new_val,
                    "config_file": config_path.display().to_string(),
                }))?;
            } else {
                println!("Updated {} = {}", dot_path, new_val);
            }
        }

        ConfigAction::Reset => {
            let cfg = reset_config(config_path)?;
            if json_out {
                print_json(&json!({
                    "reset": true,
                    "config_file": config_path.display().to_string(),
                    "config": cfg,
                }))?;
            } else {
                println!(
                    "Reset configuration to defaults ({}).",
                    config_path.display()
                );
            }
        }
    }

    Ok(())
}

fn lookup_dot_path<'a>(root: &'a Value, dot_path: &str) -> CliResult<&'a Value> {
    let segments: Vec<&str> = dot_path
        .split('.')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() {
        return Err(CoreError::Config("Config key path cannot be empty".into()).into());
    }
    let mut cursor = root;
    for seg in segments {
        cursor = cursor.get(seg).ok_or_else(|| {
            CoreError::Config(format!(
                "Unknown config path segment '{seg}' in '{dot_path}'"
            ))
        })?;
    }
    Ok(cursor)
}

// ============================================================================
// `nb vacuum [--keep-snapshot-assets | --drop-snapshot-assets]`
// ============================================================================

pub fn run_vacuum(
    args: &VacuumArgs,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json_out: bool,
) -> CliResult<()> {
    let keep_snapshot_refs = !args.drop_snapshot_assets;
    let (mut store, resolved) = open_store_existing_writable(db_override, base_dir)?;
    let opts = GcOptions {
        keep_snapshot_refs,
        run_vacuum: true,
    };
    let res = if args.min_age_secs > 0 {
        let min_age_ms = (args.min_age_secs.min(31_536_000) as i64).saturating_mul(1000);
        let empty = std::collections::HashSet::new();
        store.gc_orphan_assets_with_protection(opts, min_age_ms, &empty)?
    } else {
        store.gc_orphan_assets(opts)?
    };

    if json_out {
        print_json(&json!({
            "db_file": resolved.db_file.display().to_string(),
            "keep_snapshot_assets": keep_snapshot_refs,
            "keep_snapshot_refs": keep_snapshot_refs,
            "drop_snapshot_assets": args.drop_snapshot_assets,
            "deleted_assets": res.deleted_assets,
            "reclaimed_bytes": res.reclaimed_bytes,
            "vacuumed": res.vacuumed,
        }))?;
    } else {
        println!(
            "Vacuum complete: deleted {} orphan asset(s), reclaimed {} byte(s), vacuumed={}",
            res.deleted_assets, res.reclaimed_bytes, res.vacuumed
        );
    }

    Ok(())
}

// ============================================================================
// `nb trash list|restore|purge|empty`
// ============================================================================

pub fn run_trash(
    cmd: &TrashCmd,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json_out: bool,
) -> CliResult<()> {
    if let TrashAction::Purge {
        target: Some(_),
        expired: true,
        ..
    } = &cmd.action
    {
        return Err(CliError::Validation(
            "Use either a trash target or --expired, not both.".into(),
        ));
    }
    let (mut store, _) = if matches!(&cmd.action, TrashAction::List) {
        open_store_existing(db_override, base_dir)?
    } else {
        open_store_existing_writable(db_override, base_dir)?
    };

    match &cmd.action {
        TrashAction::List => {
            let items = store.list_trash()?;
            if json_out {
                print_json(&items)?;
                return Ok(());
            }
            if items.is_empty() {
                println!("(trash is empty)");
                return Ok(());
            }
            for item in &items {
                let kind = match item.kind {
                    TrashItemKind::Group => "group",
                    TrashItemKind::Page => "page",
                };
                let kids = if item.child_page_count > 0 {
                    format!(" (+{} child page(s))", item.child_page_count)
                } else {
                    String::new()
                };
                println!(
                    "[{}] {}  {}  deleted={}  expires={}{}",
                    kind,
                    item.id,
                    item.name,
                    format_timestamp_ms(item.deleted_at),
                    format_timestamp_ms(item.expires_at),
                    kids
                );
            }
        }

        TrashAction::Restore { target, kind } => {
            let (resolved_kind, resolved_id) = resolve_trash_target(&store, target, *kind)?;
            match resolved_kind {
                TrashItemKind::Page => {
                    let page = store.restore_page(&resolved_id)?;
                    if json_out {
                        print_json(&json!({ "kind": "page", "restored": page }))?;
                    } else {
                        println!("Restored page '{}' ({}).", page.name, page.id);
                    }
                }
                TrashItemKind::Group => {
                    let group = store.restore_group(&resolved_id)?;
                    if json_out {
                        print_json(&json!({ "kind": "group", "restored": group }))?;
                    } else {
                        println!("Restored group '{}' ({}).", group.name, group.id);
                    }
                }
            }
        }

        TrashAction::Purge {
            target,
            kind,
            expired,
        } => {
            if *expired && target.is_none() {
                let res = if let Some(filter_kind) = kind {
                    let target_kind = match filter_kind {
                        TrashKindArg::Page => TrashItemKind::Page,
                        TrashKindArg::Group => TrashItemKind::Group,
                    };
                    let now = notebook_core::id::now_ms();
                    let items = store.list_trash()?;
                    let mut purged_groups = 0_usize;
                    let mut purged_pages = 0_usize;
                    for item in items {
                        if item.kind == target_kind && item.expires_at <= now {
                            match item.kind {
                                TrashItemKind::Page => {
                                    purged_pages += store.permanently_delete_page(&item.id)?;
                                }
                                TrashItemKind::Group => {
                                    purged_pages += store.permanently_delete_group(&item.id)?;
                                    purged_groups += 1;
                                }
                            }
                        }
                    }
                    let gc = if (purged_groups > 0 || purged_pages > 0)
                        && store.config().advanced.auto_gc_on_empty_trash
                    {
                        Some(store.gc_orphan_assets(GcOptions::default())?)
                    } else {
                        None
                    };
                    notebook_core::EmptyTrashResult {
                        purged_groups,
                        purged_pages,
                        gc,
                    }
                } else {
                    store.purge_expired_trash(None)?
                };
                if json_out {
                    print_json(&res)?;
                } else {
                    println!(
                        "Purged expired trash: {} group(s), {} page(s).",
                        res.purged_groups, res.purged_pages
                    );
                }
                return Ok(());
            }

            let target_str = target.as_deref().ok_or_else(|| {
                CliError::Validation("Provide a trashed target ID/name or pass --expired".into())
            })?;
            let (resolved_kind, resolved_id) = resolve_trash_target(&store, target_str, *kind)?;
            match resolved_kind {
                TrashItemKind::Page => {
                    let count = store.permanently_delete_page(&resolved_id)?;
                    if json_out {
                        print_json(&json!({
                            "kind": "page",
                            "id": resolved_id,
                            "purged_pages": count,
                        }))?;
                    } else {
                        println!(
                            "Permanently purged page {} ({} page(s) removed).",
                            resolved_id, count
                        );
                    }
                }
                TrashItemKind::Group => {
                    let count = store.permanently_delete_group(&resolved_id)?;
                    if json_out {
                        print_json(&json!({
                            "kind": "group",
                            "id": resolved_id,
                            "purged_pages": count,
                        }))?;
                    } else {
                        println!(
                            "Permanently purged group {} ({} page(s) removed).",
                            resolved_id, count
                        );
                    }
                }
            }
        }

        TrashAction::Empty { no_gc } => {
            let run_gc = if *no_gc { Some(false) } else { None };
            let res = store.empty_trash(run_gc)?;
            if json_out {
                print_json(&res)?;
            } else {
                let gc_note = res
                    .gc
                    .as_ref()
                    .map(|g| {
                        format!(
                            " (GC deleted {} asset(s), reclaimed {} byte(s))",
                            g.deleted_assets, g.reclaimed_bytes
                        )
                    })
                    .unwrap_or_default();
                println!(
                    "Emptied trash: purged {} group(s), {} page(s).{}",
                    res.purged_groups, res.purged_pages, gc_note
                );
            }
        }
    }

    Ok(())
}

fn resolve_trash_target(
    store: &notebook_core::NotebookStore,
    target: &str,
    explicit_kind: Option<TrashKindArg>,
) -> CliResult<(TrashItemKind, String)> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err(CliError::Validation("Trash target cannot be empty".into()));
    }

    if let Some(kind) = explicit_kind {
        let target_kind = match kind {
            TrashKindArg::Page => TrashItemKind::Page,
            TrashKindArg::Group => TrashItemKind::Group,
        };
        if target_kind == TrashItemKind::Page {
            if let Ok(page) = store.get_page(trimmed) {
                if page.deleted_at.is_some() {
                    return Ok((TrashItemKind::Page, page.id));
                }
                return Err(CliError::Validation(format!(
                    "Page '{}' ({}) is active (not in trash); use `nb page delete` to soft-delete it first",
                    page.name, page.id
                )));
            }
        } else if let Ok(group) = store.get_group(trimmed) {
            if group.deleted_at.is_some() {
                return Ok((TrashItemKind::Group, group.id));
            }
            return Err(CliError::Validation(format!(
                "Group '{}' ({}) is active (not in trash); use `nb group delete` to soft-delete it first",
                group.name, group.id
            )));
        }
    } else {
        if trimmed.starts_with("pg_") {
            if let Ok(page) = store.get_page(trimmed) {
                if page.deleted_at.is_some() {
                    return Ok((TrashItemKind::Page, page.id));
                }
                return Err(CliError::Validation(format!(
                    "Page '{}' ({}) is active (not in trash); use `nb page delete` to soft-delete it first",
                    page.name, page.id
                )));
            }
        }
        if trimmed.starts_with("gp_") || trimmed.starts_with("grp_") {
            if let Ok(group) = store.get_group(trimmed) {
                if group.deleted_at.is_some() {
                    return Ok((TrashItemKind::Group, group.id));
                }
                return Err(CliError::Validation(format!(
                    "Group '{}' ({}) is active (not in trash); use `nb group delete` to soft-delete it first",
                    group.name, group.id
                )));
            }
        }
    }

    let items = store.list_trash()?;
    let filtered: Vec<_> = items
        .into_iter()
        .filter(|item| {
            let kind_ok = match explicit_kind {
                Some(TrashKindArg::Page) => item.kind == TrashItemKind::Page,
                Some(TrashKindArg::Group) => item.kind == TrashItemKind::Group,
                None => true,
            };
            kind_ok && (item.id == trimmed || item.name == trimmed)
        })
        .collect();

    match filtered.len() {
        0 => Err(CliError::NotFound(format!(
            "No trashed item matching '{trimmed}'"
        ))),
        1 => Ok((filtered[0].kind, filtered[0].id.clone())),
        _ => {
            let candidates = filtered
                .iter()
                .map(|i| {
                    let k = match i.kind {
                        TrashItemKind::Page => "page",
                        TrashItemKind::Group => "group",
                    };
                    format!("{k}:{} ({})", i.id, i.name)
                })
                .collect::<Vec<_>>()
                .join(", ");
            Err(CliError::Validation(format!(
                "Ambiguous trashed item '{trimmed}': matched {candidates}. Specify exact ID."
            )))
        }
    }
}
