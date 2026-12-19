use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use notebook_core::{BlockUpsertInput, NotebookStore, SavePageBlocksInput, SnapshotSource};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use tempfile::TempDir;

fn nb_bin() -> &'static str {
    env!("CARGO_BIN_EXE_nb")
}

fn run_nb(args: &[&str], env_base_dir: Option<&Path>) -> Output {
    let mut cmd = Command::new(nb_bin());
    cmd.args(args);
    if let Some(base) = env_base_dir {
        cmd.env("NOTEBOOK_BASE_DIR", base);
    } else {
        cmd.env_remove("NOTEBOOK_BASE_DIR");
    }
    cmd.output().expect("failed to spawn nb executable")
}

fn stdout_str(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).to_string()
}

fn stderr_str(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).to_string()
}

fn parse_stdout_json(out: &Output) -> Value {
    let s = stdout_str(out);
    assert!(
        out.status.success(),
        "expected success, got status={:?}\nstdout:\n{}\nstderr:\n{}",
        out.status.code(),
        s,
        stderr_str(out)
    );
    serde_json::from_str(&s)
        .unwrap_or_else(|e| panic!("invalid JSON stdout: {e}\nraw stdout:\n{s}"))
}

fn parse_stderr_json(out: &Output) -> Value {
    let s = stderr_str(out);
    serde_json::from_str(&s)
        .unwrap_or_else(|e| panic!("invalid JSON stderr: {e}\nraw stderr:\n{s}"))
}

fn read_data_version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA data_version", [], |row| row.get(0))
        .expect("PRAGMA data_version failed")
}

#[test]
fn portable_base_dir_tree_ls_search_and_lazy_get() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();

    // 1. Create root page with inline markdown under a new group via NOTEBOOK_BASE_DIR
    let md_body = "\
# 第一章 极限

常用等价无穷小 $\\sin x \\sim x$，**重点掌握**。

$$
\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1
$$

