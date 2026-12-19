use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use notebook_core::{
    sha256_hex, BlockUpsertInput, NotebookStore, SavePageBlocksInput, SnapshotSource,
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use tempfile::TempDir;

fn nb_bin() -> &'static str {
    env!("CARGO_BIN_EXE_nb")
}

fn run_nb<S>(args: &[S], env_base_dir: Option<&Path>) -> Output
where
    S: AsRef<OsStr>,
{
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

fn assert_error(out: &Output, expected_exit: i32, expected_code: &str) -> Value {
    assert!(
        !out.status.success(),
        "expected failure, got success\nstdout:\n{}\nstderr:\n{}",
        stdout_str(out),
        stderr_str(out)
    );
    assert_eq!(
        out.status.code(),
        Some(expected_exit),
        "unexpected exit code; stderr: {}",
        stderr_str(out)
    );
    let payload = parse_stderr_json(out);
    assert_eq!(payload["code"], json!(expected_code), "payload: {payload}");
    payload
}

fn trash_ids(out: &Output) -> HashSet<String> {
    parse_stdout_json(out)
        .as_array()
        .expect("trash list must be an array")
        .iter()
        .map(|item| item["id"].as_str().expect("trash item id").to_string())
        .collect()
}

fn owned(args: &[&str]) -> Vec<String> {
    args.iter().map(|s| (*s).to_string()).collect()
}

#[test]
fn trash_purge_rejects_mixed_selectors_and_keeps_items_until_explicit_purge() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();

    let old = parse_stdout_json(&run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "OldTrash",
            "--markdown",
            "old",
        ],
        Some(base),
    ));
    let old_id = old["page"]["id"].as_str().unwrap().to_string();
    let fresh = parse_stdout_json(&run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "FreshTrash",
            "--markdown",
            "fresh",
        ],
        Some(base),
    ));
    let fresh_id = fresh["page"]["id"].as_str().unwrap().to_string();

    assert!(run_nb(&["--json", "page", "delete", &old_id], Some(base))
        .status
        .success());
    assert!(run_nb(&["--json", "page", "delete", &fresh_id], Some(base))
        .status
        .success());
    {
        let conn = Connection::open(base.join("data").join("notebook.nb")).unwrap();
        conn.execute(
            "UPDATE pages SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
            params![1_600_000_000_000_i64, &old_id],
        )
        .unwrap();
    }

    // Combining a target with --expired is a validation error and must not purge anything.
    let conflict = run_nb(
        &["--json", "trash", "purge", &old_id, "--expired"],
        Some(base),
    );
    assert_error(&conflict, 2, "VALIDATION_ERROR");
    let remaining = trash_ids(&run_nb(&["--json", "trash", "list"], Some(base)));
    assert!(remaining.contains(&old_id));
    assert!(remaining.contains(&fresh_id));

    // --expired without a target purges only the expired item.
    let purged_expired = parse_stdout_json(&run_nb(
        &["--json", "trash", "purge", "--expired"],
        Some(base),
    ));
    assert_eq!(purged_expired["purged_pages"], json!(1));
    let remaining = trash_ids(&run_nb(&["--json", "trash", "list"], Some(base)));
    assert!(!remaining.contains(&old_id));
    assert!(remaining.contains(&fresh_id));

    // A target without --expired permanently deletes that specific trashed item.
    let purged_target = parse_stdout_json(&run_nb(
        &["--json", "trash", "purge", &fresh_id],
        Some(base),
    ));
    assert_eq!(purged_target["id"], json!(fresh_id));
    assert_eq!(purged_target["purged_pages"], json!(1));
    assert!(trash_ids(&run_nb(&["--json", "trash", "list"], Some(base))).is_empty());
}

