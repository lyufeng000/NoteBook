pub mod config;
pub mod db;
pub mod error;
pub mod html_template;
pub mod id;
pub mod io;
pub mod models;
pub mod paths;
pub mod repo;
pub mod schema;

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::Value;

pub use config::{
    load_config, load_or_create_config, normalize_hex_color, patch_config_value, reset_config,
    save_config, AdvancedConfig, AppConfig, AppearanceConfig, BlockColorsConfig, CaretBlinkStyle,
    EditorConfig, LineHeightDensity, ParagraphDensity, ShortcutsConfig, ThemeMode,
};
pub use db::{CheckpointStats, NotebookDb, ReadTransactionGuard};
pub use error::{CoreError, CoreResult, ErrorPayload};
pub use html_template::{
    generate_responsive_html_template, validate_aspect_ratio, HtmlHeightMode, HtmlTemplateOutput,
    HtmlTemplateRequest, HtmlWidthMode, HtmlWidthScope,
};
pub use io::export_markdown::check_markdown_export_conflicts;
pub use io::import_notion::rewrite_markdown_links_against_store;
pub use io::{
    HtmlExportOptions, ImportOptions, ImportResult, MarkdownExportOptions, StaticExportResult,
};
pub use models::*;
pub use paths::{
    atomic_write_file, db_sidecar_path, paths_refer_to_same_target, validate_protected_output_file,
    PortablePaths,
};
pub use repo::assets::sha256_hex;
pub use repo::{collect_explicit_asset_hashes_for_export, extract_plain_text};

/// High-level facade combining the SQLite `.nb` database, portable path layout,
/// and `data/config.json` preferences.
pub struct NotebookStore {
    db: NotebookDb,
    paths: Option<PortablePaths>,
    config_path: Option<PathBuf>,
    config: AppConfig,
}

impl NotebookStore {
    /// Open or initialize a portable NoteBook instance at `paths`
    /// (`<base>/data/notebook.nb`, `<base>/data/config.json`, `<base>/cache/webview/`).
    pub fn open_portable(paths: PortablePaths) -> CoreResult<Self> {
        paths.ensure_dirs()?;
        let config_path = paths.config_file();
        let config = config::load_or_create_config(&config_path)?;
        let db = NotebookDb::open_file(paths.db_file())?;
        Ok(Self {
            db,
            paths: Some(paths),
            config_path: Some(config_path),
            config,
        })
    }

    /// Open a specific `.nb` database file with an optional `config.json` path.
    pub fn open_file(db_path: impl AsRef<Path>, config_path: Option<PathBuf>) -> CoreResult<Self> {
        let config = match &config_path {
            Some(p) => config::load_config(p)?,
            None => AppConfig::default(),
        };
        let db = NotebookDb::open_file(db_path)?;
        Ok(Self {
            db,
            paths: None,
            config_path,
            config,
        })
    }

    /// Open an existing `.nb` database strictly read-only without creating or migrating anything.
    /// Uses the default in-memory app config and never touches a config file.
    pub fn open_file_read_only(db_path: impl AsRef<Path>) -> CoreResult<Self> {
        let db = NotebookDb::open_file_read_only(db_path)?;
        Ok(Self {
            db,
            paths: None,
            config_path: None,
            config: AppConfig::default(),
        })
    }

    /// Like [`NotebookStore::open_file_read_only`], but also loads an existing `config.json`
    /// (read-only) so read-only commands can honor user preferences.
    pub fn open_file_read_only_with_config(
        db_path: impl AsRef<Path>,
        config_path: Option<PathBuf>,
    ) -> CoreResult<Self> {
        let config = match &config_path {
            Some(p) => config::load_config(p)?,
            None => AppConfig::default(),
        };
        let db = NotebookDb::open_file_read_only(db_path)?;
        Ok(Self {
            db,
            paths: None,
            config_path,
            config,
        })
    }

    /// Open an isolated in-memory store (useful for unit tests and ephemeral transforms).
    pub fn open_in_memory() -> CoreResult<Self> {
        let db = NotebookDb::open_in_memory()?;
        Ok(Self {
            db,
            paths: None,
            config_path: None,
            config: AppConfig::default(),
        })
    }