- 泰勒展开
- 洛必达法则
";
    let out = run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "高数",
            "--group",
            "考研数学",
            "--icon",
            "📐",
            "--markdown",
            md_body,
        ],
        Some(base),
    );
    let created = parse_stdout_json(&out);
    let math_id = created["page"]["id"].as_str().unwrap().to_string();
    assert!(math_id.starts_with("pg_"));
    assert!(created["page"].get("pinned").is_none());
    assert_eq!(created["page"]["full_path"], json!("考研数学/高数"));
    assert_eq!(created["blocks_inserted"], json!(4));

    // Verify portable layout under NOTEBOOK_BASE_DIR/data/notebook.nb
    assert!(base.join("data").join("notebook.nb").exists());

    // 2. Create child page from markdown file
    let md_file = base.join("calculus.md");
    fs::write(
        &md_file,
        "## 微积分重点\n\n泰勒公式在 $x=0$ 处的麦克劳林展开。\n\n```rust\nlet integral = 1.0 / 3.0;\n```\n",
    )
    .unwrap();
    let out = run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "微积分",
            "--parent",
            "高数",
            "--markdown-file",
            md_file.to_str().unwrap(),
        ],
        Some(base),
    );
    let child = parse_stdout_json(&out);
    let child_id = child["page"]["id"].as_str().unwrap().to_string();
    assert_eq!(child["page"]["path"], json!("高数/微积分"));
    assert_eq!(child["page"]["full_path"], json!("考研数学/高数/微积分"));

    // 3. `nb tree --json` returns ultra-lean hierarchy without pin fields
    let tree = parse_stdout_json(&run_nb(&["--json", "tree"], Some(base)));
    assert!(tree.get("pinned").is_none());
    assert_eq!(tree["groups"][0]["name"], json!("考研数学"));
    assert_eq!(tree["groups"][0]["pages"][0]["name"], json!("高数"));
    assert!(tree["groups"][0]["pages"][0].get("pinned").is_none());
    assert_eq!(
        tree["groups"][0]["pages"][0]["children"][0]["path"],
        json!("高数/微积分")
    );
    // Ensure tree nodes do not leak heavy block/timestamp fields
    assert!(tree["groups"][0]["pages"][0].get("created_at").is_none());
    assert!(tree["groups"][0]["pages"][0].get("blocks").is_none());

    // 4. `nb ls` by workspace, group, and parent page
    let ls_parent = parse_stdout_json(&run_nb(&["--json", "ls", "高数"], Some(base)));
    assert_eq!(ls_parent["items"].as_array().unwrap().len(), 1);
    assert_eq!(ls_parent["items"][0]["id"], json!(child_id));

    let ls_group = parse_stdout_json(&run_nb(&["--json", "ls", "考研数学"], Some(base)));
    assert_eq!(ls_group["items"].as_array().unwrap().len(), 1);
    assert_eq!(ls_group["items"][0]["id"], json!(math_id));

    // 5. `nb search` global FTS5 + in-page search
    let search = parse_stdout_json(&run_nb(
        &["--json", "search", "麦克劳林", "--limit", "5"],
        Some(base),
    ));
    assert!(search["total"].as_u64().unwrap() >= 1);
    assert_eq!(search["hits"][0]["page_id"], json!(child_id));

    // 6. Add a collapsed toggle_heading + hidden child block, verify `--lazy` vs full `page get`
    let ins_toggle = parse_stdout_json(&run_nb(
        &[
            "--json",
            "block",
            "insert",
            &child_id,
            "--type",
            "toggle_heading",
            "--text",
            "展开查看隐藏证明",
            "--props-json",
            r#"{"level":2,"collapsed":true}"#,
        ],
        Some(base),
    ));
    let toggle_id = ins_toggle["block"]["id"].as_str().unwrap().to_string();

    let ins_secret = parse_stdout_json(&run_nb(
        &[
            "--json",
            "block",
            "insert",
            &child_id,
            "--type",
            "paragraph",
            "--parent-block",
            &toggle_id,
            "--text",
            "拉格朗日中值定理隐藏证明细节",
        ],
        Some(base),
    ));
    let secret_id = ins_secret["block"]["id"].as_str().unwrap().to_string();

    // Lazy get skips the collapsed child but reports child_count = 1
    let lazy_page = parse_stdout_json(&run_nb(
        &["--json", "page", "get", "高数/微积分", "--lazy"],
        Some(base),
    ));
    assert_eq!(lazy_page["lazy"], json!(true));
    let lazy_blocks = lazy_page["blocks"].as_array().unwrap();
    assert!(!lazy_blocks.iter().any(|b| b["id"] == json!(secret_id)));
    let toggle_in_lazy = lazy_blocks
        .iter()
        .find(|b| b["id"] == json!(toggle_id))
        .unwrap();
    assert_eq!(toggle_in_lazy["has_children"], json!(true));
    assert_eq!(toggle_in_lazy["child_count"], json!(1));

    // Markdown lazy output renders clean metadata header + collapsed hint
    let md_lazy_out = run_nb(&["page", "get", "高数/微积分", "--format", "md", "--lazy"], Some(base));
    assert!(md_lazy_out.status.success());
    let md_text = stdout_str(&md_lazy_out);
    assert!(md_text.contains(&format!("page_id={child_id}")));
    assert!(md_text.contains("hidden_children=1"));

    // Non-lazy get includes the child block
    let full_page = parse_stdout_json(&run_nb(
        &["page", "get", "高数/微积分", "--format", "json"],
        Some(base),
    ));
    assert!(full_page["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|b| b["id"] == json!(secret_id)));

    // In-page search penetrates collapsed blocks
    let in_page = parse_stdout_json(&run_nb(
        &["--json", "search", "拉格朗日", "--page", &child_id],
        Some(base),
    ));
    assert_eq!(in_page["total_matches"], json!(1));
    assert_eq!(in_page["matches"][0]["inside_collapsed"], json!(true));
}

#[test]
fn dual_identifier_and_ambiguous_page_disambiguation() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("disambig.nb");
    let db_str = db.to_str().unwrap();

    // Create two parent pages and two identically named child pages "总结"
    parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "create", "--name", "高数"],
        None,
    ));
    parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "create", "--name", "线代"],
        None,
    ));
    let sum_a = parse_stdout_json(&run_nb(
        &[
            "--file", db_str, "--json", "page", "create", "--name", "总结", "--parent", "高数",
            "--markdown", "高数总结内容",
        ],
        None,
    ));
    let sum_b = parse_stdout_json(&run_nb(
        &[
            "--file", db_str, "--json", "page", "create", "--name", "总结", "--parent", "线代",
            "--markdown", "线代总结内容",
        ],
        None,
    ));
    let id_a = sum_a["page"]["id"].as_str().unwrap().to_string();
    let id_b = sum_b["page"]["id"].as_str().unwrap().to_string();

    // Ambiguous name MUST fail with exit code 4 and list all candidate IDs & paths
    let ambig = run_nb(&["--file", db_str, "--json", "page", "get", "总结"], None);
    assert_eq!(ambig.status.code(), Some(4));
    let err_json = parse_stderr_json(&ambig);
    assert_eq!(err_json["code"], json!("AMBIGUOUS_PAGE"));
    let candidates = err_json["details"]["candidates"].as_array().unwrap();
    assert_eq!(candidates.len(), 2);
    let cand_paths: Vec<&str> = candidates
        .iter()
        .map(|c| c["path"].as_str().unwrap())
        .collect();
    assert!(cand_paths.contains(&"高数/总结"));
    assert!(cand_paths.contains(&"线代/总结"));

    // Human mode error also displays candidate IDs and paths
    let ambig_human = run_nb(&["--file", db_str, "page", "get", "总结"], None);
    assert_eq!(ambig_human.status.code(), Some(4));
    let err_text = stderr_str(&ambig_human);
    assert!(err_text.contains(&id_a));
    assert!(err_text.contains(&id_b));
    assert!(err_text.contains("高数/总结"));
    assert!(err_text.contains("线代/总结"));

    // Disambiguate via hierarchy path `线代/总结`
    let by_path = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "get", "线代/总结"],
        None,
    ));
    assert_eq!(by_path["page"]["id"], json!(id_b));
    assert_eq!(by_path["blocks"][0]["plain_text"], json!("线代总结内容"));

    // Disambiguate via immutable short ID
    let by_id = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "get", &id_a],
        None,
    ));
    assert_eq!(by_id["page"]["id"], json!(id_a));

    // Page update (full-width, icon) & move (--root)
    let updated = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "page",
            "update",
            &id_a,
            "--icon",
            "⭐",
            "--full-width",
        ],
        None,
    ));
    assert_eq!(updated["icon"], json!("⭐"));
    assert!(updated.get("pinned").is_none());
    assert_eq!(updated["full_width"], json!(true));

    // Legacy v0.1.0 DB rows with `pinned = 1` remain readable via CLI without surfacing pin fields
    {
        let conn = Connection::open(&db).unwrap();
        conn.execute("UPDATE pages SET pinned = 1 WHERE id = ?1", [&id_a])
            .unwrap();
    }
    let compat_tree = parse_stdout_json(&run_nb(&["--file", db_str, "--json", "tree"], None));
    assert!(compat_tree.get("pinned").is_none());
    let compat_get = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "get", &id_a],
        None,
    ));
    assert_eq!(compat_get["page"]["id"], json!(id_a));
    assert!(compat_get["page"].get("pinned").is_none());

    // Removed CLI pin flags are rejected cleanly by clap
    let bad_tree_flag = run_nb(&["--file", db_str, "tree", "--pinned-only"], None);
    assert_eq!(bad_tree_flag.status.code(), Some(2));
    let bad_update_flag = run_nb(&["--file", db_str, "page", "update", &id_a, "--pin"], None);
    assert_eq!(bad_update_flag.status.code(), Some(2));

    let moved = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "move", &id_a, "--root"],
        None,
    ));
    assert!(moved["parent_id"].is_null());
    assert_eq!(moved["path"], json!("总结"));
}

