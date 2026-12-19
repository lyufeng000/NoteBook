use std::collections::HashMap;
use std::path::Path;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde_json::Value;

use crate::config::normalize_hex_color;
use crate::db::ReadTransactionGuard;
use crate::error::{CoreError, CoreResult};
use crate::io::{HtmlExportOptions, StaticExportResult};
use crate::models::{Block, Page, PageTreeNode};
use crate::paths::{atomic_write_file, validate_protected_output_file};
use crate::repo::{
    collect_descendant_page_ids, collect_explicit_asset_hashes_for_export,
    extract_nb_asset_url_hash, is_block_collapsed,
};
use crate::NotebookStore;

/// Export a single page, a sub-page tree, or the entire notebook as a self-contained,
/// 100% offline-capable single-file `.html` document.
///
/// Features preserved in the exported HTML:
/// - Clean reading typography with interactive Light / Dark theme toggle
/// - Interactive `<details>` / `<summary>` collapsible headings & toggles + Expand All / Collapse All
/// - Auto-generated TOC sidebar (and page navigation sidebar for multi-page exports)
/// - Offline LaTeX formula rendering (`nb-math-inline` / `nb-math-block` with `data-latex` preserved)
/// - Offline code syntax highlighting & one-click Copy button
/// - Inline base64 `data:<mime>;base64,...` images embedded from `asset_blobs`
/// - Sandboxed `iframe` (`sandbox="allow-scripts"`) with `srcdoc` & responsive sizing for `html_embed` blocks
pub fn export_html(
    store: &NotebookStore,
    dest_path: &Path,
    opts: &HtmlExportOptions,
) -> CoreResult<StaticExportResult> {
    // Validate destination and scope options BEFORE creating any directories or files.
    validate_protected_output_file(dest_path, store.db().path(), store.config_path())?;
    match opts.root_page_identifier.as_deref() {
        Some(raw) if raw.trim().is_empty() => {
            return Err(CoreError::Validation(
                "root_page_identifier cannot be blank when specified".into(),
            ));
        }
        None if !opts.include_children => {
            return Err(CoreError::Validation(
                "include_children=false requires a non-empty root_page_identifier".into(),
            ));
        }
        _ => {}
    }

    // Read page tree, blocks, and explicitly referenced assets under one consistent read transaction.
    let (pages_with_depth, blocks_by_page, total_blocks, asset_data_uris) = {
        let _read_tx = ReadTransactionGuard::begin(store.db().conn())?;

        // Collect ordered `(page, depth)` list.
        let pages_with_depth: Vec<(Page, usize)> = match opts.root_page_identifier.as_deref() {
            Some(ident) => {
                let root = store.resolve_page(ident.trim())?;
                if opts.include_children {
                    let desc_ids = collect_descendant_page_ids(store.db().conn(), &root.id, true)?;
                    let mut sub_pages = vec![root.clone()];
                    for id in desc_ids {
                        sub_pages.push(store.get_page(&id)?);
                    }
                    flatten_subtree_with_depth(&root.id, &sub_pages)
                } else {
                    vec![(root, 0)]
                }
            }
            None => {
                let workspace = store.get_workspace_tree()?;
                let mut out = Vec::new();
                for gt in workspace.groups {
                    flatten_tree_nodes(&gt.pages, 0, &mut out);
                }
                out
            }
        };

        if pages_with_depth.is_empty() {
            return Err(CoreError::Validation(
                "No active pages available to export".into(),
            ));
        }

        // Fetch blocks & ONLY explicitly referenced media assets (never arbitrary text SHA-256).
        let mut blocks_by_page: HashMap<String, Vec<Block>> =
            HashMap::with_capacity(pages_with_depth.len());
        let mut all_pages: Vec<Page> = Vec::with_capacity(pages_with_depth.len());
        let mut all_blocks: Vec<Block> = Vec::new();
        let mut total_blocks = 0_usize;

        for (page, _) in &pages_with_depth {
            let blocks = store.get_page_blocks(&page.id)?;
            total_blocks += blocks.len();
            all_pages.push(page.clone());
            all_blocks.extend(blocks.iter().cloned());
            blocks_by_page.insert(page.id.clone(), blocks);
        }

        let explicit_hashes = collect_explicit_asset_hashes_for_export(&all_pages, &all_blocks);
        let mut sorted_hashes: Vec<String> = explicit_hashes.into_iter().collect();
        sorted_hashes.sort();

        // Inline all referenced assets as `data:<mime>;base64,...`, failing fast if any is missing.
        let mut asset_data_uris: HashMap<String, String> = HashMap::new();
        for hash in sorted_hashes {
            let blob = store.get_asset(&hash).map_err(|err| match err {
                CoreError::AssetNotFound { .. } => CoreError::Validation(format!(
                    "Export aborted: referenced image asset '{hash}' is missing from asset_blobs"
                )),
                other => other,
            })?;
            let b64 = BASE64_STANDARD.encode(&blob.data);
            asset_data_uris.insert(hash, format!("data:{};base64,{b64}", blob.meta.mime));
        }

        (pages_with_depth, blocks_by_page, total_blocks, asset_data_uris)
    };

    let page_names: HashMap<String, String> = pages_with_depth
        .iter()
        .map(|(p, _)| (p.id.clone(), p.name.clone()))
        .collect();
    let page_icons: HashMap<String, String> = pages_with_depth
        .iter()
        .filter_map(|(p, _)| p.icon.clone().map(|ic| (p.id.clone(), ic)))
        .collect();

    let doc_title = opts
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            if pages_with_depth.len() == 1 {
                pages_with_depth[0].0.name.clone()
            } else {
                format!("{} — NoteBook Export", pages_with_depth[0].0.name)
            }
        });

    let initial_theme = match opts.initial_theme.as_deref() {
        Some("dark") => "dark",
        _ => "light",
    };

    let block_colors_css = build_block_colors_css(&store.config().block_colors);

    let multi_page = pages_with_depth.len() > 1;
    let first_page_id = pages_with_depth[0].0.id.clone();

    // Build navigation sidebar list for multi-page exports.
    let mut nav_html = String::new();
    if multi_page {
        nav_html.push_str("<aside class=\"nb-sidebar\" aria-label=\"Pages\"><div class=\"nb-sidebar-title\">页面目录</div><nav class=\"nb-page-nav\">");
        for (idx, (page, depth)) in pages_with_depth.iter().enumerate() {
            let active_cls = if idx == 0 { " is-active" } else { "" };
            let indent = (*depth).min(6) * 14;
            let icon_inner = render_page_icon_inner(page.icon.as_deref(), Some("📄"));
            nav_html.push_str(&format!(
                "<button type=\"button\" class=\"nb-nav-item{active_cls}\" data-page-target=\"{}\" style=\"padding-left:{}px\"><span class=\"nb-nav-icon nb-icon-box\" aria-hidden=\"true\">{icon_inner}</span><span class=\"nb-nav-label\">{}</span></button>",
                escape_html_attr(&page.id),
                12 + indent,
                escape_html(&page.name)
            ));
        }
        nav_html.push_str("</nav></aside>");
    }

    // Render every page article.
    let render_ctx = ExportRenderContext {
        page_names: &page_names,
        page_icons: &page_icons,
        asset_data_uris: &asset_data_uris,
        initial_theme,
    };
    let mut articles_html = String::new();
    for (idx, (page, _)) in pages_with_depth.iter().enumerate() {
        let blocks = blocks_by_page
            .get(&page.id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let rendered_blocks = render_blocks_html(blocks, &render_ctx);
        let hidden_attr = if idx == 0 { "" } else { " hidden" };
        let width_cls = if page.full_width {
            " is-full-width"
        } else {
            ""
        };
        let icon_inner = render_page_icon_inner(page.icon.as_deref(), None);
        let icon_html = if icon_inner.is_empty() {
            String::new()
        } else {
            format!(
                "<span class=\"nb-page-icon nb-icon-box\" aria-hidden=\"true\">{icon_inner}</span>"
            )
        };

        articles_html.push_str(&format!(
            "<article class=\"nb-article{width_cls}\" id=\"page-{}\" data-page-id=\"{}\"{hidden_attr}>\n  <header class=\"nb-page-header\">{icon_html}<h1 class=\"nb-page-title\">{}</h1></header>\n  <div class=\"nb-page-body\">\n{rendered_blocks}\n  </div>\n</article>\n",
            escape_html_attr(&page.id),
            escape_html_attr(&page.id),
            escape_html(&page.name)
        ));
    }

    let html = format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN" data-nb-theme="{initial_theme}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="icon" type="image/svg+xml" href="{favicon_data_uri}" />
  <title>{title}</title>
  <style>
{styles}{block_colors_css}
  </style>
</head>
<body>
  <header class="nb-topbar">
    <div class="nb-topbar-left">
      <span class="nb-brand">{brand_mark_svg}<span>NoteBook</span></span>
      <span class="nb-doc-title">{title}</span>
    </div>
    <div class="nb-topbar-actions">
      <button type="button" id="nb-expand-all" class="nb-btn">全部展开</button>
      <button type="button" id="nb-collapse-all" class="nb-btn">全部折叠</button>
      <button type="button" id="nb-theme-toggle" class="nb-btn">切换主题</button>
    </div>
  </header>

  <div class="nb-shell{multi_cls}">
    {nav_html}
    <main class="nb-main" id="nb-main">
      {articles_html}
    </main>
    <aside class="nb-toc-rail" aria-label="Table of contents">
      <div class="nb-toc-title">本页大纲</div>
      <nav id="nb-toc-list" class="nb-toc-list"></nav>
    </aside>
  </div>

  <script>
    window.__NB_INITIAL_PAGE_ID__ = {first_page_json};
{runtime_script}
  </script>
</body>
</html>
"#,
        title = escape_html(&doc_title),
        favicon_data_uri = STATIC_EXPORT_FAVICON_DATA_URI,
        brand_mark_svg = STATIC_EXPORT_BRAND_SVG,
        styles = STATIC_EXPORT_CSS,
        block_colors_css = block_colors_css,
        multi_cls = if multi_page { " has-sidebar" } else { "" },
        runtime_script = STATIC_EXPORT_JS,
        first_page_json = serde_json::to_string(&first_page_id)?
            .replace('<', "\\u003c")
            .replace('>', "\\u003e")
            .replace('&', "\\u0026"),
    );

    atomic_write_file(dest_path, html.as_bytes())?;

    Ok(StaticExportResult {
        format: "html".to_string(),
        output_path: dest_path.to_string_lossy().into_owned(),
        page_count: pages_with_depth.len(),
        block_count: total_blocks,
        asset_count: asset_data_uris.len(),
        total_bytes: html.len() as u64,
    })
}

fn flatten_tree_nodes(nodes: &[PageTreeNode], depth: usize, out: &mut Vec<(Page, usize)>) {
    for node in nodes {
        out.push((node.page.clone(), depth));
        flatten_tree_nodes(&node.children, depth + 1, out);
    }
}

