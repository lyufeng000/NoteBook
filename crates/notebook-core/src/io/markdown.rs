use std::collections::HashMap;

use serde_json::{json, Value};

use crate::id::new_block_id;
use crate::models::{Block, BlockUpsertInput};
use crate::repo::{extract_plain_text, is_block_collapsed};

/// Callback used during Markdown import to resolve local image/attachment references
/// (returning `(asset_hash, optional_caption)` or `None` if unresolved/external).
pub type AssetResolver<'a> = &'a mut dyn FnMut(&str) -> Option<String>;

/// Metadata extracted from optional YAML frontmatter at top of a Markdown file.
#[derive(Debug, Clone, Default)]
pub struct MarkdownFrontmatter {
    pub title: Option<String>,
    pub icon: Option<String>,
}

/// Result of parsing a Markdown document into NoteBook's hierarchical `BlockUpsertInput` list.
#[derive(Debug, Clone)]
pub struct ParsedMarkdown {
    pub frontmatter: MarkdownFrontmatter,
    pub blocks: Vec<BlockUpsertInput>,
}

/// Parse a Markdown string (supporting Notion `<details>` / `<aside>`, Obsidian `> [!callout]`,
/// `[[wikilinks]]`, `![[images]]`, `$...$` / `$$...$$` LaTeX, GFM tables with inline LaTeX,
/// fenced code blocks, lists, headings, and nested collapsible sections) into flat parent-linked
/// `BlockUpsertInput` items ready for `save_page_blocks`.
pub fn parse_markdown_to_blocks(
    raw: &str,
    asset_resolver: AssetResolver<'_>,
) -> ParsedMarkdown {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.lines().collect();

    let (frontmatter, start_idx) = parse_frontmatter(&lines);
    let mut blocks = Vec::new();
    let mut next_order = 1000.0_f64;

    parse_lines_into_blocks(
        &lines[start_idx..],
        None,
        &mut next_order,
        &mut blocks,
        asset_resolver,
    );

    ParsedMarkdown {
        frontmatter,
        blocks,
    }
}

fn parse_frontmatter(lines: &[&str]) -> (MarkdownFrontmatter, usize) {
    let mut fm = MarkdownFrontmatter::default();
    if lines.first().map(|l| l.trim()) != Some("---") {
        return (fm, 0);
    }
    for (idx, line) in lines.iter().enumerate().skip(1) {
        let t = line.trim();
        if t == "---" || t == "..." {
            return (fm, idx + 1);
        }
        if let Some((k, v)) = t.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().trim_matches('"').trim_matches('\'').trim();
            if !val.is_empty() {
                if key == "title" {
                    fm.title = Some(val.to_string());
                } else if key == "icon" {
                    fm.icon = Some(val.to_string());
                }
            }
        }
    }
    // Unterminated frontmatter: treat as normal content.
    (MarkdownFrontmatter::default(), 0)
}

