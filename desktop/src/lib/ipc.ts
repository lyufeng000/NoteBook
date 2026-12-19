import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import {
  INITIAL_MOCK_BLOCKS,
  INITIAL_MOCK_GROUPS,
  INITIAL_MOCK_PAGES,
  INITIAL_MOCK_SNAPSHOTS,
  INITIAL_MOCK_TRASH,
  MOCK_SYSTEM_FONTS,
} from './mockData'
import {
  DEFAULT_APP_CONFIG,
  type AppConfig,
  type AppInfo,
  type AssetUploadResult,
  type Block,
  type DownloadedUpdateInfo,
  type ExportRequest,
  type GlobalSearchHit,
  type Group,
  type HtmlEmbedPreviewHandle,
  type HtmlTemplateRequest,
  type ImportRequest,
  type Page,
  type PageBreadcrumb,
  type PageDetail,
  type PageFindMatch,
  type PageSnapshot,
  type SaveBlocksResult,
  type ThemeMode,
  type TransferResult,
  type TrashItem,
  type UpdateCheckResult,
  type UpdateProgressEvent,
  type WorkspaceTree,
} from './types'
import { generateShortId } from './utils'

export const MAX_ASSET_BYTES = 64 * 1024 * 1024

export function isTauriEnv(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  )
}

export function resolveAssetUrl(hash: string, fallbackSrc?: string): string {
  if (fallbackSrc) return fallbackSrc
  if (mockAssets.has(hash)) return mockAssets.get(hash)!.url
  if (isTauriEnv()) {
    // Tauri v2 custom protocol URL on Windows WebView2
    return `http://nb-asset.localhost/${encodeURIComponent(hash)}`
  }
  return ''
}

// ============================================================================
// In-Memory Mock Store (used when previewing in plain browser without Tauri)
// ============================================================================

const MOCK_CONFIG_STORAGE_KEY = 'notebook_mock_config_v1'

function cloneDeep<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T
}

function loadMockConfig(): AppConfig {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(MOCK_CONFIG_STORAGE_KEY) : null
    if (!raw) return cloneDeep(DEFAULT_APP_CONFIG)
    const parsed = JSON.parse(raw) as Partial<AppConfig>
    return {
      appearance: { ...DEFAULT_APP_CONFIG.appearance, ...(parsed.appearance ?? {}) },
      block_colors: { ...DEFAULT_APP_CONFIG.block_colors, ...(parsed.block_colors ?? {}) },
      editor: { ...DEFAULT_APP_CONFIG.editor, ...(parsed.editor ?? {}) },
      shortcuts: { ...DEFAULT_APP_CONFIG.shortcuts, ...(parsed.shortcuts ?? {}) },
      advanced: { ...DEFAULT_APP_CONFIG.advanced, ...(parsed.advanced ?? {}) },
    }
  } catch {
    return cloneDeep(DEFAULT_APP_CONFIG)
  }
}

function persistMockConfig(cfg: AppConfig) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(MOCK_CONFIG_STORAGE_KEY, JSON.stringify(cfg))
    }
  } catch {
    // ignore storage errors
  }
}

let mockGroups: Group[] = cloneDeep(INITIAL_MOCK_GROUPS)
let mockPages: Page[] = cloneDeep(INITIAL_MOCK_PAGES)
const mockBlocksByPage: Record<string, Block[]> = cloneDeep(INITIAL_MOCK_BLOCKS)
const mockSnapshotsByPage: Record<string, PageSnapshot[]> = cloneDeep(INITIAL_MOCK_SNAPSHOTS)
const mockSnapshotPayloads: Record<string, Block[]> = {
  snap_001: cloneDeep(INITIAL_MOCK_BLOCKS.pg_welcome01 ?? []),
  snap_002: cloneDeep((INITIAL_MOCK_BLOCKS.pg_welcome01 ?? []).slice(0, 3)),
}
let mockTrash: TrashItem[] = cloneDeep(INITIAL_MOCK_TRASH)
const mockDeletedPages: Record<string, Page> = {
  pg_deleted_demo: {
    id: 'pg_deleted_demo',
    name: '临时草稿 · 线性空间基底推导',
    group_id: 'grp_study',
    parent_id: null,
    sort_order: 9000,
    icon: '✎',
    full_width: false,
    version: 1,
    deleted_at: Date.now() - 86400_000 * 2,
    created_at: Date.now() - 86400_000 * 5,
    updated_at: Date.now() - 86400_000 * 2,
  },
}
const mockDeletedGroups: Record<string, Group> = {}
const mockAssets = new Map<string, AssetUploadResult>()
let mockConfig: AppConfig = loadMockConfig()

