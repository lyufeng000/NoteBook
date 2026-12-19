use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};

use crate::error::{CoreError, CoreResult};
use crate::id::now_ms;
use crate::models::{AssetBlob, AssetMeta, GcOptions, GcResult};
use crate::repo::extract_sha256_hashes;

/// Compute lowercase hex SHA-256 digest of raw bytes.
pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

pub const MAX_ASSET_BYTES: usize = 64 * 1024 * 1024;

/// Store a binary asset in `asset_blobs` with content-addressed SHA-256 deduplication.
pub fn put_asset(
    conn: &mut Connection,
    data: &[u8],
    mime: &str,
    filename: Option<&str>,
) -> CoreResult<AssetMeta> {
    if data.len() > MAX_ASSET_BYTES {
        return Err(CoreError::Validation(format!(
            "Asset size {} bytes exceeds maximum allowed {} bytes",
            data.len(),
            MAX_ASSET_BYTES
        )));
    }
    let mime_trimmed = mime.trim();
    let base_mime = mime_trimmed.split(';').next().unwrap_or("").trim();
    let slash_count = base_mime.bytes().filter(|b| *b == b'/').count();
    let (m_type, m_sub) = base_mime.split_once('/').unwrap_or(("", ""));
    if mime_trimmed.is_empty()
        || mime_trimmed.chars().any(char::is_control)
        || slash_count != 1
        || m_type.is_empty()
        || m_sub.is_empty()
        || base_mime.chars().any(char::is_whitespace)
    {
        return Err(CoreError::Validation(
            "Invalid asset MIME type".into(),
        ));
    }
    let hash = sha256_hex(data);
    let now = now_ms();
    let fname = filename.unwrap_or("").trim();
    let size_bytes = data.len() as i64;

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let existing: Option<AssetMeta> = tx
        .query_row(
            "SELECT hash, mime, filename, size_bytes, created_at FROM asset_blobs WHERE hash = ?1",
            [&hash],
            |row| {
                Ok(AssetMeta {
                    hash: row.get(0)?,
                    mime: row.get(1)?,
                    filename: row.get(2)?,
                    size_bytes: row.get(3)?,
                    created_at: row.get(4)?,
                    deduplicated: true,
                })
            },
        )
        .optional()?;

    if let Some(meta) = existing {
        tx.commit()?;
        return Ok(meta);
    }

    tx.execute(
        "INSERT INTO asset_blobs (hash, mime, filename, size_bytes, data, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![hash, mime_trimmed, fname, size_bytes, data, now],
    )?;
    tx.commit()?;

    Ok(AssetMeta {
        hash,
        mime: mime_trimmed.to_string(),
        filename: fname.to_string(),
        size_bytes,
        created_at: now,
        deduplicated: false,
    })
}

/// Read full asset blob (metadata + binary payload) by SHA-256 hash.
pub fn get_asset(conn: &Connection, hash: &str) -> CoreResult<AssetBlob> {
    let normalized = hash.trim().to_lowercase();
    conn.query_row(
        "SELECT hash, mime, filename, size_bytes, data, created_at FROM asset_blobs WHERE hash = ?1",
        [&normalized],
        |row| {
            Ok(AssetBlob {
                meta: AssetMeta {
                    hash: row.get(0)?,
                    mime: row.get(1)?,
                    filename: row.get(2)?,
                    size_bytes: row.get(3)?,
                    created_at: row.get(5)?,
                    deduplicated: false,
                },
                data: row.get(4)?,
            })
        },
    )
    .optional()?
    .ok_or(CoreError::AssetNotFound { hash: normalized })
}

pub fn get_asset_meta(conn: &Connection, hash: &str) -> CoreResult<AssetMeta> {
    let normalized = hash.trim().to_lowercase();
    conn.query_row(
        "SELECT hash, mime, filename, size_bytes, created_at FROM asset_blobs WHERE hash = ?1",
        [&normalized],
        |row| {
            Ok(AssetMeta {
                hash: row.get(0)?,
                mime: row.get(1)?,
                filename: row.get(2)?,
                size_bytes: row.get(3)?,
                created_at: row.get(4)?,
                deduplicated: false,
            })
        },
    )
    .optional()?
    .ok_or(CoreError::AssetNotFound { hash: normalized })
}

