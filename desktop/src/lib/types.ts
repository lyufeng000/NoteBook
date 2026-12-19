// ============================================================================
// NoteBook Shared TypeScript Contracts
// Owned by @frontend-shell, consumed by @editor-dev and aligned with @tauri-host / @rust-core.
// Wire DTOs use snake_case to match SQLite STRICT schema & Rust serde structs directly.
// ============================================================================

export interface Group {
  id: string
  name: string
  sort_order: number
  collapsed: boolean
  created_at: number
  updated_at: number
}

export interface Page {
  id: string
  name: string
  group_id: string
  parent_id: string | null
  sort_order: number
  icon: string | null
  full_width: boolean
  version: number
  deleted_at: number | null
  created_at: number
  updated_at: number
}

export interface PageTreeNode extends Page {
  children: PageTreeNode[]
}

export interface WorkspaceTree {
  groups: Group[]
  pages: Page[]
}

export type BlockType =
  | 'paragraph'
  | 'heading'
  | 'toggle_heading'
  | 'toggle'
  | 'bullet_list'
  | 'ordered_list'
  | 'quote'
  | 'callout'
  | 'divider'
  | 'code_block'
  | 'math_block'
  | 'table'
  | 'image'
  | 'subpage_link'
  | 'toc'
  | 'html_embed'

export type NamedBlockBgColor =
  | 'default'
  | 'gray'
  | 'brown'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'blue'
  | 'purple'
  | 'pink'
  | 'red'

export type BlockBgColor = NamedBlockBgColor | `#${string}`

export type HtmlWidthMode = 'content_pct' | 'viewport_pct' | 'fixed_px'
export type HtmlHeightMode = 'aspect_ratio' | 'viewport_pct' | 'auto_height' | 'fixed_px'
export type HtmlEmbedViewMode = 'preview' | 'code' | 'split'

export interface HtmlEmbedProps {
  html: string
  title?: string
  width_mode: HtmlWidthMode
  width_pct: number
  width_px?: number
  height_mode: HtmlHeightMode
  aspect_ratio?: string
  viewport_height_pct?: number
  height_px?: number
  lock_fixed_px?: boolean
  view_mode?: HtmlEmbedViewMode
  allow_external_cdn?: boolean
}

export interface BlockProps {
  level?: 1 | 2 | 3 | 4
  toggleable?: boolean
  collapsed?: boolean
  has_children?: boolean
  bg_color?: BlockBgColor | string
  icon?: string
  language?: string
  show_line_numbers?: boolean
  wrap?: boolean
  latex?: string
  has_header_row?: boolean
  col_widths?: number[]
  table_data?: unknown
  asset_hash?: string
  src?: string
  width_pct?: number
  caption?: string
  target_page_id?: string
  target_page_name?: string
  html_embed?: HtmlEmbedProps
  [key: string]: unknown
}

export interface Block {
  id: string
  page_id: string
  parent_block_id: string | null
  type: BlockType
  sort_order: number
  props: BlockProps
  /** TipTap/ProseMirror JSON content (inline nodes or structured block content) */
  content: unknown
  plain_text: string
  updated_at: number
  /** Nested children when loaded eagerly/recursively */
  children?: Block[]
  /** Number of child blocks on disk (used for lazy-render collapsed blocks) */
  children_count?: number
}

export interface PageBreadcrumb {
  id: string
  name: string
  icon?: string | null
}

export interface PageDetail {
  page: Page
  blocks: Block[]
  breadcrumbs: PageBreadcrumb[]
}

export interface SaveBlocksPayload {
  page_id: string
  expected_version: number
  blocks: Block[]
  source?: 'manual' | 'auto' | 'cli'
}

export interface SaveBlocksResult {
  page_id: string
  version: number
  updated_at: number
}

export interface TocItem {
  blockId: string
  level: 1 | 2 | 3 | 4
  text: string
  isToggle: boolean
  collapsed: boolean
  /** Ancestor collapsible block IDs from outermost to immediate parent */
  ancestorIds: string[]
}

export interface GlobalSearchHit {
  page_id: string
  page_name: string
  page_path: string
  block_id: string | null
  block_type: BlockType | null
  snippet: string
  rank?: number
  ancestor_block_ids?: string[]
}

export interface PageFindMatch {
  block_id: string
  ancestor_block_ids: string[]
  inside_collapsed: boolean
  snippet: string
  match_start: number
  match_end: number
  match_index_in_block: number
  global_index: number
}

export interface PageSnapshot {
  id: string
  page_id: string
  source: 'cli' | 'manual' | 'auto'
  note: string | null
  created_at: number
  block_count?: number
}