function computeBreadcrumbs(pageId: string): PageBreadcrumb[] {
  const byId = new Map(mockPages.map((p) => [p.id, p]))
  const chain: PageBreadcrumb[] = []
  const visited = new Set<string>()
  let cur = byId.get(pageId)
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id)
    chain.unshift({ id: cur.id, name: cur.name, icon: cur.icon })
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
  }
  return chain
}

function buildPagePath(pageId: string): string {
  return computeBreadcrumbs(pageId)
    .map((b) => b.name)
    .join(' / ')
}

function stripCollapsedChildrenForLazy(blocks: Block[]): Block[] {
  return blocks.map((b) => {
    const hasKids = Array.isArray(b.children) && b.children.length > 0
    if (Boolean(b.props.collapsed) && hasKids) {
      return {
        ...cloneDeep(b),
        props: { ...cloneDeep(b.props), has_children: true },
        children_count: b.children!.length,
        children: undefined,
      }
    }
    return {
      ...cloneDeep(b),
      children: b.children ? stripCollapsedChildrenForLazy(b.children) : undefined,
    }
  })
}

function findBlockById(blocks: Block[], blockId: string): Block | null {
  for (const b of blocks) {
    if (b.id === blockId) return b
    if (b.children?.length) {
      const found = findBlockById(b.children, blockId)
      if (found) return found
    }
  }
  return null
}

function collectMatchesInTree(
  blocks: Block[],
  queryLower: string,
  ancestors: string[],
  insideCollapsed: boolean,
  out: PageFindMatch[]
) {
  for (const b of blocks) {
    const text = b.plain_text ?? ''
    const lower = text.toLowerCase()
    let from = 0
    let idxInBlock = 0
    while (queryLower.length > 0) {
      const pos = lower.indexOf(queryLower, from)
      if (pos === -1) break
      const end = pos + queryLower.length
      const snipStart = Math.max(0, pos - 24)
      const snipEnd = Math.min(text.length, end + 48)
      const snippet =
        (snipStart > 0 ? '…' : '') +
        text.slice(snipStart, snipEnd) +
        (snipEnd < text.length ? '…' : '')
      out.push({
        block_id: b.id,
        ancestor_block_ids: [...ancestors],
        inside_collapsed: insideCollapsed,
        snippet,
        match_start: pos,
        match_end: end,
        match_index_in_block: idxInBlock,
        global_index: out.length,
      })
      idxInBlock += 1
      from = pos + Math.max(1, queryLower.length)
    }
    if (b.children?.length) {
      const nextAncestors = [...ancestors, b.id]
      const nextCollapsed = insideCollapsed || Boolean(b.props.collapsed)
      collectMatchesInTree(b.children, queryLower, nextAncestors, nextCollapsed, out)
    }
  }
}

export function buildResponsiveHtmlTemplate(req: HtmlTemplateRequest): string {
  const title = req.title?.trim() || 'NoteBook 交互组件'
  const widthDesc =
    req.width_mode === 'viewport_pct'
      ? `编辑区视口宽度的 ${req.width_pct}%`
      : req.width_mode === 'fixed_px'
        ? `固定像素锁定`
        : `正文栏宽度的 ${req.width_pct}%`
  const heightDesc =
    req.height_mode === 'aspect_ratio'
      ? `宽高比 ${req.aspect_ratio || '16:9'}`
      : req.height_mode === 'viewport_pct'
        ? `编辑区可视高度的 ${req.viewport_height_pct || 65}%`
        : req.height_mode === 'auto_height'
          ? '内容自动撑高（ResizeObserver 同步）'
          : '固定像素锁定'

  return `<!--
  NoteBook 自定义范围 HTML 挂载模板（响应式 · 零固定像素）
  宽度模式: ${widthDesc}
  高度模式: ${heightDesc}
  典型适配视口区间: 窗口化 640px~920px / 最大化 960px~1600px
  宿主会自动注入 --nb-bg / --nb-surface / --nb-text / --nb-muted / --nb-border / --nb-accent CSS 变量。
-->
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%;
      min-height: 100%;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--nb-surface, #f8fafc);
      color: var(--nb-text, #0f172a);
    }
    .canvas {
      width: 100%;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: clamp(12px, 3vw, 28px);
    }
    .panel {
      width: min(100%, 42rem);
      border-radius: 12px;
      border: 1px solid var(--nb-border, rgba(148, 163, 184, 0.3));
      background: var(--nb-bg, #ffffff);
      padding: clamp(14px, 2.5vw, 24px);
    }
    h1 { font-size: clamp(1rem, 2.2vw, 1.35rem); margin-bottom: 0.5rem; }
    p { font-size: 0.92rem; line-height: 1.6; color: var(--nb-muted, #475569); }
  </style>
</head>
<body>
  <main class="canvas">
    <section class="panel">
      <h1>${title}</h1>
      <p>在此编写流式 HTML / CSS / Canvas / SVG 交互内容，无需写死像素尺寸。</p>
    </section>
  </main>
  <script>
    // 当高度模式为 auto_height 时，向宿主同步文档高度，消除双滚动条
    const notifyHeight = () => {
      const h = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
      window.parent.postMessage({ type: 'nb-html-embed-resize', height: h }, '*');
    };
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(notifyHeight).observe(document.body);
    }
    window.addEventListener('load', notifyHeight);
  </script>
</body>
</html>`
}

