use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use walkdir::WalkDir;

use crate::error::{CoreError, CoreResult};
use crate::io::import_notion::{
    resolve_import_target, resolve_relative_posix, rewrite_internal_links,
};
use crate::io::markdown::parse_markdown_to_blocks;
use crate::io::{infer_mime_from_path, percent_decode_path, ImportOptions, ImportResult};
use crate::models::{CreatePageInput, SavePageBlocksInput, SnapshotSource};
use crate::NotebookStore;

/// Import an Obsidian Vault directory into NoteBook.
///
/// - Recursively scans the vault while skipping `.obsidian`, `.git`, `.trash`, and `node_modules`
/// - Maps folders into a nested page hierarchy (reusing `Folder/Folder.md` or `Folder/index.md` as folder notes)
/// - Converts `[[Page]]`, `[[Page|Alias]]`, `![[image.png]]`, Obsidian `> [!callout]`,
///   LaTeX `$...$`/`$$...$$`, GFM tables with inline formulas, and `<details>` toggles
/// - Packs local images/attachments into `asset_blobs` with SHA-256 deduplication
pub fn import_obsidian(
    store: &mut NotebookStore,
    vault_dir: &Path,
    opts: &ImportOptions,
) -> CoreResult<ImportResult> {
    if !vault_dir.exists() || !vault_dir.is_dir() {
        return Err(CoreError::Validation(format!(
            "Obsidian vault path must be an existing directory: {}",
            vault_dir.display()
        )));
    }

    let vault_name = vault_dir
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Obsidian 导入");
    let default_group_name = format!("Obsidian · {vault_name}");
    let (target_group_id, root_parent_id) =
        resolve_import_target(store, opts, &default_group_name)?;

    let mut md_files: Vec<(String, PathBuf)> = Vec::new();
    let mut asset_by_rel: HashMap<String, PathBuf> = HashMap::new();
    let mut asset_by_basename: HashMap<String, PathBuf> = HashMap::new();

    for entry in WalkDir::new(vault_dir)
        .into_iter()
        .filter_entry(|e| !should_skip_obsidian_entry(e.path(), vault_dir))
        .filter_map(Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let rel_path = match entry.path().strip_prefix(vault_dir) {
            Ok(r) => r.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        if rel_path.to_ascii_lowercase().ends_with(".md") {
            md_files.push((rel_path, entry.path().to_path_buf()));
        } else {
            asset_by_rel.insert(rel_path.to_ascii_lowercase(), entry.path().to_path_buf());
            if let Some(base) = entry.path().file_name().and_then(|s| s.to_str()) {
                asset_by_basename
                    .entry(base.to_ascii_lowercase())
                    .or_insert_with(|| entry.path().to_path_buf());
            }
        }
    }

    if md_files.is_empty() {
        return Err(CoreError::Validation(format!(
            "No Markdown (.md) notes found in Obsidian vault: {}",
            vault_dir.display()
        )));
    }

    // Detect folder notes (`Folder/Folder.md` or `Folder/index.md`) so they represent their folder cleanly.
    let mut folder_note_md: HashMap<String, String> = HashMap::new(); // dir_rel -> md_rel
    let mut md_is_folder_note: HashMap<String, String> = HashMap::new(); // md_rel -> dir_rel

    for (rel, _) in &md_files {
        if let Some(slash) = rel.rfind('/') {
            let dir = &rel[..slash];
            let file_stem = strip_md_ext(&rel[slash + 1..]);
            let folder_name = dir.rsplit('/').next().unwrap_or(dir);
            if (file_stem.eq_ignore_ascii_case(folder_name)
                || file_stem.eq_ignore_ascii_case("index"))
                && !folder_note_md.contains_key(dir)
            {
                folder_note_md.insert(dir.to_string(), rel.clone());
                md_is_folder_note.insert(rel.clone(), dir.to_string());
            }
        }
    }

    // Collect every folder without a folder note so we create hierarchy container pages.
    let mut synthetic_dirs: BTreeSet<String> = BTreeSet::new();
    for (rel, _) in &md_files {
        let mut cur = parent_dir(rel);
        while !cur.is_empty() {
            if !folder_note_md.contains_key(cur) {
                synthetic_dirs.insert(cur.to_string());
            }
            cur = parent_dir(cur);
        }
    }

    #[derive(Clone)]
    struct ObsidianNode {
        node_key: String, // folder path (for folders & folder notes) or stem path (for notes)
        title: String,
        parent_dir_key: String,
        md_rel: Option<String>,
        abs_path: Option<PathBuf>,
        depth: usize,
    }

    let mut nodes: Vec<ObsidianNode> = Vec::new();
    for dir in &synthetic_dirs {
        let seg = dir.rsplit('/').next().unwrap_or(dir);
        nodes.push(ObsidianNode {
            node_key: dir.clone(),
            title: seg.to_string(),
            parent_dir_key: parent_dir(dir).to_string(),
            md_rel: None,
            abs_path: None,
            depth: dir.matches('/').count(),
        });
    }

    for (rel, abs) in &md_files {
        if let Some(dir) = md_is_folder_note.get(rel) {
            let seg = dir.rsplit('/').next().unwrap_or(dir);
            nodes.push(ObsidianNode {
                node_key: dir.clone(),
                title: seg.to_string(),
                parent_dir_key: parent_dir(dir).to_string(),
                md_rel: Some(rel.clone()),
                abs_path: Some(abs.clone()),
                depth: dir.matches('/').count(),
            });
        } else {
            let stem = strip_md_ext(rel);
            let title = stem.rsplit('/').next().unwrap_or(stem);
            nodes.push(ObsidianNode {
                node_key: stem.to_string(),
                title: title.to_string(),
                parent_dir_key: parent_dir(rel).to_string(),
                md_rel: Some(rel.clone()),
                abs_path: Some(abs.clone()),
                depth: rel.matches('/').count(),
            });
        }
    }

    nodes.sort_by(|a, b| a.depth.cmp(&b.depth).then_with(|| a.node_key.cmp(&b.node_key)));

    // Pass 1: Create all pages in parent-before-child order.
    let mut key_to_page: HashMap<String, (String, String)> = HashMap::new();
    let mut md_to_page: HashMap<String, (String, String)> = HashMap::new();
    let mut title_to_page: HashMap<String, (String, String)> = HashMap::new();
    let mut root_page_ids: Vec<String> = Vec::new();
    let mut imported_pages = 0_usize;

    for node in &nodes {
        let parent_page_id = if node.parent_dir_key.is_empty() {
            root_parent_id.clone()
        } else {
            key_to_page
                .get(&node.parent_dir_key)
                .map(|(id, _)| id.clone())
                .or_else(|| root_parent_id.clone())
        };

        let title = if node.title.trim().is_empty() {
            "Untitled".to_string()
        } else {
            node.title.clone()
        };

        let page = store.create_page(CreatePageInput {
            name: title,
            group_id: target_group_id.clone(),
            parent_id: parent_page_id.clone(),
            sort_order: None,
            icon: None,
            pinned: Some(false),
            full_width: Some(store.config().appearance.default_full_width),
        })?;
        imported_pages += 1;
        if parent_page_id == root_parent_id {
            root_page_ids.push(page.id.clone());
        }

        key_to_page.insert(node.node_key.clone(), (page.id.clone(), page.name.clone()));
        key_to_page
            .entry(node.node_key.to_ascii_lowercase())
            .or_insert_with(|| (page.id.clone(), page.name.clone()));
        if let Some(ref md) = node.md_rel {
            let stem = strip_md_ext(md);
            md_to_page.insert(md.clone(), (page.id.clone(), page.name.clone()));
            md_to_page
                .entry(md.to_ascii_lowercase())
                .or_insert_with(|| (page.id.clone(), page.name.clone()));
            key_to_page
                .entry(stem.to_string())
                .or_insert_with(|| (page.id.clone(), page.name.clone()));
        }
        title_to_page
            .entry(page.name.to_ascii_lowercase())
            .or_insert_with(|| (page.id.clone(), page.name.clone()));
    }

    // Pass 2: Parse Markdown notes, import assets, rewrite `[[wikilinks]]` & `.md` links, save blocks.
    let mut imported_blocks = 0_usize;
    let mut imported_asset_hashes: HashSet<String> = HashSet::new();
    let warnings = Vec::new();

    for node in &nodes {
        let (Some(ref md_rel), Some(ref abs_path)) = (&node.md_rel, &node.abs_path) else {
            continue;
        };
        let Some((page_id, _)) = md_to_page.get(md_rel).cloned() else {
            continue;
        };

        let md_text = fs::read_to_string(abs_path)?;
        let base_dir = parent_dir(md_rel);

        let mut resolver = |raw_href: &str| -> Option<String> {
            let decoded = percent_decode_path(raw_href);
            let cleaned = decoded.split('#').next().unwrap_or(&decoded).trim();
            let candidate_rel = resolve_relative_posix(base_dir, cleaned);
            let file_path = asset_by_rel
                .get(&candidate_rel.to_ascii_lowercase())
                .or_else(|| asset_by_rel.get(&cleaned.to_ascii_lowercase()))
                .or_else(|| {
                    cleaned
                        .rsplit('/')
                        .next()
                        .and_then(|b| asset_by_basename.get(&b.to_ascii_lowercase()))
                })?;
            let bytes = fs::read(file_path).ok()?;
            let mime = infer_mime_from_path(file_path);
            let fname = file_path.file_name().and_then(|n| n.to_str());
            match store.put_asset(&bytes, mime, fname) {
                Ok(meta) => {
                    imported_asset_hashes.insert(meta.hash.clone());
                    Some(meta.hash)
                }
                Err(_) => None,
            }
        };

        let mut parsed = parse_markdown_to_blocks(&md_text, &mut resolver);
        rewrite_internal_links(
            &mut parsed.blocks,
            base_dir,
            &md_to_page,
            &key_to_page,
            &title_to_page,
        );

        let page = store.get_page(&page_id)?;
        let saved = store.save_page_blocks(SavePageBlocksInput {
            page_id: page.id,
            expected_version: page.version,
            blocks: parsed.blocks,
            source: SnapshotSource::Auto,
            snapshot_note: Some("Obsidian import".to_string()),
            force_snapshot: Some(false),
        })?;
        imported_blocks += saved.saved_count;
    }

    Ok(ImportResult {
        format: "obsidian".to_string(),
        group_id: target_group_id,
        imported_pages,
        imported_blocks,
        imported_assets: imported_asset_hashes.len(),
        root_page_ids,
        warnings,
    })
}

fn should_skip_obsidian_entry(path: &Path, root: &Path) -> bool {
    if path == root {
        return false;
    }
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    matches!(
        name,
        ".obsidian" | ".git" | ".trash" | "node_modules" | ".DS_Store" | "Thumbs.db"
    )
}

fn strip_md_ext(path: &str) -> &str {
    if path.len() >= 3 && path[path.len() - 3..].eq_ignore_ascii_case(".md") {
        &path[..path.len() - 3]
    } else {
        path
    }
}

fn parent_dir(path: &str) -> &str {
    match path.rfind('/') {
        Some(idx) => &path[..idx],
        None => "",
    }
}