#[test]
fn file_and_db_are_mutually_exclusive_in_any_position_but_attach_file_still_works() {
    let tmp = TempDir::new().unwrap();
    let db_a = tmp.path().join("a.nb");
    let db_b = tmp.path().join("b.nb");
    let a = db_a.to_str().unwrap();
    let b = db_b.to_str().unwrap();

    let invalid_cases: Vec<Vec<String>> = vec![
        owned(&["--file", a, "--db", b, "--json", "tree"]),
        owned(&["--db", a, "--file", b, "--json", "tree"]),
        owned(&["--file", a, "--json", "tree", "--db", b]),
        owned(&["--json", "tree", "--file", a, "--db", b]),
        owned(&["--json", "tree", "--db", b, "--file", a]),
        owned(&[
            "--json", "page", "create", "--name", "Conflict", "--db", b, "--file", a,
        ]),
        owned(&["--file", a, "--db", b, "--json", "ls"]),
    ];
    for args in invalid_cases {
        let out = run_nb(&args, None);
        let payload = assert_error(&out, 2, "VALIDATION_ERROR");
        let message = payload["message"].as_str().unwrap_or_default();
        assert!(
            message.contains("--file") && message.contains("--db"),
            "ambiguous selector error should name both flags: {message}"
        );
        assert!(
            !db_a.exists(),
            "conflict must not create --file db: {args:?}"
        );
        assert!(!db_b.exists(), "conflict must not create --db db: {args:?}");
    }

    let created = parse_stdout_json(&run_nb(
        &[
            "--file",
            a,
            "--json",
            "page",
            "create",
            "--name",
            "Alpha",
            "--markdown",
            "hello",
        ],
        None,
    ));
    let page_id = created["page"]["id"].as_str().unwrap().to_string();
    assert!(db_a.exists());

    // Existing trailing subcommand --file database overrides keep working on their own.
    let trailing_tree = parse_stdout_json(&run_nb(&["tree", "--file", a, "--json"], None));
    assert!(trailing_tree["groups"]
        .as_array()
        .unwrap()
        .iter()
        .any(|group| group["pages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|page| page["name"] == json!("Alpha"))));
    let trailing_get = parse_stdout_json(&run_nb(
        &["page", "get", "Alpha", "--file", a, "--json"],
        None,
    ));
    assert_eq!(trailing_get["page"]["id"], json!(page_id));

    let widget = tmp.path().join("widget.html");
    fs::write(
        &widget,
        "<!doctype html><html><body><p>widget</p></body></html>",
    )
    .unwrap();
    let widget_path = widget.to_str().unwrap();

    // Root database --file plus html attach's local --file HTML path remains valid.
    let attached = parse_stdout_json(&run_nb(
        &[
            "--file",
            a,
            "--json",
            "html",
            "attach",
            &page_id,
            "--file",
            widget_path,
            "--title",
            "WidgetWithFile",
        ],
        None,
    ));
    assert_eq!(attached["title"], json!("WidgetWithFile"));

    // --db plus html attach's --file HTML path is also valid (the local --file is not a DB selector).
    let attached = parse_stdout_json(&run_nb(
        &[
            "--db",
            a,
            "--json",
            "html",
            "attach",
            &page_id,
            "--file",
            widget_path,
            "--title",
            "WidgetWithDb",
        ],
        None,
    ));
    assert_eq!(attached["title"], json!("WidgetWithDb"));

    let attached = parse_stdout_json(&run_nb(
        &[
            "--json",
            "html",
            "attach",
            &page_id,
            "--file",
            widget_path,
            "--title",
            "WidgetWithGlobalDb",
            "--db",
            a,
        ],
        None,
    ));
    assert_eq!(attached["title"], json!("WidgetWithGlobalDb"));

    let conflict_attach = run_nb(
        &[
            "--file",
            a,
            "--db",
            b,
            "--json",
            "html",
            "attach",
            &page_id,
            "--file",
            widget_path,
        ],
        None,
    );
    assert_error(&conflict_attach, 2, "VALIDATION_ERROR");
    assert!(!db_b.exists());

    // A standalone --db selector can still create a new database.
    parse_stdout_json(&run_nb(
        &["--db", b, "--json", "page", "create", "--name", "Beta"],
        None,
    ));
    assert!(db_b.exists());
}

#[test]
fn read_only_commands_report_not_found_without_creating_database_or_directories() {
    let tmp = TempDir::new().unwrap();
    let missing_base = tmp.path().join("nested").join("missing-base");
    let base_s = missing_base.to_string_lossy().to_string();
    let export_dest = tmp.path().join("must-not-exist-export.nb");
    let dest_s = export_dest.to_string_lossy().to_string();

    let read_cases: Vec<Vec<String>> = vec![
        owned(&["--base-dir", &base_s, "--json", "tree"]),
        owned(&["--base-dir", &base_s, "--json", "ls"]),
        owned(&["--base-dir", &base_s, "--json", "search", "anything"]),
        owned(&["--base-dir", &base_s, "--json", "group", "list"]),
        owned(&["--base-dir", &base_s, "--json", "page", "get", "pg_missing"]),
        owned(&[
            "--base-dir",
            &base_s,
            "--json",
            "page",
            "snapshots",
            "pg_missing",
        ]),
        owned(&[
            "--base-dir",
            &base_s,
            "--json",
            "block",
            "list",
            "pg_missing",
        ]),
        owned(&["--base-dir", &base_s, "--json", "trash", "list"]),
        owned(&["--base-dir", &base_s, "--json", "export", "nb", &dest_s]),
    ];
    for args in read_cases {
        let out = run_nb(&args, None);
        assert_error(&out, 3, "NOT_FOUND");
        assert!(
            !missing_base.exists(),
            "read-only command created base dir: {args:?}"
        );
        assert!(
            !export_dest.exists(),
            "read-only export created destination"
        );
    }

    // Explicit --file pointed into a nonexistent parent directory must also remain side-effect free.
    let missing_parent = tmp.path().join("missing-file-parent");
    let missing_db = missing_parent.join("absent.nb");
    let out = run_nb(
        &["--file", missing_db.to_str().unwrap(), "--json", "tree"],
        None,
    );
    assert_error(&out, 3, "NOT_FOUND");
    assert!(!missing_parent.exists());

    // Write commands still initialize a new database and its directory.
    parse_stdout_json(&run_nb(
        &[
            "--base-dir",
            &base_s,
            "--json",
            "page",
            "create",
            "--name",
            "CreatesDb",
        ],
        None,
    ));
    assert!(missing_base.join("data").join("notebook.nb").is_file());
    assert!(run_nb(&["--base-dir", &base_s, "--json", "tree"], None)
        .status
        .success());

    let new_parent = tmp.path().join("new-file-parent");
    let new_db = new_parent.join("created.nb");
    parse_stdout_json(&run_nb(
        &[
            "--file",
            new_db.to_str().unwrap(),
            "--json",
            "page",
            "create",
            "--name",
            "CreatesFileDb",
        ],
        None,
    ));
    assert!(new_db.is_file());
}

#[test]
#[allow(clippy::permissions_set_readonly_false)]
fn read_only_commands_query_an_existing_readonly_database_without_modifying_it() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("readonly-db");
    let db = dir.join("readonly.nb");
    let db_s = db.to_str().unwrap().to_string();

    let created = parse_stdout_json(&run_nb(
        &[
            "--file",
            &db_s,
            "--json",
            "page",
            "create",
            "--name",
            "ReadonlyPage",
            "--markdown",
            "readonlyneedle alpha\n\nreadonlyneedle beta",
        ],
        None,
    ));
    let page_id = created["page"]["id"].as_str().unwrap().to_string();
    let bytes_before = fs::read(&db).unwrap();

    let mut perms = fs::metadata(&db).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&db, perms).unwrap();

    let commands: Vec<Vec<String>> = vec![
        owned(&["--file", &db_s, "--json", "tree"]),
        owned(&["--file", &db_s, "--json", "ls"]),
        owned(&["--file", &db_s, "--json", "search", "readonlyneedle"]),
        owned(&["--file", &db_s, "--json", "page", "get", &page_id]),
        owned(&["--file", &db_s, "--json", "page", "snapshots", &page_id]),
        owned(&["--file", &db_s, "--json", "group", "list"]),
        owned(&["--file", &db_s, "--json", "block", "list", &page_id]),
        owned(&["--file", &db_s, "--json", "trash", "list"]),
    ];
    let mut results = Vec::new();
    for args in &commands {
        results.push((args, run_nb(args, None)));
    }
    let bytes_after = fs::read(&db).unwrap();
    let mut perms = fs::metadata(&db).unwrap().permissions();
    perms.set_readonly(false);
    fs::set_permissions(&db, perms).unwrap();

    for (args, out) in results {
        let value = parse_stdout_json(&out);
        assert!(
            !value.is_null(),
            "read-only query returned null for {args:?}: {}",
            stderr_str(&out)
        );
    }
    assert_eq!(
        bytes_before, bytes_after,
        "read-only commands changed DB bytes"
    );
}

#[test]
fn markdown_file_attachments_are_confined_to_canonical_parent_directory() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let notes = root.join("notes");
    let assets = notes.join("assets");
    fs::create_dir_all(&assets).unwrap();

    let inside_bytes = b"inside-image-bytes";
    let encoded_bytes = b"encoded-space-image-bytes";
    let abs_only_bytes = b"absolute-inside-only-bytes";
    let outside_bytes = b"outside-secret-bytes";
    fs::write(assets.join("inside.png"), inside_bytes).unwrap();
    fs::write(notes.join("encoded name.png"), encoded_bytes).unwrap();
    fs::write(assets.join("abs_only.png"), abs_only_bytes).unwrap();
    fs::write(root.join("outside.png"), outside_bytes).unwrap();

    let symlink = notes.join("escape-link.png");
    #[cfg(windows)]
    let symlink_created =
        std::os::windows::fs::symlink_file(root.join("outside.png"), &symlink).is_ok();
    #[cfg(not(windows))]
    let symlink_created = std::os::unix::fs::symlink(root.join("outside.png"), &symlink).is_ok();

    let abs_outside = root
        .join("outside.png")
        .to_string_lossy()
        .replace('\\', "/");
    let abs_inside = assets
        .join("abs_only.png")
        .to_string_lossy()
        .replace('\\', "/");
    let mut markdown = String::new();
    let mut push_image = |alt: &str, target: &str| {
        markdown.push_str(&format!("![{alt}]({target})\n\n"));
    };
    push_image("inside", "./assets/inside.png");
    push_image("encoded", "encoded%20name.png");
    push_image("parent-escape", "../outside.png");
    push_image("encoded-parent-escape", "%2e%2e/outside.png");
    push_image("encoded-slash-escape", "..%2Foutside.png");
    push_image("absolute-outside", &abs_outside);
    push_image("absolute-inside", &abs_inside);
    if symlink_created {
        push_image("symlink-escape", "escape-link.png");
    }
    push_image("missing", "missing.png");
    push_image("directory", "assets");
    let md_path = notes.join("document.md");
    fs::write(&md_path, &markdown).unwrap();

    let workspace = root.join("workspace");
    let ws = workspace.to_string_lossy().to_string();
    let created = parse_stdout_json(&run_nb(
        &[
            "--base-dir",
            &ws,
            "--json",
            "page",
            "create",
            "--name",
            "Markdown Audit",
            "--markdown-file",
            md_path.to_str().unwrap(),
        ],
        None,
    ));
    let page_id = created["page"]["id"].as_str().unwrap().to_string();
    let detail = parse_stdout_json(&run_nb(
        &[
            "--base-dir",
            &ws,
            "--json",
            "page",
            "get",
            &page_id,
            "--format",
            "json",
        ],
        None,
    ));

    let mut imported_hashes = HashSet::new();
    let mut image_blocks = 0_usize;
    for block in detail["blocks"].as_array().unwrap() {
        if block["type"] == json!("image") {
            image_blocks += 1;
            if let Some(hash) = block["props"]["asset_hash"].as_str() {
                imported_hashes.insert(hash.to_string());
            }
        }
    }
    let expected_hashes: HashSet<String> = [sha256_hex(inside_bytes), sha256_hex(encoded_bytes)]
        .into_iter()
        .collect();
    assert_eq!(
        imported_hashes, expected_hashes,
        "only attachments inside the Markdown parent directory may be imported"
    );
    assert!(!imported_hashes.contains(&sha256_hex(outside_bytes)));
    assert!(!imported_hashes.contains(&sha256_hex(abs_only_bytes)));
    assert!(
        image_blocks >= 8,
        "unexpected image block count: {image_blocks}"
    );

    // Unresolved references are left as source strings, never as imported asset hashes.
    let props: Vec<&Value> = detail["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|b| b["type"] == json!("image"))
        .map(|b| &b["props"])
        .collect();
    assert!(props.iter().any(|p| p["src"] == json!("../outside.png")));
    assert!(props.iter().any(|p| p["src"] == json!("missing.png")));
    if symlink_created {
        assert!(props.iter().any(|p| p["src"] == json!("escape-link.png")));
    }
}

#[test]
fn search_page_respects_limit_and_group_with_sensible_totals() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();
    let created = parse_stdout_json(&run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "SearchTarget",
            "--group",
            "GroupAlpha",
            "--markdown",
            "needle alpha needle beta needle gamma\n\nneedle delta needle epsilon",
        ],
        Some(base),
    ));
    let page_id = created["page"]["id"].as_str().unwrap().to_string();
    let other = parse_stdout_json(&run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "OtherBeta",
            "--group",
            "GroupBeta",
            "--markdown",
            "needle only in beta",
        ],
        Some(base),
    ));
    let other_group_id = other["page"]["group_id"]
        .as_str()
        .unwrap_or_default()
        .to_string();

    let limited = parse_stdout_json(&run_nb(
        &[
            "--json", "search", "needle", "--page", &page_id, "--limit", "2",
        ],
        Some(base),
    ));
    assert_eq!(limited["total_matches"], json!(5));
    assert_eq!(limited["matches"].as_array().unwrap().len(), 2);

    let zero = parse_stdout_json(&run_nb(
        &[
            "--json", "search", "needle", "--page", &page_id, "--limit", "0",
        ],
        Some(base),
    ));
    assert_eq!(zero["total_matches"], json!(5));
    assert!(zero["matches"].as_array().unwrap().is_empty());

    let matching_group = parse_stdout_json(&run_nb(
        &[
            "--json",
            "search",
            "needle",
            "--page",
            &page_id,
            "--group",
            "GroupAlpha",
            "--limit",
            "10",
        ],
        Some(base),
    ));
    assert_eq!(matching_group["total_matches"], json!(5));
    assert_eq!(matching_group["matches"].as_array().unwrap().len(), 5);

    let mismatch_by_name = run_nb(
        &[
            "--json",
            "search",
            "needle",
            "--page",
            &page_id,
            "--group",
            "GroupBeta",
        ],
        Some(base),
    );
    assert_error(&mismatch_by_name, 2, "VALIDATION_ERROR");

    let tree = parse_stdout_json(&run_nb(&["--json", "tree"], Some(base)));
    let beta_id = tree["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["name"] == json!("GroupBeta"))
        .and_then(|g| g["id"].as_str())
        .unwrap()
        .to_string();
    assert!(!other_group_id.is_empty() || !beta_id.is_empty());
    let mismatch_by_id = run_nb(
        &[
            "--json", "search", "needle", "--page", &page_id, "--group", &beta_id,
        ],
        Some(base),
    );
    assert_error(&mismatch_by_id, 2, "VALIDATION_ERROR");

    // The same --group filter continues to scope global search hits.
    let global_beta = parse_stdout_json(&run_nb(
        &["--json", "search", "needle", "--group", &beta_id],
        Some(base),
    ));
    assert!(global_beta["total"].as_u64().unwrap() >= 1);
    assert!(global_beta["hits"]
        .as_array()
        .unwrap()
        .iter()
        .all(|h| h["group_id"] == json!(beta_id)));
}