    pub fn paths(&self) -> Option<&PortablePaths> {
        self.paths.as_ref()
    }

    pub fn config_path(&self) -> Option<&Path> {
        self.config_path.as_deref()
    }

    pub fn db(&self) -> &NotebookDb {
        &self.db
    }

    pub fn db_mut(&mut self) -> &mut NotebookDb {
        &mut self.db
    }

    pub fn config(&self) -> &AppConfig {
        &self.config
    }

    pub fn set_config_in_memory(&mut self, mut cfg: AppConfig) {
        cfg.sanitize();
        self.config = cfg;
    }

    pub fn reload_config(&mut self) -> CoreResult<AppConfig> {
        if let Some(ref p) = self.config_path {
            self.config = config::load_config(p)?;
        }
        Ok(self.config.clone())
    }

    pub fn save_config(&mut self, mut cfg: AppConfig) -> CoreResult<AppConfig> {
        cfg.sanitize();
        if let Some(ref p) = self.config_path {
            config::save_config(p, &cfg)?;
        }
        self.config = cfg.clone();
        Ok(cfg)
    }

    pub fn reset_config(&mut self) -> CoreResult<AppConfig> {
        let cfg = match &self.config_path {
            Some(p) => config::reset_config(p)?,
            None => AppConfig::default(),
        };
        self.config = cfg.clone();
        Ok(cfg)
    }

    pub fn patch_config(&mut self, dot_path: &str, value: Value) -> CoreResult<AppConfig> {
        let cfg = match &self.config_path {
            Some(p) => config::patch_config_value(p, dot_path, value)?,
            None => {
                let mut root = serde_json::to_value(&self.config)?;
                let segments: Vec<&str> = dot_path
                    .split('.')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect();
                if segments.is_empty() {
                    return Err(CoreError::Config("Config key path cannot be empty".into()));
                }
                let mut cursor = &mut root;
                for seg in &segments[..segments.len() - 1] {
                    cursor = cursor.get_mut(*seg).ok_or_else(|| {
                        CoreError::Config(format!(
                            "Unknown config path segment '{seg}' in '{dot_path}'"
                        ))
                    })?;
                }
                let leaf = segments[segments.len() - 1];
                let obj = cursor.as_object_mut().ok_or_else(|| {
                    CoreError::Config(format!("Parent of '{dot_path}' is not a JSON object"))
                })?;
                if !obj.contains_key(leaf) {
                    return Err(CoreError::Config(format!(
                        "Unknown config key '{dot_path}'"
                    )));
                }
                obj.insert(leaf.to_string(), value);
                let mut updated: AppConfig = serde_json::from_value(root)?;
                updated.sanitize();
                updated
            }
        };
        self.config = cfg.clone();
        Ok(cfg)
    }

    pub fn data_version(&self) -> CoreResult<i64> {
        self.db.data_version()
    }

    pub fn checkpoint_truncate(&self) -> CoreResult<CheckpointStats> {
        self.db.checkpoint_truncate()
    }

    pub fn vacuum(&self) -> CoreResult<()> {
        self.db.vacuum()
    }

    /// Ensure at least one default group exists (convenience helper for Desktop first-run).
    pub fn ensure_default_workspace(&mut self) -> CoreResult<WorkspaceTree> {
        let existing = self.list_groups(false)?;
        if existing.is_empty() {
            let group = self.create_group(CreateGroupInput {
                name: "默认笔记本".to_string(),
                sort_order: Some(1000.0),
            })?;
            let page = self.create_page(CreatePageInput {
                name: "欢迎使用 NoteBook".to_string(),
                group_id: group.id,
                parent_id: None,
                sort_order: Some(1000.0),
                icon: Some("📓".to_string()),
                full_width: Some(self.config.appearance.default_full_width),
            })?;
            let _ = self.save_page_blocks(SavePageBlocksInput {
                page_id: page.id,
                expected_version: page.version,
                blocks: vec![
                    BlockUpsertInput {
                        id: None,
                        parent_block_id: None,
                        block_type: "heading".to_string(),
                        sort_order: 1000.0,
                        props_json: r#"{"level":1}"#.to_string(),
                        content_json: r#"[{"type":"text","text":"欢迎使用 NoteBook"}]"#.to_string(),
                        plain_text: None,
                    },
                    BlockUpsertInput {
                        id: None,
                        parent_block_id: None,
                        block_type: "paragraph".to_string(),
                        sort_order: 2000.0,
                        props_json: "{}".to_string(),
                        content_json: r#"[{"type":"text","text":"纯本地、单文件便携、原生支持公式与响应式 HTML 挂载。输入 / 插入任意块。"}]"#.to_string(),
                        plain_text: None,
                    },
                ],
                source: SnapshotSource::Auto,
                snapshot_note: None,
                force_snapshot: Some(false),
            })?;
        }
        self.get_workspace_tree()
    }