export interface TrashItem {
  kind: 'page' | 'group'
  id: string
  name: string
  group_id: string | null
  parent_id: string | null
  deleted_at: number
  expires_at: number
  child_page_count?: number
  icon?: string | null
}

export interface AssetUploadResult {
  hash: string
  mime: string
  filename: string
  size_bytes: number
  url: string
}

export interface HtmlTemplateRequest {
  title?: string
  width_mode: HtmlWidthMode
  width_pct: number
  height_mode: HtmlHeightMode
  aspect_ratio?: string
  viewport_height_pct?: number
  theme?: 'light' | 'dark'
}

export interface ExportRequest {
  format: 'nb_full' | 'nb_subtree' | 'markdown' | 'html'
  root_page_id?: string | null
  include_children?: boolean
  output_path?: string | null
  overwrite?: boolean
  single_page_filename?: string | null
}

export interface ImportRequest {
  format: 'notion' | 'obsidian' | 'nb'
  source_path: string
  target_group_id?: string | null
  target_parent_page_id?: string | null
}

export interface TransferResult {
  ok: boolean
  message: string
  output_path?: string
  imported_pages?: number
  warnings?: string[]
}

export interface HtmlEmbedPreviewHandle {
  token: string
  url: string
}

export interface DownloadedUpdateInfo {
  version: string
  size_bytes: number
}

// ============================================================================
// Auto-Update & App Metadata (`tauri-plugin-updater`)
// ============================================================================

export interface AppInfo {
  version: string
  update_endpoint: string
  repo_url: string
}

export interface UpdateCheckResult {
  available: boolean
  current_version: string
  latest_version: string | null
  body: string | null
  date: string | null
  error?: string | null
}

export type UpdateStage =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'restarting'
  | 'error'

export interface UpdateProgressEvent {
  downloaded: number
  total: number | null
  stage: UpdateStage | string
  message?: string | null
}

// ============================================================================
// Configuration (`<install>/data/config.json`)
// ============================================================================

export type ThemeMode = 'light' | 'dark' | 'system'
export type LineHeightDensity = 'compact' | 'standard' | 'relaxed'
export type CaretBlinkStyle = 'smooth' | 'phase' | 'solid'

export interface AppearanceConfig {
  theme: ThemeMode
  font_family: string
  code_font_family: string
  /** Relative KaTeX scale (0.9 ~ 1.3, displayed as 90% ~ 130%) */
  math_scale: number
  font_size: number
  code_font_size: number
  line_height_density: LineHeightDensity
  /** Max centered reading column width in px */
  content_max_width: number
  default_full_width: boolean
  liquid_glass_enabled: boolean
  reduced_motion: boolean
}

export interface EditorConfig {
  smooth_caret_enabled: boolean
  /** 1 (slow/silky) ~ 10 (snappy), default 6 */
  smooth_caret_speed: number
  /** Caret thickness in px (1.5 ~ 3.5), default 2 */
  smooth_caret_width: number
  smooth_caret_blink: CaretBlinkStyle
  auto_pair_math: boolean
  default_code_language: string
  code_show_line_numbers: boolean
  code_word_wrap: boolean
  tab_size: 2 | 4
  remember_fold_state: boolean
  smart_paste_markdown: boolean
}

export interface ShortcutConfig {
  global_search: string
  page_find: string
  nav_back: string
  nav_forward: string
  toggle_all_folds: string
  inline_math: string
  toggle_sidebar: string
  toggle_toc: string
}

export interface AdvancedConfig {
  snapshot_max_per_page: number
  manual_snapshot_interval_sec: number
  trash_retention_days: number
  html_default_aspect_ratio: string
  html_default_width_pct: number
  html_default_height_mode: HtmlHeightMode
  html_default_viewport_height_pct: number
  html_allow_external_cdn: boolean
  cli_prewrite_snapshot: boolean
  hot_reload_enabled: boolean
  auto_gc_on_empty_trash: boolean
}

export interface BlockColorsConfig {
  quote_bg: string
  quote_border: string
  callout_bg: string
  code_bg: string
  math_bg: string
  inline_code_color: string
  highlight_bg: string
}

export interface AppConfig {
  appearance: AppearanceConfig
  block_colors: BlockColorsConfig
  editor: EditorConfig
  shortcuts: ShortcutConfig
  advanced: AdvancedConfig
}

