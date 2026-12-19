use std::fs;
use std::io::{Cursor, Write};
use std::path::Path;

use notebook_core::io::import_notion::{
    MAX_NOTION_ZIP_ENTRIES, MAX_NOTION_ZIP_ENTRY_BYTES, MAX_NOTION_ZIP_NESTED_DEPTH,
    MAX_NOTION_ZIP_TOTAL_BYTES,
};
use notebook_core::io::{MAX_LOCAL_IMPORT_FILE_BYTES, MAX_LOCAL_IMPORT_TOTAL_BYTES};
use notebook_core::models::{
    BlockUpsertInput, CreateGroupInput, CreatePageInput, SavePageBlocksInput, SnapshotSource,
};
use notebook_core::{
    CoreError, HtmlExportOptions, ImportOptions, MarkdownExportOptions, NotebookStore,
};
use serde_json::{json, Value};
use tempfile::tempdir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

fn make_block(
    id: &str,
    parent: Option<&str>,
    block_type: &str,
    sort_order: f64,
    props: Value,
    content: Value,
    plain: &str,
) -> BlockUpsertInput {
    BlockUpsertInput {
        id: Some(id.to_string()),
        parent_block_id: parent.map(str::to_string),
        block_type: block_type.to_string(),
        sort_order,
        props_json: props.to_string(),
        content_json: content.to_string(),
        plain_text: Some(plain.to_string()),
    }
}

fn build_zip(entries: &[(String, Vec<u8>)], compression: CompressionMethod) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(compression);
    for (name, data) in entries {
        writer.start_file(name.as_str(), options).unwrap();
        writer.write_all(data).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn write_test_store(path: &Path) -> (String, String) {
    let mut store = NotebookStore::open_file(path, None).unwrap();
    let group = store
        .create_group(CreateGroupInput {
            name: "Source Group".into(),
            sort_order: None,
        })
        .unwrap();
    let page = store
        .create_page(CreatePageInput {
            name: "Source Page".into(),
            group_id: group.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: Some("📘".into()),
            full_width: None,
        })
        .unwrap();
    let asset = store
        .put_asset(b"READONLY_SOURCE_ASSET", "image/png", Some("src.png"))
        .unwrap();
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: page.id.clone(),
            expected_version: page.version,
            blocks: vec![
                make_block(
                    "bk_src_text",
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    json!([{ "type": "text", "text": "Readonly source body" }]),
                    "Readonly source body",
                ),
                make_block(
                    "bk_src_img",
                    None,
                    "image",
                    2000.0,
                    json!({ "asset_hash": asset.hash, "caption": "src" }),
                    json!([]),
                    "src",
                ),
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();
    (group.id, page.id)
}

#[test]
fn notion_non_ascii_wikilinks_no_panic_and_obsidian_emoji_no_panic() {
    let mut store = NotebookStore::open_in_memory().unwrap();
    let entries = vec![
        (
            "é.md".to_string(),
            "# Cafe\n\n[[😀]]\n\nSee [Emoji](😀.md) inline.\n"
                .as_bytes()
                .to_vec(),
        ),
        (
            "😀.md".to_string(),
            "# Smile\n\nInline [[é]] link here.\n".as_bytes().to_vec(),
        ),
    ];
    let zip_bytes = build_zip(&entries, CompressionMethod::Stored);
    let dir = tempdir().unwrap();
    let zip_path = dir.path().join("emoji-notion.zip");
    fs::write(&zip_path, zip_bytes).unwrap();

    let res = store
        .import_notion(&zip_path, &ImportOptions::default())
        .unwrap();
    assert_eq!(res.imported_pages, 2);
    let pages = store.list_pages(false).unwrap();
    let smile = pages.iter().find(|p| p.name == "😀").unwrap();
    let cafe = pages.iter().find(|p| p.name == "é").unwrap();
    let smile_blocks = store.get_page_blocks(&smile.id).unwrap();
    assert!(smile_blocks.iter().any(|b| {
        b.block_type == "paragraph" && b.content_json.contains(&format!("nb-page://{}", cafe.id))
    }));
    let cafe_blocks = store.get_page_blocks(&cafe.id).unwrap();
    assert!(cafe_blocks.iter().any(|b| {
        b.block_type == "subpage_link"
            && b.props_value()
                .get("target_page_id")
                .and_then(Value::as_str)
                == Some(smile.id.as_str())
    }));
    assert!(cafe_blocks.iter().any(|b| {
        b.block_type == "paragraph" && b.content_json.contains(&format!("nb-page://{}", smile.id))
    }));

    // Obsidian vault with non-ASCII stems and wikilinks that trigger strip_md_ext.
    let vault = dir.path().join("vault");
    fs::create_dir_all(&vault).unwrap();
    fs::write(vault.join("é😀.md"), "# Café\n\n[[é😀]]\n").unwrap();
    fs::write(vault.join("😀.md"), "# Smile\n\nSee [[é😀]] inline.\n").unwrap();
    let mut obs_store = NotebookStore::open_in_memory().unwrap();
    let obs = obs_store
        .import_obsidian(&vault, &ImportOptions::default())
        .unwrap();
    assert_eq!(obs.imported_pages, 2);
    let obs_pages = obs_store.list_pages(false).unwrap();
    let note = obs_pages.iter().find(|p| p.name == "é😀").unwrap();
    let blocks = obs_store.get_page_blocks(&note.id).unwrap();
    assert!(blocks.iter().any(|b| {
        b.block_type == "subpage_link"
            && b.props_value()
                .get("target_page_id")
                .and_then(Value::as_str)
                == Some(note.id.as_str())
    }));
}

#[test]
fn notion_zip_entry_count_and_single_entry_budgets_are_enforced() {
    let dir = tempdir().unwrap();
    // Entry-count limit.
    let mut many: Vec<(String, Vec<u8>)> = Vec::with_capacity(MAX_NOTION_ZIP_ENTRIES + 1);
    many.push(("page.md".to_string(), b"# Page\n".to_vec()));
    for i in 0..MAX_NOTION_ZIP_ENTRIES {
        many.push((format!("f{i}.txt"), Vec::new()));
    }
    assert_eq!(many.len(), MAX_NOTION_ZIP_ENTRIES + 1);
    let many_zip = build_zip(&many, CompressionMethod::Stored);
    let many_path = dir.path().join("too-many.zip");
    fs::write(&many_path, many_zip).unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let err = store
        .import_notion(&many_path, &ImportOptions::default())
        .unwrap_err();
    assert!(matches!(err, CoreError::Validation(_)), "got {err:?}");
    assert!(err.to_string().contains("entry count"));
    assert!(store.list_groups(false).unwrap().is_empty());
    assert!(store.list_pages(false).unwrap().is_empty());
    drop(many);

    // Single-entry decompressed size limit (attached but unreferenced by any note).
    let oversized = vec![b'x'; (MAX_NOTION_ZIP_ENTRY_BYTES as usize) + 1];
    let single_zip = build_zip(
        &[
            ("page.md".to_string(), b"# Page\n".to_vec()),
            ("unused.bin".to_string(), oversized),
        ],
        CompressionMethod::Deflated,
    );
    let single_path = dir.path().join("too-big-entry.zip");
    fs::write(&single_path, single_zip).unwrap();
    let err = store
        .import_notion(&single_path, &ImportOptions::default())
        .unwrap_err();
    assert!(matches!(err, CoreError::Validation(_)), "got {err:?}");
    assert!(err.to_string().contains("per-entry limit") || err.to_string().contains("declares"));
    assert!(store.list_groups(false).unwrap().is_empty());
}

#[test]
fn notion_zip_total_budget_and_nested_depth_are_enforced() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    // Total decompressed budget: 5 * 54 MiB > 256 MiB. Highly compressible zeros keep the ZIP small.
    let chunk = 54 * 1024 * 1024_usize;
    assert!(chunk as u64 <= MAX_NOTION_ZIP_ENTRY_BYTES);
    assert!(5 * chunk as u64 > MAX_NOTION_ZIP_TOTAL_BYTES);
    let mut entries: Vec<(String, Vec<u8>)> = vec![("page.md".to_string(), b"# Page\n".to_vec())];
    for i in 0..5 {
        entries.push((format!("blob{i}.bin"), vec![0_u8; chunk]));
    }
    let total_zip = build_zip(&entries, CompressionMethod::Deflated);
    drop(entries);
    let total_path = dir.path().join("too-big-total.zip");
    fs::write(&total_path, total_zip).unwrap();
    let err = store
        .import_notion(&total_path, &ImportOptions::default())
        .unwrap_err();
    assert!(matches!(err, CoreError::Validation(_)), "got {err:?}");
    assert!(err.to_string().contains("decompressed total"));
    assert!(store.list_groups(false).unwrap().is_empty());

    // Nested depth: deeper than MAX_NOTION_ZIP_NESTED_DEPTH is skipped with an explicit warning.
    let mut nested = build_zip(
        &[("too_deep.md".to_string(), b"# Too Deep\n".to_vec())],
        CompressionMethod::Stored,
    );
    for _ in 0..MAX_NOTION_ZIP_NESTED_DEPTH {
        nested = build_zip(
            &[("nested.zip".to_string(), nested)],
            CompressionMethod::Stored,
        );
    }
    let root = build_zip(
        &[
            ("root.md".to_string(), b"# Root Page\n".to_vec()),
            ("part1.zip".to_string(), nested),
        ],
        CompressionMethod::Stored,
    );
    let depth_path = dir.path().join("too-deep.zip");
    fs::write(&depth_path, root).unwrap();
    let res = store
        .import_notion(&depth_path, &ImportOptions::default())
        .unwrap();
    assert_eq!(res.imported_pages, 1);
    assert!(
        res.warnings.iter().any(|w| w.contains("deeper than 3")),
        "warnings: {:?}",
        res.warnings
    );
    assert!(!store
        .list_pages(false)
        .unwrap()
        .iter()
        .any(|p| p.name == "Too Deep"));
}

#[test]
fn obsidian_directory_budget_and_preparse_failure_leave_no_partial_state() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();

    // Oversized single file (sparse) is rejected before any group/page is created.
    let single_vault = dir.path().join("single_vault");
    fs::create_dir_all(&single_vault).unwrap();
    fs::write(single_vault.join("ok.md"), "# OK\n").unwrap();
    let huge = fs::File::create(single_vault.join("huge.bin")).unwrap();
    huge.set_len(MAX_LOCAL_IMPORT_FILE_BYTES + 1).unwrap();
    drop(huge);
    let err = store
        .import_obsidian(&single_vault, &ImportOptions::default())
        .unwrap_err();
    assert!(matches!(err, CoreError::Validation(_)), "got {err:?}");
    assert!(err.to_string().contains("size limit"));
    assert!(store.list_groups(false).unwrap().is_empty());
    assert!(store.list_pages(false).unwrap().is_empty());

    // Oversized total (sparse files each under the single-file limit).
    let total_vault = dir.path().join("total_vault");
    fs::create_dir_all(&total_vault).unwrap();
    fs::write(total_vault.join("ok.md"), "# OK\n").unwrap();
    let per_file = 52 * 1024 * 1024_u64;
    let mut total = 0_u64;
    let mut idx = 0;
    while total <= MAX_LOCAL_IMPORT_TOTAL_BYTES {
        let f = fs::File::create(total_vault.join(format!("part{idx}.bin"))).unwrap();
        f.set_len(per_file).unwrap();
        total += per_file;
        idx += 1;
    }
    let err = store
        .import_obsidian(&total_vault, &ImportOptions::default())
        .unwrap_err();
    assert!(matches!(err, CoreError::Validation(_)), "got {err:?}");
    assert!(err.to_string().contains("total size limit"));
    assert!(store.list_groups(false).unwrap().is_empty());

    // Invalid UTF-8 note fails during pre-parse, before creating group/pages.
    let bad_vault = dir.path().join("bad_utf8_vault");
    fs::create_dir_all(&bad_vault).unwrap();
    fs::write(bad_vault.join("broken.md"), [0xff_u8, 0xfe, 0xfd]).unwrap();
    let opts = ImportOptions {
        group_name: Some("Should Not Exist".into()),
        ..Default::default()
    };
    let err = store.import_obsidian(&bad_vault, &opts).unwrap_err();
    assert!(matches!(err, CoreError::Validation(_)), "got {err:?}");
    assert!(store.list_groups(false).unwrap().is_empty());
    assert!(store.list_pages(false).unwrap().is_empty());
}

