use std::collections::HashMap;

use notebook_core::{Block, PageWithBlocks};
use serde_json::Value;

// ============================================================================
// Block Tree -> Compact Agent-Friendly Markdown Renderer (`nb page get --format md`)
// ============================================================================

pub fn render_page_markdown(
    detail: &PageWithBlocks,
    full_path: &str,
    include_html: bool,
) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "<!-- page_id={} | version={} | path={} | lazy={} -->\n",
        detail.page.id, detail.page.version, full_path, detail.lazy
    ));
    if let Some(ref icon) = detail.page.icon {
        out.push_str(&format!("# {} {}\n", icon, detail.page.name));
    } else {
        out.push_str(&format!("# {}\n", detail.page.name));
    }

    if detail.blocks.is_empty() {
        return out;
    }

    let mut children_by_parent: HashMap<Option<String>, Vec<&Block>> = HashMap::new();
    for block in &detail.blocks {
        children_by_parent
            .entry(block.parent_block_id.clone())
            .or_default()
            .push(block);
    }
    for list in children_by_parent.values_mut() {
        list.sort_by(|a, b| {
            a.sort_order
                .partial_cmp(&b.sort_order)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.id.cmp(&b.id))
        });
    }

    out.push('\n');
    if let Some(roots) = children_by_parent.get(&None) {
        let mut first = true;
        for block in roots {
            let rendered = render_block(block, &children_by_parent, detail.lazy, include_html, 0);
            if !rendered.is_empty() {
                if !first {
                    out.push('\n');
                }
                first = false;
                out.push_str(&rendered);
                if !rendered.ends_with('\n') {
                    out.push('\n');
                }
            }
        }
    }

    out
}

