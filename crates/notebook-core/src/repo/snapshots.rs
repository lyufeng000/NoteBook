use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use crate::config::AdvancedConfig;
use crate::error::{CoreError, CoreResult};
use crate::id::{new_snapshot_id, now_ms};
use crate::models::{
    Block, Page, RollbackResult, SnapshotDetail, SnapshotMeta, SnapshotPayload, SnapshotSource,
};
use crate::repo::blocks::get_page_blocks;
use crate::repo::pages::get_page_by_id;
use crate::repo::reindex_page_fts;

const SNAPSHOT_PAYLOAD_SCHEMA_VERSION: u32 = 1;
const ZSTD_LEVEL: i32 = 3;

#[derive(PartialEq)]
struct CanonicalBlock<'a> {
    id: &'a str,
    parent_block_id: Option<&'a str>,
    block_type: &'a str,
    sort_order_bits: u64,
    props_json: &'a str,
    content_json: &'a str,
    plain_text: &'a str,
}

fn canonicalize_blocks(blocks: &[Block]) -> Vec<CanonicalBlock<'_>> {
    let mut out: Vec<CanonicalBlock<'_>> = blocks
        .iter()
        .map(|b| CanonicalBlock {
            id: &b.id,
            parent_block_id: b.parent_block_id.as_deref(),
            block_type: &b.block_type,
            sort_order_bits: b.sort_order.to_bits(),
            props_json: &b.props_json,
            content_json: &b.content_json,
            plain_text: &b.plain_text,
        })
        .collect();
    out.sort_by(|a, b| {
        a.parent_block_id
            .cmp(&b.parent_block_id)
            .then_with(|| a.sort_order_bits.cmp(&b.sort_order_bits))
            .then_with(|| a.id.cmp(b.id))
    });
    out
}

fn blocks_substantively_differ(a: &[Block], b: &[Block]) -> bool {
    canonicalize_blocks(a) != canonicalize_blocks(b)
}

pub(crate) fn compress_snapshot_payload(payload: &SnapshotPayload) -> CoreResult<Vec<u8>> {
    let json = serde_json::to_vec(payload)?;
    zstd::encode_all(json.as_slice(), ZSTD_LEVEL)
        .map_err(|e| CoreError::Compression(format!("zstd compress failed: {e}")))
}

pub(crate) fn decompress_snapshot_payload(compressed: &[u8]) -> CoreResult<SnapshotPayload> {
    let raw = zstd::decode_all(compressed)
        .map_err(|e| CoreError::Compression(format!("zstd decompress failed: {e}")))?;
    let payload: SnapshotPayload = serde_json::from_slice(&raw)?;
    Ok(payload)
}

