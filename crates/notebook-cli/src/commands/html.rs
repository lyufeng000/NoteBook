use std::fs;
use std::path::PathBuf;

use notebook_core::{
    atomic_write_file, generate_responsive_html_template, load_config, validate_aspect_ratio,
    validate_protected_output_file, BlockUpsertInput, HtmlHeightMode, HtmlTemplateRequest,
    HtmlWidthMode, InsertBlockInput, SnapshotSource, ThemeMode,
};
use serde::Serialize;
use serde_json::json;

use crate::cli::{HtmlAction, HtmlCmd};
use crate::commands::{compute_insert_location, open_store_existing_writable, resolve_cli_paths};
use crate::error::{CliError, CliResult};
use crate::output::print_json;

#[derive(Debug, Serialize)]
struct HtmlTemplateFileOutput {
    written_to: String,
    bytes: usize,
    width_mode: HtmlWidthMode,
    width_pct: u8,
    height_mode: HtmlHeightMode,
    aspect_ratio: Option<String>,
    viewport_height_pct: Option<u8>,
}

#[derive(Debug, Serialize)]
struct HtmlAttachOutput {
    page_id: String,
    new_version: i64,
    block_id: String,
    title: String,
    width_mode: HtmlWidthMode,
    width_pct: u8,
    height_mode: HtmlHeightMode,
    aspect_ratio: Option<String>,
    viewport_height_pct: Option<u8>,
    allow_external_cdn: bool,
    html_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot_created: Option<notebook_core::SnapshotMeta>,
}