fn html_unescape_attr(raw: &str) -> String {
    raw.replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn export_embed_html(allow_external_cdn: bool, raw_html: &str) -> (String, String) {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let group = store
        .create_group(CreateGroupInput {
            name: "G".into(),
            sort_order: None,
        })
        .unwrap();
    let page = store
        .create_page(CreatePageInput {
            name: "Embeds".into(),
            group_id: group.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: page.id.clone(),
            expected_version: page.version,
            blocks: vec![make_block(
                "bk_embed",
                None,
                "html_embed",
                1000.0,
                json!({
                    "html_embed": {
                        "title": "Widget <unsafe> \"title\"",
                        "html": raw_html,
                        "width_mode": "content_pct",
                        "width_pct": 80,
                        "height_mode": "auto_height",
                        "allow_external_cdn": allow_external_cdn
                    }
                }),
                json!([]),
                "Widget",
            )],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();
    let out = dir.path().join("embed.html");
    store
        .export_html(
            &out,
            &HtmlExportOptions {
                root_page_identifier: Some("Embeds".into()),
                include_children: false,
                initial_theme: Some("light".into()),
                title: None,
            },
        )
        .unwrap();
    let outer = fs::read_to_string(&out).unwrap();
    let marker = "srcdoc=\"";
    let start = outer.find(marker).unwrap() + marker.len();
    let rest = &outer[start..];
    let end = rest.find('"').unwrap();
    let srcdoc = html_unescape_attr(&rest[..end]);
    (outer, srcdoc)
}

#[test]
fn export_html_embed_csp_is_first_in_real_head_with_resize_bridge_and_sandbox() {
    let raw = "<!-- decoy <head> -->\n<html lang=\"en\">\n<head>\n<title>Demo</title>\n<script>const fake = '<head>'; const close = '</body>';</script>\n</head>\n<body><div id=\"demo\">Hello</div>\n<script>document.getElementById('demo').dataset.ready = '1';</script>\n</body>\n</html>";
    let (outer, srcdoc) = export_embed_html(false, raw);

    // Outer static export still has its own runtime script, and no top-level CSP blocks it.
    let outer_head_end = outer.find("</head>").unwrap();
    assert!(!outer[..outer_head_end].contains("Content-Security-Policy"));
    assert!(!outer.contains("<meta http-equiv=\"Content-Security-Policy\""));
    assert!(outer.contains("window.__NB_INITIAL_PAGE_ID__"));
    assert!(outer.contains("id=\"nb-theme-toggle\""));
    assert!(outer.contains("sandbox=\"allow-scripts allow-forms allow-popups\""));
    assert!(!outer.contains("allow-same-origin"));

    // CSP is injected exactly once, immediately inside the real <head> before any script.
    assert_eq!(srcdoc.matches("Content-Security-Policy").count(), 1);
    assert!(srcdoc.contains("default-src 'none'"));
    assert!(srcdoc.contains("connect-src 'none'"));
    let head_marker = "<html lang=\"en\">\n<head>";
    let real_head = srcdoc.find(head_marker).unwrap() + head_marker.len();
    let csp_pos = srcdoc
        .find("<meta http-equiv=\"Content-Security-Policy\"")
        .unwrap();
    let first_script = srcdoc.find("<script").unwrap();
    assert!(csp_pos >= real_head, "CSP must be inside real head");
    assert!(
        csp_pos < first_script,
        "CSP must precede every script in the real head"
    );
    assert!(srcdoc.contains("<!-- decoy <head> -->"));
    assert!(srcdoc.contains("const fake = '<head>'; const close = '</body>';"));
    let theme_script = srcdoc.find("id=\"nb-export-theme-bridge\"").unwrap();
    let raw_head_script = srcdoc.find("const fake = '<head>'").unwrap();
    assert!(theme_script < raw_head_script);

    // Auto-height bridge is injected before the real closing body tag, after original scripts.
    let resize_pos = srcdoc.find("id=\"nb-host-resize-bridge\"").unwrap();
    let raw_script_pos = srcdoc.find("dataset.ready = '1'").unwrap();
    let real_body_close = srcdoc.rfind("</body>").unwrap();
    assert!(resize_pos > raw_script_pos);
    assert!(resize_pos < real_body_close);
    assert!(srcdoc.contains("nb-html-embed-resize"));
    assert!(srcdoc.contains("ResizeObserver"));

    // allow_external_cdn = true: no CSP in srcdoc, but bridges and sandbox remain.
    let (_outer2, srcdoc2) = export_embed_html(true, raw);
    assert!(!srcdoc2.contains("Content-Security-Policy"));
    assert!(srcdoc2.contains("id=\"nb-export-theme-bridge\""));
    assert!(srcdoc2.contains("id=\"nb-host-resize-bridge\""));

    // Fragment / document without a real head gets a generated head with CSP first.
    let fragment = "<div><script>window.__fragmentRan = true;</script></div>";
    let (_outer3, srcdoc3) = export_embed_html(false, fragment);
    let head_pos = srcdoc3.find("<head>").unwrap();
    let csp3 = srcdoc3.find("Content-Security-Policy").unwrap();
    let script3 = srcdoc3.find("<script").unwrap();
    assert!(head_pos < csp3 && csp3 < script3);
    assert!(srcdoc3.contains("window.__fragmentRan = true;"));
    assert!(srcdoc3.contains("id=\"nb-host-resize-bridge\""));

    // HTML with scripts before any head-like markup: generated head must precede the script.
    let no_head = "<html><script>var a = '<head>';</script><body><p>x</p></body></html>";
    let (_outer4, srcdoc4) = export_embed_html(false, no_head);
    let head4 = srcdoc4.find("<head>").unwrap();
    let csp4 = srcdoc4.find("Content-Security-Policy").unwrap();
    let script4 = srcdoc4.find("<script").unwrap();
    assert!(head4 < csp4 && csp4 < script4);
    assert!(srcdoc4.contains("var a = '<head>';"));
}

#[test]
fn markdown_roundtrip_nested_lists_escapes_fences_underline_embed_and_assets() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let group = store
        .create_group(CreateGroupInput {
            name: "MD".into(),
            sort_order: None,
        })
        .unwrap();
    let page = store
        .create_page(CreatePageInput {
            name: "Round Trip".into(),
            group_id: group.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    let png = b"PNG_ROUNDTRIP_ASSET_BYTES";
    let asset = store
        .put_asset(png, "image/png", Some("diagram (final) 1.png"))
        .unwrap();

    let literal = "Literal *stars* _under_ [x](y) `tick` <u>not underline</u> | pipe # hash - dash 1. dot $math$ ~tilde~ =eq= \\ back";
    let marked_inline = json!([
        { "type": "text", "text": "a``b", "marks": [{ "type": "code" }] },
        { "type": "text", "text": " / " },
        { "type": "text", "text": "`edge`", "marks": [{ "type": "code" }] },
        { "type": "text", "text": " / " },
        { "type": "text", "text": "under", "marks": [{ "type": "underline" }] },
        { "type": "text", "text": " / " },
        { "type": "text", "text": "link [1]", "marks": [{ "type": "link", "attrs": { "href": "https://example.com/a (b).html" } }] }
    ]);
    let code_text = "let s = \"```\";\n````inside\nprintln!();";
    let embed_html = "<!doctype html>\n<html><head><style>body{color:red}</style></head><body>\n<pre>```code```</pre>\n<script>const x = \"```\";</script>\n</body></html>";
    let embed_props = json!({
        "title": "Demo \"quoted\" -- widget",
        "html": embed_html,
        "width_mode": "content_pct",
        "width_pct": 77,
        "height_mode": "auto_height",
        "aspect_ratio": "16:9",
        "viewport_height_pct": 60,
        "allow_external_cdn": false,
        "lock_fixed_px": false
    });

    let nested_bullet = json!([
        {
            "type": "listItem",
            "content": [
                { "type": "paragraph", "content": [{"type":"text","text":"Parent A"}] },
                {
                    "type": "orderedList",
                    "content": [
                        {
                            "type": "listItem",
                            "content": [
                                { "type": "paragraph", "content": [{"type":"text","text":"Child 1"}] },
                                {
                                    "type": "bulletList",
                                    "content": [
                                        { "type": "listItem", "content": [{ "type": "paragraph", "content": [{"type":"text","text":"Grandchild"}] }] }
                                    ]
                                }
                            ]
                        },
                        { "type": "listItem", "content": [{ "type": "paragraph", "content": [{"type":"text","text":"Child 2"}] }] }
                    ]
                }
            ]
        },
        { "type": "listItem", "content": [{ "type": "paragraph", "content": [{"type":"text","text":"Parent B"}] }] }
    ]);
    let nested_ordered = json!([
        {
            "type": "listItem",
            "content": [
                { "type": "paragraph", "content": [{"type":"text","text":"First"}] },
                { "type": "bulletList", "content": [
                    { "type": "listItem", "content": [{ "type": "paragraph", "content": [{"type":"text","text":"Sub bullet"}] }] }
                ] }
            ]
        },
        { "type": "listItem", "content": [{ "type": "paragraph", "content": [{"type":"text","text":"Second"}] }] }
    ]);
    let table_content = json!([
        { "type": "tableRow", "content": [
            { "type": "tableHeader", "content": [{"type":"paragraph","content":[{"type":"text","text":"名称"}]}] },
            { "type": "tableHeader", "content": [{"type":"paragraph","content":[{"type":"text","text":"值 | 单元"}]}] },
            { "type": "tableHeader", "content": [{"type":"paragraph","content":[{"type":"text","text":"标记"}]}] }
        ] },
        { "type": "tableRow", "content": [
            { "type": "tableCell", "content": [{"type":"paragraph","content":[{"type":"text","text":"a | b"}]}] },
            { "type": "tableCell", "content": [{"type":"paragraph","content":[{"type":"text","text":"x|y","marks":[{"type":"code"}]}]}] },
            { "type": "tableCell", "content": [{"type":"paragraph","content":[{"type":"text","text":"<u>x</u> *lit*"}]}] }
        ] }
    ]);

    let blocks = vec![
        make_block(
            "bk_lit",
            None,
            "paragraph",
            1000.0,
            json!({}),
            json!([{"type":"text","text":literal}]),
            literal,
        ),
        make_block(
            "bk_marked",
            None,
            "paragraph",
            2000.0,
            json!({}),
            marked_inline,
            "",
        ),
        make_block(
            "bk_code",
            None,
            "code_block",
            3000.0,
            json!({"language":"rust"}),
            json!([{"type":"text","text":code_text}]),
            code_text,
        ),
        make_block(
            "bk_table",
            None,
            "table",
            4000.0,
            json!({"has_header_row":true}),
            table_content,
            "",
        ),
        make_block(
            "bk_bullet",
            None,
            "bullet_list",
            5000.0,
            json!({}),
            nested_bullet,
            "Parent A Child 1 Grandchild Child 2 Parent B",
        ),
        make_block(
            "bk_ordered",
            None,
            "ordered_list",
            6000.0,
            json!({}),
            nested_ordered,
            "First Sub bullet Second",
        ),
        make_block(
            "bk_embed",
            None,
            "html_embed",
            7000.0,
            json!({"html_embed": embed_props.clone()}),
            json!([]),
            "Demo",
        ),
        make_block(
            "bk_img",
            None,
            "image",
            8000.0,
            json!({"asset_hash": asset.hash, "caption": "图 \"引号\" *星号*"}),
            json!([]),
            "图",
        ),
    ];
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: page.id.clone(),
            expected_version: page.version,
            blocks,
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    let md_dir = dir.path().join("md_export");
    store
        .export_markdown(
            &md_dir,
            &MarkdownExportOptions {
                root_page_identifier: Some("Round Trip".into()),
                include_children: true,
                ..Default::default()
            },
        )
        .unwrap();
    let exported = fs::read_to_string(md_dir.join("Round Trip.md")).unwrap();

    assert!(
        exported.contains("- Parent A\n  1. Child 1\n     - Grandchild\n  2. Child 2\n- Parent B"),
        "md:\n{exported}"
    );
    assert!(
        exported.contains("1. First\n   - Sub bullet\n2. Second"),
        "md:\n{exported}"
    );
    assert!(exported.contains("`````rust\n"), "md:\n{exported}");
    assert!(exported.contains("````html\n"), "md:\n{exported}");
    assert!(
        exported.contains("_diagram%20%28final%29%201.png"),
        "md:\n{exported}"
    );
    assert!(
        exported.contains("![图 \"引号\" \\*星号\\*](assets/"),
        "md:\n{exported}"
    );
    assert!(
        exported.contains(
            "<!-- notebook:html_embed title=\"Demo &quot;quoted&quot; &#45;&#45; widget\""
        ),
        "md:\n{exported}"
    );

    let mut dest = NotebookStore::open_in_memory().unwrap();
    let res = dest
        .import_obsidian(&md_dir, &ImportOptions::default())
        .unwrap();
    assert_eq!(res.imported_pages, 1);
    assert_eq!(res.imported_assets, 1);
    let imported_page = dest
        .list_pages(false)
        .unwrap()
        .into_iter()
        .find(|p| p.name == "Round Trip")
        .unwrap();
    let imported = dest.get_page_blocks(&imported_page.id).unwrap();

    let lit_block = imported
        .iter()
        .find(|b| b.block_type == "paragraph" && b.content_json.contains("Literal"))
        .unwrap();
    assert_eq!(
        lit_block.content_value(),
        json!([{"type":"text","text":literal}])
    );

    let marked = imported
        .iter()
        .find(|b| b.block_type == "paragraph" && b.content_json.contains("a``b"))
        .unwrap();
    let marked_val = marked.content_value();
    let nodes = marked_val.as_array().unwrap();
    assert!(nodes.iter().any(|n| n.get("text") == Some(&json!("a``b"))
        && n.pointer("/marks/0/type") == Some(&json!("code"))));
    assert!(nodes.iter().any(|n| n.get("text") == Some(&json!("`edge`"))
        && n.pointer("/marks/0/type") == Some(&json!("code"))));
    assert!(nodes.iter().any(|n| n.get("text") == Some(&json!("under"))
        && n.pointer("/marks/0/type") == Some(&json!("underline"))));
    assert!(nodes.iter().any(|n| {
        n.get("text") == Some(&json!("link [1]"))
            && n.pointer("/marks/0/type") == Some(&json!("link"))
            && n.pointer("/marks/0/attrs/href") == Some(&json!("https://example.com/a (b).html"))
    }));

    let code = imported
        .iter()
        .find(|b| b.block_type == "code_block")
        .unwrap();
    assert_eq!(code.props_value()["language"], json!("rust"));
    assert_eq!(code.plain_text, code_text);

    let table = imported.iter().find(|b| b.block_type == "table").unwrap();
    let cells = table.content_value();
    let rows = cells.as_array().unwrap();
    assert_eq!(rows.len(), 2);
    let header = rows[0]["content"].as_array().unwrap();
    assert_eq!(
        header[1].pointer("/content/0/content/0/text"),
        Some(&json!("值 | 单元"))
    );
    let body = rows[1]["content"].as_array().unwrap();
    assert_eq!(
        body[0].pointer("/content/0/content/0/text"),
        Some(&json!("a | b"))
    );
    assert_eq!(
        body[1].pointer("/content/0/content/0/text"),
        Some(&json!("x|y"))
    );
    assert_eq!(
        body[1].pointer("/content/0/content/0/marks/0/type"),
        Some(&json!("code"))
    );
    assert_eq!(
        body[2].pointer("/content/0/content/0/text"),
        Some(&json!("<u>x</u> *lit*"))
    );
    assert!(body[2].pointer("/content/0/content/0/marks").is_none());

    let bullet = imported
        .iter()
        .find(|b| b.block_type == "bullet_list")
        .unwrap();
    let bullet_val = bullet.content_value();
    let bitems = bullet_val.as_array().unwrap();
    assert_eq!(bitems.len(), 2);
    assert_eq!(
        bitems[0].pointer("/content/0/content/0/text"),
        Some(&json!("Parent A"))
    );
    assert_eq!(
        bitems[0].pointer("/content/1/type"),
        Some(&json!("orderedList"))
    );
    let child1 = &bitems[0]["content"][1]["content"][0];
    assert_eq!(
        child1.pointer("/content/0/content/0/text"),
        Some(&json!("Child 1"))
    );
    assert_eq!(
        child1.pointer("/content/1/type"),
        Some(&json!("bulletList"))
    );
    assert_eq!(
        child1.pointer("/content/1/content/0/content/0/content/0/text"),
        Some(&json!("Grandchild"))
    );
    assert_eq!(
        bitems[0].pointer("/content/1/content/1/content/0/content/0/text"),
        Some(&json!("Child 2"))
    );
    assert_eq!(
        bitems[1].pointer("/content/0/content/0/text"),
        Some(&json!("Parent B"))
    );

    let ordered = imported
        .iter()
        .find(|b| b.block_type == "ordered_list")
        .unwrap();
    let oitems = ordered.content_value();
    assert_eq!(
        oitems.pointer("/0/content/1/type"),
        Some(&json!("bulletList"))
    );
    assert_eq!(
        oitems.pointer("/0/content/1/content/0/content/0/content/0/text"),
        Some(&json!("Sub bullet"))
    );
    assert_eq!(
        oitems.pointer("/1/content/0/content/0/text"),
        Some(&json!("Second"))
    );

    let embed = imported
        .iter()
        .find(|b| b.block_type == "html_embed")
        .unwrap();
    let restored = embed.props_value();
    assert_eq!(
        restored.pointer("/html_embed/html"),
        Some(&json!(embed_html))
    );
    assert_eq!(
        restored.pointer("/html_embed/title"),
        Some(&json!("Demo \"quoted\" -- widget"))
    );
    assert_eq!(restored.pointer("/html_embed/width_pct"), Some(&json!(77)));
    assert_eq!(
        restored.pointer("/html_embed/height_mode"),
        Some(&json!("auto_height"))
    );
    assert_eq!(
        restored.pointer("/html_embed/allow_external_cdn"),
        Some(&json!(false))
    );
    assert_eq!(
        restored.pointer("/html_embed/lock_fixed_px"),
        Some(&json!(false))
    );

    let image = imported.iter().find(|b| b.block_type == "image").unwrap();
    assert_eq!(
        image
            .props_value()
            .get("asset_hash")
            .and_then(Value::as_str),
        Some(asset.hash.as_str())
    );
    assert_eq!(
        image.props_value().get("caption").and_then(Value::as_str),
        Some("图 \"引号\" *星号*")
    );
    let blob = dest.get_asset(&asset.hash).unwrap();
    assert_eq!(blob.data, png);
}

#[test]
fn html_export_recursively_renders_nested_lists() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let group = store
        .create_group(CreateGroupInput {
            name: "L".into(),
            sort_order: None,
        })
        .unwrap();
    let page = store
        .create_page(CreatePageInput {
            name: "Lists".into(),
            group_id: group.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    let content = json!([
        { "type": "listItem", "content": [
            { "type": "paragraph", "content": [{"type":"text","text":"Parent A"}] },
            { "type": "orderedList", "content": [
                { "type": "listItem", "content": [
                    { "type": "paragraph", "content": [{"type":"text","text":"Child 1"}] },
                    { "type": "bulletList", "content": [
                        { "type": "listItem", "content": [{ "type": "paragraph", "content": [{"type":"text","text":"Grandchild"}] }] }
                    ] }
                ] },
                { "type": "listItem", "content": [{ "type": "paragraph", "content": [{"type":"text","text":"Child 2"}] }] }
            ] }
        ] },
        { "type": "listItem", "content": [{ "type": "paragraph", "content": [{"type":"text","text":"Parent B"}] }] }
    ]);
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: page.id.clone(),
            expected_version: page.version,
            blocks: vec![make_block(
                "bk_nested",
                None,
                "bullet_list",
                1000.0,
                json!({}),
                content,
                "",
            )],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();
    let out = dir.path().join("lists.html");
    store
        .export_html(
            &out,
            &HtmlExportOptions {
                root_page_identifier: Some("Lists".into()),
                include_children: false,
                initial_theme: None,
                title: None,
            },
        )
        .unwrap();
    let html = fs::read_to_string(&out).unwrap();
    assert!(html.contains("<li>Parent A<ol class=\"nb-list\"><li>Child 1<ul class=\"nb-list\"><li>Grandchild</li></ul></li><li>Child 2</li></ol></li><li>Parent B</li>"), "html: {html}");
}

#[test]
fn repo_exports_validate_before_touching_old_destination_and_replace_atomically() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let group = store
        .create_group(CreateGroupInput {
            name: "Exports".into(),
            sort_order: None,
        })
        .unwrap();
    let root = store
        .create_page(CreatePageInput {
            name: "Root".into(),
            group_id: group.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    let child = store
        .create_page(CreatePageInput {
            name: "Child".into(),
            group_id: group.id,
            parent_id: Some(root.id.clone()),
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: root.id.clone(),
            expected_version: root.version,
            blocks: vec![make_block(
                "bk_root",
                None,
                "paragraph",
                1000.0,
                json!({}),
                json!([{"type":"text","text":"Root body"}]),
                "Root body",
            )],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: child.id.clone(),
            expected_version: child.version,
            blocks: vec![make_block(
                "bk_child",
                None,
                "paragraph",
                1000.0,
                json!({}),
                json!([{"type":"text","text":"Child body"}]),
                "Child body",
            )],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    let dest = dir.path().join("subtree.nb");
    let old_content = b"OLD_EXPORT_MUST_SURVIVE_FAILED_EXPORT";
    fs::write(&dest, old_content).unwrap();
    let err = store
        .export_subtree("No Such Root Page", &dest)
        .unwrap_err();
    assert!(matches!(err, CoreError::PageNotFound { .. }), "got {err:?}");
    assert_eq!(fs::read(&dest).unwrap(), old_content);
    let names: Vec<String> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        names,
        vec!["subtree.nb".to_string()],
        "no temp/backup files should remain: {names:?}"
    );

    let res = store.export_subtree("Root", &dest).unwrap();
    assert_eq!(res.page_count, 2);
    assert_eq!(res.output_path, dest.to_string_lossy());
    let opened = NotebookStore::open_file_read_only(&dest).unwrap();
    let exported_pages = opened.list_pages(false).unwrap();
    assert_eq!(exported_pages.len(), 2);
    assert_eq!(
        opened.get_page_blocks(&exported_pages[0].id).unwrap().len(),
        1
    );
    drop(opened);

    let full_dest = dir.path().join("full.nb");
    fs::write(&full_dest, b"OLD_FULL").unwrap();
    let full = store.export_full_notebook(&full_dest).unwrap();
    assert_eq!(full.page_count, 2);
    assert_ne!(fs::read(&full_dest).unwrap(), b"OLD_FULL");
    let opened_full = NotebookStore::open_file_read_only(&full_dest).unwrap();
    assert_eq!(opened_full.list_pages(false).unwrap().len(), 2);
    drop(opened_full);
    let mut names: Vec<String> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(names, vec!["full.nb".to_string(), "subtree.nb".to_string()]);
}

#[test]
fn readonly_open_and_import_nb_keep_source_file_bytes_mtime_and_readonly_permission() {
    let dir = tempdir().unwrap();
    let src_path = dir.path().join("readonly-source.nb");
    write_test_store(&src_path);
    let before_bytes = fs::read(&src_path).unwrap();
    let before_hash = notebook_core::sha256_hex(&before_bytes);
    let before_mtime = fs::metadata(&src_path).unwrap().modified().unwrap();
    let siblings_before: Vec<String> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();

    let original_perms = fs::metadata(&src_path).unwrap().permissions();
    let mut perms = original_perms.clone();
    perms.set_readonly(true);
    fs::set_permissions(&src_path, perms).unwrap();

    let mut dest = NotebookStore::open_in_memory().unwrap();
    let res = dest
        .import_notebook_file(&src_path, &ImportOptions::default())
        .unwrap();
    assert_eq!(res.imported_pages, 1);
    assert_eq!(res.imported_blocks, 2);
    assert_eq!(res.imported_assets, 1);
    let imported = dest.list_pages(false).unwrap();
    assert_eq!(imported[0].name, "Source Page");
    let restored_blocks = dest.get_page_blocks(&imported[0].id).unwrap();
    assert!(restored_blocks
        .iter()
        .any(|b| b.block_type == "paragraph" && b.plain_text == "Readonly source body"));

    let ro = NotebookStore::open_file_read_only(&src_path).unwrap();
    assert_eq!(ro.list_pages(false).unwrap().len(), 1);
    assert_eq!(
        ro.get_asset(&notebook_core::sha256_hex(b"READONLY_SOURCE_ASSET"))
            .unwrap()
            .data,
        b"READONLY_SOURCE_ASSET"
    );
    drop(ro);

    let after_bytes = fs::read(&src_path).unwrap();
    let after_mtime = fs::metadata(&src_path).unwrap().modified().unwrap();
    let siblings_after: Vec<String> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(notebook_core::sha256_hex(&after_bytes), before_hash);
    assert_eq!(after_bytes, before_bytes);
    assert_eq!(
        after_mtime, before_mtime,
        "read-only import must not change source mtime"
    );
    assert_eq!(
        siblings_before, siblings_after,
        "no -wal/-shm/journal sidecar files should be created"
    );

    fs::set_permissions(&src_path, original_perms).unwrap();

    let missing = dir.path().join("missing.nb");
    assert!(NotebookStore::open_file_read_only(&missing).is_err());
    assert!(!missing.exists());

    let garbage = dir.path().join("garbage.nb");
    fs::write(&garbage, b"this is definitely not a sqlite database").unwrap();
    let garbage_before = fs::read(&garbage).unwrap();
    let err = NotebookStore::open_file_read_only(&garbage)
        .err()
        .expect("garbage DB must be rejected");
    assert!(matches!(err, CoreError::Validation(_)), "got {err:?}");
    assert_eq!(fs::read(&garbage).unwrap(), garbage_before);

    let empty_sqlite = dir.path().join("empty-schema.nb");
    {
        let conn = rusqlite::Connection::open(&empty_sqlite).unwrap();
        conn.execute_batch("CREATE TABLE unrelated (id TEXT PRIMARY KEY);")
            .unwrap();
    }
    let err = NotebookStore::open_file_read_only(&empty_sqlite)
        .err()
        .expect("wrong schema must be rejected");
    assert!(matches!(err, CoreError::Validation(_)), "got {err:?}");
    assert!(err.to_string().contains("missing required table"));
}

#[test]
fn readonly_import_sees_uncheckpointed_wal_data_without_touching_source() {
    let dir = tempdir().unwrap();
    let src_path = dir.path().join("live-source.nb");
    let mut live = NotebookStore::open_file(&src_path, None).unwrap();
    let group = live
        .create_group(CreateGroupInput {
            name: "Live".into(),
            sort_order: None,
        })
        .unwrap();
    let page = live
        .create_page(CreatePageInput {
            name: "In WAL".into(),
            group_id: group.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();
    live.save_page_blocks(SavePageBlocksInput {
        page_id: page.id,
        expected_version: page.version,
        blocks: vec![make_block(
            "bk_live",
            None,
            "paragraph",
            1000.0,
            json!({}),
            json!([{ "type": "text", "text": "Uncheckpointed WAL body" }]),
            "Uncheckpointed WAL body",
        )],
        source: SnapshotSource::Manual,
        snapshot_note: None,
        force_snapshot: Some(false),
    })
    .unwrap();
    let before_main = fs::read(&src_path).unwrap();
    let before_mtime = fs::metadata(&src_path).unwrap().modified().unwrap();
    let mut dest = NotebookStore::open_in_memory().unwrap();
    let res = dest
        .import_notebook_file(&src_path, &ImportOptions::default())
        .unwrap();
    assert_eq!(res.imported_pages, 1);
    assert_eq!(res.imported_blocks, 1);
    let imported = dest.list_pages(false).unwrap();
    assert_eq!(imported[0].name, "In WAL");
    assert!(dest
        .get_page_blocks(&imported[0].id)
        .unwrap()
        .iter()
        .any(|b| b.plain_text == "Uncheckpointed WAL body"));
    assert_eq!(fs::read(&src_path).unwrap(), before_main);
    assert_eq!(
        fs::metadata(&src_path).unwrap().modified().unwrap(),
        before_mtime
    );
    drop(live);

    let _ = dir;
}

#[test]
fn import_nb_rejects_wrong_format_id_via_readonly_validation() {
    let dir = tempdir().unwrap();
    let src_path = dir.path().join("wrong-format.nb");
    write_test_store(&src_path);
    {
        let conn = rusqlite::Connection::open(&src_path).unwrap();
        conn.execute(
            "UPDATE app_meta SET value = 'foreign_format' WHERE key = 'format_id'",
            [],
        )
        .unwrap();
    }
    let before = fs::read(&src_path).unwrap();
    let mut dest = NotebookStore::open_in_memory().unwrap();
    let err = dest
        .import_notebook_file(&src_path, &ImportOptions::default())
        .unwrap_err();
    assert!(matches!(err, CoreError::Validation(_)), "got {err:?}");
    assert!(err.to_string().contains("Unsupported .nb format_id"));
    assert_eq!(fs::read(&src_path).unwrap(), before);
    assert!(dest.list_groups(false).unwrap().is_empty());
}

#[test]
fn markdown_parser_bom_currency_table_atx_hash_and_combined_marks() {
    use notebook_core::io::markdown::parse_markdown_to_blocks;
    use notebook_core::io::sanitize_filename;

    let md = "\u{feff}# C#\n\n| Item | Price |\n| --- | --- |\n| Widget | $5 | $10 |\n\n**[`code`](https://example.com)**\n\n$$x$$ inline tail\n\n<details><summary>a < b</summary>\n\ninner\n\n</details>\n";
    let parsed = parse_markdown_to_blocks(md, &mut |_| None);
    assert_eq!(parsed.blocks[0].plain_text.as_deref(), Some("C#"));

    // Currency table row `| Widget | $5 | $10 |` must split into 3 columns (`Widget`, `$5`, `$10`) instead of merging `$5 | $10`.
    let table = parsed.blocks.iter().find(|b| b.block_type == "table").unwrap();
    let table_rows: serde_json::Value = serde_json::from_str(&table.content_json).unwrap();
    let body_row_cells = table_rows[1]["content"].as_array().unwrap().len();
    assert_eq!(body_row_cells, 3);

    // Combined marks on inline code inside bold+link.
    let link_para = parsed
        .blocks
        .iter()
        .find(|b| b.plain_text.as_deref().is_some_and(|t| t.contains("code")))
        .unwrap();
    let content_val: serde_json::Value = serde_json::from_str(&link_para.content_json).unwrap();
    let marks = content_val[0]["marks"].as_array().unwrap();
    let mark_types: Vec<&str> = marks
        .iter()
        .filter_map(|m| m.get("type").and_then(|t| t.as_str()))
        .collect();
    assert!(mark_types.contains(&"code"));
    assert!(mark_types.contains(&"link"));
    assert!(mark_types.contains(&"bold"));

    // Single-line `$$x$$ inline tail` stays paragraph/inline instead of eating rest of file.
    let tail_para = parsed
        .blocks
        .iter()
        .find(|b| b.plain_text.as_deref().is_some_and(|t| t.contains("inline tail")))
        .unwrap();
    assert_eq!(tail_para.block_type, "paragraph");

    // `a < b` inside <summary> is preserved cleanly.
    let toggle = parsed.blocks.iter().find(|b| b.block_type == "toggle").unwrap();
    assert!(toggle.plain_text.as_deref().unwrap_or("").contains("a < b"));

    // Windows reserved filenames with extensions / dots.
    assert_eq!(sanitize_filename("CON.notes"), "CON_.notes");
    assert_eq!(sanitize_filename("CON ."), "CON_");
}

#[test]
fn obsidian_roundtrip_merges_sibling_folder_notes_and_preserves_icon() {
    let dir = tempdir().unwrap();
    let vault = dir.path().join("vault");
    fs::create_dir_all(vault.join("Math")).unwrap();
    fs::write(
        vault.join("Math.md"),
        "---\nicon: 📐\n---\nParent content\n",
    )
    .unwrap();
    fs::write(vault.join("Math/Calculus.md"), "Child content\n").unwrap();

    let mut store = NotebookStore::open_in_memory().unwrap();
    let res = store
        .import_obsidian(&vault, &ImportOptions::default())
        .unwrap();
    assert_eq!(res.imported_pages, 2, "must not create duplicate synthetic Math folder");
    let pages = store.list_pages(false).unwrap();
    let math_page = pages.iter().find(|p| p.name == "Math").unwrap();
    assert_eq!(math_page.icon.as_deref(), Some("📐"));
    let calc_page = pages.iter().find(|p| p.name == "Calculus").unwrap();
    assert_eq!(calc_page.parent_id.as_deref(), Some(math_page.id.as_str()));
}

#[test]
fn protected_output_paths_block_db_sidecars_config_and_dirs() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("notebook.nb");
    let cfg_path = dir.path().join("config.json");
    fs::write(&cfg_path, "{}\n").unwrap();
    let mut store = NotebookStore::open_file(&db_path, Some(cfg_path.clone())).unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "G".into(),
            sort_order: None,
        })
        .unwrap();
    let _p = store
        .create_page(CreatePageInput {
            name: "Page".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: Some(false),
        })
        .unwrap();

    let wal_path = notebook_core::db_sidecar_path(&db_path, "-wal");
    let shm_path = notebook_core::db_sidecar_path(&db_path, "-shm");
    let journal_path = notebook_core::db_sidecar_path(&db_path, "-journal");
    let existing_dir = dir.path().join("some_dir");
    fs::create_dir_all(&existing_dir).unwrap();

    for protected in [&db_path, &wal_path, &shm_path, &journal_path, &cfg_path, &existing_dir] {
        let err = notebook_core::validate_protected_output_file(
            protected,
            store.db().path(),
            store.config_path(),
        )
        .unwrap_err();
        assert!(matches!(err, CoreError::Validation(_)), "expected rejection for {:?}", protected);

        let html_err = store
            .export_html(protected, &HtmlExportOptions::default())
            .unwrap_err();
        assert!(matches!(html_err, CoreError::Validation(_)));

        let nb_err = store.export_full_notebook(protected).unwrap_err();
        assert!(matches!(nb_err, CoreError::Validation(_)));
    }
    assert_eq!(fs::read_to_string(&cfg_path).unwrap(), "{}\n");
}

#[test]
fn export_rejects_blank_root_and_no_children_without_root_with_zero_output() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "G".into(),
            sort_order: None,
        })
        .unwrap();
    let _p = store
        .create_page(CreatePageInput {
            name: "OnlyPage".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: Some(false),
        })
        .unwrap();

    // 1. Blank root_page_identifier
    let md_blank_dir = dir.path().join("md_blank");
    let err1 = store
        .export_markdown(
            &md_blank_dir,
            &MarkdownExportOptions {
                root_page_identifier: Some("   ".into()),
                include_children: true,
                ..Default::default()
            },
        )
        .unwrap_err();
    assert!(matches!(err1, CoreError::Validation(_)));
    assert!(!md_blank_dir.exists());

    let html_blank = dir.path().join("nested_blank/out.html");
    let err2 = store
        .export_html(
            &html_blank,
            &HtmlExportOptions {
                root_page_identifier: Some(" \t ".into()),
                include_children: true,
                ..Default::default()
            },
        )
        .unwrap_err();
    assert!(matches!(err2, CoreError::Validation(_)));
    assert!(!html_blank.exists());
    assert!(!html_blank.parent().unwrap().exists());

    // 2. include_children == false without root_page_identifier
    let md_no_root = dir.path().join("md_no_root");
    let err3 = store
        .export_markdown(
            &md_no_root,
            &MarkdownExportOptions {
                root_page_identifier: None,
                include_children: false,
                ..Default::default()
            },
        )
        .unwrap_err();
    assert!(matches!(err3, CoreError::Validation(_)));
    assert!(!md_no_root.exists());

    let html_no_root = dir.path().join("nested_no_root/out.html");
    let err4 = store
        .export_html(
            &html_no_root,
            &HtmlExportOptions {
                root_page_identifier: None,
                include_children: false,
                ..Default::default()
            },
        )
        .unwrap_err();
    assert!(matches!(err4, CoreError::Validation(_)));
    assert!(!html_no_root.exists());
    assert!(!html_no_root.parent().unwrap().exists());
}

#[test]
fn single_page_export_collects_only_explicit_media_not_plain_text_sha256() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "G".into(),
            sort_order: None,
        })
        .unwrap();
    let page_a = store
        .create_page(CreatePageInput {
            name: "PageA".into(),
            group_id: g.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: Some(false),
        })
        .unwrap();
    let page_b = store
        .create_page(CreatePageInput {
            name: "PageB".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: Some(false),
        })
        .unwrap();

    let png_bytes = b"\x89PNG\r\n\x1a\nSECRET_PAGE_A_IMAGE_PAYLOAD";
    let asset_a = store
        .put_asset(png_bytes, "image/png", Some("secret_a.png"))
        .unwrap();

    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: page_a.id.clone(),
            expected_version: page_a.version,
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
            blocks: vec![make_block(
                "bk_img_a",
                None,
                "image",
                1000.0,
                json!({ "asset_hash": asset_a.hash }),
                json!([]),
                "",
            )],
        })
        .unwrap();

    // Page B mentions Page A's exact SHA-256 in paragraph & code text ONLY (not an image block).
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: page_b.id.clone(),
            expected_version: page_b.version,
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
            blocks: vec![
                make_block(
                    "bk_p_b",
                    None,
                    "paragraph",
                    1000.0,
                    json!({}),
                    json!([{ "type": "text", "text": format!("sha256: {}", asset_a.hash) }]),
                    &format!("sha256: {}", asset_a.hash),
                ),
                make_block(
                    "bk_code_b",
                    None,
                    "code_block",
                    2000.0,
                    json!({ "language": "text" }),
                    json!([{ "type": "text", "text": format!("nb-asset://{}", asset_a.hash) }]),
                    &format!("nb-asset://{}", asset_a.hash),
                ),
            ],
        })
        .unwrap();

    // Exporting Page B alone MUST have 0 assets across `.nb`, Markdown, and HTML.
    let b_nb = dir.path().join("page_b.nb");
    let b_nb_res = store.export_single_page(&page_b.id, &b_nb).unwrap();
    assert_eq!(b_nb_res.asset_count, 0);
    let b_nb_store = NotebookStore::open_file_read_only(&b_nb).unwrap();
    assert!(b_nb_store.get_asset(&asset_a.hash).is_err());

    let b_md_dir = dir.path().join("page_b_md");
    let b_md_res = store
        .export_markdown(
            &b_md_dir,
            &MarkdownExportOptions {
                root_page_identifier: Some(page_b.id.clone()),
                include_children: false,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(b_md_res.asset_count, 0);
    assert!(!b_md_dir.join("assets").exists());

    let b_html = dir.path().join("page_b.html");
    let b_html_res = store
        .export_html(
            &b_html,
            &HtmlExportOptions {
                root_page_identifier: Some(page_b.id.clone()),
                include_children: false,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(b_html_res.asset_count, 0);
    assert!(!fs::read_to_string(&b_html).unwrap().contains("data:image/png;base64,"));

    // Exporting Page A alone MUST preserve its image intact across all three formats.
    let a_nb = dir.path().join("page_a.nb");
    assert_eq!(store.export_single_page(&page_a.id, &a_nb).unwrap().asset_count, 1);
    let a_md = dir.path().join("page_a_md");
    assert_eq!(
        store
            .export_markdown(
                &a_md,
                &MarkdownExportOptions {
                    root_page_identifier: Some(page_a.id.clone()),
                    include_children: false,
                    ..Default::default()
                }
            )
            .unwrap()
            .asset_count,
        1
    );
    let a_html = dir.path().join("page_a.html");
    assert_eq!(
        store
            .export_html(
                &a_html,
                &HtmlExportOptions {
                    root_page_identifier: Some(page_a.id.clone()),
                    include_children: false,
                    ..Default::default()
                }
            )
            .unwrap()
            .asset_count,
        1
    );
    assert!(fs::read_to_string(&a_html).unwrap().contains("data:image/png;base64,"));
}

#[test]
fn markdown_export_resolves_file_dir_collisions_conflicts_overwrite_staging_and_custom_filename() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "G".into(),
            sort_order: None,
        })
        .unwrap();

    // Sibling pages `Items` (leaf -> `Items.md`) and `Items.md` (parent needing child dir `Items.md/`).
    let items_leaf = store
        .create_page(CreatePageInput {
            name: "Items".into(),
            group_id: g.id.clone(),
            parent_id: None,
            sort_order: Some(1000.0),
            icon: None,
            full_width: Some(false),
        })
        .unwrap();
    let items_dot_md = store
        .create_page(CreatePageInput {
            name: "Items.md".into(),
            group_id: g.id.clone(),
            parent_id: None,
            sort_order: Some(2000.0),
            icon: None,
            full_width: Some(false),
        })
        .unwrap();
    let child_page = store
        .create_page(CreatePageInput {
            name: "SubNote".into(),
            group_id: g.id,
            parent_id: Some(items_dot_md.id.clone()),
            sort_order: Some(1000.0),
            icon: None,
            full_width: Some(false),
        })
        .unwrap();
    let _ = child_page;

    let tree_dir = dir.path().join("tree_export");
    let res = store
        .export_markdown(&tree_dir, &MarkdownExportOptions::default())
        .unwrap();
    assert_eq!(res.page_count, 3);
    assert!(tree_dir.join("Items.md").is_file());
    assert!(tree_dir.join("Items.md (2).md").is_file());
    assert!(tree_dir.join("Items.md (2)/SubNote.md").is_file());

    // Pre-flight conflict detection must list all colliding files without touching disk.
    let conflicts = store
        .check_markdown_export_conflicts(&tree_dir, &MarkdownExportOptions::default())
        .unwrap();
    assert_eq!(conflicts.len(), 3);
    assert!(conflicts.contains(&"Items.md".to_string()));

    // Mutate an existing file to verify overwrite=false rejects and keeps existing contents untouched.
    fs::write(tree_dir.join("Items.md"), "USER_CUSTOM_CONTENT\n").unwrap();
    let conflict_err = store
        .export_markdown(&tree_dir, &MarkdownExportOptions::default())
        .unwrap_err();
    match conflict_err {
        CoreError::FileConflict { conflicts: list, .. } => {
            assert!(list.contains(&"Items.md".to_string()));
        }
        other => panic!("expected FileConflict, got {other:?}"),
    }
    assert_eq!(
        fs::read_to_string(tree_dir.join("Items.md")).unwrap(),
        "USER_CUSTOM_CONTENT\n"
    );

    // Passing `overwrite: true` replaces existing files cleanly.
    let overwrite_res = store
        .export_markdown(
            &tree_dir,
            &MarkdownExportOptions {
                overwrite: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(overwrite_res.page_count, 3);
    assert!(fs::read_to_string(tree_dir.join("Items.md"))
        .unwrap()
        .contains("# Items"));

    // #31: Custom single-page filename (including duplicate `.md` stripping, UTF-8 non-ASCII safety,
    // and fallback to page name when blank or invalid).
    let single_dir = dir.path().join("single_custom");
    let custom_res = store
        .export_markdown(
            &single_dir,
            &MarkdownExportOptions {
                root_page_identifier: Some(items_leaf.id.clone()),
                include_children: false,
                overwrite: false,
                single_page_filename: Some("笔记a.md.MD".into()),
            },
        )
        .unwrap();
    assert_eq!(custom_res.page_count, 1);
    assert!(single_dir.join("笔记a.md").is_file());

    // Blank / punctuation-only custom filename falls back to sanitized page title.
    let fallback_dir = dir.path().join("single_fallback");
    store
        .export_markdown(
            &fallback_dir,
            &MarkdownExportOptions {
                root_page_identifier: Some(items_leaf.id.clone()),
                include_children: false,
                overwrite: false,
                single_page_filename: Some("///".into()),
            },
        )
        .unwrap();
    assert!(fallback_dir.join("Items.md").is_file());

    // Incompatible type collision (a directory named `Items.md` blocking file output) fails
    // even with `overwrite: true` and leaves zero staging dirs behind.
    let bad_dir = dir.path().join("type_conflict");
    fs::create_dir_all(bad_dir.join("Items.md")).unwrap();
    let type_err = store
        .export_markdown(
            &bad_dir,
            &MarkdownExportOptions {
                root_page_identifier: Some(items_leaf.id),
                include_children: false,
                overwrite: true,
                single_page_filename: None,
            },
        )
        .unwrap_err();
    assert!(matches!(type_err, CoreError::FileConflict { .. }));
    assert!(bad_dir.join("Items.md").is_dir());
    let has_stage = fs::read_dir(dir.path())
        .unwrap()
        .filter_map(Result::ok)
        .any(|e| e.file_name().to_string_lossy().starts_with(".nb-md-export-stage-"));
    assert!(!has_stage, "no stray stage directory should remain after failed export");
}

#[test]
fn export_aborts_on_missing_image_asset_blob_without_partial_output() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "G".into(),
            sort_order: None,
        })
        .unwrap();
    let p = store
        .create_page(CreatePageInput {
            name: "BrokenImgPage".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: Some(false),
        })
        .unwrap();

    let asset = store
        .put_asset(b"\x89PNG\r\n\x1a\nTEMP", "image/png", Some("temp.png"))
        .unwrap();
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: p.version,
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
            blocks: vec![make_block(
                "bk_img",
                None,
                "image",
                1000.0,
                json!({ "asset_hash": asset.hash }),
                json!([]),
                "",
            )],
        })
        .unwrap();

    // Simulate external corruption / missing blob in `asset_blobs`.
    store
        .db()
        .conn()
        .execute("DELETE FROM asset_blobs WHERE hash = ?1", [&asset.hash])
        .unwrap();

    let md_dir = dir.path().join("md_fail");
    let err_md = store
        .export_markdown(&md_dir, &MarkdownExportOptions::default())
        .unwrap_err();
    assert!(matches!(err_md, CoreError::Validation(_)));
    assert!(!md_dir.exists());

    let html_file = dir.path().join("fail.html");
    let err_html = store
        .export_html(&html_file, &HtmlExportOptions::default())
        .unwrap_err();
    assert!(matches!(err_html, CoreError::Validation(_)));
    assert!(!html_file.exists());

    let nb_file = dir.path().join("fail.nb");
    let err_nb = store.export_single_page(&p.id, &nb_file).unwrap_err();
    assert!(matches!(err_nb, CoreError::Validation(_)));
    assert!(!nb_file.exists());
}

