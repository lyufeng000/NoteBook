use std::collections::HashMap;
use std::path::PathBuf;

use notebook_core::{CoreError, PageTreeNode, SearchOptions};
use serde::Serialize;

use crate::cli::{LsArgs, SearchArgs, TreeArgs};
use crate::commands::{open_store, resolve_group};
use crate::error::CliResult;
use crate::output::{
    print_json, truncate_preview, PinnedPageView, TreeGroupView, TreeOutput, TreePageView,
};

// ============================================================================
// `nb tree`
// ============================================================================

pub fn run_tree(
    args: &TreeArgs,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json: bool,
) -> CliResult<()> {
    let (store, _) = open_store(db_override, base_dir)?;
    let filter_group_id = match args.group.as_deref() {
        Some(g) => Some(resolve_group(&store, g)?.id),
        None => None,
    };

    let tree = store.get_workspace_tree()?;
    let mut group_views = Vec::new();
    let mut pinned_views = Vec::new();

    for gt in &tree.groups {
        if let Some(ref gid) = filter_group_id {
            if &gt.group.id != gid {
                continue;
            }
        }
        let mut pages = Vec::new();
        for node in &gt.pages {
            if let Some(view) = project_tree_node(
                node,
                &gt.group.name,
                "",
                args.pinned_only,
                &mut pinned_views,
            ) {
                pages.push(view);
            }
        }
        if args.pinned_only && pages.is_empty() {
            continue;
        }
        group_views.push(TreeGroupView {
            id: gt.group.id.clone(),
            name: gt.group.name.clone(),
            pages,
        });
    }

    let output = TreeOutput {
        pinned: pinned_views,
        groups: group_views,
    };

    if json {
        print_json(&output)?;
        return Ok(());
    }

    if output.groups.is_empty() && output.pinned.is_empty() {
        println!("(empty workspace)");
        return Ok(());
    }

    if !output.pinned.is_empty() {
        println!("[Pinned]");
        for p in &output.pinned {
            println!("  ★ {} ({}) [{}]", p.name, p.id, p.full_path);
        }
    }

    for g in &output.groups {
        println!("[{}] ({})", g.name, g.id);
        if g.pages.is_empty() {
            println!("  (no pages)");
        } else {
            for p in &g.pages {
                print_tree_node_human(p, 1);
            }
        }
    }

    Ok(())
}

fn project_tree_node(
    node: &PageTreeNode,
    group_name: &str,
    parent_path: &str,
    pinned_only: bool,
    pinned_out: &mut Vec<PinnedPageView>,
) -> Option<TreePageView> {
    let path = if parent_path.is_empty() {
        node.page.name.clone()
    } else {
        format!("{parent_path}/{}", node.page.name)
    };
    let full_path = if group_name.is_empty() {
        path.clone()
    } else {
        format!("{group_name}/{path}")
    };

    if node.page.pinned {
        pinned_out.push(PinnedPageView {
            id: node.page.id.clone(),
            name: node.page.name.clone(),
            path: path.clone(),
            full_path: full_path.clone(),
        });
    }

    let mut children = Vec::new();
    for child in &node.children {
        if let Some(c) = project_tree_node(child, group_name, &path, pinned_only, pinned_out) {
            children.push(c);
        }
    }

    if pinned_only && !node.page.pinned && children.is_empty() {
        return None;
    }

    Some(TreePageView {
        id: node.page.id.clone(),
        name: node.page.name.clone(),
        path,
        full_path,
        pinned: node.page.pinned,
        children,
    })
}

fn print_tree_node_human(node: &TreePageView, depth: usize) {
    let indent = "  ".repeat(depth);
    let pin = if node.pinned { " ★" } else { "" };
    println!("{indent}- {} ({}) [{}]{pin}", node.name, node.id, node.path);
    for child in &node.children {
        print_tree_node_human(child, depth + 1);
    }
}

// ============================================================================
// `nb ls [parent]`
// ============================================================================