#[test]
fn block_crud_prewrite_snapshots_optimistic_lock_and_rollback() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("blocks.nb");
    let db_str = db.to_str().unwrap();

    let created = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "create", "--name", "算法笔记"],
        None,
    ));
    let page_id = created["page"]["id"].as_str().unwrap().to_string();
    let v1 = created["page"]["version"].as_i64().unwrap();
    assert_eq!(v1, 1);

    // 1. Insert first block with explicit --expected-version 1
    let ins1 = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "insert",
            &page_id,
            "--type",
            "paragraph",
            "--text",
            "第一段原始内容",
            "--expected-version",
            "1",
        ],
        None,
    ));
    let blk1 = ins1["block"]["id"].as_str().unwrap().to_string();
    let v2 = ins1["new_version"].as_i64().unwrap();
    assert_eq!(v2, 2);
    assert_eq!(ins1["snapshot_created"]["source"], json!("cli"));

    // 2. Insert second block after blk1, then insert a middle block --after blk1 to verify ordering
    let ins3 = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "insert",
            &page_id,
            "--type",
            "paragraph",
            "--after",
            &blk1,
            "--text",
            "第三段",
            "--expected-version",
            "2",
        ],
        None,
    ));
    let blk3 = ins3["block"]["id"].as_str().unwrap().to_string();
    assert_eq!(ins3["new_version"], json!(3));

    let ins2 = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "insert",
            &page_id,
            "--type",
            "math_block",
            "--after",
            &blk1,
            "--text",
            "E = mc^2",
            "--expected-version",
            "3",
        ],
        None,
    ));
    let blk2 = ins2["block"]["id"].as_str().unwrap().to_string();
    assert_eq!(ins2["new_version"], json!(4));

    let list = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "block", "list", &page_id],
        None,
    ));
    let ordered_ids: Vec<&str> = list["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["id"].as_str().unwrap())
        .collect();
    assert_eq!(ordered_ids, vec![blk1.as_str(), blk2.as_str(), blk3.as_str()]);

    // 3. Optimistic lock conflict test: stale --expected-version 2 MUST fail with exit code 5
    let conflict = run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "update",
            &blk1,
            "--text",
            "绝不能写入的脏数据",
            "--expected-version",
            "2",
        ],
        None,
    );
    assert_eq!(conflict.status.code(), Some(5));
    let conflict_err = parse_stderr_json(&conflict);
    assert_eq!(conflict_err["code"], json!("VERSION_CONFLICT"));
    assert_eq!(conflict_err["details"]["expected_version"], json!(2));
    assert_eq!(conflict_err["details"]["actual_version"], json!(4));

    // 4. Valid update with current version 4 creates pre-write CLI snapshot capturing state before edit
    let upd = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "update",
            &blk1,
            "--text",
            "第一段修改后内容",
            "--expected-version",
            "4",
        ],
        None,
    ));
    assert_eq!(upd["new_version"], json!(5));
    let snap_before_update = upd["snapshot_created"]["id"].as_str().unwrap().to_string();
    assert_eq!(upd["snapshot_created"]["source"], json!("cli"));

    // 5. Delete blk3 with version 5
    let del = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "delete",
            &blk3,
            "--expected-version",
            "5",
        ],
        None,
    ));
    assert_eq!(del["new_version"], json!(6));
    assert_eq!(del["snapshot_created"]["source"], json!("cli"));

    // 6. Inspect snapshots and roll back to `snap_before_update` (when blk1 had "第一段原始内容" and blk3 still existed)
    let snaps = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "snapshots", &page_id],
        None,
    ));
    assert!(snaps["snapshots"].as_array().unwrap().len() >= 5);

    let rb = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "page",
            "rollback",
            &page_id,
            &snap_before_update,
        ],
        None,
    ));
    assert_eq!(rb["restored_from_snapshot_id"], json!(snap_before_update));
    assert_eq!(rb["block_count"], json!(3));
    assert!(rb["backup_snapshot_id"].as_str().unwrap().starts_with("sn_"));

    let restored = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "block", "list", &page_id],
        None,
    ));
    assert_eq!(restored["blocks"][0]["plain_text"], json!("第一段原始内容"));
    assert_eq!(restored["blocks"][2]["plain_text"], json!("第三段"));
}

