use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use crate::error::{CoreError, CoreResult};
use crate::io::markdown::{encode_markdown_path_href, render_blocks_to_markdown};
use crate::io::{extension_for_mime, sanitize_filename, MarkdownExportOptions, StaticExportResult};
use crate::models::{Block, Page, PageTreeNode};
use crate::repo::{collect_descendant_page_ids, extract_sha256_hashes};
use crate::NotebookStore;

/// Export the entire notebook or a specific sub-page tree into clean standard Markdown files
/// accompanied by a relative `assets/` image directory.
pub fn export_markdown(
    store: &NotebookStore,
    dest_dir: &Path,
    opts: &MarkdownExportOptions,
) -> CoreResult<StaticExportResult> {
    if dest_dir.as_os_str().is_empty() {
        return Err(CoreError::Validation(
            "Markdown export destination directory cannot be empty".into(),
        ));
    }
    if dest_dir.exists() && !dest_dir.is_dir() {
        return Err(CoreError::Validation(format!(
            "Markdown export destination must be a directory: {}",
            dest_dir.display()
        )));
    }
    fs::create_dir_all(dest_dir)?;

    // Build planned `(page, rel_md_path)` entries.
    let planned: Vec<(Page, String)> = match opts.root_page_identifier.as_deref() {
        Some(ident) if !ident.trim().is_empty() => {
            let root = store.resolve_page(ident.trim())?;
            if opts.include_children {
                let desc_ids = collect_descendant_page_ids(store.db().conn(), &root.id, true)?;
                let mut sub_pages = vec![root.clone()];
                for id in desc_ids {
                    sub_pages.push(store.get_page(&id)?);
                }
                let tree = build_subtree_nodes(&root.id, &sub_pages);
                let mut out = Vec::new();
                let mut used = HashSet::new();
                plan_tree_paths(&tree, "", &mut used, &mut out);
                out
            } else {
                let filename = format!("{}.md", sanitize_filename(&root.name));
                vec![(root, filename)]
            }
        }
        _ => {
            let workspace = store.get_workspace_tree()?;
            let active_groups: Vec<_> = workspace
                .groups
                .into_iter()
                .filter(|gt| !gt.pages.is_empty())
                .collect();
            let multi_group = active_groups.len() > 1;
            let mut out = Vec::new();
            let mut used = HashSet::new();
            let mut used_group_dirs: HashSet<String> = HashSet::new();
            used_group_dirs.insert("assets".to_string());
            for gt in active_groups {
                let prefix = if multi_group {
                    let base = sanitize_filename(&gt.group.name);
                    let mut suffix = 1_usize;
                    loop {
                        let cand = if suffix == 1 {
                            base.clone()
                        } else {
                            format!("{base} ({suffix})")
                        };
                        if used_group_dirs.insert(cand.to_ascii_lowercase()) {
                            break cand;
                        }
                        suffix += 1;
                    }
                } else {
                    String::new()
                };
                plan_tree_paths(&gt.pages, &prefix, &mut used, &mut out);
            }
            out
        }
    };

    if planned.is_empty() {
        return Err(CoreError::Validation(
            "No active pages available to export".into(),
        ));
    }

    // Load blocks for all exported pages & collect all referenced SHA-256 asset hashes.
    let mut blocks_by_page: HashMap<String, Vec<Block>> = HashMap::with_capacity(planned.len());
    let mut referenced_hashes: HashSet<String> = HashSet::new();
    let mut total_blocks = 0_usize;

    for (page, _) in &planned {
        let blocks = store.get_page_blocks(&page.id)?;
        for b in &blocks {
            extract_sha256_hashes(&b.props_json, &mut referenced_hashes);
            extract_sha256_hashes(&b.content_json, &mut referenced_hashes);
        }
        total_blocks += blocks.len();
        blocks_by_page.insert(page.id.clone(), blocks);
    }

    // Export referenced binary assets into `<dest_dir>/assets/`.
    let mut asset_rel_from_root: HashMap<String, String> = HashMap::new();
    let mut total_bytes = 0_u64;
    let mut exported_assets = 0_usize;

    if !referenced_hashes.is_empty() {
        let assets_dir = dest_dir.join("assets");
        fs::create_dir_all(&assets_dir)?;

        let mut sorted_hashes: Vec<String> = referenced_hashes.into_iter().collect();
        sorted_hashes.sort();

        for hash in sorted_hashes {
            if let Ok(blob) = store.get_asset(&hash) {
                let short = &hash[..8.min(hash.len())];
                let filename =
                    build_asset_export_filename(short, &blob.meta.filename, &blob.meta.mime);
                let out_path = assets_dir.join(&filename);
                fs::write(&out_path, &blob.data)?;
                total_bytes += blob.data.len() as u64;
                asset_rel_from_root.insert(hash, format!("assets/{filename}"));
                exported_assets += 1;
            }
        }
    }

    // Map every exported `page_id -> (page_name, root_relative_md_path)` for internal links.
    let page_root_paths: HashMap<String, (String, String)> = planned
        .iter()
        .map(|(p, rel)| (p.id.clone(), (p.name.clone(), rel.clone())))
        .collect();

    // Render and write each Markdown file with accurate relative paths for links & assets.
    for (page, rel_md_path) in &planned {
        let md_dir = parent_dir(rel_md_path);

        let page_links: HashMap<String, (String, String)> = page_root_paths
            .iter()
            .map(|(pid, (name, target_rel))| {
                let rel_href =
                    encode_markdown_path_href(&compute_relative_posix(md_dir, target_rel));
                (pid.clone(), (name.clone(), rel_href))
            })
            .collect();

        let asset_hrefs: HashMap<String, String> = asset_rel_from_root
            .iter()
            .map(|(hash, target_rel)| {
                let rel_href =
                    encode_markdown_path_href(&compute_relative_posix(md_dir, target_rel));
                (hash.clone(), rel_href)
            })
            .collect();

        let blocks = blocks_by_page
            .get(&page.id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let body = render_blocks_to_markdown(blocks, &page_links, &asset_hrefs);

        let starts_with_same_h1 = body
            .lines()
            .next()
            .map(|l| l.trim() == format!("# {}", page.name.trim()))
            .unwrap_or(false);
        let full_md = if starts_with_same_h1 || body.is_empty() {
            if body.is_empty() {
                format!("# {}\n", page.name)
            } else {
                format!("{body}\n")
            }
        } else {
            format!("# {}\n\n{body}\n", page.name)
        };

        let out_file = dest_dir.join(rel_md_path);
        if let Some(parent) = out_file.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&out_file, full_md.as_bytes())?;
        total_bytes += full_md.len() as u64;
    }

    Ok(StaticExportResult {
        format: "markdown".to_string(),
        output_path: dest_dir.to_string_lossy().into_owned(),
        page_count: planned.len(),
        block_count: total_blocks,
        asset_count: exported_assets,
        total_bytes,
    })
}