#[test]
fn obsidian_and_notion_import_disambiguate_wikilinks_and_preserve_unresolved_links() {
    let dir = tempdir().unwrap();

    // --- Part 1: Obsidian vault ---
    let vault = dir.path().join("vault");
    fs::create_dir_all(vault.join("a")).unwrap();
    fs::create_dir_all(vault.join("b")).unwrap();
    fs::create_dir_all(vault.join("c")).unwrap();

    fs::write(vault.join("a/Same.md"), "Same in A\n").unwrap();
    fs::write(vault.join("a/other.md"), "Same dir case-insensitive: [[same]]\n").unwrap();
    fs::write(vault.join("b/same.md"), "Same in B\n").unwrap();
    fs::write(
        vault.join("c/note.md"),
        concat!(
            "[[same]]\n\n",
            "[[a/same]]\n\n",
            "[[x/same]]\n\n",
            "[[absent|My Alias]]\n\n",
            "[[absent]]\n\n",
            "Inline ambiguous [[same|PickOne]] and missing [[ghost|GhostAlias]] and [[plainmissing]].\n",
        ),
    )
    .unwrap();

    let mut store = NotebookStore::open_in_memory().unwrap();
    let obs_res = store
        .import_obsidian(&vault, &ImportOptions::default())
        .unwrap();

    let pages = store.list_pages(false).unwrap();
    let find_by_parent_and_name = |parent_name: &str, name: &str| {
        let parent = pages.iter().find(|p| p.name == parent_name).unwrap();
        pages
            .iter()
            .find(|p| p.parent_id.as_deref() == Some(parent.id.as_str()) && p.name == name)
            .unwrap()
            .clone()
    };
    let a_same = find_by_parent_and_name("a", "Same");
    let a_other = find_by_parent_and_name("a", "other");
    let c_note = find_by_parent_and_name("c", "note");

    // 1. Same-directory case-insensitive `[[same]]` in `a/other.md` MUST resolve to `a/Same.md`.
    let a_other_blocks = store.get_page_blocks(&a_other.id).unwrap();
    assert!(
        a_other_blocks[0]
            .content_json
            .contains(&format!("nb-page://{}", a_same.id)),
        "expected same-dir case-insensitive resolution: {}",
        a_other_blocks[0].content_json
    );

    let c_blocks = store.get_page_blocks(&c_note.id).unwrap();
    let joined_props: String = c_blocks.iter().map(|b| b.props_json.as_str()).collect::<Vec<_>>().join("\n");
    let joined_content: String = c_blocks.iter().map(|b| b.content_json.as_str()).collect::<Vec<_>>().join("\n");

    // Zero leaked `nb-wikilink://` placeholders anywhere!
    assert!(!joined_content.contains("nb-wikilink://"), "leaked placeholder:\n{joined_content}");
    assert!(!joined_props.contains("pending_wikilink"), "leaked pending prop:\n{joined_props}");

    // Only `[[a/same]]` resolved as a `subpage_link` pointing to `a/Same`.
    let subpage_links: Vec<_> = c_blocks.iter().filter(|b| b.block_type == "subpage_link").collect();
    assert_eq!(subpage_links.len(), 1, "only [[a/same]] should bind as subpage_link: {subpage_links:?}");
    let link_props: Value = serde_json::from_str(&subpage_links[0].props_json).unwrap();
    assert_eq!(link_props["target_page_id"], json!(a_same.id));

    // Bare ambiguous `[[same]]`, explicit dir miss `[[x/same]]`, and unresolved `[[absent|My Alias]]` / `[[absent]]`
    // MUST degrade cleanly to `paragraph` preserving the original wikilink syntax.
    let para_texts: Vec<&str> = c_blocks
        .iter()
        .filter(|b| b.block_type == "paragraph")
        .map(|b| b.plain_text.as_str())
        .collect();
    assert!(para_texts.contains(&"[[same]]"), "got: {para_texts:?}");
    assert!(para_texts.contains(&"[[x/same]]"), "got: {para_texts:?}");
    assert!(para_texts.contains(&"[[absent|My Alias]]"), "got: {para_texts:?}");
    assert!(para_texts.contains(&"[[absent]]"), "got: {para_texts:?}");

    let inline_para = para_texts
        .iter()
        .find(|t| t.starts_with("Inline ambiguous"))
        .unwrap();
    assert!(inline_para.contains("[[same|PickOne]]"), "got: {inline_para}");
    assert!(inline_para.contains("[[ghost|GhostAlias]]"), "got: {inline_para}");
    assert!(inline_para.contains("[[plainmissing]]"), "got: {inline_para}");

    // Warnings MUST record source file `c/note.md`, ambiguous link text, and BOTH candidate paths.
    let ambig_warning = obs_res
        .warnings
        .iter()
        .find(|w| w.contains("c/note.md") && w.contains("[[same]]") && w.contains("Ambiguous"))
        .expect("missing ambiguity warning for [[same]]");
    assert!(ambig_warning.contains("a/Same.md"), "warning: {ambig_warning}");
    assert!(ambig_warning.contains("b/same.md"), "warning: {ambig_warning}");
    assert!(obs_res.warnings.iter().any(|w| w.contains("[[absent|My Alias]]")));
    assert!(obs_res.warnings.iter().any(|w| w.contains("[[x/same]]")));

    // --- Part 2: Notion directory import ---
    let notion_dir = dir.path().join("notion_dir");
    fs::create_dir_all(notion_dir.join("a")).unwrap();
    fs::create_dir_all(notion_dir.join("b")).unwrap();
    fs::create_dir_all(notion_dir.join("c")).unwrap();
    fs::write(notion_dir.join("a/Same aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.md"), "Notion A\n").unwrap();
    fs::write(notion_dir.join("b/same bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.md"), "Notion B\n").unwrap();
    fs::write(
        notion_dir.join("c/Note cccccccccccccccccccccccccccccccc.md"),
        "[[same]]\n\n[[absent|NotionAlias]]\n",
    )
    .unwrap();

    let mut store2 = NotebookStore::open_in_memory().unwrap();
    let notion_res = store2
        .import_notion(&notion_dir, &ImportOptions::default())
        .unwrap();
    assert!(
        notion_res
            .warnings
            .iter()
            .any(|w| w.contains("[[same]]") && w.contains("Ambiguous")),
        "warnings: {:?}",
        notion_res.warnings
    );
    let n_pages = store2.list_pages(false).unwrap();
    let n_note = n_pages.iter().find(|p| p.name == "Note").unwrap();
    let n_blocks = store2.get_page_blocks(&n_note.id).unwrap();
    assert!(n_blocks.iter().all(|b| b.block_type == "paragraph"));
    assert!(n_blocks.iter().any(|b| b.plain_text == "[[same]]"));
    assert!(n_blocks.iter().any(|b| b.plain_text == "[[absent|NotionAlias]]"));
}