    // ---- Groups ----

    pub fn list_groups(&self, include_deleted: bool) -> CoreResult<Vec<Group>> {
        repo::groups::list_groups(self.db.conn(), include_deleted)
    }

    pub fn get_group(&self, id: &str) -> CoreResult<Group> {
        repo::groups::get_group(self.db.conn(), id)
    }

    pub fn create_group(&mut self, input: CreateGroupInput) -> CoreResult<Group> {
        repo::groups::create_group(self.db.conn_mut(), input)
    }

    pub fn update_group(&mut self, id: &str, input: UpdateGroupInput) -> CoreResult<Group> {
        repo::groups::update_group(self.db.conn_mut(), id, input)
    }

    pub fn soft_delete_group(&mut self, id: &str) -> CoreResult<TrashMutationResult> {
        repo::trash::soft_delete_group(self.db.conn_mut(), id, None)
    }

    // ---- Pages & Tree ----

    pub fn get_workspace_tree(&self) -> CoreResult<WorkspaceTree> {
        repo::pages::get_workspace_tree(self.db.conn())
    }

    pub fn list_pages(&self, include_deleted: bool) -> CoreResult<Vec<Page>> {
        repo::pages::list_pages(self.db.conn(), include_deleted)
    }

    pub fn get_page(&self, id: &str) -> CoreResult<Page> {
        repo::pages::get_page_by_id(self.db.conn(), id)
    }

    pub fn resolve_page(&self, identifier: &str) -> CoreResult<Page> {
        repo::pages::resolve_page(self.db.conn(), identifier, false)
    }

    pub fn resolve_page_with_deleted(
        &self,
        identifier: &str,
        include_deleted: bool,
    ) -> CoreResult<Page> {
        repo::pages::resolve_page(self.db.conn(), identifier, include_deleted)
    }

    pub fn get_page_breadcrumbs(&self, page_id: &str) -> CoreResult<Vec<PageBreadcrumbItem>> {
        repo::pages::get_page_breadcrumbs(self.db.conn(), page_id)
    }

    pub fn get_page_with_blocks(&self, identifier: &str, lazy: bool) -> CoreResult<PageWithBlocks> {
        let page = self.resolve_page(identifier)?;
        let breadcrumbs = self.get_page_breadcrumbs(&page.id)?;
        let blocks = if lazy {
            self.get_page_blocks_lazy(&page.id)?
        } else {
            self.get_page_blocks(&page.id)?
        };
        Ok(PageWithBlocks {
            page,
            blocks,
            breadcrumbs,
            lazy,
        })
    }

    pub fn create_page(&mut self, input: CreatePageInput) -> CoreResult<Page> {
        repo::pages::create_page(self.db.conn_mut(), input)
    }

    pub fn update_page(&mut self, id: &str, input: UpdatePageInput) -> CoreResult<Page> {
        repo::pages::update_page(self.db.conn_mut(), id, input)
    }

    pub fn move_page(&mut self, input: MovePageInput) -> CoreResult<Page> {
        repo::pages::move_page(self.db.conn_mut(), input)
    }

    pub fn soft_delete_page(&mut self, id: &str) -> CoreResult<TrashMutationResult> {
        repo::trash::soft_delete_page(self.db.conn_mut(), id, None)
    }

    // ---- Blocks & Lazy Loading ----

    pub fn get_page_blocks(&self, page_id: &str) -> CoreResult<Vec<Block>> {
        repo::blocks::get_page_blocks(self.db.conn(), page_id)
    }

