use std::collections::HashSet;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use notebook_core::models::{
    BlockUpsertInput, CreateGroupInput, CreatePageInput, GcOptions, Page, SavePageBlocksInput,
    SavePageBlocksResult, SearchMatchLocation, SearchOptions, SnapshotSource, TrashItemKind,
};
use notebook_core::repo::assets::{gc_orphan_assets, get_asset, put_asset};
use notebook_core::repo::snapshots::{create_snapshot, rollback_snapshot};
use notebook_core::repo::trash::{soft_delete_group, soft_delete_page};
use notebook_core::repo::extract_sha256_hashes;
use notebook_core::{AppConfig, NotebookStore};
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::json;
use tempfile::tempdir;

fn make_block(id: &str, text: &str) -> BlockUpsertInput {
    BlockUpsertInput {
        id: Some(id.to_string()),
        parent_block_id: None,
        block_type: "paragraph".to_string(),
        sort_order: 1.0,
        props_json: "{}".to_string(),
        content_json: json!([{ "type": "text", "text": text }]).to_string(),
        plain_text: Some(text.to_string()),
    }
}

fn make_props_block(id: &str, block_type: &str, props: serde_json::Value, text: &str) -> BlockUpsertInput {
    BlockUpsertInput {
        id: Some(id.to_string()),
        parent_block_id: None,
        block_type: block_type.to_string(),
        sort_order: 1.0,
        props_json: props.to_string(),
        content_json: "[]".to_string(),
        plain_text: Some(text.to_string()),
    }
}

fn new_group(store: &mut NotebookStore, name: &str) -> String {
    store
        .create_group(CreateGroupInput {
            name: name.to_string(),
            sort_order: None,
        })
        .unwrap()
        .id
}

fn new_page(store: &mut NotebookStore, group_id: &str, name: &str, parent: Option<&str>) -> Page {
    store
        .create_page(CreatePageInput {
            name: name.to_string(),
            group_id: group_id.to_string(),
            parent_id: parent.map(str::to_string),
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap()
}

#[allow(clippy::too_many_arguments)]
fn save(
    store: &mut NotebookStore,
    page_id: &str,
    expected_version: i64,
    blocks: Vec<BlockUpsertInput>,
    source: SnapshotSource,
    force_snapshot: Option<bool>,
    now: Option<i64>,
) -> SavePageBlocksResult {
    let input = SavePageBlocksInput {
        page_id: page_id.to_string(),
        expected_version,
        blocks,
        source,
        snapshot_note: None,
        force_snapshot,
    };
    match now {
        Some(ts) => store.save_page_blocks_at(input, ts).unwrap(),
        None => store.save_page_blocks(input).unwrap(),
    }
}

#[test]
fn extract_sha256_hashes_accepts_upper_and_mixed_hex_and_normalizes_to_lowercase() {
    let lower = "abcdef0123456789".repeat(4);
    assert_eq!(lower.len(), 64);
    let upper = lower.to_uppercase();
    let mixed: String = lower
        .chars()
        .enumerate()
        .map(|(i, c)| if i % 3 == 0 { c.to_ascii_uppercase() } else { c })
        .collect();

    let mut found = HashSet::new();
    let text = format!(
        "asset={upper}; preview={mixed}; too_long={lower}0; too_short=abc123; unicode=İ{}",
        "A".repeat(64)
    );
    extract_sha256_hashes(&text, &mut found);

    assert!(
        found.contains(&lower),
        "uppercase and mixed-case hashes must normalize to lowercase"
    );
    let all_upper = "a".repeat(64);
    assert_eq!(found.len(), 2, "64-char run after non-hex İ is found; 65-char run is ignored");
    assert!(found.contains(&all_upper), "all-uppercase A hash normalizes to lowercase");
    assert!(!found.iter().any(|h| h.len() != 64));
}

#[test]
fn gc_recognizes_uppercase_block_and_snapshot_references_and_export_keeps_asset() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "assets");
    let p = new_page(&mut store, &g, "upper refs", None);

    let asset_a = store.put_asset(b"UPPERCASE-ASSET-A", "image/png", Some("a.png")).unwrap();
    let upper_a = asset_a.hash.to_uppercase();
    let _r1 = save(
        &mut store,
        &p.id,
        p.version,
        vec![make_props_block(
            "bk_upper_a",
            "image",
            json!({ "assetHash": upper_a }),
            "",
        )],
        SnapshotSource::Manual,
        Some(false),
        None,
    );

    // Active block references the asset using uppercase hex; GC must keep it.
    let gc = store
        .gc_orphan_assets(GcOptions {
            keep_snapshot_refs: false,
            run_vacuum: false,
        })
        .unwrap();
    assert_eq!(gc.deleted_assets, 0);
    assert!(store.get_asset(&asset_a.hash).is_ok());

    // Full .nb export collects assets by extracted (normalized) hash.
    let dir = tempdir().unwrap();
    let export_path = dir.path().join("uppercase-export.nb");
    let exported = store.export_full_notebook(&export_path).unwrap();
    assert_eq!(exported.asset_count, 1);
    let exported_store = NotebookStore::open_file(&export_path, None).unwrap();
    assert_eq!(exported_store.get_asset(&asset_a.hash).unwrap().data, b"UPPERCASE-ASSET-A");

    // Snapshot-only reference (also uppercase in props_json) is preserved when requested.
    let p2 = new_page(&mut store, &g, "snapshot upper ref", None);
    let asset_b = store.put_asset(b"SNAPSHOT-ONLY-UPPER-B", "image/png", None).unwrap();
    let asset_orphan = store.put_asset(b"ORPHAN-C", "image/png", None).unwrap();
    let s1 = save(
        &mut store,
        &p2.id,
        p2.version,
        vec![make_props_block(
            "bk_upper_b",
            "image",
            json!({ "assetHash": asset_b.hash.to_uppercase() }),
            "",
        )],
        SnapshotSource::Manual,
        Some(false),
        None,
    );
    // CLI write snapshots the previous blocks (containing uppercase B), then removes B.
    let _ = save(
        &mut store,
        &p2.id,
        s1.new_version,
        vec![make_block("bk_plain", "after removal")],
        SnapshotSource::Cli,
        None,
        None,
    );
    let gc_keep_snap = store
        .gc_orphan_assets(GcOptions {
            keep_snapshot_refs: true,
            run_vacuum: false,
        })
        .unwrap();
    assert_eq!(gc_keep_snap.deleted_assets, 1);
    assert!(store.get_asset(&asset_b.hash).is_ok(), "uppercase snapshot ref must be preserved");
    assert!(store.get_asset(&asset_orphan.hash).is_err());

    let gc_drop_snap = store
        .gc_orphan_assets(GcOptions {
            keep_snapshot_refs: false,
            run_vacuum: false,
        })
        .unwrap();
    assert_eq!(gc_drop_snap.deleted_assets, 1);
    assert!(store.get_asset(&asset_b.hash).is_err());
}