fn parse_lines_into_blocks(
    lines: &[&str],
    parent_block_id: Option<&str>,
    sibling_order: &mut f64,
    out: &mut Vec<BlockUpsertInput>,
    asset_resolver: AssetResolver<'_>,
) {
    let mut i = 0;
    let len = lines.len();

    while i < len {
        let line = lines[i];
        let trimmed = line.trim();

        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        // 1. HTML `<details>` collapsible block / toggle heading (supports arbitrary nesting).
        if starts_with_tag_ci(trimmed, "<details") {
            let (consumed, collapsed, summary_raw, inner_lines) = consume_details_block(&lines[i..]);
            i += consumed;

            let (block_type, level, summary_text) = parse_details_summary(&summary_raw);
            let block_id = new_block_id();
            let props = if block_type == "toggle_heading" {
                json!({ "level": level, "collapsed": collapsed })
            } else {
                json!({ "collapsed": collapsed })
            };
            let inline = parse_inline(&summary_text);
            let content_json = Value::Array(inline).to_string();
            let props_json = props.to_string();
            let plain_text = extract_plain_text(block_type, &props_json, &content_json);

            let order = *sibling_order;
            *sibling_order += 1000.0;
            out.push(BlockUpsertInput {
                id: Some(block_id.clone()),
                parent_block_id: parent_block_id.map(str::to_string),
                block_type: block_type.to_string(),
                sort_order: order,
                props_json,
                content_json,
                plain_text: Some(plain_text),
            });

            if !inner_lines.is_empty() {
                let mut child_order = 1000.0;
                parse_lines_into_blocks(
                    &inner_lines,
                    Some(&block_id),
                    &mut child_order,
                    out,
                    asset_resolver,
                );
            }
            continue;
        }

        // 2. Notion `<aside>` callout block.
        if starts_with_tag_ci(trimmed, "<aside") {
            let (consumed, inner_lines) = consume_aside_block(&lines[i..]);
            i += consumed;
            emit_notion_aside_callout(&inner_lines, parent_block_id, sibling_order, out, asset_resolver);
            continue;
        }

        // 3. Fenced code block (``` or ~~~).
        if let Some((fence_char, fence_len, lang)) = parse_code_fence_open(trimmed) {
            i += 1;
            let mut code_lines = Vec::new();
            while i < len {
                let cur = lines[i].trim();
                if is_code_fence_close(cur, fence_char, fence_len) {
                    i += 1;
                    break;
                }
                code_lines.push(lines[i]);
                i += 1;
            }
            let code = code_lines.join("\n");
            let props_json = json!({ "language": if lang.is_empty() { "plaintext" } else { lang } }).to_string();
            let content_json = if code.is_empty() {
                "[]".to_string()
            } else {
                json!([{ "type": "text", "text": code }]).to_string()
            };
            let order = *sibling_order;
            *sibling_order += 1000.0;
            out.push(BlockUpsertInput {
                id: Some(new_block_id()),
                parent_block_id: parent_block_id.map(str::to_string),
                block_type: "code_block".to_string(),
                sort_order: order,
                props_json,
                content_json,
                plain_text: Some(code),
            });
            continue;
        }

        // 4. Display math block (`$$ ... $$` single-line or multi-line).
        if let Some(stripped) = trimmed.strip_prefix("$$") {
            let after_open = stripped.trim();
            let latex = if after_open.ends_with("$$") && after_open.len() >= 2 {
                i += 1;
                after_open[..after_open.len() - 2].trim().to_string()
            } else {
                i += 1;
                let mut math_lines = Vec::new();
                if !after_open.is_empty() {
                    math_lines.push(after_open);
                }
                while i < len {
                    let cur = lines[i].trim();
                    if let Some(before_close) = cur.strip_suffix("$$") {
                        if !before_close.trim().is_empty() {
                            math_lines.push(before_close.trim());
                        }
                        i += 1;
                        break;
                    }
                    math_lines.push(lines[i]);
                    i += 1;
                }
                math_lines.join("\n").trim().to_string()
            };
            let props_json = json!({ "latex": latex }).to_string();
            let order = *sibling_order;
            *sibling_order += 1000.0;
            out.push(BlockUpsertInput {
                id: Some(new_block_id()),
                parent_block_id: parent_block_id.map(str::to_string),
                block_type: "math_block".to_string(),
                sort_order: order,
                props_json,
                content_json: "[]".to_string(),
                plain_text: Some(latex),
            });
            continue;
        }

        // 5. Horizontal divider (`---`, `***`, `___`).
        if is_horizontal_rule(trimmed) {
            i += 1;
            let order = *sibling_order;
            *sibling_order += 1000.0;
            out.push(BlockUpsertInput {
                id: Some(new_block_id()),
                parent_block_id: parent_block_id.map(str::to_string),
                block_type: "divider".to_string(),
                sort_order: order,
                props_json: "{}".to_string(),
                content_json: "[]".to_string(),
                plain_text: Some(String::new()),
            });
            continue;
        }

        // 6. ATX Heading (`# `..`###### `, clamped to H1–H4).
        if let Some((level, heading_text)) = parse_atx_heading(trimmed) {
            i += 1;
            let inline = parse_inline(heading_text);
            let content_json = Value::Array(inline).to_string();
            let props_json = json!({ "level": level }).to_string();
            let plain_text = extract_plain_text("heading", &props_json, &content_json);
            let order = *sibling_order;
            *sibling_order += 1000.0;
            out.push(BlockUpsertInput {
                id: Some(new_block_id()),
                parent_block_id: parent_block_id.map(str::to_string),
                block_type: "heading".to_string(),
                sort_order: order,
                props_json,
                content_json,
                plain_text: Some(plain_text),
            });
            continue;
        }

        // 7. Standalone image: `![alt](path)` or Obsidian `![[image.png]]` / `![[image.png|400]]`.
        if let Some((alt, target)) = parse_standalone_image(trimmed) {
            i += 1;
            emit_image_block(&alt, &target, parent_block_id, sibling_order, out, asset_resolver);
            continue;
        }

        // 8. Standalone internal `.md` page link or standalone `[[Page]]` line -> `subpage_link` placeholder.
        if let Some((label, target, is_wiki)) = parse_standalone_page_link(trimmed) {
            i += 1;
            let props_json = if is_wiki {
                json!({
                    "target_page_name": label,
                    "pending_wikilink": target,
                })
                .to_string()
            } else {
                json!({
                    "target_page_name": label,
                    "pending_mdlink": target,
                })
                .to_string()
            };
            let content_json = json!([{ "type": "text", "text": label }]).to_string();
            let order = *sibling_order;
            *sibling_order += 1000.0;
            out.push(BlockUpsertInput {
                id: Some(new_block_id()),
                parent_block_id: parent_block_id.map(str::to_string),
                block_type: "subpage_link".to_string(),
                sort_order: order,
                props_json,
                content_json,
                plain_text: Some(label),
            });
            continue;
        }

        // 9. Blockquote or Obsidian Callout (`> [!type] Title`).
        if trimmed.starts_with('>') {
            let mut quote_lines: Vec<&str> = Vec::new();
            while i < len {
                let t = lines[i].trim();
                if let Some(rest) = t.strip_prefix('>') {
                    let stripped = rest.strip_prefix(' ').unwrap_or(rest);
                    quote_lines.push(stripped);
                    i += 1;
                } else {
                    break;
                }
            }
            emit_blockquote_or_callout(
                &quote_lines,
                parent_block_id,
                sibling_order,
                out,
                asset_resolver,
            );
            continue;
        }

        // 10. GFM Table (header row + delimiter row `| --- | --- |`).
        if i + 1 < len && looks_like_table_row(trimmed) && is_table_separator(lines[i + 1].trim()) {
            let header_cells = split_table_cells(trimmed);
            i += 2; // skip header & separator
            let mut body_rows = Vec::new();
            while i < len {
                let cur = lines[i].trim();
                if cur.is_empty() || !looks_like_table_row(cur) {
                    break;
                }
                body_rows.push(split_table_cells(cur));
                i += 1;
            }
            emit_table_block(&header_cells, &body_rows, parent_block_id, sibling_order, out);
            continue;
        }

        // 11. Unordered list (`- `, `* `, `+ `).
        if parse_unordered_list_item(trimmed).is_some() {
            let mut items = Vec::new();
            while i < len {
                let cur = lines[i].trim();
                if let Some(item_text) = parse_unordered_list_item(cur) {
                    items.push(item_text);
                    i += 1;
                } else {
                    break;
                }
            }
            emit_list_block("bullet_list", &items, parent_block_id, sibling_order, out);
            continue;
        }

        // 12. Ordered list (`1. `, `2. `).
        if parse_ordered_list_item(trimmed).is_some() {
            let mut items = Vec::new();
            while i < len {
                let cur = lines[i].trim();
                if let Some(item_text) = parse_ordered_list_item(cur) {
                    items.push(item_text);
                    i += 1;
                } else {
                    break;
                }
            }
            emit_list_block("ordered_list", &items, parent_block_id, sibling_order, out);
            continue;
        }

        // 13. TOC HTML comment marker `<!-- toc -->`.
        if trimmed.eq_ignore_ascii_case("<!-- toc -->") {
            i += 1;
            let order = *sibling_order;
            *sibling_order += 1000.0;
            out.push(BlockUpsertInput {
                id: Some(new_block_id()),
                parent_block_id: parent_block_id.map(str::to_string),
                block_type: "toc".to_string(),
                sort_order: order,
                props_json: "{}".to_string(),
                content_json: "[]".to_string(),
                plain_text: Some(String::new()),
            });
            continue;
        }

        // 14. Standard paragraph (merge consecutive plain lines until blank or next block starter).
        let mut para_lines = vec![trimmed];
        i += 1;
        while i < len {
            let next = lines[i].trim();
            if next.is_empty()
                || starts_with_tag_ci(next, "<details")
                || starts_with_tag_ci(next, "<aside")
                || parse_code_fence_open(next).is_some()
                || next.starts_with("$$")
                || is_horizontal_rule(next)
                || parse_atx_heading(next).is_some()
                || next.starts_with('>')
                || parse_unordered_list_item(next).is_some()
                || parse_ordered_list_item(next).is_some()
                || parse_standalone_image(next).is_some()
                || (i + 1 < len
                    && looks_like_table_row(next)
                    && is_table_separator(lines[i + 1].trim()))
            {
                break;
            }
            para_lines.push(next);
            i += 1;
        }
        let para_text = para_lines.join("\n");
        let inline = parse_inline(&para_text);
        let content_json = Value::Array(inline).to_string();
        let plain_text = extract_plain_text("paragraph", "{}", &content_json);
        let order = *sibling_order;
        *sibling_order += 1000.0;
        out.push(BlockUpsertInput {
            id: Some(new_block_id()),
            parent_block_id: parent_block_id.map(str::to_string),
            block_type: "paragraph".to_string(),
            sort_order: order,
            props_json: "{}".to_string(),
            content_json,
            plain_text: Some(plain_text),
        });
    }
}