pub fn run_html(
    cmd: &HtmlCmd,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json_out: bool,
) -> CliResult<()> {
    match &cmd.action {
        HtmlAction::Template {
            title,
            width_mode,
            width_pct,
            height_mode,
            aspect_ratio,
            height_pct,
            theme,
            allow_network,
            out,
        } => {
            // Pure config read — does not create a `.nb` database file unnecessarily.
            let resolved = resolve_cli_paths(db_override, base_dir)?;
            let cfg = load_config(&resolved.config_file)?;

            let eff_width_mode: HtmlWidthMode =
                width_mode.map(Into::into).unwrap_or(HtmlWidthMode::ContentPct);
            let eff_width_pct = width_pct.unwrap_or(cfg.advanced.html_default_width_pct);
            let eff_height_mode: HtmlHeightMode = height_mode
                .map(Into::into)
                .unwrap_or(cfg.advanced.html_default_height_mode);
            let eff_aspect_ratio = aspect_ratio
                .clone()
                .or_else(|| Some(cfg.advanced.html_default_aspect_ratio.clone()));
            let eff_height_pct = height_pct.or(Some(cfg.advanced.html_default_viewport_height_pct));
            let eff_theme = theme.map(|t| t.as_str().to_string()).unwrap_or_else(|| {
                match cfg.appearance.theme {
                    ThemeMode::Light => "light".to_string(),
                    ThemeMode::Dark => "dark".to_string(),
                    ThemeMode::System => "auto".to_string(),
                }
            });

            let req = HtmlTemplateRequest {
                title: title.clone(),
                width_pct: eff_width_pct,
                width_mode: eff_width_mode,
                height_mode: eff_height_mode,
                aspect_ratio: eff_aspect_ratio,
                viewport_height_pct: eff_height_pct,
                theme: Some(eff_theme),
                allow_external_cdn: *allow_network || cfg.advanced.html_allow_external_cdn,
            };

            let generated = generate_responsive_html_template(&req)?;

            if let Some(out_path) = out {
                validate_protected_output_file(
                    out_path,
                    Some(&resolved.db_file),
                    Some(&resolved.config_file),
                )?;
                atomic_write_file(out_path, generated.html.as_bytes())?;
                let summary = HtmlTemplateFileOutput {
                    written_to: out_path.display().to_string(),
                    bytes: generated.html.len(),
                    width_mode: generated.width_mode,
                    width_pct: generated.width_pct,
                    height_mode: generated.height_mode,
                    aspect_ratio: generated.aspect_ratio,
                    viewport_height_pct: generated.viewport_height_pct,
                };
                if json_out {
                    print_json(&summary)?;
                } else {
                    println!(
                        "Wrote responsive HTML template ({} bytes) to {}",
                        summary.bytes, summary.written_to
                    );
                }
            } else if json_out {
                print_json(&generated)?;
            } else {
                print!("{}", generated.html);
            }
        }

        HtmlAction::Attach {
            page_target,
            html_file,
            title,
            width_mode,
            width_pct,
            height_mode,
            aspect_ratio,
            height_pct,
            allow_network,
            parent_block,
            after,
            expected_version,
        } => {
            let raw_html = fs::read_to_string(html_file)?;
            if raw_html.trim().is_empty() {
                return Err(CliError::Validation(format!(
                    "HTML file '{}' is empty",
                    html_file.display()
                )));
            }

            let (mut store, _) = open_store_existing_writable(db_override, base_dir)?;
            let page = store.resolve_page(page_target)?;
            let adv = store.config().advanced.clone();

            let eff_title = title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| {
                    html_file
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                })
                .unwrap_or_else(|| "Interactive HTML Widget".to_string());

            let eff_width_mode: HtmlWidthMode =
                width_mode.map(Into::into).unwrap_or(HtmlWidthMode::ContentPct);
            let eff_width_pct = width_pct
                .unwrap_or(adv.html_default_width_pct)
                .clamp(20, 100);
            let eff_height_mode: HtmlHeightMode = height_mode
                .map(Into::into)
                .unwrap_or(adv.html_default_height_mode);

            let (norm_aspect_ratio, norm_viewport_height_pct) = match eff_height_mode {
                HtmlHeightMode::AspectRatio => {
                    let raw_ratio = aspect_ratio
                        .as_deref()
                        .unwrap_or(&adv.html_default_aspect_ratio);
                    let (_, _, normalized) = validate_aspect_ratio(raw_ratio)?;
                    (Some(normalized), None)
                }
                HtmlHeightMode::ViewportPct => {
                    let pct = height_pct
                        .unwrap_or(adv.html_default_viewport_height_pct)
                        .clamp(20, 100);
                    (None, Some(pct))
                }
                HtmlHeightMode::AutoHeight => (None, None),
            };

            let eff_allow_network = *allow_network || adv.html_allow_external_cdn;
            let html_bytes = raw_html.len();

            // Store nested under `props.html_embed` so the desktop TipTap editor
            // (`serializer.ts:418`) and FTS5 extractor (`repo/mod.rs:42`) consume it directly.
            let embed_obj = json!({
                "html": raw_html,
                "title": eff_title,
                "width_mode": eff_width_mode,
                "width_pct": eff_width_pct,
                "height_mode": eff_height_mode,
                "aspect_ratio": norm_aspect_ratio.clone().unwrap_or_else(|| adv.html_default_aspect_ratio.clone()),
                "viewport_height_pct": norm_viewport_height_pct.unwrap_or(adv.html_default_viewport_height_pct),
                "lock_fixed_px": false,
                "view_mode": "preview",
                "allow_external_cdn": eff_allow_network,
            });
            let props_json = json!({ "html_embed": embed_obj }).to_string();

            let (resolved_parent, sort_order) = compute_insert_location(
                &store,
                &page.id,
                parent_block.as_deref(),
                after.as_deref(),
            )?;

            let version_to_check = expected_version.unwrap_or(page.version);
            let res = store.insert_block(InsertBlockInput {
                page_id: page.id,
                expected_version: version_to_check,
                block: BlockUpsertInput {
                    id: None,
                    parent_block_id: resolved_parent,
                    block_type: "html_embed".to_string(),
                    sort_order,
                    props_json,
                    content_json: "[]".to_string(),
                    plain_text: Some(format!("{eff_title} HTML Embed")),
                },
                source: SnapshotSource::Cli,
                snapshot_note: Some(format!("cli: html attach '{eff_title}'")),
            })?;

            let block_id = res
                .block
                .as_ref()
                .map(|b| b.id.clone())
                .unwrap_or_default();

            let out = HtmlAttachOutput {
                page_id: res.page_id,
                new_version: res.new_version,
                block_id,
                title: eff_title,
                width_mode: eff_width_mode,
                width_pct: eff_width_pct,
                height_mode: eff_height_mode,
                aspect_ratio: norm_aspect_ratio,
                viewport_height_pct: norm_viewport_height_pct,
                allow_external_cdn: eff_allow_network,
                html_bytes,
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
                    "Attached HTML '{}' ({} bytes) as block {} on page {} -> v{}{}",
                    out.title, out.html_bytes, out.block_id, out.page_id, out.new_version, snp
                );
            }
        }
    }

    Ok(())
}