pub fn list_assets(conn: &Connection) -> CoreResult<Vec<AssetMeta>> {
    let mut stmt = conn.prepare(
        "SELECT hash, mime, filename, size_bytes, created_at
         FROM asset_blobs ORDER BY created_at DESC",
    )?;
    let items = stmt
        .query_map([], |row| {
            Ok(AssetMeta {
                hash: row.get(0)?,
                mime: row.get(1)?,
                filename: row.get(2)?,
                size_bytes: row.get(3)?,
                created_at: row.get(4)?,
                deduplicated: false,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(items)
}

/// Garbage-collect unreferenced `asset_blobs` and optionally run `VACUUM` + `wal_checkpoint(TRUNCATE)`.
pub fn gc_orphan_assets(conn: &mut Connection, options: GcOptions) -> CoreResult<GcResult> {
    let empty_protected = HashSet::new();
    gc_orphan_assets_with_protection(conn, options, 0, &empty_protected, None)
}

/// Garbage-collect unreferenced `asset_blobs` while protecting:
/// - any hash in `protected_hashes` (e.g. pending in-editor uploads not yet flushed to `blocks`), and
/// - any newly created asset younger than `min_age_ms` relative to `now_override.unwrap_or_else(now_ms)`.
pub fn gc_orphan_assets_with_protection(
    conn: &mut Connection,
    options: GcOptions,
    min_age_ms: i64,
    protected_hashes: &HashSet<String>,
    now_override: Option<i64>,
) -> CoreResult<GcResult> {
    let now = now_override.unwrap_or_else(now_ms);
    let min_age_ms = min_age_ms.max(0);
    // Hold a single write transaction (BEGIN IMMEDIATE) across asset enumeration, reference
    // scanning (blocks + optional snapshots), and deletion. A concurrent writer either commits
    // its reference before our scan starts, or waits until GC has committed.
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

    let mut orphans: Vec<(String, i64)> = Vec::new();
    {
        let all_assets: Vec<(String, i64, i64)> = {
            let mut stmt = tx.prepare("SELECT hash, size_bytes, created_at FROM asset_blobs")?;
            let rows = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };

        if !all_assets.is_empty() {
            let mut referenced: HashSet<String> = protected_hashes
                .iter()
                .map(|h| h.trim().to_ascii_lowercase())
                .filter(|h| !h.is_empty())
                .collect();

            // 1. Scan all blocks (`props_json` & `content_json`) including blocks of trashed pages
            //    so pages still inside the 30-day trash keep their images intact.
            {
                let mut stmt = tx.prepare("SELECT props_json, content_json FROM blocks")?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let props: String = row.get(0)?;
                    let content: String = row.get(1)?;
                    extract_sha256_hashes(&props, &mut referenced);
                    extract_sha256_hashes(&content, &mut referenced);
                }
            }

            // 2. Scan custom icons stored on pages (`pages.icon`) for asset hash refs.
            {
                let mut stmt = tx.prepare("SELECT icon FROM pages WHERE icon IS NOT NULL")?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let icon: String = row.get(0)?;
                    extract_sha256_hashes(&icon, &mut referenced);
                }
            }

            // 3. Optionally preserve assets referenced inside zstd-compressed page snapshots.
            if options.keep_snapshot_refs {
                let mut stmt = tx.prepare("SELECT blocks_zstd FROM page_snapshots")?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let blob: Vec<u8> = row.get(0)?;
                    let decoded = zstd::decode_all(blob.as_slice()).map_err(|e| {
                        CoreError::Compression(format!(
                            "Failed to decode snapshot payload during asset GC: {e}"
                        ))
                    })?;
                    let text = String::from_utf8_lossy(&decoded);
                    extract_sha256_hashes(&text, &mut referenced);
                }
            }

            let cutoff = now.saturating_sub(min_age_ms);
            orphans = all_assets
                .into_iter()
                .filter(|(h, _, created_at)| {
                    if referenced.contains(h) {
                        return false;
                    }
                    if min_age_ms > 0 && *created_at > cutoff {
                        return false;
                    }
                    true
                })
                .map(|(h, sz, _)| (h, sz))
                .collect();

            if !orphans.is_empty() {
                let mut del_stmt = tx.prepare("DELETE FROM asset_blobs WHERE hash = ?1")?;
                for (hash, _) in &orphans {
                    del_stmt.execute([hash])?;
                }
            }
        }
    }

    tx.commit()?;

    let deleted_assets = orphans.len();
    let reclaimed_bytes: i64 = orphans.iter().map(|(_, sz)| *sz).sum();

    let vacuumed = if options.run_vacuum {
        conn.execute_batch("VACUUM;")?;
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        true
    } else {
        false
    };

    Ok(GcResult {
        deleted_assets,
        reclaimed_bytes,
        vacuumed,
    })
}