    pub fn get_page_blocks_lazy(&self, page_id: &str) -> CoreResult<Vec<Block>> {
        repo::blocks::get_page_blocks_lazy(self.db.conn(), page_id)
    }

    pub fn get_block_children(
        &self,
        page_id: &str,
        parent_block_id: &str,
        recursive_expanded: bool,
    ) -> CoreResult<Vec<Block>> {
        repo::blocks::get_block_children(
            self.db.conn(),
            page_id,
            parent_block_id,
            recursive_expanded,
        )
    }

    /// Recursively load ALL descendant blocks of `parent_block_id` regardless of nested
    /// `collapsed: true` flags (used for full subtree copy/duplication).
    pub fn get_block_children_full(
        &self,
        page_id: &str,
        parent_block_id: &str,
    ) -> CoreResult<Vec<Block>> {
        repo::blocks::get_block_children_full(self.db.conn(), page_id, parent_block_id)
    }

    pub fn get_block_ancestor_ids(&self, page_id: &str, block_id: &str) -> CoreResult<Vec<String>> {
        repo::blocks::get_block_ancestor_ids(self.db.conn(), page_id, block_id)
    }

    pub fn get_page_toc(&self, page_id: &str) -> CoreResult<Vec<TocItem>> {
        repo::blocks::get_page_toc(self.db.conn(), page_id)
    }

    pub fn save_page_blocks(
        &mut self,
        input: SavePageBlocksInput,
    ) -> CoreResult<SavePageBlocksResult> {
        let adv = self.config.advanced.clone();
        repo::blocks::save_page_blocks(self.db.conn_mut(), input, &adv, None)
    }

    pub fn save_page_blocks_at(
        &mut self,
        input: SavePageBlocksInput,
        now_ms: i64,
    ) -> CoreResult<SavePageBlocksResult> {
        let adv = self.config.advanced.clone();
        repo::blocks::save_page_blocks(self.db.conn_mut(), input, &adv, Some(now_ms))
    }

    pub fn insert_block(&mut self, input: InsertBlockInput) -> CoreResult<BlockMutationResult> {
        let adv = self.config.advanced.clone();
        repo::blocks::insert_block(self.db.conn_mut(), input, &adv, None)
    }

    pub fn update_block(&mut self, input: UpdateBlockInput) -> CoreResult<BlockMutationResult> {
        let adv = self.config.advanced.clone();
        repo::blocks::update_block(self.db.conn_mut(), input, &adv, None)
    }

    pub fn move_block(&mut self, input: MoveBlockInput) -> CoreResult<BlockMutationResult> {
        let adv = self.config.advanced.clone();
        repo::blocks::move_block(self.db.conn_mut(), input, &adv, None)
    }

    pub fn delete_block(
        &mut self,
        page_id: &str,
        block_id: &str,
        expected_version: i64,
        source: SnapshotSource,
        snapshot_note: Option<&str>,
    ) -> CoreResult<BlockMutationResult> {
        let adv = self.config.advanced.clone();
        repo::blocks::delete_block(
            self.db.conn_mut(),
            page_id,
            block_id,
            expected_version,
            source,
            snapshot_note,
            &adv,
            None,
        )
    }

    // ---- Search ----

    pub fn search_global(&self, query: &str, options: SearchOptions) -> CoreResult<Vec<SearchHit>> {
        repo::search::search_global(self.db.conn(), query, &options)
    }

    pub fn search_in_page(
        &self,
        page_id: &str,
        query: &str,
        case_sensitive: bool,
    ) -> CoreResult<InPageSearchResult> {
        repo::search::search_in_page(self.db.conn(), page_id, query, case_sensitive)
    }

    // ---- Assets & GC ----

    pub fn put_asset(
        &mut self,
        data: &[u8],
        mime: &str,
        filename: Option<&str>,
    ) -> CoreResult<AssetMeta> {
        repo::assets::put_asset(self.db.conn_mut(), data, mime, filename)
    }

    pub fn get_asset(&self, hash: &str) -> CoreResult<AssetBlob> {
        repo::assets::get_asset(self.db.conn(), hash)
    }

    pub fn get_asset_meta(&self, hash: &str) -> CoreResult<AssetMeta> {
        repo::assets::get_asset_meta(self.db.conn(), hash)
    }

