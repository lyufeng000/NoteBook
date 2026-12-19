pub mod block;
pub mod browse;
pub mod html;
pub mod maintenance;
pub mod page;
pub mod transfer;

use std::path::{Path, PathBuf};

use notebook_core::{Block, CoreError, CreateGroupInput, Group, NotebookStore, Page, PortablePaths};
use rusqlite::OptionalExtension;

use crate::error::{CliError, CliResult};

#[derive(Debug, Clone)]
pub struct ResolvedCliPaths {
    pub db_file: PathBuf,
    pub config_file: PathBuf,
}

/// Resolve `.nb` database path and `config.json` path using `PortablePaths::resolve_for_cli`.
///
/// - Default (no `--file`, no `--base-dir`): `<exe_dir>/data/notebook.nb` & `<exe_dir>/data/config.json`.
/// - With `--base-dir` / `$NOTEBOOK_BASE_DIR`: `<base_dir>/data/notebook.nb` (unless `--file` set) & `<base_dir>/data/config.json`.
/// - With `--file <path>` and no `--base-dir`: uses `<exe_dir>/data/config.json` if it already exists
///   (installed app behavior), otherwise keeps `config.json` next to `<path>` so ad-hoc files and tests stay isolated.
pub fn resolve_cli_paths(
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
) -> CliResult<ResolvedCliPaths> {
    let paths = PortablePaths::resolve_for_cli(db_override.clone(), base_dir.clone())?;
    let db_file = paths.db_file();
    let default_config = paths.config_file();

    let config_file = if db_override.is_some() && base_dir.is_none() {
        if default_config.exists() {
            default_config
        } else {
            db_file
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."))
                .join("config.json")
        }
    } else {
        default_config
    };

    Ok(ResolvedCliPaths {
        db_file,
        config_file,
    })
}

pub fn open_store(
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
) -> CliResult<(NotebookStore, ResolvedCliPaths)> {
    let resolved = resolve_cli_paths(db_override, base_dir)?;
    let store = NotebookStore::open_file(&resolved.db_file, Some(resolved.config_file.clone()))?;
    Ok((store, resolved))
}

/// Open a notebook for read-only commands without creating a missing database or its directories.
pub fn open_store_existing(
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
) -> CliResult<(NotebookStore, ResolvedCliPaths)> {
    let resolved = resolve_cli_paths(db_override, base_dir)?;
    if !resolved.db_file.exists() {
        return Err(CliError::NotFound(format!(
            "Notebook database not found: {}",
            resolved.db_file.display()
        )));
    }
    if !resolved.db_file.is_file() {
        return Err(CliError::NotFound(format!(
            "Notebook database path is not a file: {}",
            resolved.db_file.display()
        )));
    }
    // Read-only open avoids migrations, WAL setup, and shutdown checkpoints on the target DB.
    let store = NotebookStore::open_file_read_only_with_config(
        &resolved.db_file,
        Some(resolved.config_file.clone()),
    )?;
    Ok((store, resolved))
}

/// Open an existing notebook read-write for operations backed by SQLite write primitives
/// (e.g. `VACUUM INTO` for `.nb` export). Missing paths still produce NOT_FOUND and are never created.
pub fn open_store_existing_writable(
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
) -> CliResult<(NotebookStore, ResolvedCliPaths)> {
    let resolved = resolve_cli_paths(db_override, base_dir)?;
    if !resolved.db_file.exists() {
        return Err(CliError::NotFound(format!(
            "Notebook database not found: {}",
            resolved.db_file.display()
        )));
    }
    if !resolved.db_file.is_file() {
        return Err(CliError::NotFound(format!(
            "Notebook database path is not a file: {}",
            resolved.db_file.display()
        )));
    }
    let store = NotebookStore::open_file(&resolved.db_file, Some(resolved.config_file.clone()))?;
    Ok((store, resolved))
}

/// Resolve an active group by exact `id` or exact `name`.
pub fn resolve_group(store: &NotebookStore, identifier: &str) -> CliResult<Group> {
    let trimmed = identifier.trim();
    if trimmed.is_empty() {
        return Err(CliError::Validation("Group identifier cannot be empty".into()));
    }
    let groups = store.list_groups(false)?;
    if let Some(g) = groups.iter().find(|g| g.id == trimmed) {
        return Ok(g.clone());
    }
    let matched: Vec<&Group> = groups.iter().filter(|g| g.name == trimmed).collect();
    match matched.len() {
        0 => Err(CoreError::GroupNotFound {
            id: identifier.to_string(),
        }
        .into()),
        1 => Ok(matched[0].clone()),
        _ => {
            let list = matched
                .iter()
                .map(|g| format!("{} ({})", g.name, g.id))
                .collect::<Vec<_>>()
                .join(", ");
            Err(CliError::Validation(format!(
                "Ambiguous group name '{}': matched {}. Use group ID instead.",
                trimmed, list
            )))
        }
    }
}

