use std::fs;

use notebook_core::config::{
    normalize_hex_color, AppConfig, CaretBlinkStyle, LineHeightDensity, ThemeMode,
};
use notebook_core::html_template::{
    generate_responsive_html_template, HtmlHeightMode, HtmlTemplateRequest, HtmlWidthMode,
};
use notebook_core::models::{
    BlockUpsertInput, CreateGroupInput, CreatePageInput, GcOptions, InsertBlockInput,
    MoveBlockInput, MovePageInput, SavePageBlocksInput, SearchMatchLocation, SearchOptions,
    SnapshotSource, TrashItemKind, UpdateBlockInput, UpdateGroupInput, UpdatePageInput,
};
use notebook_core::repo::trash::{soft_delete_group, soft_delete_page};
use notebook_core::{CoreError, NotebookStore, PortablePaths};
use serde_json::json;
use tempfile::tempdir;

fn make_text_block(
    id: Option<&str>,
    parent: Option<&str>,
    block_type: &str,
    sort_order: f64,
    props: serde_json::Value,
    text: &str,
) -> BlockUpsertInput {
    BlockUpsertInput {
        id: id.map(String::from),
        parent_block_id: parent.map(String::from),
        block_type: block_type.to_string(),
        sort_order,
        props_json: props.to_string(),
        content_json: json!([{ "type": "text", "text": text }]).to_string(),
        plain_text: None,
    }
}

#[test]
fn portable_paths_and_wal_checkpoint_and_data_version() {
    let dir = tempdir().unwrap();
    let paths = PortablePaths::from_base_dir(dir.path());

    assert_eq!(paths.db_file(), dir.path().join("data").join("notebook.nb"));
    assert_eq!(
        paths.config_file(),
        dir.path().join("data").join("config.json")
    );
    assert_eq!(
        paths.webview_cache_dir(),
        dir.path().join("cache").join("webview")
    );

    // Ensure exe-adjacent and custom non-AppData portable paths never resolve into Windows AppData.
    let exe_paths = PortablePaths::from_current_exe().unwrap();
    let custom_paths = PortablePaths::from_base_dir(r"F:\PortableNoteBookApp");
    for check_paths in [&exe_paths, &custom_paths] {
        for env_key in ["APPDATA", "LOCALAPPDATA"] {
            if let Ok(appdata) = std::env::var(env_key) {
                if !appdata.is_empty() {
                    assert!(!check_paths.db_file().starts_with(&appdata));
                    assert!(!check_paths.config_file().starts_with(&appdata));
                    assert!(!check_paths.webview_cache_dir().starts_with(&appdata));
                }
            }
        }
    }

    let mut store = NotebookStore::open_portable(paths.clone()).unwrap();
    assert!(paths.db_file().exists());
    assert!(paths.config_file().exists());
    assert!(paths.webview_cache_dir().exists());

    let v1 = store.data_version().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "考研笔记".into(),
            sort_order: None,
        })
        .unwrap();

    // Simulate external CLI opening the same `.nb` file concurrently and writing a page.
    {
        let mut cli_store = NotebookStore::open_file(paths.db_file(), None).unwrap();
        let _p = cli_store
            .create_page(CreatePageInput {
                name: "CLI 写入页面".into(),
                group_id: g.id.clone(),
                parent_id: None,
                sort_order: None,
                icon: None,
                full_width: None,
            })
            .unwrap();
    }

    // Desktop connection detects external write via `PRAGMA data_version`.
    let v2 = store.data_version().unwrap();
    assert_ne!(v1, v2, "PRAGMA data_version must change after external CLI commit");

    // Checkpoint & close should leave zero leftover WAL frames.
    let stats = store.checkpoint_truncate().unwrap();
    assert_eq!(stats.busy, 0);
    drop(store);

    let wal_path = dir.path().join("data").join("notebook.nb-wal");
    if wal_path.exists() {
        assert_eq!(fs::metadata(&wal_path).unwrap().len(), 0);
    }
}

#[test]
fn schema_seven_tables_strict_and_foreign_keys() {
    let store = NotebookStore::open_in_memory().unwrap();
    let conn = store.db().conn();

    // Verify all 7 logical tables exist.
    let expected = [
        "groups",
        "pages",
        "blocks",
        "asset_blobs",
        "page_snapshots",
        "search_fts",
        "app_meta",
    ];
    for tbl in expected {
        let found: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [tbl],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(found, 1, "Table '{tbl}' must exist");
    }

    // Verify foreign_keys = ON.
    let fk: i64 = conn
        .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
        .unwrap();
    assert_eq!(fk, 1);

    // Verify STRICT mode rejects wrong column types (e.g. text in INTEGER version column).
    let bad_strict = conn.execute(
        "INSERT INTO groups (id, name, sort_order, collapsed, deleted_at, created_at, updated_at)
         VALUES ('gp_bad', 'Test', 'not_a_float', 0, NULL, 1, 1)",
        [],
    );
    assert!(bad_strict.is_err(), "STRICT table must reject TEXT in REAL column");

    // Verify FK enforcement rejects orphan page insert.
    let bad_fk = conn.execute(
        "INSERT INTO pages (id, name, group_id, parent_id, sort_order, icon, pinned, full_width, version, deleted_at, created_at, updated_at)
         VALUES ('pg_bad', 'Orphan', 'gp_nonexistent', NULL, 1.0, NULL, 0, 0, 1, NULL, 1, 1)",
        [],
    );
    assert!(bad_fk.is_err(), "Foreign key constraint must reject nonexistent group_id");

    // Verify app_meta initialized.
    assert_eq!(
        store.db().get_meta("format_id").unwrap().as_deref(),
        Some("notebook_v1")
    );
    assert_eq!(
        store.db().get_meta("schema_version").unwrap().as_deref(),
        Some("1")
    );
}