#[test]
fn ls_parent_and_group_must_refer_to_same_group() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();
    parse_stdout_json(&run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "ParentAlpha",
            "--group",
            "GroupAlpha",
        ],
        Some(base),
    ));
    parse_stdout_json(&run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "ChildAlpha",
            "--parent",
            "ParentAlpha",
        ],
        Some(base),
    ));
    parse_stdout_json(&run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "OtherBeta",
            "--group",
            "GroupBeta",
        ],
        Some(base),
    ));

    let mismatch_page = run_nb(
        &["--json", "ls", "ParentAlpha", "--group", "GroupBeta"],
        Some(base),
    );
    assert_error(&mismatch_page, 2, "VALIDATION_ERROR");

    let mismatch_group = run_nb(
        &["--json", "ls", "GroupAlpha", "--group", "GroupBeta"],
        Some(base),
    );
    assert_error(&mismatch_group, 2, "VALIDATION_ERROR");

    let ok_page = parse_stdout_json(&run_nb(
        &["--json", "ls", "ParentAlpha", "--group", "GroupAlpha"],
        Some(base),
    ));
    assert_eq!(ok_page["scope"], json!("page:ParentAlpha"));
    assert_eq!(ok_page["items"].as_array().unwrap().len(), 1);
    assert_eq!(ok_page["items"][0]["name"], json!("ChildAlpha"));

    let ok_group = parse_stdout_json(&run_nb(
        &["--json", "ls", "GroupAlpha", "--group", "GroupAlpha"],
        Some(base),
    ));
    assert_eq!(ok_group["scope"], json!("group:GroupAlpha"));
    assert_eq!(ok_group["items"][0]["name"], json!("ParentAlpha"));
}