#[derive(Debug, Serialize)]
struct LsEntry {
    id: String,
    name: String,
    group_id: String,
    group_name: String,
    path: String,
    full_path: String,
    pinned: bool,
    version: i64,
    child_count: usize,
}

#[derive(Debug, Serialize)]
struct LsOutput {
    scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<String>,
    items: Vec<LsEntry>,
}

pub fn run_ls(
    args: &LsArgs,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json: bool,
) -> CliResult<()> {
    let (store, _) = open_store(db_override, base_dir)?;
    let tree = store.get_workspace_tree()?;

    let mut group_names: HashMap<String, String> = HashMap::new();
    let mut node_map: HashMap<String, (&PageTreeNode, String, String)> = HashMap::new();

    for gt in &tree.groups {
        group_names.insert(gt.group.id.clone(), gt.group.name.clone());
        for node in &gt.pages {
            index_tree_nodes(node, &gt.group.name, "", &mut node_map);
        }
    }

    let output = if let Some(ref parent_query) = args.parent {
        match store.resolve_page(parent_query) {
            Ok(parent_page) => {
                let mut items = Vec::new();
                if let Some((parent_node, _, _)) = node_map.get(&parent_page.id) {
                    for child in &parent_node.children {
                        if let Some((_, path, full_path)) = node_map.get(&child.page.id) {
                            let group_name = group_names
                                .get(&child.page.group_id)
                                .cloned()
                                .unwrap_or_default();
                            items.push(LsEntry {
                                id: child.page.id.clone(),
                                name: child.page.name.clone(),
                                group_id: child.page.group_id.clone(),
                                group_name,
                                path: path.clone(),
                                full_path: full_path.clone(),
                                pinned: child.page.pinned,
                                version: child.page.version,
                                child_count: child.children.len(),
                            });
                        }
                    }
                }
                LsOutput {
                    scope: format!("page:{}", parent_page.name),
                    parent_id: Some(parent_page.id),
                    items,
                }
            }
            Err(CoreError::PageNotFound { .. }) => {
                // Fall back to resolving `parent` as a group id or exact group name.
                match resolve_group(&store, parent_query) {
                    Ok(group) => {
                        let items = collect_group_root_entries(&tree, &group.id, &node_map);
                        LsOutput {
                            scope: format!("group:{}", group.name),
                            parent_id: Some(group.id),
                            items,
                        }
                    }
                    Err(_) => {
                        return Err(CoreError::PageNotFound {
                            query: parent_query.clone(),
                        }
                        .into());
                    }
                }
            }
            Err(err) => return Err(err.into()),
        }
    } else if let Some(ref group_query) = args.group {
        let group = resolve_group(&store, group_query)?;
        let items = collect_group_root_entries(&tree, &group.id, &node_map);
        LsOutput {
            scope: format!("group:{}", group.name),
            parent_id: Some(group.id),
            items,
        }
    } else {
        let mut items = Vec::new();
        for gt in &tree.groups {
            for node in &gt.pages {
                if let Some((_, path, full_path)) = node_map.get(&node.page.id) {
                    items.push(LsEntry {
                        id: node.page.id.clone(),
                        name: node.page.name.clone(),
                        group_id: gt.group.id.clone(),
                        group_name: gt.group.name.clone(),
                        path: path.clone(),
                        full_path: full_path.clone(),
                        pinned: node.page.pinned,
                        version: node.page.version,
                        child_count: node.children.len(),
                    });
                }
            }
        }
        LsOutput {
            scope: "workspace".to_string(),
            parent_id: None,
            items,
        }
    };

    if json {
        print_json(&output)?;
        return Ok(());
    }

    if output.items.is_empty() {
        println!("(no pages under {})", output.scope);
        return Ok(());
    }

    for item in &output.items {
        let pin = if item.pinned { " ★" } else { "" };
        let kids = if item.child_count > 0 {
            format!(" ({} children)", item.child_count)
        } else {
            String::new()
        };
        println!(
            "{}  {}  [{}] v{}{}{}",
            item.id, item.name, item.full_path, item.version, pin, kids
        );
    }

    Ok(())
}