#[test]
fn gc_begin_immediate_waits_for_inflight_writer_before_scanning_references() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("gc-race.nb");
    let mut store = NotebookStore::open_file(&db_path, None).unwrap();
    let g = new_group(&mut store, "race");
    let p = new_page(&mut store, &g, "race page", None);
    let asset = store.put_asset(b"RACE-ASSET-BYTES", "image/png", None).unwrap();
    let page_id = p.id.clone();
    drop(store);

    let mut conn_gc = Connection::open(&db_path).unwrap();
    conn_gc.execute_batch("PRAGMA busy_timeout = 5000;").unwrap();

    let mut conn_writer = Connection::open(&db_path).unwrap();
    conn_writer.execute_batch("PRAGMA busy_timeout = 5000;").unwrap();

    // Writer begins an IMMEDIATE transaction and inserts a reference (uppercase) but does not
    // commit yet. GC must wait for this writer at BEGIN IMMEDIATE *before* scanning so the
    // committed reference is visible. The old scan-then-delete pattern saw no reference,
    // then waited for the writer only at delete time and removed the now-referenced asset.
    let tx = conn_writer.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
    tx.execute(
        "INSERT INTO blocks (id, page_id, parent_block_id, type, sort_order, props_json, content_json, plain_text, updated_at)
         VALUES (?1, ?2, NULL, 'image', 1.0, ?3, '[]', '', ?4)",
        params![
            "bk_race_ref",
            &page_id,
            json!({ "assetHash": asset.hash.to_uppercase() }).to_string(),
            12345_i64
        ],
    )
    .unwrap();

    let (started_tx, started_rx) = mpsc::channel();
    let handle = thread::spawn(move || {
        started_tx.send(()).unwrap();
        gc_orphan_assets(
            &mut conn_gc,
            GcOptions {
                keep_snapshot_refs: true,
                run_vacuum: false,
            },
        )
    });
    started_rx.recv().unwrap();
    // Give GC time to reach BEGIN IMMEDIATE and block on the writer's RESERVED lock.
    thread::sleep(Duration::from_millis(400));
    tx.commit().unwrap();

    let result = handle.join().unwrap().unwrap();
    assert_eq!(
        result.deleted_assets, 0,
        "GC must observe the reference committed while it was waiting to start"
    );
    let remaining: i64 = conn_writer
        .query_row(
            "SELECT COUNT(*) FROM asset_blobs WHERE hash = ?1",
            [&asset.hash],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 1);
}

