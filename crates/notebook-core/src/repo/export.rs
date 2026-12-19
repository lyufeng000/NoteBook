use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};

use crate::db::NotebookDb;
use crate::error::{CoreError, CoreResult};
use crate::models::{Block, ExportResult, Page};
use crate::repo::blocks::get_page_blocks;
use crate::repo::groups::get_group;
use crate::repo::pages::{get_page_by_id, resolve_page};
use crate::repo::{collect_descendant_page_ids, extract_sha256_hashes, reindex_page_fts};

fn validate_export_destination(
    current_db_path: Option<&Path>,
    dest_path: &Path,
) -> CoreResult<String> {
    if dest_path.as_os_str().is_empty() {
        return Err(CoreError::Validation(
            "Export destination path cannot be empty".into(),
        ));
    }
    if dest_path.exists() && dest_path.is_dir() {
        return Err(CoreError::Validation(format!(
            "Export destination is a directory, expected a file path: {}",
            dest_path.display()
        )));
    }
    if let Some(src) = current_db_path {
        if src == dest_path {
            return Err(CoreError::Validation(
                "Export destination cannot be the currently open notebook file".into(),
            ));
        }
        if let (Ok(c_src), Ok(c_dst)) = (fs::canonicalize(src), fs::canonicalize(dest_path)) {
            if c_src == c_dst {
                return Err(CoreError::Validation(
                    "Export destination cannot be the currently open notebook file".into(),
                ));
            }
        }
    }

    dest_path
        .to_str()
        .map(|s| s.to_string())
        .ok_or_else(|| CoreError::Validation("Export path is not valid UTF-8".into()))
}

struct TempExportGuard {
    path: PathBuf,
    armed: bool,
}

impl TempExportGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempExportGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn unique_sibling_path(dest_path: &Path, suffix: &str) -> CoreResult<PathBuf> {
    let parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = dest_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CoreError::Validation("Export path has no valid file name".into()))?;
    for _ in 0..16 {
        let unique = rand::random::<u64>();
        let candidate = parent.join(format!(
            ".{file_name}.{suffix}-{}-{unique:016x}",
            std::process::id()
        ));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(CoreError::Validation(
        "Unable to allocate a unique temporary export path".into(),
    ))
}

fn create_temp_export_path(dest_path: &Path) -> CoreResult<(PathBuf, String)> {
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let temp_path = unique_sibling_path(dest_path, "export")?;
    let temp_str = temp_path
        .to_str()
        .map(str::to_string)
        .ok_or_else(|| CoreError::Validation("Temporary export path is not valid UTF-8".into()))?;
    Ok((temp_path, temp_str))
}

/// Replace `dest_path` with the freshly built `temp_path`.
/// The temporary file lives in the destination directory (same volume). On platforms where
/// renaming over an existing file fails, fall back to a backup-and-swap sequence that restores
/// the original destination if installing the new file fails.
fn install_export_file(temp_path: &Path, dest_path: &Path) -> CoreResult<()> {
    match fs::rename(temp_path, dest_path) {
        Ok(()) => Ok(()),
        Err(first_err) => {
            if !dest_path.exists() {
                return Err(CoreError::Io(first_err));
            }
            let backup_path = unique_sibling_path(dest_path, "backup")?;
            fs::rename(dest_path, &backup_path)?;
            match fs::rename(temp_path, dest_path) {
                Ok(()) => {
                    let _ = fs::remove_file(&backup_path);
                    Ok(())
                }
                Err(install_err) => match fs::rename(&backup_path, dest_path) {
                    Ok(()) => Err(CoreError::Io(install_err)),
                    Err(restore_err) => Err(CoreError::Validation(format!(
                        "Failed to replace export destination: {install_err}; restoring previous file also failed: {restore_err} (previous export preserved at {})",
                        backup_path.display()
                    ))),
                },
            }
        }
    }
}