fn render_block(
    block: &Block,
    children_by_parent: &HashMap<Option<String>, Vec<&Block>>,
    lazy: bool,
    include_html: bool,
    depth: usize,
) -> String {
    let props = block.props_value();
    let content = block.content_value();
    let indent = "  ".repeat(depth);
    let children = children_by_parent
        .get(&Some(block.id.clone()))
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    match block.block_type.as_str() {
        "paragraph" => {
            let text = render_inline_nodes(&content, &block.plain_text);
            format!("{indent}{text}\n")
        }
        "heading" => {
            let level = props
                .get("level")
                .and_then(Value::as_u64)
                .unwrap_or(1)
                .clamp(1, 4) as usize;
            let hashes = "#".repeat(level);
            let text = render_inline_nodes(&content, &block.plain_text);
            format!("{indent}{hashes} {text}\n")
        }
        "toggle_heading" | "toggle" => {
            let collapsed = props
                .get("collapsed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let open_attr = if collapsed { "" } else { " open" };
            let title = render_inline_nodes(&content, &block.plain_text);
            let summary = if block.block_type == "toggle_heading" {
                let level = props
                    .get("level")
                    .and_then(Value::as_u64)
                    .unwrap_or(2)
                    .clamp(1, 4) as usize;
                format!("{} {}", "#".repeat(level), title)
            } else {
                title
            };

            let mut buf = String::new();
            buf.push_str(&format!(
                "{indent}<details{open_attr}>\n{indent}<summary>{summary}</summary>\n"
            ));
            if children.is_empty() && lazy && collapsed && block.child_count > 0 {
                buf.push_str(&format!(
                    "{indent}<!-- collapsed block={} hidden_children={} (re-run without --lazy or use `nb block list --parent-block {}`) -->\n",
                    block.id, block.child_count, block.id
                ));
            } else {
                for child in children {
                    buf.push_str(&render_block(
                        child,
                        children_by_parent,
                        lazy,
                        include_html,
                        depth + 1,
                    ));
                }
            }
            buf.push_str(&format!("{indent}</details>\n"));
            buf
        }
        "bullet_list" => render_list_block(&content, &block.plain_text, false, &indent),
        "ordered_list" => render_list_block(&content, &block.plain_text, true, &indent),
        "quote" => {
            let text = render_inline_nodes(&content, &block.plain_text);
            let mut buf = String::new();
            for line in text.lines() {
                buf.push_str(&format!("{indent}> {line}\n"));
            }
            for child in children {
                let sub = render_block(child, children_by_parent, lazy, include_html, 0);
                for line in sub.lines() {
                    buf.push_str(&format!("{indent}> {line}\n"));
                }
            }
            if buf.is_empty() {
                buf.push_str(&format!("{indent}>\n"));
            }
            buf
        }
        "callout" => {
            let icon = props.get("icon").and_then(Value::as_str).unwrap_or("💡");
            let collapsed = props
                .get("collapsed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let text = render_inline_nodes(&content, &block.plain_text);
            let mut buf = format!("{indent}> [!NOTE] {icon} {text}\n");
            if children.is_empty() && lazy && collapsed && block.child_count > 0 {
                buf.push_str(&format!(
                    "{indent}<!-- collapsed block={} hidden_children={} (re-run without --lazy or use `nb block list --parent-block {}`) -->\n",
                    block.id, block.child_count, block.id
                ));
            } else {
                for child in children {
                    let sub = render_block(child, children_by_parent, lazy, include_html, 0);
                    for line in sub.lines() {
                        buf.push_str(&format!("{indent}> {line}\n"));
                    }
                }
            }
            buf
        }
        "divider" => format!("{indent}---\n"),
        "code_block" => {
            let lang = props
                .get("language")
                .and_then(Value::as_str)
                .unwrap_or("");
            let code = extract_raw_code(&content, &block.plain_text);
            let fence = backtick_fence_for(&code);
            format!("{indent}{fence}{lang}\n{code}\n{indent}{fence}\n")
        }
        "math_block" => {
            let latex = props
                .get("latex")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&block.plain_text);
            format!("{indent}$$\n{latex}\n{indent}$$\n")
        }
        "table" => render_table_block(&props, &content, &block.plain_text, &indent),
        "image" => {
            let caption = props
                .get("caption")
                .and_then(Value::as_str)
                .unwrap_or("");
            let hash = props
                .get("asset_hash")
                .and_then(Value::as_str)
                .unwrap_or("");
            let src = if !hash.is_empty() {
                format!("nb-asset://{hash}")
            } else {
                props
                    .get("src")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            };
            format!("{indent}![{caption}]({src})\n")
        }
        "subpage_link" => {
            let target_id = props
                .get("target_page_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let target_name = props
                .get("target_page_name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&block.plain_text);
            format!("{indent}[[{target_name}]] (`{target_id}`)\n")
        }
        "toc" => format!("{indent}[TOC]\n"),
        "html_embed" => {
            let embed = props.get("html_embed").unwrap_or(&props);
            let title = embed
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("HTML Widget");
            let width_mode = embed
                .get("width_mode")
                .and_then(Value::as_str)
                .unwrap_or("content_pct");
            let width_pct = embed
                .get("width_pct")
                .and_then(Value::as_u64)
                .unwrap_or(100);
            let height_mode = embed
                .get("height_mode")
                .and_then(Value::as_str)
                .unwrap_or("aspect_ratio");
            let height_detail = match height_mode {
                "aspect_ratio" => embed
                    .get("aspect_ratio")
                    .and_then(Value::as_str)
                    .unwrap_or("16:9")
                    .to_string(),
                "viewport_pct" => format!(
                    "{}%",
                    embed
                        .get("viewport_height_pct")
                        .and_then(Value::as_u64)
                        .unwrap_or(65)
                ),
                other => other.to_string(),
            };
            let html = embed.get("html").and_then(Value::as_str).unwrap_or("");
            let mut buf = format!(
                "{indent}<!-- html_embed id={} title=\"{}\" width={}%({}) height={}({}) bytes={} -->\n",
                block.id,
                title.replace('"', "'"),
                width_pct,
                width_mode,
                height_mode,
                height_detail,
                html.len()
            );
            if include_html && !html.is_empty() {
                let fence = backtick_fence_for(html);
                buf.push_str(&format!("{indent}{fence}html\n{html}\n{indent}{fence}\n"));
            }
            buf
        }
        _ => {
            let text = render_inline_nodes(&content, &block.plain_text);
            format!("{indent}{text}\n")
        }
    }
}

fn render_inline_nodes(content: &Value, fallback_plain: &str) -> String {
    let Some(arr) = content.as_array() else {
        return fallback_plain.to_string();
    };
    if arr.is_empty() {
        return fallback_plain.to_string();
    }

    let mut out = String::new();
    for node in arr {
        let Some(obj) = node.as_object() else {
            continue;
        };
        match obj.get("type").and_then(Value::as_str) {
            Some("text") => {
                let raw = obj.get("text").and_then(Value::as_str).unwrap_or("");
                let formatted = apply_marks(raw, obj.get("marks").and_then(Value::as_array));
                out.push_str(&formatted);
            }
            Some("inlineMath") => {
                let latex = obj
                    .get("attrs")
                    .and_then(|a| a.get("latex"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                out.push('$');
                out.push_str(latex);
                out.push('$');
            }
            Some("hardBreak") => out.push('\n'),
            Some("paragraph") => {
                if let Some(inner) = obj.get("content") {
                    out.push_str(&render_inline_nodes(inner, ""));
                }
            }
            _ => {
                if let Some(inner) = obj.get("content") {
                    out.push_str(&render_inline_nodes(inner, ""));
                }
            }
        }
    }
    if out.is_empty() && !fallback_plain.is_empty() {
        fallback_plain.to_string()
    } else {
        out
    }
}

fn apply_marks(text: &str, marks: Option<&Vec<Value>>) -> String {
    let Some(marks) = marks else {
        return text.to_string();
    };
    let mut s = text.to_string();
    for mark in marks {
        let Some(mtype) = mark.get("type").and_then(Value::as_str) else {
            continue;
        };
        match mtype {
            "code" => s = format!("`{s}`"),
            "bold" | "strong" => s = format!("**{s}**"),
            "italic" | "em" => s = format!("*{s}*"),
            "strike" => s = format!("~~{s}~~"),
            "highlight" => s = format!("=={s}=="),
            "underline" => s = format!("<u>{s}</u>"),
            "link" => {
                if let Some(href) = mark
                    .get("attrs")
                    .and_then(|a| a.get("href"))
                    .and_then(Value::as_str)
                {
                    s = format!("[{s}]({href})");
                }
            }
            _ => {}
        }
    }
    s
}

fn backtick_fence_for(text: &str) -> String {
    let mut max_run = 0_usize;
    let mut cur = 0_usize;
    for ch in text.chars() {
        if ch == '`' {
            cur += 1;
            max_run = max_run.max(cur);
        } else {
            cur = 0;
        }
    }
    "`".repeat(max_run.max(2) + 1)
}

fn extract_raw_code(content: &Value, fallback: &str) -> String {
    if let Some(arr) = content.as_array() {
        let joined: String = arr
            .iter()
            .filter_map(|v| v.get("text").and_then(Value::as_str))
            .collect();
        if !joined.is_empty() {
            return joined;
        }
    } else if let Some(s) = content.as_str() {
        if !s.is_empty() {
            return s.to_string();
        }
    }
    fallback.to_string()
}

fn render_list_block(content: &Value, fallback: &str, ordered: bool, indent: &str) -> String {
    let mut buf = String::new();
    if render_tiptap_list(content, ordered, indent, &mut buf) {
        return buf;
    }
    let text = render_inline_nodes(content, fallback);
    for (idx, line) in text.lines().enumerate() {
        let marker = if ordered {
            format!("{}. ", idx + 1)
        } else {
            "- ".to_string()
        };
        buf.push_str(&format!("{indent}{marker}{line}\n"));
    }
    buf
}


/// Render TipTap `listItem[]` JSON recursively so nested lists keep their hierarchy instead
/// of flattening all descendants into the parent item's text.
fn render_tiptap_list(content: &Value, ordered: bool, indent: &str, out: &mut String) -> bool {
    let Some(items) = content.as_array() else {
        return false;
    };
    if items.is_empty()
        || items.iter().any(|item| {
            item.get("type").and_then(Value::as_str) != Some("listItem")
        })
    {
        return false;
    }

    for (idx, item) in items.iter().enumerate() {
        let marker = if ordered {
            format!("{}. ", idx + 1)
        } else {
            "- ".to_string()
        };
        let child_indent = format!("{indent}  ");
        let mut first_line_written = false;
        if let Some(children) = item.get("content").and_then(Value::as_array) {
            for child in children {
                let child_type = child.get("type").and_then(Value::as_str).unwrap_or("");
                if child_type == "bulletList" || child_type == "orderedList" {
                    let nested_ordered = child_type == "orderedList";
                    if let Some(nested) = child.get("content") {
                        if render_tiptap_list(nested, nested_ordered, &child_indent, out) {
                            continue;
                        }
                    }
                }
                let text = render_inline_nodes(child.get("content").unwrap_or(&Value::Null), "");
                if !first_line_written {
                    let mut lines = text.split('\n');
                    let first = lines.next().unwrap_or("");
                    out.push_str(&format!("{indent}{marker}{first}\n"));
                    let continuation = format!("{indent}{}", " ".repeat(marker.len()));
                    for line in lines {
                        out.push_str(&format!("{continuation}{line}\n"));
                    }
                    first_line_written = true;
                } else {
                    for line in text.split('\n') {
                        out.push_str(&format!("{child_indent}{line}\n"));
                    }
                }
            }
        }
        if !first_line_written {
            out.push_str(&format!("{indent}{marker}\n"));
        }
    }
    true
}

fn render_table_block(props: &Value, content: &Value, fallback: &str, indent: &str) -> String {
    let mut rows: Vec<Vec<String>> = Vec::new();
    if let Some(arr) = content.as_array() {
        for row in arr {
            if row.get("type").and_then(Value::as_str) == Some("tableRow") {
                if let Some(cells) = row.get("content").and_then(Value::as_array) {
                    let parsed_cells: Vec<String> = cells
                        .iter()
                        .map(|cell| {
                            cell.get("content")
                                .map(|c| render_inline_nodes(c, ""))
                                .unwrap_or_default()
                                .replace('\n', " ")
                                .replace('|', "\\|")
                        })
                        .collect();
                    rows.push(parsed_cells);
                }
            }
        }
    }
    if rows.is_empty() {
        if let Some(raw_rows) = props.get("table_data").and_then(Value::as_array) {
            for row in raw_rows {
                if let Some(cells) = row.as_array() {
                    rows.push(
                        cells
                            .iter()
                            .map(|c| {
                                c.as_str()
                                    .map(ToString::to_string)
                                    .unwrap_or_else(|| c.to_string())
                                    .replace('|', "\\|")
                            })
                            .collect(),
                    );
                }
            }
        }
    }
    if rows.is_empty() {
        return format!("{indent}{fallback}\n");
    }

    let col_count = rows.iter().map(Vec::len).max().unwrap_or(1);
    let mut buf = String::new();
    for (r_idx, row) in rows.iter().enumerate() {
        buf.push_str(indent);
        buf.push('|');
        for c in 0..col_count {
            let cell = row.get(c).map(String::as_str).unwrap_or("");
            buf.push_str(&format!(" {cell} |"));
        }
        buf.push('\n');
        if r_idx == 0 {
            buf.push_str(indent);
            buf.push('|');
            for _ in 0..col_count {
                buf.push_str(" --- |");
            }
            buf.push('\n');
        }
    }
    buf
}

#[cfg(test)]
mod tests {
    use super::render_list_block;
    use serde_json::json;

    fn item(text: &str, children: Vec<serde_json::Value>) -> serde_json::Value {
        let mut content = vec![json!({"type": "paragraph", "content": [{"type": "text", "text": text}]})];
        content.extend(children);
        json!({"type": "listItem", "content": content})
    }

    #[test]
    fn renders_nested_lists_with_indentation_and_mixed_markers() {
        let nested_ordered = json!({
            "type": "orderedList",
            "content": [
                item("second", vec![json!({"type": "bulletList", "content": [item("third", vec![])]})]),
                item("second-b", vec![])
            ]
        });
        let content = json!([
            item("first", vec![nested_ordered]),
            item("sibling", vec![])
        ]);
        let rendered = render_list_block(&content, "", false, "");
        assert_eq!(
            rendered,
            "- first\n  1. second\n    - third\n  2. second-b\n- sibling\n"
        );
    }
}