#[test]
fn rollback_backup_survives_prune_even_when_backdated_and_cap_is_one() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "snapshots");
    let p = new_page(&mut store, &g, "snapshot page", None);

    let r1 = save(
        &mut store,
        &p.id,
        p.version,
        vec![make_block("bk_1", "version one")],
        SnapshotSource::Manual,
        Some(false),
        None,
    );
    let base = create_snapshot(
        store.db_mut().conn_mut(),
        &p.id,
        SnapshotSource::Cli,
        Some("base v1"),
        5,
        Some(1_000),
    )
    .unwrap();
    let _r2 = save(
        &mut store,
        &p.id,
        r1.new_version,
        vec![make_block("bk_1", "version two")],
        SnapshotSource::Manual,
        Some(false),
        None,
    );

    // Rollback timestamp deliberately predates the existing snapshot; with max_keep = 1 a
    // timestamp-ordered prune would immediately delete the newly inserted backup snapshot.
    let rb = rollback_snapshot(
        store.db_mut().conn_mut(),
        &p.id,
        &base.id,
        1,
        Some(500),
    )
    .unwrap();
    assert_eq!(rb.block_count, 1);
    assert_eq!(store.get_page_blocks(&p.id).unwrap()[0].plain_text, "version one");

    let listed = store.list_snapshots(&p.id).unwrap();
    assert_eq!(listed.len(), 1, "max_keep >= 1 and the newest/protected backup is retained");
    assert_eq!(listed[0].id, rb.backup_snapshot_id);

    let backup = store.get_snapshot_detail(&rb.backup_snapshot_id).unwrap();
    assert_eq!(backup.meta.id, rb.backup_snapshot_id);
    assert_eq!(backup.payload.blocks[0].plain_text, "version two");

    // max_snapshots_per_page = 0 is clamped to 1, and the just-created snapshot itself is
    // never pruned even when its timestamp is backdated relative to an existing snapshot.
    let newest = create_snapshot(
        store.db_mut().conn_mut(),
        &p.id,
        SnapshotSource::Manual,
        Some("backdated"),
        0,
        Some(50),
    )
    .unwrap();
    let listed = store.list_snapshots(&p.id).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, newest.id);
    assert_eq!(store.get_snapshot_detail(&newest.id).unwrap().meta.id, newest.id);
}

#[test]
fn manual_snapshot_interval_is_clamped_and_zero_disables_throttle_without_panics() {
    let mut cfg = AppConfig::default();
    cfg.advanced.manual_snapshot_interval_sec = u64::MAX;
    cfg.sanitize();
    assert_eq!(cfg.advanced.manual_snapshot_interval_sec, 31_536_000);
    cfg.advanced.manual_snapshot_interval_sec = 0;
    cfg.sanitize();
    assert_eq!(cfg.advanced.manual_snapshot_interval_sec, 0);

    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "throttle");
    let p = new_page(&mut store, &g, "throttle page", None);

    let mut zero_cfg = AppConfig::default();
    zero_cfg.advanced.manual_snapshot_interval_sec = 0;
    store.set_config_in_memory(zero_cfg);

    let t0 = 1_700_000_000_000_i64;
    let r1 = save(
        &mut store,
        &p.id,
        p.version,
        vec![make_block("bk_1", "A")],
        SnapshotSource::Manual,
        None,
        Some(t0),
    );
    assert!(r1.snapshot_created.is_none());
    let r2 = save(
        &mut store,
        &p.id,
        r1.new_version,
        vec![make_block("bk_1", "B")],
        SnapshotSource::Manual,
        None,
        Some(t0 + 1),
    );
    assert!(r2.snapshot_created.is_some());
    // With throttle disabled (0), another edit one millisecond later snapshots immediately.
    let r3 = save(
        &mut store,
        &p.id,
        r2.new_version,
        vec![make_block("bk_1", "C")],
        SnapshotSource::Manual,
        None,
        Some(t0 + 2),
    );
    assert!(r3.snapshot_created.is_some(), "interval 0 must disable manual snapshot throttling");

    // Unsanitized-looking huge value still gets clamped by set_config_in_memory; extreme
    // timestamps must saturate rather than overflow in subtraction/multiplication.
    let mut huge_cfg = AppConfig::default();
    huge_cfg.advanced.manual_snapshot_interval_sec = u64::MAX;
    store.set_config_in_memory(huge_cfg);
    assert_eq!(store.config().advanced.manual_snapshot_interval_sec, 31_536_000);

    let r4 = save(
        &mut store,
        &p.id,
        r3.new_version,
        vec![make_block("bk_1", "D")],
        SnapshotSource::Manual,
        None,
        Some(i64::MIN),
    );
    assert!(r4.snapshot_created.is_none());
    let r5 = save(
        &mut store,
        &p.id,
        r4.new_version,
        vec![make_block("bk_1", "E")],
        SnapshotSource::Manual,
        None,
        Some(i64::MAX),
    );
    assert!(r5.snapshot_created.is_some());
}