#[test]
fn groups_pages_tree_and_dual_identifier_disambiguation() {
    let mut store = NotebookStore::open_in_memory().unwrap();

    let g_exam = store
        .create_group(CreateGroupInput {
            name: "考研".into(),
            sort_order: Some(1000.0),
        })
        .unwrap();
    let g_dev = store
        .create_group(CreateGroupInput {
            name: "开发".into(),
            sort_order: Some(2000.0),
        })
        .unwrap();

    let p_math = store
        .create_page(CreatePageInput {
            name: "高数".into(),
            group_id: g_exam.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: Some("📐".into()),
            full_width: Some(false),
        })
        .unwrap();
    let p_la = store
        .create_page(CreatePageInput {
            name: "线代".into(),
            group_id: g_exam.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    // Three pages all named "笔记" under different hierarchies!
    let p_math_note = store
        .create_page(CreatePageInput {
            name: "笔记".into(),
            group_id: g_exam.id.clone(),
            parent_id: Some(p_math.id.clone()),
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    let p_la_note = store
        .create_page(CreatePageInput {
            name: "笔记".into(),
            group_id: g_exam.id.clone(),
            parent_id: Some(p_la.id.clone()),
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    let p_dev_note = store
        .create_page(CreatePageInput {
            name: "笔记".into(),
            group_id: g_dev.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    // 1. Exact ID always resolves unambiguously.
    assert_eq!(store.resolve_page(&p_math_note.id).unwrap().id, p_math_note.id);
    assert_eq!(store.resolve_page(&p_la_note.id).unwrap().id, p_la_note.id);

    // 2. Unique name resolves unambiguously.
    assert_eq!(store.resolve_page("高数").unwrap().id, p_math.id);

    // 3. Duplicate name without path MUST NOT guess; returns structured candidate list.
    let err = store.resolve_page("笔记").unwrap_err();
    match &err {
        CoreError::AmbiguousPage { query, candidates } => {
            assert_eq!(query, "笔记");
            assert_eq!(candidates.len(), 3);
            let paths: Vec<&str> = candidates.iter().map(|c| c.full_path.as_str()).collect();
            assert!(paths.contains(&"考研/高数/笔记"));
            assert!(paths.contains(&"考研/线代/笔记"));
            assert!(paths.contains(&"开发/笔记"));
        }
        other => panic!("Expected AmbiguousPage, got {other:?}"),
    }
    let payload = err.to_payload();
    assert_eq!(payload.code, "AMBIGUOUS_PAGE");
    assert!(payload.details.unwrap()["candidates"].as_array().unwrap().len() == 3);

    // 4. Path disambiguation resolves cleanly (with or without group prefix).
    assert_eq!(store.resolve_page("高数/笔记").unwrap().id, p_math_note.id);
    assert_eq!(
        store.resolve_page("考研/线代/笔记").unwrap().id,
        p_la_note.id
    );
    assert_eq!(store.resolve_page("开发/笔记").unwrap().id, p_dev_note.id);

    // 5. Breadcrumbs & workspace tree.
    let crumbs = store.get_page_breadcrumbs(&p_math_note.id).unwrap();
    assert_eq!(crumbs.len(), 2);
    assert_eq!(crumbs[0].name, "高数");
    assert_eq!(crumbs[1].name, "笔记");

    let tree = store.get_workspace_tree().unwrap();
    assert_eq!(tree.groups.len(), 2);

    // Legacy v0.1.0 compatibility: rows with `pinned = 1` in SQLite still read & update cleanly,
    // while new pages keep the legacy column at DEFAULT 0.
    store
        .db()
        .conn()
        .execute("UPDATE pages SET pinned = 1 WHERE id = ?1", [&p_math.id])
        .unwrap();
    assert_eq!(store.get_page(&p_math.id).unwrap().id, p_math.id);
    let legacy_col_default: i64 = store
        .db()
        .conn()
        .query_row("SELECT pinned FROM pages WHERE id = ?1", [&p_la.id], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(legacy_col_default, 0);

    // 6. Move page cycle rejection & cross-group move cascading group_id to descendants.
    let cycle_err = store.move_page(MovePageInput {
        page_id: p_math.id.clone(),
        target_group_id: g_exam.id.clone(),
        target_parent_id: Some(p_math_note.id.clone()),
        sort_order: None,
    });
    assert!(matches!(cycle_err, Err(CoreError::Validation(_))));

    let moved = store
        .move_page(MovePageInput {
            page_id: p_math.id.clone(),
            target_group_id: g_dev.id.clone(),
            target_parent_id: None,
            sort_order: Some(500.0),
        })
        .unwrap();
    assert_eq!(moved.group_id, g_dev.id);
    // Child page also moved to g_dev!
    assert_eq!(store.get_page(&p_math_note.id).unwrap().group_id, g_dev.id);

    // 7. Update group & page metadata.
    let g_upd = store
        .update_group(
            &g_dev.id,
            UpdateGroupInput {
                collapsed: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(g_upd.collapsed);

    let p_upd = store
        .update_page(
            &p_math.id,
            UpdatePageInput {
                full_width: Some(true),
                expected_version: Some(moved.version),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(p_upd.full_width);
    assert_eq!(p_upd.version, moved.version + 1);
}

#[test]
fn blocks_lazy_loading_toc_optimistic_lock_and_single_block_crud() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "数学".into(),
            sort_order: None,
        })
        .unwrap();
    let p = store
        .create_page(CreatePageInput {
            name: "多元微积分".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    let saved = store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: p.version,
            blocks: vec![
                make_text_block(
                    Some("bk_h1_open"),
                    None,
                    "toggle_heading",
                    1000.0,
                    json!({ "level": 1, "collapsed": false }),
                    "第一章 偏导数",
                ),
                make_text_block(
                    Some("bk_child_visible"),
                    Some("bk_h1_open"),
                    "paragraph",
                    1000.0,
                    json!({}),
                    "展开章节下的可见段落",
                ),
                make_text_block(
                    Some("bk_h2_closed"),
                    None,
                    "toggle_heading",
                    2000.0,
                    json!({ "level": 2, "collapsed": true }),
                    "第二章 重积分（收起）",
                ),
                make_text_block(
                    Some("bk_hidden_math"),
                    Some("bk_h2_closed"),
                    "math_block",
                    1000.0,
                    json!({ "latex": r"\iint_D f(x,y)\,dx\,dy" }),
                    "",
                ),
                make_text_block(
                    Some("bk_hidden_h3"),
                    Some("bk_h2_closed"),
                    "toggle_heading",
                    2000.0,
                    json!({ "level": 3, "collapsed": true }),
                    "2.1 极坐标换元",
                ),
                make_text_block(
                    Some("bk_deep_leaf"),
                    Some("bk_hidden_h3"),
                    "paragraph",
                    1000.0,
                    json!({}),
                    "深层隐藏公式与雅可比行列式 r dr dtheta",
                ),
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: None,
        })
        .unwrap();

    assert_eq!(saved.new_version, 2);
    assert_eq!(saved.saved_count, 6);

    // Lazy load must NOT load children under collapsed `bk_h2_closed`,
    // while accurately reporting `has_children = true, child_count = 2`.
    let lazy = store.get_page_blocks_lazy(&p.id).unwrap();
    let lazy_ids: Vec<&str> = lazy.iter().map(|b| b.id.as_str()).collect();
    assert_eq!(lazy_ids, vec!["bk_h1_open", "bk_child_visible", "bk_h2_closed"]);
    let closed_block = lazy.iter().find(|b| b.id == "bk_h2_closed").unwrap();
    assert!(closed_block.has_children);
    assert_eq!(closed_block.child_count, 2);

    // On-demand expand loads direct children of `bk_h2_closed` (stopping at nested collapsed `bk_hidden_h3`).
    let kids = store
        .get_block_children(&p.id, "bk_h2_closed", true)
        .unwrap();
    let kid_ids: Vec<&str> = kids.iter().map(|b| b.id.as_str()).collect();
    assert_eq!(kid_ids, vec!["bk_hidden_math", "bk_hidden_h3"]);
    assert_eq!(kids[1].child_count, 1);

    // TOC extracts all headings including nested ones with ancestor chains.
    let toc = store.get_page_toc(&p.id).unwrap();
    assert_eq!(toc.len(), 3);
    assert_eq!(toc[2].block_id, "bk_hidden_h3");
    assert_eq!(toc[2].level, 3);
    assert_eq!(toc[2].ancestor_block_ids, vec!["bk_h2_closed"]);

    // Optimistic locking rejects stale version.
    let conflict = store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: 1, // stale! actual is 2
            blocks: vec![],
            source: SnapshotSource::Cli,
            snapshot_note: None,
            force_snapshot: None,
        })
        .unwrap_err();
    match conflict {
        CoreError::VersionConflict {
            expected_version,
            actual_version,
            ..
        } => {
            assert_eq!(expected_version, 1);
            assert_eq!(actual_version, 2);
        }
        other => panic!("Expected VersionConflict, got {other:?}"),
    }

    // Single-block insert, update, move (with cycle rejection), and delete.
    let ins = store
        .insert_block(InsertBlockInput {
            page_id: p.id.clone(),
            expected_version: 2,
            block: make_text_block(
                Some("bk_extra"),
                None,
                "paragraph",
                3000.0,
                json!({}),
                "临时追加块",
            ),
            source: SnapshotSource::Cli,
            snapshot_note: Some("cli insert".into()),
        })
        .unwrap();
    assert_eq!(ins.new_version, 3);
    assert!(ins.snapshot_created.is_some());

    let upd = store
        .update_block(UpdateBlockInput {
            page_id: p.id.clone(),
            block_id: "bk_extra".into(),
            expected_version: 3,
            block_type: None,
            sort_order: None,
            props_json: None,
            content_json: Some(json!([{ "type": "text", "text": "已修改块内容" }]).to_string()),
            plain_text: None,
            source: SnapshotSource::Manual,
            snapshot_note: None,
        })
        .unwrap();
    assert_eq!(upd.new_version, 4);
    assert_eq!(upd.block.unwrap().plain_text, "已修改块内容");

    // Moving parent into its own descendant must fail.
    let bad_move = store.move_block(MoveBlockInput {
        page_id: p.id.clone(),
        block_id: "bk_h2_closed".into(),
        expected_version: 4,
        new_parent_block_id: Some("bk_deep_leaf".into()),
        new_sort_order: 500.0,
        source: SnapshotSource::Manual,
        snapshot_note: None,
    });
    assert!(matches!(bad_move, Err(CoreError::Validation(_))));

    // Deleting a toggle block cascades its children.
    let del = store
        .delete_block(&p.id, "bk_hidden_h3", 4, SnapshotSource::Cli, None)
        .unwrap();
    assert_eq!(del.new_version, 5);
    let remaining = store.get_page_blocks(&p.id).unwrap();
    assert!(!remaining.iter().any(|b| b.id == "bk_hidden_h3" || b.id == "bk_deep_leaf"));
}

#[test]
fn search_global_fts5_and_in_page_penetrating_collapsed() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "高数复习".into(),
            sort_order: None,
        })
        .unwrap();
    let p = store
        .create_page(CreatePageInput {
            name: "拉格朗日中值定理".into(),
            group_id: g.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: p.version,
            blocks: vec![
                make_text_block(
                    Some("bk_t1"),
                    None,
                    "toggle_heading",
                    1000.0,
                    json!({ "level": 2, "collapsed": true }),
                    "例题与证明（折叠态）",
                ),
                make_text_block(
                    Some("bk_math1"),
                    Some("bk_t1"),
                    "math_block",
                    1000.0,
                    json!({ "latex": r"\frac{f(b)-f(a)}{b-a} = f'(\xi)" }),
                    "",
                ),
                make_text_block(
                    Some("bk_note1"),
                    Some("bk_t1"),
                    "paragraph",
                    2000.0,
                    json!({}),
                    "这里演示高数矩阵变换与拉格朗日辅助函数构造，再次出现矩阵关键词。",
                ),
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    // 1. >=3-char CJK trigram FTS5 search.
    let hits_cjk = store
        .search_global("辅助函数", SearchOptions::default())
        .unwrap();
    assert_eq!(hits_cjk.len(), 1);
    assert_eq!(hits_cjk[0].block_id.as_deref(), Some("bk_note1"));
    assert_eq!(hits_cjk[0].ancestor_block_ids, vec!["bk_t1"]);

    // 2. LaTeX symbol fragment FTS5 search (must not break on `\`, `{`, `}`, `'`).
    let hits_latex = store
        .search_global(r"\frac{f(b)", SearchOptions::default())
        .unwrap();
    assert_eq!(hits_latex.len(), 1);
    assert_eq!(hits_latex[0].block_id.as_deref(), Some("bk_math1"));

    // 3. 2-char CJK short query fallback ("矩阵").
    let hits_short = store
        .search_global("矩阵", SearchOptions::default())
        .unwrap();
    assert_eq!(hits_short.len(), 1);
    assert_eq!(hits_short[0].block_id.as_deref(), Some("bk_note1"));

    // 4. Title match.
    let hits_title = store
        .search_global("中值定理", SearchOptions::default())
        .unwrap();
    assert!(hits_title
        .iter()
        .any(|h| h.matched_in == SearchMatchLocation::Title && h.page_id == p.id));

    // 5. In-page search penetrates collapsed toggle blocks!
    let in_page = store.search_in_page(&p.id, "矩阵", false).unwrap();
    assert_eq!(in_page.total_matches, 2);
    assert!(in_page.matches.iter().all(|m| m.inside_collapsed));
    assert_eq!(in_page.matches[0].ancestor_block_ids, vec!["bk_t1"]);
    assert_eq!(in_page.matches[0].match_index_in_block, 0);
    assert_eq!(in_page.matches[1].match_index_in_block, 1);

    // 6. Soft-deleted page is excluded from global search and restored back when recovered.
    store.soft_delete_page(&p.id).unwrap();
    assert!(store
        .search_global("辅助函数", SearchOptions::default())
        .unwrap()
        .is_empty());

    store.restore_page(&p.id).unwrap();
    assert_eq!(
        store
            .search_global("辅助函数", SearchOptions::default())
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn snapshots_zstd_cli_mandatory_manual_throttle_rolling_20_and_rollback() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "笔记".into(),
            sort_order: None,
        })
        .unwrap();
    let p = store
        .create_page(CreatePageInput {
            name: "快照测试".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    let t0 = 1_700_000_000_000_i64;

    // Initial manual save on empty page -> no pre-write snapshot needed yet.
    let r1 = store
        .save_page_blocks_at(
            SavePageBlocksInput {
                page_id: p.id.clone(),
                expected_version: p.version,
                blocks: vec![make_text_block(
                    Some("bk_1"),
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    "版本 A 内容",
                )],
                source: SnapshotSource::Manual,
                snapshot_note: None,
                force_snapshot: None,
            },
            t0,
        )
        .unwrap();
    assert!(r1.snapshot_created.is_none());

    // Second manual save with substantive change -> creates first manual snapshot (capturing "版本 A").
    let r2 = store
        .save_page_blocks_at(
            SavePageBlocksInput {
                page_id: p.id.clone(),
                expected_version: r1.new_version,
                blocks: vec![make_text_block(
                    Some("bk_1"),
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    "版本 B 内容",
                )],
                source: SnapshotSource::Manual,
                snapshot_note: None,
                force_snapshot: None,
            },
            t0 + 60_000,
        )
        .unwrap();
    let snap_a = r2.snapshot_created.expect("First substantive manual edit creates snapshot");
    assert_eq!(snap_a.source, SnapshotSource::Manual);

    // Third manual save only 2 minutes later (< 10 min throttle) -> MUST be throttled (no snapshot).
    let r3 = store
        .save_page_blocks_at(
            SavePageBlocksInput {
                page_id: p.id.clone(),
                expected_version: r2.new_version,
                blocks: vec![make_text_block(
                    Some("bk_1"),
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    "版本 C 内容",
                )],
                source: SnapshotSource::Manual,
                snapshot_note: None,
                force_snapshot: None,
            },
            t0 + 180_000,
        )
        .unwrap();
    assert!(r3.snapshot_created.is_none(), "Manual edit within 10 minutes must be throttled");

    // Fourth manual save 11 minutes after snap_a -> MUST create snapshot (capturing "版本 C").
    let r4 = store
        .save_page_blocks_at(
            SavePageBlocksInput {
                page_id: p.id.clone(),
                expected_version: r3.new_version,
                blocks: vec![make_text_block(
                    Some("bk_1"),
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    "版本 D 内容",
                )],
                source: SnapshotSource::Manual,
                snapshot_note: None,
                force_snapshot: None,
            },
            t0 + 60_000 + 660_000,
        )
        .unwrap();
    assert!(r4.snapshot_created.is_some());

    // Verify zstd magic header stored in SQLite `blocks_zstd`.
    let raw_blob: Vec<u8> = store
        .db()
        .conn()
        .query_row(
            "SELECT blocks_zstd FROM page_snapshots WHERE id = ?1",
            [&snap_a.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(&raw_blob[..4], &[0x28, 0xB5, 0x2F, 0xFD], "Must be zstd compressed");

    // Roll back to `snap_a` ("版本 A 内容") and verify backup snapshot + restored content.
    let rb = store
        .rollback_snapshot_at(&p.id, &snap_a.id, t0 + 800_000)
        .unwrap();
    assert_eq!(rb.block_count, 1);
    let blocks_after_rb = store.get_page_blocks(&p.id).unwrap();
    assert_eq!(blocks_after_rb[0].plain_text, "版本 A 内容");

    // CLI writes ALWAYS create pre-write snapshots and rolling cap enforces max 20 snapshots!
    let mut ver = rb.new_version;
    for i in 0..25 {
        let res = store
            .save_page_blocks_at(
                SavePageBlocksInput {
                    page_id: p.id.clone(),
                    expected_version: ver,
                    blocks: vec![make_text_block(
                        Some("bk_1"),
                        None,
                        "paragraph",
                        1000.0,
                        json!({}),
                        &format!("CLI 批量修改 #{i}"),
                    )],
                    source: SnapshotSource::Cli,
                    snapshot_note: Some(format!("cli #{i}")),
                    force_snapshot: None,
                },
                t0 + 1_000_000 + i * 1000,
            )
            .unwrap();
        assert!(res.snapshot_created.is_some(), "CLI write must always snapshot");
        ver = res.new_version;
    }

    let snaps = store.list_snapshots(&p.id).unwrap();
    assert_eq!(snaps.len(), 20, "Rolling retention must keep exactly newest 20 snapshots");
    assert_eq!(snaps[0].note, "cli #24");
    assert_eq!(snaps[19].note, "cli #5");

    let detail = store.get_snapshot_detail(&snaps[0].id).unwrap();
    assert_eq!(detail.payload.blocks[0].plain_text, "CLI 批量修改 #23");
}

#[test]
fn assets_dedup_gc_and_vacuum() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "资源".into(),
            sort_order: None,
        })
        .unwrap();
    let p = store
        .create_page(CreatePageInput {
            name: "图片页".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    let img_a = b"PNG-BINARY-IMAGE-A-CONTENT";
    let img_b = b"PNG-BINARY-IMAGE-B-SNAPSHOT-ONLY";
    let img_c = b"PNG-BINARY-IMAGE-C-ORPHAN";

    let meta_a1 = store.put_asset(img_a, "image/png", Some("a.png")).unwrap();
    let meta_a2 = store.put_asset(img_a, "image/png", Some("a_dup.png")).unwrap();
    assert_eq!(meta_a1.hash, meta_a2.hash);
    assert!(!meta_a1.deduplicated);
    assert!(meta_a2.deduplicated);

    let meta_b = store.put_asset(img_b, "image/png", Some("b.png")).unwrap();
    let meta_c = store.put_asset(img_c, "image/png", Some("c.png")).unwrap();

    // Put both A and B into page, snapshot it, then remove B from active blocks.
    let s1 = store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: p.version,
            blocks: vec![
                make_text_block(
                    Some("bk_img_a"),
                    None,
                    "image",
                    1000.0,
                    json!({ "assetHash": meta_a1.hash, "widthPct": 80 }),
                    "",
                ),
                make_text_block(
                    Some("bk_img_b"),
                    None,
                    "image",
                    2000.0,
                    json!({ "assetHash": meta_b.hash }),
                    "",
                ),
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    // Remove B with CLI write (automatically snapshots state containing B!).
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: s1.new_version,
            blocks: vec![make_text_block(
                Some("bk_img_a"),
                None,
                "image",
                1000.0,
                json!({ "assetHash": meta_a1.hash, "widthPct": 80 }),
                "",
            )],
            source: SnapshotSource::Cli,
            snapshot_note: None,
            force_snapshot: None,
        })
        .unwrap();

    // GC keeping snapshot refs deletes ONLY C.
    let gc1 = store
        .gc_orphan_assets(GcOptions {
            keep_snapshot_refs: true,
            run_vacuum: true,
        })
        .unwrap();
    assert_eq!(gc1.deleted_assets, 1);
    assert_eq!(gc1.reclaimed_bytes, img_c.len() as i64);
    assert!(gc1.vacuumed);
    assert!(store.get_asset(&meta_a1.hash).is_ok());
    assert!(store.get_asset(&meta_b.hash).is_ok());
    assert!(matches!(
        store.get_asset(&meta_c.hash),
        Err(CoreError::AssetNotFound { .. })
    ));

    // GC ignoring snapshot refs deletes B as well, preserving A.
    let gc2 = store
        .gc_orphan_assets(GcOptions {
            keep_snapshot_refs: false,
            run_vacuum: true,
        })
        .unwrap();
    assert_eq!(gc2.deleted_assets, 1);
    assert!(store.get_asset(&meta_a1.hash).is_ok());
    assert!(store.get_asset(&meta_b.hash).is_err());
}

#[test]
fn trash_30_day_soft_delete_restore_empty_and_expiry_purge() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "工作".into(),
            sort_order: None,
        })
        .unwrap();
    let parent = store
        .create_page(CreatePageInput {
            name: "项目总览".into(),
            group_id: g.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    let child = store
        .create_page(CreatePageInput {
            name: "子任务".into(),
            group_id: g.id.clone(),
            parent_id: Some(parent.id.clone()),
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    let asset = store
        .put_asset(b"TRASH-TEST-ASSET-BYTES", "image/png", Some("t.png"))
        .unwrap();
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: child.id.clone(),
            expected_version: child.version,
            blocks: vec![make_text_block(
                None,
                None,
                "image",
                1000.0,
                json!({ "assetHash": asset.hash }),
                "子任务图片",
            )],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    // Active pages and groups MUST NOT be permanently deleted directly (30-day trash guardrail).
    assert!(matches!(
        store.permanently_delete_page(&parent.id),
        Err(CoreError::Validation(_))
    ));
    assert!(matches!(
        store.permanently_delete_group(&g.id),
        Err(CoreError::Validation(_))
    ));

    let day0 = 1_700_000_000_000_i64;
    let del = soft_delete_page(store.db_mut().conn_mut(), &parent.id, Some(day0)).unwrap();
    assert_eq!(del.affected_pages, 2);

    // Trash shows 1 top-level entry with child_page_count = 1 and 30-day expiry.
    let trash = store.list_trash().unwrap();
    assert_eq!(trash.len(), 1);
    assert_eq!(trash[0].kind, TrashItemKind::Page);
    assert_eq!(trash[0].id, parent.id);
    assert_eq!(trash[0].child_page_count, 1);
    assert_eq!(trash[0].expires_at, day0 + 30 * 86_400_000);

    // Restore brings both parent and child back.
    store.restore_page(&parent.id).unwrap();
    assert!(store.list_trash().unwrap().is_empty());
    assert_eq!(store.list_pages(false).unwrap().len(), 2);

    // Soft-delete group & restore group.
    soft_delete_group(store.db_mut().conn_mut(), &g.id, Some(day0)).unwrap();
    let trash_g = store.list_trash().unwrap();
    assert_eq!(trash_g.len(), 1);
    assert_eq!(trash_g[0].kind, TrashItemKind::Group);
    assert_eq!(trash_g[0].child_page_count, 2);
    store.restore_group(&g.id).unwrap();
    assert_eq!(store.list_pages(false).unwrap().len(), 2);

    // Soft-delete again at day0; verify 29 days later NOT expired, 31 days later expired + GC cleans asset!
    soft_delete_page(store.db_mut().conn_mut(), &parent.id, Some(day0)).unwrap();
    let purge_early = store
        .purge_expired_trash(Some(day0 + 29 * 86_400_000))
        .unwrap();
    assert_eq!(purge_early.purged_pages, 0);

    let purge_late = store
        .purge_expired_trash(Some(day0 + 31 * 86_400_000))
        .unwrap();
    assert_eq!(purge_late.purged_pages, 2);
    assert_eq!(purge_late.gc.unwrap().deleted_assets, 1);
    assert!(store.get_asset(&asset.hash).is_err());
}

#[test]
fn export_full_and_subtree_via_vacuum_into() {
    let dir = tempdir().unwrap();
    let main_paths = PortablePaths::from_base_dir(dir.path().join("main"));
    let mut store = NotebookStore::open_portable(main_paths).unwrap();

    let g1 = store
        .create_group(CreateGroupInput {
            name: "学科".into(),
            sort_order: None,
        })
        .unwrap();
    let root_math = store
        .create_page(CreatePageInput {
            name: "高数".into(),
            group_id: g1.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    let sub_calc = store
        .create_page(CreatePageInput {
            name: "微积分".into(),
            group_id: g1.id.clone(),
            parent_id: Some(root_math.id.clone()),
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    let sub_leaf = store
        .create_page(CreatePageInput {
            name: "定积分技巧".into(),
            group_id: g1.id.clone(),
            parent_id: Some(sub_calc.id.clone()),
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    let other_page = store
        .create_page(CreatePageInput {
            name: "无关日记".into(),
            group_id: g1.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    let asset_in_sub = store
        .put_asset(b"SUBTREE-ASSET-DATA", "image/png", Some("calc.png"))
        .unwrap();
    let asset_other = store
        .put_asset(b"OTHER-ASSET-DATA", "image/png", Some("diary.png"))
        .unwrap();

    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: sub_leaf.id.clone(),
            expected_version: sub_leaf.version,
            blocks: vec![
                make_text_block(
                    None,
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    "分部积分与区间再现公式",
                ),
                make_text_block(
                    None,
                    None,
                    "image",
                    2000.0,
                    json!({ "assetHash": asset_in_sub.hash }),
                    "",
                ),
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: other_page.id.clone(),
            expected_version: other_page.version,
            blocks: vec![make_text_block(
                None,
                None,
                "image",
                1000.0,
                json!({ "assetHash": asset_other.hash }),
                "今日天气晴朗",
            )],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    // 1. Full export via VACUUM INTO.
    let full_dest = dir.path().join("exports").join("full_backup.nb");
    let full_res = store.export_full_notebook(&full_dest).unwrap();
    assert_eq!(full_res.page_count, 4);
    assert_eq!(full_res.asset_count, 2);
    assert!(full_res.file_size_bytes > 0);

    let opened_full = NotebookStore::open_file(&full_dest, None).unwrap();
    assert_eq!(opened_full.list_pages(false).unwrap().len(), 4);
    assert_eq!(opened_full.list_assets().unwrap().len(), 2);

    // 2. Subtree export using path disambiguation ("高数/微积分").
    let sub_dest = dir.path().join("exports").join("calc_subtree.nb");
    let sub_res = store.export_subtree("高数/微积分", &sub_dest).unwrap();
    assert_eq!(sub_res.page_count, 2);
    assert_eq!(sub_res.block_count, 2);
    assert_eq!(sub_res.asset_count, 1);

    let opened_sub = NotebookStore::open_file(&sub_dest, None).unwrap();
    let exported_pages = opened_sub.list_pages(false).unwrap();
    assert_eq!(exported_pages.len(), 2);
    let exp_root = opened_sub.resolve_page("微积分").unwrap();
    assert!(
        exp_root.parent_id.is_none(),
        "Exported subtree root must be detached to top level"
    );
    let exp_leaf = opened_sub.resolve_page("微积分/定积分技巧").unwrap();
    assert_eq!(exp_leaf.parent_id.as_deref(), Some(exp_root.id.as_str()));

    // Only referenced asset copied; FTS5 rebuilt and searchable immediately!
    assert!(opened_sub.get_asset(&asset_in_sub.hash).is_ok());
    assert!(opened_sub.get_asset(&asset_other.hash).is_err());
    let hits = opened_sub
        .search_global("区间再现", SearchOptions::default())
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].page_id, sub_leaf.id);
}

#[test]
fn config_read_write_sanitize_patch_and_reset() {
    let dir = tempdir().unwrap();
    let paths = PortablePaths::from_base_dir(dir.path());
    let mut store = NotebookStore::open_portable(paths.clone()).unwrap();

    let mut cfg = AppConfig::default();
    assert_eq!(cfg.appearance.theme, ThemeMode::Light);
    assert_eq!(store.config().appearance.theme, ThemeMode::Light);
    cfg.appearance.theme = ThemeMode::Dark;
    cfg.appearance.font_family = "PingFang SC".into();
    cfg.appearance.math_scale = 1.2;
    cfg.appearance.line_height_density = LineHeightDensity::Compact;
    cfg.appearance.liquid_glass_enabled = false;
    cfg.editor.smooth_caret_speed = 99.0; // out of bounds -> clamped to 10.0
    cfg.editor.smooth_caret_blink = CaretBlinkStyle::Phase;
    cfg.editor.tab_size = 7; // invalid -> sanitized to 2
    cfg.advanced.snapshot_max_per_page = 35;

    let saved = store.save_config(cfg).unwrap();
    assert!((saved.editor.smooth_caret_speed - 10.0).abs() < f64::EPSILON);
    assert_eq!(saved.editor.tab_size, 2);
    assert_eq!(saved.advanced.snapshot_max_per_page, 35);

    // Reload from disk verifies persistence and zero stray temp files after atomic overwrites.
    let reloaded = store.reload_config().unwrap();
    assert_eq!(reloaded.appearance.theme, ThemeMode::Dark);
    assert_eq!(reloaded.appearance.font_family, "PingFang SC");
    assert!(!reloaded.appearance.liquid_glass_enabled);
    let data_entries: Vec<String> = fs::read_dir(paths.data_dir())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        !data_entries.iter().any(|n| n.ends_with(".tmp")),
        "Atomic save_config must leave no .tmp files: {data_entries:?}"
    );

    // Patch nested hidden config key via dot-path.
    let patched = store
        .patch_config("advanced.trash_retention_days", json!(45))
        .unwrap();
    assert_eq!(patched.advanced.trash_retention_days, 45);
    assert!(store
        .patch_config("advanced.non_existent_key", json!(true))
        .is_err());

    // Reset restores factory defaults (including default light theme).
    let reset = store.reset_config().unwrap();
    assert_eq!(reset, AppConfig::default());
    assert_eq!(reset.appearance.theme, ThemeMode::Light);
}

#[test]
fn block_colors_config_sanitization_patch_and_reset() {
    let dir = tempdir().unwrap();
    let paths = PortablePaths::from_base_dir(dir.path());
    let mut store = NotebookStore::open_portable(paths).unwrap();

    assert_eq!(store.config().block_colors.quote_bg, "");
    assert_eq!(store.config().block_colors.code_bg, "");

    let mut cfg = store.config().clone();
    cfg.block_colors.quote_bg = " #AbC ".into();
    cfg.block_colors.code_bg = "#10B981".into();
    cfg.block_colors.math_bg = "javascript:alert(1)".into();
    cfg.block_colors.highlight_bg = "red;x:1".into();
    let saved = store.save_config(cfg).unwrap();
    assert_eq!(saved.block_colors.quote_bg, "#aabbcc");
    assert_eq!(saved.block_colors.code_bg, "#10b981");
    assert_eq!(saved.block_colors.math_bg, "");
    assert_eq!(saved.block_colors.highlight_bg, "");

    let patched = store
        .patch_config("block_colors.callout_bg", json!("#8b5cf6"))
        .unwrap();
    assert_eq!(patched.block_colors.callout_bg, "#8b5cf6");
    let reloaded = store.reload_config().unwrap();
    assert_eq!(reloaded.block_colors.callout_bg, "#8b5cf6");
    assert_eq!(reloaded.block_colors.code_bg, "#10b981");

    let reset = store.reset_config().unwrap();
    assert_eq!(reset.block_colors.callout_bg, "");
    assert_eq!(reset.block_colors.code_bg, "");
}

#[test]
fn normalize_hex_color_validates_and_expands_shorthand() {
    assert_eq!(normalize_hex_color("#2563EB"), Some("#2563eb".into()));
    assert_eq!(normalize_hex_color(" #AbC "), Some("#aabbcc".into()));
    assert_eq!(normalize_hex_color("f0a"), Some("#ff00aa".into()));
    assert_eq!(normalize_hex_color("javascript:alert(1)"), None);
    assert_eq!(normalize_hex_color("red;x:1"), None);
    assert_eq!(normalize_hex_color("#12345"), None);
}

#[test]
fn responsive_html_template_generator_all_modes_and_no_fixed_pixels() {
    for (mode, ratio, vp_pct, scope) in [
        (
            HtmlHeightMode::AspectRatio,
            Some("16:9".to_string()),
            None,
            HtmlWidthMode::ContentPct,
        ),
        (
            HtmlHeightMode::ViewportPct,
            None,
            Some(70),
            HtmlWidthMode::ViewportPct,
        ),
        (
            HtmlHeightMode::AutoHeight,
            None,
            None,
            HtmlWidthMode::ContentPct,
        ),
    ] {
        let out = generate_responsive_html_template(&HtmlTemplateRequest {
            title: Some("Fourier Demo".into()),
            width_pct: 90,
            width_mode: scope,
            height_mode: mode,
            aspect_ratio: ratio,
            viewport_height_pct: vp_pct,
            theme: Some("dark".into()),
            allow_external_cdn: false,
        })
        .unwrap();

        assert_eq!(out.width_pct, 90);
        assert_eq!(out.height_mode, mode);
        assert!(out.html.contains("NoteBook Responsive HTML Mount Template"));
        assert!(out.html.contains("Viewport Fit"));
        assert!(out.html.contains("--nb-bg"));
        assert!(out.html.contains("--nb-text"));
        assert!(out.html.contains("--nb-fg"));
        assert!(out.html.contains("var(--nb-text, var(--nb-fg))"));
        assert!(out.html.contains("@layer nb-defaults"));
        assert!(out.html.contains(r#"data-nb-theme="dark""#));
        assert!(out.html.contains("prefers-color-scheme: dark"));
        assert!(out.html.contains("nb:theme"));

        // Verify zero fixed pixel width/height rules inside <style>.
        let style_start = out.html.find("<style>").unwrap();
        let style_end = out.html.find("</style>").unwrap();
        let style_block = &out.html[style_start..style_end];
        assert!(
            !style_block.contains("width:") || !style_block.contains("px;"),
            "Style block must not hardcode fixed pixel widths/heights: {style_block}"
        );
        // Double-check specifically no `width: <num>px` or `height: <num>px`.
        for line in style_block.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with("width:")
                || trimmed.starts_with("height:")
                || trimmed.starts_with("min-width:")
                || trimmed.starts_with("max-width:")
                || trimmed.starts_with("min-height:")
                || trimmed.starts_with("max-height:")
            {
                assert!(
                    !trimmed.contains("px"),
                    "Found forbidden fixed pixel dimension rule: {trimmed}"
                );
            }
        }

        if mode == HtmlHeightMode::AutoHeight {
            assert!(out.html.contains("ResizeObserver"));
            assert!(out.html.contains("nb-html-embed-resize"));
            assert!(out.html.contains("__nbResizeBridgeInstalled"));
        }
    }

    // Invalid aspect ratio must fail validation.
    let bad = generate_responsive_html_template(&HtmlTemplateRequest {
        height_mode: HtmlHeightMode::AspectRatio,
        aspect_ratio: Some("800px".into()),
        ..Default::default()
    });
    assert!(matches!(bad, Err(CoreError::Validation(_))));
}

#[test]
fn default_workspace_batch_validation_and_empty_trash() {
    let mut store = NotebookStore::open_in_memory().unwrap();

    // First-run workspace seed is idempotent.
    let tree1 = store.ensure_default_workspace().unwrap();
    assert_eq!(tree1.groups.len(), 1);
    assert_eq!(tree1.groups[0].pages.len(), 1);
    let tree2 = store.ensure_default_workspace().unwrap();
    assert_eq!(tree2.groups.len(), 1);

    let welcome = &tree1.groups[0].pages[0].page;
    let loaded = store
        .get_page_with_blocks("欢迎使用 NoteBook", true)
        .unwrap();
    assert_eq!(loaded.page.id, welcome.id);
    assert!(loaded.lazy);
    assert_eq!(loaded.blocks.len(), 2);

    // Batch save must reject parent cycles and dangling parent_block_id.
    let cycle_err = store.save_page_blocks(SavePageBlocksInput {
        page_id: welcome.id.clone(),
        expected_version: welcome.version,
        blocks: vec![
            make_text_block(Some("a"), Some("b"), "toggle", 1.0, json!({}), "A"),
            make_text_block(Some("b"), Some("a"), "toggle", 2.0, json!({}), "B"),
        ],
        source: SnapshotSource::Manual,
        snapshot_note: None,
        force_snapshot: Some(false),
    });
    assert!(matches!(cycle_err, Err(CoreError::Validation(_))));

    let dangling_err = store.save_page_blocks(SavePageBlocksInput {
        page_id: welcome.id.clone(),
        expected_version: welcome.version,
        blocks: vec![make_text_block(
            Some("a"),
            Some("missing_parent"),
            "paragraph",
            1.0,
            json!({}),
            "A",
        )],
        source: SnapshotSource::Manual,
        snapshot_note: None,
        force_snapshot: Some(false),
    });
    assert!(matches!(dangling_err, Err(CoreError::Validation(_))));

    // Empty trash purges all trashed items and runs GC + VACUUM.
    let asset = store
        .put_asset(b"EMPTY-TRASH-ASSET", "image/png", Some("et.png"))
        .unwrap();
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: welcome.id.clone(),
            expected_version: welcome.version,
            blocks: vec![make_text_block(
                None,
                None,
                "image",
                1.0,
                json!({ "asset_hash": asset.hash }),
                "",
            )],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    store.soft_delete_page(&welcome.id).unwrap();
    let emptied = store.empty_trash(Some(true)).unwrap();
    assert_eq!(emptied.purged_pages, 1);
    assert_eq!(emptied.gc.unwrap().deleted_assets, 1);
    assert!(store.list_trash().unwrap().is_empty());
}

#[test]
fn lazy_save_preserves_unexpanded_collapsed_subtrees_and_toc_toggleable() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "高数".into(),
            sort_order: None,
        })
        .unwrap();
    let p = store
        .create_page(CreatePageInput {
            name: "反常积分".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    // Seed page with root paragraph + collapsed toggle_heading + deep nested formula & proof
    // + a `heading` using frontend `toggleable: true` property.
    let s1 = store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: p.version,
            blocks: vec![
                make_text_block(
                    Some("bk_intro"),
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    "原始引言段落",
                ),
                make_text_block(
                    Some("bk_closed_h2"),
                    None,
                    "toggle_heading",
                    2000.0,
                    json!({ "level": 2, "collapsed": true }),
                    "泊松积分与高斯积分（折叠）",
                ),
                make_text_block(
                    Some("bk_deep_math"),
                    Some("bk_closed_h2"),
                    "math_block",
                    1000.0,
                    json!({ "latex": r"\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}" }),
                    "",
                ),
                make_text_block(
                    Some("bk_nested_toggle"),
                    Some("bk_closed_h2"),
                    "toggle",
                    2000.0,
                    json!({ "collapsed": true }),
                    "极坐标推导展开",
                ),
                make_text_block(
                    Some("bk_deep_proof"),
                    Some("bk_nested_toggle"),
                    "paragraph",
                    1000.0,
                    json!({}),
                    "高斯积分极坐标证明细节：令 I^2 转为二重积分。",
                ),
                make_text_block(
                    Some("bk_toggleable_h3"),
                    None,
                    "heading",
                    3000.0,
                    json!({ "level": 3, "toggleable": true, "collapsed": false }),
                    "兼容 toggleable 标题",
                ),
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    // Verify TOC honors frontend `toggleable: true` prop on heading.
    let toc = store.get_page_toc(&p.id).unwrap();
    let h3_toc = toc
        .iter()
        .find(|t| t.block_id == "bk_toggleable_h3")
        .unwrap();
    assert!(h3_toc.is_toggle);

    // 1. Lazy load returns only root blocks (children under `bk_closed_h2` are NOT loaded).
    let lazy = store.get_page_blocks_lazy(&p.id).unwrap();
    assert_eq!(lazy.len(), 3);
    assert!(lazy.iter().any(|b| b.id == "bk_closed_h2" && b.has_children && b.child_count == 2));

    // 2. Simulate desktop editing ONLY `bk_intro` and saving the lazily-loaded list
    //    (passing `bk_closed_h2` with `collapsed: true, has_children: true` and NO children!).
    let s2 = store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: s1.new_version,
            blocks: vec![
                make_text_block(
                    Some("bk_intro"),
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    "用户修改后的引言段落",
                ),
                make_text_block(
                    Some("bk_closed_h2"),
                    None,
                    "toggle_heading",
                    2000.0,
                    json!({ "level": 2, "collapsed": true, "has_children": true }),
                    "泊松积分与高斯积分（折叠）",
                ),
                make_text_block(
                    Some("bk_toggleable_h3"),
                    None,
                    "heading",
                    3000.0,
                    json!({ "level": 3, "toggleable": true, "collapsed": false }),
                    "兼容 toggleable 标题",
                ),
            ],
            source: SnapshotSource::Cli,
            snapshot_note: Some("lazy edit save".into()),
            force_snapshot: None,
        })
        .unwrap();

    // All 6 blocks (including deep math & nested proof) MUST survive intact!
    assert_eq!(s2.saved_count, 6);
    let all_after = store.get_page_blocks(&p.id).unwrap();
    assert_eq!(all_after.len(), 6);
    assert!(all_after.iter().any(|b| b.id == "bk_deep_math" && b.plain_text.contains(r"\sqrt{\pi}")));
    assert!(all_after.iter().any(|b| b.id == "bk_deep_proof" && b.plain_text.contains("极坐标证明细节")));

    // FTS5 and in-page search STILL find the preserved deep blocks!
    let fts_hits = store
        .search_global("极坐标证明", SearchOptions::default())
        .unwrap();
    assert_eq!(fts_hits.len(), 1);
    assert_eq!(fts_hits[0].block_id.as_deref(), Some("bk_deep_proof"));
    let in_page_hits = store.search_in_page(&p.id, "二重积分", false).unwrap();
    assert_eq!(in_page_hits.total_matches, 1);
    assert!(in_page_hits.matches[0].inside_collapsed);

    // 3. Also test preserving when caller passes `collapsed: true` verbatim without `has_children` flag.
    let s3 = store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: s2.new_version,
            blocks: vec![
                make_text_block(
                    Some("bk_intro"),
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    "第二次修改引言",
                ),
                make_text_block(
                    Some("bk_closed_h2"),
                    None,
                    "toggle_heading",
                    2000.0,
                    json!({ "level": 2, "collapsed": true }),
                    "泊松积分与高斯积分（折叠）",
                ),
                make_text_block(
                    Some("bk_toggleable_h3"),
                    None,
                    "heading",
                    3000.0,
                    json!({ "level": 3, "toggleable": true, "collapsed": false }),
                    "兼容 toggleable 标题",
                ),
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();
    assert_eq!(s3.saved_count, 6);

    // 4. Expanding `bk_closed_h2` (`collapsed: false`) and saving with NO children intentionally clears children.
    let s4 = store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: s3.new_version,
            blocks: vec![
                make_text_block(
                    Some("bk_intro"),
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    "第二次修改引言",
                ),
                make_text_block(
                    Some("bk_closed_h2"),
                    None,
                    "toggle_heading",
                    2000.0,
                    json!({ "level": 2, "collapsed": false }),
                    "泊松积分与高斯积分（展开后清空）",
                ),
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();
    assert_eq!(s4.saved_count, 2);
}
