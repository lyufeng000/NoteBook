use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::db::ReadTransactionGuard;
use crate::error::{CoreError, CoreResult};
use crate::io::markdown::{encode_markdown_path_href, render_blocks_to_markdown};
use crate::io::{extension_for_mime, sanitize_filename, MarkdownExportOptions, StaticExportResult};
use crate::models::{AssetBlob, Block, Page, PageTreeNode};
use crate::paths::{unique_sibling_temp_path, validate_protected_output_file};
use crate::repo::{collect_descendant_page_ids, collect_explicit_asset_hashes_for_export};
use crate::NotebookStore;

struct PlannedMarkdownExport {
    planned_pages: Vec<(Page, String)>,
    blocks_by_page: HashMap<String, Vec<Block>>,
    total_blocks: usize,
    /// `(hash, rel_asset_path, blob)`
    assets: Vec<(String, String, AssetBlob)>,
}

fn validate_markdown_export_args(dest_dir: &Path, opts: &MarkdownExportOptions) -> CoreResult<()> {
    if dest_dir.as_os_str().is_empty() {
        return Err(CoreError::Validation(
            "Markdown export destination directory cannot be empty".into(),
        ));
    }
    if dest_dir.to_string_lossy().contains('\0') {
        return Err(CoreError::Validation(
            "Markdown export destination path contains an invalid NUL character".into(),
        ));
    }
    if dest_dir.exists() && !dest_dir.is_dir() {
        return Err(CoreError::Validation(format!(
            "Markdown export destination must be a directory: {}",
            dest_dir.display()
        )));
    }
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
    Ok(())
}

fn build_single_page_md_filename(page_name: &str, custom: Option<&str>) -> String {
    if let Some(raw) = custom {
        let mut stem = raw.trim();
        while stem.len() >= 3 && stem.as_bytes()[stem.len() - 3..].eq_ignore_ascii_case(b".md") {
            stem = stem[..stem.len() - 3].trim();
        }
        if !stem.is_empty() {
            let meaningful: String = stem
                .chars()
                .filter(|ch| {
                    !matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                        && !ch.is_control()
                })
                .collect();
            if !meaningful.trim().trim_matches('.').is_empty() {
                return format!("{}.md", sanitize_filename(stem));
            }
        }
    }
    format!("{}.md", sanitize_filename(page_name))
}