fn flatten_subtree_with_depth(root_id: &str, pages: &[Page]) -> Vec<(Page, usize)> {
    let mut by_parent: HashMap<Option<String>, Vec<Page>> = HashMap::new();
    let mut root_page = None;
    for p in pages {
        if p.id == root_id {
            root_page = Some(p.clone());
        } else {
            by_parent
                .entry(p.parent_id.clone())
                .or_default()
                .push(p.clone());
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

    let mut out = Vec::new();
    fn walk(
        page: Page,
        depth: usize,
        map: &HashMap<Option<String>, Vec<Page>>,
        out: &mut Vec<(Page, usize)>,
    ) {
        let pid = page.id.clone();
        out.push((page, depth));
        if let Some(kids) = map.get(&Some(pid)) {
            for kid in kids {
                walk(kid.clone(), depth + 1, map, out);
            }
        }
    }

    if let Some(rp) = root_page {
        walk(rp, 0, &by_parent, &mut out);
    }
    out
}

struct ExportRenderContext<'a> {
    page_names: &'a HashMap<String, String>,
    page_icons: &'a HashMap<String, String>,
    asset_data_uris: &'a HashMap<String, String>,
    initial_theme: &'a str,
}

fn render_blocks_html(blocks: &[Block], ctx: &ExportRenderContext<'_>) -> String {
    let mut by_parent: HashMap<Option<String>, Vec<&Block>> = HashMap::new();
    for b in blocks {
        by_parent
            .entry(b.parent_block_id.clone())
            .or_default()
            .push(b);
    }
    for list in by_parent.values_mut() {
        list.sort_by(|a, b| {
            a.sort_order
                .partial_cmp(&b.sort_order)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.id.cmp(&b.id))
        });
    }

    let mut out = String::new();
    if let Some(roots) = by_parent.get(&None) {
        for b in roots {
            out.push_str(&render_block_html(b, &by_parent, ctx));
            out.push('\n');
        }
    }
    out
}

