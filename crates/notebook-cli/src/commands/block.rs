use std::path::PathBuf;

use notebook_core::{BlockUpsertInput, InsertBlockInput, SnapshotSource, UpdateBlockInput};
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::cli::{BlockAction, BlockCmd};
use crate::commands::{
    compute_insert_location, find_block_by_id, open_store_existing, open_store_existing_writable,
};
use crate::error::{CliError, CliResult};

const VALID_BLOCK_TYPES: &[&str] = &[
    "paragraph",
    "heading",
    "toggle_heading",
    "toggle",
    "bullet_list",
    "ordered_list",
    "quote",
    "callout",
    "divider",
    "code_block",
    "math_block",
    "table",
    "image",
    "subpage_link",
    "toc",
    "html_embed",
];

fn validate_block_type(btype: &str) -> CliResult<()> {
    if btype.is_empty() {
        return Err(CliError::Validation("Block --type cannot be empty".into()));
    }
    if !VALID_BLOCK_TYPES.contains(&btype) {
        return Err(CliError::Validation(format!(
            "Unsupported block --type '{btype}'. Supported types: {}",
            VALID_BLOCK_TYPES.join(", ")
        )));
    }
    Ok(())
}
use crate::output::{print_json, truncate_preview, BlockView};

#[derive(Debug, Serialize)]
struct BlockListOutput {
    page_id: String,
    page_name: String,
    version: i64,
    lazy: bool,
    blocks: Vec<BlockView>,
}

#[derive(Debug, Serialize)]
struct BlockMutationOutput {
    page_id: String,
    new_version: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    block: Option<BlockView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot_created: Option<notebook_core::SnapshotMeta>,
}