/// Export a clean, defragmented standalone copy of the entire notebook via SQLite `VACUUM INTO`.
pub fn export_full_notebook(
    conn: &Connection,
    current_db_path: Option<&Path>,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    let dest_str = validate_export_destination(current_db_path, dest_path)?;
    let page_count: i64 = conn.query_row("SELECT COUNT(*) FROM pages", [], |r| r.get(0))?;
    let block_count: i64 = conn.query_row("SELECT COUNT(*) FROM blocks", [], |r| r.get(0))?;
    let asset_count: i64 = conn.query_row("SELECT COUNT(*) FROM asset_blobs", [], |r| r.get(0))?;

    let (temp_path, temp_str) = create_temp_export_path(dest_path)?;
    let mut guard = TempExportGuard::new(temp_path.clone());
    conn.execute("VACUUM INTO ?1", [&temp_str])?;
    let file_size_bytes = fs::metadata(&temp_path)?.len();
    install_export_file(&temp_path, dest_path)?;
    guard.disarm();

    Ok(ExportResult {
        output_path: dest_str,
        page_count: page_count as usize,
        block_count: block_count as usize,
        asset_count: asset_count as usize,
        file_size_bytes,
    })
}

/// Export a specific page and its entire active sub-page tree (plus all referenced assets)
/// into a standalone defragmented `.nb` file via staging in-memory DB + SQLite `VACUUM INTO`.
pub fn export_subtree(
    conn: &Connection,
    current_db_path: Option<&Path>,
    root_page_identifier: &str,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    export_page_tree(conn, current_db_path, root_page_identifier, true, dest_path)
}

/// Export a single page (without descendant sub-pages, plus its referenced assets)
/// into a standalone defragmented `.nb` file via staging in-memory DB + SQLite `VACUUM INTO`.
pub fn export_single_page(
    conn: &Connection,
    current_db_path: Option<&Path>,
    page_identifier: &str,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    export_page_tree(conn, current_db_path, page_identifier, false, dest_path)
}

