use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};

use crate::db::{NotebookDb, ReadTransactionGuard};
use crate::error::{CoreError, CoreResult};
use crate::models::{Block, ExportResult, Page};
use crate::paths::{install_temp_file, unique_sibling_temp_path, validate_protected_output_file};
use crate::repo::blocks::get_page_blocks;
use crate::repo::groups::get_group;
use crate::repo::pages::{get_page_by_id, resolve_page};
use crate::repo::{
    collect_descendant_page_ids, collect_explicit_asset_hashes_for_export, reindex_page_fts,
};

fn validate_export_destination(
    current_db_path: Option<&Path>,
    config_path: Option<&Path>,
    dest_path: &Path,
) -> CoreResult<String> {
    validate_protected_output_file(dest_path, current_db_path, config_path)?;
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

fn create_temp_export_path(dest_path: &Path) -> CoreResult<(PathBuf, String)> {
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let temp_path = unique_sibling_temp_path(dest_path, "export")?;
    let temp_str = temp_path
        .to_str()
        .map(str::to_string)
        .ok_or_else(|| CoreError::Validation("Temporary export path is not valid UTF-8".into()))?;
    Ok((temp_path, temp_str))
}

/// Export a clean, defragmented standalone copy of the entire notebook via SQLite `VACUUM INTO`.
pub fn export_full_notebook(
    conn: &Connection,
    current_db_path: Option<&Path>,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    export_full_notebook_with_config(conn, current_db_path, None, dest_path)
}

/// Like [`export_full_notebook`], additionally protecting `config_path` from being overwritten.
pub fn export_full_notebook_with_config(
    conn: &Connection,
    current_db_path: Option<&Path>,
    config_path: Option<&Path>,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    let dest_str = validate_export_destination(current_db_path, config_path, dest_path)?;

    let (temp_path, temp_str) = create_temp_export_path(dest_path)?;
    let mut guard = TempExportGuard::new(temp_path.clone());
    // `VACUUM INTO` captures an atomic snapshot of the entire SQLite database on its own.
    conn.execute("VACUUM INTO ?1", [&temp_str])?;
    let file_size_bytes = fs::metadata(&temp_path)?.len();

    // Count exported rows directly from the freshly materialized snapshot so counts match 1:1.
    let (page_count, block_count, asset_count) = {
        let exported_db = NotebookDb::open_file_read_only(&temp_path)?;
        let ec = exported_db.conn();
        let pages: i64 = ec.query_row("SELECT COUNT(*) FROM pages", [], |r| r.get(0))?;
        let blocks: i64 = ec.query_row("SELECT COUNT(*) FROM blocks", [], |r| r.get(0))?;
        let assets: i64 = ec.query_row("SELECT COUNT(*) FROM asset_blobs", [], |r| r.get(0))?;
        (pages as usize, blocks as usize, assets as usize)
    };

    install_temp_file(&temp_path, dest_path)?;
    guard.disarm();

    Ok(ExportResult {
        output_path: dest_str,
        page_count,
        block_count,
        asset_count,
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
    export_page_tree(
        conn,
        current_db_path,
        None,
        root_page_identifier,
        true,
        dest_path,
    )
}

/// Like [`export_subtree`], additionally protecting `config_path` from being overwritten.
pub fn export_subtree_with_config(
    conn: &Connection,
    current_db_path: Option<&Path>,
    config_path: Option<&Path>,
    root_page_identifier: &str,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    export_page_tree(
        conn,
        current_db_path,
        config_path,
        root_page_identifier,
        true,
        dest_path,
    )
}

/// Export a single page (without descendant sub-pages, plus its referenced assets)
/// into a standalone defragmented `.nb` file via staging in-memory DB + SQLite `VACUUM INTO`.
pub fn export_single_page(
    conn: &Connection,
    current_db_path: Option<&Path>,
    page_identifier: &str,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    export_page_tree(
        conn,
        current_db_path,
        None,
        page_identifier,
        false,
        dest_path,
    )
}

/// Like [`export_single_page`], additionally protecting `config_path` from being overwritten.
pub fn export_single_page_with_config(
    conn: &Connection,
    current_db_path: Option<&Path>,
    config_path: Option<&Path>,
    page_identifier: &str,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    export_page_tree(
        conn,
        current_db_path,
        config_path,
        page_identifier,
        false,
        dest_path,
    )
}

struct ExportedAssetRow {
    hash: String,
    mime: String,
    filename: String,
    size_bytes: i64,
    data: Vec<u8>,
    created_at: i64,
}

fn export_page_tree(
    conn: &Connection,
    current_db_path: Option<&Path>,
    config_path: Option<&Path>,
    root_page_identifier: &str,
    include_children: bool,
    dest_path: &Path,
) -> CoreResult<ExportResult> {
    let dest_str = validate_export_destination(current_db_path, config_path, dest_path)?;

    // Read root page, descendants, blocks, and explicitly referenced assets under a single
    // consistent SQLite read transaction so concurrent writes cannot produce a torn export.
    let (root_page, group, ordered_pages, blocks_by_page, total_blocks, asset_rows) = {
        let _read_tx = ReadTransactionGuard::begin(conn)?;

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

        // Collect blocks & ONLY explicitly referenced media asset hashes (never arbitrary text SHA-256).
        let mut blocks_by_page: Vec<(String, Vec<Block>)> =
            Vec::with_capacity(ordered_pages.len());
        let mut all_blocks: Vec<Block> = Vec::new();
        let mut total_blocks = 0_usize;

        for p in &ordered_pages {
            let blocks = get_page_blocks(conn, &p.id)?;
            total_blocks += blocks.len();
            all_blocks.extend(blocks.iter().cloned());
            blocks_by_page.push((p.id.clone(), blocks));
        }

        let explicit_hashes =
            collect_explicit_asset_hashes_for_export(&ordered_pages, &all_blocks);
        let mut sorted_hashes: Vec<String> = explicit_hashes.into_iter().collect();
        sorted_hashes.sort();

        let mut asset_rows: Vec<ExportedAssetRow> = Vec::with_capacity(sorted_hashes.len());
        if !sorted_hashes.is_empty() {
            let mut fetch_stmt = conn.prepare(
                "SELECT hash, mime, filename, size_bytes, data, created_at FROM asset_blobs WHERE hash = ?1",
            )?;
            for hash in sorted_hashes {
                let mut rows = fetch_stmt.query([&hash])?;
                if let Some(row) = rows.next()? {
                    asset_rows.push(ExportedAssetRow {
                        hash: row.get(0)?,
                        mime: row.get(1)?,
                        filename: row.get(2)?,
                        size_bytes: row.get(3)?,
                        data: row.get(4)?,
                        created_at: row.get(5)?,
                    });
                } else {
                    return Err(CoreError::Validation(format!(
                        "Export aborted: referenced image asset '{hash}' is missing from asset_blobs"
                    )));
                }
            }
        }

        (
            root_page,
            group,
            ordered_pages,
            blocks_by_page,
            total_blocks,
            asset_rows,
        )
    };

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

    let exported_assets = asset_rows.len();
    if !asset_rows.is_empty() {
        let mut insert_stmt = sc.prepare(
            "INSERT OR IGNORE INTO asset_blobs (hash, mime, filename, size_bytes, data, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for a in &asset_rows {
            insert_stmt.execute(params![
                a.hash,
                a.mime,
                a.filename,
                a.size_bytes,
                a.data,
                a.created_at
            ])?;
        }
    }

    staging.set_meta("exported_from_root_page_id", &root_page.id)?;
    staging.set_meta("exported_from_root_page_name", &root_page.name)?;

    let (temp_path, temp_str) = create_temp_export_path(dest_path)?;
    let mut guard = TempExportGuard::new(temp_path.clone());
    sc.execute("VACUUM INTO ?1", [&temp_str])?;
    let file_size_bytes = fs::metadata(&temp_path)?.len();
    install_temp_file(&temp_path, dest_path)?;
    guard.disarm();

    Ok(ExportResult {
        output_path: dest_str,
        page_count: ordered_pages.len(),
        block_count: total_blocks,
        asset_count: exported_assets,
        file_size_bytes,
    })
}