#[test]
fn search_global_fts_filters_before_limit_and_does_not_lose_other_pages() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "search-fts");
    let title_page = new_page(&mut store, &g, "needle", None);
    let content_page = new_page(&mut store, &g, "other page", None);
    assert!(title_page.id != content_page.id);

    let _ = save(
        &mut store,
        &title_page.id,
        title_page.version,
        vec![
            make_block("bk_a1", "unrelated filler one"),
            make_block("bk_a2", "unrelated filler two"),
            make_block("bk_a3", "unrelated filler three"),
        ],
        SnapshotSource::Manual,
        Some(false),
        None,
    );
    let _ = save(
        &mut store,
        &content_page.id,
        content_page.version,
        vec![make_block("bk_c1", "prefix needle suffix")],
        SnapshotSource::Manual,
        Some(false),
        None,
    );
    // Keep unrelated documents in the FTS table so BM25 term statistics are representative.
    for i in 0..12 {
        let _filler = new_page(&mut store, &g, &format!("filler page {i}"), None);
    }
    store
        .db()
        .conn()
        .execute(
            "UPDATE pages SET updated_at = 2000 WHERE id = ?1",
            [&title_page.id],
        )
        .unwrap();
    store
        .db()
        .conn()
        .execute(
            "UPDATE pages SET updated_at = 1000 WHERE id = ?1",
            [&content_page.id],
        )
        .unwrap();

    let hits = store
        .search_global("needle", SearchOptions { limit: 3, group_id: None })
        .unwrap();
    assert!(
        hits.iter().any(|h| h.page_id == title_page.id && h.matched_in == SearchMatchLocation::Title),
        "title hit for page A expected: {hits:?}"
    );
    assert!(
        hits.iter().any(|h| {
            h.page_id == content_page.id
                && h.block_id.as_deref() == Some("bk_c1")
                && h.matched_in == SearchMatchLocation::Content
        }),
        "real content hit must not be crowded out by duplicate title-like rows from page A: {hits:?}"
    );
    assert_eq!(hits.len(), 2, "no duplicate title hits for page A: {hits:?}");
}