fn prepare_markdown_export(
    store: &NotebookStore,
    opts: &MarkdownExportOptions,
) -> CoreResult<PlannedMarkdownExport> {
    // Wrap the entire multi-step read (page tree + blocks + explicit assets) in a single
    // consistent SQLite read transaction so concurrent writes cannot produce a torn export.
    let _read_tx = ReadTransactionGuard::begin(store.db().conn())?;

    let planned_pages: Vec<(Page, String)> = match opts.root_page_identifier.as_deref() {
        Some(ident) => {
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
                used.insert("assets".to_string());
                plan_tree_paths(&tree, "", &mut used, &mut out);
                out
            } else {
                let filename =
                    build_single_page_md_filename(&root.name, opts.single_page_filename.as_deref());
                vec![(root, filename)]
            }
        }
        None => {
            let workspace = store.get_workspace_tree()?;
            let active_groups: Vec<_> = workspace
                .groups
                .into_iter()
                .filter(|gt| !gt.pages.is_empty())
                .collect();
            let multi_group = active_groups.len() > 1;
            let mut out = Vec::new();
            let mut used = HashSet::new();
            used.insert("assets".to_string());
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
                        if used.insert(cand.to_ascii_lowercase()) {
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

    if planned_pages.is_empty() {
        return Err(CoreError::Validation(
            "No active pages available to export".into(),
        ));
    }

    // Load blocks and collect ONLY explicit media asset references (never arbitrary text SHA-256).
    let mut blocks_by_page: HashMap<String, Vec<Block>> =
        HashMap::with_capacity(planned_pages.len());
    let mut all_pages: Vec<Page> = Vec::with_capacity(planned_pages.len());
    let mut all_blocks: Vec<Block> = Vec::new();
    let mut total_blocks = 0_usize;

    for (page, _) in &planned_pages {
        let blocks = store.get_page_blocks(&page.id)?;
        total_blocks += blocks.len();
        all_pages.push(page.clone());
        all_blocks.extend(blocks.iter().cloned());
        blocks_by_page.insert(page.id.clone(), blocks);
    }

    let explicit_hashes = collect_explicit_asset_hashes_for_export(&all_pages, &all_blocks);
    let mut sorted_hashes: Vec<String> = explicit_hashes.into_iter().collect();
    sorted_hashes.sort();

    let mut assets: Vec<(String, String, AssetBlob)> = Vec::with_capacity(sorted_hashes.len());
    let mut used_asset_names: HashSet<String> = HashSet::new();
    for hash in sorted_hashes {
        let blob = store.get_asset(&hash).map_err(|err| match err {
            CoreError::AssetNotFound { .. } => CoreError::Validation(format!(
                "Export aborted: referenced image asset '{hash}' is missing from asset_blobs"
            )),
            other => other,
        })?;
        let short = &hash[..8.min(hash.len())];
        let base_name = build_asset_export_filename(short, &blob.meta.filename, &blob.meta.mime);
        let mut final_name = base_name.clone();
        let mut suffix = 2_usize;
        while !used_asset_names.insert(final_name.to_ascii_lowercase()) {
            let p = Path::new(&base_name);
            let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("asset");
            let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("bin");
            final_name = format!("{stem}_{suffix}.{ext}");
            suffix += 1;
        }
        assets.push((hash, format!("assets/{final_name}"), blob));
    }

    Ok(PlannedMarkdownExport {
        planned_pages,
        blocks_by_page,
        total_blocks,
        assets,
    })
}

fn collect_all_rel_output_files(plan: &PlannedMarkdownExport) -> Vec<String> {
    let mut rels = Vec::with_capacity(plan.planned_pages.len() + plan.assets.len());
    for (_, rel_md) in &plan.planned_pages {
        rels.push(rel_md.clone());
    }
    for (_, rel_asset, _) in &plan.assets {
        rels.push(rel_asset.clone());
    }
    rels
}

/// Find existing conflicting paths in `dest_dir` (returns `(all_conflicts, incompatible_type_conflicts)`).
fn inspect_dest_conflicts(dest_dir: &Path, rel_files: &[String]) -> (Vec<String>, Vec<String>) {
    if !dest_dir.exists() {
        return (Vec::new(), Vec::new());
    }
    let mut all_conflicts = BTreeSet::new();
    let mut type_conflicts = BTreeSet::new();

    for rel in rel_files {
        // Check ancestor directory segments for existing regular files blocking directory creation.
        let mut prefix = String::new();
        let parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        for seg in parts.iter().take(parts.len().saturating_sub(1)) {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(seg);
            let anc_path = dest_dir.join(&prefix);
            if anc_path.exists() && !anc_path.is_dir() {
                all_conflicts.insert(prefix.clone());
                type_conflicts.insert(prefix.clone());
            }
        }

        let target = dest_dir.join(rel);
        if target.exists() {
            all_conflicts.insert(rel.clone());
            if target.is_dir() {
                type_conflicts.insert(rel.clone());
            }
        }
    }

    (
        all_conflicts.into_iter().collect(),
        type_conflicts.into_iter().collect(),
    )
}

/// Pre-flight check returning relative POSIX paths that already exist in `dest_dir` and would
/// collide with a Markdown export (files to be overwritten or file/directory type conflicts).
/// Never creates or modifies any file or directory.
pub fn check_markdown_export_conflicts(
    store: &NotebookStore,
    dest_dir: &Path,
    opts: &MarkdownExportOptions,
) -> CoreResult<Vec<String>> {
    validate_markdown_export_args(dest_dir, opts)?;
    let plan = prepare_markdown_export(store, opts)?;
    let rel_files = collect_all_rel_output_files(&plan);
    let (conflicts, _) = inspect_dest_conflicts(dest_dir, &rel_files);
    Ok(conflicts)
}

struct StageDirGuard {
    path: PathBuf,
    armed: bool,
}

impl StageDirGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for StageDirGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn create_stage_dir_for(dest_dir: &Path) -> CoreResult<PathBuf> {
    let dir_name = format!(
        ".nb-md-export-stage-{}-{:016x}",
        std::process::id(),
        rand::random::<u64>()
    );
    // Prefer staging on the same volume as `dest_dir` so directory/file renames stay atomic.
    if let Some(parent) = dest_dir.parent().filter(|p| !p.as_os_str().is_empty()) {
        if parent.exists() && parent.is_dir() {
            let candidate = parent.join(&dir_name);
            if fs::create_dir(&candidate).is_ok() {
                return Ok(candidate);
            }
        }
    }
    let fallback = std::env::temp_dir().join(dir_name);
    fs::create_dir_all(&fallback)?;
    Ok(fallback)
}

/// Commit a fully materialized staging directory into `dest_dir` with rollback on partial failure.
fn commit_staged_directory(
    stage_dir: &Path,
    dest_dir: &Path,
    rel_files: &[String],
) -> CoreResult<()> {
    if !dest_dir.exists() {
        if let Some(parent) = dest_dir.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        // Fast atomic single rename when staging sits on the same filesystem.
        if fs::rename(stage_dir, dest_dir).is_ok() {
            return Ok(());
        }
        // Cross-volume fallback: create dest_dir and copy; remove entire dest_dir if anything fails.
        fs::create_dir_all(dest_dir)?;
        let copy_res = (|| -> CoreResult<()> {
            for rel in rel_files {
                let src = stage_dir.join(rel);
                let dst = dest_dir.join(rel);
                if let Some(parent) = dst.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::copy(&src, &dst)?;
            }
            Ok(())
        })();
        if let Err(err) = copy_res {
            let _ = fs::remove_dir_all(dest_dir);
            return Err(err);
        }
        let _ = fs::remove_dir_all(stage_dir);
        return Ok(());
    }

    // Destination directory already exists: install each staged file while recording backups
    // and newly created paths so any mid-flight I/O error cleanly restores `dest_dir`.
    let mut created_dirs: Vec<PathBuf> = Vec::new();
    let mut created_files: Vec<PathBuf> = Vec::new();
    let mut backups: Vec<(PathBuf, PathBuf)> = Vec::new(); // (orig_dest, backup_path)

    let install_res = (|| -> CoreResult<()> {
        for rel in rel_files {
            let src = stage_dir.join(rel);
            let dst = dest_dir.join(rel);

            // Track newly created subdirectories in creation order for clean rollback.
            let mut cur = dest_dir.to_path_buf();
            let parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
            for seg in parts.iter().take(parts.len().saturating_sub(1)) {
                cur.push(seg);
                if !cur.exists() {
                    fs::create_dir(&cur)?;
                    created_dirs.push(cur.clone());
                }
            }

            let existed = dst.exists();
            if existed {
                let backup = unique_sibling_temp_path(&dst, "mdbackup")?;
                fs::rename(&dst, &backup)?;
                backups.push((dst.clone(), backup));
            }

            if fs::rename(&src, &dst).is_err() {
                fs::copy(&src, &dst)?;
            }
            if !existed {
                created_files.push(dst);
            }
        }
        Ok(())
    })();

    if let Err(err) = install_res {
        for f in created_files.iter().rev() {
            let _ = fs::remove_file(f);
        }
        for (orig, backup) in backups.into_iter().rev() {
            let _ = fs::remove_file(&orig);
            let _ = fs::rename(&backup, &orig);
        }
        for d in created_dirs.iter().rev() {
            let _ = fs::remove_dir(d);
        }
        return Err(err);
    }

    for (_, backup) in backups {
        let _ = fs::remove_file(backup);
    }
    let _ = fs::remove_dir_all(stage_dir);
    Ok(())
}

/// Export the entire notebook or a specific sub-page tree into clean standard Markdown files
/// accompanied by a relative `assets/` image directory.
pub fn export_markdown(
    store: &NotebookStore,
    dest_dir: &Path,
    opts: &MarkdownExportOptions,
) -> CoreResult<StaticExportResult> {
    validate_markdown_export_args(dest_dir, opts)?;
    let plan = prepare_markdown_export(store, opts)?;
    let rel_files = collect_all_rel_output_files(&plan);

    // Ensure no planned output path can overwrite the active database, sidecars, or config.json.
    // (Existing directory collisions at `target` are reported below as `CoreError::FileConflict`.)
    for rel in &rel_files {
        let target = dest_dir.join(rel);
        if !target.is_dir() {
            validate_protected_output_file(&target, store.db().path(), store.config_path())?;
        }
    }

    // Check existing conflicts in `dest_dir` BEFORE creating or modifying any files.
    let (all_conflicts, type_conflicts) = inspect_dest_conflicts(dest_dir, &rel_files);
    if !opts.overwrite && !all_conflicts.is_empty() {
        return Err(CoreError::FileConflict {
            message: format!(
                "Markdown export destination already contains {} conflicting path(s): {} (pass overwrite=true / --overwrite to replace existing files)",
                all_conflicts.len(),
                all_conflicts.join(", ")
            ),
            conflicts: all_conflicts,
        });
    }
    if !type_conflicts.is_empty() {
        return Err(CoreError::FileConflict {
            message: format!(
                "Markdown export destination has incompatible file/directory conflict(s) that cannot be overwritten safely: {}",
                type_conflicts.join(", ")
            ),
            conflicts: type_conflicts,
        });
    }

    // Stage all assets and Markdown files into a temporary directory first so failures never leave
    // partial output inside `dest_dir`.
    let stage_dir = create_stage_dir_for(dest_dir)?;
    let mut stage_guard = StageDirGuard::new(stage_dir.clone());

    let mut asset_rel_from_root: HashMap<String, String> = HashMap::new();
    let mut total_bytes = 0_u64;
    let exported_assets = plan.assets.len();

    if !plan.assets.is_empty() {
        let assets_dir = stage_dir.join("assets");
        fs::create_dir_all(&assets_dir)?;
        for (hash, rel_asset, blob) in &plan.assets {
            let out_path = stage_dir.join(rel_asset);
            fs::write(&out_path, &blob.data)?;
            total_bytes += blob.data.len() as u64;
            asset_rel_from_root.insert(hash.clone(), rel_asset.clone());
        }
    }

    let page_root_paths: HashMap<String, (String, String)> = plan
        .planned_pages
        .iter()
        .map(|(p, rel)| (p.id.clone(), (p.name.clone(), rel.clone())))
        .collect();

    for (page, rel_md_path) in &plan.planned_pages {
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

        let blocks = plan
            .blocks_by_page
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

        let out_file = stage_dir.join(rel_md_path);
        if let Some(parent) = out_file.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&out_file, full_md.as_bytes())?;
        total_bytes += full_md.len() as u64;
    }

    commit_staged_directory(&stage_dir, dest_dir, &rel_files)?;
    stage_guard.disarm();

    Ok(StaticExportResult {
        format: "markdown".to_string(),
        output_path: dest_dir.to_string_lossy().into_owned(),
        page_count: plan.planned_pages.len(),
        block_count: plan.total_blocks,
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
        let has_children = !node.children.is_empty();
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
            let rel_md_lower = rel_md.to_ascii_lowercase();

            let child_dir = if has_children {
                Some(if dir_prefix.is_empty() {
                    candidate_stem.clone()
                } else {
                    format!("{dir_prefix}/{candidate_stem}")
                })
            } else {
                None
            };
            let child_dir_lower = child_dir.as_deref().map(str::to_ascii_lowercase);

            let md_taken = used_lower_paths.contains(&rel_md_lower);
            let dir_taken = child_dir_lower
                .as_deref()
                .is_some_and(|cd| used_lower_paths.contains(cd));

            if !md_taken && !dir_taken {
                used_lower_paths.insert(rel_md_lower);
                if let Some(cd_lower) = child_dir_lower {
                    used_lower_paths.insert(cd_lower);
                }
                out.push((node.page.clone(), rel_md));
                break candidate_stem;
            }
            suffix += 1;
        };

        if has_children {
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