fn starts_with_tag_ci(line: &str, tag_prefix: &str) -> bool {
    if line.len() < tag_prefix.len() {
        return false;
    }
    if !line.is_char_boundary(tag_prefix.len()) {
        return false;
    }
    if !line[..tag_prefix.len()].eq_ignore_ascii_case(tag_prefix) {
        return false;
    }
    matches!(
        line.as_bytes().get(tag_prefix.len()),
        None | Some(b'>') | Some(b' ') | Some(b'\t')
    )
}

fn count_tag_occurrences_ci(line: &str, needle: &str) -> usize {
    let lower = line.to_ascii_lowercase();
    let mut count = 0;
    let mut start = 0;
    while let Some(pos) = lower[start..].find(needle) {
        let abs = start + pos;
        let after = abs + needle.len();
        let valid_end = matches!(
            lower.as_bytes().get(after),
            None | Some(b'>') | Some(b' ') | Some(b'\t')
        );
        if valid_end {
            count += 1;
        }
        start = after;
    }
    count
}

fn consume_details_block<'a>(lines: &[&'a str]) -> (usize, bool, String, Vec<&'a str>) {
    let first = lines[0].trim();
    let first_lower = first.to_ascii_lowercase();
    let open_end = first_lower.find('>').unwrap_or(first.len());
    let open_tag = &first_lower[..open_end];
    let has_open_attr = open_tag.contains(" open") || open_tag.ends_with("open");
    let collapsed = !has_open_attr;

    let mut depth = 0_i32;
    let mut consumed = 0_usize;
    let mut raw_body: Vec<&'a str> = Vec::new();

    for (idx, &line) in lines.iter().enumerate() {
        let opens = count_tag_occurrences_ci(line, "<details") as i32;
        let closes = count_tag_occurrences_ci(line, "</details") as i32;
        depth += opens - closes;
        consumed = idx + 1;

        if idx == 0 {
            // Keep anything after opening `<details...>` on line 0 (e.g. `<details><summary>...</summary>`).
            if let Some(gt) = line.find('>') {
                let rest = &line[gt + 1..];
                if !rest.trim().is_empty() {
                    if depth <= 0 {
                        if let Some(close_pos) = rest.to_ascii_lowercase().rfind("</details>") {
                            raw_body.push(&rest[..close_pos]);
                        }
                    } else {
                        raw_body.push(rest);
                    }
                }
            }
        } else if depth <= 0 {
            if let Some(close_pos) = line.to_ascii_lowercase().rfind("</details>") {
                let before = line[..close_pos].trim();
                if !before.is_empty() {
                    raw_body.push(before);
                }
            }
            break;
        } else {
            raw_body.push(line);
        }

        if depth <= 0 {
            break;
        }
    }

    // Extract `<summary>...</summary>` from the start of `raw_body`.
    let mut summary = String::new();
    let mut inner_lines: Vec<&'a str> = Vec::new();
    let mut in_summary = false;
    let mut summary_done = false;

    for line in raw_body {
        if summary_done {
            inner_lines.push(line);
            continue;
        }
        let lower = line.to_ascii_lowercase();
        if !in_summary {
            if let Some(s_start) = lower.find("<summary") {
                if let Some(gt_rel) = lower[s_start..].find('>') {
                    let after_open = &line[s_start + gt_rel + 1..];
                    let after_lower = after_open.to_ascii_lowercase();
                    if let Some(s_end) = after_lower.find("</summary>") {
                        summary.push_str(after_open[..s_end].trim());
                        let trailing = after_open[s_end + "</summary>".len()..].trim();
                        if !trailing.is_empty() {
                            inner_lines.push(trailing);
                        }
                        summary_done = true;
                    } else {
                        summary.push_str(after_open.trim());
                        in_summary = true;
                    }
                    continue;
                }
            }
            if !line.trim().is_empty() {
                // No explicit `<summary>` tag; treat first line as body.
                summary_done = true;
                inner_lines.push(line);
            }
        } else if let Some(s_end) = lower.find("</summary>") {
            if !summary.is_empty() && !line[..s_end].trim().is_empty() {
                summary.push(' ');
            }
            summary.push_str(line[..s_end].trim());
            let trailing = line[s_end + "</summary>".len()..].trim();
            if !trailing.is_empty() {
                inner_lines.push(trailing);
            }
            in_summary = false;
            summary_done = true;
        } else {
            if !summary.is_empty() && !line.trim().is_empty() {
                summary.push(' ');
            }
            summary.push_str(line.trim());
        }
    }

    (consumed.max(1), collapsed, summary.trim().to_string(), inner_lines)
}

fn parse_details_summary(raw_summary: &str) -> (&'static str, u8, String) {
    let trimmed = raw_summary.trim();
    // Support HTML heading tags inside `<summary>` (e.g. `<h2>Section</h2>`).
    for level in 1_u8..=4 {
        let open = format!("<h{level}");
        let close = format!("</h{level}>");
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with(&open) {
            if let Some(gt) = lower.find('>') {
                let inner = &trimmed[gt + 1..];
                let inner_lower = inner.to_ascii_lowercase();
                let cleaned = match inner_lower.rfind(&close) {
                    Some(end) => inner[..end].trim(),
                    None => inner.trim(),
                };
                return ("toggle_heading", level, strip_basic_html_tags(cleaned));
            }
        }
    }
    // Support Markdown heading prefixes inside `<summary>` (e.g. `### 2.1 Section`).
    if let Some((level, text)) = parse_atx_heading(trimmed) {
        return ("toggle_heading", level, strip_basic_html_tags(text));
    }
    ("toggle", 0, strip_basic_html_tags(trimmed))
}

fn strip_basic_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.trim().to_string()
}

fn consume_aside_block<'a>(lines: &[&'a str]) -> (usize, Vec<&'a str>) {
    let mut consumed = 0;
    let mut inner = Vec::new();
    for (idx, &line) in lines.iter().enumerate() {
        consumed = idx + 1;
        let lower = line.to_ascii_lowercase();
        if idx == 0 {
            if let Some(gt) = line.find('>') {
                let rest = &line[gt + 1..];
                if let Some(end) = rest.to_ascii_lowercase().find("</aside>") {
                    let part = rest[..end].trim();
                    if !part.is_empty() {
                        inner.push(part);
                    }
                    break;
                }
                if !rest.trim().is_empty() {
                    inner.push(rest.trim());
                }
            }
        } else if let Some(end) = lower.find("</aside>") {
            let before = line[..end].trim();
            if !before.is_empty() {
                inner.push(before);
            }
            break;
        } else {
            inner.push(line);
        }
    }
    (consumed.max(1), inner)
}