#[test]
fn html_template_attach_and_external_sqlite_data_version_hot_reload() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("hotreload.nb");
    let db_str = db.to_str().unwrap();

    // Create page first
    let created = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "page",
            "create",
            "--name",
            "可视化实验",
            "--markdown",
            "下方嵌入交互演示组件：",
        ],
        None,
    ));
    let page_id = created["page"]["id"].as_str().unwrap().to_string();
    let list = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "block", "list", &page_id],
        None,
    ));
    let intro_blk_id = list["blocks"][0]["id"].as_str().unwrap().to_string();

    // 1. Generate responsive HTML template to file
    let widget_path = tmp.path().join("gradient_demo.html");
    let tpl = parse_stdout_json(&run_nb(
        &[
            "--json",
            "html",
            "template",
            "--title",
            "梯度下降演示",
            "--width-mode",
            "viewport_pct",
            "--width-pct",
            "85",
            "--height-mode",
            "auto_height",
            "--theme",
            "dark",
            "--out",
            widget_path.to_str().unwrap(),
        ],
        None,
    ));
    assert_eq!(tpl["width_mode"], json!("viewport_pct"));
    assert_eq!(tpl["width_pct"], json!(85));
    assert_eq!(tpl["height_mode"], json!("auto_height"));

    let html_content = fs::read_to_string(&widget_path).unwrap();
    assert!(html_content.contains("--nb-bg"));
    assert!(html_content.contains("--nb-text"));
    assert!(html_content.contains("nb-html-embed-resize"));
    assert!(html_content.contains("ResizeObserver"));
    assert!(html_content.contains("nb:theme"));

    // Invalid aspect ratio must exit with validation error code 2
    let bad_ratio = run_nb(
        &[
            "--json",
            "html",
            "template",
            "--height-mode",
            "aspect_ratio",
            "--aspect-ratio",
            "not-a-ratio",
        ],
        None,
    );
    assert_eq!(bad_ratio.status.code(), Some(2));

    // 2. Open an independent SQLite connection simulating the running Tauri desktop watcher
    let watcher_conn =
        Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let dv_before = read_data_version(&watcher_conn);

    // 3. Attach HTML widget via external `nb.exe` process (testing root `--file` + attach `--file` coexistence!)
    let attached = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "html",
            "attach",
            &page_id,
            "--file",
            widget_path.to_str().unwrap(),
            "--title",
            "梯度下降交互图",
            "--width-mode",
            "viewport_pct",
            "--width-pct",
            "85",
            "--height-mode",
            "auto_height",
            "--after",
            &intro_blk_id,
        ],
        None,
    ));
    let html_blk_id = attached["block_id"].as_str().unwrap().to_string();
    assert_eq!(attached["title"], json!("梯度下降交互图"));
    assert_eq!(attached["width_mode"], json!("viewport_pct"));
    assert_eq!(attached["width_pct"], json!(85));
    assert_eq!(attached["height_mode"], json!("auto_height"));
    assert_eq!(attached["allow_external_cdn"], json!(false));
    assert_eq!(attached["snapshot_created"]["source"], json!("cli"));

    // 4. Independent SQLite connection MUST observe `PRAGMA data_version` increment!
    let dv_after_attach = read_data_version(&watcher_conn);
    assert!(
        dv_after_attach > dv_before,
        "expected PRAGMA data_version to increase after external nb html attach (before={dv_before}, after={dv_after_attach})"
    );

    // 5. Verify stored `html_embed` props contract aligns with desktop TipTap `serializer.ts`
    let page_json = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "get", &page_id],
        None,
    ));
    let embed_blk = page_json["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["id"] == json!(html_blk_id))
        .expect("html_embed block missing");
    assert_eq!(embed_blk["type"], json!("html_embed"));
    assert_eq!(embed_blk["props"]["html_embed"]["title"], json!("梯度下降交互图"));
    assert_eq!(embed_blk["props"]["html_embed"]["width_mode"], json!("viewport_pct"));
    assert_eq!(embed_blk["props"]["html_embed"]["width_pct"], json!(85));
    assert_eq!(embed_blk["props"]["html_embed"]["height_mode"], json!("auto_height"));
    assert_eq!(embed_blk["props"]["html_embed"]["view_mode"], json!("preview"));
    assert!(embed_blk["props"]["html_embed"]["html"]
        .as_str()
        .unwrap()
        .contains("梯度下降演示"));

    // 6. Another external CLI write increments `PRAGMA data_version` again
    parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "insert",
            &page_id,
            "--type",
            "paragraph",
            "--text",
            "结论补充",
        ],
        None,
    ));
    let dv_after_insert = read_data_version(&watcher_conn);
    assert!(
        dv_after_insert > dv_after_attach,
        "expected PRAGMA data_version to increase again after external nb block insert (prev={dv_after_attach}, next={dv_after_insert})"
    );
}