#[test]
fn vacuum_defaults_to_keeping_snapshot_assets_and_drop_flag_is_explicit() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();
    let created = parse_stdout_json(&run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "Vault",
            "--markdown",
            "hello",
        ],
        Some(base),
    ));
    let page_id = created["page"]["id"].as_str().unwrap().to_string();

    let (snap_hash, orphan_hash) = {
        let db_path = base.join("data").join("notebook.nb");
        let cfg_path = base.join("data").join("config.json");
        let mut store = NotebookStore::open_file(&db_path, Some(cfg_path)).unwrap();
        let snap_asset = store
            .put_asset(b"snapshot-only-vacuum-bytes", "image/png", Some("snap.png"))
            .unwrap();
        let pure_orphan = store
            .put_asset(b"pure-orphan-vacuum-bytes", "image/png", Some("orphan.png"))
            .unwrap();
        let page = store.get_page(&page_id).unwrap();
        let saved = store
            .save_page_blocks(SavePageBlocksInput {
                page_id: page_id.clone(),
                expected_version: page.version,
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
                snapshot_note: Some("add snapshot-only image".to_string()),
                force_snapshot: Some(false),
            })
            .unwrap();
        store
            .save_page_blocks(SavePageBlocksInput {
                page_id: page_id.clone(),
                expected_version: saved.new_version,
                blocks: vec![BlockUpsertInput {
                    id: None,
                    parent_block_id: None,
                    block_type: "paragraph".to_string(),
                    sort_order: 1000.0,
                    props_json: "{}".to_string(),
                    content_json: "[{\"type\":\"text\",\"text\":\"image removed\"}]".to_string(),
                    plain_text: None,
                }],
                source: SnapshotSource::Cli,
                snapshot_note: Some("remove image so only snapshot references it".to_string()),
                force_snapshot: Some(true),
            })
            .unwrap();
        (snap_asset.hash, pure_orphan.hash)
    };

    let default_vacuum = parse_stdout_json(&run_nb(&["--json", "vacuum"], Some(base)));
    assert_eq!(default_vacuum["keep_snapshot_assets"], json!(true));
    assert_eq!(default_vacuum["deleted_assets"], json!(1));
    let store = NotebookStore::open_file(
        base.join("data").join("notebook.nb"),
        Some(base.join("data").join("config.json")),
    )
    .unwrap();
    assert!(store.get_asset(&snap_hash).is_ok());
    assert!(store.get_asset(&orphan_hash).is_err());
    drop(store);

    let legacy_keep = parse_stdout_json(&run_nb(
        &["--json", "vacuum", "--keep-snapshot-assets"],
        Some(base),
    ));
    assert_eq!(legacy_keep["keep_snapshot_assets"], json!(true));
    assert_eq!(legacy_keep["deleted_assets"], json!(0));

    let explicit_drop = parse_stdout_json(&run_nb(
        &["--json", "vacuum", "--drop-snapshot-assets"],
        Some(base),
    ));
    assert_eq!(explicit_drop["keep_snapshot_assets"], json!(false));
    assert_eq!(explicit_drop["deleted_assets"], json!(1));
    let store = NotebookStore::open_file(
        base.join("data").join("notebook.nb"),
        Some(base.join("data").join("config.json")),
    )
    .unwrap();
    assert!(store.get_asset(&snap_hash).is_err());
}