fn emit_notion_aside_callout(
    inner_lines: &[&str],
    parent_block_id: Option<&str>,
    sibling_order: &mut f64,
    out: &mut Vec<BlockUpsertInput>,
    asset_resolver: AssetResolver<'_>,
) {
    let first_non_empty = inner_lines
        .iter()
        .position(|l| !l.trim().is_empty())
        .unwrap_or(0);
    let mut icon = "💡".to_string();
    let mut title_text = String::new();
    let rest_start;

    if let Some(first_line) = inner_lines.get(first_non_empty) {
        let trimmed = first_line.trim();
        let mut chars = trimmed.chars();
        if let Some(first_ch) = chars.next() {
            if !first_ch.is_ascii_alphanumeric() && !first_ch.is_ascii_punctuation() && first_ch > '\u{2000}' {
                icon = first_ch.to_string();
                let rem = chars.as_str().trim();
                if !rem.is_empty() {
                    title_text = rem.to_string();
                }
                rest_start = first_non_empty + 1;
            } else {
                title_text = trimmed.to_string();
                rest_start = first_non_empty + 1;
            }
        } else {
            rest_start = first_non_empty + 1;
        }
    } else {
        rest_start = inner_lines.len();
    }

    let block_id = new_block_id();
    let props_json = json!({ "icon": icon, "bg_color": "blue" }).to_string();
    let content_json = Value::Array(parse_inline(&title_text)).to_string();
    let plain_text = extract_plain_text("callout", &props_json, &content_json);
    let order = *sibling_order;
    *sibling_order += 1000.0;

    out.push(BlockUpsertInput {
        id: Some(block_id.clone()),
        parent_block_id: parent_block_id.map(str::to_string),
        block_type: "callout".to_string(),
        sort_order: order,
        props_json,
        content_json,
        plain_text: Some(plain_text),
    });

    if rest_start < inner_lines.len() {
        let mut child_order = 1000.0;
        parse_lines_into_blocks(
            &inner_lines[rest_start..],
            Some(&block_id),
            &mut child_order,
            out,
            asset_resolver,
        );
    }
}

fn emit_blockquote_or_callout(
    quote_lines: &[&str],
    parent_block_id: Option<&str>,
    sibling_order: &mut f64,
    out: &mut Vec<BlockUpsertInput>,
    asset_resolver: AssetResolver<'_>,
) {
    if quote_lines.is_empty() {
        return;
    }
    let first = quote_lines[0].trim();

    // Check Obsidian Callout syntax: `[!type][+-]? Optional Title`
    if let Some((callout_type, collapsed, title)) = parse_obsidian_callout_header(first) {
        let (icon, bg_color) = callout_style_for_type(&callout_type);
        let display_title = if title.is_empty() {
            capitalize_first(&callout_type)
        } else {
            title
        };
        let block_id = new_block_id();
        let props_json = json!({
            "icon": icon,
            "bg_color": bg_color,
            "collapsed": collapsed,
        })
        .to_string();
        let content_json = Value::Array(parse_inline(&display_title)).to_string();
        let plain_text = extract_plain_text("callout", &props_json, &content_json);
        let order = *sibling_order;
        *sibling_order += 1000.0;

        out.push(BlockUpsertInput {
            id: Some(block_id.clone()),
            parent_block_id: parent_block_id.map(str::to_string),
            block_type: "callout".to_string(),
            sort_order: order,
            props_json,
            content_json,
            plain_text: Some(plain_text),
        });

        if quote_lines.len() > 1 {
            let mut child_order = 1000.0;
            parse_lines_into_blocks(
                &quote_lines[1..],
                Some(&block_id),
                &mut child_order,
                out,
                asset_resolver,
            );
        }
        return;
    }

    // Regular blockquote.
    let joined = quote_lines.join("\n").trim().to_string();
    let props_json = json!({ "bg_color": "default" }).to_string();
    let content_json = Value::Array(parse_inline(&joined)).to_string();
    let plain_text = extract_plain_text("quote", &props_json, &content_json);
    let order = *sibling_order;
    *sibling_order += 1000.0;
    out.push(BlockUpsertInput {
        id: Some(new_block_id()),
        parent_block_id: parent_block_id.map(str::to_string),
        block_type: "quote".to_string(),
        sort_order: order,
        props_json,
        content_json,
        plain_text: Some(plain_text),
    });
}

fn parse_obsidian_callout_header(line: &str) -> Option<(String, bool, String)> {
    let rest = line.strip_prefix("[!")?;
    let end = rest.find(']')?;
    let kind = rest[..end].trim().to_ascii_lowercase();
    if kind.is_empty() {
        return None;
    }
    let mut after = &rest[end + 1..];
    let mut collapsed = false;
    if let Some(stripped) = after.strip_prefix('-') {
        collapsed = true;
        after = stripped;
    } else if let Some(stripped) = after.strip_prefix('+') {
        after = stripped;
    }
    Some((kind, collapsed, after.trim().to_string()))
}

fn callout_style_for_type(kind: &str) -> (&'static str, &'static str) {
    match kind {
        "tip" | "hint" | "important" => ("💡", "green"),
        "warning" | "caution" | "attention" => ("⚠️", "yellow"),
        "danger" | "error" | "bug" | "fail" | "failure" => ("🚨", "red"),
        "question" | "help" | "faq" => ("❓", "purple"),
        "example" => ("🧪", "purple"),
        "quote" | "cite" => ("💬", "gray"),
        "success" | "check" | "done" => ("✅", "green"),
        "abstract" | "summary" | "tldr" => ("📋", "blue"),
        _ => ("ℹ️", "blue"),
    }
}

fn capitalize_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        None => String::new(),
        Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
    }
}

fn parse_code_fence_open(trimmed: &str) -> Option<(char, usize, &str)> {
    let first = trimmed.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let count = trimmed.chars().take_while(|&c| c == first).count();
    if count < 3 {
        return None;
    }
    let rest = trimmed[count..].trim();
    // Backtick fence info string cannot contain backticks (prevents misparsing inline code).
    if first == '`' && rest.contains('`') {
        return None;
    }
    let lang = rest.split_whitespace().next().unwrap_or("");
    Some((first, count, lang))
}

fn is_code_fence_close(trimmed: &str, fence_char: char, min_len: usize) -> bool {
    let count = trimmed.chars().take_while(|&c| c == fence_char).count();
    count >= min_len && trimmed[count..].trim().is_empty()
}

fn is_horizontal_rule(trimmed: &str) -> bool {
    if trimmed.len() < 3 {
        return false;
    }
    let non_space: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    if non_space.len() < 3 {
        return false;
    }
    let first = non_space.chars().next().unwrap();
    matches!(first, '-' | '*' | '_') && non_space.chars().all(|c| c == first)
}