#[test]
fn config_trash_vacuum_and_export_nb_flows() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();

    // 1. Config get / set / reset
    let initial_max = parse_stdout_json(&run_nb(
        &["--json", "config", "get", "advanced.snapshot_max_per_page"],
        Some(base),
    ));
    assert_eq!(initial_max["value"], json!(20));

    let patched_num = parse_stdout_json(&run_nb(
        &["--json", "config", "set", "advanced.snapshot_max_per_page", "35"],
        Some(base),
    ));
    assert_eq!(patched_num["value"], json!(35));

    // Default theme on fresh workspace is light
    let initial_theme = parse_stdout_json(&run_nb(
        &["--json", "config", "get", "appearance.theme"],
        Some(base),
    ));
    assert_eq!(initial_theme["value"], json!("light"));

    // Unquoted string ergonomics for string keys
    let patched_theme = parse_stdout_json(&run_nb(
        &["--json", "config", "set", "appearance.theme", "dark"],
        Some(base),
    ));
    assert_eq!(patched_theme["value"], json!("dark"));

    let bad_key = run_nb(&["--json", "config", "get", "advanced.nonexistent"], Some(base));
    assert_eq!(bad_key.status.code(), Some(6));

    let reset = parse_stdout_json(&run_nb(&["--json", "config", "reset"], Some(base)));
    assert_eq!(reset["config"]["advanced"]["snapshot_max_per_page"], json!(20));
    assert_eq!(reset["config"]["appearance"]["theme"], json!("light"));

    // 2. Trash list / restore / purge / empty
    let p1 = parse_stdout_json(&run_nb(
        &["--json", "page", "create", "--name", "可恢复页", "--markdown", "临时内容"],
        Some(base),
    ));
    let p1_id = p1["page"]["id"].as_str().unwrap().to_string();

    let p2 = parse_stdout_json(&run_nb(
        &["--json", "page", "create", "--name", "彻底清理页"],
        Some(base),
    ));
    let p2_id = p2["page"]["id"].as_str().unwrap().to_string();

    parse_stdout_json(&run_nb(&["--json", "page", "delete", &p1_id], Some(base)));
    parse_stdout_json(&run_nb(&["--json", "page", "delete", &p2_id], Some(base)));

    let trash_list = parse_stdout_json(&run_nb(&["--json", "trash", "list"], Some(base)));
    assert_eq!(trash_list.as_array().unwrap().len(), 2);

    // Restore p1
    parse_stdout_json(&run_nb(&["--json", "trash", "restore", &p1_id], Some(base)));
    let tree_after_restore = parse_stdout_json(&run_nb(&["--json", "tree"], Some(base)));
    assert_eq!(tree_after_restore["groups"][0]["pages"].as_array().unwrap().len(), 1);
    assert_eq!(tree_after_restore["groups"][0]["pages"][0]["id"], json!(p1_id));

    // Empty remaining trash (p2)
    let emptied = parse_stdout_json(&run_nb(&["--json", "trash", "empty"], Some(base)));
    assert_eq!(emptied["purged_pages"], json!(1));

    // 3. Orphan asset GC & VACUUM (`--keep-snapshot-assets` vs full vacuum)
    {
        let db_path = base.join("data").join("notebook.nb");
        let cfg_path = base.join("data").join("config.json");
        let mut store = NotebookStore::open_file(&db_path, Some(cfg_path)).unwrap();
        let snap_asset = store.put_asset(b"snapshot-only-png-bytes", "image/png", Some("snap.png")).unwrap();
        let pure_orphan = store.put_asset(b"totally-unreferenced-bytes", "image/png", Some("orphan.png")).unwrap();
        let _ = pure_orphan;

        // Attach snap_asset to p1, then overwrite blocks with CLI snapshot so snap_asset only lives in snapshot!
        let p = store.get_page(&p1_id).unwrap();
        let saved = store
            .save_page_blocks(SavePageBlocksInput {
                page_id: p1_id.clone(),
                expected_version: p.version,
                blocks: vec![BlockUpsertInput {
                    id: None,
                    parent_block_id: None,
                    block_type: "image".to_string(),
                    sort_order: 1000.0,
                    props_json: json!({ "asset_hash": snap_asset.hash }).to_string(),
                    content_json: "[]".to_string(),
                    plain_text: None,
                }],
                source: SnapshotSource::Cli,
                snapshot_note: Some("add image".to_string()),
                force_snapshot: Some(false),
            })
            .unwrap();
        // Now replace with plain paragraph -> pre-write snapshot captures the image block!
        store
            .save_page_blocks(SavePageBlocksInput {
                page_id: p1_id.clone(),
                expected_version: saved.new_version,
                blocks: vec![BlockUpsertInput {
                    id: None,
                    parent_block_id: None,
                    block_type: "paragraph".to_string(),
                    sort_order: 1000.0,
                    props_json: "{}".to_string(),
                    content_json: r#"[{"type":"text","text":"图片已移除"}]"#.to_string(),
                    plain_text: None,
                }],
                source: SnapshotSource::Cli,
                snapshot_note: Some("remove image".to_string()),
                force_snapshot: Some(true),
            })
            .unwrap();
    }

    // With legacy `--keep-snapshot-assets`: deletes only `pure_orphan`, preserves `snap_asset`
    let vac_keep = parse_stdout_json(&run_nb(
        &["--json", "vacuum", "--keep-snapshot-assets"],
        Some(base),
    ));
    assert_eq!(vac_keep["deleted_assets"], json!(1));
    assert_eq!(vac_keep["vacuumed"], json!(true));

    // Safe default preserves snapshot-referenced assets as well
    let vac_default = parse_stdout_json(&run_nb(&["--json", "vacuum"], Some(base)));
    assert_eq!(vac_default["keep_snapshot_assets"], json!(true));
    assert_eq!(vac_default["deleted_assets"], json!(0));
    assert_eq!(vac_default["vacuumed"], json!(true));

    // Only explicit `--drop-snapshot-assets` deletes `snap_asset`
    let vac_drop = parse_stdout_json(&run_nb(
        &["--json", "vacuum", "--drop-snapshot-assets"],
        Some(base),
    ));
    assert_eq!(vac_drop["keep_snapshot_assets"], json!(false));
    assert_eq!(vac_drop["deleted_assets"], json!(1));
    assert_eq!(vac_drop["vacuumed"], json!(true));

    // 4. `nb export nb` (full & subtree)
    let exported_nb = tmp.path().join("subtree_export.nb");
    let exp = parse_stdout_json(&run_nb(
        &[
            "--json",
            "export",
            "nb",
            exported_nb.to_str().unwrap(),
            "--root",
            &p1_id,
        ],
        Some(base),
    ));
    assert_eq!(exp["page_count"], json!(1));
    assert!(exported_nb.exists());

    // Exported `.nb` is immediately readable by `nb --file`
    let sub_tree = parse_stdout_json(&run_nb(
        &["--file", exported_nb.to_str().unwrap(), "--json", "tree"],
        None,
    ));
    assert_eq!(sub_tree["groups"][0]["pages"][0]["name"], json!("可恢复页"));
}