#[test]
fn search_global_short_fallback_filters_before_limit_and_handles_unicode_case() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "search-short");
    let title_page = new_page(&mut store, &g, "矩阵方法", None);
    let content_page = new_page(&mut store, &g, "线代笔记", None);
    let unicode_page = new_page(&mut store, &g, "École", None);

    let _ = save(
        &mut store,
        &title_page.id,
        title_page.version,
        vec![
            make_block("bk_m1", "无关内容一"),
            make_block("bk_m2", "无关内容二"),
            make_block("bk_m3", "无关内容三"),
        ],
        SnapshotSource::Manual,
        Some(false),
        None,
    );
    let _ = save(
        &mut store,
        &content_page.id,
        content_page.version,
        vec![make_block("bk_m4", "这里讲矩阵乘法与逆矩阵")],
        SnapshotSource::Manual,
        Some(false),
        None,
    );
    let _ = save(
        &mut store,
        &unicode_page.id,
        unicode_page.version,
        vec![
            make_block("bk_u1", "CafÉ au lait"),
            make_block("bk_u2", "İstanbul gezi notu"),
            make_block("bk_u3", "中文😀 emoji block"),
        ],
        SnapshotSource::Manual,
        Some(false),
        None,
    );

    // Short (2-char) fallback: page A's title repeats on every block row, but those invalid
    // duplicate rows must be filtered before limit=3 or they crowd out page C's content hit.
    let short_hits = store
        .search_global("矩阵", SearchOptions { limit: 3, group_id: None })
        .unwrap();
    assert!(
        short_hits.iter().any(|h| h.page_id == title_page.id && h.matched_in == SearchMatchLocation::Title),
        "title hit expected: {short_hits:?}"
    );
    assert!(
        short_hits.iter().any(|h| {
            h.page_id == content_page.id
                && h.block_id.as_deref() == Some("bk_m4")
                && h.matched_in == SearchMatchLocation::Content
        }),
        "short-query content hit must survive limit after dedup: {short_hits:?}"
    );
    assert_eq!(short_hits.len(), 2, "title rows repeated per block must not duplicate hits: {short_hits:?}");

    // Unicode case-insensitive short queries: É/é and İ (lowercase expands to i + U+0307).
    let e_hits = store
        .search_global("é", SearchOptions::default())
        .unwrap();
    assert!(e_hits.iter().any(|h| h.page_id == unicode_page.id && h.matched_in == SearchMatchLocation::Title));
    assert!(e_hits.iter().any(|h| h.page_id == unicode_page.id && h.block_id.as_deref() == Some("bk_u1")));
    assert!(e_hits.iter().all(|h| h.page_id == unicode_page.id), "unrelated pages expected: {e_hits:?}");

    let dotted_i_hits = store
        .search_global("İ", SearchOptions::default())
        .unwrap();
    assert!(dotted_i_hits.iter().any(|h| h.block_id.as_deref() == Some("bk_u2")), "{dotted_i_hits:?}");

    let upper_e_hits = store
        .search_global("É", SearchOptions::default())
        .unwrap();
    assert!(upper_e_hits.iter().any(|h| h.block_id.as_deref() == Some("bk_u1")));

    let emoji_hits = store
        .search_global("😀", SearchOptions::default())
        .unwrap();
    assert!(emoji_hits.iter().any(|h| h.block_id.as_deref() == Some("bk_u3")), "{emoji_hits:?}");

    // Longer Unicode terms go through the trigram FTS branch and must also fold case.
    let fts_title = store
        .search_global("ÉCOLE", SearchOptions::default())
        .unwrap();
    assert!(
        fts_title.iter().any(|h| h.page_id == unicode_page.id && h.matched_in == SearchMatchLocation::Title),
        "{fts_title:?}"
    );
    let fts_content = store
        .search_global("CAFÉ", SearchOptions::default())
        .unwrap();
    assert!(
        fts_content.iter().any(|h| h.block_id.as_deref() == Some("bk_u1")),
        "{fts_content:?}"
    );
}

#[test]
fn search_in_page_handles_expanding_lowercase_and_original_char_offsets() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "in-page");
    let p = new_page(&mut store, &g, "unicode", None);
    let text = "İstanbul xİy 😀 中文 CAFÉ café É";
    let _ = save(
        &mut store,
        &p.id,
        p.version,
        vec![make_block("bk_unicode", text)],
        SnapshotSource::Manual,
        Some(false),
        None,
    );

    // 'İ'.to_lowercase() expands to two chars; offsets stay in original char indices.
    let dotted = store.search_in_page(&p.id, "İ", false).unwrap();
    assert_eq!(dotted.total_matches, 2, "{dotted:?}");
    assert_eq!(
        (dotted.matches[0].char_start, dotted.matches[0].char_end),
        (0, 1)
    );
    assert_eq!(
        (dotted.matches[1].char_start, dotted.matches[1].char_end),
        (10, 11)
    );
    assert_eq!(dotted.matches[0].match_index_in_block, 0);
    assert_eq!(dotted.matches[1].match_index_in_block, 1);
    assert!(dotted.matches[0].snippet.contains("İstanbul"));
    assert!(dotted.matches[1].snippet.contains("xİy"));

    // Query in decomposed lowercase form finds the same expanded uppercase chars.
    let decomposed = store.search_in_page(&p.id, "i̇", false).unwrap();
    assert_eq!(decomposed.total_matches, 2);
    assert_eq!(decomposed.matches[0].char_start, 0);
    assert_eq!(decomposed.matches[1].char_start, 10);

    // Mixed-case ASCII letters around the expansion: char offsets refer to original text.
    let istanbul = store.search_in_page(&p.id, "İSTANBUL", false).unwrap();
    assert_eq!(istanbul.total_matches, 1);
    assert_eq!((istanbul.matches[0].char_start, istanbul.matches[0].char_end), (0, 8));

    let xiy = store.search_in_page(&p.id, "xİy", false).unwrap();
    assert_eq!(xiy.total_matches, 1);
    assert_eq!((xiy.matches[0].char_start, xiy.matches[0].char_end), (9, 12));

    // É / é case folding.
    let cafe = store.search_in_page(&p.id, "café", false).unwrap();
    assert_eq!(cafe.total_matches, 2, "{cafe:?}");
    assert_eq!((cafe.matches[0].char_start, cafe.matches[0].char_end), (18, 22));
    assert_eq!((cafe.matches[1].char_start, cafe.matches[1].char_end), (23, 27));
    assert!(cafe.matches[0].snippet.contains("CAFÉ"));
    assert!(cafe.matches[1].snippet.contains("café"));

    let e_acute = store.search_in_page(&p.id, "É", false).unwrap();
    let starts: Vec<(usize, usize)> = e_acute.matches.iter().map(|m| (m.char_start, m.char_end)).collect();
    assert_eq!(starts, vec![(21, 22), (26, 27), (28, 29)]);

    // Emoji and Chinese count as single original chars (not UTF-8 bytes / UTF-16 units).
    let emoji = store.search_in_page(&p.id, "😀", false).unwrap();
    assert_eq!((emoji.matches[0].char_start, emoji.matches[0].char_end), (13, 14));
    let chinese = store.search_in_page(&p.id, "中文", false).unwrap();
    assert_eq!((chinese.matches[0].char_start, chinese.matches[0].char_end), (15, 17));
    assert!(chinese.matches[0].snippet.contains("中文"));

    // Case-sensitive mode does not fold É/İ; exact original text still matches.
    let sensitive = store.search_in_page(&p.id, "İ", true).unwrap();
    assert_eq!(sensitive.total_matches, 2);
    assert!(store.search_in_page(&p.id, "i̇", true).unwrap().total_matches == 0);
    assert!(store.search_in_page(&p.id, "café", true).unwrap().total_matches == 1);
}