fn parse_atx_heading(trimmed: &str) -> Option<(u8, &str)> {
    let hashes = trimmed.chars().take_while(|&c| c == '#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let text = rest.trim().trim_end_matches('#').trim();
    let clamped = (hashes as u8).clamp(1, 4);
    Some((clamped, text))
}

fn parse_standalone_image(trimmed: &str) -> Option<(String, String)> {
    // Obsidian embedded attachment: `![[file.png]]` or `![[file.png|400]]`
    if let Some(rest) = trimmed.strip_prefix("![[") {
        if let Some(inner) = rest.strip_suffix("]]") {
            let (target, caption) = match inner.split_once('|') {
                Some((t, a)) => (t.trim(), a.trim()),
                None => (inner.trim(), ""),
            };
            if !target.is_empty() && !target.contains('\n') {
                return Some((caption.to_string(), target.to_string()));
            }
        }
    }
    // Standard Markdown image: `![alt](url)`
    if let Some(rest) = trimmed.strip_prefix("![") {
        if let Some(close_bracket) = rest.find("](") {
            if trimmed.ends_with(')') {
                let alt = &rest[..close_bracket];
                let url_part = &rest[close_bracket + 2..rest.len() - 1];
                let url = url_part
                    .trim()
                    .trim_start_matches('<')
                    .trim_end_matches('>')
                    .split_whitespace()
                    .next()
                    .unwrap_or("");
                if !url.is_empty() && !alt.contains('\n') {
                    return Some((alt.to_string(), url.to_string()));
                }
            }
        }
    }
    None
}

fn emit_image_block(
    alt: &str,
    target: &str,
    parent_block_id: Option<&str>,
    sibling_order: &mut f64,
    out: &mut Vec<BlockUpsertInput>,
    asset_resolver: AssetResolver<'_>,
) {
    let is_remote = target.starts_with("http://") || target.starts_with("https://");
    let props = if !is_remote {
        if let Some(hash) = asset_resolver(target) {
            json!({
                "asset_hash": hash,
                "width_pct": 100,
                "caption": alt,
            })
        } else {
            json!({
                "src": target,
                "width_pct": 100,
                "caption": alt,
            })
        }
    } else {
        json!({
            "src": target,
            "width_pct": 100,
            "caption": alt,
        })
    };

    let props_json = props.to_string();
    let order = *sibling_order;
    *sibling_order += 1000.0;
    out.push(BlockUpsertInput {
        id: Some(new_block_id()),
        parent_block_id: parent_block_id.map(str::to_string),
        block_type: "image".to_string(),
        sort_order: order,
        props_json,
        content_json: "[]".to_string(),
        plain_text: Some(alt.to_string()),
    });
}

fn parse_standalone_page_link(trimmed: &str) -> Option<(String, String, bool)> {
    // Standalone `[[Page]]` or `[[Folder/Page|Alias]]`
    if let Some(rest) = trimmed.strip_prefix("[[") {
        if let Some(inner) = rest.strip_suffix("]]") {
            if !inner.contains("[[") && !inner.contains("]]") && !inner.is_empty() {
                let (target, alias) = match inner.split_once('|') {
                    Some((t, a)) => (t.trim(), a.trim()),
                    None => (inner.trim(), inner.trim()),
                };
                if !target.is_empty() {
                    let label = if alias.is_empty() { target } else { alias };
                    return Some((label.to_string(), target.to_string(), true));
                }
            }
        }
    }
    // Standalone Markdown link to local `.md` file: `[Subpage](path/to/subpage.md)`
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some(mid) = rest.find("](") {
            if trimmed.ends_with(')') {
                let label = &rest[..mid];
                let href = rest[mid + 2..rest.len() - 1].trim();
                let is_remote = href.starts_with("http://") || href.starts_with("https://");
                let href_no_frag = href.split('#').next().unwrap_or(href);
                if !is_remote
                    && !label.contains('[')
                    && !label.contains(']')
                    && href_no_frag.to_ascii_lowercase().ends_with(".md")
                {
                    return Some((label.trim().to_string(), href_no_frag.to_string(), false));
                }
            }
        }
    }
    None
}

fn looks_like_table_row(trimmed: &str) -> bool {
    trimmed.contains('|') && trimmed.len() >= 3
}

fn is_table_separator(trimmed: &str) -> bool {
    if !trimmed.contains('-') || !trimmed.contains('|') {
        return false;
    }
    let cells = split_table_cells(trimmed);
    !cells.is_empty()
        && cells.iter().all(|c| {
            let t = c.trim();
            !t.is_empty() && t.chars().all(|ch| matches!(ch, '-' | ':' | ' ')) && t.contains('-')
        })
}

/// Split a GFM table row into cells without breaking on `\|`, inline math `$...|...$`, or backticks.
fn split_table_cells(row: &str) -> Vec<String> {
    let mut trimmed = row.trim();
    if let Some(s) = trimmed.strip_prefix('|') {
        trimmed = s;
    }
    if let Some(s) = trimmed.strip_suffix('|') {
        trimmed = s;
    }

    let mut cells = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = trimmed.chars().collect();
    let mut idx = 0;
    let mut in_math = false;
    let mut in_code = false;

    while idx < chars.len() {
        let ch = chars[idx];
        if ch == '\\' && idx + 1 < chars.len() && chars[idx + 1] == '|' {
            current.push('|');
            idx += 2;
            continue;
        }
        if ch == '`' && !in_math {
            in_code = !in_code;
            current.push(ch);
            idx += 1;
            continue;
        }
        if ch == '$' && !in_code {
            // Skip escaped `\$`
            let escaped = idx > 0 && chars[idx - 1] == '\\';
            if !escaped {
                in_math = !in_math;
            }
            current.push(ch);
            idx += 1;
            continue;
        }
        if ch == '|' && !in_math && !in_code {
            cells.push(current.trim().to_string());
            current.clear();
            idx += 1;
            continue;
        }
        current.push(ch);
        idx += 1;
    }
    cells.push(current.trim().to_string());
    cells
}

fn emit_table_block(
    header_cells: &[String],
    body_rows: &[Vec<String>],
    parent_block_id: Option<&str>,
    sibling_order: &mut f64,
    out: &mut Vec<BlockUpsertInput>,
) {
    let col_count = header_cells
        .len()
        .max(body_rows.iter().map(Vec::len).max().unwrap_or(0))
        .max(1);

    let mut tiptap_rows: Vec<Value> = Vec::with_capacity(1 + body_rows.len());

    let build_row = |cells: &[String], cell_type: &str| -> Value {
        let mut row_cells = Vec::with_capacity(col_count);
        for c_idx in 0..col_count {
            let raw = cells.get(c_idx).map(String::as_str).unwrap_or("");
            let inline = parse_inline(raw);
            row_cells.push(json!({
                "type": cell_type,
                "content": [{
                    "type": "paragraph",
                    "content": inline,
                }],
            }));
        }
        json!({
            "type": "tableRow",
            "content": row_cells,
        })
    };

    tiptap_rows.push(build_row(header_cells, "tableHeader"));
    for row in body_rows {
        tiptap_rows.push(build_row(row, "tableCell"));
    }

    let props_json = json!({ "has_header_row": true }).to_string();
    let content_json = Value::Array(tiptap_rows).to_string();
    let plain_text = extract_plain_text("table", &props_json, &content_json);
    let order = *sibling_order;
    *sibling_order += 1000.0;

    out.push(BlockUpsertInput {
        id: Some(new_block_id()),
        parent_block_id: parent_block_id.map(str::to_string),
        block_type: "table".to_string(),
        sort_order: order,
        props_json,
        content_json,
        plain_text: Some(plain_text),
    });
}

fn parse_unordered_list_item(trimmed: &str) -> Option<&str> {
    if trimmed.len() >= 2 {
        let b = trimmed.as_bytes();
        if matches!(b[0], b'-' | b'*' | b'+') && (b[1] == b' ' || b[1] == b'\t') {
            return Some(trimmed[2..].trim());
        }
    }
    None
}