#[test]
fn cli_help_documents_new_safety_contracts() {
    let root = stdout_str(&run_nb(&["--help"], None));
    assert!(root.contains("--file"));
    assert!(root.contains("--db"));

    let vacuum_help = stdout_str(&run_nb(&["vacuum", "--help"], None));
    assert!(vacuum_help.contains("--drop-snapshot-assets"));
    assert!(vacuum_help.contains("--keep-snapshot-assets"));
    assert!(vacuum_help.to_lowercase().contains("default"));

    let purge_help = stdout_str(&run_nb(&["trash", "purge", "--help"], None));
    assert!(purge_help.contains("--expired"));
    assert!(purge_help.contains("cannot be combined"));

    let search_help = stdout_str(&run_nb(&["search", "--help"], None));
    assert!(search_help.contains("--limit"));
    assert!(search_help.contains("--group"));
    assert!(search_help.contains("total_matches"));

    let ls_help = stdout_str(&run_nb(&["ls", "--help"], None));
    assert!(ls_help.contains("--group"));

    let create_help = stdout_str(&run_nb(&["page", "create", "--help"], None));
    assert!(create_help.contains("--markdown-file"));
    assert!(create_help.contains("parent directory"));
}

#[test]
fn export_nb_existing_database_succeeds_while_missing_path_is_not_created() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();
    let created = parse_stdout_json(&run_nb(
        &[
            "--json",
            "page",
            "create",
            "--name",
            "ExportMe",
            "--markdown",
            "export body",
        ],
        Some(base),
    ));
    assert_eq!(created["page"]["name"], json!("ExportMe"));

    let dest = tmp.path().join("existing-export.nb");
    let dest_s = dest.to_string_lossy().to_string();
    let exported = parse_stdout_json(&run_nb(
        &["--json", "export", "nb", &dest_s],
        Some(base),
    ));
    assert_eq!(exported["page_count"], json!(1));
    assert!(dest.is_file());
    let exported_store = NotebookStore::open_file_read_only(&dest).unwrap();
    assert_eq!(exported_store.list_pages(false).unwrap()[0].name, "ExportMe");

    let missing_base = tmp.path().join("missing-base");
    let missing_dest = tmp.path().join("must-not-create.nb");
    let missing_dest_s = missing_dest.to_string_lossy().to_string();
    let missing = run_nb(
        &["--json", "export", "nb", &missing_dest_s],
        Some(&missing_base),
    );
    assert_error(&missing, 3, "NOT_FOUND");
    assert!(!missing_dest.exists());
    assert!(!missing_base.exists());
}