pub fn run_block(
    cmd: &BlockCmd,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json_out: bool,
) -> CliResult<()> {
    let (mut store, _) = if matches!(&cmd.action, BlockAction::List { .. }) {
        open_store_existing(db_override, base_dir)?
    } else {
        open_store_existing_writable(db_override, base_dir)?
    };

    match &cmd.action {
        BlockAction::List {
            page_target,
            lazy,
            parent_block,
        } => {
            let page = store.resolve_page(page_target)?;
            let blocks = if let Some(pid) = parent_block.as_deref() {
                store.get_block_children(&page.id, pid, false)?
            } else if *lazy {
                store.get_page_blocks_lazy(&page.id)?
            } else {
                store.get_page_blocks(&page.id)?
            };

            let views: Vec<BlockView> = blocks.iter().map(BlockView::from).collect();
            if json_out {
                print_json(&BlockListOutput {
                    page_id: page.id,
                    page_name: page.name,
                    version: page.version,
                    lazy: *lazy,
                    blocks: views,
                })?;
                return Ok(());
            }

            println!(
                "Page '{}' ({}) v{} — {} block(s):",
                page.name,
                page.id,
                page.version,
                views.len()
            );
            for b in &views {
                let parent_tag = b
                    .parent_block_id
                    .as_deref()
                    .map(|p| format!(" parent={p}"))
                    .unwrap_or_default();
                let child_tag = if b.child_count > 0 {
                    format!(" [{} children]", b.child_count)
                } else {
                    String::new()
                };
                println!(
                    "  {}  {:<14} order={:<7}{}{}  {}",
                    b.id,
                    b.block_type,
                    b.sort_order,
                    parent_tag,
                    child_tag,
                    truncate_preview(&b.plain_text, 90)
                );
            }
        }

        BlockAction::Insert {
            page_target,
            block_type,
            parent_block,
            after,
            text,
            props_json,
            content_json,
            expected_version,
            note,
        } => {
            let page = store.resolve_page(page_target)?;
            let btype = block_type.trim();
            validate_block_type(btype)?;

            let mut props_obj = parse_props_object(props_json.as_deref())?;
            let content_str = build_insert_content_and_props(
                btype,
                text.as_deref(),
                content_json.as_deref(),
                &mut props_obj,
            )?;

            let (resolved_parent, sort_order) = compute_insert_location(
                &store,
                &page.id,
                parent_block.as_deref(),
                after.as_deref(),
            )?;

            let version_to_check = expected_version.unwrap_or(page.version);
            let snapshot_note = note
                .clone()
                .unwrap_or_else(|| format!("cli: insert {btype} block"));

            let res = store.insert_block(InsertBlockInput {
                page_id: page.id,
                expected_version: version_to_check,
                block: BlockUpsertInput {
                    id: None,
                    parent_block_id: resolved_parent,
                    block_type: btype.to_string(),
                    sort_order,
                    props_json: Value::Object(props_obj).to_string(),
                    content_json: content_str,
                    plain_text: None,
                },
                source: SnapshotSource::Cli,
                snapshot_note: Some(snapshot_note),
            })?;

            let out = BlockMutationOutput {
                page_id: res.page_id,
                new_version: res.new_version,
                block: res.block.as_ref().map(BlockView::from),
                snapshot_created: res.snapshot_created,
            };

            if json_out {
                print_json(&out)?;
            } else {
                let blk_id = out
                    .block
                    .as_ref()
                    .map(|b| b.id.as_str())
                    .unwrap_or("unknown");
                let snp = out
                    .snapshot_created
                    .as_ref()
                    .map(|s| format!(", snapshot={}", s.id))
                    .unwrap_or_default();
                println!(
                    "Inserted block {} ({}) into page {} -> v{}{}",
                    blk_id, btype, out.page_id, out.new_version, snp
                );
            }
        }

        BlockAction::Update {
            block_id,
            block_type,
            text,
            props_json,
            content_json,
            expected_version,
            note,
        } => {
            if block_type.is_none()
                && text.is_none()
                && props_json.is_none()
                && content_json.is_none()
            {
                return Err(CliError::Validation(
                    "Specify at least one of --type, --text, --props-json, or --content-json"
                        .into(),
                ));
            }

            let existing = find_block_by_id(&store, block_id)?;
            let page = store.get_page(&existing.page_id)?;
            let effective_type = block_type
                .as_deref()
                .map(str::trim)
                .unwrap_or(&existing.block_type);
            validate_block_type(effective_type)?;

            let mut next_props_json: Option<String> = None;
            let mut next_content_json: Option<String> = None;

            if let Some(raw_props) = props_json.as_deref() {
                let obj = parse_props_object(Some(raw_props))?;
                next_props_json = Some(Value::Object(obj).to_string());
            }

            if let Some(raw_content) = content_json.as_deref() {
                let parsed: Value = serde_json::from_str(raw_content).map_err(|e| {
                    CliError::Validation(format!("Invalid --content-json value: {e}"))
                })?;
                next_content_json = Some(parsed.to_string());
            } else if let Some(plain_text) = text.as_deref() {
                if effective_type == "table" {
                    return Err(CliError::Validation(
                        "Block type 'table' cannot be populated with --text; provide TipTap tableRow JSON via --content-json, a 2D 'table_data' array via --props-json, or import Markdown tables via `nb page create --markdown`."
                            .into(),
                    ));
                }
                if effective_type == "math_block" {
                    let base_props_str = next_props_json.as_deref().unwrap_or(&existing.props_json);
                    let mut obj = parse_props_object(Some(base_props_str))?;
                    obj.insert("latex".to_string(), json!(plain_text));
                    next_props_json = Some(Value::Object(obj).to_string());
                    next_content_json = Some("[]".to_string());
                } else {
                    if existing.block_type == "math_block" && next_props_json.is_none() {
                        let mut obj = parse_props_object(Some(&existing.props_json))?;
                        obj.remove("latex");
                        next_props_json = Some(Value::Object(obj).to_string());
                    }
                    next_content_json = Some(text_to_content_json(effective_type, plain_text));
                }
            } else if effective_type == "math_block" && existing.block_type != "math_block" {
                next_content_json = Some("[]".to_string());
            }

            let version_to_check = expected_version.unwrap_or(page.version);
            let snapshot_note = note
                .clone()
                .unwrap_or_else(|| format!("cli: update block {}", existing.id));

            let res = store.update_block(UpdateBlockInput {
                page_id: page.id,
                block_id: existing.id,
                expected_version: version_to_check,
                block_type: block_type.as_deref().map(|s| s.trim().to_string()),
                sort_order: None,
                props_json: next_props_json,
                content_json: next_content_json,
                plain_text: None,
                source: SnapshotSource::Cli,
                snapshot_note: Some(snapshot_note),
            })?;

            let out = BlockMutationOutput {
                page_id: res.page_id,
                new_version: res.new_version,
                block: res.block.as_ref().map(BlockView::from),
                snapshot_created: res.snapshot_created,
            };

            if json_out {
                print_json(&out)?;
            } else {
                let blk_id = out
                    .block
                    .as_ref()
                    .map(|b| b.id.as_str())
                    .unwrap_or(block_id);
                let snp = out
                    .snapshot_created
                    .as_ref()
                    .map(|s| format!(", snapshot={}", s.id))
                    .unwrap_or_default();
                println!(
                    "Updated block {} on page {} -> v{}{}",
                    blk_id, out.page_id, out.new_version, snp
                );
            }
        }

        BlockAction::Delete {
            block_id,
            expected_version,
            note,
        } => {
            let existing = find_block_by_id(&store, block_id)?;
            let page = store.get_page(&existing.page_id)?;
            let version_to_check = expected_version.unwrap_or(page.version);
            let snapshot_note = note
                .clone()
                .unwrap_or_else(|| format!("cli: delete block {}", existing.id));

            let res = store.delete_block(
                &page.id,
                &existing.id,
                version_to_check,
                SnapshotSource::Cli,
                Some(&snapshot_note),
            )?;

            let out = BlockMutationOutput {
                page_id: res.page_id,
                new_version: res.new_version,
                block: None,
                snapshot_created: res.snapshot_created,
            };

            if json_out {
                print_json(&out)?;
            } else {
                let snp = out
                    .snapshot_created
                    .as_ref()
                    .map(|s| format!(", snapshot={}", s.id))
                    .unwrap_or_default();
                println!(
                    "Deleted block {} from page {} -> v{}{}",
                    existing.id, out.page_id, out.new_version, snp
                );
            }
        }
    }

    Ok(())
}

