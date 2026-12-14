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

/// Store a binary asset in `asset_blobs` with content-addressed SHA-256 deduplication.
pub fn put_asset(
    conn: &mut Connection,
    data: &[u8],
    mime: &str,
    filename: Option<&str>,
) -> CoreResult<AssetMeta> {
    let mime_trimmed = mime.trim();
    if mime_trimmed.is_empty() {
        return Err(CoreError::Validation(
            "Asset MIME type cannot be empty".into(),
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
    // Hold a single write transaction (BEGIN IMMEDIATE) across asset enumeration, reference
    // scanning (blocks + optional snapshots), and deletion. A concurrent writer either commits
    // its reference before our scan starts, or waits until GC has committed.
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

    let mut orphans: Vec<(String, i64)> = Vec::new();
    {
        let all_assets: Vec<(String, i64)> = {
            let mut stmt = tx.prepare("SELECT hash, size_bytes FROM asset_blobs")?;
            let rows = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };

        if !all_assets.is_empty() {
            let mut referenced: HashSet<String> = HashSet::new();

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

            // 2. Optionally preserve assets referenced inside zstd-compressed page snapshots.
            if options.keep_snapshot_refs {
                let mut stmt = tx.prepare("SELECT blocks_zstd FROM page_snapshots")?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let blob: Vec<u8> = row.get(0)?;
                    if let Ok(decoded) = zstd::decode_all(blob.as_slice()) {
                        let text = String::from_utf8_lossy(&decoded);
                        extract_sha256_hashes(&text, &mut referenced);
                    }
                }
            }

            orphans = all_assets
                .into_iter()
                .filter(|(h, _)| !referenced.contains(h))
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