fn parse_ordered_list_item(trimmed: &str) -> Option<&str> {
    let digits = trimmed.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits == 0 || digits > 6 {
        return None;
    }
    let rest = &trimmed[digits..];
    if let Some(after) = rest.strip_prefix(". ").or_else(|| rest.strip_prefix(") ")) {
        return Some(after.trim());
    }
    None
}

fn emit_list_block(
    block_type: &str,
    items: &[&str],
    parent_block_id: Option<&str>,
    sibling_order: &mut f64,
    out: &mut Vec<BlockUpsertInput>,
) {
    let list_nodes: Vec<Value> = items
        .iter()
        .map(|item| {
            let inline = parse_inline(item);
            json!({
                "type": "listItem",
                "content": [{
                    "type": "paragraph",
                    "content": inline,
                }],
            })
        })
        .collect();
    let content_json = Value::Array(list_nodes).to_string();
    let plain_text = extract_plain_text(block_type, "{}", &content_json);
    let order = *sibling_order;
    *sibling_order += 1000.0;

    out.push(BlockUpsertInput {
        id: Some(new_block_id()),
        parent_block_id: parent_block_id.map(str::to_string),
        block_type: block_type.to_string(),
        sort_order: order,
        props_json: "{}".to_string(),
        content_json,
        plain_text: Some(plain_text),
    });
}

/// Parse inline Markdown into TipTap inline JSON nodes (`text`, `inlineMath`, `hardBreak` + marks).
pub fn parse_inline(input: &str) -> Vec<Value> {
    let mut nodes: Vec<Value> = Vec::new();
    let mut buf = String::new();
    let chars: Vec<char> = input.chars().collect();
    let len = chars.len();
    let mut i = 0;

    let flush_buf = |buf: &mut String, nodes: &mut Vec<Value>| {
        if !buf.is_empty() {
            nodes.push(json!({ "type": "text", "text": std::mem::take(buf) }));
        }
    };

    while i < len {
        // Hard line break within a paragraph
        if chars[i] == '\n' {
            flush_buf(&mut buf, &mut nodes);
            nodes.push(json!({ "type": "hardBreak" }));
            i += 1;
            continue;
        }

        // Backslash escape (`\$`, `\*`, `\[`, etc.)
        if chars[i] == '\\' && i + 1 < len && matches!(chars[i + 1], '$' | '*' | '_' | '`' | '[' | ']' | '~') {
            buf.push(chars[i + 1]);
            i += 2;
            continue;
        }

        // Inline code: `` `code` ``
        if chars[i] == '`' {
            if let Some(end) = find_char(&chars, '`', i + 1) {
                let code: String = chars[i + 1..end].iter().collect();
                if !code.is_empty() {
                    flush_buf(&mut buf, &mut nodes);
                    nodes.push(json!({
                        "type": "text",
                        "text": code,
                        "marks": [{ "type": "code" }],
                    }));
                    i = end + 1;
                    continue;
                }
            }
        }

        // Inline LaTeX math: `$...$` (not `$$`)
        if chars[i] == '$' && (i + 1 >= len || chars[i + 1] != '$') {
            if let Some(end) = find_unescaped_dollar(&chars, i + 1) {
                let latex: String = chars[i + 1..end].iter().collect();
                let trimmed_latex = latex.trim();
                if !trimmed_latex.is_empty() {
                    flush_buf(&mut buf, &mut nodes);
                    nodes.push(json!({
                        "type": "inlineMath",
                        "attrs": { "latex": trimmed_latex },
                    }));
                    i = end + 1;
                    continue;
                }
            }
        }

        // Obsidian wikilink: `[[Target|Alias]]` or `[[Target]]`
        if chars[i] == '[' && i + 1 < len && chars[i + 1] == '[' {
            if let Some(end) = find_double(&chars, ']', i + 2) {
                let inner: String = chars[i + 2..end].iter().collect();
                if !inner.is_empty() && !inner.contains('\n') {
                    let (target, alias) = match inner.split_once('|') {
                        Some((t, a)) => (t.trim(), a.trim()),
                        None => (inner.trim(), inner.trim()),
                    };
                    let label = if alias.is_empty() { target } else { alias };
                    flush_buf(&mut buf, &mut nodes);
                    nodes.push(json!({
                        "type": "text",
                        "text": label,
                        "marks": [{
                            "type": "link",
                            "attrs": { "href": format!("nb-wikilink://{target}") },
                        }],
                    }));
                    i = end + 2;
                    continue;
                }
            }
        }

        // Markdown link: `[label](href)`
        if chars[i] == '[' {
            if let Some((label, href, next_i)) = try_parse_md_link(&chars, i) {
                flush_buf(&mut buf, &mut nodes);
                let is_remote = href.starts_with("http://")
                    || href.starts_with("https://")
                    || href.starts_with("mailto:")
                    || href.starts_with("nb-page://");
                let final_href = if !is_remote
                    && href
                        .split('#')
                        .next()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .ends_with(".md")
                {
                    format!("nb-mdlink://{href}")
                } else {
                    href
                };
                nodes.push(json!({
                    "type": "text",
                    "text": label,
                    "marks": [{
                        "type": "link",
                        "attrs": { "href": final_href },
                    }],
                }));
                i = next_i;
                continue;
            }
        }

        // Bold `**...**`
        if chars[i] == '*' && i + 1 < len && chars[i + 1] == '*' {
            if let Some(end) = find_double(&chars, '*', i + 2) {
                let text: String = chars[i + 2..end].iter().collect();
                if !text.is_empty() {
                    flush_buf(&mut buf, &mut nodes);
                    nodes.push(json!({
                        "type": "text",
                        "text": text,
                        "marks": [{ "type": "bold" }],
                    }));
                    i = end + 2;
                    continue;
                }
            }
        }

        // Highlight `==...==`
        if chars[i] == '=' && i + 1 < len && chars[i + 1] == '=' {
            if let Some(end) = find_double(&chars, '=', i + 2) {
                let text: String = chars[i + 2..end].iter().collect();
                if !text.is_empty() {
                    flush_buf(&mut buf, &mut nodes);
                    nodes.push(json!({
                        "type": "text",
                        "text": text,
                        "marks": [{ "type": "highlight" }],
                    }));
                    i = end + 2;
                    continue;
                }
            }
        }

        // Strikethrough `~~...~~`
        if chars[i] == '~' && i + 1 < len && chars[i + 1] == '~' {
            if let Some(end) = find_double(&chars, '~', i + 2) {
                let text: String = chars[i + 2..end].iter().collect();
                if !text.is_empty() {
                    flush_buf(&mut buf, &mut nodes);
                    nodes.push(json!({
                        "type": "text",
                        "text": text,
                        "marks": [{ "type": "strike" }],
                    }));
                    i = end + 2;
                    continue;
                }
            }
        }

        // Italic `*...*`
        if chars[i] == '*' && (i + 1 < len && chars[i + 1] != ' ' && chars[i + 1] != '*') {
            if let Some(end) = find_char(&chars, '*', i + 1) {
                let text: String = chars[i + 1..end].iter().collect();
                if !text.is_empty() && !text.ends_with(' ') {
                    flush_buf(&mut buf, &mut nodes);
                    nodes.push(json!({
                        "type": "text",
                        "text": text,
                        "marks": [{ "type": "italic" }],
                    }));
                    i = end + 1;
                    continue;
                }
            }
        }

        buf.push(chars[i]);
        i += 1;
    }

    flush_buf(&mut buf, &mut nodes);
    nodes
}

