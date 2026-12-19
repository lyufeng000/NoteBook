use std::collections::HashMap;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde_json::{json, Value};

use crate::id::new_block_id;
use crate::models::{Block, BlockUpsertInput};
use crate::repo::{extract_nb_asset_url_hash, extract_plain_text, is_block_collapsed};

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
pub fn parse_markdown_to_blocks(raw: &str, asset_resolver: AssetResolver<'_>) -> ParsedMarkdown {
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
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

struct HtmlEmbedMarker {
    title: String,
    props: Option<Value>,
}

fn decode_marker_attr(raw: &str) -> String {
    raw.replace("&#10;", "\n")
        .replace("&#13;", "\r")
        .replace("&#45;", "-")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&amp;", "&")
}

fn extract_marker_attr(body: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=\"");
    let start = body.find(&needle)? + needle.len();
    let rest = &body[start..];
    let end = rest.find('"')?;
    Some(decode_marker_attr(&rest[..end]))
}

fn parse_html_embed_marker(trimmed: &str) -> Option<HtmlEmbedMarker> {
    const PREFIX: &str = "<!-- notebook:html_embed";
    if trimmed.len() <= PREFIX.len()
        || !trimmed.as_bytes()[..PREFIX.len()].eq_ignore_ascii_case(PREFIX.as_bytes())
    {
        return None;
    }
    let rest = &trimmed[PREFIX.len()..];
    let end = rest.find("-->")?;
    if !rest[end + 3..].trim().is_empty() {
        return None;
    }
    let body = &rest[..end];
    let title_attr =
        extract_marker_attr(body, "title").unwrap_or_else(|| "Interactive HTML".to_string());
    let props = extract_marker_attr(body, "props")
        .and_then(|b64| BASE64_STANDARD.decode(b64).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|val| val.as_object().cloned())
        .map(Value::Object);
    let title = props
        .as_ref()
        .and_then(|v| v.get("title"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or(title_attr);
    Some(HtmlEmbedMarker { title, props })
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
            let (consumed, collapsed, summary_raw, inner_lines) =
                consume_details_block(&lines[i..]);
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
            emit_notion_aside_callout(
                &inner_lines,
                parent_block_id,
                sibling_order,
                out,
                asset_resolver,
            );
            continue;
        }

        // 2b. Round-trip `html_embed` marker followed by a dynamic-length fenced HTML block.
        if let Some(marker) = parse_html_embed_marker(trimmed) {
            let mut parsed_embed: Option<(usize, String, String)> = None;
            if i + 1 < len {
                if let Some((fence_char, fence_len, _lang)) =
                    parse_code_fence_open(lines[i + 1].trim())
                {
                    let mut j = i + 2;
                    let mut html_lines: Vec<&str> = Vec::new();
                    while j < len {
                        if is_code_fence_close(lines[j].trim(), fence_char, fence_len) {
                            j += 1;
                            break;
                        }
                        html_lines.push(lines[j]);
                        j += 1;
                    }
                    let html = html_lines.join("\n");
                    let mut embed = marker.props.unwrap_or_else(|| json!({}));
                    match embed.as_object_mut() {
                        Some(obj) => {
                            obj.insert("title".to_string(), Value::String(marker.title.clone()));
                            obj.insert("html".to_string(), Value::String(html));
                        }
                        None => {
                            embed = json!({ "title": marker.title.clone(), "html": html });
                        }
                    }
                    let props_json = json!({ "html_embed": embed }).to_string();
                    parsed_embed = Some((j, props_json, marker.title));
                }
            }
            if let Some((next_i, props_json, title)) = parsed_embed {
                let order = *sibling_order;
                *sibling_order += 1000.0;
                out.push(BlockUpsertInput {
                    id: Some(new_block_id()),
                    parent_block_id: parent_block_id.map(str::to_string),
                    block_type: "html_embed".to_string(),
                    sort_order: order,
                    props_json,
                    content_json: "[]".to_string(),
                    plain_text: Some(title),
                });
                i = next_i;
                continue;
            }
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
            let props_json =
                json!({ "language": if lang.is_empty() { "plaintext" } else { lang } }).to_string();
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
            let parsed_math = if let Some(close_pos) = after_open.find("$$") {
                if after_open[close_pos + 2..].trim().is_empty() {
                    Some((i + 1, after_open[..close_pos].trim().to_string()))
                } else {
                    None
                }
            } else {
                let mut scan = i + 1;
                let mut math_lines = Vec::new();
                if !after_open.is_empty() {
                    math_lines.push(after_open);
                }
                let mut found_close = None;
                while scan < len {
                    let cur = lines[scan].trim();
                    if let Some(before_close) = cur.strip_suffix("$$") {
                        if !before_close.trim().is_empty() {
                            math_lines.push(before_close.trim());
                        }
                        found_close = Some(scan + 1);
                        break;
                    }
                    math_lines.push(lines[scan]);
                    scan += 1;
                }
                found_close.map(|next_i| (next_i, math_lines.join("\n").trim().to_string()))
            };
            if let Some((next_i, latex)) = parsed_math {
                i = next_i;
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
            emit_image_block(
                &alt,
                &target,
                parent_block_id,
                sibling_order,
                out,
                asset_resolver,
            );
            continue;
        }

        // 8. Standalone internal `.md` page link or standalone `[[Page]]` line -> `subpage_link` placeholder.
        if let Some((label, target, is_wiki)) = parse_standalone_page_link(trimmed) {
            i += 1;
            let props_json = if is_wiki {
                json!({
                    "target_page_name": label,
                    "pending_wikilink": target,
                    "pending_raw": trimmed,
                })
                .to_string()
            } else {
                json!({
                    "target_page_name": label,
                    "pending_mdlink": target,
                    "pending_raw": trimmed,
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
            emit_table_block(
                &header_cells,
                &body_rows,
                parent_block_id,
                sibling_order,
                out,
            );
            continue;
        }

        // 11/12. Unordered & ordered lists (including indentation-based nested sub-lists).
        if let Some(first_marker) = parse_list_marker_line(line) {
            let mut cursor = i;
            let list = parse_list_at(
                lines,
                &mut cursor,
                first_marker.indent,
                first_marker.ordered,
            );
            i = cursor;
            let block_type = if list.ordered {
                "ordered_list"
            } else {
                "bullet_list"
            };
            emit_parsed_list(block_type, &list, parent_block_id, sibling_order, out);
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

    (
        consumed.max(1),
        collapsed,
        summary.trim().to_string(),
        inner_lines,
    )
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
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<'
            && chars
                .get(i + 1)
                .is_some_and(|c| c.is_ascii_alphabetic() || *c == '/')
        {
            let mut j = i + 1;
            let mut found_gt = false;
            while j < chars.len() {
                if chars[j] == '>' {
                    found_gt = true;
                    break;
                }
                if chars[j] == '<' || chars[j] == '\n' {
                    break;
                }
                j += 1;
            }
            if found_gt {
                i = j + 1;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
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
            if !first_ch.is_ascii_alphanumeric()
                && !first_ch.is_ascii_punctuation()
                && first_ch > '\u{2000}'
            {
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
    let mut text = rest.trim();
    let stripped_hashes = text.trim_end_matches('#');
    if stripped_hashes.len() < text.len()
        && (stripped_hashes.is_empty() || stripped_hashes.ends_with([' ', '\t']))
    {
        text = stripped_hashes.trim();
    }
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
        let _ = rest;
        let chars: Vec<char> = trimmed.chars().collect();
        let mut idx = 2_usize;
        let mut close_bracket = None;
        while idx < chars.len() {
            if chars[idx] == '\n' {
                return None;
            }
            if chars[idx] == '\\' && idx + 1 < chars.len() {
                idx += 2;
                continue;
            }
            if chars[idx] == ']' && chars.get(idx + 1) == Some(&'(') {
                close_bracket = Some(idx);
                break;
            }
            idx += 1;
        }
        if let Some(close) = close_bracket {
            let alt: String = chars[2..close].iter().collect();
            let alt = unescape_markdown_text(&alt);
            if let Some((url, next_i)) = parse_link_destination(&chars, close + 1) {
                if next_i == chars.len() && !url.is_empty() && !alt.contains('\n') {
                    return Some((alt, url));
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
    if trimmed.starts_with('[') {
        let chars: Vec<char> = trimmed.chars().collect();
        if let Some((label, href, next_i)) = try_parse_md_link(&chars, 0) {
            if next_i == chars.len() {
                let href = href.trim();
                let is_remote = href.starts_with("http://") || href.starts_with("https://");
                let href_no_frag = href.split('#').next().unwrap_or(href);
                if !is_remote
                    && !href_no_frag.is_empty()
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

fn find_table_math_close(chars: &[char], open_idx: usize) -> Option<usize> {
    let mut j = open_idx + 1;
    while j < chars.len() {
        if chars[j] == '\\' && j + 1 < chars.len() {
            j += 2;
            continue;
        }
        if chars[j] == '$' {
            if j == open_idx + 1 {
                return None;
            }
            let preceded_by_space = chars[j - 1].is_whitespace();
            let next_is_digit = chars.get(j + 1).is_some_and(char::is_ascii_digit);
            if preceded_by_space || next_is_digit {
                return None;
            }
            return Some(j);
        }
        j += 1;
    }
    None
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

    while idx < chars.len() {
        let ch = chars[idx];
        // Keep backslash escapes intact for `parse_inline`; they must not split a cell.
        if ch == '\\' && idx + 1 < chars.len() && chars[idx + 1].is_ascii_punctuation() {
            current.push(ch);
            current.push(chars[idx + 1]);
            idx += 2;
            continue;
        }
        if ch == '`' {
            // Skip the whole code span (supports multi-backtick delimiters and pipes inside code).
            let mut run = 1_usize;
            while idx + run < chars.len() && chars[idx + run] == '`' {
                run += 1;
            }
            let mut search = idx + run;
            let mut close_idx = None;
            while search < chars.len() {
                if chars[search] == '`' {
                    let mut close_run = 1_usize;
                    while search + close_run < chars.len() && chars[search + close_run] == '`' {
                        close_run += 1;
                    }
                    if close_run == run {
                        close_idx = Some(search + close_run);
                        break;
                    }
                    search += close_run;
                } else {
                    search += 1;
                }
            }
            let end = close_idx.unwrap_or(idx + run);
            for c in &chars[idx..end] {
                current.push(*c);
            }
            idx = end;
            continue;
        }
        if ch == '$' {
            let escaped = idx > 0 && chars[idx - 1] == '\\';
            if !escaped {
                if let Some(close_idx) = find_table_math_close(&chars, idx) {
                    for c in &chars[idx..=close_idx] {
                        current.push(*c);
                    }
                    idx = close_idx + 1;
                    continue;
                }
            }
            current.push(ch);
            idx += 1;
            continue;
        }
        if ch == '|' {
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

#[derive(Debug, Clone)]
struct MdListItem {
    text: String,
    children: Vec<MdList>,
}

#[derive(Debug, Clone)]
struct MdList {
    ordered: bool,
    items: Vec<MdListItem>,
}

struct ListMarkerInfo<'a> {
    indent: usize,
    ordered: bool,
    text: &'a str,
}

fn leading_indent_columns(line: &str) -> (usize, usize) {
    let mut cols = 0_usize;
    let mut bytes = 0_usize;
    for ch in line.chars() {
        match ch {
            ' ' => {
                cols += 1;
                bytes += 1;
            }
            '\t' => {
                cols = (cols / 4 + 1) * 4;
                bytes += 1;
            }
            _ => break,
        }
    }
    (cols, bytes)
}

fn parse_list_marker_line(line: &str) -> Option<ListMarkerInfo<'_>> {
    let (indent, byte_idx) = leading_indent_columns(line);
    let rest = &line[byte_idx..];
    let bytes = rest.as_bytes();
    if bytes.len() >= 2
        && matches!(bytes[0], b'-' | b'*' | b'+')
        && (bytes[1] == b' ' || bytes[1] == b'\t')
    {
        let text = rest[2..].trim();
        return Some(ListMarkerInfo {
            indent,
            ordered: false,
            text,
        });
    }
    let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits == 0 || digits > 6 {
        return None;
    }
    let after_digits = &rest[digits..];
    let after_bytes = after_digits.as_bytes();
    if after_bytes.len() < 2
        || !matches!(after_bytes[0], b'.' | b')')
        || !matches!(after_bytes[1], b' ' | b'\t')
    {
        return None;
    }
    let text = after_digits[2..].trim();
    Some(ListMarkerInfo {
        indent,
        ordered: true,
        text,
    })
}

fn parse_list_at(lines: &[&str], cursor: &mut usize, base_indent: usize, ordered: bool) -> MdList {
    let mut items: Vec<MdListItem> = Vec::new();
    while *cursor < lines.len() {
        let Some(marker) = parse_list_marker_line(lines[*cursor]) else {
            break;
        };
        if marker.indent != base_indent || marker.ordered != ordered {
            break;
        }
        let text = marker.text.to_string();
        *cursor += 1;
        let mut children: Vec<MdList> = Vec::new();
        while *cursor < lines.len() {
            let Some(next) = parse_list_marker_line(lines[*cursor]) else {
                break;
            };
            if next.indent <= base_indent {
                break;
            }
            let child_indent = next.indent;
            let child_ordered = next.ordered;
            let before = *cursor;
            let child = parse_list_at(lines, cursor, child_indent, child_ordered);
            if child.items.is_empty() {
                *cursor = before;
                break;
            }
            children.push(child);
        }
        items.push(MdListItem { text, children });
    }
    MdList { ordered, items }
}

fn list_items_to_tiptap_json(list: &MdList) -> Value {
    let items: Vec<Value> = list
        .items
        .iter()
        .map(|item| {
            let mut content = vec![json!({
                "type": "paragraph",
                "content": parse_inline(&item.text),
            })];
            for child in &item.children {
                content.push(json!({
                    "type": if child.ordered { "orderedList" } else { "bulletList" },
                    "content": list_items_to_tiptap_json(child),
                }));
            }
            json!({
                "type": "listItem",
                "content": content,
            })
        })
        .collect();
    Value::Array(items)
}

fn emit_parsed_list(
    block_type: &str,
    list: &MdList,
    parent_block_id: Option<&str>,
    sibling_order: &mut f64,
    out: &mut Vec<BlockUpsertInput>,
) {
    let content_json = list_items_to_tiptap_json(list).to_string();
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
    parse_inline_with_depth(input, 0)
}

fn push_nodes_with_mark(inner: Vec<Value>, mark: Value, nodes: &mut Vec<Value>) {
    for mut node in inner {
        if node.get("type").and_then(Value::as_str) == Some("text") {
            match node.get_mut("marks").and_then(Value::as_array_mut) {
                Some(marks) => marks.push(mark.clone()),
                None => {
                    node["marks"] = json!([mark.clone()]);
                }
            }
        }
        nodes.push(node);
    }
}

fn parse_inline_with_depth(input: &str, depth: u8) -> Vec<Value> {
    if depth >= 6 {
        let plain = unescape_markdown_text(input);
        return if plain.is_empty() {
            Vec::new()
        } else {
            vec![json!({ "type": "text", "text": plain })]
        };
    }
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

        // Backslash escape (`\$`, `\*`, `\[`, etc.) - any ASCII punctuation is literal.
        if chars[i] == '\\' && i + 1 < len && chars[i + 1].is_ascii_punctuation() {
            buf.push(chars[i + 1]);
            i += 2;
            continue;
        }

        // Inline code: matching runs of N backticks (supports code containing backticks).
        if chars[i] == '`' {
            let mut run = 1_usize;
            while i + run < len && chars[i + run] == '`' {
                run += 1;
            }
            let mut search = i + run;
            let mut close = None;
            while search < len {
                if chars[search] == '`' {
                    let mut close_run = 1_usize;
                    while search + close_run < len && chars[search + close_run] == '`' {
                        close_run += 1;
                    }
                    if close_run == run {
                        close = Some(search);
                        break;
                    }
                    search += close_run;
                } else {
                    search += 1;
                }
            }
            if let Some(close_idx) = close {
                let mut code: String = chars[i + run..close_idx].iter().collect();
                if code.starts_with(' ')
                    && code.ends_with(' ')
                    && !code.chars().all(|c| c == ' ')
                    && code.len() >= 2
                {
                    code = code[1..code.len() - 1].to_string();
                }
                if !code.is_empty() {
                    flush_buf(&mut buf, &mut nodes);
                    nodes.push(json!({
                        "type": "text",
                        "text": code,
                        "marks": [{ "type": "code" }],
                    }));
                    i = close_idx + run;
                    continue;
                }
            }
            for _ in 0..run {
                buf.push('`');
            }
            i += run;
            continue;
        }

        // Inline LaTeX math: `$$...$$` on same line, then `$...$`
        if chars[i] == '$' && i + 1 < len && chars[i + 1] == '$' {
            if let Some(end) = find_double(&chars, '$', i + 2) {
                let latex: String = chars[i + 2..end].iter().collect();
                let trimmed_latex = latex.trim();
                if !trimmed_latex.is_empty() && !trimmed_latex.contains('\n') {
                    flush_buf(&mut buf, &mut nodes);
                    nodes.push(json!({
                        "type": "inlineMath",
                        "attrs": { "latex": trimmed_latex },
                    }));
                    i = end + 2;
                    continue;
                }
            }
        }
        if chars[i] == '$' && (i + 1 >= len || chars[i + 1] != '$') {
            if let Some(end) = find_unescaped_dollar(&chars, i + 1) {
                let currency_like = chars[end - 1].is_whitespace()
                    && chars.get(end + 1).is_some_and(char::is_ascii_digit);
                if !currency_like {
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
        }

        // Underline HTML tag: `<u>...</u>` -> underline mark (supports nested inline marks).
        if chars[i] == '<' && chars_start_with_ci(&chars, i, "<u>") {
            let inner_start = i + 3;
            if let Some(rel_close) = find_sub_ci(&chars, inner_start, "</u>") {
                let inner: String = chars[inner_start..rel_close].iter().collect();
                let inner_nodes = parse_inline(&inner);
                flush_buf(&mut buf, &mut nodes);
                for mut node in inner_nodes {
                    if node.get("type").and_then(Value::as_str) == Some("text") {
                        match node.get_mut("marks").and_then(Value::as_array_mut) {
                            Some(marks) => marks.push(json!({ "type": "underline" })),
                            None => {
                                node["marks"] = json!([{ "type": "underline" }]);
                            }
                        }
                    }
                    nodes.push(node);
                }
                i = rel_close + 4;
                continue;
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
                let mut inner_nodes = parse_inline_with_depth(&label, depth + 1);
                if inner_nodes.is_empty() && !label.is_empty() {
                    inner_nodes.push(json!({ "type": "text", "text": label }));
                }
                push_nodes_with_mark(
                    inner_nodes,
                    json!({
                        "type": "link",
                        "attrs": { "href": final_href },
                    }),
                    &mut nodes,
                );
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
                    let inner_nodes = parse_inline_with_depth(&text, depth + 1);
                    push_nodes_with_mark(inner_nodes, json!({ "type": "bold" }), &mut nodes);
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
                    let inner_nodes = parse_inline_with_depth(&text, depth + 1);
                    push_nodes_with_mark(inner_nodes, json!({ "type": "highlight" }), &mut nodes);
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
                    let inner_nodes = parse_inline_with_depth(&text, depth + 1);
                    push_nodes_with_mark(inner_nodes, json!({ "type": "strike" }), &mut nodes);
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
                    let inner_nodes = parse_inline_with_depth(&text, depth + 1);
                    push_nodes_with_mark(inner_nodes, json!({ "type": "italic" }), &mut nodes);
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

fn chars_start_with_ci(chars: &[char], idx: usize, needle: &str) -> bool {
    let pat: Vec<char> = needle.chars().collect();
    if idx + pat.len() > chars.len() {
        return false;
    }
    pat.iter()
        .zip(&chars[idx..idx + pat.len()])
        .all(|(a, b)| a.eq_ignore_ascii_case(b))
}

fn find_sub_ci(chars: &[char], from: usize, needle: &str) -> Option<usize> {
    let pat: Vec<char> = needle.chars().collect();
    if pat.is_empty() || from >= chars.len() {
        return None;
    }
    (from..=chars.len().saturating_sub(pat.len())).find(|&p| {
        pat.iter()
            .zip(&chars[p..p + pat.len()])
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
    })
}

fn unescape_markdown_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(&next) = chars.peek() {
                if next.is_ascii_punctuation() {
                    out.push(next);
                    chars.next();
                    continue;
                }
            }
        }
        out.push(c);
    }
    out
}

/// Parse a Markdown link destination beginning at `open_paren` (which must point at `(`).
/// Supports `<angle bracket>` destinations, backslash-escaped punctuation, and balanced
/// parentheses in bare destinations. Returns the decoded destination and index after `)`.
fn parse_link_destination(chars: &[char], open_paren: usize) -> Option<(String, usize)> {
    if chars.get(open_paren) != Some(&'(') {
        return None;
    }
    let len = chars.len();
    let mut j = open_paren + 1;
    while j < len && (chars[j] == ' ' || chars[j] == '\t') {
        j += 1;
    }
    if j < len && chars[j] == '<' {
        j += 1;
        let mut href = String::new();
        let mut closed = false;
        while j < len {
            let c = chars[j];
            if c == '\n' || c == '\r' {
                return None;
            }
            if c == '\\' && j + 1 < len && chars[j + 1].is_ascii_punctuation() {
                href.push(chars[j + 1]);
                j += 2;
                continue;
            }
            if c == '>' {
                closed = true;
                j += 1;
                break;
            }
            if c == '<' {
                return None;
            }
            href.push(c);
            j += 1;
        }
        if !closed {
            return None;
        }
        while j < len && chars[j] != ')' {
            if chars[j] == '\n' || chars[j] == '\r' {
                return None;
            }
            j += 1;
        }
        if j < len {
            return Some((href, j + 1));
        }
        return None;
    }
    let mut href = String::new();
    let mut paren_depth = 1_i32;
    while j < len {
        let c = chars[j];
        if c == '\n' || c == '\r' {
            return None;
        }
        if c == '\\' && j + 1 < len && chars[j + 1].is_ascii_punctuation() {
            href.push(chars[j + 1]);
            j += 2;
            continue;
        }
        if c == '(' {
            paren_depth += 1;
        } else if c == ')' {
            paren_depth -= 1;
            if paren_depth == 0 {
                return Some((href.trim().to_string(), j + 1));
            }
        }
        href.push(c);
        j += 1;
    }
    None
}

fn try_parse_md_link(chars: &[char], start: usize) -> Option<(String, String, usize)> {
    if chars.get(start) != Some(&'[') {
        return None;
    }
    let mut idx = start + 1;
    while idx < chars.len() && chars[idx] != ']' {
        if chars[idx] == '\n' {
            return None;
        }
        if chars[idx] == '\\' && idx + 1 < chars.len() {
            idx += 2;
            continue;
        }
        idx += 1;
    }
    if idx + 1 >= chars.len() || chars[idx] != ']' || chars[idx + 1] != '(' {
        return None;
    }
    let raw_label: String = chars[start + 1..idx].iter().collect();
    let (href, next_i) = parse_link_destination(chars, idx + 1)?;
    Some((raw_label, href, next_i))
}

/// Escape plain text so Markdown parsers (our importer and standard CommonMark) keep it literal.
pub(crate) fn escape_markdown_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    for ch in raw.chars() {
        if ch.is_ascii_punctuation()
            && matches!(
                ch,
                '\\' | '`'
                    | '*'
                    | '_'
                    | '{'
                    | '}'
                    | '['
                    | ']'
                    | '('
                    | ')'
                    | '#'
                    | '+'
                    | '-'
                    | '.'
                    | '!'
                    | '|'
                    | '>'
                    | '<'
                    | '~'
                    | '='
                    | '$'
            )
        {
            // Only escape characters that are syntax in this parser or at Markdown block starts.
            if matches!(
                ch,
                '\\' | '`'
                    | '*'
                    | '_'
                    | '['
                    | ']'
                    | '('
                    | ')'
                    | '#'
                    | '+'
                    | '-'
                    | '.'
                    | '|'
                    | '>'
                    | '<'
                    | '~'
                    | '='
                    | '$'
            ) {
                out.push('\\');
            }
        }
        out.push(ch);
    }
    out
}

/// Percent-encode a relative filesystem-derived Markdown href (spaces, parentheses, `%`, etc.)
/// while keeping readable Unicode path segments.
pub(crate) fn encode_markdown_path_href(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    for ch in raw.chars() {
        let is_safe_ascii = ch.is_ascii_alphanumeric()
            || matches!(
                ch,
                '-' | '_'
                    | '.'
                    | '~'
                    | '/'
                    | '!'
                    | '$'
                    | '&'
                    | '\''
                    | '*'
                    | '+'
                    | ','
                    | ';'
                    | '='
                    | ':'
                    | '@'
            );
        if !ch.is_ascii() || is_safe_ascii {
            out.push(ch);
        } else {
            let mut buf = [0_u8; 4];
            for b in ch.encode_utf8(&mut buf).as_bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    out
}

/// Format an arbitrary link destination (e.g. remote URL or internal fallback) as valid Markdown.
fn format_markdown_destination(href: &str) -> String {
    if !href.chars().any(|c| {
        c.is_whitespace() || c.is_control() || matches!(c, '(' | ')' | '<' | '>' | '|' | '\\')
    }) {
        return href.to_string();
    }
    let mut out = String::with_capacity(href.len() + 8);
    out.push('<');
    for ch in href.chars() {
        if matches!(ch, '>' | '<' | '|' | '\\' | '\n' | '\r') {
            let mut buf = [0_u8; 4];
            for b in ch.encode_utf8(&mut buf).as_bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        } else {
            out.push(ch);
        }
    }
    out.push('>');
    out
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
                .map(|l| {
                    if l.is_empty() {
                        ">".into()
                    } else {
                        format!("> {l}")
                    }
                })
                .collect();
            for child in children {
                let child_str = render_block_md(child, by_parent, page_links, asset_hrefs);
                for l in child_str.lines() {
                    lines.push(if l.is_empty() {
                        ">".into()
                    } else {
                        format!("> {l}")
                    });
                }
            }
            lines.join("\n")
        }

        "divider" => "---".to_string(),

        "code_block" => {
            let lang = props.get("language").and_then(Value::as_str).unwrap_or("");
            let lang_str = if lang == "plaintext" { "" } else { lang };
            let code = extract_raw_code(&content, &block.plain_text);
            let safe_lang: String = lang_str
                .chars()
                .filter(|c| !c.is_whitespace() && *c != '`' && *c != '~')
                .collect();
            let fence = fence_for_content(&code);
            format!("{fence}{safe_lang}\n{code}\n{fence}")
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
                .and_then(|h| {
                    let key = extract_nb_asset_url_hash(h)
                        .unwrap_or_else(|| h.trim().to_ascii_lowercase());
                    asset_hrefs.get(&key).cloned()
                })
                .or_else(|| {
                    props.get("src").and_then(Value::as_str).map(|s| {
                        extract_nb_asset_url_hash(s)
                            .and_then(|h| asset_hrefs.get(&h).cloned())
                            .unwrap_or_else(|| s.to_string())
                    })
                })
                .unwrap_or_default();
            let alt = escape_markdown_text(caption);
            let destination = format_markdown_destination(&href);
            format!("![{alt}]({destination})")
        }

        "subpage_link" | "subpage" | "page_link" => {
            let target_id = props
                .get("target_page_id")
                .or_else(|| props.get("targetPageId"))
                .and_then(Value::as_str);
            if let Some(pid) = target_id {
                if let Some((name, href)) = page_links.get(pid) {
                    return format!(
                        "[{}]({})",
                        escape_markdown_text(name),
                        format_markdown_destination(href)
                    );
                }
                let fallback_name = props
                    .get("target_page_name")
                    .and_then(Value::as_str)
                    .unwrap_or(&block.plain_text);
                return format!("[{}](nb-page://{pid})", escape_markdown_text(fallback_name));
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
            let mut metadata = embed.as_object().cloned().unwrap_or_default();
            metadata.remove("html");
            metadata.insert("title".to_string(), Value::String(title.to_string()));
            let metadata_json = Value::Object(metadata).to_string();
            let encoded = BASE64_STANDARD.encode(metadata_json.as_bytes());
            let title_attr = escape_marker_attr(title);
            let fence = fence_for_content(html);
            format!(
                "<!-- notebook:html_embed title=\"{title_attr}\" props=\"{encoded}\" -->\n{fence}html\n{html}\n{fence}"
            )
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

fn longest_backtick_run(text: &str) -> usize {
    let mut longest = 0_usize;
    let mut current = 0_usize;
    for ch in text.chars() {
        if ch == '`' {
            current += 1;
            if current > longest {
                longest = current;
            }
        } else {
            current = 0;
        }
    }
    longest
}

/// Pick a backtick fence strictly longer than any backtick run in the content.
fn fence_for_content(content: &str) -> String {
    "`".repeat(longest_backtick_run(content).saturating_add(1).max(3))
}

fn escape_marker_attr(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('-', "&#45;")
        .replace('\n', "&#10;")
        .replace('\r', "&#13;")
}

fn format_code_span(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let delimiter = "`".repeat(longest_backtick_run(text).saturating_add(1));
    let all_spaces = text.chars().all(|c| c == ' ');
    let needs_padding = text.starts_with('`')
        || text.ends_with('`')
        || (!all_spaces && (text.starts_with(' ') || text.ends_with(' ')));
    if needs_padding {
        format!("{delimiter} {text} {delimiter}")
    } else {
        format!("{delimiter}{text}{delimiter}")
    }
}

pub(crate) fn render_inline_md(
    content: &Value,
    fallback: &str,
    page_links: &HashMap<String, (String, String)>,
) -> String {
    let Some(arr) = content.as_array() else {
        return escape_markdown_text(fallback);
    };
    if arr.is_empty() {
        return escape_markdown_text(fallback);
    }

    let mut out = String::new();
    for node in arr {
        let ntype = node.get("type").and_then(Value::as_str).unwrap_or("");
        match ntype {
            "text" => {
                let raw_text = node.get("text").and_then(Value::as_str).unwrap_or("");
                let mut piece = escape_markdown_text(raw_text);
                if let Some(marks) = node.get("marks").and_then(Value::as_array) {
                    for mark in marks {
                        let mtype = mark.get("type").and_then(Value::as_str).unwrap_or("");
                        match mtype {
                            "code" => piece = format_code_span(raw_text),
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
                                    match page_links.get(pid) {
                                        Some((_, rel)) => rel.clone(),
                                        None => format_markdown_destination(raw_href),
                                    }
                                } else {
                                    format_markdown_destination(raw_href)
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
            "textStyle" => {
                if let Some(inner) = node.get("content") {
                    out.push_str(&render_inline_md(inner, "", page_links));
                }
            }
            _ => {}
        }
    }
    if out.is_empty() && !fallback.is_empty() {
        escape_markdown_text(fallback)
    } else {
        out
    }
}

fn render_list_items_md(
    items: &[Value],
    ordered: bool,
    indent: &str,
    page_links: &HashMap<String, (String, String)>,
    out: &mut Vec<String>,
) {
    for (idx, item) in items.iter().enumerate() {
        let marker = if ordered {
            format!("{}. ", idx + 1)
        } else {
            "- ".to_string()
        };
        let line_prefix = format!("{indent}{marker}");
        if item.get("type").and_then(Value::as_str) == Some("listItem") {
            let mut text_parts: Vec<String> = Vec::new();
            let mut nested_lines: Vec<String> = Vec::new();
            let child_indent = format!("{indent}{}", " ".repeat(marker.len()));
            if let Some(children) = item.get("content").and_then(Value::as_array) {
                for child in children {
                    match child.get("type").and_then(Value::as_str).unwrap_or("") {
                        "bulletList" | "orderedList" => {
                            let nested_ordered =
                                child.get("type").and_then(Value::as_str) == Some("orderedList");
                            if let Some(nested_items) =
                                child.get("content").and_then(Value::as_array)
                            {
                                render_list_items_md(
                                    nested_items,
                                    nested_ordered,
                                    &child_indent,
                                    page_links,
                                    &mut nested_lines,
                                );
                            }
                        }
                        "paragraph" => {
                            let rendered = render_inline_md(
                                child.get("content").unwrap_or(&Value::Null),
                                "",
                                page_links,
                            );
                            if !rendered.is_empty() {
                                text_parts.push(rendered);
                            }
                        }
                        "text" => {
                            let rendered = render_inline_md(
                                &Value::Array(vec![child.clone()]),
                                "",
                                page_links,
                            );
                            if !rendered.is_empty() {
                                text_parts.push(rendered);
                            }
                        }
                        _ => {
                            if let Some(inner) = child.get("content") {
                                let rendered = render_inline_md(inner, "", page_links);
                                if !rendered.is_empty() {
                                    text_parts.push(rendered);
                                }
                            }
                        }
                    }
                }
            }
            out.push(format!("{line_prefix}{}", text_parts.join(" ")));
            out.extend(nested_lines);
        } else {
            let text = render_inline_md(&Value::Array(vec![item.clone()]), "", page_links);
            if !text.is_empty() {
                out.push(format!("{line_prefix}{text}"));
            }
        }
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
                let literal = escape_markdown_text(l);
                if ordered {
                    format!("{}. {}", idx + 1, literal)
                } else {
                    format!("- {literal}")
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
    };
    let mut lines = Vec::new();
    render_list_items_md(arr, ordered, "", page_links, &mut lines);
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
                            .map(|v| {
                                escape_markdown_text(v.as_str().unwrap_or("")).replace('\n', " ")
                            })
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