    pub fn list_assets(&self) -> CoreResult<Vec<AssetMeta>> {
        repo::assets::list_assets(self.db.conn())
    }

    pub fn gc_orphan_assets(&mut self, options: GcOptions) -> CoreResult<GcResult> {
        repo::assets::gc_orphan_assets(self.db.conn_mut(), options)
    }

    pub fn gc_orphan_assets_with_protection(
        &mut self,
        options: GcOptions,
        min_age_ms: i64,
        protected_hashes: &HashSet<String>,
    ) -> CoreResult<GcResult> {
        repo::assets::gc_orphan_assets_with_protection(
            self.db.conn_mut(),
            options,
            min_age_ms,
            protected_hashes,
            None,
        )
    }

    // ---- Snapshots ----

    pub fn create_snapshot(
        &mut self,
        page_id: &str,
        source: SnapshotSource,
        note: Option<&str>,
    ) -> CoreResult<SnapshotMeta> {
        let max_keep = self.config.advanced.snapshot_max_per_page;
        repo::snapshots::create_snapshot(self.db.conn_mut(), page_id, source, note, max_keep, None)
    }

    pub fn list_snapshots(&self, page_id: &str) -> CoreResult<Vec<SnapshotMeta>> {
        repo::snapshots::list_snapshots(self.db.conn(), page_id)
    }

    pub fn get_snapshot_detail(&self, snapshot_id: &str) -> CoreResult<SnapshotDetail> {
        repo::snapshots::get_snapshot_detail(self.db.conn(), snapshot_id)
    }

    pub fn rollback_snapshot(
        &mut self,
        page_id: &str,
        snapshot_id: &str,
    ) -> CoreResult<RollbackResult> {
        let max_keep = self.config.advanced.snapshot_max_per_page;
        repo::snapshots::rollback_snapshot(self.db.conn_mut(), page_id, snapshot_id, max_keep, None)
    }

    pub fn rollback_snapshot_at(
        &mut self,
        page_id: &str,
        snapshot_id: &str,
        now_ms: i64,
    ) -> CoreResult<RollbackResult> {
        let max_keep = self.config.advanced.snapshot_max_per_page;
        repo::snapshots::rollback_snapshot(
            self.db.conn_mut(),
            page_id,
            snapshot_id,
            max_keep,
            Some(now_ms),
        )
    }

    // ---- Trash (30-day soft delete) ----

    pub fn list_trash(&self) -> CoreResult<Vec<TrashItem>> {
        repo::trash::list_trash(self.db.conn(), self.config.advanced.trash_retention_days)
    }

    pub fn restore_page(&mut self, page_id: &str) -> CoreResult<Page> {
        repo::trash::restore_page(self.db.conn_mut(), page_id)
    }

    pub fn restore_group(&mut self, group_id: &str) -> CoreResult<Group> {
        repo::trash::restore_group(self.db.conn_mut(), group_id)
    }

    pub fn permanently_delete_page(&mut self, page_id: &str) -> CoreResult<usize> {
        repo::trash::permanently_delete_page(self.db.conn_mut(), page_id)
    }

    pub fn permanently_delete_group(&mut self, group_id: &str) -> CoreResult<usize> {
        repo::trash::permanently_delete_group(self.db.conn_mut(), group_id)
    }

    pub fn empty_trash(&mut self, run_gc_and_vacuum: Option<bool>) -> CoreResult<EmptyTrashResult> {
        let run_gc = run_gc_and_vacuum.unwrap_or(self.config.advanced.auto_gc_on_empty_trash);
        repo::trash::empty_trash(self.db.conn_mut(), run_gc)
    }

    pub fn empty_trash_with_protection(
        &mut self,
        run_gc_and_vacuum: Option<bool>,
        min_age_ms: i64,
        protected_hashes: &HashSet<String>,
    ) -> CoreResult<EmptyTrashResult> {
        let run_gc = run_gc_and_vacuum.unwrap_or(self.config.advanced.auto_gc_on_empty_trash);
        repo::trash::empty_trash_with_protection(
            self.db.conn_mut(),
            run_gc,
            min_age_ms,
            protected_hashes,
        )
    }

