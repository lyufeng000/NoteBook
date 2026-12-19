use std::fs;
use std::io::Write;
use std::time::Instant;

use notebook_core::html_template::{HtmlHeightMode, HtmlTemplateRequest, HtmlWidthMode};
use notebook_core::io::strip_notion_hex_id;
use notebook_core::models::{
    BlockUpsertInput, CreateGroupInput, CreatePageInput, SavePageBlocksInput, SearchOptions,
    SnapshotSource,
};
use notebook_core::{
    HtmlExportOptions, ImportOptions, MarkdownExportOptions, NotebookStore, PortablePaths,
};
use serde_json::json;
use tempfile::tempdir;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

#[test]
fn notion_hex_id_stripper_handles_valid_and_normal_names() {
    assert_eq!(
        strip_notion_hex_id("高数微积分 1a2b3c4d5e6f7890abcdef1234567890"),
        "高数微积分"
    );
    assert_eq!(
        strip_notion_hex_id("Linear_Algebra_a1b2c3d4e5f678901234567890abcdef"),
        "Linear_Algebra"
    );
    assert_eq!(strip_notion_hex_id("普通页面 2026"), "普通页面 2026");
}

#[test]
fn import_notion_zip_and_dir_restores_hierarchy_toggles_math_tables_assets_and_links() {
    let dir = tempdir().unwrap();
    let zip_path = dir.path().join("notion_export.zip");

    // Build a realistic Notion ZIP export (with 32-hex IDs, nested folder hierarchy,
    // <details><summary> toggle headings, <aside> callout, LaTeX, table with inline math,
    // local PNG image, and internal URL-encoded .md links).
    let png_bytes = b"\x89PNG\r\n\x1a\nFAKE_NOTION_DIAGRAM_DATA_12345";
    {
        let file = fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(file);
        let opt = SimpleFileOptions::default();

        let root_md = r#"# 考研数学总览

<aside>
💡 重点提醒：注意中值定理与泰勒展开结合。
</aside>

参见子章节：[多元微积分专题](%E8%80%83%E7%A0%94%E6%95%B0%E5%AD%A6%2011112222333344445555666677778888/%E5%A4%9A%E5%85%83%E5%BE%AE%E7%A7%AF%E5%88%86%20aaaabbbbccccddddeeeeffff00001111.md)

[多元微积分入口](%E8%80%83%E7%A0%94%E6%95%B0%E5%AD%A6%2011112222333344445555666677778888/%E5%A4%9A%E5%85%83%E5%BE%AE%E7%A7%AF%E5%88%86%20aaaabbbbccccddddeeeeffff00001111.md)

<details>
<summary><h2>第一章 极限与连续</h2></summary>

重要极限公式：

$$
\lim_{x \to 0} \frac{\sin x}{x} = 1
$$

<details>
<summary><h3>1.1 泰勒公式对比表</h3></summary>

| 函数 | 展开式 | 阶数 |
| --- | --- | --- |
| $e^x$ | $1 + x + \frac{x^2}{2!}$ | $o(x^2)$ |
| $\sin x$ | $x - \frac{x^3}{3!}$ | $o(x^3)$ |

</details>

</details>
"#;

        let child_md = r#"# 多元微积分

这里包含偏导数与全微分：$\frac{\partial z}{\partial x}$。

![曲面示意图](surface%20plot.png)

```python
def grad(f, x):
    return (f(x + 1e-5) - f(x - 1e-5)) / 2e-5
```
"#;

        zip.start_file(
            "Export-root/考研数学 11112222333344445555666677778888.md",
            opt,
        )
        .unwrap();
        zip.write_all(root_md.as_bytes()).unwrap();

        zip.start_file(
            "Export-root/考研数学 11112222333344445555666677778888/多元微积分 aaaabbbbccccddddeeeeffff00001111.md",
            opt,
        )
        .unwrap();
        zip.write_all(child_md.as_bytes()).unwrap();

        zip.start_file(
            "Export-root/考研数学 11112222333344445555666677778888/surface plot.png",
            opt,
        )
        .unwrap();
        zip.write_all(png_bytes).unwrap();

        zip.finish().unwrap();
    }

    let mut store = NotebookStore::open_in_memory().unwrap();
    let res = store
        .import_notion(
            &zip_path,
            &ImportOptions {
                group_name: Some("Notion 考研导入".into()),
                ..Default::default()
            },
        )
        .unwrap();

    assert_eq!(res.format, "notion");
    assert_eq!(res.imported_pages, 2);
    assert_eq!(res.imported_assets, 1);
    assert!(res.imported_blocks >= 8);

    // Hierarchy restored with 32-hex IDs stripped.
    let root_page = store.resolve_page("考研数学").unwrap();
    let child_page = store.resolve_page("考研数学/多元微积分").unwrap();
    assert_eq!(child_page.parent_id.as_deref(), Some(root_page.id.as_str()));

    let root_blocks = store.get_page_blocks(&root_page.id).unwrap();
    assert!(root_blocks.iter().any(|b| b.block_type == "callout"));
    assert!(root_blocks
        .iter()
        .any(|b| b.block_type == "toggle_heading" && b.plain_text.contains("极限与连续")));
    // Nested H3 toggle heading inside H2 toggle heading!
    let h2 = root_blocks
        .iter()
        .find(|b| b.block_type == "toggle_heading" && b.plain_text.contains("极限与连续"))
        .unwrap();
    let h3 = root_blocks
        .iter()
        .find(|b| b.block_type == "toggle_heading" && b.plain_text.contains("泰勒公式对比表"))
        .unwrap();
    assert_eq!(h3.parent_block_id.as_deref(), Some(h2.id.as_str()));
    // Table inside nested H3 toggle preserves inline LaTeX!
    let table = root_blocks
        .iter()
        .find(|b| b.block_type == "table")
        .unwrap();
    assert_eq!(table.parent_block_id.as_deref(), Some(h3.id.as_str()));
    assert!(table.content_json.contains("inlineMath"));
    // Internal .md links rewritten to child_page.id (both inline link and standalone subpage_link)!
    assert!(root_blocks.iter().any(|b| {
        b.block_type == "subpage_link"
            && b.props_value()
                .get("target_page_id")
                .and_then(|v| v.as_str())
                == Some(child_page.id.as_str())
    }));
    assert!(root_blocks.iter().any(|b| b
        .content_json
        .contains(&format!("nb-page://{}", child_page.id))));

    // Child page image packed into `asset_blobs` (SHA-256 deduplicated) & code block preserved!
    let child_blocks = store.get_page_blocks(&child_page.id).unwrap();
    let img_block = child_blocks
        .iter()
        .find(|b| b.block_type == "image")
        .unwrap();
    let hash = img_block
        .props_value()
        .get("asset_hash")
        .and_then(|v| v.as_str())
        .unwrap()
        .to_string();
    assert_eq!(store.get_asset(&hash).unwrap().data, png_bytes);
    assert!(child_blocks
        .iter()
        .any(|b| b.block_type == "code_block" && b.plain_text.contains("def grad")));

    // Also verify extracted Notion directory mode directly.
    let extracted_dir = dir.path().join("notion_extracted");
    let sub_dir = extracted_dir.join("概率论 1234567890abcdef1234567890abcdef");
    fs::create_dir_all(&sub_dir).unwrap();
    fs::write(
        extracted_dir.join("概率论 1234567890abcdef1234567890abcdef.md"),
        "# 概率论\n\n贝叶斯公式：$P(A|B) = \\frac{P(B|A)P(A)}{P(B)}$\n",
    )
    .unwrap();
    fs::write(
        sub_dir.join("随机变量 fedcba0987654321fedcba0987654321.md"),
        "# 随机变量\n\n正态分布 $N(\\mu, \\sigma^2)$。\n",
    )
    .unwrap();

    let dir_res = store
        .import_notion(
            &extracted_dir,
            &ImportOptions {
                group_name: Some("Notion 解压目录导入".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(dir_res.imported_pages, 2);
    let prob_child = store.resolve_page("概率论/随机变量").unwrap();
    assert_eq!(prob_child.name, "随机变量");
}

#[test]
fn import_obsidian_vault_handles_folders_wikilinks_callouts_images_and_skips_dotdirs() {
    let dir = tempdir().unwrap();
    let vault = dir.path().join("MyVault");
    fs::create_dir_all(vault.join(".obsidian")).unwrap();
    fs::create_dir_all(vault.join(".git")).unwrap();
    fs::create_dir_all(vault.join("线代/矩阵")).unwrap();
    fs::create_dir_all(vault.join("attachments")).unwrap();

    // Ignored metadata inside .obsidian/.git must never be imported.
    fs::write(vault.join(".obsidian/config.md"), "# Should be skipped").unwrap();
    fs::write(vault.join(".git/README.md"), "# Should be skipped").unwrap();

    let img_bytes = b"\x89PNG\r\n\x1a\nOBSIDIAN_EIGEN_FIG";
    fs::write(vault.join("attachments/eigen.png"), img_bytes).unwrap();

    // Folder note `线代/线代.md` represents the `线代` folder directly.
    fs::write(
        vault.join("线代/线代.md"),
        r#"---
title: 线性代数总纲
---

> [!warning]- 易错警告
> 特征向量绝不能为零向量！

先看 [[特征值与对角化|对角化笔记]]，以及孤立页链接：

[[特征值与对角化]]
"#,
    )
    .unwrap();

    fs::write(
        vault.join("线代/矩阵/特征值与对角化.md"),
        r#"# 特征值与对角化

$$
A\alpha = \lambda \alpha
$$

![[eigen.png|特征向量示意图]]

| 矩阵性质 | 判定条件 |
| --- | --- |
| 可逆 | $|A| \neq 0$ |
| 正定 | $\lambda_i > 0$ |
"#,
    )
    .unwrap();

    let mut store = NotebookStore::open_in_memory().unwrap();
    let res = store
        .import_obsidian(&vault, &ImportOptions::default())
        .unwrap();

    assert_eq!(res.format, "obsidian");
    // Pages: `线代` (from folder note), `矩阵` (synthetic folder), `特征值与对角化` = 3 pages.
    assert_eq!(res.imported_pages, 3);
    assert_eq!(res.imported_assets, 1);

    // Ensure `.obsidian` / `.git` files were skipped.
    assert!(store.resolve_page("config").is_err());
    assert!(store.resolve_page("README").is_err());

    let p_la = store.resolve_page("线代").unwrap();
    let p_eigen = store.resolve_page("线代/矩阵/特征值与对角化").unwrap();

    // Obsidian foldable callout (`> [!warning]-`) + wikilink resolution!
    let la_blocks = store.get_page_blocks(&p_la.id).unwrap();
    let callout = la_blocks
        .iter()
        .find(|b| b.block_type == "callout")
        .unwrap();
    assert_eq!(
        callout
            .props_value()
            .get("bg_color")
            .and_then(|v| v.as_str()),
        Some("yellow")
    );
    assert_eq!(
        callout
            .props_value()
            .get("collapsed")
            .and_then(|v| v.as_bool()),
        Some(true)
    );
    assert!(la_blocks.iter().any(|b| b
        .content_json
        .contains(&format!("nb-page://{}", p_eigen.id))));
    assert!(la_blocks.iter().any(|b| {
        b.block_type == "subpage_link"
            && b.props_value()
                .get("target_page_id")
                .and_then(|v| v.as_str())
                == Some(p_eigen.id.as_str())
    }));

    // Embedded `![[eigen.png]]` resolved from vault `attachments/` directory & table with `|A|` math preserved!
    let eigen_blocks = store.get_page_blocks(&p_eigen.id).unwrap();
    let img = eigen_blocks
        .iter()
        .find(|b| b.block_type == "image")
        .unwrap();
    let hash = img
        .props_value()
        .get("asset_hash")
        .and_then(|v| v.as_str())
        .unwrap()
        .to_string();
    assert_eq!(store.get_asset(&hash).unwrap().data, img_bytes);
    let tbl = eigen_blocks
        .iter()
        .find(|b| b.block_type == "table")
        .unwrap();
    assert!(tbl.plain_text.contains("|A|"));
}

#[test]
fn import_external_nb_remaps_all_ids_rewrites_internal_links_and_dedups_assets() {
    let dir = tempdir().unwrap();
    let src_nb_path = dir.path().join("shared_pack.nb");

    // Create a standalone source `.nb` pack with parent/child pages, internal link, and asset.
    let asset_bytes = b"EXTERNAL_NB_PACK_PNG_DATA";
    let (orig_parent_id, orig_child_id, asset_hash) = {
        let mut src = NotebookStore::open_file(&src_nb_path, None).unwrap();
        let g = src
            .create_group(CreateGroupInput {
                name: "分享包分组".into(),
                sort_order: None,
            })
            .unwrap();
        let parent = src
            .create_page(CreatePageInput {
                name: "总目录".into(),
                group_id: g.id.clone(),
                parent_id: None,
                sort_order: None,
                icon: Some("📚".into()),
                full_width: Some(true),
            })
            .unwrap();
        let child = src
            .create_page(CreatePageInput {
                name: "附录公式".into(),
                group_id: g.id.clone(),
                parent_id: Some(parent.id.clone()),
                sort_order: None,
                icon: None,
                full_width: None,
            })
            .unwrap();
        let meta = src
            .put_asset(asset_bytes, "image/png", Some("pack.png"))
            .unwrap();
        src.save_page_blocks(SavePageBlocksInput {
            page_id: parent.id.clone(),
            expected_version: parent.version,
            blocks: vec![
                BlockUpsertInput {
                    id: Some("bk_orig_link".into()),
                    parent_block_id: None,
                    block_type: "subpage_link".into(),
                    sort_order: 1000.0,
                    props_json: json!({ "target_page_id": child.id, "target_page_name": child.name })
                        .to_string(),
                    content_json: json!([{ "type": "text", "text": "附录公式" }]).to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_orig_inline".into()),
                    parent_block_id: None,
                    block_type: "paragraph".into(),
                    sort_order: 2000.0,
                    props_json: "{}".into(),
                    content_json: json!([{
                        "type": "text",
                        "text": "跳转附录",
                        "marks": [{ "type": "link", "attrs": { "href": format!("nb-page://{}", child.id) } }]
                    }])
                    .to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_orig_img".into()),
                    parent_block_id: None,
                    block_type: "image".into(),
                    sort_order: 3000.0,
                    props_json: json!({ "asset_hash": meta.hash }).to_string(),
                    content_json: "[]".into(),
                    plain_text: Some("配图".into()),
                },
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();
        (parent.id, child.id, meta.hash)
    };

    // Import into a target notebook under a specific target parent page, TWICE, proving zero ID collisions!
    let mut dest = NotebookStore::open_in_memory().unwrap();
    let dest_g = dest
        .create_group(CreateGroupInput {
            name: "我的主库".into(),
            sort_order: None,
        })
        .unwrap();
    let host_page = dest
        .create_page(CreatePageInput {
            name: "导入收件箱".into(),
            group_id: dest_g.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    let imp1 = dest
        .import_notebook_file(
            &src_nb_path,
            &ImportOptions {
                target_group_id: Some(dest_g.id.clone()),
                target_parent_page_id: Some(host_page.id.clone()),
                group_name: None,
            },
        )
        .unwrap();
    assert_eq!(imp1.imported_pages, 2);
    assert_eq!(imp1.imported_blocks, 3);
    assert_eq!(imp1.imported_assets, 1);

    let new_root_id = imp1.root_page_ids[0].clone();
    assert_ne!(
        new_root_id, orig_parent_id,
        "page_id must be freshly remapped"
    );
    let new_root = dest.get_page(&new_root_id).unwrap();
    assert_eq!(new_root.parent_id.as_deref(), Some(host_page.id.as_str()));
    assert!(new_root.full_width);

    let new_child = dest.resolve_page("导入收件箱/总目录/附录公式").unwrap();
    assert_ne!(new_child.id, orig_child_id);

    // Internal links inside imported blocks must point to `new_child.id`, NOT `orig_child_id`!
    let blocks = dest.get_page_blocks(&new_root.id).unwrap();
    assert!(
        !blocks.iter().any(|b| b.id == "bk_orig_link"),
        "block_id must be remapped"
    );
    let link_blk = blocks
        .iter()
        .find(|b| b.block_type == "subpage_link")
        .unwrap();
    assert_eq!(
        link_blk
            .props_value()
            .get("target_page_id")
            .and_then(|v| v.as_str()),
        Some(new_child.id.as_str())
    );
    let para_blk = blocks.iter().find(|b| b.block_type == "paragraph").unwrap();
    assert!(para_blk
        .content_json
        .contains(&format!("nb-page://{}", new_child.id)));
    assert!(!para_blk.content_json.contains(&orig_child_id));
    assert_eq!(dest.get_asset(&asset_hash).unwrap().data, asset_bytes);

    // Second import into the same notebook must also succeed without any PK collision!
    let imp2 = dest
        .import_notebook_file(
            &src_nb_path,
            &ImportOptions {
                group_name: Some("第二次导入".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(imp2.imported_pages, 2);
    assert_ne!(imp2.root_page_ids[0], new_root_id);
}

#[test]
fn export_markdown_and_standalone_offline_html_preserve_all_blocks_assets_and_embeds() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "核心知识".into(),
            sort_order: None,
        })
        .unwrap();
    let root = store
        .create_page(CreatePageInput {
            name: "信号与系统".into(),
            group_id: g.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: Some("📡".into()),
            full_width: None,
        })
        .unwrap();
    let child = store
        .create_page(CreatePageInput {
            name: "傅里叶变换".into(),
            group_id: g.id.clone(),
            parent_id: Some(root.id.clone()),
            sort_order: None,
            icon: None,
            full_width: None,
        })
        .unwrap();

    let png = b"\x89PNG\r\n\x1a\nSIGNAL_SPECTRUM_BYTES";
    let asset = store
        .put_asset(png, "image/png", Some("spectrum.png"))
        .unwrap();
    let html_tpl = store
        .generate_html_template(&HtmlTemplateRequest {
            title: Some("正弦波演示".into()),
            width_pct: 95,
            width_mode: HtmlWidthMode::ContentPct,
            height_mode: HtmlHeightMode::AspectRatio,
            aspect_ratio: Some("16:9".into()),
            viewport_height_pct: None,
            theme: Some("light".into()),
            allow_external_cdn: false,
        })
        .unwrap();

    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: root.id.clone(),
            expected_version: root.version,
            blocks: vec![
                BlockUpsertInput {
                    id: Some("bk_th".into()),
                    parent_block_id: None,
                    block_type: "toggle_heading".into(),
                    sort_order: 1000.0,
                    props_json: json!({ "level": 2, "collapsed": true }).to_string(),
                    content_json: json!([{ "type": "text", "text": "核心公式折叠" }]).to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_math".into()),
                    parent_block_id: Some("bk_th".into()),
                    block_type: "math_block".into(),
                    sort_order: 1000.0,
                    props_json: json!({ "latex": r"F(\omega) = \int_{-\infty}^{\infty} f(t)e^{-j\omega t}\,dt" })
                        .to_string(),
                    content_json: "[]".into(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_callout".into()),
                    parent_block_id: None,
                    block_type: "callout".into(),
                    sort_order: 2000.0,
                    props_json: json!({ "icon": "💡", "bg_color": "blue" }).to_string(),
                    content_json: json!([{ "type": "text", "text": "频域卷积定理" }]).to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_img".into()),
                    parent_block_id: None,
                    block_type: "image".into(),
                    sort_order: 3000.0,
                    props_json: json!({ "asset_hash": asset.hash, "caption": "频谱图", "width_pct": 85 })
                        .to_string(),
                    content_json: "[]".into(),
                    plain_text: Some("频谱图".into()),
                },
                BlockUpsertInput {
                    id: Some("bk_embed".into()),
                    parent_block_id: None,
                    block_type: "html_embed".into(),
                    sort_order: 4000.0,
                    props_json: json!({ "html_embed": html_tpl.block_props }).to_string(),
                    content_json: "[]".into(),
                    plain_text: Some("正弦波演示".into()),
                },
                BlockUpsertInput {
                    id: Some("bk_link".into()),
                    parent_block_id: None,
                    block_type: "subpage_link".into(),
                    sort_order: 5000.0,
                    props_json: json!({ "target_page_id": child.id, "target_page_name": child.name })
                        .to_string(),
                    content_json: json!([{ "type": "text", "text": "傅里叶变换" }]).to_string(),
                    plain_text: None,
                },
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    // 1. Markdown Export (with relative `assets/` directory & links).
    let md_dir = dir.path().join("md_export");
    let md_res = store
        .export_markdown(
            &md_dir,
            &MarkdownExportOptions {
                root_page_identifier: Some("信号与系统".into()),
                include_children: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(md_res.format, "markdown");
    assert_eq!(md_res.page_count, 2);
    assert_eq!(md_res.asset_count, 1);

    let root_md_content = fs::read_to_string(md_dir.join("信号与系统.md")).unwrap();
    assert!(root_md_content.contains("<details>"));
    assert!(root_md_content.contains(r"F(\omega)"));
    assert!(root_md_content.contains("> [!tip]"));
    assert!(root_md_content.contains("assets/"));
    assert!(root_md_content.contains("[傅里叶变换](信号与系统/傅里叶变换.md)"));
    assert!(md_dir.join("信号与系统/傅里叶变换.md").exists());

    // 2. Standalone Offline Static HTML Export.
    let html_file = dir.path().join("html_export/signal_book.html");
    let html_res = store
        .export_html(
            &html_file,
            &HtmlExportOptions {
                root_page_identifier: Some("信号与系统".into()),
                include_children: true,
                initial_theme: Some("light".into()),
                title: None,
            },
        )
        .unwrap();
    assert_eq!(html_res.format, "html");
    assert_eq!(html_res.page_count, 2);
    assert_eq!(html_res.asset_count, 1);

    let html_content = fs::read_to_string(&html_file).unwrap();
    assert!(html_content.contains("<!DOCTYPE html>"));
    assert!(
        html_content.contains(r#"<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,"#)
    );
    assert!(html_content.contains("fill='%23161922'"));
    assert!(html_content.contains("fill='%2360A5FA'"));
    assert!(html_content.contains(r#"<span class="nb-brand"><svg class="nb-brand-mark""#));
    assert!(html_content.contains(r#"width="20" height="20""#));
    assert!(html_content.contains("nb-theme-toggle"));
    assert!(html_content.contains("nb-expand-all"));
    assert!(html_content.contains("<details id=\"blk-bk_th\""));
    assert!(html_content.contains("data-latex="));
    assert!(html_content.contains("data:image/png;base64,"));
    assert!(html_content.contains(r#"sandbox="allow-scripts allow-forms allow-popups""#));
    assert!(html_content.contains("srcdoc="));
    assert!(!html_content.contains("allow-same-origin"));

    // 3. Single-page export (exclude descendant pages) for Markdown, HTML, and `.nb`.
    let child_png = b"\x89PNG\r\n\x1a\nCHILD_ONLY_IMAGE_DATA";
    let child_asset = store
        .put_asset(child_png, "image/png", Some("child_only.png"))
        .unwrap();
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: child.id.clone(),
            expected_version: child.version,
            blocks: vec![BlockUpsertInput {
                id: Some("bk_child_img".into()),
                parent_block_id: None,
                block_type: "image".into(),
                sort_order: 1000.0,
                props_json: json!({ "asset_hash": child_asset.hash, "caption": "仅子页图" })
                    .to_string(),
                content_json: "[]".into(),
                plain_text: Some("仅子页图".into()),
            }],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    let single_md_dir = dir.path().join("single_md_export");
    let single_md_res = store
        .export_markdown(
            &single_md_dir,
            &MarkdownExportOptions {
                root_page_identifier: Some("信号与系统".into()),
                include_children: false,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(single_md_res.page_count, 1);
    assert_eq!(single_md_res.asset_count, 1);
    assert!(single_md_dir.join("信号与系统.md").is_file());
    assert!(!single_md_dir.join("信号与系统").exists());

    let single_html_file = dir.path().join("single_html_export/signal_only.html");
    let single_html_res = store
        .export_html(
            &single_html_file,
            &HtmlExportOptions {
                root_page_identifier: Some("信号与系统".into()),
                include_children: false,
                initial_theme: Some("light".into()),
                title: None,
            },
        )
        .unwrap();
    assert_eq!(single_html_res.page_count, 1);
    assert_eq!(single_html_res.asset_count, 1);
    let single_html = fs::read_to_string(&single_html_file).unwrap();
    assert!(!single_html.contains("<aside class=\"nb-sidebar\""));
    assert!(!single_html.contains("class=\"nb-shell has-sidebar\""));
    assert!(!single_html.contains("仅子页图"));
    assert_eq!(single_html.matches("<article class=\"nb-article").count(), 1);
    assert!(single_html.contains("<title>信号与系统</title>"));

    let single_nb_file = dir.path().join("single_page.nb");
    let single_nb_res = store
        .export_single_page(&root.id, &single_nb_file)
        .unwrap();
    assert_eq!(single_nb_res.page_count, 1);
    assert_eq!(single_nb_res.asset_count, 1);
    let single_nb_store = NotebookStore::open_file_read_only(&single_nb_file).unwrap();
    let exported_pages = single_nb_store.list_pages(false).unwrap();
    assert_eq!(exported_pages.len(), 1);
    assert_eq!(exported_pages[0].name, "信号与系统");
}

/// Synthesize a 100KB+ postgraduate math / linear algebra long note (200+ LaTeX formulas,
/// 4-level nested collapsible toggle headings, and tables with inline LaTeX), then benchmark
/// import, lazy-load open, FTS5 global search, collapsed-penetrating in-page search, and
/// offline static HTML export while asserting zero data loss.
#[test]
fn stress_benchmark_100kb_math_note_zero_data_loss() {
    let dir = tempdir().unwrap();
    let vault = dir.path().join("StressVault");
    fs::create_dir_all(&vault).unwrap();

    // Synthesize a 100KB+ realistic math document with 4-level nested `<details>` toggle headings,
    // 220+ LaTeX formulas (inline + display), and formula-bearing tables.
    let mut doc = String::with_capacity(140_000);
    doc.push_str("# 考研数学一 · 高等数学与线性代数全量压测笔记\n\n");
    doc.push_str("> [!note] 压测说明\n> 本文档包含 4 级嵌套折叠标题、220+ 个 LaTeX 公式与多张含公式表格。\n\n");

    let mut expected_formula_count = 0_usize;
    for ch in 1..=10 {
        doc.push_str(&format!(
            "<details>\n<summary><h1>第 {ch} 章 多元微积分与矩阵分解专题</h1></summary>\n\n"
        ));
        for sec in 1..=2 {
            doc.push_str(&format!(
                "<details>\n<summary><h2>{ch}.{sec} 泰勒展开、特征值与二次型定理</h2></summary>\n\n"
            ));
            for sub in 1..=2 {
                doc.push_str(&format!(
                    "<details>\n<summary><h3>{ch}.{sec}.{sub} 关键推导与典型例题</h3></summary>\n\n"
                ));
                doc.push_str(&format!(
                    "<details>\n<summary><h4>{ch}.{sec}.{sub}.1 深层四级证明折叠块</h4></summary>\n\n"
                ));
                // 5 formulas + table + rich prose per 4th-level leaf => 10 * 2 * 2 * 5 = 200+ display/inline formulas!
                for k in 1..=5 {
                    expected_formula_count += 1;
                    doc.push_str(&format!(
                        "例题 {ch}-{sec}-{sub}-{k}：考虑函数 $f_{{{ch},{k}}}(x,y) = \\frac{{\\sin({ch}x) + e^{{-{k}y}}}}{{1 + x^2 + y^2}}$ 在区域 $D_{{{ch}}}$ 上的性质，利用拉格朗日乘数法与雅可比矩阵计算其极值与积分，并检验矩阵 $A_{{{ch},{k}}}$ 的相似对角化条件与正交变换。\n\n"
                    ));
                    doc.push_str(&format!(
                        "$$\n\\iint_{{D_{{{ch},{k}}}}} \\left(\\frac{{\\partial Q}}{{\\partial x}} - \\frac{{\\partial P}}{{\\partial y}}\\right)\\,dx\\,dy = \\oint_{{\\partial D_{{{ch},{k}}}}} P\\,dx + Q\\,dy + \\sum_{{n=1}}^{{\\infty}} \\frac{{(-1)^n x^{{2n+{k}}}}}{{(2n+{k})!}}\n$$\n\n"
                    ));
                }
                doc.push_str("| 矩阵类型 | 特征值性质 | 典型公式 |\n| --- | --- | --- |\n");
                doc.push_str(&format!(
                    "| 实对称矩阵 $A_{{{ch}}}$ | 特征值全为实数 | $Q^T A_{{{ch}}} Q = \\Lambda$ |\n"
                ));
                doc.push_str(&format!(
                    "| 正交矩阵 $Q_{{{sec}}}$ | $|\\lambda_i| = 1$ | $Q_{{{sec}}}^T Q_{{{sec}}} = E$ |\n\n"
                ));
                doc.push_str(&format!(
                    "深层压测哨兵标记：STRESS_SENTINEL_CH{ch}_SEC{sec}_SUB{sub}\n\n"
                ));
                doc.push_str("</details>\n\n</details>\n\n");
            }
            doc.push_str("</details>\n\n");
        }
        doc.push_str("</details>\n\n");
    }

    assert!(
        doc.len() >= 100 * 1024,
        "Synthesized stress fixture must be >= 100KB, got {} bytes",
        doc.len()
    );
    assert!(expected_formula_count >= 200);
    fs::write(vault.join("考研数学全量压测.md"), &doc).unwrap();

    let paths = PortablePaths::from_base_dir(dir.path().join("stress_app"));
    let mut store = NotebookStore::open_portable(paths).unwrap();

    // 1. Measure Obsidian import of 100KB+ note.
    let t_import = Instant::now();
    let imp = store
        .import_obsidian(&vault, &ImportOptions::default())
        .unwrap();
    let import_ms = t_import.elapsed().as_millis();
    assert_eq!(imp.imported_pages, 1);

    let page_id = imp.root_page_ids[0].clone();
    let all_blocks = store.get_page_blocks(&page_id).unwrap();
    let math_block_count = all_blocks
        .iter()
        .filter(|b| b.block_type == "math_block")
        .count();
    let table_block_count = all_blocks
        .iter()
        .filter(|b| b.block_type == "table")
        .count();
    let h4_toggle_count = all_blocks
        .iter()
        .filter(|b| {
            b.block_type == "toggle_heading"
                && b.props_value().get("level").and_then(|v| v.as_u64()) == Some(4)
        })
        .count();
    assert_eq!(math_block_count, 200, "Zero math_blocks lost");
    assert_eq!(table_block_count, 40, "Zero tables lost");
    assert_eq!(
        h4_toggle_count, 40,
        "All 40 4th-level nested toggle headings preserved"
    );

    // 2. Measure lazy-load open (all 10 top-level H1 toggle headings collapsed -> loads only roots!).
    let t_lazy = Instant::now();
    let lazy_blocks = store.get_page_blocks_lazy(&page_id).unwrap();
    let lazy_ms = t_lazy.elapsed().as_millis();
    assert!(
        lazy_blocks.len() <= 15,
        "Lazy load should fetch only top-level blocks, got {}",
        lazy_blocks.len()
    );
    assert!(all_blocks.len() > 500);

    // 3. Measure FTS5 global search hitting deep 4th-level collapsed block.
    let t_fts = Instant::now();
    let fts_hits = store
        .search_global("STRESS_SENTINEL_CH10_SEC2_SUB2", SearchOptions::default())
        .unwrap();
    let fts_ms = t_fts.elapsed().as_millis();
    assert_eq!(fts_hits.len(), 1);
    assert_eq!(
        fts_hits[0].ancestor_block_ids.len(),
        4,
        "Hit must report all 4 nested collapsible ancestors"
    );

    // 4. Measure collapsed-penetrating in-page search (`Ctrl+F`).
    let t_inpage = Instant::now();
    let in_page = store
        .search_in_page(&page_id, "STRESS_SENTINEL_CH", false)
        .unwrap();
    let inpage_ms = t_inpage.elapsed().as_millis();
    assert_eq!(in_page.total_matches, 40);
    assert!(in_page.matches.iter().all(|m| m.inside_collapsed));

    // 5. Measure offline static HTML export of the 100KB+ math note.
    let html_out = dir.path().join("stress_export.html");
    let t_html = Instant::now();
    let html_res = store
        .export_html(
            &html_out,
            &HtmlExportOptions {
                root_page_identifier: Some(page_id.clone()),
                include_children: true,
                initial_theme: Some("light".into()),
                title: None,
            },
        )
        .unwrap();
    let html_ms = t_html.elapsed().as_millis();
    assert_eq!(html_res.block_count, all_blocks.len());
    let exported_html = fs::read_to_string(&html_out).unwrap();
    assert!(exported_html.contains("STRESS_SENTINEL_CH10_SEC2_SUB2"));
    assert!(exported_html.contains("STRESS_SENTINEL_CH1_SEC1_SUB1"));

    eprintln!(
        "[100KB+ Stress Benchmark] doc={}KB blocks={} math_blocks={} lazy_loaded={} | import={}ms lazy_open={}ms fts5={}ms in_page={}ms html_export={}ms",
        doc.len() / 1024,
        all_blocks.len(),
        math_block_count,
        lazy_blocks.len(),
        import_ms,
        lazy_ms,
        fts_ms,
        inpage_ms,
        html_ms
    );

    // Sanity upper bounds ensuring snappy local performance.
    assert!(lazy_ms < 200, "Lazy open took too long: {lazy_ms}ms");
    assert!(fts_ms < 500, "FTS5 search took too long: {fts_ms}ms");
    assert!(
        inpage_ms < 500,
        "In-page search took too long: {inpage_ms}ms"
    );
}

#[test]
fn export_html_sanitizes_xss_css_and_notion_zip_blocks_dotdot_traversal() {
    let dir = tempdir().unwrap();

    // 1. Verify HTML export blocks javascript:/data:text/html XSS, CSS color injection, and bad aspect_ratio.
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "安全测试".into(),
            sort_order: None,
        })
        .unwrap();
    let p = store
        .create_page(CreatePageInput {
            name: "安全边界".into(),
            group_id: g.id,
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
                BlockUpsertInput {
                    id: Some("bk_xss_link".into()),
                    parent_block_id: None,
                    block_type: "paragraph".into(),
                    sort_order: 1000.0,
                    props_json: "{}".into(),
                    content_json: json!([
                        {
                            "type": "text",
                            "text": "恶意链接",
                            "marks": [{ "type": "link", "attrs": { "href": "javascript:alert(1)" } }]
                        },
                        {
                            "type": "text",
                            "text": "安全链接",
                            "marks": [{ "type": "link", "attrs": { "href": "https://example.com" } }]
                        },
                        {
                            "type": "text",
                            "text": "恶意色值",
                            "marks": [{ "type": "textStyle", "attrs": { "color": "red;background:url(javascript:alert(1))" } }]
                        },
                        {
                            "type": "text",
                            "text": "合法色值",
                            "marks": [{ "type": "textStyle", "attrs": { "color": "#2563eb" } }]
                        }
                    ])
                    .to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_xss_img".into()),
                    parent_block_id: None,
                    block_type: "image".into(),
                    sort_order: 2000.0,
                    props_json: json!({ "src": "data:text/html,<script>alert(1)</script>", "caption": "bad" })
                        .to_string(),
                    content_json: "[]".into(),
                    plain_text: Some("bad".into()),
                },
                BlockUpsertInput {
                    id: Some("bk_xss_embed".into()),
                    parent_block_id: None,
                    block_type: "html_embed".into(),
                    sort_order: 3000.0,
                    props_json: json!({
                        "html_embed": {
                            "title": "Embed",
                            "html": "<!doctype html><html><head></head><body>Hi</body></html>",
                            "width_mode": "content_pct",
                            "width_pct": 100,
                            "height_mode": "aspect_ratio",
                            "aspect_ratio": "16:9;position:fixed"
                        }
                    })
                    .to_string(),
                    content_json: "[]".into(),
                    plain_text: Some("Embed".into()),
                },
                BlockUpsertInput {
                    id: Some("bk_inline_toc".into()),
                    parent_block_id: None,
                    block_type: "toc".into(),
                    sort_order: 4000.0,
                    props_json: "{}".into(),
                    content_json: "[]".into(),
                    plain_text: None,
                },
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    let out_html = dir.path().join("safe.html");
    store
        .export_html(
            &out_html,
            &HtmlExportOptions {
                root_page_identifier: Some(p.id),
                include_children: true,
                initial_theme: Some("light".into()),
                title: None,
            },
        )
        .unwrap();
    let html = fs::read_to_string(&out_html).unwrap();

    assert!(!html.contains("javascript:alert(1)"));
    assert!(!html.contains("data:text/html"));
    assert!(!html.contains("position:fixed"));
    assert!(html.contains("href=\"https://example.com\""));
    assert!(html.contains("style=\"color:#2563eb\""));
    assert!(html.contains("aspect-ratio: 16 / 9;"));
    assert!(html.contains("nb-export-theme-bridge"));
    assert!(html.contains("EMBED_THEME_TOKENS"));
    assert!(html.contains("data-toc-target"));

    // 2. Verify Notion ZIP path traversal entries (`../escape.md`) are rejected with zero `..` pages.
    let zip_path = dir.path().join("traversal.zip");
    {
        let file = fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(file);
        let opt = SimpleFileOptions::default();
        zip.start_file("../escape.md", opt).unwrap();
        zip.write_all(b"# Escaped").unwrap();
        zip.start_file("sub/../../escape2.md", opt).unwrap();
        zip.write_all(b"# Escaped 2").unwrap();
        zip.start_file("合法页面 11112222333344445555666677778888.md", opt)
            .unwrap();
        zip.write_all(b"# OK").unwrap();
        zip.finish().unwrap();
    }

    let imp = store
        .import_notion(
            &zip_path,
            &ImportOptions {
                group_name: Some("路径穿越测试".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(imp.imported_pages, 1);
    assert!(store.resolve_page("..").is_err());
    assert!(store.resolve_page("escape").is_err());
    assert!(store.resolve_page("合法页面").is_ok());
}

#[test]
fn export_html_renders_safe_http_icons_as_square_img_and_blocks_dangerous_icon_schemes() {
    let dir = tempdir().unwrap();
    let mut store = NotebookStore::open_in_memory().unwrap();
    let g = store
        .create_group(CreateGroupInput {
            name: "图标测试".into(),
            sort_order: None,
        })
        .unwrap();

    // 1. Page with safe https:// icon URL containing query `&` and attribute-breaking quotes.
    let https_icon = r#"https://cdn.example.com/icons/math.png?v=1&tag="a'<b>"#;
    let p_https = store
        .create_page(CreatePageInput {
            name: "HTTPS图标页".into(),
            group_id: g.id.clone(),
            parent_id: None,
            sort_order: None,
            icon: Some(https_icon.into()),
            full_width: None,
        })
        .unwrap();

    // 2. Child page with safe http:// icon URL (also linked from parent via subpage_link).
    let http_icon = "http://assets.example.org/badge.svg?size=64&theme=light";
    let p_http = store
        .create_page(CreatePageInput {
            name: "HTTP子页面".into(),
            group_id: g.id.clone(),
            parent_id: Some(p_https.id.clone()),
            sort_order: None,
            icon: Some(http_icon.into()),
            full_width: None,
        })
        .unwrap();

    // 3. Sibling page with dangerous javascript: scheme icon (must never become <img> or raw JS).
    let p_js = store
        .create_page(CreatePageInput {
            name: "非法协议页".into(),
            group_id: g.id.clone(),
            parent_id: Some(p_https.id.clone()),
            sort_order: None,
            icon: Some("javascript:alert(1)".into()),
            full_width: None,
        })
        .unwrap();

    // 4. Sibling page with data:image/svg+xml scheme icon (must also be blocked from <img>).
    let p_data = store
        .create_page(CreatePageInput {
            name: "Data协议页".into(),
            group_id: g.id.clone(),
            parent_id: Some(p_https.id.clone()),
            sort_order: None,
            icon: Some("data:image/svg+xml,<svg onload=alert(1)>".into()),
            full_width: None,
        })
        .unwrap();

    // 5. Sibling page with normal system Emoji icon.
    let _p_emoji = store
        .create_page(CreatePageInput {
            name: "Emoji图标页".into(),
            group_id: g.id.clone(),
            parent_id: Some(p_https.id.clone()),
            sort_order: None,
            icon: Some("🚀".into()),
            full_width: None,
        })
        .unwrap();

    // Attach subpage_link blocks to root page pointing at HTTP & dangerous-icon children.
    store
        .save_page_blocks(SavePageBlocksInput {
            page_id: p_https.id.clone(),
            expected_version: p_https.version,
            blocks: vec![
                BlockUpsertInput {
                    id: Some("bk_sub_http".into()),
                    parent_block_id: None,
                    block_type: "subpage_link".into(),
                    sort_order: 1000.0,
                    props_json:
                        json!({ "target_page_id": p_http.id, "target_page_name": p_http.name })
                            .to_string(),
                    content_json: json!([{ "type": "text", "text": "HTTP子页面" }]).to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_sub_js".into()),
                    parent_block_id: None,
                    block_type: "subpage_link".into(),
                    sort_order: 2000.0,
                    props_json: json!({ "target_page_id": p_js.id, "target_page_name": p_js.name })
                        .to_string(),
                    content_json: json!([{ "type": "text", "text": "非法协议页" }]).to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_sub_data".into()),
                    parent_block_id: None,
                    block_type: "subpage_link".into(),
                    sort_order: 3000.0,
                    props_json:
                        json!({ "target_page_id": p_data.id, "target_page_name": p_data.name })
                            .to_string(),
                    content_json: json!([{ "type": "text", "text": "Data协议页" }]).to_string(),
                    plain_text: None,
                },
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    let out_html = dir.path().join("icons.html");
    store
        .export_html(
            &out_html,
            &HtmlExportOptions {
                root_page_identifier: Some(p_https.id),
                include_children: true,
                initial_theme: Some("light".into()),
                title: None,
            },
        )
        .unwrap();

    let html = fs::read_to_string(&out_html).unwrap();

    // Escaped https:// icon rendered as 1:1 <img> with no-referrer and strict attribute escaping.
    let expected_https_escaped =
        r#"src="https://cdn.example.com/icons/math.png?v=1&amp;tag=&quot;a&#39;&lt;b&gt;""#;
    assert!(
        html.contains(expected_https_escaped),
        "Expected escaped https icon img src in HTML"
    );
    assert!(html.contains(r#"class="nb-icon-img""#));
    assert!(html.contains(r#"referrerpolicy="no-referrer""#));
    assert!(html.contains("aspect-ratio: 1 / 1;"));
    assert!(html.contains("object-fit: contain;"));

    // Escaped http:// icon appears in sidebar, page header, and subpage_link card (3 times).
    let expected_http_escaped =
        r#"src="http://assets.example.org/badge.svg?size=64&amp;theme=light""#;
    assert_eq!(
        html.matches(expected_http_escaped).count(),
        3,
        "http:// icon should render in sidebar nav, page header, and subpage_link card"
    );

    // Emoji icon renders as escaped text inside 1:1 icon box (not as <img>).
    assert!(html.contains(r#"<span class="nb-page-icon nb-icon-box" aria-hidden="true">🚀</span>"#));

    // Dangerous schemes must never appear in exported HTML body or any img src.
    let body_html = html
        .split_once("<body>")
        .map(|(_, body)| body)
        .expect("exported HTML must have <body>");
    assert!(!html.contains("javascript:alert(1)"));
    assert!(!html.contains(r#"src="data:image/svg+xml"#));
    assert!(!body_html.contains("data:image/svg+xml"));
    assert!(!html.contains("onload=alert(1)"));
}

#[test]
fn export_html_preserves_custom_highlight_and_block_bg_colors() {
    let dir = tempdir().unwrap();
    let paths = PortablePaths::from_base_dir(dir.path());
    let mut store = NotebookStore::open_portable(paths).unwrap();

    let group = store
        .create_group(CreateGroupInput {
            name: "测试分组".into(),
            sort_order: None,
        })
        .unwrap();
    let page = store
        .create_page(CreatePageInput {
            name: "Custom Colors Export".into(),
            group_id: group.id.clone(),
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
            blocks: vec![
                BlockUpsertInput {
                    id: Some("bk_hl".into()),
                    parent_block_id: None,
                    block_type: "paragraph".into(),
                    sort_order: 1000.0,
                    props_json: "{}".into(),
                    content_json: json!([
                        {
                            "type": "text",
                            "text": "自定义高亮",
                            "marks": [
                                { "type": "highlight", "attrs": { "color": "rgba(16, 185, 129, 0.34)" } },
                                { "type": "textStyle", "attrs": { "color": "#e11d48" } }
                            ]
                        }
                    ])
                    .to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_callout_custom".into()),
                    parent_block_id: None,
                    block_type: "callout".into(),
                    sort_order: 2000.0,
                    props_json: json!({ "icon": "✦", "bg_color": "#8B5CF6" }).to_string(),
                    content_json: json!([{ "type": "text", "text": "自定义底色提示框" }]).to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_quote_pastel".into()),
                    parent_block_id: None,
                    block_type: "quote".into(),
                    sort_order: 3000.0,
                    props_json: json!({ "bg_color": "#fef08a" }).to_string(),
                    content_json: json!([{ "type": "text", "text": "浅黄粉彩引用块" }]).to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_code_custom".into()),
                    parent_block_id: None,
                    block_type: "code_block".into(),
                    sort_order: 4000.0,
                    props_json: json!({ "language": "rust", "bg_color": "#10b981" }).to_string(),
                    content_json: json!([{ "type": "text", "text": "fn main() {}" }]).to_string(),
                    plain_text: None,
                },
                BlockUpsertInput {
                    id: Some("bk_math_custom".into()),
                    parent_block_id: None,
                    block_type: "math_block".into(),
                    sort_order: 5000.0,
                    props_json: json!({ "latex": "E=mc^2", "bg_color": "#0ea5e9" }).to_string(),
                    content_json: "[]".into(),
                    plain_text: Some("E=mc^2".into()),
                },
                BlockUpsertInput {
                    id: Some("bk_quote_evil".into()),
                    parent_block_id: None,
                    block_type: "quote".into(),
                    sort_order: 6000.0,
                    props_json: json!({ "bg_color": "red;background:url(javascript:alert(1))" })
                        .to_string(),
                    content_json: json!([{ "type": "text", "text": "非法底色回退" }]).to_string(),
                    plain_text: None,
                },
            ],
            source: SnapshotSource::Manual,
            snapshot_note: None,
            force_snapshot: Some(false),
        })
        .unwrap();

    let mut cfg = store.config().clone();
    cfg.block_colors.quote_border = "#d97706".into();
    cfg.block_colors.code_bg = "#0f766e".into();
    store.save_config(cfg).unwrap();

    let out_html = dir.path().join("custom_colors.html");
    store
        .export_html(
            &out_html,
            &HtmlExportOptions {
                root_page_identifier: Some(page.id),
                include_children: false,
                initial_theme: Some("light".into()),
                title: None,
            },
        )
        .unwrap();

    let html = fs::read_to_string(&out_html).unwrap();
    assert!(
        html.contains("--nb-default-quote-bar:#d97706;"),
        "Config block_colors.quote_border should be injected into exported HTML"
    );
    assert!(
        html.contains("--nb-default-code-bg:color-mix(in srgb, #0f766e 14%, var(--nb-bg));"),
        "Config block_colors.code_bg should be injected into exported HTML"
    );
    assert!(
        html.contains(".nb-quote::before"),
        "Exported HTML quote should use symmetric border-radius + ::before left bar"
    );
    assert!(
        html.contains(
            r#"<mark class="nb-mark" style="background-color:rgba(16, 185, 129, 0.34)">"#
        ),
        "Custom highlight background color should be preserved on <mark>"
    );
    assert!(
        html.contains(r#"style="color:#e11d48""#),
        "Custom text color should be preserved on <span>"
    );
    assert!(
        html.contains(
            r#"class="nb-callout nb-bg-custom" data-bg-tone="vivid" style="--nb-custom-bg:#8b5cf6""#
        ),
        "Custom vivid callout hex bg_color should export cleanly"
    );
    assert!(
        html.contains(
            r#"class="nb-quote nb-bg-custom" data-bg-tone="pastel" style="--nb-custom-bg:#fef08a""#
        ),
        "Custom pastel quote hex bg_color should export cleanly"
    );
    assert!(
        html.contains(r#"id="blk-bk_code_custom" class="nb-code-wrap nb-bg-custom" data-bg-tone="vivid" style="--nb-custom-bg:#10b981""#),
        "Custom code_block hex bg_color should export cleanly"
    );
    assert!(
        html.contains(r#"id="blk-bk_math_custom" class="nb-math-block nb-bg-custom" data-latex="E=mc^2" data-bg-tone="vivid" style="--nb-custom-bg:#0ea5e9""#),
        "Custom math_block hex bg_color should export cleanly"
    );
    assert!(
        html.contains(r#"id="blk-bk_quote_evil" class="nb-quote nb-bg-default""#),
        "Invalid bg_color injection payload must fall back to nb-bg-default"
    );
    assert!(!html.contains("url(javascript:alert(1))"));
}