#[test]
fn restore_page_from_trashed_group_restores_group_batch_and_keeps_parent_link() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "group-batch");
    let parent = new_page(&mut store, &g, "parent", None);
    let child = new_page(&mut store, &g, "child", Some(&parent.id));
    let sibling = new_page(&mut store, &g, "sibling", None);
    let _ = save(
        &mut store,
        &sibling.id,
        sibling.version,
        vec![make_block("bk_sib", "groupbatchneedle sibling")],
        SnapshotSource::Manual,
        Some(false),
        None,
    );
    let _ = save(
        &mut store,
        &child.id,
        child.version,
        vec![make_block("bk_child", "groupbatchneedle child")],
        SnapshotSource::Manual,
        Some(false),
        None,
    );

    let day0 = 1_700_000_000_000_i64;
    let del = soft_delete_group(store.db_mut().conn_mut(), &g, Some(day0)).unwrap();
    assert_eq!(del.affected_groups, 1);
    assert_eq!(del.affected_pages, 3);
    let trash = store.list_trash().unwrap();
    assert_eq!(trash.len(), 1);
    assert_eq!(trash[0].kind, TrashItemKind::Group);
    assert_eq!(trash[0].child_page_count, 3);

    // Restoring a non-root page inside the trashed group must bring the whole group batch back,
    // not leave siblings in trash, and keep the page under its restored parent.
    let restored_child = store.restore_page(&child.id).unwrap();
    assert!(restored_child.deleted_at.is_none());
    assert_eq!(restored_child.parent_id.as_deref(), Some(parent.id.as_str()));
    assert!(store.list_trash().unwrap().is_empty(), "whole group batch must leave trash");
    assert_eq!(store.list_pages(false).unwrap().len(), 3);
    let groups = store.list_groups(true).unwrap();
    assert_eq!(groups.len(), 1);
    assert!(groups[0].deleted_at.is_none());
    let rows: i64 = store
        .db()
        .conn()
        .query_row("SELECT COUNT(*) FROM pages WHERE deleted_at IS NULL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rows, 3);

    // Restored pages are re-indexed for search.
    let hits = store
        .search_global("groupbatchneedle", SearchOptions::default())
        .unwrap();
    let hit_pages: HashSet<String> = hits.into_iter().map(|h| h.page_id).collect();
    assert!(hit_pages.contains(&sibling.id));
    assert!(hit_pages.contains(&child.id));
}