fn find_char(chars: &[char], target: char, start: usize) -> Option<usize> {
    (start..chars.len()).find(|&idx| chars[idx] == target)
}

fn find_double(chars: &[char], target: char, start: usize) -> Option<usize> {
    let mut idx = start;
    while idx + 1 < chars.len() {
        if chars[idx] == target && chars[idx + 1] == target {
            return Some(idx);
        }
        idx += 1;
    }
    None
}

fn find_unescaped_dollar(chars: &[char], start: usize) -> Option<usize> {
    let mut idx = start;
    while idx < chars.len() {
        if chars[idx] == '\n' {
            return None;
        }
        if chars[idx] == '$' && (idx == 0 || chars[idx - 1] != '\\') {
            return Some(idx);
        }
        idx += 1;
    }
    None
}

fn try_parse_md_link(chars: &[char], start: usize) -> Option<(String, String, usize)> {
    let mut idx = start + 1;
    while idx < chars.len() && chars[idx] != ']' {
        if chars[idx] == '\n' {
            return None;
        }
        idx += 1;
    }
    if idx + 2 >= chars.len() || chars[idx] != ']' || chars[idx + 1] != '(' {
        return None;
    }
    let label: String = chars[start + 1..idx].iter().collect();
    let href_start = idx + 2;
    let mut paren_depth = 1_i32;
    let mut j = href_start;
    while j < chars.len() {
        if chars[j] == '\n' {
            return None;
        }
        if chars[j] == '(' {
            paren_depth += 1;
        } else if chars[j] == ')' {
            paren_depth -= 1;
            if paren_depth == 0 {
                let href: String = chars[href_start..j].iter().collect();
                return Some((label, href.trim().to_string(), j + 1));
            }
        }
        j += 1;
    }
    None
}

// ============================================================================
// Block Tree -> Clean Standard Markdown Renderer
// ============================================================================

/// Render a page's block tree into clean, portable Markdown.
/// - `page_links`: optional map of `page_id -> (page_name, relative_md_href)`
/// - `asset_hrefs`: optional map of `asset_hash -> relative_asset_href` (e.g. `assets/abc123.png`)
pub fn render_blocks_to_markdown(
    blocks: &[Block],
    page_links: &HashMap<String, (String, String)>,
    asset_hrefs: &HashMap<String, String>,
) -> String {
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

    let mut sections: Vec<String> = Vec::new();
    if let Some(roots) = by_parent.get(&None) {
        for b in roots {
            let rendered = render_block_md(b, &by_parent, page_links, asset_hrefs);
            if !rendered.is_empty() {
                sections.push(rendered);
            }
        }
    }
    sections.join("\n\n")
}

fn render_block_md(
    block: &Block,
    by_parent: &HashMap<Option<String>, Vec<&Block>>,
    page_links: &HashMap<String, (String, String)>,
    asset_hrefs: &HashMap<String, String>,
) -> String {
    let props = block.props_value();
    let content = block.content_value();
    let children = by_parent
        .get(&Some(block.id.clone()))
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    match block.block_type.as_str() {
        "paragraph" => render_inline_md(&content, &block.plain_text, page_links),

        "heading" => {
            let level = props
                .get("level")
                .and_then(Value::as_u64)
                .unwrap_or(1)
                .clamp(1, 4) as usize;
            let text = render_inline_md(&content, &block.plain_text, page_links);
            format!("{} {}", "#".repeat(level), text)
        }

        "toggle_heading" | "toggle" => {
            let collapsed = is_block_collapsed(&block.props_json);
            let summary_text = render_inline_md(&content, &block.plain_text, page_links);
            let summary_inner = if block.block_type == "toggle_heading" {
                let level = props
                    .get("level")
                    .and_then(Value::as_u64)
                    .unwrap_or(2)
                    .clamp(1, 4) as usize;
                format!("<h{level}>{summary_text}</h{level}>")
            } else {
                summary_text
            };
            let open_attr = if collapsed { "" } else { " open" };
            let child_md: Vec<String> = children
                .iter()
                .map(|c| render_block_md(c, by_parent, page_links, asset_hrefs))
                .filter(|s| !s.is_empty())
                .collect();
            if child_md.is_empty() {
                format!("<details{open_attr}>\n<summary>{summary_inner}</summary>\n</details>")
            } else {
                format!(
                    "<details{open_attr}>\n<summary>{summary_inner}</summary>\n\n{}\n\n</details>",
                    child_md.join("\n\n")
                )
            }
        }

        "callout" => {
            let icon = props.get("icon").and_then(Value::as_str).unwrap_or("💡");
            let kind = match icon {
                "⚠️" | "⚠" => "warning",
                "🚨" | "❌" => "danger",
                "❓" => "question",
                "✅" => "success",
                "💡" => "tip",
                "📋" => "abstract",
                "🧪" => "example",
                _ => "note",
            };
            let fold = if is_block_collapsed(&block.props_json) {
                "-"
            } else {
                ""
            };
            let title = render_inline_md(&content, &block.plain_text, page_links);
            let mut lines = vec![format!("> [!{kind}]{fold} {title}").trim_end().to_string()];
            for child in children {
                let child_str = render_block_md(child, by_parent, page_links, asset_hrefs);
                for l in child_str.lines() {
                    lines.push(if l.is_empty() {
                        ">".to_string()
                    } else {
                        format!("> {l}")
                    });
                }
            }
            lines.join("\n")
        }

        "quote" => {
            let text = render_inline_md(&content, &block.plain_text, page_links);
            let mut lines: Vec<String> = text
                .lines()
                .map(|l| if l.is_empty() { ">".into() } else { format!("> {l}") })
                .collect();
            for child in children {
                let child_str = render_block_md(child, by_parent, page_links, asset_hrefs);
                for l in child_str.lines() {
                    lines.push(if l.is_empty() { ">".into() } else { format!("> {l}") });
                }
            }
            lines.join("\n")
        }

        "divider" => "---".to_string(),

        "code_block" => {
            let lang = props
                .get("language")
                .and_then(Value::as_str)
                .unwrap_or("");
            let lang_str = if lang == "plaintext" { "" } else { lang };
            let code = extract_raw_code(&content, &block.plain_text);
            format!("```{lang_str}\n{code}\n```")
        }

        "math_block" => {
            let latex = props
                .get("latex")
                .and_then(Value::as_str)
                .unwrap_or(&block.plain_text)
                .trim();
            format!("$$\n{latex}\n$$")
        }

        "bullet_list" | "ordered_list" => {
            let ordered = block.block_type == "ordered_list";
            render_list_md(&content, &block.plain_text, ordered, page_links)
        }

        "table" => render_table_md(&content, &props, page_links),

        "image" => {
            let caption = props
                .get("caption")
                .and_then(Value::as_str)
                .unwrap_or(&block.plain_text);
            let href = props
                .get("asset_hash")
                .or_else(|| props.get("assetHash"))
                .and_then(Value::as_str)
                .and_then(|h| asset_hrefs.get(h).cloned())
                .or_else(|| props.get("src").and_then(Value::as_str).map(String::from))
                .unwrap_or_default();
            format!("![{caption}]({href})")
        }

        "subpage_link" | "subpage" | "page_link" => {
            let target_id = props
                .get("target_page_id")
                .or_else(|| props.get("targetPageId"))
                .and_then(Value::as_str);
            if let Some(pid) = target_id {
                if let Some((name, href)) = page_links.get(pid) {
                    return format!("[{name}]({href})");
                }
                let fallback_name = props
                    .get("target_page_name")
                    .and_then(Value::as_str)
                    .unwrap_or(&block.plain_text);
                return format!("[{fallback_name}](nb-page://{pid})");
            }
            block.plain_text.clone()
        }

        "toc" => "<!-- toc -->".to_string(),

        "html_embed" => {
            let embed = props.get("html_embed").unwrap_or(&props);
            let title = embed
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Interactive HTML");
            let html = embed.get("html").and_then(Value::as_str).unwrap_or("");
            format!("<!-- notebook:html_embed title=\"{title}\" -->\n```html\n{html}\n```")
        }

        _ => render_inline_md(&content, &block.plain_text, page_links),
    }
}