export const DEFAULT_APP_CONFIG: AppConfig = {
  appearance: {
    theme: 'light',
    font_family: 'system-ui',
    code_font_family: 'JetBrains Mono',
    math_scale: 1.05,
    font_size: 16,
    code_font_size: 14,
    line_height_density: 'standard',
    content_max_width: 780,
    default_full_width: false,
    liquid_glass_enabled: true,
    reduced_motion: false,
  },
  block_colors: {
    quote_bg: '',
    quote_border: '',
    callout_bg: '',
    code_bg: '',
    math_bg: '',
    inline_code_color: '',
    highlight_bg: '',
  },
  editor: {
    smooth_caret_enabled: true,
    smooth_caret_speed: 6,
    smooth_caret_width: 2,
    smooth_caret_blink: 'smooth',
    auto_pair_math: true,
    default_code_language: 'typescript',
    code_show_line_numbers: true,
    code_word_wrap: false,
    tab_size: 2,
    remember_fold_state: true,
    smart_paste_markdown: true,
  },
  shortcuts: {
    global_search: 'Mod+K',
    page_find: 'Mod+F',
    nav_back: 'Alt+ArrowLeft',
    nav_forward: 'Alt+ArrowRight',
    toggle_all_folds: 'Mod+Shift+L',
    inline_math: 'Mod+Shift+E',
    toggle_sidebar: 'Mod+\\',
    toggle_toc: 'Mod+Shift+O',
  },
  advanced: {
    snapshot_max_per_page: 20,
    manual_snapshot_interval_sec: 600,
    trash_retention_days: 30,
    html_default_aspect_ratio: '16:9',
    html_default_width_pct: 100,
    html_default_height_mode: 'aspect_ratio',
    html_default_viewport_height_pct: 65,
    html_allow_external_cdn: false,
    cli_prewrite_snapshot: true,
    hot_reload_enabled: true,
    auto_gc_on_empty_trash: true,
  },
}

// ============================================================================
// Shell <-> Editor Component Contract (`desktop/src/components/editor`)
// ============================================================================

export type NotifyVariant = 'info' | 'success' | 'warning' | 'error'

export interface NoteEditorHandle {
  expandAll: () => void
  collapseAll: () => void
  /** Returns true when at least one collapsible block in the current document is collapsed. */
  hasCollapsedFolds: () => boolean
  expandPathToBlock: (blockId: string, knownAncestors?: string[]) => Promise<void> | void
  scrollToBlock: (
    blockId: string,
    options?: { highlight?: boolean; query?: string; matchIndexInBlock?: number }
  ) => Promise<void> | void
  setFindHighlight: (query: string, activeMatch: PageFindMatch | null) => void
  focus: (position?: 'start' | 'end') => void
  focusOrAppendTrailingParagraph: () => void
  /** True when the editor has unpersisted local changes, active node drafts, or an unresolved conflict/error. */
  isDirty: () => boolean
  /** Flush active node drafts into ProseMirror and serialize current document blocks for draft rescue. */
  snapshotBlocks: () => Block[]
  /** Flush every pending editor save (including active node drafts). Resolves true only when clean on disk. */
  flushSave: () => Promise<boolean>
  /** Retry a failed non-conflict save manually. */
  retrySave: () => Promise<boolean>
  /** Discard local conflicting edits and reload latest disk blocks into editor without polluting undo. */
  reloadFromDisk: (blocks?: Block[], version?: number) => void
  /** Force overwrite remote version with current local editor content. */
  forceOverwrite: (latestVersion: number) => Promise<boolean>
}

export interface NoteEditorProps {
  page: Page
  blocks: Block[]
  allPages: Page[]
  config: AppConfig
  resolvedTheme: 'light' | 'dark'
  findQuery?: string
  activeFindMatch?: PageFindMatch | null
  onSaveBlocks: (pageId: string, blocks: Block[], expectedVersion: number) => Promise<SaveBlocksResult>
  /** Called after a successful save is acknowledged for the page still owned by this editor. */
  onSaved?: (pageId: string, version: number) => void
  /** Called when editor enters or leaves external conflict state. */
  onConflictChange?: (inConflict: boolean) => void
  /** Called when persistent non-conflict save errors occur or clear. */
  onSaveErrorChange?: (errorMessage: string | null) => void
  onLoadChildBlocks: (
    parentBlockId: string,
    options?: { recursiveAll?: boolean }
  ) => Promise<Block[]>
  onUploadAsset: (file: File) => Promise<AssetUploadResult>
  onGenerateHtmlTemplate: (req: HtmlTemplateRequest) => Promise<string>
  onNavigatePage: (pageId: string) => void
  onCreateSubpage?: (title?: string) => Promise<Page>
  onTocChange: (items: TocItem[]) => void
  onNotify?: (message: string, variant?: NotifyVariant) => void
}