#[test]
fn mutating_missing_db_does_not_create_ghost_and_clap_json_errors() {
    let tmp = TempDir::new().unwrap();
    let ghost = tmp.path().join("ghost.nb");
    let ghost_s = ghost.to_string_lossy().to_string();

    // Mutating existing-target commands fail with NOT_FOUND without creating ghost.nb.
    let res = run_nb(
        &["--json", "--file", &ghost_s, "page", "delete", "Anything"],
        None,
    );
    assert_error(&res, 3, "NOT_FOUND");
    assert!(!ghost.exists());

    // Clap parse failure with --json returns VALIDATION_ERROR JSON on stderr and exit 2.
    let bad = run_nb(&["--json", "block", "insert", "PageA", "--type", "paragraph", "--unknown-flag"], None);
    assert_error(&bad, 2, "VALIDATION_ERROR");

    // Seed real DB for block validation + highlight md rendering.
    let created = parse_stdout_json(&run_nb(
        &[
            "--json",
            "--file",
            &ghost_s,
            "page",
            "create",
            "--name",
            "Doc",
            "--markdown",
            "==hi==\n\n```rust\nlet x = \"```\";\n```\n",
        ],
        None,
    ));
    let pid = created["page"]["id"].as_str().unwrap().to_string();

    // Invalid block --type fails validation cleanly.
    let bad_type = run_nb(
        &[
            "--json",
            "--file",
            &ghost_s,
            "block",
            "insert",
            &pid,
            "--type",
            "not_a_block",
            "--text",
            "hi",
        ],
        None,
    );
    assert_error(&bad_type, 2, "VALIDATION_ERROR");

    // Non-container --parent-block fails validation cleanly.
    let blocks = parse_stdout_json(&run_nb(
        &["--json", "--file", &ghost_s, "block", "list", &pid],
        None,
    ));
    let code_id = blocks["blocks"][1]["id"].as_str().unwrap();
    let bad_parent = run_nb(
        &[
            "--json",
            "--file",
            &ghost_s,
            "block",
            "insert",
            &pid,
            "--type",
            "paragraph",
            "--parent-block",
            code_id,
            "--text",
            "child",
        ],
        None,
    );
    assert_error(&bad_parent, 2, "VALIDATION_ERROR");

    // `page get --format md` preserves `==hi==` and uses longer fence around triple backticks.
    let md_out = run_nb(
        &["--file", &ghost_s, "page", "get", &pid, "--format", "md"],
        None,
    );
    assert!(md_out.status.success());
    let stdout = String::from_utf8_lossy(&md_out.stdout);
    assert!(stdout.contains("==hi=="), "got: {stdout}");
    assert!(stdout.contains("````rust"), "got: {stdout}");
}