#[test]
fn live_wal_readonly_open_uses_consistent_snapshot_without_mutating_source() {
    let dir = tempdir().unwrap();
    let nb_path = dir.path().join("live_wal.nb");

    // Open a live writer connection and leave uncheckpointed data in `-wal`.
    let mut writer = NotebookStore::open_file(&nb_path, None).unwrap();
    writer
        .db()
        .conn()
        .execute_batch("PRAGMA wal_autocheckpoint = 0;")
        .unwrap();
    let g = writer
        .create_group(CreateGroupInput {
            name: "LiveGroup".into(),
            sort_order: None,
        })
        .unwrap();
    let p = writer
        .create_page(CreatePageInput {
            name: "LivePage".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: Some(false),
        })
        .unwrap();
    writer
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: p.version,
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
            blocks: vec![make_block(
                "bk_live",
                None,
                "paragraph",
                1000.0,
                json!({}),
                json!([{ "type": "text", "text": "uncheckpointed-wal-text" }]),
                "uncheckpointed-wal-text",
            )],
        })
        .unwrap();

    let main_bytes_before = fs::read(&nb_path).unwrap();
    let main_mtime_before = fs::metadata(&nb_path).unwrap().modified().unwrap();

    // Read-only open on live WAL DB must see the uncheckpointed data consistently without modifying source `.nb`.
    let ro = NotebookStore::open_file_read_only(&nb_path).unwrap();
    let ro_blocks = ro.get_page_blocks(&p.id).unwrap();
    assert_eq!(ro_blocks.len(), 1);
    assert_eq!(ro_blocks[0].plain_text, "uncheckpointed-wal-text");

    assert_eq!(fs::read(&nb_path).unwrap(), main_bytes_before);
    assert_eq!(fs::metadata(&nb_path).unwrap().modified().unwrap(), main_mtime_before);
    drop(ro);
    drop(writer);
}

#[test]
fn static_html_export_css_enables_table_and_katex_display_wrapping() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "G".into(),
            sort_order: None,
        })
        .unwrap();
    let p = store
        .create_page(CreatePageInput {
            name: "WrapCheck".into(),
            group_id: g.id,
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: Some(false),
        })
        .unwrap();
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p.id.clone(),
            expected_version: p.version,
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
            blocks: vec![make_block(
                "bk_math",
                None,
                "math_block",
                1000.0,
                json!({ "latex": "a+b+c=d" }),
                json!([]),
                "a+b+c=d",
            )],
        })
        .unwrap();

    let out = dir.path().join("wrap.html");
    store.export_html(&out, &HtmlExportOptions::default()).unwrap();
    let html = fs::read_to_string(&out).unwrap();
    assert!(
        html.contains(".nb-table th, .nb-table td") && html.contains("overflow-wrap: anywhere;"),
        "expected table cell wrap CSS"
    );
    assert!(
        html.contains("word-break: break-word;"),
        "expected table cell word-break CSS"
    );
    assert!(
        html.contains(".katex-display > .katex {")
            && html.contains("max-width: 100%; white-space: normal;"),
        "expected katex-display wrap CSS"
    );
}