fn index_tree_nodes<'a>(
    node: &'a PageTreeNode,
    group_name: &str,
    parent_path: &str,
    out: &mut HashMap<String, (&'a PageTreeNode, String, String)>,
) {
    let path = if parent_path.is_empty() {
        node.page.name.clone()
    } else {
        format!("{parent_path}/{}", node.page.name)
    };
    let full_path = if group_name.is_empty() {
        path.clone()
    } else {
        format!("{group_name}/{path}")
    };
    out.insert(node.page.id.clone(), (node, path.clone(), full_path));
    for child in &node.children {
        index_tree_nodes(child, group_name, &path, out);
    }
}

fn collect_group_root_entries(
    tree: &notebook_core::WorkspaceTree,
    group_id: &str,
    node_map: &HashMap<String, (&PageTreeNode, String, String)>,
) -> Vec<LsEntry> {
    let mut items = Vec::new();
    for gt in &tree.groups {
        if gt.group.id != group_id {
            continue;
        }
        for node in &gt.pages {
            if let Some((_, path, full_path)) = node_map.get(&node.page.id) {
                items.push(LsEntry {
                    id: node.page.id.clone(),
                    name: node.page.name.clone(),
                    group_id: gt.group.id.clone(),
                    group_name: gt.group.name.clone(),
                    path: path.clone(),
                    full_path: full_path.clone(),
                    pinned: node.page.pinned,
                    version: node.page.version,
                    child_count: node.children.len(),
                });
            }
        }
    }
    items
}

// ============================================================================
// `nb search <query>`
// ============================================================================

#[derive(Debug, Serialize)]
struct SearchOutput {
    query: String,
    total: usize,
    hits: Vec<notebook_core::SearchHit>,
}

pub fn run_search(
    args: &SearchArgs,
    db_override: Option<PathBuf>,
    base_dir: Option<PathBuf>,
    json: bool,
) -> CliResult<()> {
    let (store, _) = open_store(db_override, base_dir)?;

    if let Some(ref page_target) = args.page {
        let page = store.resolve_page(page_target)?;
        let res = store.search_in_page(&page.id, &args.query, args.case_sensitive)?;
        if json {
            print_json(&res)?;
            return Ok(());
        }
        if res.matches.is_empty() {
            println!("No matches in page '{}' ({}).", page.name, page.id);
            return Ok(());
        }
        println!(
            "Found {} match(es) in '{}' ({}):",
            res.total_matches, page.name, page.id
        );
        for m in &res.matches {
            let collapsed = if m.inside_collapsed { " [collapsed]" } else { "" };
            println!(
                "  {} [{}]{}: {}",
                m.block_id,
                m.block_type,
                collapsed,
                truncate_preview(&m.snippet, 120)
            );
        }
        return Ok(());
    }

    let group_id = match args.group.as_deref() {
        Some(g) => Some(resolve_group(&store, g)?.id),
        None => None,
    };

    let hits = store.search_global(
        &args.query,
        SearchOptions {
            limit: args.limit.max(1),
            group_id,
        },
    )?;

    if json {
        let out = SearchOutput {
            query: args.query.clone(),
            total: hits.len(),
            hits,
        };
        print_json(&out)?;
        return Ok(());
    }

    if hits.is_empty() {
        println!("No matches for '{}'.", args.query);
        return Ok(());
    }

    for hit in &hits {
        let blk = hit
            .block_id
            .as_deref()
            .map(|id| format!(" ({id})"))
            .unwrap_or_default();
        println!(
            "[{}] {}{}: {}",
            hit.page_id,
            hit.page_path,
            blk,
            truncate_preview(&hit.snippet, 120)
        );
    }

    Ok(())
}