#[test]
fn html_template_out_refuses_protected_db_sidecar_config_and_dir_paths() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();

    // Create a real portable database + config.json.
    let created = parse_stdout_json(&run_nb(
        &["--json", "page", "create", "--name", "ProtectedDoc", "--markdown", "hello"],
        Some(base),
    ));
    assert_eq!(created["page"]["name"], json!("ProtectedDoc"));

    let db_path = base.join("data").join("notebook.nb");
    let wal_path = notebook_core::db_sidecar_path(&db_path, "-wal");
    let cfg_path = base.join("data").join("config.json");
    let existing_dir = tmp.path().join("existing_dir");
    fs::create_dir_all(&existing_dir).unwrap();
    if !cfg_path.exists() {
        fs::write(&cfg_path, "{}\n").unwrap();
    }

    let db_bytes_before = fs::read(&db_path).unwrap();
    let cfg_bytes_before = fs::read(&cfg_path).unwrap();

    for target in [&db_path, &wal_path, &cfg_path, &existing_dir] {
        let target_s = target.to_string_lossy().to_string();
        let res = run_nb(
            &["--json", "html", "template", "--out", &target_s],
            Some(base),
        );
        assert_error(&res, 2, "VALIDATION_ERROR");
    }

    // Verify protected files were NOT modified or overwritten!
    assert_eq!(fs::read(&db_path).unwrap(), db_bytes_before);
    assert_eq!(fs::read(&cfg_path).unwrap(), cfg_bytes_before);

    // Writing to a normal HTML file still succeeds.
    let ok_out = tmp.path().join("template.html");
    let ok_out_s = ok_out.to_string_lossy().to_string();
    let ok_res = run_nb(&["html", "template", "--out", &ok_out_s], Some(base));
    assert!(ok_res.status.success());
    assert!(fs::read_to_string(&ok_out).unwrap().contains("<!DOCTYPE html>"));
}

#[test]
fn export_cli_rejects_blank_root_and_no_children_without_root_with_zero_artifacts() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();

    let _ = parse_stdout_json(&run_nb(
        &["--json", "page", "create", "--name", "RootDoc", "--markdown", "body"],
        Some(base),
    ));

    // 1. `nb export html out.html --no-children` (without `--root`) fails clap validation & creates no file.
    let html_no_root = tmp.path().join("no_root.html");
    let html_no_root_s = html_no_root.to_string_lossy().to_string();
    let r1 = run_nb(
        &["--json", "export", "html", &html_no_root_s, "--no-children"],
        Some(base),
    );
    assert_error(&r1, 2, "VALIDATION_ERROR");
    assert!(!html_no_root.exists());

    // 2. `nb export html out.html --root "   "` fails validation & creates no file.
    let html_blank = tmp.path().join("blank_root.html");
    let html_blank_s = html_blank.to_string_lossy().to_string();
    let r2 = run_nb(
        &["--json", "export", "html", &html_blank_s, "--root", "   "],
        Some(base),
    );
    assert_error(&r2, 2, "VALIDATION_ERROR");
    assert!(!html_blank.exists());

    // 3. `nb export md out_dir --root "   "` fails validation & creates no dir.
    let md_blank = tmp.path().join("md_blank_dir");
    let md_blank_s = md_blank.to_string_lossy().to_string();
    let r3 = run_nb(
        &["--json", "export", "md", &md_blank_s, "--root", "   "],
        Some(base),
    );
    assert_error(&r3, 2, "VALIDATION_ERROR");
    assert!(!md_blank.exists());
}

#[test]
fn export_md_cli_enforces_overwrite_protection_and_custom_single_page_filename() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();

    let created = parse_stdout_json(&run_nb(
        &["--json", "page", "create", "--name", "ManualNote", "--markdown", "fresh body"],
        Some(base),
    ));
    let pid = created["page"]["id"].as_str().unwrap().to_string();

    let out_dir = tmp.path().join("md_out");
    let out_dir_s = out_dir.to_string_lossy().to_string();
    fs::create_dir_all(&out_dir).unwrap();
    fs::write(out_dir.join("ManualNote.md"), "EXISTING_DO_NOT_CLOBBER\n").unwrap();

    // Without `--overwrite`, CLI must fail with FILE_CONFLICT and keep original file intact.
    let conflict = run_nb(&["--json", "export", "md", &out_dir_s], Some(base));
    assert_error(&conflict, 2, "FILE_CONFLICT");
    assert_eq!(
        fs::read_to_string(out_dir.join("ManualNote.md")).unwrap(),
        "EXISTING_DO_NOT_CLOBBER\n"
    );

    // With `--overwrite`, export succeeds and updates the file.
    let ok = parse_stdout_json(&run_nb(
        &["--json", "export", "md", &out_dir_s, "--overwrite"],
        Some(base),
    ));
    assert_eq!(ok["page_count"], json!(1));
    assert!(fs::read_to_string(out_dir.join("ManualNote.md"))
        .unwrap()
        .contains("fresh body"));

    // Custom single-page `--filename` works with `--root` + `--no-children`.
    let custom_dir = tmp.path().join("md_custom");
    let custom_dir_s = custom_dir.to_string_lossy().to_string();
    let custom = parse_stdout_json(&run_nb(
        &[
            "--json",
            "export",
            "md",
            &custom_dir_s,
            "--root",
            &pid,
            "--no-children",
            "--filename",
            "Release Notes.md",
        ],
        Some(base),
    ));
    assert_eq!(custom["page_count"], json!(1));
    assert!(custom_dir.join("Release Notes.md").is_file());
}

