use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use notebook_core::{
    AppConfig, Block as CoreBlock, BlockUpsertInput, CoreError, CreateGroupInput, CreatePageInput,
    Group, HtmlExportOptions, HtmlHeightMode, HtmlWidthMode, ImportOptions, MarkdownExportOptions,
    MovePageInput, NotebookStore, Page, PageBreadcrumbItem, SavePageBlocksInput, SearchOptions,
    SnapshotSource, ThemeMode, TrashItemKind, UpdateGroupInput, UpdatePageInput,
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_updater::UpdaterExt;

use crate::fonts;
use crate::protocol;
use crate::AppState;

pub const UPDATE_ENDPOINT: &str =
    "https://github.com/lyufeng000/NoteBook/releases/latest/download/latest.json";
pub const REPO_URL: &str = "https://github.com/lyufeng000/NoteBook";
pub const UPDATE_PROGRESS_EVENT: &str = "nb://update-progress";

// ============================================================================
// Wire DTOs aligned 1:1 with `desktop/src/lib/types.ts` and `ipc.ts`
// ============================================================================

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceTreeDto {
    pub groups: Vec<Group>,
    pub pages: Vec<Page>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockDto {
    pub id: String,
    pub page_id: String,
    pub parent_block_id: Option<String>,
    #[serde(rename = "type")]
    pub block_type: String,
    pub sort_order: f64,
    #[serde(default = "default_json_object")]
    pub props: Value,
    #[serde(default = "default_json_array")]
    pub content: Value,
    #[serde(default)]
    pub plain_text: String,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<BlockDto>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children_count: Option<i64>,
}

fn default_json_object() -> Value {
    Value::Object(Map::new())
}

fn default_json_array() -> Value {
    Value::Array(Vec::new())
}

#[derive(Debug, Clone, Serialize)]
pub struct PageDetailDto {
    pub page: Page,
    pub blocks: Vec<BlockDto>,
    pub breadcrumbs: Vec<PageBreadcrumbItem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SaveBlocksResultDto {
    pub page_id: String,
    pub version: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct GlobalSearchHitDto {
    pub page_id: String,
    pub page_name: String,
    pub page_path: String,
    pub block_id: Option<String>,
    pub block_type: Option<String>,
    pub snippet: String,
    pub rank: f64,
    pub ancestor_block_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PageFindMatchDto {
    pub block_id: String,
    pub ancestor_block_ids: Vec<String>,
    pub plain_text: String,
    pub match_start: usize,
    pub match_end: usize,
    pub match_index_in_block: usize,
    pub global_index: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct AssetUploadResultDto {
    pub hash: String,
    pub mime: String,
    pub filename: String,
    pub size_bytes: i64,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PageSnapshotDto {
    pub id: String,
    pub page_id: String,
    pub source: SnapshotSource,
    pub note: Option<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_count: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TrashItemDto {
    pub kind: TrashItemKind,
    pub id: String,
    pub name: String,
    pub group_id: Option<String>,
    pub parent_id: Option<String>,
    pub deleted_at: i64,
    pub expires_at: i64,
    pub child_page_count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct EmptyTrashDto {
    pub purged_count: usize,
    pub freed_bytes: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HtmlTemplateRequestDto {
    pub title: Option<String>,
    pub width_mode: Option<String>,
    pub width_pct: Option<u8>,
    pub height_mode: Option<String>,
    pub aspect_ratio: Option<String>,
    pub viewport_height_pct: Option<u8>,
    pub theme: Option<String>,
    pub allow_external_cdn: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FileFilterDto {
    pub name: String,
    pub extensions: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExportRequestDto {
    pub format: String,
    pub root_page_id: Option<String>,
    #[serde(default)]
    pub include_children: Option<bool>,
    pub output_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ImportRequestDto {
    pub format: String,
    pub source_path: String,
    pub target_group_id: Option<String>,
    pub target_parent_page_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TransferResultDto {
    pub ok: bool,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported_pages: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RuntimePathsDto {
    pub base_dir: String,
    pub data_dir: String,
    pub db_file: String,
    pub config_file: String,
    pub webview_cache_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppInfoDto {
    pub version: String,
    pub update_endpoint: String,
    pub repo_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateCheckResultDto {
    pub available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub body: Option<String>,
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateProgressEventDto {
    pub downloaded: u64,
    pub total: Option<u64>,
    pub stage: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize)]
struct UpdatePageParams {
    id: String,
    name: Option<String>,
    group_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    parent_id: Option<Option<String>>,
    sort_order: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    icon: Option<Option<String>>,
    full_width: Option<bool>,
}

// ============================================================================
// Internal Helpers: Error Formatting, Block Tree Mapping & Lazy Merge
// ============================================================================

fn map_err(err: CoreError) -> String {
    let payload = err.to_payload();
    format!("[{}] {}", payload.code, payload.message)
}

async fn run_store<T: Send + 'static>(
    state: &State<'_, AppState>,
    f: impl FnOnce(&AppState, &mut NotebookStore) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let cloned = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = cloned
            .store
            .lock()
            .map_err(|_| "[INTERNAL_ERROR] Store mutex poisoned".to_string())?;
        let store = guard
            .as_mut()
            .ok_or_else(|| "[STORE_CLOSED] Database store is already closed".to_string())?;
        f(&cloned, store)
    })
    .await
    .map_err(|e| format!("[INTERNAL_ERROR] Worker task panicked: {e}"))?
}

fn same_canonical_or_parent_path(a: &Path, b: &Path) -> bool {
    if let (Ok(ca), Ok(cb)) = (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        return ca == cb;
    }
    if let (Some(ap), Some(af), Ok(cb)) = (a.parent(), a.file_name(), std::fs::canonicalize(b)) {
        let ap_resolved = if ap.as_os_str().is_empty() {
            Path::new(".")
        } else {
            ap
        };
        if let Ok(cap) = std::fs::canonicalize(ap_resolved) {
            return cap.join(af) == cb;
        }
    }
    false
}

fn core_block_to_dto(block: &CoreBlock, loaded_children: Option<Vec<BlockDto>>) -> BlockDto {
    let mut props = block.props_value();
    if !props.is_object() {
        props = Value::Object(Map::new());
    }
    if block.has_children {
        if let Some(obj) = props.as_object_mut() {
            obj.insert("has_children".to_string(), Value::Bool(true));
        }
    }

    let children_count = if block.child_count > 0 {
        Some(block.child_count)
    } else if let Some(ref kids) = loaded_children {
        if kids.is_empty() {
            None
        } else {
            Some(kids.len() as i64)
        }
    } else {
        None
    };

    let children = match loaded_children {
        Some(kids) if !kids.is_empty() => Some(kids),
        _ => None,
    };

    BlockDto {
        id: block.id.clone(),
        page_id: block.page_id.clone(),
        parent_block_id: block.parent_block_id.clone(),
        block_type: block.block_type.clone(),
        sort_order: block.sort_order,
        props,
        content: block.content_value(),
        plain_text: block.plain_text.clone(),
        updated_at: block.updated_at,
        children,
        children_count,
    }
}

/// Assemble flat `notebook_core::Block` rows into the nested tree expected by TipTap / frontend.
/// Collapsed blocks with unloaded children keep `children: None`, `children_count: Some(n)`,
/// and `props.has_children = true`.
pub(crate) fn build_block_tree(
    flat_blocks: Vec<CoreBlock>,
    root_parent_id: Option<&str>,
) -> Vec<BlockDto> {
    let mut by_parent: HashMap<Option<String>, Vec<CoreBlock>> = HashMap::new();
    for b in flat_blocks {
        by_parent
            .entry(b.parent_block_id.clone())
            .or_default()
            .push(b);
    }
    for list in by_parent.values_mut() {
        list.sort_by(|a, b| {
            a.sort_order
                .partial_cmp(&b.sort_order)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.id.cmp(&b.id))
        });
    }

    fn assemble(
        parent_key: &Option<String>,
        by_parent: &HashMap<Option<String>, Vec<CoreBlock>>,
        visited: &mut HashSet<String>,
    ) -> Vec<BlockDto> {
        let Some(siblings) = by_parent.get(parent_key) else {
            return Vec::new();
        };
        siblings
            .iter()
            .filter_map(|b| {
                if !visited.insert(b.id.clone()) {
                    return None;
                }
                let child_key = Some(b.id.clone());
                let loaded_children = if by_parent.contains_key(&child_key) {
                    Some(assemble(&child_key, by_parent, visited))
                } else {
                    None
                };
                Some(core_block_to_dto(b, loaded_children))
            })
            .collect()
    }

    let root_key = root_parent_id.map(str::to_string);
    let mut visited = HashSet::new();
    assemble(&root_key, &by_parent, &mut visited)
}

fn is_lazy_unloaded_placeholder(block: &BlockDto) -> bool {
    if block.children.is_some() {
        return false;
    }
    let Some(obj) = block.props.as_object() else {
        return false;
    };
    let collapsed = obj
        .get("collapsed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let has_children = obj
        .get("has_children")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || block.children_count.unwrap_or(0) > 0;
    collapsed && has_children
}

/// Flatten nested frontend `BlockDto[]` into `Vec<BlockUpsertInput>` while preserving any
/// lazily-unloaded child subtrees of collapsed blocks that were never expanded in the editor.
pub(crate) fn flatten_blocks_with_lazy_preserve(
    incoming: &[BlockDto],
    existing_flat: &[CoreBlock],
) -> Vec<BlockUpsertInput> {
    let mut existing_by_parent: HashMap<String, Vec<&CoreBlock>> = HashMap::new();
    for b in existing_flat {
        if let Some(ref pid) = b.parent_block_id {
            existing_by_parent.entry(pid.clone()).or_default().push(b);
        }
    }
    for list in existing_by_parent.values_mut() {
        list.sort_by(|a, b| {
            a.sort_order
                .partial_cmp(&b.sort_order)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.id.cmp(&b.id))
        });
    }

    fn append_existing_subtree(
        parent_id: &str,
        existing_by_parent: &HashMap<String, Vec<&CoreBlock>>,
        out: &mut Vec<BlockUpsertInput>,
    ) {
        let Some(children) = existing_by_parent.get(parent_id) else {
            return;
        };
        for child in children {
            out.push(BlockUpsertInput {
                id: Some(child.id.clone()),
                parent_block_id: Some(parent_id.to_string()),
                block_type: child.block_type.clone(),
                sort_order: child.sort_order,
                props_json: child.props_json.clone(),
                content_json: child.content_json.clone(),
                plain_text: if child.plain_text.is_empty() {
                    None
                } else {
                    Some(child.plain_text.clone())
                },
            });
            append_existing_subtree(&child.id, existing_by_parent, out);
        }
    }

    fn flatten_level(
        nodes: &[BlockDto],
        parent_id: Option<&str>,
        existing_by_parent: &HashMap<String, Vec<&CoreBlock>>,
        out: &mut Vec<BlockUpsertInput>,
    ) {
        for (idx, node) in nodes.iter().enumerate() {
            let block_id = if node.id.trim().is_empty() {
                None
            } else {
                Some(node.id.clone())
            };
            let sort_order = if node.sort_order.is_finite() && node.sort_order > 0.0 {
                node.sort_order
            } else {
                ((idx + 1) as f64) * 1000.0
            };

            let mut props_val = node.props.clone();
            if !props_val.is_object() {
                props_val = Value::Object(Map::new());
            }
            // Remove transient UI-only marker `has_children` so stored JSON stays clean;
            // `notebook-core` recomputes accurate `has_children` and `child_count` on read.
            if let Some(obj) = props_val.as_object_mut() {
                obj.remove("has_children");
                if node.children.is_some() {
                    // Caller explicitly supplied authoritative children (including empty `[]`);
                    // never resurrect deleted disk children under a newly emptied collapsed toggle.
                    obj.insert("preserve_unloaded_children".to_string(), Value::Bool(false));
                    obj.insert("has_children".to_string(), Value::Bool(false));
                    obj.remove("children_count");
                }
            }

            let props_json =
                serde_json::to_string(&props_val).unwrap_or_else(|_| "{}".to_string());
            let content_json =
                serde_json::to_string(&node.content).unwrap_or_else(|_| "[]".to_string());
            let plain_text = if node.plain_text.is_empty() {
                None
            } else {
                Some(node.plain_text.clone())
            };

            out.push(BlockUpsertInput {
                id: block_id.clone(),
                parent_block_id: parent_id.map(str::to_string),
                block_type: node.block_type.clone(),
                sort_order,
                props_json,
                content_json,
                plain_text,
            });

            if let Some(ref kids) = node.children {
                if !kids.is_empty() {
                    flatten_level(kids, block_id.as_deref(), existing_by_parent, out);
                }
            } else if is_lazy_unloaded_placeholder(node) {
                if let Some(ref bid) = block_id {
                    append_existing_subtree(bid, existing_by_parent, out);
                }
            }
        }
    }

    let mut out = Vec::new();
    flatten_level(incoming, None, &existing_by_parent, &mut out);
    out
}

fn char_index_to_utf16(text: &str, char_idx: usize) -> usize {
    text.chars().take(char_idx).map(char::len_utf16).sum()
}

fn build_page_detail(
    store: &NotebookStore,
    page_id: &str,
    lazy_collapsed: bool,
) -> Result<PageDetailDto, String> {
    let detail = store
        .get_page_with_blocks(page_id, lazy_collapsed)
        .map_err(map_err)?;
    let blocks = build_block_tree(detail.blocks, None);
    Ok(PageDetailDto {
        page: detail.page,
        blocks,
        breadcrumbs: detail.breadcrumbs,
    })
}

fn file_path_to_string(fp: FilePath) -> Option<String> {
    fp.into_path()
        .ok()
        .map(|p| p.to_string_lossy().to_string())
}

// ============================================================================
// Workspace, Group & Page Commands
// ============================================================================

#[tauri::command]
pub async fn get_workspace_tree(state: State<'_, AppState>) -> Result<WorkspaceTreeDto, String> {
    run_store(&state, |_state, store| {
        let groups = store.list_groups(false).map_err(map_err)?;
        let pages = store.list_pages(false).map_err(map_err)?;
        Ok(WorkspaceTreeDto { groups, pages })
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_group(state: State<'_, AppState>, name: String) -> Result<Group, String> {
    run_store(&state, move |_state, store| {
        store
            .create_group(CreateGroupInput {
                name,
                sort_order: None,
            })
            .map_err(map_err)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_group(
    state: State<'_, AppState>,
    id: String,
    name: Option<String>,
    collapsed: Option<bool>,
    sort_order: Option<f64>,
) -> Result<Group, String> {
    run_store(&state, move |_state, store| {
        store
            .update_group(
                &id,
                UpdateGroupInput {
                    name,
                    sort_order,
                    collapsed,
                },
            )
            .map_err(map_err)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_group(state: State<'_, AppState>, id: String) -> Result<(), String> {
    run_store(&state, move |state, store| {
        store.soft_delete_group(&id).map_err(map_err)?;
        state.sync_watcher_baseline(store);
        Ok(())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_page(
    state: State<'_, AppState>,
    name: String,
    group_id: String,
    parent_id: Option<String>,
    icon: Option<String>,
    full_width: Option<bool>,
) -> Result<Page, String> {
    run_store(&state, move |state, store| {
        let page = store
            .create_page(CreatePageInput {
                name,
                group_id,
                parent_id,
                sort_order: None,
                icon,
                full_width,
            })
            .map_err(map_err)?;
        state.record_page_state(&page.id, page.version, page.updated_at);
        Ok(page)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn get_page(
    state: State<'_, AppState>,
    page_id: String,
    lazy_collapsed: Option<bool>,
) -> Result<PageDetailDto, String> {
    run_store(&state, move |_state, store| {
        build_page_detail(store, &page_id, lazy_collapsed.unwrap_or(true))
    })
    .await
}

/// Apply a page metadata update and optional move through one atomic core transaction.
fn apply_update_page(store: &mut NotebookStore, params: UpdatePageParams) -> Result<Page, String> {
    let need_move = params.group_id.is_some() || params.parent_id.is_some();
    let need_meta = params.name.is_some()
        || params.icon.is_some()
        || params.full_width.is_some()
        || params.sort_order.is_some();
    if !need_move && !need_meta {
        // Preserve the historical command contract: an empty patch is a pure read (no version bump).
        return store.get_page(&params.id).map_err(map_err);
    }
    let move_input = if need_move {
        // Read-only lookup for filling target defaults (current group / parent).
        let existing = store.get_page(&params.id).map_err(map_err)?;
        Some(MovePageInput {
            page_id: params.id.clone(),
            target_group_id: params
                .group_id
                .clone()
                .unwrap_or_else(|| existing.group_id.clone()),
            target_parent_id: match params.parent_id.clone() {
                Some(explicit) => explicit,
                None => existing.parent_id.clone(),
            },
            sort_order: params.sort_order,
        })
    } else {
        None
    };

    let meta = UpdatePageInput {
        name: params.name.clone(),
        icon: params.icon.clone(),
        full_width: params.full_width,
        sort_order: if need_move { None } else { params.sort_order },
        expected_version: None,
    };

    // One core transaction validates every metadata and move constraint before writing, so a
    // failure never leaves a moved page with partially applied metadata (or vice versa).
    notebook_core::repo::pages::update_page_with_move(
        store.db_mut().conn_mut(),
        &params.id,
        meta,
        move_input,
    )
    .map_err(map_err)
}

#[tauri::command]
pub async fn update_page(state: State<'_, AppState>, request: Request<'_>) -> Result<Page, String> {
    let params: UpdatePageParams = match request.body() {
        InvokeBody::Json(val) => serde_json::from_value(val.clone())
            .map_err(|e| format!("[VALIDATION_ERROR] Invalid update_page payload: {e}"))?,
        InvokeBody::Raw(_) => {
            return Err("[VALIDATION_ERROR] Expected JSON payload for update_page".to_string());
        }
    };

    run_store(&state, move |state, store| {
        let moved = params.group_id.is_some() || params.parent_id.is_some();
        let page = apply_update_page(store, params)?;
        state.record_page_state(&page.id, page.version, page.updated_at);
        if moved {
            state.sync_watcher_baseline(store);
        }
        Ok(page)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn move_page(
    state: State<'_, AppState>,
    id: String,
    target_group_id: String,
    target_parent_id: Option<String>,
    target_sort_order: f64,
) -> Result<Page, String> {
    run_store(&state, move |state, store| {
        let page = store
            .move_page(MovePageInput {
                page_id: id,
                target_group_id,
                target_parent_id,
                sort_order: Some(target_sort_order),
            })
            .map_err(map_err)?;
        state.sync_watcher_baseline(store);
        Ok(page)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_page(state: State<'_, AppState>, id: String) -> Result<(), String> {
    run_store(&state, move |state, store| {
        store.soft_delete_page(&id).map_err(map_err)?;
        state.remove_page_state(&id);
        state.sync_watcher_baseline(store);
        Ok(())
    })
    .await
}

// ============================================================================
// Block & Lazy Loading Commands
// ============================================================================

#[tauri::command(rename_all = "snake_case")]
pub async fn get_child_blocks(
    state: State<'_, AppState>,
    page_id: String,
    parent_block_id: String,
) -> Result<Vec<BlockDto>, String> {
    run_store(&state, move |_state, store| {
        let flat = store
            .get_block_children(&page_id, &parent_block_id, true)
            .map_err(map_err)?;
        Ok(build_block_tree(flat, Some(&parent_block_id)))
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn save_page_blocks(
    state: State<'_, AppState>,
    page_id: String,
    expected_version: i64,
    blocks: Vec<BlockDto>,
    source: Option<String>,
) -> Result<SaveBlocksResultDto, String> {
    run_store(&state, move |state, store| {
        // Load existing blocks so any collapsed blocks that haven't been lazily expanded yet
        // preserve their persisted child subtrees instead of getting truncated.
        let existing_flat = store.get_page_blocks(&page_id).map_err(map_err)?;
        let flat_inputs = flatten_blocks_with_lazy_preserve(&blocks, &existing_flat);

        let snap_source = match source.as_deref() {
            Some("cli") => SnapshotSource::Cli,
            Some("auto") => SnapshotSource::Auto,
            _ => SnapshotSource::Manual,
        };

        let result = store
            .save_page_blocks(SavePageBlocksInput {
                page_id: page_id.clone(),
                expected_version,
                blocks: flat_inputs,
                source: snap_source,
                snapshot_note: None,
                force_snapshot: None,
            })
            .map_err(map_err)?;

        state.record_page_state(&result.page_id, result.new_version, result.updated_at);

        Ok(SaveBlocksResultDto {
            page_id: result.page_id,
            version: result.new_version,
            updated_at: result.updated_at,
        })
    })
    .await
}

// ============================================================================
// Global & In-Page Search Commands
// ============================================================================

#[tauri::command(rename_all = "snake_case")]
pub async fn search_global(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<GlobalSearchHitDto>, String> {
    run_store(&state, move |_state, store| {
        let hits = store
            .search_global(
                &query,
                SearchOptions {
                    limit: limit.unwrap_or(30),
                    group_id: None,
                },
            )
            .map_err(map_err)?;

        Ok(hits
            .into_iter()
            .map(|h| GlobalSearchHitDto {
                page_id: h.page_id,
                page_name: h.page_name,
                page_path: h.page_path.replace('/', " / "),
                block_id: h.block_id,
                block_type: h.block_type,
                snippet: h.snippet,
                rank: h.score,
                ancestor_block_ids: h.ancestor_block_ids,
            })
            .collect())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn search_in_page(
    state: State<'_, AppState>,
    page_id: String,
    query: String,
) -> Result<Vec<PageFindMatchDto>, String> {
    run_store(&state, move |_state, store| {
        let res = store
            .search_in_page(&page_id, &query, false)
            .map_err(map_err)?;
        Ok(res
            .matches
            .into_iter()
            .enumerate()
            .map(|(global_index, m)| {
                let match_start = char_index_to_utf16(&m.plain_text, m.char_start);
                let match_end = char_index_to_utf16(&m.plain_text, m.char_end);
                PageFindMatchDto {
                    block_id: m.block_id,
                    ancestor_block_ids: m.ancestor_block_ids,
                    plain_text: m.plain_text,
                    match_start,
                    match_end,
                    match_index_in_block: m.match_index_in_block,
                    global_index,
                }
            })
            .collect())
    })
    .await
}

// ============================================================================
// Assets, Snapshots & Trash Commands
// ============================================================================

#[tauri::command(rename_all = "snake_case")]
pub async fn upload_asset(
    state: State<'_, AppState>,
    filename: String,
    mime: String,
    bytes: Vec<u8>,
) -> Result<AssetUploadResultDto, String> {
    if bytes.len() > notebook_core::repo::assets::MAX_ASSET_BYTES {
        return Err(format!(
            "[VALIDATION_ERROR] 附件大小超过 {} MiB 上限",
            notebook_core::repo::assets::MAX_ASSET_BYTES / (1024 * 1024)
        ));
    }
    run_store(&state, move |_state, store| {
        let meta = store
            .put_asset(&bytes, &mime, Some(&filename))
            .map_err(map_err)?;
        let url = protocol::asset_url(&meta.hash);
        Ok(AssetUploadResultDto {
            hash: meta.hash,
            mime: meta.mime,
            filename: meta.filename,
            size_bytes: meta.size_bytes,
            url,
        })
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_snapshots(
    state: State<'_, AppState>,
    page_id: String,
) -> Result<Vec<PageSnapshotDto>, String> {
    run_store(&state, move |_state, store| {
        let snaps = store.list_snapshots(&page_id).map_err(map_err)?;
        Ok(snaps
            .into_iter()
            .map(|s| PageSnapshotDto {
                id: s.id,
                page_id: s.page_id,
                source: s.source,
                note: if s.note.trim().is_empty() {
                    None
                } else {
                    Some(s.note)
                },
                created_at: s.created_at,
                block_count: None,
            })
            .collect())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_snapshot(
    state: State<'_, AppState>,
    page_id: String,
    note: Option<String>,
) -> Result<PageSnapshotDto, String> {
    run_store(&state, move |_state, store| {
        let block_count = store.get_page_blocks(&page_id).map(|b| b.len()).ok();
        let snap = store
            .create_snapshot(&page_id, SnapshotSource::Manual, note.as_deref())
            .map_err(map_err)?;
        Ok(PageSnapshotDto {
            id: snap.id,
            page_id: snap.page_id,
            source: snap.source,
            note: if snap.note.trim().is_empty() {
                None
            } else {
                Some(snap.note)
            },
            created_at: snap.created_at,
            block_count,
        })
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn restore_snapshot(
    state: State<'_, AppState>,
    page_id: String,
    snapshot_id: String,
) -> Result<PageDetailDto, String> {
    run_store(&state, move |state, store| {
        let _ = store
            .rollback_snapshot(&page_id, &snapshot_id)
            .map_err(map_err)?;
        let detail = build_page_detail(store, &page_id, true)?;
        state.record_page_state(&detail.page.id, detail.page.version, detail.page.updated_at);
        Ok(detail)
    })
    .await
}

#[tauri::command]
pub async fn list_trash(state: State<'_, AppState>) -> Result<Vec<TrashItemDto>, String> {
    run_store(&state, |_state, store| {
        let items = store.list_trash().map_err(map_err)?;
        Ok(items
            .into_iter()
            .map(|item| TrashItemDto {
                kind: item.kind,
                id: item.id,
                name: item.name,
                group_id: match item.kind {
                    TrashItemKind::Group => None,
                    TrashItemKind::Page => Some(item.group_id),
                },
                parent_id: item.parent_id,
                deleted_at: item.deleted_at,
                expires_at: item.expires_at,
                child_page_count: item.child_page_count,
            })
            .collect())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn restore_trash_item(
    state: State<'_, AppState>,
    kind: String,
    id: String,
) -> Result<(), String> {
    run_store(&state, move |state, store| {
        match kind.as_str() {
            "group" => {
                store.restore_group(&id).map_err(map_err)?;
            }
            "page" => {
                store.restore_page(&id).map_err(map_err)?;
            }
            other => {
                return Err(format!(
                    "[VALIDATION_ERROR] Unsupported trash item kind: {other}"
                ));
            }
        }
        state.sync_watcher_baseline(store);
        Ok(())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn purge_trash_item(
    state: State<'_, AppState>,
    kind: String,
    id: String,
) -> Result<(), String> {
    run_store(&state, move |_state, store| match kind.as_str() {
        "group" => {
            store.permanently_delete_group(&id).map_err(map_err)?;
            Ok(())
        }
        "page" => {
            store.permanently_delete_page(&id).map_err(map_err)?;
            Ok(())
        }
        other => Err(format!(
            "[VALIDATION_ERROR] Unsupported trash item kind: {other}"
        )),
    })
    .await
}

#[tauri::command]
pub async fn empty_trash(state: State<'_, AppState>) -> Result<EmptyTrashDto, String> {
    run_store(&state, |state, store| {
        let res = store.empty_trash(None).map_err(map_err)?;
        state.sync_watcher_baseline(store);
        Ok(EmptyTrashDto {
            purged_count: res.purged_groups + res.purged_pages,
            freed_bytes: res.gc.map(|g| g.reclaimed_bytes.max(0) as u64),
        })
    })
    .await
}

// ============================================================================
// Configuration, Fonts, HTML Templates & Native Dialogs
// ============================================================================

#[tauri::command]
pub async fn get_config(state: State<'_, AppState>) -> Result<AppConfig, String> {
    run_store(&state, |state, store| {
        let cfg = store.reload_config().map_err(map_err)?;
        state.set_hot_reload_enabled(cfg.advanced.hot_reload_enabled);
        Ok(cfg)
    })
    .await
}

#[tauri::command]
pub async fn reload_config(app: AppHandle, state: State<'_, AppState>) -> Result<AppConfig, String> {
    let cfg = run_store(&state, |state, store| {
        let cfg = store.reload_config().map_err(map_err)?;
        state.set_hot_reload_enabled(cfg.advanced.hot_reload_enabled);
        Ok(cfg)
    })
    .await?;
    let _ = crate::apply_window_theme(&app, cfg.appearance.theme);
    Ok(cfg)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_config(
    app: AppHandle,
    state: State<'_, AppState>,
    config: AppConfig,
) -> Result<AppConfig, String> {
    let saved = run_store(&state, move |state, store| {
        let saved = store.save_config(config).map_err(map_err)?;
        state.set_hot_reload_enabled(saved.advanced.hot_reload_enabled);
        Ok(saved)
    })
    .await?;
    let _ = crate::apply_window_theme(&app, saved.appearance.theme);
    Ok(saved)
}

#[tauri::command]
pub async fn reset_config(app: AppHandle, state: State<'_, AppState>) -> Result<AppConfig, String> {
    let cfg = run_store(&state, |state, store| {
        let cfg = store.reset_config().map_err(map_err)?;
        state.set_hot_reload_enabled(cfg.advanced.hot_reload_enabled);
        Ok(cfg)
    })
    .await?;
    let _ = crate::apply_window_theme(&app, cfg.appearance.theme);
    Ok(cfg)
}

#[tauri::command(rename_all = "snake_case")]
pub fn set_window_theme(app: AppHandle, theme: ThemeMode) -> Result<(), String> {
    crate::apply_window_theme(&app, theme)
}

#[tauri::command]
pub async fn list_system_fonts() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(fonts::list_installed_fonts)
        .await
        .map_err(|e| format!("[FONT_ERROR] {e}"))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn generate_html_template(
    state: State<'_, AppState>,
    req: HtmlTemplateRequestDto,
) -> Result<String, String> {
    run_store(&state, move |_state, store| {
        let mut core_req = store.default_html_template_request();
        if let Some(title) = req.title {
            core_req.title = Some(title);
        }
        if let Some(pct) = req.width_pct {
            core_req.width_pct = pct;
        }
        if let Some(ref wm) = req.width_mode {
            core_req.width_mode = match wm.as_str() {
                "viewport_pct" | "viewport" => HtmlWidthMode::ViewportPct,
                _ => HtmlWidthMode::ContentPct,
            };
        }
        if let Some(ref hm) = req.height_mode {
            core_req.height_mode = match hm.as_str() {
                "viewport_pct" => HtmlHeightMode::ViewportPct,
                "auto_height" => HtmlHeightMode::AutoHeight,
                _ => HtmlHeightMode::AspectRatio,
            };
        }
        if let Some(ratio) = req.aspect_ratio {
            core_req.aspect_ratio = Some(ratio);
        }
        if let Some(vp) = req.viewport_height_pct {
            core_req.viewport_height_pct = Some(vp);
        }
        if let Some(theme) = req.theme {
            core_req.theme = Some(theme);
        }
        if let Some(allow_cdn) = req.allow_external_cdn {
            core_req.allow_external_cdn = allow_cdn;
        }

        let output = store.generate_html_template(&core_req).map_err(map_err)?;
        Ok(output.html)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn pick_file(
    app: AppHandle,
    title: String,
    filters: Option<Vec<FileFilterDto>>,
    directory: Option<bool>,
) -> Result<Option<String>, String> {
    let pick_dir = directory.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file().set_title(&title);
        if !pick_dir {
            if let Some(ref list) = filters {
                for f in list {
                    let ext_refs: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
                    builder = builder.add_filter(&f.name, &ext_refs);
                }
            }
        }
        let picked = if pick_dir {
            builder.blocking_pick_folder()
        } else {
            builder.blocking_pick_file()
        };
        Ok(picked.and_then(file_path_to_string))
    })
    .await
    .map_err(|e| format!("[DIALOG_ERROR] {e}"))?
}

#[tauri::command(rename_all = "snake_case")]
pub async fn pick_directory(
    app: AppHandle,
    title: Option<String>,
) -> Result<Option<String>, String> {
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("选择目录")
        .to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .set_title(&dialog_title)
            .blocking_pick_folder();
        Ok(picked.and_then(file_path_to_string))
    })
    .await
    .map_err(|e| format!("[DIALOG_ERROR] {e}"))?
}

#[tauri::command(rename_all = "snake_case")]
pub async fn pick_save_path(
    app: AppHandle,
    title: String,
    default_name: String,
    filters: Option<Vec<FileFilterDto>>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app
            .dialog()
            .file()
            .set_title(&title)
            .set_file_name(&default_name);
        if let Some(ref list) = filters {
            for f in list {
                let ext_refs: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
                builder = builder.add_filter(&f.name, &ext_refs);
            }
        }
        Ok(builder.blocking_save_file().and_then(file_path_to_string))
    })
    .await
    .map_err(|e| format!("[DIALOG_ERROR] {e}"))?
}

fn execute_export_notebook(
    store: &NotebookStore,
    req: &ExportRequestDto,
) -> Result<TransferResultDto, String> {
    let dest_raw = req
        .output_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "[VALIDATION_ERROR] 请先选择导出路径".to_string())?;
    if dest_raw.contains('\0') {
        return Err("[VALIDATION_ERROR] 导出路径包含非法字符".to_string());
    }
    let dest = PathBuf::from(dest_raw);
    if let Some(current_db) = store.db().path() {
        if same_canonical_or_parent_path(&dest, current_db) {
            return Err("[VALIDATION_ERROR] 导出路径不能覆盖当前正在使用的笔记库文件".to_string());
        }
    }
    if req.format == "markdown" {
        if dest.exists() && !dest.is_dir() {
            return Err("[VALIDATION_ERROR] Markdown 导出目标必须是目录路径".to_string());
        }
    } else if dest.is_dir() {
        return Err("[VALIDATION_ERROR] 该导出格式需要文件路径，不能选择文件夹".to_string());
    }

    let root_id = req
        .root_page_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let include_children = req.include_children.unwrap_or(true);

    match req.format.as_str() {
        "nb_full" => {
            let res = store.export_full_notebook(&dest).map_err(map_err)?;
            Ok(TransferResultDto {
                ok: true,
                message: format!(
                    "已导出完整单文件副本（{} 页，{} 块，{} 附件，{} 字节）",
                    res.page_count, res.block_count, res.asset_count, res.file_size_bytes
                ),
                output_path: Some(res.output_path),
                imported_pages: None,
            })
        }
        "nb_subtree" => {
            let root = root_id
                .as_deref()
                .ok_or_else(|| "[VALIDATION_ERROR] 页面导出需要指定目标页面".to_string())?;
            let res = if include_children {
                store.export_subtree(root, &dest).map_err(map_err)?
            } else {
                store.export_single_page(root, &dest).map_err(map_err)?
            };
            let label = if include_children {
                "已导出子页面树单文件"
            } else {
                "已导出单页 .nb 文件"
            };
            Ok(TransferResultDto {
                ok: true,
                message: format!(
                    "{label}（{} 页，{} 块，{} 附件，{} 字节）",
                    res.page_count, res.block_count, res.asset_count, res.file_size_bytes
                ),
                output_path: Some(res.output_path),
                imported_pages: None,
            })
        }
        "markdown" => {
            let single_page = root_id.is_some() && !include_children;
            let res = store
                .export_markdown(
                    &dest,
                    &MarkdownExportOptions {
                        root_page_identifier: root_id,
                        include_children,
                    },
                )
                .map_err(map_err)?;
            let label = if single_page {
                "已导出单页 Markdown 与附件"
            } else {
                "已导出 Markdown 与附件目录"
            };
            Ok(TransferResultDto {
                ok: true,
                message: format!(
                    "{label}（{} 页，{} 块，{} 附件，{} 字节）",
                    res.page_count, res.block_count, res.asset_count, res.total_bytes
                ),
                output_path: Some(res.output_path),
                imported_pages: None,
            })
        }
        "html" => {
            let single_page = root_id.is_some() && !include_children;
            let initial_theme = match store.config().appearance.theme {
                ThemeMode::Dark => Some("dark".to_string()),
                _ => Some("light".to_string()),
            };
            let res = store
                .export_html(
                    &dest,
                    &HtmlExportOptions {
                        root_page_identifier: root_id,
                        include_children,
                        initial_theme,
                        title: None,
                    },
                )
                .map_err(map_err)?;
            let label = if single_page {
                "已导出单页离线 HTML"
            } else {
                "已导出离线静态 HTML"
            };
            Ok(TransferResultDto {
                ok: true,
                message: format!(
                    "{label}（{} 页，{} 块，{} 附件，{} 字节）",
                    res.page_count, res.block_count, res.asset_count, res.total_bytes
                ),
                output_path: Some(res.output_path),
                imported_pages: None,
            })
        }
        other => Err(format!("[VALIDATION_ERROR] 不支持的导出格式: {other}")),
    }
}

fn execute_import_notebook(
    store: &mut NotebookStore,
    req: &ImportRequestDto,
) -> Result<TransferResultDto, String> {
    let source = req.source_path.trim();
    if source.is_empty() || source.contains('\0') || !Path::new(source).exists() {
        return Err(format!("[VALIDATION_ERROR] 导入源路径不存在: {source}"));
    }
    let source_path = Path::new(source);
    if let Some(current_db) = store.db().path() {
        if same_canonical_or_parent_path(source_path, current_db) {
            return Err("[VALIDATION_ERROR] 不能将当前打开的笔记库导入自身".to_string());
        }
    }

    let opts = ImportOptions {
        target_group_id: req
            .target_group_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        target_parent_page_id: req
            .target_parent_page_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        group_name: None,
    };

    let (label, res) = match req.format.as_str() {
        "notion" => ("Notion", store.import_notion(source, &opts).map_err(map_err)?),
        "obsidian" => (
            "Obsidian",
            store.import_obsidian(source, &opts).map_err(map_err)?,
        ),
        "nb" => (
            "NoteBook (.nb)",
            store.import_notebook_file(source, &opts).map_err(map_err)?,
        ),
        other => return Err(format!("[VALIDATION_ERROR] 不支持的导入格式: {other}")),
    };

    let warn_suffix = if res.warnings.is_empty() {
        String::new()
    } else {
        format!("（含 {} 条提示）", res.warnings.len())
    };

    Ok(TransferResultDto {
        ok: true,
        message: format!(
            "已完成 {label} 导入：共 {} 页、{} 块、{} 附件{warn_suffix}",
            res.imported_pages, res.imported_blocks, res.imported_assets
        ),
        output_path: None,
        imported_pages: Some(res.imported_pages),
    })
}

#[tauri::command(rename_all = "snake_case")]
pub async fn export_notebook(
    state: State<'_, AppState>,
    req: ExportRequestDto,
) -> Result<TransferResultDto, String> {
    run_store(&state, move |_state, store| execute_export_notebook(store, &req)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn import_notebook(
    state: State<'_, AppState>,
    req: ImportRequestDto,
) -> Result<TransferResultDto, String> {
    run_store(&state, move |state, store| {
        let res = execute_import_notebook(store, &req)?;
        state.sync_watcher_baseline(store);
        Ok(res)
    })
    .await
}

#[tauri::command]
pub fn get_runtime_paths(state: State<'_, AppState>) -> RuntimePathsDto {
    RuntimePathsDto {
        base_dir: state.paths.base_dir().to_string_lossy().to_string(),
        data_dir: state.paths.data_dir().to_string_lossy().to_string(),
        db_file: state.paths.db_file().to_string_lossy().to_string(),
        config_file: state.paths.config_file().to_string_lossy().to_string(),
        webview_cache_dir: state
            .paths
            .webview_cache_dir()
            .to_string_lossy()
            .to_string(),
    }
}

// ============================================================================
// Application Info & Auto-Update Commands (tauri-plugin-updater)
// ============================================================================

#[tauri::command]
pub fn get_app_info(app: AppHandle) -> AppInfoDto {
    AppInfoDto {
        version: app.package_info().version.to_string(),
        update_endpoint: UPDATE_ENDPOINT.to_string(),
        repo_url: REPO_URL.to_string(),
    }
}

#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> Result<UpdateCheckResultDto, String> {
    let current_version = app.package_info().version.to_string();
    let updater = match app.updater() {
        Ok(u) => u,
        Err(err) => {
            return Ok(UpdateCheckResultDto {
                available: false,
                current_version,
                latest_version: None,
                body: None,
                date: None,
                error: Some(err.to_string()),
            });
        }
    };

    match updater.check().await {
        Ok(Some(update)) => Ok(UpdateCheckResultDto {
            available: true,
            current_version: update.current_version,
            latest_version: Some(update.version),
            body: update.body,
            date: update.date.map(|d| d.to_string()),
            error: None,
        }),
        Ok(None) => Ok(UpdateCheckResultDto {
            available: false,
            current_version: current_version.clone(),
            latest_version: Some(current_version),
            body: None,
            date: None,
            error: None,
        }),
        Err(err) => Ok(UpdateCheckResultDto {
            available: false,
            current_version,
            latest_version: None,
            body: None,
            date: None,
            error: Some(err.to_string()),
        }),
    }
}

fn emit_update_progress(
    app: &AppHandle,
    downloaded: u64,
    total: Option<u64>,
    stage: &str,
    message: Option<String>,
) {
    let _ = app.emit(
        UPDATE_PROGRESS_EVENT,
        UpdateProgressEventDto {
            downloaded,
            total,
            stage: stage.to_string(),
            message,
        },
    );
}

struct UpdateInstallGuard {
    flag: Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for UpdateInstallGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub async fn install_update(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if state
        .update_installing
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("[UPDATE_BUSY] 已有更新任务正在进行中，请稍候".to_string());
    }
    let _guard = UpdateInstallGuard {
        flag: Arc::clone(&state.update_installing),
    };

    emit_update_progress(&app, 0, None, "checking", Some("正在检查最新更新…".into()));

    #[allow(unused_mut)]
    let mut updater_builder = app.updater_builder();
    #[cfg(target_os = "windows")]
    {
        updater_builder =
            updater_builder.installer_arg(format!("/D={}", state.paths.base_dir().display()));
    }
    let updater = updater_builder.build().map_err(|err| {
        let msg = format!("[UPDATE_ERROR] 无法初始化更新器: {err}");
        emit_update_progress(&app, 0, None, "error", Some(msg.clone()));
        msg
    })?;

    let update = updater
        .check()
        .await
        .map_err(|err| {
            let msg = format!("[UPDATE_ERROR] 检查更新失败: {err}");
            emit_update_progress(&app, 0, None, "error", Some(msg.clone()));
            msg
        })?
        .ok_or_else(|| {
            let msg = "[NO_UPDATE] 当前已是最新版本".to_string();
            emit_update_progress(&app, 0, None, "idle", Some(msg.clone()));
            msg
        })?;

    let downloaded_acc = Arc::new(AtomicU64::new(0));
    let total_known = Arc::new(AtomicU64::new(0));

    let app_chunk = app.clone();
    let dl_chunk = Arc::clone(&downloaded_acc);
    let tot_chunk = Arc::clone(&total_known);

    let app_finish = app.clone();
    let dl_finish = Arc::clone(&downloaded_acc);
    let tot_finish = Arc::clone(&total_known);

    let bytes = update
        .download(
            move |chunk_len, content_len| {
                let done = dl_chunk.fetch_add(chunk_len as u64, Ordering::Relaxed)
                    + chunk_len as u64;
                if let Some(t) = content_len {
                    tot_chunk.store(t, Ordering::Relaxed);
                }
                let total = content_len.or_else(|| {
                    let cached = tot_chunk.load(Ordering::Relaxed);
                    (cached > 0).then_some(cached)
                });
                emit_update_progress(&app_chunk, done, total, "downloading", None);
            },
            move || {
                let done = dl_finish.load(Ordering::Relaxed);
                let cached = tot_finish.load(Ordering::Relaxed);
                let total = (cached > 0).then_some(cached).or(Some(done));
                emit_update_progress(
                    &app_finish,
                    done,
                    total,
                    "installing",
                    Some("下载并验签完成，正在安全落盘数据库并启动更新安装…".into()),
                );
            },
        )
        .await
        .map_err(|err| {
            let msg = format!("[UPDATE_ERROR] 下载或校验更新包失败: {err}");
            emit_update_progress(&app, 0, None, "error", Some(msg.clone()));
            msg
        })?;

    let final_done = downloaded_acc.load(Ordering::Relaxed).max(bytes.len() as u64);
    let final_total = Some(final_done);
    emit_update_progress(
        &app,
        final_done,
        final_total,
        "installing",
        Some("正在停止监听并执行 WAL checkpoint，确保数据单文件安全落盘…".into()),
    );

    // Gracefully stop DbWatcher, run `PRAGMA wal_checkpoint(TRUNCATE)`, and drop SQLite connection
    // BEFORE launching the installer so zero `-wal`/`-shm` sidecars remain during upgrade.
    state.shutdown();

    emit_update_progress(
        &app,
        final_done,
        final_total,
        "restarting",
        Some("正在安装新版本并重启 NoteBook…".into()),
    );

    let install_res = tauri::async_runtime::spawn_blocking(move || update.install(&bytes))
        .await
        .map_err(|e| format!("更新安装任务异常中断: {e}"));

    if let Err(err) = match install_res {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(e.to_string()),
        Err(e) => Err(e),
    } {
        // The renderer still has live IPC handles to this AppState: reopen the portable store and
        // restart the watcher before reporting the failure so the running app stays usable.
        let app_for_recovery = app.clone();
        let recovery = state.recover_after_failed_shutdown(move |store, enabled| {
            crate::watcher::DbWatcher::start(app_for_recovery, store, enabled)
        });
        let msg = format_install_failure(&err, &recovery);
        emit_update_progress(&app, final_done, final_total, "error", Some(msg.clone()));
        return Err(msg);
    }

    // On Windows NSIS passive install, `update.install` exits the process automatically.
    // On other platforms (or if `install` returns cleanly), trigger a clean restart.
    app.restart();
}

/// Build the user-visible failure message for a failed install attempt, including whether the
/// in-process store/watcher were restored.
fn format_install_failure(install_error: &str, recovery: &Result<(), String>) -> String {
    match recovery {
        Ok(()) => format!(
            "[UPDATE_ERROR] 安装更新失败: {install_error}（已恢复当前会话的数据访问，可继续使用或重试更新）"
        ),
        Err(recover_err) => format!(
            "[UPDATE_ERROR] 安装更新失败: {install_error}；恢复当前会话失败: {recover_err}"
        ),
    }
}

// ============================================================================
// Native Window Close Handshake Commands
// ============================================================================

/// Complete the two-phase close handshake: after the frontend has flushed pending edits it calls
/// this command; we checkpoint the WAL and destroy the main window directly (which bypasses the
/// `CloseRequested` interception that only guards user/OS-initiated closes).
#[tauri::command]
pub fn confirm_close(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.clear_close_request();
    state.checkpoint_now();
    if let Some(window) = app.get_webview_window("main") {
        return window
            .destroy()
            .map_err(|err| format!("[CLOSE_ERROR] Failed to destroy main window: {err}"));
    }
    Ok(())
}

/// Abort a pending close handshake (e.g. the frontend flush failed and the window must stay
/// open), clearing the pending flag so the next close request emits `nb://close-requested` again.
#[tauri::command]
pub fn cancel_close(state: State<'_, AppState>) -> Result<(), String> {
    state.clear_close_request();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_lazily_unloaded_children_on_save_flatten() {
        let existing_flat = vec![
            CoreBlock {
                id: "blk_toggle".to_string(),
                page_id: "pg_1".to_string(),
                parent_block_id: None,
                block_type: "toggle_heading".to_string(),
                sort_order: 1000.0,
                props_json: r#"{"level":2,"collapsed":true,"toggleable":true}"#.to_string(),
                content_json: r#"[{"type":"text","text":"Collapsed section"}]"#.to_string(),
                plain_text: "Collapsed section".to_string(),
                updated_at: 1,
                has_children: true,
                child_count: 1,
            },
            CoreBlock {
                id: "blk_hidden_child".to_string(),
                page_id: "pg_1".to_string(),
                parent_block_id: Some("blk_toggle".to_string()),
                block_type: "paragraph".to_string(),
                sort_order: 1000.0,
                props_json: "{}".to_string(),
                content_json: r#"[{"type":"text","text":"Secret formula"}]"#.to_string(),
                plain_text: "Secret formula".to_string(),
                updated_at: 1,
                has_children: false,
                child_count: 0,
            },
        ];

        // Frontend edits an unrelated sibling while `blk_toggle` remained collapsed & unloaded
        let incoming = vec![BlockDto {
            id: "blk_toggle".to_string(),
            page_id: "pg_1".to_string(),
            parent_block_id: None,
            block_type: "toggle_heading".to_string(),
            sort_order: 1000.0,
            props: serde_json::json!({
                "level": 2,
                "collapsed": true,
                "toggleable": true,
                "has_children": true
            }),
            content: serde_json::json!([{"type": "text", "text": "Collapsed section"}]),
            plain_text: "Collapsed section".to_string(),
            updated_at: 1,
            children: None,
            children_count: Some(1),
        }];

        let flattened = flatten_blocks_with_lazy_preserve(&incoming, &existing_flat);
        assert_eq!(flattened.len(), 2);
        assert_eq!(flattened[0].id.as_deref(), Some("blk_toggle"));
        assert_eq!(flattened[1].id.as_deref(), Some("blk_hidden_child"));
        assert_eq!(flattened[1].parent_block_id.as_deref(), Some("blk_toggle"));
    }

    #[test]
    fn utf16_index_handles_cjk_and_astral_emoji() {
        let s = "A😀中B";
        // 'A' (1 utf16), '😀' (2 utf16), '中' (1 utf16), 'B' (1 utf16)
        assert_eq!(char_index_to_utf16(s, 0), 0);
        assert_eq!(char_index_to_utf16(s, 1), 1);
        assert_eq!(char_index_to_utf16(s, 2), 3);
        assert_eq!(char_index_to_utf16(s, 3), 4);
    }

    #[test]
    fn m4_export_and_import_commands_work_end_to_end() {
        use notebook_core::PortablePaths;

        let dir = std::env::temp_dir().join(format!(
            "nb_cmd_io_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let paths = PortablePaths::from_base_dir(dir.join("app"));
        let mut store = NotebookStore::open_portable(paths).unwrap();
        let _ = store.ensure_default_workspace().unwrap();

        // 1. Export Markdown directory
        let md_dir = dir.join("md_out");
        let md_res = execute_export_notebook(
            &store,
            &ExportRequestDto {
                format: "markdown".to_string(),
                root_page_id: None,
                include_children: None,
                output_path: Some(md_dir.to_string_lossy().to_string()),
            },
        )
        .unwrap();
        assert!(md_res.ok);
        assert!(md_dir.is_dir());

        // 2. Export offline static HTML
        let html_file = dir.join("export.html");
        let html_res = execute_export_notebook(
            &store,
            &ExportRequestDto {
                format: "html".to_string(),
                root_page_id: None,
                include_children: None,
                output_path: Some(html_file.to_string_lossy().to_string()),
            },
        )
        .unwrap();
        assert!(html_res.ok);
        assert!(html_file.is_file());

        // 3. Export .nb full copy and re-import via `nb` format
        let nb_file = dir.join("backup.nb");
        let nb_res = execute_export_notebook(
            &store,
            &ExportRequestDto {
                format: "nb_full".to_string(),
                root_page_id: None,
                include_children: None,
                output_path: Some(nb_file.to_string_lossy().to_string()),
            },
        )
        .unwrap();
        assert!(nb_res.ok);
        assert!(nb_file.is_file());

        let imp_nb = execute_import_notebook(
            &mut store,
            &ImportRequestDto {
                format: "nb".to_string(),
                source_path: nb_file.to_string_lossy().to_string(),
                target_group_id: None,
                target_parent_page_id: None,
            },
        )
        .unwrap();
        assert!(imp_nb.ok);
        assert!(imp_nb.imported_pages.unwrap_or(0) >= 1);

        // 4. Import exported Markdown folder as Obsidian vault & Notion dir
        let imp_obs = execute_import_notebook(
            &mut store,
            &ImportRequestDto {
                format: "obsidian".to_string(),
                source_path: md_dir.to_string_lossy().to_string(),
                target_group_id: None,
                target_parent_page_id: None,
            },
        )
        .unwrap();
        assert!(imp_obs.ok);
        assert!(imp_obs.imported_pages.unwrap_or(0) >= 1);

        let imp_notion = execute_import_notebook(
            &mut store,
            &ImportRequestDto {
                format: "notion".to_string(),
                source_path: md_dir.to_string_lossy().to_string(),
                target_group_id: None,
                target_parent_page_id: None,
            },
        )
        .unwrap();
        assert!(imp_notion.ok);
        assert!(imp_notion.imported_pages.unwrap_or(0) >= 1);

        // 5. Single-page export with `include_children: Some(false)` omits descendant pages
        let parent_page = store.list_pages(false).unwrap()[0].clone();
        let child_page = store
            .create_page(notebook_core::CreatePageInput {
                name: "ChildOnlyHidden".to_string(),
                group_id: parent_page.group_id.clone(),
                parent_id: Some(parent_page.id.clone()),
                sort_order: None,
                icon: None,
                full_width: None,
            })
            .unwrap();
        let single_html = dir.join("single_page.html");
        let s_html_res = execute_export_notebook(
            &store,
            &ExportRequestDto {
                format: "html".to_string(),
                root_page_id: Some(parent_page.id.clone()),
                include_children: Some(false),
                output_path: Some(single_html.to_string_lossy().to_string()),
            },
        )
        .unwrap();
        assert!(s_html_res.ok);
        assert!(s_html_res.message.contains("单页离线 HTML"));
        assert!(s_html_res.message.contains("1 页"));
        let single_html_text = std::fs::read_to_string(&single_html).unwrap();
        assert!(!single_html_text.contains("<aside class=\"nb-sidebar\""));
        assert!(!single_html_text.contains("class=\"nb-shell has-sidebar\""));
        assert!(!single_html_text.contains(&child_page.name));

        let single_md_dir = dir.join("single_md_out");
        let s_md_res = execute_export_notebook(
            &store,
            &ExportRequestDto {
                format: "markdown".to_string(),
                root_page_id: Some(parent_page.id.clone()),
                include_children: Some(false),
                output_path: Some(single_md_dir.to_string_lossy().to_string()),
            },
        )
        .unwrap();
        assert!(s_md_res.ok);
        assert!(s_md_res.message.contains("1 页"));

        let single_nb = dir.join("single_page.nb");
        let s_nb_res = execute_export_notebook(
            &store,
            &ExportRequestDto {
                format: "nb_subtree".to_string(),
                root_page_id: Some(parent_page.id),
                include_children: Some(false),
                output_path: Some(single_nb.to_string_lossy().to_string()),
            },
        )
        .unwrap();
        assert!(s_nb_res.ok);
        assert!(s_nb_res.message.contains("单页 .nb 文件"));
        assert!(s_nb_res.message.contains("1 页"));

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn updater_dtos_serialize_snake_case_matching_frontend_contract() {
        let info = AppInfoDto {
            version: "0.1.0".to_string(),
            update_endpoint: UPDATE_ENDPOINT.to_string(),
            repo_url: REPO_URL.to_string(),
        };
        let info_json = serde_json::to_value(&info).unwrap();
        assert_eq!(info_json["version"], "0.1.0");
        assert_eq!(info_json["update_endpoint"], UPDATE_ENDPOINT);
        assert_eq!(info_json["repo_url"], REPO_URL);

        let check = UpdateCheckResultDto {
            available: false,
            current_version: "0.1.0".to_string(),
            latest_version: Some("0.1.0".to_string()),
            body: None,
            date: None,
            error: None,
        };
        let check_json = serde_json::to_value(&check).unwrap();
        assert_eq!(check_json["available"], false);
        assert_eq!(check_json["current_version"], "0.1.0");
        assert!(check_json.get("error").is_none());

        let prog = UpdateProgressEventDto {
            downloaded: 1024,
            total: Some(4096),
            stage: "downloading".to_string(),
            message: None,
        };
        let prog_json = serde_json::to_value(&prog).unwrap();
        assert_eq!(prog_json["downloaded"], 1024);
        assert_eq!(prog_json["total"], 4096);
        assert_eq!(prog_json["stage"], "downloading");
    }

    fn mk_page(store: &mut NotebookStore, group_id: &str, name: &str) -> Page {
        store
            .create_page(CreatePageInput {
                name: name.to_string(),
                group_id: group_id.to_string(),
                parent_id: None,
                sort_order: Some(1000.0),
                icon: Some("📓".to_string()),
                full_width: Some(false),
            })
            .unwrap()
    }

    #[test]
    fn update_page_helper_is_atomic_across_move_and_metadata() {
        let mut store = NotebookStore::open_in_memory().unwrap();
        let ga = store
            .create_group(CreateGroupInput {
                name: "A".into(),
                sort_order: None,
            })
            .unwrap();
        let gb = store
            .create_group(CreateGroupInput {
                name: "B".into(),
                sort_order: None,
            })
            .unwrap();
        let parent_b = mk_page(&mut store, &gb.id, "Parent B");
        let page = mk_page(&mut store, &ga.id, "Doc");
        let before = store.get_page(&page.id).unwrap();

        // Invalid metadata (blank name) together with a valid move: nothing is applied.
        let err = apply_update_page(
            &mut store,
            UpdatePageParams {
                id: page.id.clone(),
                name: Some("   ".into()),
                group_id: Some(gb.id.clone()),
                parent_id: Some(Some(parent_b.id.clone())),
                sort_order: Some(250.0),
                icon: Some(Some("🔥".into())),
                full_width: Some(true),
            },
        )
        .unwrap_err();
        assert!(err.contains("Page name cannot be empty"), "unexpected error: {err}");
        assert_eq!(before, store.get_page(&page.id).unwrap());

        // Invalid move (self-parent cycle) together with valid metadata: nothing is applied.
        let err = apply_update_page(
            &mut store,
            UpdatePageParams {
                id: page.id.clone(),
                name: Some("Should not stick".into()),
                group_id: None,
                parent_id: Some(Some(page.id.clone())),
                sort_order: Some(30.0),
                icon: None,
                full_width: None,
            },
        )
        .unwrap_err();
        assert!(err.contains("Cannot move a page into itself"), "unexpected error: {err}");
        assert_eq!(before, store.get_page(&page.id).unwrap());

        // Valid combined move + metadata commits once and bumps the version exactly once.
        let updated = apply_update_page(
            &mut store,
            UpdatePageParams {
                id: page.id.clone(),
                name: Some("  Renamed  ".into()),
                group_id: Some(gb.id.clone()),
                parent_id: Some(Some(parent_b.id.clone())),
                sort_order: Some(250.0),
                icon: Some(Some("🔥".into())),
                full_width: Some(true),
            },
        )
        .unwrap();
        assert_eq!(updated.version, before.version + 1);
        assert_eq!(updated.name, "Renamed");
        assert_eq!(updated.icon.as_deref(), Some("🔥"));
        assert!(updated.full_width);
        assert_eq!(updated.group_id, gb.id);
        assert_eq!(updated.parent_id.as_deref(), Some(parent_b.id.as_str()));
        assert_eq!(updated.sort_order, 250.0);
        assert_eq!(store.get_page(&page.id).unwrap(), updated);

        // Metadata only: placement stays untouched, version bumps once.
        let meta_only = apply_update_page(
            &mut store,
            UpdatePageParams {
                id: page.id.clone(),
                name: Some("Meta only".into()),
                group_id: None,
                parent_id: None,
                sort_order: Some(777.0),
                icon: Some(None),
                full_width: None,
            },
        )
        .unwrap();
        assert_eq!(meta_only.version, updated.version + 1);
        assert_eq!(meta_only.name, "Meta only");
        assert_eq!(meta_only.icon, None);
        assert_eq!(meta_only.group_id, gb.id);
        assert_eq!(meta_only.parent_id.as_deref(), Some(parent_b.id.as_str()));
        assert_eq!(meta_only.sort_order, 777.0);

        // Parent-only reparent keeps the current group (group_id omitted by caller).
        let parent_b2 = mk_page(&mut store, &gb.id, "Parent B2");
        let reparented = apply_update_page(
            &mut store,
            UpdatePageParams {
                id: page.id.clone(),
                name: None,
                group_id: None,
                parent_id: Some(Some(parent_b2.id.clone())),
                sort_order: Some(111.0),
                icon: None,
                full_width: None,
            },
        )
        .unwrap();
        assert_eq!(reparented.version, meta_only.version + 1);
        assert_eq!(reparented.group_id, gb.id);
        assert_eq!(reparented.parent_id.as_deref(), Some(parent_b2.id.as_str()));
        assert_eq!(reparented.sort_order, 111.0);
        assert_eq!(reparented.name, "Meta only");

        // Empty patch remains a read-only no-op (no version bump, no writes).
        let untouched = apply_update_page(
            &mut store,
            UpdatePageParams {
                id: page.id.clone(),
                name: None,
                group_id: None,
                parent_id: None,
                sort_order: None,
                icon: None,
                full_width: None,
            },
        )
        .unwrap();
        assert_eq!(untouched, reparented);
        assert_eq!(store.get_page(&page.id).unwrap(), reparented);
    }

    #[test]
    fn install_failure_message_reflects_recovery_outcome() {
        let recovered = format_install_failure("disk full", &Ok(()));
        assert!(recovered.contains("disk full"));
        assert!(recovered.contains("已恢复当前会话的数据访问"));

        let unrecovered =
            format_install_failure("disk full", &Err("[RECOVERY_ERROR] db locked".into()));
        assert!(unrecovered.contains("disk full"));
        assert!(unrecovered.contains("恢复当前会话失败"));
        assert!(unrecovered.contains("db locked"));
    }

    #[test]
    fn explicit_empty_children_in_save_does_not_resurrect_unloaded_subtree() {
        let mut store = NotebookStore::open_in_memory().unwrap();
        let g = store
            .create_group(CreateGroupInput {
                name: "G".into(),
                sort_order: None,
            })
            .unwrap();
        let p = mk_page(&mut store, &g.id, "P");
        store
            .save_page_blocks(SavePageBlocksInput {
                page_id: p.id.clone(),
                expected_version: p.version,
                source: SnapshotSource::Manual,
                snapshot_note: None,
                force_snapshot: None,
                blocks: vec![
                    BlockUpsertInput {
                        id: Some("bk_tog".into()),
                        parent_block_id: None,
                        block_type: "toggle".into(),
                        sort_order: 1000.0,
                        props_json: r#"{"collapsed":true}"#.into(),
                        content_json: r#"[{"type":"text","text":"Parent"}]"#.into(),
                        plain_text: None,
                    },
                    BlockUpsertInput {
                        id: Some("bk_kid".into()),
                        parent_block_id: Some("bk_tog".into()),
                        block_type: "paragraph".into(),
                        sort_order: 1000.0,
                        props_json: "{}".into(),
                        content_json: r#"[{"type":"text","text":"Child"}]"#.into(),
                        plain_text: None,
                    },
                ],
            })
            .unwrap();

        let existing = store.get_page_blocks(&p.id).unwrap();
        // Frontend explicitly sends `children: Some(vec![])` after user clears the toggle's body.
        let incoming = vec![BlockDto {
            id: "bk_tog".into(),
            page_id: p.id.clone(),
            parent_block_id: None,
            block_type: "toggle".into(),
            sort_order: 1000.0,
            props: serde_json::json!({ "collapsed": true }),
            content: serde_json::json!([{"type": "text", "text": "Parent"}]),
            plain_text: "Parent".into(),
            updated_at: 2,
            children: Some(Vec::new()),
            children_count: Some(0),
        }];
        let flat = flatten_blocks_with_lazy_preserve(&incoming, &existing);
        let ver = store.get_page(&p.id).unwrap().version;
        let saved = store
            .save_page_blocks(SavePageBlocksInput {
                page_id: p.id.clone(),
                expected_version: ver,
                source: SnapshotSource::Manual,
                snapshot_note: None,
                force_snapshot: None,
                blocks: flat,
            })
            .unwrap();
        assert_eq!(saved.saved_count, 1, "cleared child must not be resurrected");
    }
}