fn build_subtree_nodes(root_id: &str, pages: &[Page]) -> Vec<PageTreeNode> {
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

    fn build(pid: &str, map: &HashMap<Option<String>, Vec<Page>>) -> Vec<PageTreeNode> {
        let Some(kids) = map.get(&Some(pid.to_string())) else {
            return Vec::new();
        };
        kids.iter()
            .map(|c| PageTreeNode {
                page: c.clone(),
                children: build(&c.id, map),
            })
            .collect()
    }

    match root_page {
        Some(rp) => vec![PageTreeNode {
            children: build(&rp.id, &by_parent),
            page: rp,
        }],
        None => Vec::new(),
    }
}

fn plan_tree_paths(
    nodes: &[PageTreeNode],
    dir_prefix: &str,
    used_lower_paths: &mut HashSet<String>,
    out: &mut Vec<(Page, String)>,
) {
    for node in nodes {
        let base_stem = sanitize_filename(&node.page.name);
        let mut suffix = 1_usize;
        let stem = loop {
            let candidate_stem = if suffix == 1 {
                base_stem.clone()
            } else {
                format!("{base_stem} ({suffix})")
            };
            let rel_md = if dir_prefix.is_empty() {
                format!("{candidate_stem}.md")
            } else {
                format!("{dir_prefix}/{candidate_stem}.md")
            };
            let collides_with_root_assets = !node.children.is_empty()
                && dir_prefix.is_empty()
                && candidate_stem.eq_ignore_ascii_case("assets");
            if !collides_with_root_assets && used_lower_paths.insert(rel_md.to_ascii_lowercase()) {
                out.push((node.page.clone(), rel_md));
                break candidate_stem;
            }
            suffix += 1;
        };

        if !node.children.is_empty() {
            let child_dir = if dir_prefix.is_empty() {
                stem
            } else {
                format!("{dir_prefix}/{stem}")
            };
            plan_tree_paths(&node.children, &child_dir, used_lower_paths, out);
        }
    }
}

fn build_asset_export_filename(short_hash: &str, orig_name: &str, mime: &str) -> String {
    let trimmed = orig_name.trim();
    if !trimmed.is_empty() {
        let p = Path::new(trimmed);
        let stem = p
            .file_stem()
            .and_then(|s| s.to_str())
            .map(sanitize_filename)
            .unwrap_or_else(|| "asset".to_string());
        let raw_ext = p
            .extension()
            .and_then(|s| s.to_str())
            .filter(|e| !e.is_empty())
            .unwrap_or_else(|| extension_for_mime(mime));
        let cleaned_ext: String = raw_ext
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .collect();
        let ext = if cleaned_ext.is_empty() {
            extension_for_mime(mime)
        } else {
            cleaned_ext.as_str()
        };
        format!("{short_hash}_{stem}.{ext}")
    } else {
        format!("{short_hash}.{}", extension_for_mime(mime))
    }
}

fn parent_dir(rel: &str) -> &str {
    match rel.rfind('/') {
        Some(idx) => &rel[..idx],
        None => "",
    }
}

fn compute_relative_posix(from_dir: &str, to_file: &str) -> String {
    let from_parts: Vec<&str> = from_dir.split('/').filter(|s| !s.is_empty()).collect();
    let to_parts: Vec<&str> = to_file.split('/').filter(|s| !s.is_empty()).collect();

    let mut common = 0;
    while common < from_parts.len()
        && common < to_parts.len()
        && from_parts[common] == to_parts[common]
    {
        common += 1;
    }

    let mut rel_parts: Vec<&str> = vec![".."; from_parts.len().saturating_sub(common)];
    for part in &to_parts[common..] {
        rel_parts.push(*part);
    }
    if rel_parts.is_empty() {
        to_file.to_string()
    } else {
        rel_parts.join("/")
    }
}