#[test]
fn restore_page_preserves_own_batch_when_group_was_deleted_later_and_detaches_if_parent_stays_trashed() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "mixed-batch");
    let root = new_page(&mut store, &g, "root", None);
    let p = new_page(&mut store, &g, "p", Some(&root.id));
    let c = new_page(&mut store, &g, "c", Some(&p.id));
    let s = new_page(&mut store, &g, "s", Some(&root.id));
    for (page, id, text) in [
        (&p, "bk_p", "mixedneedle p"),
        (&c, "bk_c", "mixedneedle c"),
        (&s, "bk_s", "mixedneedle s"),
    ] {
        let _ = save(
            &mut store,
            &page.id,
            page.version,
            vec![make_block(id, text)],
            SnapshotSource::Manual,
            Some(false),
            None,
        );
    }

    let t1 = 1_700_000_000_000_i64;
    let t2 = t1 + 10_000;
    let first = soft_delete_page(store.db_mut().conn_mut(), &p.id, Some(t1)).unwrap();
    assert_eq!(first.affected_pages, 2, "p and its descendant c");
    let second = soft_delete_group(store.db_mut().conn_mut(), &g, Some(t2)).unwrap();
    assert_eq!(second.affected_pages, 2, "root and s were still active");

    // Trash shows both the group batch and the earlier individually-deleted page batch.
    let trash = store.list_trash().unwrap();
    assert!(trash.iter().any(|t| t.kind == TrashItemKind::Group && t.id == g && t.child_page_count == 2));
    assert!(trash.iter().any(|t| t.kind == TrashItemKind::Page && t.id == p.id && t.child_page_count == 1));

    // Restoring p: group + group's t2 batch (root, s) + p's own t1 batch (p, c).
    let restored_p = store.restore_page(&p.id).unwrap();
    assert!(restored_p.deleted_at.is_none());
    assert_eq!(
        restored_p.parent_id.as_deref(),
        Some(root.id.as_str()),
        "parent restored by the group batch should keep the hierarchy intact"
    );
    assert!(store.list_trash().unwrap().is_empty());
    assert_eq!(store.list_pages(false).unwrap().len(), 4);
    let active_pages: Vec<Page> = store.list_pages(false).unwrap();
    assert!(active_pages.iter().any(|x| x.id == c.id && x.parent_id.as_deref() == Some(p.id.as_str())));
    assert!(active_pages.iter().any(|x| x.id == s.id && x.parent_id.as_deref() == Some(root.id.as_str())));

    let hits = store
        .search_global("mixedneedle", SearchOptions::default())
        .unwrap();
    let hit_pages: HashSet<String> = hits.into_iter().map(|h| h.page_id).collect();
    assert!(hit_pages.contains(&p.id) && hit_pages.contains(&c.id) && hit_pages.contains(&s.id));

    // Separate active group: restoring a child whose parent remains in trash still promotes
    // the child to a group root (preserve restore_page's own detach semantics).
    let g2 = new_group(&mut store, "active-group");
    let x = new_page(&mut store, &g2, "x", None);
    let y = new_page(&mut store, &g2, "y", Some(&x.id));
    soft_delete_page(store.db_mut().conn_mut(), &x.id, Some(t1)).unwrap();
    let restored_y = store.restore_page(&y.id).unwrap();
    assert!(restored_y.deleted_at.is_none());
    assert_eq!(restored_y.parent_id, None);
    assert!(store.get_page(&x.id).unwrap().deleted_at.is_some());
    let _ = g2;
}

#[test]
fn repo_level_gc_helper_is_reachable_for_embedded_callers() {
    // Small sanity check that the public repo::assets entry point operates on plain connections.
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_file(dir.path().join("helper.nb"), None).unwrap();
    let meta = put_asset(store.db_mut().conn_mut(), b"helper-asset", "application/octet-stream", None).unwrap();
    let conn = store.db_mut().conn_mut();
    let gc = gc_orphan_assets(
        conn,
        GcOptions {
            keep_snapshot_refs: true,
            run_vacuum: false,
        },
    )
    .unwrap();
    assert_eq!(gc.deleted_assets, 1);
    assert!(get_asset(conn, &meta.hash).is_err());
}

#[test]
fn reopen_existing_nb_does_not_bump_data_version_and_rejects_foreign_sqlite() {
    let dir = tempdir().unwrap();
    let nb_path = dir.path().join("stable.nb");
    {
        let mut store = NotebookStore::open_file(&nb_path, None).unwrap();
        let g = new_group(&mut store, "G");
        new_page(&mut store, &g, "P", None);
    }

    let watcher = NotebookStore::open_file(&nb_path, None).unwrap();
    let v_before = watcher.db().data_version().unwrap();
    let second = NotebookStore::open_file(&nb_path, None).unwrap();
    let v_after = watcher.db().data_version().unwrap();
    assert_eq!(v_before, v_after, "reopening an up-to-date .nb must not run a write tx");
    drop(second);

    let foreign = dir.path().join("foreign.sqlite");
    {
        let conn = rusqlite::Connection::open(&foreign).unwrap();
        conn.execute("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)", [])
            .unwrap();
    }
    let err = NotebookStore::open_file(&foreign, None).err().unwrap();
    assert!(matches!(err, notebook_core::CoreError::Validation(_)));
}