#[test]
fn m4_import_export_cli_end_to_end() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("io_cli.nb");
    let db_str = db.to_str().unwrap();

    // 1. Seed a page with markdown + attached HTML widget
    let seed = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "page",
            "create",
            "--name",
            "线性代数",
            "--group",
            "原始分组",
            "--markdown",
            "# 特征值\n\n矩阵 $A x = \\lambda x$。\n\n| 符号 | 含义 |\n| --- | --- |\n| $\\lambda$ | 特征值 |\n",
        ],
        None,
    ));
    let seed_id = seed["page"]["id"].as_str().unwrap().to_string();

    let widget = tmp.path().join("eigen.html");
    fs::write(
        &widget,
        "<!doctype html><html><body><div id='demo'>Eigen Demo</div></body></html>",
    )
    .unwrap();
    parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "html",
            "attach",
            &seed_id,
            "--file",
            widget.to_str().unwrap(),
            "--title",
            "特征值交互演示",
        ],
        None,
    ));

    // 2. `nb export md`
    let md_out_dir = tmp.path().join("exported_md");
    let exp_md = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "export",
            "md",
            md_out_dir.to_str().unwrap(),
            "--root",
            &seed_id,
        ],
        None,
    ));
    assert_eq!(exp_md["format"], json!("markdown"));
    assert_eq!(exp_md["page_count"], json!(1));
    assert!(md_out_dir.exists());

    // 3. `nb export html`
    let html_out = tmp.path().join("standalone.html");
    let exp_html = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "export",
            "html",
            html_out.to_str().unwrap(),
            "--root",
            &seed_id,
            "--theme",
            "dark",
        ],
        None,
    ));
    assert_eq!(exp_html["format"], json!("html"));
    assert_eq!(exp_html["page_count"], json!(1));
    let exported_html_text = fs::read_to_string(&html_out).unwrap();
    assert!(exported_html_text.contains("线性代数"));
    assert!(exported_html_text.contains("Eigen Demo"));

    // 4. `nb export nb` then `nb import nb` under `线性代数` (re-maps all IDs safely)
    let nb_copy = tmp.path().join("copy.nb");
    parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "export",
            "nb",
            nb_copy.to_str().unwrap(),
            "--root",
            &seed_id,
        ],
        None,
    ));
    let imp_nb = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "import",
            "nb",
            nb_copy.to_str().unwrap(),
            "--parent",
            &seed_id,
        ],
        None,
    ));
    assert_eq!(imp_nb["format"], json!("nb"));
    assert_eq!(imp_nb["imported_pages"], json!(1));
    assert_ne!(imp_nb["root_page_ids"][0], json!(seed_id));

    // 4b. `--no-children` exports only the target single page across html/md/nb
    let single_html_out = tmp.path().join("single_only.html");
    let exp_single_html = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "export",
            "html",
            single_html_out.to_str().unwrap(),
            "--root",
            &seed_id,
            "--no-children",
        ],
        None,
    ));
    assert_eq!(exp_single_html["page_count"], json!(1));
    let single_html_text = fs::read_to_string(&single_html_out).unwrap();
    assert!(!single_html_text.contains("<aside class=\"nb-sidebar\""));
    assert!(!single_html_text.contains("class=\"nb-shell has-sidebar\""));

    let single_md_out = tmp.path().join("single_only_md");
    let exp_single_md = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "export",
            "md",
            single_md_out.to_str().unwrap(),
            "--root",
            &seed_id,
            "--no-children",
        ],
        None,
    ));
    assert_eq!(exp_single_md["page_count"], json!(1));

    let single_nb_out = tmp.path().join("single_only.nb");
    let exp_single_nb = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "export",
            "nb",
            single_nb_out.to_str().unwrap(),
            "--root",
            &seed_id,
            "--no-children",
        ],
        None,
    ));
    assert_eq!(exp_single_nb["page_count"], json!(1));

    let missing_root_md = run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "export",
            "md",
            single_md_out.to_str().unwrap(),
            "--no-children",
        ],
        None,
    );
    assert!(!missing_root_md.status.success());

    // 5. `nb import obsidian` from a synthetic Vault directory
    let vault = tmp.path().join("obsidian_vault");
    fs::create_dir_all(vault.join("概率论")).unwrap();
    fs::write(
        vault.join("概率论").join("贝叶斯公式.md"),
        "# 贝叶斯定理\n\n> [!tip] 条件概率核心\n\n$$P(A|B) = \\frac{P(B|A)P(A)}{P(B)}$$\n",
    )
    .unwrap();
    let imp_obs = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "import",
            "obsidian",
            vault.to_str().unwrap(),
            "--group",
            "Obsidian导入",
        ],
        None,
    ));
    assert_eq!(imp_obs["format"], json!("obsidian"));
    assert!(imp_obs["imported_pages"].as_u64().unwrap() >= 1);

    // 6. `nb import notion` from a synthetic Notion export directory with 32-hex ID suffix
    let notion_dir = tmp.path().join("notion_export");
    fs::create_dir_all(&notion_dir).unwrap();
    fs::write(
        notion_dir.join("微分方程 a1b2c3d4e5f678901234567890abcdef.md"),
        "# 微分方程\n\n<details><summary>一阶线性方程</summary>\n\n积分因子法求解。\n\n</details>\n",
    )
    .unwrap();
    let imp_notion = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "import",
            "notion",
            notion_dir.to_str().unwrap(),
            "--group",
            "Notion导入",
        ],
        None,
    ));
    assert_eq!(imp_notion["format"], json!("notion"));
    assert_eq!(imp_notion["imported_pages"], json!(1));

    // Verify imported Notion page stripped the 32-hex ID and is searchable via FTS5
    let found_notion = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "get", "微分方程"],
        None,
    ));
    assert_eq!(found_notion["page"]["name"], json!("微分方程"));

    let found_bayes = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "search", "贝叶斯"],
        None,
    ));
    assert!(found_bayes["total"].as_u64().unwrap() >= 1);
}