fn prune_snapshots_in_tx(
    conn: &Connection,
    page_id: &str,
    max_keep: u32,
    protected_ids: &[&str],
) -> CoreResult<()> {
    // The snapshot that was just inserted (and during rollback, the target snapshot when
    // max_keep >= 2) always survives pruning, even on identical timestamps / clock skew.
    let keep = max_keep.max(1) as i64;
    let protected: Vec<&str> = protected_ids
        .iter()
        .copied()
        .take(keep as usize)
        .collect();
    let keep_others = (keep - protected.len() as i64).max(0);
    let mut keep_ids: Vec<String> = protected.iter().map(|s| (*s).to_string()).collect();

    if keep_others > 0 {
        let mut stmt = conn.prepare(
            "SELECT id FROM page_snapshots
             WHERE page_id = ?1
             ORDER BY created_at DESC, rowid DESC",
        )?;
        let rows = stmt
            .query_map([page_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut remaining_needed = keep_others as usize;
        for id in rows {
            if remaining_needed == 0 {
                break;
            }
            if !keep_ids.iter().any(|k| k == &id) {
                keep_ids.push(id);
                remaining_needed -= 1;
            }
        }
    }

    let placeholders: Vec<String> = (0..keep_ids.len())
        .map(|i| format!("?{}", i + 2))
        .collect();
    let sql = if placeholders.is_empty() {
        "DELETE FROM page_snapshots WHERE page_id = ?1".to_string()
    } else {
        format!(
            "DELETE FROM page_snapshots WHERE page_id = ?1 AND id NOT IN ({})",
            placeholders.join(", ")
        )
    };
    let mut params_vec: Vec<rusqlite::types::Value> =
        vec![rusqlite::types::Value::Text(page_id.to_string())];
    for id in keep_ids {
        params_vec.push(rusqlite::types::Value::Text(id));
    }
    conn.execute(&sql, rusqlite::params_from_iter(params_vec.iter()))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_snapshot_in_tx(
    conn: &Connection,
    page: &Page,
    blocks: Vec<Block>,
    source: SnapshotSource,
    note: &str,
    max_keep: u32,
    created_at: i64,
    extra_protected_ids: &[&str],
) -> CoreResult<SnapshotMeta> {
    let payload = SnapshotPayload {
        schema_version: SNAPSHOT_PAYLOAD_SCHEMA_VERSION,
        page_name: page.name.clone(),
        page_icon: page.icon.clone(),
        full_width: page.full_width,
        page_version: page.version,
        blocks,
    };
    let compressed = compress_snapshot_payload(&payload)?;
    let compressed_bytes = compressed.len() as i64;
    let id = new_snapshot_id();

    conn.execute(
        "INSERT INTO page_snapshots (id, page_id, source, note, blocks_zstd, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, page.id, source.as_str(), note, compressed, created_at],
    )?;

    let mut protected: Vec<&str> = Vec::with_capacity(1 + extra_protected_ids.len());
    protected.push(&id);
    protected.extend_from_slice(extra_protected_ids);
    prune_snapshots_in_tx(conn, &page.id, max_keep, &protected)?;

    Ok(SnapshotMeta {
        id,
        page_id: page.id.clone(),
        source,
        note: note.to_string(),
        compressed_bytes,
        created_at,
    })
}

/// Evaluate snapshot policy before mutating a page's blocks inside an active transaction:
/// - `force_snapshot == Some(true)` -> always create snapshot.
/// - `force_snapshot == Some(false)` -> never create snapshot.
/// - `source == Cli` && `advanced.cli_snapshot_before_write` -> ALWAYS create pre-write snapshot.
/// - `source == Manual | Auto` -> create snapshot only if incoming blocks substantively differ
///   from current blocks AND either no snapshot exists yet (with non-empty current page) or
///   `manual_snapshot_interval_secs` (default 10 minutes) has elapsed since the last snapshot
///   and current blocks differ from that last snapshot.
#[allow(clippy::too_many_arguments)]
pub(crate) fn maybe_create_prewrite_snapshot_in_tx(
    conn: &Connection,
    page: &Page,
    incoming_blocks: &[Block],
    source: SnapshotSource,
    note: Option<&str>,
    force_snapshot: Option<bool>,
    advanced: &AdvancedConfig,
    now: i64,
) -> CoreResult<Option<SnapshotMeta>> {
    if force_snapshot == Some(false) {
        return Ok(None);
    }

    let current_blocks = get_page_blocks(conn, &page.id)?;

    let should_create = if force_snapshot == Some(true)
        || (source == SnapshotSource::Cli && advanced.cli_prewrite_snapshot)
    {
        true
    } else {
        // Manual/Auto: require substantive change against current state.
        if !blocks_substantively_differ(&current_blocks, incoming_blocks) {
            false
        } else {
            let latest: Option<(String, i64, Vec<u8>)> = conn
                .query_row(
                    "SELECT source, created_at, blocks_zstd
                     FROM page_snapshots
                     WHERE page_id = ?1
                     ORDER BY created_at DESC, rowid DESC
                     LIMIT 1",
                    [&page.id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?;

            match latest {
                None => !current_blocks.is_empty(),
                Some((last_source_str, last_ts, last_blob)) => {
                    let last_source = SnapshotSource::from_db_str(&last_source_str);
                    // Time-based throttling only applies when the latest snapshot has the SAME
                    // source (e.g. consecutive `manual` saves). If the latest snapshot came from
                    // `cli` or `auto` (external CLI edit or rollback), never throttle a `manual`
                    // pre-write snapshot so CLI-added content is always backed up before overwrite.
                    if source == SnapshotSource::Manual && last_source != SnapshotSource::Manual {
                        true
                    } else {
                        let same_source_throttle = last_source == source;
                        let interval_ms = advanced
                            .manual_snapshot_interval_sec
                            .min(31_536_000)
                            .saturating_mul(1000) as i64;
                        if same_source_throttle
                            && interval_ms > 0
                            && now.saturating_sub(last_ts) < interval_ms
                        {
                            false
                        } else {
                            match decompress_snapshot_payload(&last_blob) {
                                Ok(prev_payload) => blocks_substantively_differ(
                                    &current_blocks,
                                    &prev_payload.blocks,
                                ),
                                Err(_) => true,
                            }
                        }
                    }
                }
            }
        }
    };

    if !should_create {
        return Ok(None);
    }

    let default_note = match source {
        SnapshotSource::Cli => "Pre-write CLI snapshot",
        SnapshotSource::Manual => "Automatic throttled edit snapshot",
        SnapshotSource::Auto => "Automatic snapshot",
    };
    let meta = insert_snapshot_in_tx(
        conn,
        page,
        current_blocks,
        source,
        note.unwrap_or(default_note),
        advanced.snapshot_max_per_page,
        now,
        &[],
    )?;
    Ok(Some(meta))
}

/// Explicitly create a zstd-compressed snapshot of a page's current block tree.
pub fn create_snapshot(
    conn: &mut Connection,
    page_id: &str,
    source: SnapshotSource,
    note: Option<&str>,
    max_snapshots_per_page: u32,
    now_override: Option<i64>,
) -> CoreResult<SnapshotMeta> {
    let now = now_override.unwrap_or_else(now_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let page = get_page_by_id(&tx, page_id)?;
    let blocks = get_page_blocks(&tx, page_id)?;
    let meta = insert_snapshot_in_tx(
        &tx,
        &page,
        blocks,
        source,
        note.unwrap_or(""),
        max_snapshots_per_page,
        now,
        &[],
    )?;
    tx.commit()?;
    Ok(meta)
}

/// List snapshots for a page, newest first.
pub fn list_snapshots(conn: &Connection, page_id: &str) -> CoreResult<Vec<SnapshotMeta>> {
    let _ = get_page_by_id(conn, page_id)?;
    let mut stmt = conn.prepare(
        "SELECT id, page_id, source, note, LENGTH(blocks_zstd) AS compressed_bytes, created_at
         FROM page_snapshots
         WHERE page_id = ?1
         ORDER BY created_at DESC, rowid DESC",
    )?;
    let items = stmt
        .query_map([page_id], |row| {
            let source_str: String = row.get("source")?;
            Ok(SnapshotMeta {
                id: row.get("id")?,
                page_id: row.get("page_id")?,
                source: SnapshotSource::from_db_str(&source_str),
                note: row.get("note")?,
                compressed_bytes: row.get("compressed_bytes")?,
                created_at: row.get("created_at")?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(items)
}

/// Read and decompress a single snapshot's full payload.
pub fn get_snapshot_detail(conn: &Connection, snapshot_id: &str) -> CoreResult<SnapshotDetail> {
    let row_opt = conn
        .query_row(
            "SELECT id, page_id, source, note, blocks_zstd, created_at
             FROM page_snapshots
             WHERE id = ?1",
            [snapshot_id],
            |row| {
                let source_str: String = row.get("source")?;
                let blob: Vec<u8> = row.get("blocks_zstd")?;
                Ok((
                    SnapshotMeta {
                        id: row.get("id")?,
                        page_id: row.get("page_id")?,
                        source: SnapshotSource::from_db_str(&source_str),
                        note: row.get("note")?,
                        compressed_bytes: blob.len() as i64,
                        created_at: row.get("created_at")?,
                    },
                    blob,
                ))
            },
        )
        .optional()?;

    let (meta, blob) = row_opt.ok_or_else(|| CoreError::SnapshotNotFound {
        id: snapshot_id.to_string(),
    })?;
    let payload = decompress_snapshot_payload(&blob)?;
    Ok(SnapshotDetail { meta, payload })
}

/// Roll back a page's block tree to a previous snapshot.
/// Creates a pre-rollback backup snapshot first so the operation is itself reversible.
pub fn rollback_snapshot(
    conn: &mut Connection,
    page_id: &str,
    snapshot_id: &str,
    max_snapshots_per_page: u32,
    now_override: Option<i64>,
) -> CoreResult<RollbackResult> {
    let now = now_override.unwrap_or_else(now_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let page = get_page_by_id(&tx, page_id)?;
    if page.deleted_at.is_some() {
        return Err(CoreError::Validation(
            "Cannot roll back a page in trash; restore it first".into(),
        ));
    }

    let detail = get_snapshot_detail(&tx, snapshot_id)?;
    if detail.meta.page_id != page.id {
        return Err(CoreError::Validation(format!(
            "Snapshot '{snapshot_id}' does not belong to page '{page_id}'"
        )));
    }

    // Back up current state before overwriting. Protect both backup and target snapshot when max_keep >= 2.
    let current_blocks = get_page_blocks(&tx, &page.id)?;
    let extra_protected: Vec<&str> = if max_snapshots_per_page >= 2 {
        vec![snapshot_id]
    } else {
        Vec::new()
    };
    let backup = insert_snapshot_in_tx(
        &tx,
        &page,
        current_blocks,
        SnapshotSource::Auto,
        &format!("Pre-rollback backup before restoring {snapshot_id}"),
        max_snapshots_per_page,
        now,
        &extra_protected,
    )?;

    // Topologically order blocks from snapshot (parents before children) for FK safety.
    let mut restored_blocks = detail.payload.blocks;
    // Remap any block IDs that currently collide with blocks belonging to OTHER pages.
    {
        let mut collide_stmt =
            tx.prepare("SELECT 1 FROM blocks WHERE id = ?1 AND page_id != ?2 LIMIT 1")?;
        let mut id_remap: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        for b in &restored_blocks {
            let collides = collide_stmt
                .query_row(params![&b.id, &page.id], |_| Ok(()))
                .optional()?
                .is_some();
            if collides {
                id_remap.insert(b.id.clone(), crate::id::new_block_id());
            }
        }
        if !id_remap.is_empty() {
            for b in &mut restored_blocks {
                if let Some(new_id) = id_remap.get(&b.id) {
                    b.id = new_id.clone();
                }
                if let Some(ref pid) = b.parent_block_id {
                    if let Some(new_pid) = id_remap.get(pid) {
                        b.parent_block_id = Some(new_pid.clone());
                    }
                }
            }
        }
    }
    let mut inserted = std::collections::HashSet::new();
    let mut ordered = Vec::with_capacity(restored_blocks.len());
    while !restored_blocks.is_empty() {
        let before = restored_blocks.len();
        let mut remaining = Vec::new();
        for b in restored_blocks {
            let ready = match &b.parent_block_id {
                None => true,
                Some(pid) => inserted.contains(pid),
            };
            if ready {
                inserted.insert(b.id.clone());
                ordered.push(b);
            } else {
                remaining.push(b);
            }
        }
        if remaining.len() == before {
            // Fallback for any orphaned snapshot parent reference: promote to root.
            for mut b in remaining {
                b.parent_block_id = None;
                inserted.insert(b.id.clone());
                ordered.push(b);
            }
            break;
        }
        restored_blocks = remaining;
    }

    tx.execute("DELETE FROM blocks WHERE page_id = ?1", [&page.id])?;
    {
        let mut stmt = tx.prepare(
            "INSERT INTO blocks (
                id, page_id, parent_block_id, type, sort_order,
                props_json, content_json, plain_text, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?;
        for b in &ordered {
            stmt.execute(params![
                b.id,
                &page.id,
                b.parent_block_id,
                b.block_type,
                b.sort_order,
                b.props_json,
                b.content_json,
                b.plain_text,
                now
            ])?;
        }
    }

    let new_version = page.version + 1;
    tx.execute(
        "UPDATE pages SET version = ?1, updated_at = ?2 WHERE id = ?3",
        params![new_version, now, &page.id],
    )?;
    reindex_page_fts(&tx, &page.id)?;
    tx.commit()?;

    Ok(RollbackResult {
        page_id: page.id,
        restored_from_snapshot_id: snapshot_id.to_string(),
        backup_snapshot_id: backup.id,
        new_version,
        block_count: ordered.len(),
    })
}