#[test]
fn block_cli_rejects_pseudo_table_text_and_lossy_container_downgrade() {
    let tmp = TempDir::new().unwrap();
    let base = tmp.path();

    let created = parse_stdout_json(&run_nb(
        &["--json", "page", "create", "--name", "StructGuard"],
        Some(base),
    ));
    let pid = created["page"]["id"].as_str().unwrap().to_string();

    // 1. `--type table --text ...` on `block insert` MUST fail validation.
    let bad_tbl = run_nb(
        &[
            "--json",
            "block",
            "insert",
            &pid,
            "--type",
            "table",
            "--text",
            "A | B",
        ],
        Some(base),
    );
    assert_error(&bad_tbl, 2, "VALIDATION_ERROR");

    // 2. Create a toggle container with a child block, then try downgrading container to paragraph.
    let tog = parse_stdout_json(&run_nb(
        &[
            "--json",
            "block",
            "insert",
            &pid,
            "--type",
            "toggle",
            "--text",
            "MyToggle",
        ],
        Some(base),
    ));
    let tog_id = tog["block"]["id"].as_str().unwrap().to_string();

    let child = parse_stdout_json(&run_nb(
        &[
            "--json",
            "block",
            "insert",
            &pid,
            "--type",
            "paragraph",
            "--parent-block",
            &tog_id,
            "--text",
            "Inside toggle",
        ],
        Some(base),
    ));
    let child_id = child["block"]["id"].as_str().unwrap().to_string();

    let bad_downgrade = run_nb(
        &[
            "--json",
            "block",
            "update",
            &pid,
            &tog_id,
            "--type",
            "paragraph",
        ],
        Some(base),
    );
    assert_error(&bad_downgrade, 2, "VALIDATION_ERROR");

    // 3. Updating child block to `--type table --text ...` MUST also fail validation.
    let bad_tbl_upd = run_nb(
        &[
            "--json",
            "block",
            "update",
            &pid,
            &child_id,
            "--type",
            "table",
            "--text",
            "fake table",
        ],
        Some(base),
    );
    assert_error(&bad_tbl_upd, 2, "VALIDATION_ERROR");
}

#[test]
fn page_create_cli_prevalidates_markdown_file_leaves_no_empty_group_and_preserves_unresolved_wikilinks() {
    let tmp = TempDir::new().unwrap();
    let fresh_db = tmp.path().join("fresh.nb");
    let fresh_db_s = fresh_db.to_string_lossy().to_string();
    let missing_md = tmp.path().join("does_not_exist.md");
    let missing_md_s = missing_md.to_string_lossy().to_string();

    // 1. Fresh DB: missing `--markdown-file` must fail BEFORE creating `.nb` or any group.
    let r1 = run_nb(
        &[
            "--json",
            "--file",
            &fresh_db_s,
            "page",
            "create",
            "--name",
            "GhostPage",
            "--group",
            "GhostGroup",
            "--markdown-file",
            &missing_md_s,
        ],
        None,
    );
    assert!(!r1.status.success());
    assert!(!fresh_db.exists(), "failed page create must not leave an empty .nb file");

    // 2. Existing DB: missing `--markdown-file` with new `--group` must not leave an empty group.
    let seed = parse_stdout_json(&run_nb(
        &[
            "--json",
            "--file",
            &fresh_db_s,
            "page",
            "create",
            "--name",
            "SeedPage",
            "--group",
            "RealGroup",
        ],
        None,
    ));
    assert_eq!(seed["page"]["name"], json!("SeedPage"));

    let r2 = run_nb(
        &[
            "--json",
            "--file",
            &fresh_db_s,
            "page",
            "create",
            "--name",
            "FailPage",
            "--group",
            "ShouldNotExistGroup",
            "--markdown-file",
            &missing_md_s,
        ],
        None,
    );
    assert!(!r2.status.success());
    let groups_after = parse_stdout_json(&run_nb(
        &["--json", "--file", &fresh_db_s, "group", "list"],
        None,
    ));
    let group_names: Vec<&str> = groups_after
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|g| g["name"].as_str())
        .collect();
    assert_eq!(group_names, vec!["RealGroup"]);

    // 3. Unresolved standalone and inline wikilinks in CLI `page create --markdown` must
    // preserve original `[[...]]` text without persisting `nb-wikilink://` or broken `subpage_link`.
    let wiki_created = parse_stdout_json(&run_nb(
        &[
            "--json",
            "--file",
            &fresh_db_s,
            "page",
            "create",
            "--name",
            "WikiNote",
            "--group",
            "RealGroup",
            "--markdown",
            "[[absent|Alias]]\n\nSee [[missing|M]] and [[SeedPage]].\n",
        ],
        None,
    ));
    let wiki_pid = wiki_created["page"]["id"].as_str().unwrap().to_string();
    let store = NotebookStore::open_file_read_only(&fresh_db).unwrap();
    let blocks = store.get_page_blocks(&wiki_pid).unwrap();
    assert_eq!(blocks[0].block_type, "paragraph");
    assert_eq!(blocks[0].plain_text, "[[absent|Alias]]");
    assert!(blocks[1].plain_text.contains("[[missing|M]]"));
    assert!(!blocks[1].content_json.contains("nb-wikilink://"));
    assert!(blocks[1].content_json.contains("nb-page://"));
}