fn extract_raw_code(content: &Value, fallback: &str) -> String {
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

pub(crate) fn render_inline_md(
    content: &Value,
    fallback: &str,
    page_links: &HashMap<String, (String, String)>,
) -> String {
    let Some(arr) = content.as_array() else {
        return fallback.to_string();
    };
    if arr.is_empty() {
        return fallback.to_string();
    }

    let mut out = String::new();
    for node in arr {
        let ntype = node.get("type").and_then(Value::as_str).unwrap_or("");
        match ntype {
            "text" => {
                let raw_text = node.get("text").and_then(Value::as_str).unwrap_or("");
                let mut piece = raw_text.to_string();
                if let Some(marks) = node.get("marks").and_then(Value::as_array) {
                    for mark in marks {
                        let mtype = mark.get("type").and_then(Value::as_str).unwrap_or("");
                        match mtype {
                            "code" => piece = format!("`{piece}`"),
                            "bold" => piece = format!("**{piece}**"),
                            "italic" => piece = format!("*{piece}*"),
                            "strike" => piece = format!("~~{piece}~~"),
                            "highlight" => piece = format!("=={piece}=="),
                            "underline" => piece = format!("<u>{piece}</u>"),
                            "link" => {
                                let raw_href = mark
                                    .get("attrs")
                                    .and_then(|a| a.get("href"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                let href = if let Some(pid) = raw_href.strip_prefix("nb-page://") {
                                    page_links
                                        .get(pid)
                                        .map(|(_, rel)| rel.as_str())
                                        .unwrap_or(raw_href)
                                } else {
                                    raw_href
                                };
                                piece = format!("[{piece}]({href})");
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
                out.push('$');
                out.push_str(latex);
                out.push('$');
            }
            "hardBreak" => out.push('\n'),
            "paragraph" => {
                if let Some(inner) = node.get("content") {
                    out.push_str(&render_inline_md(inner, "", page_links));
                }
            }
            _ => {}
        }
    }
    if out.is_empty() && !fallback.is_empty() {
        fallback.to_string()
    } else {
        out
    }
}

fn render_list_md(
    content: &Value,
    fallback: &str,
    ordered: bool,
    page_links: &HashMap<String, (String, String)>,
) -> String {
    let Some(arr) = content.as_array() else {
        return fallback
            .lines()
            .enumerate()
            .map(|(idx, l)| {
                if ordered {
                    format!("{}. {}", idx + 1, l)
                } else {
                    format!("- {l}")
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
    };

    let mut lines = Vec::new();
    for (idx, item) in arr.iter().enumerate() {
        let prefix = if ordered {
            format!("{}. ", idx + 1)
        } else {
            "- ".to_string()
        };
        if item.get("type").and_then(Value::as_str) == Some("listItem") {
            let text = item
                .get("content")
                .and_then(Value::as_array)
                .map(|children| {
                    children
                        .iter()
                        .map(|c| {
                            render_inline_md(
                                c.get("content").unwrap_or(&Value::Null),
                                "",
                                page_links,
                            )
                        })
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            lines.push(format!("{prefix}{text}"));
        } else {
            let text = render_inline_md(&Value::Array(vec![item.clone()]), "", page_links);
            if !text.is_empty() {
                lines.push(format!("{prefix}{text}"));
            }
        }
    }
    lines.join("\n")
}

fn render_table_md(
    content: &Value,
    props: &Value,
    page_links: &HashMap<String, (String, String)>,
) -> String {
    let mut rows: Vec<Vec<String>> = Vec::new();

    if let Some(arr) = content.as_array() {
        for row_val in arr {
            if row_val.get("type").and_then(Value::as_str) == Some("tableRow") {
                let mut cells = Vec::new();
                if let Some(cell_arr) = row_val.get("content").and_then(Value::as_array) {
                    for cell in cell_arr {
                        let cell_text = cell
                            .get("content")
                            .and_then(Value::as_array)
                            .map(|paras| {
                                paras
                                    .iter()
                                    .map(|p| {
                                        render_inline_md(
                                            p.get("content").unwrap_or(&Value::Null),
                                            "",
                                            page_links,
                                        )
                                    })
                                    .collect::<Vec<_>>()
                                    .join(" ")
                            })
                            .unwrap_or_default();
                        cells.push(cell_text.replace('\n', " "));
                    }
                }
                rows.push(cells);
            }
        }
    }

    if rows.is_empty() {
        if let Some(table_data) = props.get("table_data").and_then(Value::as_array) {
            for r in table_data {
                if let Some(arr) = r.as_array() {
                    rows.push(
                        arr.iter()
                            .map(|v| v.as_str().unwrap_or("").to_string())
                            .collect(),
                    );
                }
            }
        }
    }

    if rows.is_empty() {
        return String::new();
    }

    let cols = rows.iter().map(Vec::len).max().unwrap_or(1).max(1);
    let format_row = |cells: &[String]| -> String {
        let padded: Vec<&str> = (0..cols)
            .map(|i| cells.get(i).map(String::as_str).unwrap_or(""))
            .collect();
        format!("| {} |", padded.join(" | "))
    };

    let mut out = Vec::with_capacity(rows.len() + 1);
    out.push(format_row(&rows[0]));
    out.push(format!(
        "| {} |",
        (0..cols).map(|_| "---").collect::<Vec<_>>().join(" | ")
    ));
    for r in &rows[1..] {
        out.push(format_row(r));
    }
    out.join("\n")
}