#[test]
fn extract_plain_text_preserves_inline_word_and_search_handles_nul_and_sigma() {
    let content = r#"[{"type":"text","text":"bo"},{"type":"text","text":"ld","marks":[{"type":"bold"}]},{"type":"subpageLink","attrs":{"target_page_name":"AlphaChild"}}]"#;
    let plain = notebook_core::extract_plain_text("paragraph", "{}", content);
    assert!(plain.contains("bold"), "expected inline text concatenation: {plain}");
    assert!(plain.contains("AlphaChild"), "expected subpage link name: {plain}");

    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "Tech/Ops");
    let p = new_page(&mut store, &g, "CI/CD", None);
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: p.version,
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: None,
            blocks: vec![BlockUpsertInput {
                id: Some("bk_sigma".into()),
                parent_block_id: None,
                block_type: "paragraph".into(),
                sort_order: 1000.0,
                props_json: "{}".into(),
                content_json: serde_json::json!([{"type":"text","text":"prefix lots of padding words before the actual end term λόγος and Σ"}]).to_string(),
                plain_text: None,
            }],
        })
        .unwrap();

    // Slash in page/group name resolves via name and Group/Name.
    assert_eq!(store.resolve_page("CI/CD").unwrap().id, p.id);
    assert_eq!(store.resolve_page("Tech/Ops/CI/CD").unwrap().id, p.id);

    // NUL byte doesn't error FTS5.
    let nul_hits = store.search_global("padded\0term", SearchOptions::default()).unwrap();
    assert!(nul_hits.is_empty());

    // Multi-term query with Greek final sigma matches normal/capital sigma.
    let hits = store.search_global("CI/CD Σ", SearchOptions::default()).unwrap();
    assert!(hits.iter().any(|h| h.page_id == p.id));

    // Greek final sigma matches normal/capital sigma in search_in_page.
    let in_page = store.search_in_page(&p.id, "λόγοσ", false).unwrap();
    assert_eq!(in_page.total_matches, 1);
}

#[test]
fn rollback_protects_oldest_target_and_sort_only_update_keeps_plain_text() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = new_group(&mut store, "G");
    let p = new_page(&mut store, &g, "P", None);
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: 1,
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: None,
            blocks: vec![BlockUpsertInput {
                id: Some("bk_orig".into()),
                parent_block_id: None,
                block_type: "paragraph".into(),
                sort_order: 1000.0,
                props_json: "{}".into(),
                content_json: r#"[{"type":"text","text":"v1"}]"#.into(),
                plain_text: Some("custom_searchable_alias".into()),
            }],
        })
        .unwrap();
    let snap1 = store
        .create_snapshot(&p.id, SnapshotSource::Manual, None)
        .unwrap();
    let snap2 = store
        .create_snapshot(&p.id, SnapshotSource::Manual, None)
        .unwrap();

    // Roll back to oldest snapshot with max_keep = 2: both backup and snap1 survive.
    let mut cfg = store.config().clone();
    cfg.advanced.snapshot_max_per_page = 2;
    store.set_config_in_memory(cfg);
    let rb = store.rollback_snapshot(&p.id, &snap1.id).unwrap();
    let snaps = store.list_snapshots(&p.id).unwrap();
    let snap_ids: HashSet<String> = snaps.into_iter().map(|s| s.id).collect();
    assert!(snap_ids.contains(&rb.backup_snapshot_id));
    assert!(snap_ids.contains(&snap1.id));
    let _ = snap2;

    // Sort-only update preserves custom plain_text.
    let mut blocks = store.get_page_blocks(&p.id).unwrap();
    let ver = store.get_page(&p.id).unwrap().version;
    let res = store
        .update_block(notebook_core::UpdateBlockInput {
            page_id: p.id.clone(),
            block_id: blocks.remove(0).id,
            expected_version: ver,
            block_type: None,
            sort_order: Some(2000.0),
            props_json: None,
            content_json: None,
            plain_text: None,
            source: SnapshotSource::Manual,
            snapshot_note: None,
        })
        .unwrap();
    assert_eq!(res.block.unwrap().plain_text, "custom_searchable_alias");

    // Sort midpoint overflow & NaN config sanitize check.
    let mid = notebook_core::id::midpoint_sort_order(Some(f64::MAX * 0.75), Some(f64::MAX));
    assert!(mid.is_finite());
    let mut bad_cfg = AppConfig::default();
    bad_cfg.appearance.math_scale = f64::NAN;
    bad_cfg.advanced.html_default_aspect_ratio = "invalid".into();
    bad_cfg.sanitize();
    assert!(bad_cfg.appearance.math_scale.is_finite());
    assert_eq!(bad_cfg.advanced.html_default_aspect_ratio, "16:9");
}
