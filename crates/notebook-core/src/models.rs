use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Group {
    pub id: String,
    pub name: String,
    pub sort_order: f64,
    pub collapsed: bool,
    pub deleted_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateGroupInput {
    pub name: String,
    pub sort_order: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateGroupInput {
    pub name: Option<String>,
    pub sort_order: Option<f64>,
    pub collapsed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Page {
    pub id: String,
    pub name: String,
    pub group_id: String,
    pub parent_id: Option<String>,
    pub sort_order: f64,
    pub icon: Option<String>,
    pub pinned: bool,
    pub full_width: bool,
    pub version: i64,
    pub deleted_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PageTreeNode {
    #[serde(flatten)]
    pub page: Page,
    pub children: Vec<PageTreeNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GroupTree {
    #[serde(flatten)]
    pub group: Group,
    pub pages: Vec<PageTreeNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkspaceTree {
    pub groups: Vec<GroupTree>,
    pub pinned_pages: Vec<Page>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PageBreadcrumbItem {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AmbiguousPageCandidate {
    pub id: String,
    pub name: String,
    pub group_id: String,
    pub group_name: String,
    /// Relative hierarchy path without group prefix, e.g. `父页面/子页面`.
    pub path: String,
    /// Full hierarchy path with group prefix, e.g. `分组名/父页面/子页面`.
    pub full_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatePageInput {
    pub name: String,
    pub group_id: String,
    pub parent_id: Option<String>,
    pub sort_order: Option<f64>,
    pub icon: Option<String>,
    pub pinned: Option<bool>,
    pub full_width: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdatePageInput {
    pub name: Option<String>,
    /// Use `Some(Some(icon))` to set icon, `Some(None)` to clear icon, `None` to leave unchanged.
    #[serde(default)]
    pub icon: Option<Option<String>>,
    pub pinned: Option<bool>,
    pub full_width: Option<bool>,
    pub sort_order: Option<f64>,
    /// Optional optimistic lock check when updating page metadata.
    pub expected_version: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MovePageInput {
    pub page_id: String,
    pub target_group_id: String,
    pub target_parent_id: Option<String>,
    pub sort_order: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Block {
    pub id: String,
    pub page_id: String,
    pub parent_block_id: Option<String>,
    #[serde(rename = "type")]
    pub block_type: String,
    pub sort_order: f64,
    pub props_json: String,
    pub content_json: String,
    pub plain_text: String,
    pub updated_at: i64,
    #[serde(default)]
    pub has_children: bool,
    #[serde(default)]
    pub child_count: i64,
}

impl Block {
    pub fn props_value(&self) -> Value {
        serde_json::from_str(&self.props_json).unwrap_or_else(|_| Value::Object(Default::default()))
    }

    pub fn content_value(&self) -> Value {
        serde_json::from_str(&self.content_json).unwrap_or_else(|_| Value::Array(Vec::new()))
    }
}

fn default_props_json() -> String {
    "{}".to_string()
}

fn default_content_json() -> String {
    "[]".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockUpsertInput {
    pub id: Option<String>,
    pub parent_block_id: Option<String>,
    #[serde(rename = "type")]
    pub block_type: String,
    pub sort_order: f64,
    #[serde(default = "default_props_json")]
    pub props_json: String,
    #[serde(default = "default_content_json")]
    pub content_json: String,
    /// When omitted or empty, automatically extracted from `content_json` and `props_json`.
    pub plain_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavePageBlocksInput {
    pub page_id: String,
    pub expected_version: i64,
    pub blocks: Vec<BlockUpsertInput>,
    #[serde(default)]
    pub source: SnapshotSource,
    pub snapshot_note: Option<String>,
    /// Override snapshot policy if explicitly needed.
    pub force_snapshot: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavePageBlocksResult {
    pub page_id: String,
    pub new_version: i64,
    pub updated_at: i64,
    pub saved_count: usize,
    pub blocks: Vec<Block>,
    pub snapshot_created: Option<SnapshotMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InsertBlockInput {
    pub page_id: String,
    pub expected_version: i64,
    pub block: BlockUpsertInput,
    #[serde(default)]
    pub source: SnapshotSource,
    pub snapshot_note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateBlockInput {
    pub page_id: String,
    pub block_id: String,
    pub expected_version: i64,
    #[serde(rename = "type")]
    pub block_type: Option<String>,
    pub sort_order: Option<f64>,
    pub props_json: Option<String>,
    pub content_json: Option<String>,
    pub plain_text: Option<String>,
    #[serde(default)]
    pub source: SnapshotSource,
    pub snapshot_note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MoveBlockInput {
    pub page_id: String,
    pub block_id: String,
    pub expected_version: i64,
    pub new_parent_block_id: Option<String>,
    pub new_sort_order: f64,
    #[serde(default)]
    pub source: SnapshotSource,
    pub snapshot_note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockMutationResult {
    pub page_id: String,
    pub new_version: i64,
    pub block: Option<Block>,
    pub snapshot_created: Option<SnapshotMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageWithBlocks {
    pub page: Page,
    pub blocks: Vec<Block>,
    pub breadcrumbs: Vec<PageBreadcrumbItem>,
    pub lazy: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TocItem {
    pub block_id: String,
    pub level: u8,
    pub text: String,
    pub is_toggle: bool,
    pub collapsed: bool,
    pub ancestor_block_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AssetMeta {
    pub hash: String,
    pub mime: String,
    pub filename: String,
    pub size_bytes: i64,
    pub created_at: i64,
    #[serde(default)]
    pub deduplicated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AssetBlob {
    #[serde(flatten)]
    pub meta: AssetMeta,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct GcOptions {
    /// Preserve assets still referenced inside `page_snapshots` so rollbacks keep working.
    pub keep_snapshot_refs: bool,
    /// Run SQLite `VACUUM` + `wal_checkpoint(TRUNCATE)` after deleting orphaned blobs.
    pub run_vacuum: bool,
}

impl Default for GcOptions {
    fn default() -> Self {
        Self {
            keep_snapshot_refs: true,
            run_vacuum: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GcResult {
    pub deleted_assets: usize,
    pub reclaimed_bytes: i64,
    pub vacuumed: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotSource {
    Cli,
    #[default]
    Manual,
    Auto,
}

impl SnapshotSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            SnapshotSource::Cli => "cli",
            SnapshotSource::Manual => "manual",
            SnapshotSource::Auto => "auto",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "cli" => SnapshotSource::Cli,
            "auto" => SnapshotSource::Auto,
            _ => SnapshotSource::Manual,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SnapshotMeta {
    pub id: String,
    pub page_id: String,
    pub source: SnapshotSource,
    pub note: String,
    pub compressed_bytes: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SnapshotPayload {
    pub schema_version: u32,
    pub page_name: String,
    pub page_icon: Option<String>,
    pub full_width: bool,
    pub page_version: i64,
    pub blocks: Vec<Block>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SnapshotDetail {
    #[serde(flatten)]
    pub meta: SnapshotMeta,
    pub payload: SnapshotPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RollbackResult {
    pub page_id: String,
    pub restored_from_snapshot_id: String,
    pub backup_snapshot_id: String,
    pub new_version: i64,
    pub block_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchMatchLocation {
    Title,
    Content,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchOptions {
    pub limit: usize,
    pub group_id: Option<String>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            limit: 50,
            group_id: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SearchHit {
    pub page_id: String,
    pub page_name: String,
    pub group_id: String,
    pub group_name: String,
    pub page_path: String,
    pub block_id: Option<String>,
    pub block_type: Option<String>,
    pub matched_in: SearchMatchLocation,
    pub snippet: String,
    pub score: f64,
    pub ancestor_block_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InPageMatch {
    pub block_id: String,
    pub block_type: String,
    pub plain_text: String,
    pub match_index_in_block: usize,
    pub char_start: usize,
    pub char_end: usize,
    pub snippet: String,
    pub ancestor_block_ids: Vec<String>,
    pub inside_collapsed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InPageSearchResult {
    pub page_id: String,
    pub query: String,
    pub total_matches: usize,
    pub matches: Vec<InPageMatch>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrashItemKind {
    Group,
    Page,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TrashItem {
    pub kind: TrashItemKind,
    pub id: String,
    pub name: String,
    pub group_id: String,
    pub parent_id: Option<String>,
    pub deleted_at: i64,
    pub expires_at: i64,
    pub child_page_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TrashMutationResult {
    pub affected_groups: usize,
    pub affected_pages: usize,
    pub deleted_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EmptyTrashResult {
    pub purged_groups: usize,
    pub purged_pages: usize,
    pub gc: Option<GcResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExportResult {
    pub output_path: String,
    pub page_count: usize,
    pub block_count: usize,
    pub asset_count: usize,
    pub file_size_bytes: u64,
}