fn render_block_html(
    block: &Block,
    by_parent: &HashMap<Option<String>, Vec<&Block>>,
    ctx: &ExportRenderContext<'_>,
) -> String {
    let page_names = ctx.page_names;
    let page_icons = ctx.page_icons;
    let asset_data_uris = ctx.asset_data_uris;
    let initial_theme = ctx.initial_theme;
    let props = block.props_value();
    let content = block.content_value();
    let children = by_parent
        .get(&Some(block.id.clone()))
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let render_children = || -> String {
        children
            .iter()
            .map(|c| render_block_html(c, by_parent, ctx))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let blk_id_attr = escape_html_attr(&block.id);

    match block.block_type.as_str() {
        "paragraph" => {
            let inner = render_inline_html(&content, &block.plain_text, page_names);
            format!("<p id=\"blk-{blk_id_attr}\" class=\"nb-p\">{inner}</p>")
        }

        "heading" => {
            let level = props
                .get("level")
                .and_then(Value::as_u64)
                .unwrap_or(1)
                .clamp(1, 4);
            let inner = render_inline_html(&content, &block.plain_text, page_names);
            format!(
                "<h{level} id=\"blk-{blk_id_attr}\" class=\"nb-h nb-h{level}\" data-toc-heading=\"{level}\">{inner}</h{level}>"
            )
        }

        "toggle_heading" | "toggle" => {
            let collapsed = is_block_collapsed(&block.props_json);
            let open_attr = if collapsed { "" } else { " open" };
            let inner = render_inline_html(&content, &block.plain_text, page_names);
            let child_html = render_children();
            if block.block_type == "toggle_heading" {
                let level = props
                    .get("level")
                    .and_then(Value::as_u64)
                    .unwrap_or(2)
                    .clamp(1, 4);
                format!(
                    "<details id=\"blk-{blk_id_attr}\" class=\"nb-toggle nb-toggle-h{level}\"{open_attr}><summary class=\"nb-toggle-summary\"><span class=\"nb-caret\" aria-hidden=\"true\"></span><h{level} class=\"nb-h nb-h{level} nb-toggle-heading-text\" data-toc-heading=\"{level}\">{inner}</h{level}></summary><div class=\"nb-toggle-body\">{child_html}</div></details>"
                )
            } else {
                format!(
                    "<details id=\"blk-{blk_id_attr}\" class=\"nb-toggle\"{open_attr}><summary class=\"nb-toggle-summary\"><span class=\"nb-caret\" aria-hidden=\"true\"></span><span class=\"nb-toggle-title\">{inner}</span></summary><div class=\"nb-toggle-body\">{child_html}</div></details>"
                )
            }
        }

        "callout" => {
            let icon = props.get("icon").and_then(Value::as_str).unwrap_or("💡");
            let bg_attrs = format_bg_color_attrs(props.get("bg_color").and_then(Value::as_str));
            let title_html = render_inline_html(&content, &block.plain_text, page_names);
            let child_html = render_children();
            format!(
                "<aside id=\"blk-{blk_id_attr}\" class=\"nb-callout {}\"{}><div class=\"nb-callout-icon\">{}</div><div class=\"nb-callout-content\"><div class=\"nb-callout-title\">{title_html}</div>{child_html}</div></aside>",
                bg_attrs.class_name,
                bg_attrs.extra_attrs,
                escape_html(icon)
            )
        }

        "quote" => {
            let bg_attrs = format_bg_color_attrs(props.get("bg_color").and_then(Value::as_str));
            let inner = render_inline_html(&content, &block.plain_text, page_names);
            let child_html = render_children();
            format!(
                "<blockquote id=\"blk-{blk_id_attr}\" class=\"nb-quote {}\"{}><p>{inner}</p>{child_html}</blockquote>",
                bg_attrs.class_name,
                bg_attrs.extra_attrs
            )
        }

        "divider" => format!("<hr id=\"blk-{blk_id_attr}\" class=\"nb-divider\" />"),

        "code_block" => {
            let lang = props
                .get("language")
                .and_then(Value::as_str)
                .unwrap_or("plaintext");
            let raw_code = extract_code_text(&content, &block.plain_text);
            let bg_attrs = format_bg_color_attrs(props.get("bg_color").and_then(Value::as_str));
            let bg_cls = if bg_attrs.class_name == "nb-bg-default" {
                String::new()
            } else {
                format!(" {}", bg_attrs.class_name)
            };
            format!(
                "<div id=\"blk-{blk_id_attr}\" class=\"nb-code-wrap{bg_cls}\"{}><div class=\"nb-code-bar\"><span class=\"nb-code-lang\">{}</span><button type=\"button\" class=\"nb-copy-btn\">复制代码</button></div><pre class=\"nb-code\"><code data-lang=\"{}\">{}</code></pre></div>",
                bg_attrs.extra_attrs,
                escape_html(lang),
                escape_html_attr(lang),
                escape_html(&raw_code)
            )
        }

        "math_block" => {
            let latex = props
                .get("latex")
                .and_then(Value::as_str)
                .unwrap_or(&block.plain_text)
                .trim();
            let bg_attrs = format_bg_color_attrs(props.get("bg_color").and_then(Value::as_str));
            let bg_cls = if bg_attrs.class_name == "nb-bg-default" {
                String::new()
            } else {
                format!(" {}", bg_attrs.class_name)
            };
            format!(
                "<div id=\"blk-{blk_id_attr}\" class=\"nb-math-block{bg_cls}\" data-latex=\"{}\"{}>$${}$$</div>",
                escape_html_attr(latex),
                bg_attrs.extra_attrs,
                escape_html(latex)
            )
        }

        "bullet_list" | "ordered_list" => {
            let tag = if block.block_type == "ordered_list" {
                "ol"
            } else {
                "ul"
            };
            let items_html = render_list_html(
                &content,
                &block.plain_text,
                block.block_type == "ordered_list",
                page_names,
            );
            format!("<{tag} id=\"blk-{blk_id_attr}\" class=\"nb-list\">{items_html}</{tag}>")
        }

        "table" => render_table_html(&blk_id_attr, &content, &props, page_names),

        "image" => {
            let width_pct = props
                .get("width_pct")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .clamp(10, 100);
            let caption = props
                .get("caption")
                .and_then(Value::as_str)
                .unwrap_or(&block.plain_text);
            let src = props
                .get("asset_hash")
                .or_else(|| props.get("assetHash"))
                .and_then(Value::as_str)
                .and_then(|h| {
                    let key = extract_nb_asset_url_hash(h)
                        .unwrap_or_else(|| h.trim().to_ascii_lowercase());
                    asset_data_uris.get(&key).cloned()
                })
                .or_else(|| {
                    props.get("src").and_then(Value::as_str).and_then(|raw| {
                        if let Some(h) = extract_nb_asset_url_hash(raw) {
                            asset_data_uris.get(&h).cloned()
                        } else {
                            sanitize_image_src(raw).map(String::from)
                        }
                    })
                })
                .unwrap_or_default();
            let caption_html = if caption.trim().is_empty() {
                String::new()
            } else {
                format!("<figcaption>{}</figcaption>", escape_html(caption))
            };
            format!(
                "<figure id=\"blk-{blk_id_attr}\" class=\"nb-figure\" style=\"width:{width_pct}%\"><img src=\"{}\" alt=\"{}\" loading=\"lazy\" />{caption_html}</figure>",
                escape_html_attr(&src),
                escape_html_attr(caption)
            )
        }

        "subpage_link" | "subpage" | "page_link" => {
            let target_id = props
                .get("target_page_id")
                .or_else(|| props.get("targetPageId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let label = page_names
                .get(target_id)
                .map(String::as_str)
                .or_else(|| props.get("target_page_name").and_then(Value::as_str))
                .unwrap_or(&block.plain_text);
            let target_icon = page_icons
                .get(target_id)
                .map(String::as_str)
                .or_else(|| props.get("icon").and_then(Value::as_str));
            let icon_inner = render_page_icon_inner(target_icon, Some("📄"));
            if !target_id.is_empty() && page_names.contains_key(target_id) {
                format!(
                    "<a id=\"blk-{blk_id_attr}\" class=\"nb-subpage-card\" href=\"#page-{}\" data-page-target=\"{}\"><span class=\"nb-subpage-icon nb-icon-box\" aria-hidden=\"true\">{icon_inner}</span><span>{}</span></a>",
                    escape_html_attr(target_id),
                    escape_html_attr(target_id),
                    escape_html(label)
                )
            } else {
                format!(
                    "<div id=\"blk-{blk_id_attr}\" class=\"nb-subpage-card\"><span class=\"nb-subpage-icon nb-icon-box\" aria-hidden=\"true\">{icon_inner}</span><span>{}</span></div>",
                    escape_html(label)
                )
            }
        }

        "toc" => format!(
            "<div id=\"blk-{blk_id_attr}\" class=\"nb-inline-toc\" data-inline-toc=\"true\"></div>"
        ),

        "html_embed" => render_html_embed(&blk_id_attr, &props, initial_theme),

        _ => {
            let inner = render_inline_html(&content, &block.plain_text, page_names);
            format!("<p id=\"blk-{blk_id_attr}\" class=\"nb-p\">{inner}</p>")
        }
    }
}

fn render_html_embed(blk_id_attr: &str, props: &Value, initial_theme: &str) -> String {
    let embed = props.get("html_embed").unwrap_or(props);
    let title = embed
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Interactive HTML");
    let raw_html = embed.get("html").and_then(Value::as_str).unwrap_or("");
    let allow_external_cdn = embed
        .get("allow_external_cdn")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let width_mode = embed
        .get("width_mode")
        .and_then(Value::as_str)
        .unwrap_or("content_pct");
    let width_pct = embed
        .get("width_pct")
        .and_then(Value::as_u64)
        .unwrap_or(100)
        .clamp(20, 100);
    let height_mode = embed
        .get("height_mode")
        .and_then(Value::as_str)
        .unwrap_or("aspect_ratio");
    let aspect_ratio = embed
        .get("aspect_ratio")
        .and_then(Value::as_str)
        .unwrap_or("16:9");
    let viewport_height_pct = embed
        .get("viewport_height_pct")
        .and_then(Value::as_u64)
        .unwrap_or(65)
        .clamp(20, 100);
    let height_px = embed.get("height_px").and_then(Value::as_u64);

    let stage_style = match height_mode {
        "viewport_pct" => format!("height: {viewport_height_pct}vh; min-height: 240px;"),
        "auto_height" => "height: 360px; min-height: 140px;".to_string(),
        "fixed_px" => format!("height: {}px;", height_px.unwrap_or(360).clamp(120, 2400)),
        _ => {
            let css_ratio = crate::html_template::validate_aspect_ratio(aspect_ratio)
                .map(|(w, h, _)| format!("{w} / {h}"))
                .unwrap_or_else(|_| "16 / 9".to_string());
            format!("aspect-ratio: {css_ratio}; min-height: 220px;")
        }
    };

    let (wrap_cls, wrap_style) = if width_mode == "viewport_pct" {
        (
            "nb-embed-wrap is-viewport-width",
            format!("--nb-embed-vw:{width_pct}vw"),
        )
    } else {
        ("nb-embed-wrap", format!("width:{width_pct}%"))
    };

    let srcdoc = inject_export_iframe_bridge(raw_html, initial_theme, allow_external_cdn);
    format!(
        "<section id=\"blk-{blk_id_attr}\" class=\"{wrap_cls}\" style=\"{wrap_style}\" data-height-mode=\"{}\"><div class=\"nb-embed-bar\"><span>{}</span><span class=\"nb-embed-meta\">{}% · {}</span></div><div class=\"nb-embed-stage\" style=\"{stage_style}\"><iframe class=\"nb-embed-iframe\" sandbox=\"allow-scripts allow-forms allow-popups\" srcdoc=\"{}\" title=\"{}\"></iframe></div></section>",
        escape_html_attr(height_mode),
        escape_html(title),
        width_pct,
        escape_html(height_mode),
        escape_html_attr(&srcdoc),
        escape_html_attr(title)
    )
}

const EMBED_OFFLINE_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none';";

const EMBED_RESIZE_BRIDGE_SCRIPT: &str = r##"<script id="nb-host-resize-bridge">(function(){if(window.__nbExportResizeBridge)return;window.__nbExportResizeBridge=true;var lastH=-1;var raf=0;function report(){raf=0;try{var root=document.getElementById("nb-root")||document.body||document.documentElement;var body=document.body;var de=document.documentElement;var h=Math.ceil(Math.max(root.scrollHeight,body?body.scrollHeight:0,de?de.scrollHeight:0));if(h>0&&h!==lastH){lastH=h;window.parent.postMessage({type:"nb-html-embed-resize",height:h},"*");}}catch(_){}}function schedule(){if(!raf)raf=window.requestAnimationFrame?window.requestAnimationFrame(report):window.setTimeout(report,16);}if(typeof ResizeObserver!=="undefined"){var ro=new ResizeObserver(schedule);ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}window.addEventListener("load",schedule);window.addEventListener("resize",schedule);document.addEventListener("DOMContentLoaded",schedule);schedule();})();</script>"##;

#[derive(Debug, Clone)]
enum HtmlScanToken {
    Start { name: String, end: usize },
    End { name: String, start: usize },
}

fn find_html_tag_end(html: &str, from: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut quote: Option<u8> = None;
    let mut idx = from;
    while idx < bytes.len() {
        let b = bytes[idx];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return Some(idx + 1);
        }
        idx += 1;
    }
    None
}

fn find_closing_raw_tag(html: &str, from: usize, name: &str) -> Option<usize> {
    let lower = html[from..].to_ascii_lowercase();
    let needle = format!("</{name}");
    let bytes = lower.as_bytes();
    let mut cursor = 0_usize;
    while let Some(rel) = lower[cursor..].find(&needle) {
        let pos = cursor + rel;
        let after = pos + needle.len();
        match bytes.get(after) {
            None | Some(b'>') | Some(b'/') | Some(b' ') | Some(b'\t') | Some(b'\n')
            | Some(b'\r') => {
                return Some(from + pos);
            }
            _ => cursor = pos + 2,
        }
    }
    None
}

/// Lightweight HTML tokenizer that ignores comments, declarations, attribute text, and the raw
/// contents of script/style/textarea/title/iframe-like elements. Used only to locate real
/// HEAD / closing BODY tags for safe metadata injection.
fn scan_html_tokens(html: &str) -> Vec<HtmlScanToken> {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut tokens = Vec::new();
    let mut i = 0_usize;
    let mut template_depth = 0_usize;
    while i < len {
        let Some(rel) = html[i..].find('<') else {
            break;
        };
        i += rel;
        if html[i..].starts_with("<!--") {
            if let Some(end) = html[i + 4..].find("-->") {
                i += 4 + end + 3;
                continue;
            }
            break;
        }
        if html[i..].starts_with("<![CDATA[") {
            if let Some(end) = html[i + 9..].find("]]>") {
                i += 9 + end + 3;
                continue;
            }
            break;
        }
        if html[i..].starts_with("<?") || html[i..].starts_with("<!") {
            let Some(end) = find_html_tag_end(html, i + 2) else {
                break;
            };
            i = end;
            continue;
        }
        let closing = bytes.get(i + 1) == Some(&b'/');
        let mut p = i + if closing { 2 } else { 1 };
        if p >= len || !bytes[p].is_ascii_alphabetic() {
            i += 1;
            continue;
        }
        let name_start = p;
        while p < len
            && (bytes[p].is_ascii_alphanumeric() || matches!(bytes[p], b'-' | b':' | b'_'))
        {
            p += 1;
        }
        let name = html[name_start..p].to_ascii_lowercase();
        let Some(end) = find_html_tag_end(html, p) else {
            break;
        };
        if name == "template" {
            if closing {
                template_depth = template_depth.saturating_sub(1);
            } else {
                template_depth += 1;
            }
            i = end;
            continue;
        }
        if template_depth == 0 {
            if closing {
                tokens.push(HtmlScanToken::End {
                    name: name.clone(),
                    start: i,
                });
            } else {
                tokens.push(HtmlScanToken::Start {
                    name: name.clone(),
                    end,
                });
            }
        }
        i = end;
        if !closing
            && matches!(
                name.as_str(),
                "script"
                    | "style"
                    | "textarea"
                    | "title"
                    | "xmp"
                    | "iframe"
                    | "noembed"
                    | "noframes"
                    | "plaintext"
            )
        {
            if name == "plaintext" {
                break;
            }
            if let Some(pos) = find_closing_raw_tag(html, i, &name) {
                i = pos;
            } else {
                break;
            }
        }
    }
    tokens
}

fn insert_resize_bridge(html: &str, script: &str) -> String {
    let tokens = scan_html_tokens(html);
    if let Some(tok) = tokens.iter().find_map(|t| match t {
        HtmlScanToken::End { name, start, .. } if name == "body" => Some(*start),
        _ => None,
    }) {
        let mut out = String::with_capacity(html.len() + script.len() + 2);
        out.push_str(&html[..tok]);
        out.push('\n');
        out.push_str(script);
        out.push('\n');
        out.push_str(&html[tok..]);
        return out;
    }
    if let Some(tok) = tokens.iter().rev().find_map(|t| match t {
        HtmlScanToken::End { name, start, .. } if name == "html" => Some(*start),
        _ => None,
    }) {
        let mut out = String::with_capacity(html.len() + script.len() + 2);
        out.push_str(&html[..tok]);
        out.push('\n');
        out.push_str(script);
        out.push('\n');
        out.push_str(&html[tok..]);
        return out;
    }
    format!("{html}\n{script}")
}

fn inject_export_iframe_bridge(raw_html: &str, theme: &str, allow_external_cdn: bool) -> String {
    let initial_vars = if theme == "dark" {
        "color-scheme:dark;--nb-bg:#0f172a;--nb-surface:#161b22;--nb-text:#f1f5f9;--nb-fg:#f1f5f9;--nb-muted:#94a3b8;--nb-border:rgba(148,163,184,0.24);--nb-accent:#60a5fa;"
    } else {
        "color-scheme:light;--nb-bg:#ffffff;--nb-surface:#f8fafc;--nb-text:#0f172a;--nb-fg:#0f172a;--nb-muted:#475569;--nb-border:rgba(148,163,184,0.32);--nb-accent:#2563eb;"
    };
    let theme_style = format!(
        r#"<style id="nb-host-theme-vars">:root{{{initial_vars}}}:root[data-nb-theme="light"]{{color-scheme:light;--nb-bg:#ffffff;--nb-surface:#f8fafc;--nb-text:#0f172a;--nb-fg:#0f172a;--nb-muted:#475569;--nb-border:rgba(148,163,184,0.32);--nb-accent:#2563eb;}}:root[data-nb-theme="dark"]{{color-scheme:dark;--nb-bg:#0f172a;--nb-surface:#161b22;--nb-text:#f1f5f9;--nb-fg:#f1f5f9;--nb-muted:#94a3b8;--nb-border:rgba(148,163,184,0.24);--nb-accent:#60a5fa;}}</style><script id="nb-export-theme-bridge">(function(){{if(window.__nbExportThemeBridge)return;window.__nbExportThemeBridge=true;window.addEventListener("message",function(ev){{var m=ev&&ev.data;if(!m||typeof m!=="object"||m.type!=="nb:theme")return;if(m.theme==="light"||m.theme==="dark")document.documentElement.setAttribute("data-nb-theme",m.theme);if(m.tokens&&typeof m.tokens==="object"){{var st=document.documentElement.style;for(var k in m.tokens){{if(k.indexOf("--nb-")===0&&typeof m.tokens[k]==="string")st.setProperty(k,m.tokens[k]);}}}}}});}})();</script>"#
    );
    let csp_meta = if allow_external_cdn {
        String::new()
    } else {
        format!(r#"<meta http-equiv="Content-Security-Policy" content="{EMBED_OFFLINE_CSP}" />"#)
    };
    let head_payload = format!("{csp_meta}\n{theme_style}");
    let trimmed = raw_html.trim();
    if trimmed.is_empty() {
        return format!(
            "<!doctype html><html data-nb-theme=\"{theme}\"><head><meta charset=\"utf-8\"/>{head_payload}</head><body>{EMBED_RESIZE_BRIDGE_SCRIPT}</body></html>"
        );
    }
    let with_resize = insert_resize_bridge(trimmed, EMBED_RESIZE_BRIDGE_SCRIPT);
    let tokens = scan_html_tokens(&with_resize);
    if let Some(head) = tokens.iter().find_map(|t| match t {
        HtmlScanToken::Start { name, end, .. } if name == "head" => Some(*end),
        _ => None,
    }) {
        let mut out = String::with_capacity(with_resize.len() + head_payload.len() + 4);
        out.push_str(&with_resize[..head]);
        out.push('\n');
        out.push_str(&head_payload);
        out.push('\n');
        out.push_str(&with_resize[head..]);
        return out;
    }
    if let Some(html_start) = tokens.iter().find_map(|t| match t {
        HtmlScanToken::Start { name, end, .. } if name == "html" => Some(*end),
        _ => None,
    }) {
        let head_block = format!("\n<head><meta charset=\"utf-8\"/>{head_payload}</head>");
        let mut out = String::with_capacity(with_resize.len() + head_block.len());
        out.push_str(&with_resize[..html_start]);
        out.push_str(&head_block);
        out.push_str(&with_resize[html_start..]);
        return out;
    }
    if tokens
        .iter()
        .any(|t| matches!(t, HtmlScanToken::Start { name, .. } if name == "body"))
    {
        return format!(
            "<!doctype html><html data-nb-theme=\"{theme}\"><head><meta charset=\"utf-8\"/>{head_payload}</head>{with_resize}</html>"
        );
    }
    format!(
        "<!doctype html><html data-nb-theme=\"{theme}\"><head><meta charset=\"utf-8\"/>{head_payload}</head><body>{with_resize}</body></html>"
    )
}

fn render_inline_html(
    content: &Value,
    fallback: &str,
    page_names: &HashMap<String, String>,
) -> String {
    let Some(arr) = content.as_array() else {
        return escape_html(fallback);
    };
    if arr.is_empty() {
        return escape_html(fallback);
    }

    let mut out = String::new();
    for node in arr {
        let ntype = node.get("type").and_then(Value::as_str).unwrap_or("");
        match ntype {
            "text" => {
                let raw = node.get("text").and_then(Value::as_str).unwrap_or("");
                let mut piece = escape_html(raw);
                if let Some(marks) = node.get("marks").and_then(Value::as_array) {
                    for mark in marks {
                        let mtype = mark.get("type").and_then(Value::as_str).unwrap_or("");
                        match mtype {
                            "code" => {
                                piece = format!("<code class=\"nb-inline-code\">{piece}</code>")
                            }
                            "bold" => piece = format!("<strong>{piece}</strong>"),
                            "italic" => piece = format!("<em>{piece}</em>"),
                            "underline" => piece = format!("<u>{piece}</u>"),
                            "strike" => piece = format!("<s>{piece}</s>"),
                            "highlight" => {
                                if let Some(color) = mark
                                    .get("attrs")
                                    .and_then(|a| a.get("color"))
                                    .and_then(Value::as_str)
                                    .and_then(sanitize_css_color)
                                {
                                    piece = format!(
                                        "<mark class=\"nb-mark\" style=\"background-color:{}\">{piece}</mark>",
                                        escape_html_attr(color)
                                    );
                                } else {
                                    piece = format!("<mark class=\"nb-mark\">{piece}</mark>");
                                }
                            }
                            "textStyle" => {
                                if let Some(color) = mark
                                    .get("attrs")
                                    .and_then(|a| a.get("color"))
                                    .and_then(Value::as_str)
                                    .and_then(sanitize_css_color)
                                {
                                    piece = format!(
                                        "<span style=\"color:{}\">{piece}</span>",
                                        escape_html_attr(color)
                                    );
                                }
                            }
                            "link" => {
                                let href = mark
                                    .get("attrs")
                                    .and_then(|a| a.get("href"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                if let Some(pid) = href.strip_prefix("nb-page://") {
                                    if page_names.contains_key(pid) {
                                        piece = format!(
                                            "<a class=\"nb-link\" href=\"#page-{}\" data-page-target=\"{}\">{piece}</a>",
                                            escape_html_attr(pid),
                                            escape_html_attr(pid)
                                        );
                                    } else {
                                        piece = format!(
                                            "<span class=\"nb-link-broken\">{piece}</span>"
                                        );
                                    }
                                } else if let Some(safe_href) = sanitize_link_href(href) {
                                    piece = format!(
                                        "<a class=\"nb-link\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\">{piece}</a>",
                                        escape_html_attr(safe_href)
                                    );
                                } else {
                                    piece =
                                        format!("<span class=\"nb-link-blocked\">{piece}</span>");
                                }
                            }
                            _ => {}
                        }
                    }
                }
                out.push_str(&piece);
            }
            "inlineMath" => {
                let latex = node
                    .get("attrs")
                    .and_then(|a| a.get("latex"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                out.push_str(&format!(
                    "<span class=\"nb-math-inline\" data-latex=\"{}\">${}$</span>",
                    escape_html_attr(latex),
                    escape_html(latex)
                ));
            }
            "hardBreak" => out.push_str("<br />"),
            "paragraph" => {
                if let Some(inner) = node.get("content") {
                    out.push_str(&render_inline_html(inner, "", page_names));
                }
            }
            _ => {}
        }
    }
    if out.is_empty() && !fallback.is_empty() {
        escape_html(fallback)
    } else {
        out
    }
}

fn render_list_node_html(node: &Value, page_names: &HashMap<String, String>) -> String {
    let ordered = node.get("type").and_then(Value::as_str) == Some("orderedList");
    let tag = if ordered { "ol" } else { "ul" };
    let items = node.get("content").and_then(Value::as_array);
    let inner = match items {
        Some(list) => render_list_items_html(list, page_names),
        None => String::new(),
    };
    format!("<{tag} class=\"nb-list\">{inner}</{tag}>")
}

fn render_list_items_html(items: &[Value], page_names: &HashMap<String, String>) -> String {
    let mut out = String::new();
    for item in items {
        if item.get("type").and_then(Value::as_str) == Some("listItem") {
            let mut inner = String::new();
            let mut inline_buf = String::new();
            if let Some(children) = item.get("content").and_then(Value::as_array) {
                for child in children {
                    match child.get("type").and_then(Value::as_str).unwrap_or("") {
                        "bulletList" | "orderedList" => {
                            if !inline_buf.is_empty() {
                                inner.push_str(&inline_buf);
                                inline_buf.clear();
                            }
                            inner.push_str(&render_list_node_html(child, page_names));
                        }
                        "text" => {
                            let rendered = render_inline_html(
                                &Value::Array(vec![child.clone()]),
                                "",
                                page_names,
                            );
                            if !rendered.is_empty() {
                                if !inline_buf.is_empty() {
                                    inline_buf.push(' ');
                                }
                                inline_buf.push_str(&rendered);
                            }
                        }
                        _ => {
                            let rendered = render_inline_html(
                                child.get("content").unwrap_or(&Value::Null),
                                "",
                                page_names,
                            );
                            if !rendered.is_empty() {
                                if !inline_buf.is_empty() {
                                    inline_buf.push(' ');
                                }
                                inline_buf.push_str(&rendered);
                            }
                        }
                    }
                }
            }
            if !inline_buf.is_empty() {
                inner.push_str(&inline_buf);
            }
            out.push_str(&format!("<li>{inner}</li>"));
        } else {
            let inner = render_inline_html(&Value::Array(vec![item.clone()]), "", page_names);
            if !inner.is_empty() {
                out.push_str(&format!("<li>{inner}</li>"));
            }
        }
    }
    out
}

fn render_list_html(
    content: &Value,
    fallback: &str,
    ordered: bool,
    page_names: &HashMap<String, String>,
) -> String {
    let Some(arr) = content.as_array() else {
        let tag = if ordered { "ol" } else { "ul" };
        let items = fallback
            .lines()
            .map(|l| format!("<li>{}</li>", escape_html(l)))
            .collect::<Vec<_>>()
            .join("");
        return format!("<{tag} class=\"nb-list\">{items}</{tag}>");
    };
    render_list_items_html(arr, page_names)
}

fn render_table_html(
    blk_id_attr: &str,
    content: &Value,
    props: &Value,
    page_names: &HashMap<String, String>,
) -> String {
    let mut head_html = String::new();
    let mut body_html = String::new();

    if let Some(arr) = content.as_array() {
        for (row_idx, row_val) in arr.iter().enumerate() {
            if row_val.get("type").and_then(Value::as_str) != Some("tableRow") {
                continue;
            }
            let Some(cells) = row_val.get("content").and_then(Value::as_array) else {
                continue;
            };
            let is_header = row_idx == 0
                && cells
                    .iter()
                    .all(|c| c.get("type").and_then(Value::as_str) == Some("tableHeader"));
            let mut row_html = String::from("<tr>");
            for cell in cells {
                let tag = if cell.get("type").and_then(Value::as_str) == Some("tableHeader") {
                    "th"
                } else {
                    "td"
                };
                let inner = cell
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|paras| {
                        paras
                            .iter()
                            .map(|p| {
                                render_inline_html(
                                    p.get("content").unwrap_or(&Value::Null),
                                    "",
                                    page_names,
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("<br />")
                    })
                    .unwrap_or_default();
                row_html.push_str(&format!("<{tag}>{inner}</{tag}>"));
            }
            row_html.push_str("</tr>");
            if is_header {
                head_html.push_str(&row_html);
            } else {
                body_html.push_str(&row_html);
            }
        }
    }

    if head_html.is_empty() && body_html.is_empty() {
        if let Some(table_data) = props.get("table_data").and_then(Value::as_array) {
            for (r_idx, r) in table_data.iter().enumerate() {
                if let Some(cells) = r.as_array() {
                    let tag = if r_idx == 0 { "th" } else { "td" };
                    let mut row_html = String::from("<tr>");
                    for c in cells {
                        row_html.push_str(&format!(
                            "<{tag}>{}</{tag}>",
                            escape_html(c.as_str().unwrap_or(""))
                        ));
                    }
                    row_html.push_str("</tr>");
                    if r_idx == 0 {
                        head_html.push_str(&row_html);
                    } else {
                        body_html.push_str(&row_html);
                    }
                }
            }
        }
    }

    format!(
        "<div id=\"blk-{blk_id_attr}\" class=\"nb-table-wrap\"><table class=\"nb-table\"><thead>{head_html}</thead><tbody>{body_html}</tbody></table></div>"
    )
}

fn extract_code_text(content: &Value, fallback: &str) -> String {
    if let Some(arr) = content.as_array() {
        let mut out = String::new();
        for node in arr {
            if let Some(t) = node.get("text").and_then(Value::as_str) {
                out.push_str(t);
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    fallback.to_string()
}

fn sanitize_page_icon_url(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))?;
    if rest.is_empty() || rest.starts_with(['/', '?', '#', ':']) {
        return None;
    }
    Some(trimmed)
}

fn is_blocked_icon_scheme(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("javascript:")
        || lower.starts_with("vbscript:")
        || lower.starts_with("data:")
        || lower.starts_with("file:")
}

fn render_page_icon_inner(icon: Option<&str>, fallback: Option<&str>) -> String {
    let trimmed = icon.map(str::trim).filter(|s| !s.is_empty());
    match trimmed {
        Some(raw) => {
            if let Some(safe_url) = sanitize_page_icon_url(raw) {
                format!(
                    "<img class=\"nb-icon-img\" src=\"{}\" alt=\"\" referrerpolicy=\"no-referrer\" loading=\"lazy\" />",
                    escape_html_attr(safe_url)
                )
            } else if is_blocked_icon_scheme(raw) {
                fallback.map(escape_html).unwrap_or_default()
            } else {
                escape_html(raw)
            }
        }
        None => fallback.map(escape_html).unwrap_or_default(),
    }
}

enum SanitizedBgColor {
    Preset(&'static str),
    Custom(String),
}

struct BgColorHtmlAttrs {
    class_name: String,
    extra_attrs: String,
}

fn parse_hex_rgb(hex: &str) -> Option<(u8, u8, u8)> {
    let raw = hex.strip_prefix('#')?;
    if raw.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&raw[0..2], 16).ok()?;
    let g = u8::from_str_radix(&raw[2..4], 16).ok()?;
    let b = u8::from_str_radix(&raw[4..6], 16).ok()?;
    Some((r, g, b))
}

fn rgb_to_hsl(r: u8, g: u8, b: u8) -> (f64, f64, f64) {
    let r = f64::from(r) / 255.0;
    let g = f64::from(g) / 255.0;
    let b = f64::from(b) / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.0;
    if (max - min).abs() < f64::EPSILON {
        return (0.0, 0.0, l);
    }
    let d = max - min;
    let s = if l > 0.5 {
        d / (2.0 - max - min)
    } else {
        d / (max + min)
    };
    let mut h = if (max - r).abs() < f64::EPSILON {
        (g - b) / d + if g < b { 6.0 } else { 0.0 }
    } else if (max - g).abs() < f64::EPSILON {
        (b - r) / d + 2.0
    } else {
        (r - g) / d + 4.0
    };
    h /= 6.0;
    (h, s, l)
}

fn sanitize_bg_color(raw: Option<&str>) -> SanitizedBgColor {
    let val = raw.unwrap_or("default").trim();
    match val {
        "default" | "" => SanitizedBgColor::Preset("default"),
        "gray" => SanitizedBgColor::Preset("gray"),
        "brown" => SanitizedBgColor::Preset("brown"),
        "orange" => SanitizedBgColor::Preset("orange"),
        "yellow" => SanitizedBgColor::Preset("yellow"),
        "green" => SanitizedBgColor::Preset("green"),
        "blue" => SanitizedBgColor::Preset("blue"),
        "purple" => SanitizedBgColor::Preset("purple"),
        "pink" => SanitizedBgColor::Preset("pink"),
        "red" => SanitizedBgColor::Preset("red"),
        other => match normalize_hex_color(other) {
            Some(hex) => SanitizedBgColor::Custom(hex),
            None => SanitizedBgColor::Preset("default"),
        },
    }
}

fn relative_luminance(r: u8, g: u8, b: u8) -> f64 {
    let linearize = |c: u8| {
        let s = f64::from(c) / 255.0;
        if s <= 0.03928 {
            s / 12.92
        } else {
            ((s + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
}

fn format_bg_color_attrs(raw: Option<&str>) -> BgColorHtmlAttrs {
    match sanitize_bg_color(raw) {
        SanitizedBgColor::Preset(name) => BgColorHtmlAttrs {
            class_name: format!("nb-bg-{name}"),
            extra_attrs: String::new(),
        },
        SanitizedBgColor::Custom(hex) => {
            let is_pastel = parse_hex_rgb(&hex)
                .map(|(r, g, b)| {
                    rgb_to_hsl(r, g, b).2 >= 0.84 || relative_luminance(r, g, b) >= 0.76
                })
                .unwrap_or(false);
            let tone = if is_pastel { "pastel" } else { "vivid" };
            BgColorHtmlAttrs {
                class_name: "nb-bg-custom".to_string(),
                extra_attrs: format!(" data-bg-tone=\"{tone}\" style=\"--nb-custom-bg:{hex}\""),
            }
        }
    }
}

fn hsl_to_rgb_export(h: f64, s: f64, l: f64) -> (u8, u8, u8) {
    if s <= f64::EPSILON {
        let v = (l * 255.0).round().clamp(0.0, 255.0) as u8;
        return (v, v, v);
    }
    fn hue_to_rgb(p: f64, q: f64, mut t: f64) -> f64 {
        if t < 0.0 {
            t += 1.0;
        }
        if t > 1.0 {
            t -= 1.0;
        }
        if t < 1.0 / 6.0 {
            return p + (q - p) * 6.0 * t;
        }
        if t < 0.5 {
            return q;
        }
        if t < 2.0 / 3.0 {
            return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
        }
        p
    }
    let q = if l < 0.5 {
        l * (1.0 + s)
    } else {
        l + s - l * s
    };
    let p = 2.0 * l - q;
    let r = (hue_to_rgb(p, q, h + 1.0 / 3.0) * 255.0)
        .round()
        .clamp(0.0, 255.0) as u8;
    let g = (hue_to_rgb(p, q, h) * 255.0).round().clamp(0.0, 255.0) as u8;
    let b = (hue_to_rgb(p, q, h - 1.0 / 3.0) * 255.0)
        .round()
        .clamp(0.0, 255.0) as u8;
    (r, g, b)
}

fn build_block_bg_var_pair(hex: &str) -> (String, String, String) {
    let is_pastel = parse_hex_rgb(hex)
        .map(|(r, g, b)| rgb_to_hsl(r, g, b).2 >= 0.84 || relative_luminance(r, g, b) >= 0.76)
        .unwrap_or(false);
    let light_bg = if is_pastel {
        hex.to_string()
    } else {
        format!("color-mix(in srgb, {hex} 14%, var(--nb-bg))")
    };
    let dark_bg = format!("color-mix(in srgb, {hex} 20%, var(--nb-bg))");
    let border = format!("color-mix(in srgb, {hex} 32%, var(--nb-border))");
    (light_bg, dark_bg, border)
}

fn build_block_colors_css(cfg: &crate::config::BlockColorsConfig) -> String {
    let mut light_vars = String::new();
    let mut dark_vars = String::new();

    if let Some(hex) = normalize_hex_color(&cfg.quote_bg) {
        let (l_bg, d_bg, border) = build_block_bg_var_pair(&hex);
        light_vars.push_str(&format!(
            "--nb-default-quote-bg:{l_bg};--nb-default-quote-box-border:{border};"
        ));
        dark_vars.push_str(&format!(
            "--nb-default-quote-bg:{d_bg};--nb-default-quote-box-border:{border};"
        ));
    }
    if let Some(hex) = normalize_hex_color(&cfg.quote_border) {
        light_vars.push_str(&format!("--nb-default-quote-bar:{hex};"));
        let dark_hex = parse_hex_rgb(&hex)
            .map(|(r, g, b)| {
                let (h, s, l) = rgb_to_hsl(r, g, b);
                if l < 0.58 {
                    let (dr, dg, db) = hsl_to_rgb_export(h, s.clamp(0.0, 0.92), 0.66);
                    format!("#{dr:02x}{dg:02x}{db:02x}")
                } else {
                    hex.clone()
                }
            })
            .unwrap_or_else(|| hex.clone());
        dark_vars.push_str(&format!("--nb-default-quote-bar:{dark_hex};"));
    }
    if let Some(hex) = normalize_hex_color(&cfg.callout_bg) {
        let (l_bg, d_bg, border) = build_block_bg_var_pair(&hex);
        light_vars.push_str(&format!(
            "--nb-default-callout-bg:{l_bg};--nb-default-callout-border:{border};"
        ));
        dark_vars.push_str(&format!(
            "--nb-default-callout-bg:{d_bg};--nb-default-callout-border:{border};"
        ));
    }
    if let Some(hex) = normalize_hex_color(&cfg.code_bg) {
        let (l_bg, d_bg, border) = build_block_bg_var_pair(&hex);
        light_vars.push_str(&format!(
            "--nb-default-code-bg:{l_bg};--nb-default-code-border:{border};"
        ));
        dark_vars.push_str(&format!(
            "--nb-default-code-bg:{d_bg};--nb-default-code-border:{border};"
        ));
    }
    if let Some(hex) = normalize_hex_color(&cfg.math_bg) {
        let (l_bg, d_bg, border) = build_block_bg_var_pair(&hex);
        light_vars.push_str(&format!(
            "--nb-default-math-bg:{l_bg};--nb-default-math-border:{border};"
        ));
        dark_vars.push_str(&format!(
            "--nb-default-math-bg:{d_bg};--nb-default-math-border:{border};"
        ));
    }
    if let Some(hex) = normalize_hex_color(&cfg.inline_code_color) {
        light_vars.push_str(&format!("--nb-inline-code-color:{hex};"));
        let dark_hex = parse_hex_rgb(&hex)
            .map(|(r, g, b)| {
                let (h, s, l) = rgb_to_hsl(r, g, b);
                if l < 0.58 {
                    let (dr, dg, db) = hsl_to_rgb_export(h, s.clamp(0.0, 0.92), 0.66);
                    format!("#{dr:02x}{dg:02x}{db:02x}")
                } else {
                    hex.clone()
                }
            })
            .unwrap_or_else(|| hex.clone());
        dark_vars.push_str(&format!("--nb-inline-code-color:{dark_hex};"));
    }
    if let Some(hex) = normalize_hex_color(&cfg.highlight_bg) {
        if let Some((r, g, b)) = parse_hex_rgb(&hex) {
            light_vars.push_str(&format!("--nb-default-mark-bg:rgba({r}, {g}, {b}, 0.36);"));
            dark_vars.push_str(&format!("--nb-default-mark-bg:rgba({r}, {g}, {b}, 0.30);"));
        }
    }

    if light_vars.is_empty() && dark_vars.is_empty() {
        return String::new();
    }
    format!("\n:root {{{light_vars}}}\n:root[data-nb-theme=\"dark\"] {{{dark_vars}}}\n")
}

fn sanitize_link_href(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with('#')
    {
        return Some(trimmed);
    }
    // Allow scheme-less relative paths (no `:` before first `/`, `?`, or `#`).
    let first_delim = trimmed.find(['/', '?', '#']).unwrap_or(trimmed.len());
    if !trimmed[..first_delim].contains(':') {
        return Some(trimmed);
    }
    None
}

fn sanitize_image_src(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Some(trimmed);
    }
    if lower.starts_with("data:image/") {
        let allowed_raster = [
            "data:image/png;base64,",
            "data:image/jpeg;base64,",
            "data:image/jpg;base64,",
            "data:image/gif;base64,",
            "data:image/webp;base64,",
            "data:image/bmp;base64,",
            "data:image/avif;base64,",
            "data:image/x-icon;base64,",
        ];
        if allowed_raster.iter().any(|p| lower.starts_with(p)) {
            return Some(trimmed);
        }
        return None;
    }
    let first_delim = trimmed.find(['/', '?', '#']).unwrap_or(trimmed.len());
    if !trimmed[..first_delim].contains(':') {
        return Some(trimmed);
    }
    None
}

fn sanitize_css_color(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    if let Some(hex) = trimmed.strip_prefix('#') {
        if matches!(hex.len(), 3 | 4 | 6 | 8) && hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(trimmed);
        }
        return None;
    }
    if trimmed.len() <= 20 && trimmed.chars().all(|c| c.is_ascii_alphabetic()) {
        return Some(trimmed);
    }
    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["rgb(", "rgba(", "hsl(", "hsla("] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if let Some(inner) = rest.strip_suffix(')') {
                if !inner.is_empty()
                    && inner
                        .chars()
                        .all(|c| c.is_ascii_digit() || matches!(c, '.' | ',' | '%' | ' ' | '/'))
                {
                    return Some(trimmed);
                }
            }
        }
    }
    None
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn escape_html_attr(s: &str) -> String {
    escape_html(s).replace('"', "&quot;").replace('\'', "&#39;")
}

const STATIC_EXPORT_FAVICON_DATA_URI: &str = "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%20256%20256'%3E%3Crect%20x='0'%20y='0'%20width='256'%20height='256'%20rx='56'%20fill='%23161922'/%3E%3Cg%20transform='translate(35.84%2034.84)%20scale(0.72)'%3E%3Cpath%20fill='%2360A5FA'%20d='M%2024%2052.45%20A%203.5%203.5%200%200%201%2029.97%2049.97%20L%20212.03%20232.03%20A%203.5%203.5%200%200%201%20209.55%20238%20L%20173.24%20238%20A%203%203%200%200%201%20171.12%20237.12%20L%2075.12%20141.12%20A%203%203%200%200%200%2070%20143.24%20L%2070%20233%20A%205%205%200%200%201%2065%20238%20L%2036%20238%20A%2012%2012%200%200%201%2024%20226%20Z'/%3E%3Cpath%20fill='%23FFFFFF'%20d='M%20232%20203.55%20A%203.5%203.5%200%200%201%20226.03%20206.03%20L%2043.97%2023.97%20A%203.5%203.5%200%200%201%2046.45%2018%20L%2082.76%2018%20A%203%203%200%200%201%2084.88%2018.88%20L%20180.88%20114.88%20A%203%203%200%200%200%20186%20112.76%20L%20186%2023%20A%205%205%200%200%201%20191%2018%20L%20220%2018%20A%2012%2012%200%200%201%20232%2030%20Z'/%3E%3C/g%3E%3C/svg%3E";

const STATIC_EXPORT_BRAND_SVG: &str = r##"<svg class="nb-brand-mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="20" height="20" aria-hidden="true"><rect x="0" y="0" width="256" height="256" rx="56" fill="#161922"/><g transform="translate(35.84 34.84) scale(0.72)"><path fill="#60A5FA" d="M 24 52.45 A 3.5 3.5 0 0 1 29.97 49.97 L 212.03 232.03 A 3.5 3.5 0 0 1 209.55 238 L 173.24 238 A 3 3 0 0 1 171.12 237.12 L 75.12 141.12 A 3 3 0 0 0 70 143.24 L 70 233 A 5 5 0 0 1 65 238 L 36 238 A 12 12 0 0 1 24 226 Z"/><path fill="#FFFFFF" d="M 232 203.55 A 3.5 3.5 0 0 1 226.03 206.03 L 43.97 23.97 A 3.5 3.5 0 0 1 46.45 18 L 82.76 18 A 3 3 0 0 1 84.88 18.88 L 180.88 114.88 A 3 3 0 0 0 186 112.76 L 186 23 A 5 5 0 0 1 191 18 L 220 18 A 12 12 0 0 1 232 30 Z"/></g></svg>"##;

const STATIC_EXPORT_CSS: &str = r#"
:root {
  color-scheme: light;
  --nb-bg: #ffffff;
  --nb-surface: #f7f8fa;
  --nb-surface-2: #eef1f6;
  --nb-text: #16181d;
  --nb-fg: #16181d;
  --nb-muted: #5c6676;
  --nb-border: rgba(22, 24, 29, 0.12);
  --nb-accent: #2563eb;
  --nb-accent-soft: rgba(37, 99, 235, 0.1);
  --nb-code-bg: #f3f5f8;
  --nb-font-sans: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --nb-font-mono: ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
  --nb-font-math: "Cambria Math", "STIX Two Math", "Times New Roman", serif;
}

:root[data-nb-theme="dark"] {
  color-scheme: dark;
  --nb-bg: #0f1218;
  --nb-surface: #161b24;
  --nb-surface-2: #1e2532;
  --nb-text: #edf1f7;
  --nb-fg: #edf1f7;
  --nb-muted: #97a3b6;
  --nb-border: rgba(237, 241, 247, 0.14);
  --nb-accent: #60a5fa;
  --nb-accent-soft: rgba(96, 165, 250, 0.14);
  --nb-code-bg: #141923;
}

*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0;
  background: var(--nb-bg); color: var(--nb-text);
  font-family: var(--nb-font-sans); line-height: 1.68;
}

.nb-topbar {
  position: sticky; top: 0; z-index: 20;
  display: flex; align-items: center; justify-content: space-between; gap: 1rem;
  padding: 0.65rem 1.25rem;
  background: color-mix(in srgb, var(--nb-bg) 88%, transparent);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--nb-border);
}
.nb-topbar-left { display: flex; align-items: center; gap: 0.75rem; min-width: 0; }
.nb-brand {
  display: inline-flex; align-items: center; gap: 8px;
  font-weight: 700; font-size: 0.9rem; color: var(--nb-text); letter-spacing: 0.02em; flex-shrink: 0;
}
.nb-brand-mark { width: 20px; height: 20px; flex-shrink: 0; display: block; border-radius: 22%; }
:root[data-nb-theme="dark"] .nb-brand-mark { box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.16); }
.nb-doc-title { font-size: 0.9rem; color: var(--nb-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-topbar-actions { display: flex; gap: 0.5rem; flex-shrink: 0; }
.nb-btn {
  appearance: none; border: 1px solid var(--nb-border); background: var(--nb-surface);
  color: var(--nb-text); border-radius: 0.5rem; padding: 0.35rem 0.7rem;
  font-size: 0.82rem; cursor: pointer; transition: background 0.15s ease;
}
.nb-btn:hover { background: var(--nb-surface-2); }

.nb-shell {
  display: grid; grid-template-columns: minmax(0, 1fr) 230px;
  max-width: 1400px; margin: 0 auto; min-height: calc(100vh - 52px);
}
.nb-shell.has-sidebar { grid-template-columns: 250px minmax(0, 1fr) 220px; }

.nb-sidebar, .nb-toc-rail {
  position: sticky; top: 52px; height: calc(100vh - 52px); overflow-y: auto;
  padding: 1.1rem 0.75rem; border-color: var(--nb-border);
}
.nb-sidebar { border-right: 1px solid var(--nb-border); background: var(--nb-surface); }
.nb-toc-rail { border-left: 1px solid var(--nb-border); }
.nb-sidebar-title, .nb-toc-title {
  font-size: 0.75rem; font-weight: 600; text-transform: uppercase;
  color: var(--nb-muted); letter-spacing: 0.05em; margin-bottom: 0.6rem; padding: 0 0.5rem;
}
.nb-nav-item {
  width: 100%; text-align: left; display: flex; align-items: center; gap: 0.45rem;
  border: none; background: transparent; color: var(--nb-text);
  padding: 0.42rem 0.6rem; border-radius: 0.45rem; cursor: pointer; font-size: 0.88rem;
}
.nb-nav-item:hover { background: var(--nb-surface-2); }
.nb-nav-item.is-active { background: var(--nb-accent-soft); color: var(--nb-accent); font-weight: 600; }
.nb-nav-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb-icon-box {
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0; aspect-ratio: 1 / 1; line-height: 1;
}
.nb-nav-icon { width: 1.15rem; height: 1.15rem; font-size: 0.95rem; }
.nb-subpage-icon { width: 1.15rem; height: 1.15rem; font-size: 0.95rem; }
.nb-icon-img { width: 100%; height: 100%; object-fit: contain; display: block; border-radius: 0.2rem; }

.nb-main { padding: 2rem clamp(1.2rem, 4vw, 3rem) 4rem; min-width: 0; }
.nb-article { max-width: 780px; margin: 0 auto; }
.nb-article.is-full-width { max-width: 100%; }
.nb-page-header { display: flex; align-items: center; gap: 0.6rem; margin-bottom: 1.5rem; padding-bottom: 0.75rem; border-bottom: 1px solid var(--nb-border); }
.nb-page-icon { width: 2.25rem; height: 2.25rem; font-size: 1.9rem; }
.nb-page-title { margin: 0; font-size: 2rem; line-height: 1.25; }

.nb-h { margin: 1.5rem 0 0.6rem; line-height: 1.35; font-weight: 700; }
.nb-h1 { font-size: 1.65rem; }
.nb-h2 { font-size: 1.35rem; }
.nb-h3 { font-size: 1.12rem; }
.nb-h4 { font-size: 1rem; }
.nb-p { margin: 0.55rem 0; }
.nb-divider { border: none; border-top: 1px solid var(--nb-border); margin: 1.25rem 0; }

.nb-toggle { margin: 0.65rem 0; }
.nb-toggle-summary {
  list-style: none; display: flex; align-items: center; gap: 0.45rem;
  cursor: pointer; user-select: none; padding: 0.25rem 0.3rem; border-radius: 0.4rem;
}
.nb-toggle-summary::-webkit-details-marker { display: none; }
.nb-toggle-summary:hover { background: var(--nb-surface); }
.nb-caret {
  width: 0; height: 0; flex-shrink: 0;
  border-top: 5px solid transparent; border-bottom: 5px solid transparent;
  border-left: 7px solid var(--nb-muted); transition: transform 0.15s ease;
}
.nb-toggle[open] > .nb-toggle-summary > .nb-caret { transform: rotate(90deg); }
.nb-toggle-heading-text { margin: 0; }
.nb-toggle-body {
  padding-left: 1.35rem; margin-left: 0.45rem; margin-top: 0.35rem;
  border-left: 2px solid var(--nb-border);
}

.nb-callout {
  display: flex; gap: 0.75rem; padding: 0.85rem 1rem; margin: 0.85rem 0;
  border-radius: 0.75rem; border: 1px solid var(--nb-default-callout-border, var(--nb-border));
  background: var(--nb-default-callout-bg, var(--nb-surface));
}
.nb-callout-icon { font-size: 1.15rem; line-height: 1.4; flex-shrink: 0; }
.nb-callout-content { flex: 1; min-width: 0; }
.nb-callout-title { font-weight: 600; margin-bottom: 0.2rem; }
.nb-quote {
  position: relative; margin: 0.85rem 0; padding: 0.65rem 1rem 0.65rem 1.15rem;
  border: 1px solid var(--nb-default-quote-box-border, var(--nb-border));
  background: var(--nb-default-quote-bg, var(--nb-surface));
  border-radius: 0.75rem; overflow: hidden;
}
.nb-quote::before {
  content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 4px;
  background: var(--nb-default-quote-bar, var(--nb-accent));
}
.nb-quote p { margin: 0.2rem 0; }
.nb-bg-blue { background: rgba(37, 99, 235, 0.08); }
.nb-bg-green { background: rgba(22, 163, 74, 0.09); }
.nb-bg-yellow { background: rgba(234, 179, 8, 0.12); }
.nb-bg-red { background: rgba(220, 38, 38, 0.1); }
.nb-bg-purple { background: rgba(147, 51, 234, 0.09); }
.nb-bg-orange { background: rgba(234, 88, 12, 0.1); }
.nb-bg-brown { background: rgba(161, 98, 7, 0.09); }
.nb-bg-pink { background: rgba(219, 39, 119, 0.09); }
.nb-bg-gray { background: var(--nb-surface); }
.nb-bg-custom { background: color-mix(in srgb, var(--nb-custom-bg) 14%, var(--nb-bg)); }
.nb-bg-custom[data-bg-tone="pastel"] { background: var(--nb-custom-bg); }
.nb-callout.nb-bg-custom { border-color: color-mix(in srgb, var(--nb-custom-bg) 28%, var(--nb-border)); }
blockquote.nb-quote.nb-bg-custom { border-color: color-mix(in srgb, var(--nb-custom-bg) 28%, var(--nb-border)); }
blockquote.nb-quote.nb-bg-custom::before { background: color-mix(in srgb, var(--nb-custom-bg) 68%, var(--nb-border)); }
:root[data-nb-theme="dark"] .nb-bg-custom,
:root[data-nb-theme="dark"] .nb-bg-custom[data-bg-tone="pastel"] { background: color-mix(in srgb, var(--nb-custom-bg) 20%, var(--nb-bg)); }

.nb-code-wrap { margin: 0.9rem 0; border: 1px solid var(--nb-default-code-border, var(--nb-border)); border-radius: 0.75rem; overflow: hidden; background: var(--nb-default-code-bg, var(--nb-code-bg)); }
.nb-code-wrap.nb-bg-custom { border-color: color-mix(in srgb, var(--nb-custom-bg) 30%, var(--nb-border)); }
.nb-code-wrap[class*="nb-bg-"] .nb-code-bar { background: color-mix(in srgb, var(--nb-text) 4%, transparent); }
.nb-code-bar { display: flex; align-items: center; justify-content: space-between; padding: 0.35rem 0.75rem; border-bottom: 1px solid var(--nb-border); font-size: 0.75rem; color: var(--nb-muted); font-family: var(--nb-font-mono); }
.nb-copy-btn { border: 1px solid var(--nb-border); background: var(--nb-bg); color: var(--nb-text); border-radius: 0.35rem; padding: 0.15rem 0.5rem; font-size: 0.74rem; cursor: pointer; }
.nb-code { margin: 0; padding: 0.85rem 1rem; overflow-x: auto; font-family: var(--nb-font-mono); font-size: 0.88rem; line-height: 1.55; }
.nb-inline-code { font-family: var(--nb-font-mono); font-size: 0.88em; padding: 0.12em 0.38em; border-radius: 0.3rem; background: var(--nb-surface-2); color: var(--nb-inline-code-color, inherit); }
.tok-kw { color: #c026d3; font-weight: 600; }
.tok-str { color: #16a34a; }
.tok-num { color: #ea580c; }
.tok-cm { color: var(--nb-muted); font-style: italic; }
:root[data-nb-theme="dark"] .tok-kw { color: #e879f9; }
:root[data-nb-theme="dark"] .tok-str { color: #4ade80; }
:root[data-nb-theme="dark"] .tok-num { color: #fb923c; }

.nb-math-block {
  margin: 0.95rem 0; padding: 0.85rem 1rem; overflow-x: auto; text-align: center;
  font-family: var(--nb-font-math); font-size: 1.15rem; background: var(--nb-default-math-bg, var(--nb-surface));
  border-radius: 0.75rem; border: 1px solid var(--nb-default-math-border, var(--nb-border));
  white-space: normal; overflow-wrap: anywhere; word-break: break-word;
}
.nb-math-block.nb-bg-custom { border-color: color-mix(in srgb, var(--nb-custom-bg) 30%, var(--nb-border)); }
.nb-math-inline { font-family: var(--nb-font-math); font-size: 1.05em; padding: 0 0.14em; overflow-wrap: anywhere; word-break: break-word; }
.katex-display { max-width: 100%; overflow-x: auto; overflow-y: hidden; }
.katex-display > .katex {
  display: inline-block; max-width: 100%; white-space: normal;
  overflow-wrap: anywhere; word-break: break-word;
}
.katex-display > .katex > .katex-html,
.katex-display > .katex > .katex-html > .base { white-space: normal; }
.nb-frac { display: inline-flex; flex-direction: column; align-items: center; vertical-align: middle; margin: 0 0.15em; font-size: 0.92em; }
.nb-frac-num { border-bottom: 1px solid currentColor; padding: 0 0.2em; line-height: 1.15; }
.nb-frac-den { padding: 0 0.2em; line-height: 1.15; }
.nb-sqrt { display: inline-flex; align-items: baseline; }
.nb-sqrt-body { border-top: 1px solid currentColor; padding: 0 0.18em; }
.nb-matrix { display: inline-table; vertical-align: middle; border-left: 1.5px solid currentColor; border-right: 1.5px solid currentColor; border-radius: 4px; padding: 0.1em 0.35em; margin: 0 0.2em; }
.nb-matrix td { padding: 0.1em 0.4em; text-align: center; }

.nb-table-wrap { margin: 0.95rem 0; overflow-x: auto; }
.nb-table { width: 100%; border-collapse: collapse; font-size: 0.94rem; table-layout: auto; }
.nb-table th, .nb-table td {
  border: 1px solid var(--nb-border); padding: 0.5rem 0.7rem; text-align: left;
  vertical-align: top; white-space: normal;
  overflow-wrap: anywhere; word-break: break-word;
}
.nb-table th { background: var(--nb-surface); font-weight: 600; }

.nb-list { padding-left: 1.5rem; margin: 0.5rem 0; }
.nb-list li { margin: 0.25rem 0; }
.nb-figure { margin: 1rem auto; text-align: center; }
.nb-figure img { max-width: 100%; height: auto; border-radius: 0.55rem; border: 1px solid var(--nb-border); }
.nb-figure figcaption { margin-top: 0.4rem; font-size: 0.84rem; color: var(--nb-muted); }

.nb-subpage-card {
  display: inline-flex; align-items: center; gap: 0.45rem; margin: 0.4rem 0;
  padding: 0.45rem 0.8rem; border-radius: 0.55rem; border: 1px solid var(--nb-border);
  background: var(--nb-surface); color: var(--nb-text); text-decoration: none; font-weight: 500;
}
.nb-subpage-card:hover { border-color: var(--nb-accent); color: var(--nb-accent); }
.nb-link { color: var(--nb-accent); text-decoration: underline; text-underline-offset: 2px; }
.nb-mark { background: var(--nb-default-mark-bg, rgba(250, 204, 21, 0.35)); color: inherit; padding: 0 0.15em; border-radius: 0.2rem; }

.nb-embed-wrap { margin: 1rem auto; border: 1px solid var(--nb-border); border-radius: 0.75rem; overflow: hidden; background: var(--nb-surface); }
.nb-embed-wrap.is-viewport-width { width: var(--nb-embed-vw, 100vw); max-width: calc(100vw - 2rem); margin-left: 50%; transform: translateX(-50%); }
.nb-embed-bar { display: flex; justify-content: space-between; padding: 0.4rem 0.75rem; font-size: 0.78rem; color: var(--nb-muted); border-bottom: 1px solid var(--nb-border); }
.nb-embed-stage { position: relative; width: 100%; }
.nb-embed-iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: none; display: block; background: var(--nb-bg); }

.nb-toc-list { display: flex; flex-direction: column; gap: 0.2rem; }
.nb-toc-item {
  display: block; font-size: 0.82rem; color: var(--nb-muted); text-decoration: none;
  padding: 0.24rem 0.45rem; border-radius: 0.35rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.nb-toc-item:hover { background: var(--nb-surface); color: var(--nb-text); }

@media (max-width: 1080px) {
  .nb-shell, .nb-shell.has-sidebar { grid-template-columns: 1fr; }
  .nb-sidebar, .nb-toc-rail { position: static; height: auto; border: none; border-bottom: 1px solid var(--nb-border); }
}
"#;

const STATIC_EXPORT_JS: &str = r#"
(function () {
  const root = document.documentElement;
  let activePageId = window.__NB_INITIAL_PAGE_ID__;

  function getActiveArticle() {
    return document.querySelector('.nb-article:not([hidden])');
  }

  function buildToc() {
    const tocEl = document.getElementById('nb-toc-list');
    const article = getActiveArticle();
    if (!tocEl || !article) return;
    tocEl.innerHTML = '';
    const headings = article.querySelectorAll('[data-toc-heading]');
    headings.forEach(function (el) {
      const level = Number(el.getAttribute('data-toc-heading') || '1');
      const link = document.createElement('a');
      link.className = 'nb-toc-item';
      link.style.paddingLeft = (8 + (level - 1) * 12) + 'px';
      link.textContent = el.textContent || '';
      const targetId = el.id || (el.closest('details') && el.closest('details').id) || '';
      link.href = '#' + targetId;
      link.setAttribute('data-toc-target', targetId);
      tocEl.appendChild(link);
    });
    const inlineTocs = article.querySelectorAll('[data-inline-toc="true"]');
    inlineTocs.forEach(function (box) {
      box.innerHTML = tocEl.innerHTML;
    });
  }

  function showPage(pageId) {
    const articles = document.querySelectorAll('.nb-article');
    let found = false;
    articles.forEach(function (a) {
      const match = a.getAttribute('data-page-id') === pageId;
      a.hidden = !match;
      if (match) found = true;
    });
    if (!found) return;
    activePageId = pageId;
    document.querySelectorAll('.nb-nav-item').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-page-target') === pageId);
    });
    buildToc();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  document.addEventListener('click', function (ev) {
    const tocItem = ev.target.closest('.nb-toc-item[data-toc-target]');
    if (tocItem) {
      ev.preventDefault();
      const targetId = tocItem.getAttribute('data-toc-target');
      const article = getActiveArticle();
      const targetEl = targetId && article ? article.querySelector('#' + CSS.escape(targetId)) : null;
      if (targetEl) {
        let p = targetEl;
        while (p && p !== article) {
          if (p.tagName === 'DETAILS') p.open = true;
          p = p.parentElement;
        }
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }
    const target = ev.target.closest('[data-page-target]');
    if (target) {
      ev.preventDefault();
      showPage(target.getAttribute('data-page-target'));
      return;
    }
    const copyBtn = ev.target.closest('.nb-copy-btn');
    if (copyBtn) {
      const code = copyBtn.closest('.nb-code-wrap')?.querySelector('code')?.textContent || '';
      if (navigator.clipboard) {
        navigator.clipboard.writeText(code).then(function () {
          const old = copyBtn.textContent;
          copyBtn.textContent = '已复制';
          setTimeout(function () { copyBtn.textContent = old; }, 1400);
        }).catch(function () {});
      }
    }
  });

  document.getElementById('nb-expand-all')?.addEventListener('click', function () {
    const article = getActiveArticle();
    if (!article) return;
    article.querySelectorAll('details.nb-toggle').forEach(function (d) { d.open = true; });
  });

  document.getElementById('nb-collapse-all')?.addEventListener('click', function () {
    const article = getActiveArticle();
    if (!article) return;
    article.querySelectorAll('details.nb-toggle').forEach(function (d) { d.open = false; });
  });

  const EMBED_THEME_TOKENS = {
    light: {
      '--nb-bg': '#ffffff',
      '--nb-surface': '#f8fafc',
      '--nb-text': '#0f172a',
      '--nb-fg': '#0f172a',
      '--nb-muted': '#475569',
      '--nb-border': 'rgba(148, 163, 184, 0.32)',
      '--nb-accent': '#2563eb'
    },
    dark: {
      '--nb-bg': '#0f172a',
      '--nb-surface': '#161b22',
      '--nb-text': '#f1f5f9',
      '--nb-fg': '#f1f5f9',
      '--nb-muted': '#94a3b8',
      '--nb-border': 'rgba(148, 163, 184, 0.24)',
      '--nb-accent': '#60a5fa'
    }
  };

  function broadcastTheme(theme) {
    const tokens = EMBED_THEME_TOKENS[theme] || EMBED_THEME_TOKENS.light;
    document.querySelectorAll('iframe.nb-embed-iframe').forEach(function (iframe) {
      try {
        iframe.contentWindow.postMessage({ type: 'nb:theme', theme: theme, tokens: tokens }, '*');
      } catch (_) {}
    });
  }

  document.getElementById('nb-theme-toggle')?.addEventListener('click', function () {
    const next = root.getAttribute('data-nb-theme') === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-nb-theme', next);
    broadcastTheme(next);
  });

  // Sync auto_height HTML embeds via postMessage
  window.addEventListener('message', function (ev) {
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'nb-html-embed-resize' && typeof d.height === 'number' && Number.isFinite(d.height)) {
      document.querySelectorAll('iframe.nb-embed-iframe').forEach(function (iframe) {
        if (iframe.contentWindow === ev.source) {
          const wrap = iframe.closest('.nb-embed-wrap');
          if (!wrap || wrap.getAttribute('data-height-mode') !== 'auto_height') return;
          const stage = iframe.closest('.nb-embed-stage');
          if (stage) stage.style.height = Math.max(140, Math.min(2600, Math.ceil(d.height))) + 'px';
        }
      });
    }
  });

  // Offline zero-dependency LaTeX parser with balanced-brace recursion & exact token lookup
  const SYMBOLS = {
    '\\alpha': 'α', '\\beta': 'β', '\\gamma': 'γ', '\\delta': 'δ', '\\epsilon': 'ε', '\\varepsilon': 'ε',
    '\\zeta': 'ζ', '\\eta': 'η', '\\theta': 'θ', '\\vartheta': 'ϑ', '\\iota': 'ι', '\\kappa': 'κ',
    '\\lambda': 'λ', '\\mu': 'μ', '\\nu': 'ν', '\\xi': 'ξ', '\\pi': 'π', '\\rho': 'ρ', '\\sigma': 'σ',
    '\\tau': 'τ', '\\upsilon': 'υ', '\\phi': 'φ', '\\varphi': 'φ', '\\chi': 'χ', '\\psi': 'ψ', '\\omega': 'ω',
    '\\Gamma': 'Γ', '\\Delta': 'Δ', '\\Theta': 'Θ', '\\Lambda': 'Λ', '\\Xi': 'Ξ', '\\Pi': 'Π',
    '\\Sigma': 'Σ', '\\Phi': 'Φ', '\\Psi': 'Ψ', '\\Omega': 'Ω',
    '\\infty': '∞', '\\partial': '∂', '\\nabla': '∇', '\\pm': '±', '\\mp': '∓', '\\times': '×', '\\cdot': '·',
    '\\div': '÷', '\\le': '≤', '\\leq': '≤', '\\ge': '≥', '\\geq': '≥', '\\ne': '≠', '\\neq': '≠',
    '\\approx': '≈', '\\equiv': '≡', '\\sim': '∼', '\\propto': '∝', '\\to': '→', '\\rightarrow': '→',
    '\\leftarrow': '←', '\\Rightarrow': '⇒', '\\Leftarrow': '⇐', '\\iff': '⇔', '\\leftrightarrow': '↔',
    '\\in': '∈', '\\notin': '∉', '\\subset': '⊂', '\\subseteq': '⊆', '\\supset': '⊃', '\\cup': '∪', '\\cap': '∩',
    '\\forall': '∀', '\\exists': '∃', '\\emptyset': '∅',
    '\\int': '∫', '\\iint': '∬', '\\iiint': '∭', '\\oint': '∮', '\\sum': '∑', '\\prod': '∏',
    '\\lim': 'lim', '\\sin': 'sin', '\\cos': 'cos', '\\tan': 'tan', '\\cot': 'cot', '\\sec': 'sec', '\\csc': 'csc',
    '\\ln': 'ln', '\\log': 'log', '\\exp': 'exp', '\\det': 'det', '\\max': 'max', '\\min': 'min',
    '\\dots': '…', '\\cdots': '⋯', '\\ldots': '…', '\\vdots': '⋮', '\\ddots': '⋱',
    '\\,': ' ', '\\;': ' ', '\\:': ' ', '\\!': '', '\\quad': '  ', '\\qquad': '    ',
    '\\left': '', '\\right': '', '\\big': '', '\\Big': '', '\\bigg': '', '\\Bigg': ''
  };

  function escHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function readGroup(src, start) {
    let i = start;
    while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++;
    if (i >= src.length) return null;
    if (src[i] === '{') {
      let depth = 1;
      let j = i + 1;
      while (j < src.length && depth > 0) {
        if (src[j] === '\\' && j + 1 < src.length) {
          j += 2;
          continue;
        }
        if (src[j] === '{') depth++;
        else if (src[j] === '}') depth--;
        j++;
      }
      if (depth !== 0) return null;
      return { content: src.slice(i + 1, j - 1), next: j };
    }
    if (src[i] === '\\') {
      const m = /^\\([a-zA-Z]+|.)/.exec(src.slice(i));
      if (m) return { content: m[0], next: i + m[0].length };
    }
    return { content: src[i], next: i + 1 };
  }

  function renderLatexInner(src, depth) {
    if (depth > 12) return escHtml(src);
    let out = '';
    let i = 0;
    while (i < src.length) {
      if (src.startsWith('\\begin{', i)) {
        const envMatch = /^\\begin\{([pbvV]?matrix)\}([\s\S]*?)\\end\{\1\}/.exec(src.slice(i));
        if (envMatch) {
          const rows = envMatch[2].trim().split(/\\\\/).map(function (r) {
            const cols = r.split('&').map(function (c) {
              return '<td>' + renderLatexInner(c.trim(), depth + 1) + '</td>';
            }).join('');
            return '<tr>' + cols + '</tr>';
          }).join('');
          out += '<table class="nb-matrix">' + rows + '</table>';
          i += envMatch[0].length;
          continue;
        }
      }
      if (src[i] === '\\') {
        const cmdMatch = /^\\([a-zA-Z]+|[,;:!{}%$&#_])/.exec(src.slice(i));
        if (cmdMatch) {
          const cmd = cmdMatch[0];
          const afterCmd = i + cmd.length;
          if (cmd === '\\frac' || cmd === '\\dfrac' || cmd === '\\tfrac') {
            const num = readGroup(src, afterCmd);
            const den = num ? readGroup(src, num.next) : null;
            if (num && den) {
              out += '<span class="nb-frac"><span class="nb-frac-num">' +
                renderLatexInner(num.content, depth + 1) +
                '</span><span class="nb-frac-den">' +
                renderLatexInner(den.content, depth + 1) +
                '</span></span>';
              i = den.next;
              continue;
            }
          }
          if (cmd === '\\sqrt') {
            let pos = afterCmd;
            let rootIdx = '';
            while (pos < src.length && src[pos] === ' ') pos++;
            if (src[pos] === '[') {
              const closeBr = src.indexOf(']', pos + 1);
              if (closeBr !== -1) {
                rootIdx = '<sup>' + renderLatexInner(src.slice(pos + 1, closeBr), depth + 1) + '</sup>';
                pos = closeBr + 1;
              }
            }
            const body = readGroup(src, pos);
            if (body) {
              out += '<span class="nb-sqrt">' + rootIdx + '√<span class="nb-sqrt-body">' +
                renderLatexInner(body.content, depth + 1) + '</span></span>';
              i = body.next;
              continue;
            }
          }
          if (cmd === '\\text' || cmd === '\\mathrm' || cmd === '\\mathbf' || cmd === '\\mathbb') {
            const grp = readGroup(src, afterCmd);
            if (grp) {
              const cls = cmd === '\\mathbf' ? ' style="font-weight:700"' : '';
              out += '<span' + cls + '>' + escHtml(grp.content) + '</span>';
              i = grp.next;
              continue;
            }
          }
          if (Object.prototype.hasOwnProperty.call(SYMBOLS, cmd)) {
            out += SYMBOLS[cmd];
            i = afterCmd;
            continue;
          }
          if (cmd === '\\{' || cmd === '\\}' || cmd === '\\%' || cmd === '\\$' || cmd === '\\_' || cmd === '\\&') {
            out += escHtml(cmd[1]);
            i = afterCmd;
            continue;
          }
          out += escHtml(cmd);
          i = afterCmd;
          continue;
        }
      }
      if (src[i] === '^' || src[i] === '_') {
        const tag = src[i] === '^' ? 'sup' : 'sub';
        const grp = readGroup(src, i + 1);
        if (grp) {
          out += '<' + tag + '>' + renderLatexInner(grp.content, depth + 1) + '</' + tag + '>';
          i = grp.next;
          continue;
        }
      }
      if (src[i] === '{') {
        const grp = readGroup(src, i);
        if (grp) {
          out += renderLatexInner(grp.content, depth + 1);
          i = grp.next;
          continue;
        }
      }
      out += escHtml(src[i]);
      i++;
    }
    return out;
  }

  function renderLatexOffline(raw) {
    try {
      return renderLatexInner(raw, 0);
    } catch (_) {
      return escHtml(raw);
    }
  }

  document.querySelectorAll('.nb-math-inline, .nb-math-block').forEach(function (el) {
    const raw = el.getAttribute('data-latex');
    if (raw) el.innerHTML = renderLatexOffline(raw);
  });

  // Offline zero-dependency single-pass code syntax highlighter (never corrupts HTML tags)
  const TOK_RE = /(\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:fn|let|mut|pub|struct|enum|impl|match|if|else|for|while|return|use|const|function|class|import|export|from|async|await|def|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|CREATE|TABLE|JOIN|GROUP|ORDER|BY|true|false|null|None|Some|Ok|Err)\b|\b\d+(?:\.\d+)?\b)/g;
  document.querySelectorAll('pre.nb-code code').forEach(function (codeEl) {
    const lang = (codeEl.getAttribute('data-lang') || '').toLowerCase();
    if (!lang || lang === 'plaintext' || lang === 'text') return;
    const raw = codeEl.textContent || '';
    let out = '';
    let last = 0;
    raw.replace(TOK_RE, function (match, _g, offset) {
      if (offset > last) out += escHtml(raw.slice(last, offset));
      let cls = 'tok-kw';
      if (match.startsWith('//')) cls = 'tok-cm';
      else if (match.startsWith('"') || match.startsWith("'")) cls = 'tok-str';
      else if (/^\d/.test(match)) cls = 'tok-num';
      out += '<span class="' + cls + '">' + escHtml(match) + '</span>';
      last = offset + match.length;
      return match;
    });
    if (last < raw.length) out += escHtml(raw.slice(last));
    codeEl.innerHTML = out;
  });

  document.querySelectorAll('img.nb-icon-img').forEach(function (img) {
    function fallback() {
      const span = document.createElement('span');
      span.setAttribute('aria-hidden', 'true');
      span.textContent = '📄';
      img.replaceWith(span);
    }
    img.addEventListener('error', fallback, { once: true });
    if (img.complete && img.naturalWidth === 0) fallback();
  });

  buildToc();
})();
"#;