/// Resolve target group for `nb page create`, also reporting whether a brand-new group was created
/// (so callers can roll back on failure without leaving an empty orphan group behind).
pub fn resolve_or_create_group_tracked(
    store: &mut NotebookStore,
    group_arg: Option<&str>,
) -> CliResult<(Group, bool)> {
    if let Some(raw) = group_arg {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(CliError::Validation("Group name cannot be empty".into()));
        }
        match resolve_group(store, trimmed) {
            Ok(g) => return Ok((g, false)),
            Err(CliError::Core(CoreError::GroupNotFound { .. })) => {
                if trimmed.starts_with("gp_") || trimmed.starts_with("grp_") {
                    return Err(CoreError::GroupNotFound {
                        id: trimmed.to_string(),
                    }
                    .into());
                }
                let created = store.create_group(CreateGroupInput {
                    name: trimmed.to_string(),
                    sort_order: None,
                })?;
                return Ok((created, true));
            }
            Err(other) => return Err(other),
        }
    }

    let groups = store.list_groups(false)?;
    if let Some(first) = groups.into_iter().next() {
        Ok((first, false))
    } else {
        Ok((
            store.create_group(CreateGroupInput {
                name: "默认笔记本".to_string(),
                sort_order: Some(1000.0),
            })?,
            true,
        ))
    }
}

/// Compute `(relative_path, full_path_with_group)` for a page.
pub fn compute_page_paths(store: &NotebookStore, page: &Page) -> CliResult<(String, String)> {
    let crumbs = store.get_page_breadcrumbs(&page.id)?;
    let path = crumbs
        .iter()
        .map(|c| c.name.as_str())
        .collect::<Vec<_>>()
        .join("/");
    let group_name = store
        .get_group(&page.group_id)
        .map(|g| g.name)
        .unwrap_or_default();
    let full_path = if group_name.is_empty() {
        path.clone()
    } else {
        format!("{group_name}/{path}")
    };
    Ok((path, full_path))
}

/// Look up a single block directly by immutable `block_id` across the `.nb` database.
pub fn find_block_by_id(store: &NotebookStore, block_id: &str) -> CliResult<Block> {
    let trimmed = block_id.trim();
    if trimmed.is_empty() {
        return Err(CliError::Validation("Block ID cannot be empty".into()));
    }
    let block: Option<Block> = store
        .db()
        .conn()
        .query_row(
            "SELECT id, page_id, parent_block_id, type, sort_order, props_json, content_json, plain_text, updated_at
             FROM blocks WHERE id = ?1",
            [trimmed],
            |row| {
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
            },
        )
        .optional()
        .map_err(CoreError::Database)?;

    block.ok_or_else(|| {
        CoreError::BlockNotFound {
            id: trimmed.to_string(),
        }
        .into()
    })
}

/// Compute `(resolved_parent_block_id, sort_order)` for inserting a block under an optional
/// `--parent-block` and/or immediately `--after <sibling_block_id>`.
pub fn compute_insert_location(
    store: &NotebookStore,
    page_id: &str,
    parent_block: Option<&str>,
    after: Option<&str>,
) -> CliResult<(Option<String>, f64)> {
    let blocks = store.get_page_blocks(page_id)?;

    let resolved_parent: Option<String> = if let Some(after_id) = after {
        let after_block = blocks
            .iter()
            .find(|b| b.id == after_id)
            .ok_or_else(|| CoreError::BlockNotFound {
                id: after_id.to_string(),
            })?;

        if let Some(explicit_parent) = parent_block {
            if after_block.parent_block_id.as_deref() != Some(explicit_parent) {
                return Err(CliError::Validation(format!(
                    "--after block '{}' does not belong to --parent-block '{}'",
                    after_id, explicit_parent
                )));
            }
            Some(explicit_parent.to_string())
        } else {
            after_block.parent_block_id.clone()
        }
    } else if let Some(explicit_parent) = parent_block {
        let parent_blk = blocks
            .iter()
            .find(|b| b.id == explicit_parent)
            .ok_or_else(|| CoreError::BlockNotFound {
                id: explicit_parent.to_string(),
            })?;
        if !matches!(
            parent_blk.block_type.as_str(),
            "toggle" | "toggle_heading" | "callout" | "quote"
        ) {
            return Err(CliError::Validation(format!(
                "--parent-block '{}' has type '{}', which cannot contain child blocks (allowed: toggle, toggle_heading, callout, quote)",
                parent_blk.id, parent_blk.block_type
            )));
        }
        Some(explicit_parent.to_string())
    } else {
        None
    };

    let mut siblings: Vec<&Block> = blocks
        .iter()
        .filter(|b| b.parent_block_id == resolved_parent)
        .collect();
    siblings.sort_by(|a, b| {
        a.sort_order
            .partial_cmp(&b.sort_order)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });

    let sort_order = if let Some(after_id) = after {
        let idx = siblings
            .iter()
            .position(|b| b.id == after_id)
            .ok_or_else(|| CoreError::BlockNotFound {
                id: after_id.to_string(),
            })?;
        let cur_order = siblings[idx].sort_order;
        if let Some(next) = siblings.get(idx + 1) {
            let mid = (cur_order + next.sort_order) / 2.0;
            if mid > cur_order && mid < next.sort_order {
                mid
            } else {
                cur_order + 0.000_001
            }
        } else {
            cur_order + 1000.0
        }
    } else {
        siblings
            .last()
            .map(|b| b.sort_order + 1000.0)
            .unwrap_or(1000.0)
    };

    Ok((resolved_parent, sort_order))
}
