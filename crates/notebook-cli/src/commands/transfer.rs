use std::path::PathBuf;

use notebook_core::{
    CoreError, HtmlExportOptions, ImportOptions, MarkdownExportOptions, NotebookStore,
};

use crate::cli::{ExportAction, ExportCmd, ImportAction, ImportCmd, ThemeArg};
use crate::commands::{open_store, open_store_existing, open_store_existing_writable, resolve_group};
use crate::error::{CliError, CliResult};
use crate::output::print_json;

pub fn run_export(
    cmd: &ExportCmd,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json_out: bool,
) -> CliResult<()> {
    // `.nb` export uses SQLite `VACUUM INTO`, which needs a read-write connection; Markdown and
    // static HTML export stay on the strictly read-only path. Both require an existing database.
    let (store, _) = match &cmd.action {
        ExportAction::Nb { .. } => open_store_existing_writable(db_override, base_dir)?,
        _ => open_store_existing(db_override, base_dir)?,
    };

    match &cmd.action {
        ExportAction::Nb {
            dest,
            root,
            no_children,
        } => {
            let res = match root.as_deref() {
                Some(root_identifier) if *no_children => {
                    store.export_single_page(root_identifier, dest)?
                }
                Some(root_identifier) => store.export_subtree(root_identifier, dest)?,
                None => store.export_full_notebook(dest)?,
            };
            if json_out {
                print_json(&res)?;
            } else {
                println!(
                    "Exported .nb to {} ({} page(s), {} block(s), {} asset(s), {} bytes)",
                    res.output_path,
                    res.page_count,
                    res.block_count,
                    res.asset_count,
                    res.file_size_bytes
                );
            }
        }
        ExportAction::Md {
            dest,
            root,
            no_children,
            overwrite,
            filename,
        } => {
            let opts = MarkdownExportOptions {
                root_page_identifier: root.clone(),
                include_children: !*no_children,
                overwrite: *overwrite,
                single_page_filename: filename.clone(),
            };
            let res = store.export_markdown(dest, &opts)?;
            if json_out {
                print_json(&res)?;
            } else {
                println!(
                    "Exported Markdown to {} ({} page(s), {} block(s), {} asset(s), {} bytes)",
                    res.output_path,
                    res.page_count,
                    res.block_count,
                    res.asset_count,
                    res.total_bytes
                );
            }
        }
        ExportAction::Html {
            dest,
            root,
            no_children,
            theme,
            title,
        } => {
            let initial_theme = theme.and_then(|t| match t {
                ThemeArg::Light => Some("light".to_string()),
                ThemeArg::Dark => Some("dark".to_string()),
                ThemeArg::Auto => None,
            });
            let opts = HtmlExportOptions {
                root_page_identifier: root.clone(),
                include_children: !*no_children,
                initial_theme,
                title: title.clone(),
            };
            let res = store.export_html(dest, &opts)?;
            if json_out {
                print_json(&res)?;
            } else {
                println!(
                    "Exported standalone HTML to {} ({} page(s), {} block(s), {} asset(s), {} bytes)",
                    res.output_path,
                    res.page_count,
                    res.block_count,
                    res.asset_count,
                    res.total_bytes
                );
            }
        }
    }

    Ok(())
}

pub fn run_import(
    cmd: &ImportCmd,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json_out: bool,
) -> CliResult<()> {
    let (mut store, _) = open_store(db_override, base_dir)?;

    let res = match &cmd.action {
        ImportAction::Notion {
            source,
            group,
            parent,
        } => {
            let opts = build_import_options(&store, group.as_deref(), parent.as_deref())?;
            store.import_notion(source, &opts)?
        }
        ImportAction::Obsidian {
            source,
            group,
            parent,
        } => {
            let opts = build_import_options(&store, group.as_deref(), parent.as_deref())?;
            store.import_obsidian(source, &opts)?
        }
        ImportAction::Nb {
            source,
            group,
            parent,
        } => {
            let opts = build_import_options(&store, group.as_deref(), parent.as_deref())?;
            store.import_notebook_file(source, &opts)?
        }
    };

    if json_out {
        print_json(&res)?;
    } else {
        println!(
            "Imported {} into group {} ({} page(s), {} block(s), {} asset(s))",
            res.format, res.group_id, res.imported_pages, res.imported_blocks, res.imported_assets
        );
        for w in &res.warnings {
            eprintln!("Warning: {w}");
        }
    }

    Ok(())
}

fn build_import_options(
    store: &NotebookStore,
    group_arg: Option<&str>,
    parent_arg: Option<&str>,
) -> CliResult<ImportOptions> {
    if let Some(parent_query) = parent_arg {
        let parent_page = store.resolve_page(parent_query)?;
        if let Some(group_query) = group_arg {
            let group = resolve_group(store, group_query)?;
            if group.id != parent_page.group_id {
                return Err(CliError::Validation(format!(
                    "Target parent page '{}' belongs to group '{}', not '{}'",
                    parent_page.name, parent_page.group_id, group.id
                )));
            }
        }
        return Ok(ImportOptions {
            target_group_id: Some(parent_page.group_id),
            target_parent_page_id: Some(parent_page.id),
            group_name: None,
        });
    }

    if let Some(group_query) = group_arg {
        let trimmed = group_query.trim();
        if trimmed.is_empty() {
            return Err(CliError::Validation("Group identifier cannot be empty".into()));
        }
        match resolve_group(store, trimmed) {
            Ok(group) => {
                return Ok(ImportOptions {
                    target_group_id: Some(group.id),
                    target_parent_page_id: None,
                    group_name: None,
                });
            }
            Err(CliError::Core(CoreError::GroupNotFound { .. })) => {
                if trimmed.starts_with("gp_") || trimmed.starts_with("grp_") {
                    return Err(CoreError::GroupNotFound {
                        id: trimmed.to_string(),
                    }
                    .into());
                }
                return Ok(ImportOptions {
                    target_group_id: None,
                    target_parent_page_id: None,
                    group_name: Some(trimmed.to_string()),
                });
            }
            Err(other) => return Err(other),
        }
    }

    Ok(ImportOptions::default())
}