fn parse_props_object(raw: Option<&str>) -> CliResult<Map<String, Value>> {
    let Some(s) = raw else {
        return Ok(Map::new());
    };
    let parsed: Value = serde_json::from_str(s)
        .map_err(|e| CliError::Validation(format!("Invalid --props-json: {e}")))?;
    match parsed {
        Value::Object(map) => Ok(map),
        _ => Err(CliError::Validation(
            "--props-json must be a JSON object (e.g. '{\"level\":2}')".into(),
        )),
    }
}

fn build_insert_content_and_props(
    block_type: &str,
    text: Option<&str>,
    content_json: Option<&str>,
    props: &mut Map<String, Value>,
) -> CliResult<String> {
    // Apply sensible type-specific defaults when omitted in props_json.
    match block_type {
        "heading" | "toggle_heading" => {
            props.entry("level".to_string()).or_insert_with(|| json!(1));
            if block_type == "toggle_heading" {
                props
                    .entry("collapsed".to_string())
                    .or_insert_with(|| json!(false));
            }
        }
        "toggle" => {
            props
                .entry("collapsed".to_string())
                .or_insert_with(|| json!(false));
        }
        "code_block" => {
            props
                .entry("language".to_string())
                .or_insert_with(|| json!("plaintext"));
        }
        "callout" => {
            props
                .entry("icon".to_string())
                .or_insert_with(|| json!("💡"));
            props
                .entry("bg_color".to_string())
                .or_insert_with(|| json!("blue"));
        }
        "quote" => {
            props
                .entry("bg_color".to_string())
                .or_insert_with(|| json!("default"));
        }
        _ => {}
    }

    if let Some(raw_content) = content_json {
        let parsed: Value = serde_json::from_str(raw_content)
            .map_err(|e| CliError::Validation(format!("Invalid --content-json: {e}")))?;
        return Ok(parsed.to_string());
    }

    if let Some(t) = text {
        if block_type == "table" {
            return Err(CliError::Validation(
                "Block type 'table' cannot be populated with --text; provide TipTap tableRow JSON via --content-json, a 2D 'table_data' array via --props-json, or import Markdown tables via `nb page create --markdown`."
                    .into(),
            ));
        }
        if block_type == "math_block" {
            props
                .entry("latex".to_string())
                .or_insert_with(|| json!(t));
            return Ok("[]".to_string());
        }
        return Ok(text_to_content_json(block_type, t));
    }

    Ok("[]".to_string())
}

fn text_to_content_json(block_type: &str, text: &str) -> String {
    if text.is_empty() {
        return "[]".to_string();
    }
    match block_type {
        "bullet_list" | "ordered_list" => {
            let items: Vec<Value> = text
                .lines()
                .filter(|line| !line.trim().is_empty())
                .map(|line| {
                    json!({
                        "type": "listItem",
                        "content": [{
                            "type": "paragraph",
                            "content": [{ "type": "text", "text": line }]
                        }]
                    })
                })
                .collect();
            Value::Array(items).to_string()
        }
        _ => json!([{ "type": "text", "text": text }]).to_string(),
    }
}