// ============================================================================
// Unified IPC API (Tauri invoke with automatic browser mock fallback)
// ============================================================================

export const notebookApi = {
  async getWorkspaceTree(): Promise<WorkspaceTree> {
    if (isTauriEnv()) {
      return invoke<WorkspaceTree>('get_workspace_tree')
    }
    return {
      groups: cloneDeep(mockGroups).sort((a, b) => a.sort_order - b.sort_order),
      pages: cloneDeep(mockPages)
        .filter((p) => p.deleted_at === null)
        .sort((a, b) => a.sort_order - b.sort_order),
    }
  },

  async createGroup(name: string): Promise<Group> {
    if (isTauriEnv()) {
      return invoke<Group>('create_group', { name })
    }
    const maxOrder = mockGroups.reduce((m, g) => Math.max(m, g.sort_order), 0)
    const now = Date.now()
    const g: Group = {
      id: generateShortId('grp'),
      name: name.trim() || '新建分组',
      sort_order: maxOrder + 1000,
      collapsed: false,
      created_at: now,
      updated_at: now,
    }
    mockGroups.push(g)
    return cloneDeep(g)
  },

  async updateGroup(params: {
    id: string
    name?: string
    collapsed?: boolean
    sort_order?: number
  }): Promise<Group> {
    if (isTauriEnv()) {
      return invoke<Group>('update_group', params)
    }
    const g = mockGroups.find((item) => item.id === params.id)
    if (!g) throw new Error(`Group not found: ${params.id}`)
    if (params.name !== undefined) g.name = params.name
    if (params.collapsed !== undefined) g.collapsed = params.collapsed
    if (params.sort_order !== undefined) g.sort_order = params.sort_order
    g.updated_at = Date.now()
    return cloneDeep(g)
  },

  async deleteGroup(id: string): Promise<void> {
    if (isTauriEnv()) {
      return invoke<void>('delete_group', { id })
    }
    const idx = mockGroups.findIndex((g) => g.id === id)
    if (idx === -1) return
    const [removed] = mockGroups.splice(idx, 1)
    mockDeletedGroups[removed.id] = removed
    const now = Date.now()
    mockTrash.unshift({
      kind: 'group',
      id: removed.id,
      name: removed.name,
      group_id: null,
      parent_id: null,
      deleted_at: now,
      expires_at: now + 86400_000 * mockConfig.advanced.trash_retention_days,
    })
    for (const p of mockPages) {
      if (p.group_id === id && p.deleted_at === null) {
        p.deleted_at = now
        mockDeletedPages[p.id] = cloneDeep(p)
      }
    }
    mockPages = mockPages.filter((p) => p.group_id !== id)
  },

  async createPage(params: {
    name: string
    group_id: string
    parent_id?: string | null
    icon?: string | null
    full_width?: boolean
  }): Promise<Page> {
    if (isTauriEnv()) {
      return invoke<Page>('create_page', {
        name: params.name,
        group_id: params.group_id,
        parent_id: params.parent_id ?? null,
        icon: params.icon ?? null,
        full_width: params.full_width ?? mockConfig.appearance.default_full_width,
      })
    }
    const siblings = mockPages.filter(
      (p) => p.group_id === params.group_id && p.parent_id === (params.parent_id ?? null)
    )
    const maxOrder = siblings.reduce((m, p) => Math.max(m, p.sort_order), 0)
    const now = Date.now()
    const page: Page = {
      id: generateShortId('pg'),
      name: params.name.trim() || '未命名页面',
      group_id: params.group_id,
      parent_id: params.parent_id ?? null,
      sort_order: maxOrder + 1000,
      icon: params.icon ?? null,
      full_width: params.full_width ?? mockConfig.appearance.default_full_width,
      version: 1,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    mockPages.push(page)
    mockBlocksByPage[page.id] = [
      {
        id: generateShortId('blk'),
        page_id: page.id,
        parent_block_id: null,
        type: 'paragraph',
        sort_order: 1000,
        props: {},
        content: [],
        plain_text: '',
        updated_at: now,
      },
    ]
    return cloneDeep(page)
  },

  async getPage(pageId: string, lazyCollapsed = true): Promise<PageDetail> {
    if (isTauriEnv()) {
      return invoke<PageDetail>('get_page', {
        page_id: pageId,
        lazy_collapsed: lazyCollapsed,
      })
    }
    const page = mockPages.find((p) => p.id === pageId)
    if (!page) throw new Error(`Page not found: ${pageId}`)
    const rawBlocks = mockBlocksByPage[pageId] ?? []
    const blocks = lazyCollapsed ? stripCollapsedChildrenForLazy(rawBlocks) : cloneDeep(rawBlocks)
    return {
      page: cloneDeep(page),
      blocks,
      breadcrumbs: computeBreadcrumbs(pageId),
    }
  },

  async updatePage(params: {
    id: string
    name?: string
    group_id?: string
    parent_id?: string | null
    sort_order?: number
    icon?: string | null
    full_width?: boolean
    expected_version?: number
  }): Promise<Page> {
    if (isTauriEnv()) {
      return invoke<Page>('update_page', params)
    }
    const p = mockPages.find((item) => item.id === params.id)
    if (!p) throw new Error(`Page not found: ${params.id}`)
    if (params.expected_version !== undefined && p.version !== params.expected_version) {
      throw new Error(
        `[VERSION_CONFLICT] Version mismatch: expected ${params.expected_version}, actual ${p.version}`
      )
    }
    if (params.name !== undefined) p.name = params.name
    if (params.group_id !== undefined) p.group_id = params.group_id
    if (params.parent_id !== undefined) p.parent_id = params.parent_id
    if (params.sort_order !== undefined) p.sort_order = params.sort_order
    if (params.icon !== undefined) p.icon = params.icon
    if (params.full_width !== undefined) p.full_width = params.full_width
    p.version += 1
    p.updated_at = Date.now()
    return cloneDeep(p)
  },

  async movePage(params: {
    id: string
    target_group_id: string
    target_parent_id: string | null
    target_sort_order: number
  }): Promise<Page> {
    if (isTauriEnv()) {
      return invoke<Page>('move_page', params)
    }
    const p = mockPages.find((item) => item.id === params.id)
    if (!p) throw new Error(`Page not found: ${params.id}`)
    p.group_id = params.target_group_id
    p.parent_id = params.target_parent_id
    p.sort_order = params.target_sort_order
    p.updated_at = Date.now()
    // Cascade group_id to descendants
    const cascade = (parentId: string, groupId: string) => {
      for (const child of mockPages) {
        if (child.parent_id === parentId) {
          child.group_id = groupId
          cascade(child.id, groupId)
        }
      }
    }
    cascade(p.id, params.target_group_id)
    return cloneDeep(p)
  },

  async deletePage(id: string): Promise<void> {
    if (isTauriEnv()) {
      return invoke<void>('delete_page', { id })
    }
    const target = mockPages.find((p) => p.id === id)
    if (!target) return
    const now = Date.now()
    const idsToDelete = new Set<string>([id])
    let added = true
    while (added) {
      added = false
      for (const p of mockPages) {
        if (p.parent_id && idsToDelete.has(p.parent_id) && !idsToDelete.has(p.id)) {
          idsToDelete.add(p.id)
          added = true
        }
      }
    }
    for (const p of mockPages) {
      if (idsToDelete.has(p.id)) {
        const copy = { ...cloneDeep(p), deleted_at: now }
        mockDeletedPages[p.id] = copy
      }
    }
    mockTrash.unshift({
      kind: 'page',
      id: target.id,
      name: target.name,
      group_id: target.group_id,
      parent_id: target.parent_id,
      deleted_at: now,
      expires_at: now + 86400_000 * mockConfig.advanced.trash_retention_days,
    })
    mockPages = mockPages.filter((p) => !idsToDelete.has(p.id))
  },

  async getChildBlocks(
    pageId: string,
    parentBlockId: string,
    recursiveAll = false
  ): Promise<Block[]> {
    if (isTauriEnv()) {
      return invoke<Block[]>('get_child_blocks', {
        page_id: pageId,
        parent_block_id: parentBlockId,
        recursive_all: recursiveAll,
      })
    }
    const raw = mockBlocksByPage[pageId] ?? []
    const parent = findBlockById(raw, parentBlockId)
    if (!parent?.children) return []
    return recursiveAll ? cloneDeep(parent.children) : stripCollapsedChildrenForLazy(parent.children)
  },

  async savePageBlocks(params: {
    page_id: string
    expected_version: number
    blocks: Block[]
    source?: 'manual' | 'auto' | 'cli'
  }): Promise<SaveBlocksResult> {
    if (isTauriEnv()) {
      return invoke<SaveBlocksResult>('save_page_blocks', params)
    }
    const page = mockPages.find((p) => p.id === params.page_id)
    if (!page) throw new Error(`Page not found: ${params.page_id}`)
    const existingTree = mockBlocksByPage[params.page_id] ?? []
    // Preserve lazily-unloaded children when collapsed blocks haven't been expanded yet
    const mergeLazy = (incoming: Block[]): Block[] =>
      incoming.map((b) => {
        const shouldPreserve =
          !b.children &&
          (Boolean(b.props.preserve_unloaded_children) ||
            (Boolean(b.props.collapsed) &&
              (Boolean(b.props.has_children) || (b.children_count ?? 0) > 0)))
        if (shouldPreserve) {
          const prev = findBlockById(existingTree, b.id)
          if (prev?.children) {
            return { ...cloneDeep(b), children: cloneDeep(prev.children) }
          }
        }
        return {
          ...cloneDeep(b),
          children: b.children ? mergeLazy(b.children) : undefined,
        }
      })

    mockBlocksByPage[params.page_id] = mergeLazy(params.blocks)
    page.version += 1
    page.updated_at = Date.now()
    return {
      page_id: page.id,
      version: page.version,
      updated_at: page.updated_at,
    }
  },

  async searchGlobal(query: string, limit = 30): Promise<GlobalSearchHit[]> {
    const trimmed = query.trim()
    if (!trimmed) return []
    if (isTauriEnv()) {
      return invoke<GlobalSearchHit[]>('search_global', { query: trimmed, limit })
    }
    const q = trimmed.toLowerCase()
    const hits: GlobalSearchHit[] = []
    for (const page of mockPages) {
      if (page.deleted_at !== null) continue
      const path = buildPagePath(page.id)
      if (page.name.toLowerCase().includes(q)) {
        hits.push({
          page_id: page.id,
          page_name: page.name,
          page_path: path,
          block_id: null,
          block_type: null,
          snippet: page.name,
          rank: 0,
        })
      }
      const matches: PageFindMatch[] = []
      collectMatchesInTree(mockBlocksByPage[page.id] ?? [], q, [], false, matches)
      const seenBlocks = new Set<string>()
      for (const m of matches) {
        if (seenBlocks.has(m.block_id)) continue
        seenBlocks.add(m.block_id)
        const blk = findBlockById(mockBlocksByPage[page.id] ?? [], m.block_id)
        hits.push({
          page_id: page.id,
          page_name: page.name,
          page_path: path,
          block_id: m.block_id,
          block_type: blk?.type ?? 'paragraph',
          snippet: m.snippet,
          rank: 1,
          ancestor_block_ids: m.ancestor_block_ids,
        })
        if (hits.length >= limit) return hits
      }
    }
    return hits.slice(0, limit)
  },

  async searchInPage(pageId: string, query: string): Promise<PageFindMatch[]> {
    if (!query.trim()) return []
    if (isTauriEnv()) {
      return invoke<PageFindMatch[]>('search_in_page', {
        page_id: pageId,
        query,
      })
    }
    const matches: PageFindMatch[] = []
    collectMatchesInTree(mockBlocksByPage[pageId] ?? [], query.toLowerCase(), [], false, matches)
    return matches
  },

  async uploadAsset(file: File): Promise<AssetUploadResult> {
    if (file.size > MAX_ASSET_BYTES) {
      throw new Error(
        `[VALIDATION_ERROR] 附件大小超过 ${Math.round(MAX_ASSET_BYTES / (1024 * 1024))} MiB 上限`
      )
    }
    if (isTauriEnv()) {
      const buf = new Uint8Array(await file.arrayBuffer())
      return invoke<AssetUploadResult>('upload_asset', buf, {
        headers: {
          'x-nb-filename': encodeURIComponent(file.name || 'image.png'),
          'x-nb-mime': file.type || 'application/octet-stream',
        },
      })
    }
    const hash = generateShortId('sha')
    const url = URL.createObjectURL(file)
    const res: AssetUploadResult = {
      hash,
      mime: file.type || 'image/png',
      filename: file.name || 'pasted-image.png',
      size_bytes: file.size,
      url,
    }
    mockAssets.set(hash, res)
    return res
  },

  async listSnapshots(pageId: string): Promise<PageSnapshot[]> {
    if (isTauriEnv()) {
      return invoke<PageSnapshot[]>('list_snapshots', { page_id: pageId })
    }
    return cloneDeep(mockSnapshotsByPage[pageId] ?? []).sort(
      (a, b) => b.created_at - a.created_at
    )
  },

  async createSnapshot(pageId: string, note?: string): Promise<PageSnapshot> {
    if (isTauriEnv()) {
      return invoke<PageSnapshot>('create_snapshot', {
        page_id: pageId,
        note: note ?? null,
      })
    }
    const blocks = cloneDeep(mockBlocksByPage[pageId] ?? [])
    const snap: PageSnapshot = {
      id: generateShortId('snap'),
      page_id: pageId,
      source: 'manual',
      note: note ?? '手动保存历史快照',
      created_at: Date.now(),
      block_count: blocks.length,
    }
    mockSnapshotPayloads[snap.id] = blocks
    const list = mockSnapshotsByPage[pageId] ?? []
    list.unshift(snap)
    mockSnapshotsByPage[pageId] = list.slice(0, mockConfig.advanced.snapshot_max_per_page)
    return cloneDeep(snap)
  },

  async restoreSnapshot(pageId: string, snapshotId: string): Promise<PageDetail> {
    if (isTauriEnv()) {
      return invoke<PageDetail>('restore_snapshot', {
        page_id: pageId,
        snapshot_id: snapshotId,
      })
    }
    const payload = mockSnapshotPayloads[snapshotId]
    if (!payload) throw new Error('快照数据不存在')
    mockBlocksByPage[pageId] = cloneDeep(payload)
    const page = mockPages.find((p) => p.id === pageId)
    if (page) {
      page.version += 1
      page.updated_at = Date.now()
    }
    return this.getPage(pageId, true)
  },

  async listTrash(): Promise<TrashItem[]> {
    if (isTauriEnv()) {
      return invoke<TrashItem[]>('list_trash')
    }
    return cloneDeep(mockTrash).sort((a, b) => b.deleted_at - a.deleted_at)
  },

  async restoreTrashItem(kind: 'page' | 'group', id: string): Promise<void> {
    if (isTauriEnv()) {
      return invoke<void>('restore_trash_item', { kind, id })
    }
    mockTrash = mockTrash.filter((t) => !(t.kind === kind && t.id === id))
    if (kind === 'page' && mockDeletedPages[id]) {
      const page = { ...cloneDeep(mockDeletedPages[id]), deleted_at: null }
      if (!mockGroups.some((g) => g.id === page.group_id) && mockGroups[0]) {
        page.group_id = mockGroups[0].id
      }
      if (page.parent_id && !mockPages.some((p) => p.id === page.parent_id)) {
        page.parent_id = null
      }
      mockPages.push(page)
      delete mockDeletedPages[id]
    } else if (kind === 'group' && mockDeletedGroups[id]) {
      mockGroups.push(cloneDeep(mockDeletedGroups[id]))
      delete mockDeletedGroups[id]
    }
  },

  async purgeTrashItem(kind: 'page' | 'group', id: string): Promise<void> {
    if (isTauriEnv()) {
      return invoke<void>('purge_trash_item', { kind, id })
    }
    mockTrash = mockTrash.filter((t) => !(t.kind === kind && t.id === id))
    delete mockDeletedPages[id]
    delete mockDeletedGroups[id]
  },

  async emptyTrash(): Promise<{ purged_count: number; freed_bytes?: number }> {
    if (isTauriEnv()) {
      return invoke<{ purged_count: number; freed_bytes?: number }>('empty_trash')
    }
    const count = mockTrash.length
    mockTrash = []
    return { purged_count: count, freed_bytes: 0 }
  },

  async getConfig(): Promise<AppConfig> {
    if (isTauriEnv()) {
      return invoke<AppConfig>('get_config')
    }
    return cloneDeep(mockConfig)
  },

  async reloadConfig(): Promise<AppConfig> {
    if (isTauriEnv()) {
      return invoke<AppConfig>('reload_config')
    }
    return cloneDeep(mockConfig)
  },

  async updateConfig(config: AppConfig): Promise<AppConfig> {
    if (isTauriEnv()) {
      return invoke<AppConfig>('update_config', { config })
    }
    mockConfig = cloneDeep(config)
    persistMockConfig(mockConfig)
    return cloneDeep(mockConfig)
  },

  async patchConfig(patch: Record<string, unknown>): Promise<AppConfig> {
    if (isTauriEnv()) {
      return invoke<AppConfig>('patch_config', { patch })
    }
    const mergeObj = (base: Record<string, unknown>, delta: Record<string, unknown>) => {
      for (const [key, val] of Object.entries(delta)) {
        if (
          val !== null &&
          typeof val === 'object' &&
          !Array.isArray(val) &&
          base[key] !== null &&
          typeof base[key] === 'object' &&
          !Array.isArray(base[key])
        ) {
          mergeObj(base[key] as Record<string, unknown>, val as Record<string, unknown>)
        } else if (val !== undefined) {
          base[key] = cloneDeep(val)
        }
      }
    }
    const next = cloneDeep(mockConfig) as unknown as Record<string, unknown>
    mergeObj(next, patch)
    mockConfig = next as unknown as AppConfig
    persistMockConfig(mockConfig)
    return cloneDeep(mockConfig)
  },

  async resetConfig(): Promise<AppConfig> {
    if (isTauriEnv()) {
      return invoke<AppConfig>('reset_config')
    }
    mockConfig = cloneDeep(DEFAULT_APP_CONFIG)
    persistMockConfig(mockConfig)
    return cloneDeep(mockConfig)
  },

  async listSystemFonts(): Promise<string[]> {
    if (isTauriEnv()) {
      try {
        const fonts = await invoke<string[]>('list_system_fonts')
        return fonts.length > 0 ? fonts : MOCK_SYSTEM_FONTS
      } catch {
        return MOCK_SYSTEM_FONTS
      }
    }
    return [...MOCK_SYSTEM_FONTS]
  },

  async generateHtmlTemplate(req: HtmlTemplateRequest): Promise<string> {
    if (isTauriEnv()) {
      try {
        return await invoke<string>('generate_html_template', { req })
      } catch {
        return buildResponsiveHtmlTemplate(req)
      }
    }
    return buildResponsiveHtmlTemplate(req)
  },

  async pickFile(params: {
    title: string
    filters?: Array<{ name: string; extensions: string[] }>
    directory?: boolean
  }): Promise<string | null> {
    if (isTauriEnv()) {
      return invoke<string | null>('pick_file', params)
    }
    return null
  },

  async pickDirectory(title: string): Promise<string | null> {
    return this.pickFile({ title, directory: true })
  },

  async pickSavePath(params: {
    title: string
    default_name: string
    filters?: Array<{ name: string; extensions: string[] }>
  }): Promise<string | null> {
    if (isTauriEnv()) {
      return invoke<string | null>('pick_save_path', params)
    }
    return null
  },

  async checkMarkdownExportConflicts(req: ExportRequest): Promise<string[]> {
    if (isTauriEnv()) {
      return invoke<string[]>('check_markdown_export_conflicts', { req })
    }
    return []
  },

  async exportNotebook(req: ExportRequest): Promise<TransferResult> {
    if (isTauriEnv()) {
      return invoke<TransferResult>('export_notebook', { req })
    }
    return {
      ok: true,
      message: `浏览器预览模式已模拟导出 (${req.format})，请在 Tauri 桌面端执行真实落盘导出。`,
    }
  },

  async importNotebook(req: ImportRequest): Promise<TransferResult> {
    if (isTauriEnv()) {
      return invoke<TransferResult>('import_notebook', { req })
    }
    return {
      ok: true,
      message: `浏览器预览模式已模拟导入 (${req.format})，请在 Tauri 桌面端执行真实数据导入。`,
      imported_pages: 0,
    }
  },

  async subscribeDbChanged(
    handler: (payload: { page_ids?: string[] }) => void
  ): Promise<UnlistenFn> {
    if (!isTauriEnv()) {
      return () => {}
    }
    try {
      return await listen<{ page_ids?: string[] }>('nb://db-changed', (ev) => {
        handler(ev.payload ?? {})
      })
    } catch {
      return () => {}
    }
  },

  async subscribeCloseRequested(handler: () => void): Promise<UnlistenFn> {
    if (!isTauriEnv()) {
      return () => {}
    }
    return await listen('nb://close-requested', () => {
      handler()
    })
  },

  async confirmClose(): Promise<void> {
    if (!isTauriEnv()) {
      return
    }
    await invoke<void>('confirm_close')
  },

  /** Clear the native close watchdog when flushing fails and the window must stay open. */
  async cancelClose(): Promise<void> {
    if (!isTauriEnv()) {
      return
    }
    await invoke<void>('cancel_close')
  },

  async getAppInfo(): Promise<AppInfo> {
    const fallbackInfo: AppInfo = {
      version: '0.1.11',
      update_endpoint:
        'https://github.com/lyufeng000/NoteBook/releases/latest/download/latest.json',
      repo_url: 'https://github.com/lyufeng000/NoteBook',
    }
    if (!isTauriEnv()) {
      return fallbackInfo
    }
    try {
      return await invoke<AppInfo>('get_app_info')
    } catch {
      return fallbackInfo
    }
  },

  async checkForUpdates(): Promise<UpdateCheckResult> {
    if (!isTauriEnv()) {
      return {
        available: false,
        current_version: '0.1.11',
        latest_version: '0.1.11',
        body: null,
        date: null,
      }
    }
    try {
      return await invoke<UpdateCheckResult>('check_for_updates')
    } catch (err) {
      return {
        available: false,
        current_version: '0.1.11',
        latest_version: null,
        body: null,
        date: null,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  },

  async registerHtmlEmbedPreview(
    html: string,
    allowExternalCdn: boolean
  ): Promise<HtmlEmbedPreviewHandle | null> {
    if (!isTauriEnv()) {
      return null
    }
    return invoke<HtmlEmbedPreviewHandle>('register_html_embed_preview', {
      html,
      allow_external_cdn: allowExternalCdn,
    })
  },

  async unregisterHtmlEmbedPreview(token: string): Promise<void> {
    if (!isTauriEnv() || !token) {
      return
    }
    try {
      await invoke<void>('unregister_html_embed_preview', { token })
    } catch {
      // best-effort cleanup
    }
  },

  async downloadUpdate(): Promise<DownloadedUpdateInfo | null> {
    if (!isTauriEnv()) {
      return null
    }
    return invoke<DownloadedUpdateInfo>('download_update')
  },

  async applyDownloadedUpdate(): Promise<void> {
    if (!isTauriEnv()) {
      return
    }
    await invoke<void>('apply_downloaded_update')
  },

  async cancelDownloadedUpdate(): Promise<void> {
    if (!isTauriEnv()) {
      return
    }
    try {
      await invoke<void>('cancel_downloaded_update')
    } catch {
      // ignore cleanup error
    }
  },

  async installUpdate(): Promise<void> {
    if (!isTauriEnv()) {
      return
    }
    await invoke<void>('install_update')
  },

  async setWindowTheme(theme: ThemeMode): Promise<void> {
    if (!isTauriEnv()) {
      return
    }
    try {
      await invoke<void>('set_window_theme', { theme })
    } catch {
      // ignore on older hosts or headless preview
    }
  },

  async subscribeUpdateProgress(
    handler: (payload: UpdateProgressEvent) => void
  ): Promise<UnlistenFn> {
    if (!isTauriEnv()) {
      return () => {}
    }
    try {
      return await listen<UpdateProgressEvent>('nb://update-progress', (ev) => {
        if (ev.payload) handler(ev.payload)
      })
    } catch {
      return () => {}
    }
  },
}