#[test]
fn verifier_regressions_trash_guard_encoded_image_and_cross_type_block_update() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("regressions.nb");
    let db_str = db.to_str().unwrap();

    // 1. `nb trash purge` MUST reject active pages and active groups (cannot bypass 30-day trash)
    let created = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "page",
            "create",
            "--name",
            "活跃保护页",
            "--group",
            "活跃保护组",
            "--markdown",
            "重要笔记不可绕过回收站硬删",
        ],
        None,
    ));
    let active_page_id = created["page"]["id"].as_str().unwrap().to_string();
    let active_group_id = created["page"]["group_id"].as_str().unwrap().to_string();

    let purge_active_page = run_nb(
        &["--file", db_str, "--json", "trash", "purge", &active_page_id],
        None,
    );
    assert_eq!(purge_active_page.status.code(), Some(2));
    assert_eq!(
        parse_stderr_json(&purge_active_page)["code"],
        json!("VALIDATION_ERROR")
    );

    let purge_active_page_explicit = run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "trash",
            "purge",
            &active_page_id,
            "--kind",
            "page",
        ],
        None,
    );
    assert_eq!(purge_active_page_explicit.status.code(), Some(2));

    let purge_active_group = run_nb(
        &["--file", db_str, "--json", "trash", "purge", &active_group_id],
        None,
    );
    assert_eq!(purge_active_group.status.code(), Some(2));
    assert_eq!(
        parse_stderr_json(&purge_active_group)["code"],
        json!("VALIDATION_ERROR")
    );

    // Active page must still be intact!
    let still_alive = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "get", &active_page_id],
        None,
    ));
    assert_eq!(still_alive["page"]["id"], json!(active_page_id));

    // 2. `nb page create --markdown-file` decodes percent-encoded local image paths & strips fragments
    let md_dir = tmp.path().join("md_assets");
    fs::create_dir_all(&md_dir).unwrap();
    // Minimal valid 1x1 PNG header bytes
    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01";
    fs::write(md_dir.join("my fig.png"), png_bytes).unwrap();
    let md_path = md_dir.join("with_image.md");
    fs::write(&md_path, "# 含图笔记\n\n![演示图](my%20fig.png#center)\n").unwrap();

    let img_page = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "page",
            "create",
            "--name",
            "含图页面",
            "--markdown-file",
            md_path.to_str().unwrap(),
        ],
        None,
    ));
    let img_page_id = img_page["page"]["id"].as_str().unwrap().to_string();
    let img_page_detail = parse_stdout_json(&run_nb(
        &["--file", db_str, "--json", "page", "get", &img_page_id],
        None,
    ));
    let img_block = img_page_detail["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["type"] == json!("image"))
        .expect("image block missing");
    let asset_hash = img_block["props"]["asset_hash"]
        .as_str()
        .expect("asset_hash should be populated for percent-encoded local image");
    assert_eq!(asset_hash.len(), 64);

    // 3. Cross-type `nb block update`: paragraph -> math_block clears stale `content_json`, and back strips stale `latex`
    let ins_para = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "insert",
            &active_page_id,
            "--type",
            "paragraph",
            "--text",
            "旧段落文字",
        ],
        None,
    ));
    let blk_id = ins_para["block"]["id"].as_str().unwrap().to_string();

    let to_math = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "update",
            &blk_id,
            "--type",
            "math_block",
            "--text",
            "E = mc^2",
        ],
        None,
    ));
    assert_eq!(to_math["block"]["type"], json!("math_block"));
    assert_eq!(to_math["block"]["props"]["latex"], json!("E = mc^2"));
    assert_eq!(to_math["block"]["content"], json!([]));
    assert_eq!(to_math["block"]["plain_text"], json!("E = mc^2"));

    let back_to_para = parse_stdout_json(&run_nb(
        &[
            "--file",
            db_str,
            "--json",
            "block",
            "update",
            &blk_id,
            "--type",
            "paragraph",
            "--text",
            "恢复纯文本",
        ],
        None,
    ));
    assert_eq!(back_to_para["block"]["type"], json!("paragraph"));
    assert!(back_to_para["block"]["props"].get("latex").is_none());
    assert_eq!(back_to_para["block"]["plain_text"], json!("恢复纯文本"));
}