fn export_page_tree(
    conn: &Connection,
    current_db_path: Option<&Path>,
    root_page_identifier: &str,
    include_children: bool,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    let dest_str = validate_export_destination(current_db_path, dest_path)?;

    let root_page = resolve_page(conn, root_page_identifier, false)?;
    let group = get_group(conn, &root_page.group_id)?;

    // Collect root page (+ active descendant pages when `include_children` is true).
    let descendant_ids = if include_children {
        collect_descendant_page_ids(conn, &root_page.id, true)?
    } else {
        Vec::new()
    };
    let mut subtree_pages: Vec<Page> = Vec::with_capacity(1 + descendant_ids.len());
    subtree_pages.push(root_page.clone());
    for did in descendant_ids {
        subtree_pages.push(get_page_by_id(conn, &did)?);
    }

    // Topologically order pages so parent_id always precedes children.
    let mut page_by_id: HashMap<String, Page> = subtree_pages
        .into_iter()
        .map(|p| (p.id.clone(), p))
        .collect();
    let mut ordered_pages: Vec<Page> = Vec::with_capacity(page_by_id.len());
    let mut inserted_pages: HashSet<String> = HashSet::new();

    if let Some(mut root) = page_by_id.remove(&root_page.id) {
        // Detach exported root page to sit cleanly at top level of exported standalone `.nb`.
        root.parent_id = None;
        inserted_pages.insert(root.id.clone());
        ordered_pages.push(root);
    }

    while !page_by_id.is_empty() {
        let ready_ids: Vec<String> = page_by_id
            .iter()
            .filter(|(_, p)| match &p.parent_id {
                None => true,
                Some(pid) => inserted_pages.contains(pid),
            })
            .map(|(id, _)| id.clone())
            .collect();
        if ready_ids.is_empty() {
            break;
        }
        for id in ready_ids {
            if let Some(p) = page_by_id.remove(&id) {
                inserted_pages.insert(p.id.clone());
                ordered_pages.push(p);
            }
        }
    }

    // Collect blocks and referenced SHA-256 asset hashes.
    let mut blocks_by_page: Vec<(String, Vec<Block>)> = Vec::with_capacity(ordered_pages.len());
    let mut candidate_hashes: HashSet<String> = HashSet::new();
    let mut total_blocks = 0_usize;

    for p in &ordered_pages {
        let blocks = get_page_blocks(conn, &p.id)?;
        for b in &blocks {
            extract_sha256_hashes(&b.props_json, &mut candidate_hashes);
            extract_sha256_hashes(&b.content_json, &mut candidate_hashes);
        }
        total_blocks += blocks.len();
        blocks_by_page.push((p.id.clone(), blocks));
    }

    // Build clean in-memory staging database with identical 7-table STRICT schema.
    let staging = NotebookDb::open_in_memory()?;
    let sc = staging.conn();

    sc.execute(
        "INSERT INTO groups (id, name, sort_order, collapsed, deleted_at, created_at, updated_at)
         VALUES (?1, ?2, 0.0, 0, NULL, ?3, ?4)",
        params![group.id, group.name, group.created_at, group.updated_at],
    )?;

    for p in &ordered_pages {
        sc.execute(
            "INSERT INTO pages (
                id, name, group_id, parent_id, sort_order, icon, full_width,
                version, deleted_at, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?10)",
            params![
                p.id,
                p.name,
                p.group_id,
                p.parent_id,
                p.sort_order,
                p.icon,
                if p.full_width { 1_i64 } else { 0_i64 },
                p.version,
                p.created_at,
                p.updated_at
            ],
        )?;
    }

    for (pid, blocks) in &blocks_by_page {
        // `get_page_blocks` returns DFS pre-order so parents always precede children.
        let mut bstmt = sc.prepare(
            "INSERT INTO blocks (
                id, page_id, parent_block_id, type, sort_order,
                props_json, content_json, plain_text, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?;
        for b in blocks {
            bstmt.execute(params![
                b.id,
                b.page_id,
                b.parent_block_id,
                b.block_type,
                b.sort_order,
                b.props_json,
                b.content_json,
                b.plain_text,
                b.updated_at
            ])?;
        }
        reindex_page_fts(sc, pid)?;
    }

    // Copy only assets referenced by exported blocks.
    let mut exported_assets = 0_usize;
    if !candidate_hashes.is_empty() {
        let mut fetch_stmt = conn.prepare(
            "SELECT hash, mime, filename, size_bytes, data, created_at FROM asset_blobs WHERE hash = ?1",
        )?;
        let mut insert_stmt = sc.prepare(
            "INSERT OR IGNORE INTO asset_blobs (hash, mime, filename, size_bytes, data, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for hash in &candidate_hashes {
            let mut rows = fetch_stmt.query([hash])?;
            if let Some(row) = rows.next()? {
                let h: String = row.get(0)?;
                let mime: String = row.get(1)?;
                let filename: String = row.get(2)?;
                let size_bytes: i64 = row.get(3)?;
                let data: Vec<u8> = row.get(4)?;
                let created_at: i64 = row.get(5)?;
                insert_stmt.execute(params![h, mime, filename, size_bytes, data, created_at])?;
                exported_assets += 1;
            }
        }
    }

    staging.set_meta("exported_from_root_page_id", &root_page.id)?;
    staging.set_meta("exported_from_root_page_name", &root_page.name)?;

    let (temp_path, temp_str) = create_temp_export_path(dest_path)?;
    let mut guard = TempExportGuard::new(temp_path.clone());
    sc.execute("VACUUM INTO ?1", [&temp_str])?;
    let file_size_bytes = fs::metadata(&temp_path)?.len();
    install_export_file(&temp_path, dest_path)?;
    guard.disarm();

    Ok(ExportResult {
        output_path: dest_str,
        page_count: ordered_pages.len(),
        block_count: total_blocks,
        asset_count: exported_assets,
        file_size_bytes,
    })
}