    pub fn purge_expired_trash(
        &mut self,
        now_override: Option<i64>,
    ) -> CoreResult<EmptyTrashResult> {
        let retention = self.config.advanced.trash_retention_days;
        let run_gc = self.config.advanced.auto_gc_on_empty_trash;
        repo::trash::purge_expired_trash(self.db.conn_mut(), retention, now_override, run_gc)
    }

    // ---- Export (`VACUUM INTO`, Markdown, Offline Static HTML) ----

    pub fn export_full_notebook(&self, dest_path: impl AsRef<Path>) -> CoreResult<ExportResult> {
        repo::export::export_full_notebook_with_config(
            self.db.conn(),
            self.db.path(),
            self.config_path.as_deref(),
            dest_path.as_ref(),
        )
    }

    pub fn export_subtree(
        &self,
        root_page_identifier: &str,
        dest_path: impl AsRef<Path>,
    ) -> CoreResult<ExportResult> {
        repo::export::export_subtree_with_config(
            self.db.conn(),
            self.db.path(),
            self.config_path.as_deref(),
            root_page_identifier,
            dest_path.as_ref(),
        )
    }

    pub fn export_single_page(
        &self,
        page_identifier: &str,
        dest_path: impl AsRef<Path>,
    ) -> CoreResult<ExportResult> {
        repo::export::export_single_page_with_config(
            self.db.conn(),
            self.db.path(),
            self.config_path.as_deref(),
            page_identifier,
            dest_path.as_ref(),
        )
    }

    pub fn check_markdown_export_conflicts(
        &self,
        dest_dir: impl AsRef<Path>,
        opts: &MarkdownExportOptions,
    ) -> CoreResult<Vec<String>> {
        io::export_markdown::check_markdown_export_conflicts(self, dest_dir.as_ref(), opts)
    }

    pub fn export_markdown(
        &self,
        dest_dir: impl AsRef<Path>,
        opts: &MarkdownExportOptions,
    ) -> CoreResult<StaticExportResult> {
        io::export_markdown::export_markdown(self, dest_dir.as_ref(), opts)
    }

    pub fn export_html(
        &self,
        dest_path: impl AsRef<Path>,
        opts: &HtmlExportOptions,
    ) -> CoreResult<StaticExportResult> {
        io::export_html::export_html(self, dest_path.as_ref(), opts)
    }

    // ---- Import (Notion ZIP/Dir, Obsidian Vault, External `.nb`) ----

    pub fn import_notion(
        &mut self,
        source_path: impl AsRef<Path>,
        opts: &ImportOptions,
    ) -> CoreResult<ImportResult> {
        io::import_notion::import_notion(self, source_path.as_ref(), opts)
    }

    pub fn import_obsidian(
        &mut self,
        vault_dir: impl AsRef<Path>,
        opts: &ImportOptions,
    ) -> CoreResult<ImportResult> {
        io::import_obsidian::import_obsidian(self, vault_dir.as_ref(), opts)
    }

    pub fn import_notebook_file(
        &mut self,
        src_nb: impl AsRef<Path>,
        opts: &ImportOptions,
    ) -> CoreResult<ImportResult> {
        io::import_nb::import_notebook_file(self, src_nb.as_ref(), opts)
    }

    // ---- Responsive HTML Mount Template ----

    pub fn default_html_template_request(&self) -> HtmlTemplateRequest {
        HtmlTemplateRequest {
            title: None,
            width_pct: self.config.advanced.html_default_width_pct,
            width_mode: HtmlWidthMode::ContentPct,
            height_mode: self.config.advanced.html_default_height_mode,
            aspect_ratio: Some(self.config.advanced.html_default_aspect_ratio.clone()),
            viewport_height_pct: Some(self.config.advanced.html_default_viewport_height_pct),
            theme: Some(match self.config.appearance.theme {
                ThemeMode::Light => "light".to_string(),
                ThemeMode::Dark => "dark".to_string(),
                ThemeMode::System => "auto".to_string(),
            }),
            allow_external_cdn: self.config.advanced.html_allow_external_cdn,
        }
    }

    pub fn generate_html_template(
        &self,
        req: &HtmlTemplateRequest,
    ) -> CoreResult<HtmlTemplateOutput> {
        generate_responsive_html_template(req)
    }
}
