import { Plus } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { disposeGlassRuntime } from '@/components/liquid-glass/controls/glass/runtime'
import { disposeGlassEngine, setGlassTempo } from '@/components/liquid-glass/engine'
import { disposeGlassGather } from '@/components/liquid-glass/glass-gather'
import { GlassToaster, toast } from '@/components/liquid-glass/glass-toast'
import { BrandMark } from '@/components/layout/BrandMark'
import { EditorHost } from '@/components/layout/EditorHost'
import { AdaptiveGlassButton } from '@/components/layout/GlassSurface'
import { GlobalSearchModal } from '@/components/layout/GlobalSearchModal'
import { PageFindBar } from '@/components/layout/PageFindBar'
import { PageHeader, PageTitleBanner } from '@/components/layout/PageHeader'
import { SettingsDialog, type SettingsTab } from '@/components/layout/SettingsDialog'
import { Sidebar } from '@/components/layout/Sidebar'
import { SnapshotsDialog } from '@/components/layout/SnapshotsDialog'
import { TocSidebar } from '@/components/layout/TocSidebar'
import { TransferDialog } from '@/components/layout/TransferDialog'
import { TrashDialog } from '@/components/layout/TrashDialog'
import {
  hexToHighlightRgba,
  normalizeHexColor,
  resolveBlockBgVars,
  resolveReadableAccentHex,
} from '@/lib/colors'
import { isTauriEnv, notebookApi } from '@/lib/ipc'
import { formatShortcutDisplay, matchesShortcut } from '@/lib/shortcuts'
import {
  DEFAULT_APP_CONFIG,
  type AppConfig,
  type AppInfo,
  type Block,
  type Group,
  type HtmlTemplateRequest,
  type NoteEditorHandle,
  type NotifyVariant,
  type Page,
  type PageBreadcrumb,
  type PageDetail,
  type PageFindMatch,
  type TocItem,
  type UpdateCheckResult,
  type UpdateProgressEvent,
} from '@/lib/types'
import { cn, generateShortId } from '@/lib/utils'

interface RescuedDraft {
  title: string
  icon: string | null
  fullWidth: boolean
  groupId: string
  blocks: Block[]
  deletedAt: number
}

type ConfigPatch = {
  appearance?: Partial<AppConfig['appearance']>
  block_colors?: Partial<AppConfig['block_colors']>
  editor?: Partial<AppConfig['editor']>
  shortcuts?: Partial<AppConfig['shortcuts']>
  advanced?: Partial<AppConfig['advanced']>
}

const CONFIG_SECTIONS = ['appearance', 'block_colors', 'editor', 'shortcuts', 'advanced'] as const

function diffAppConfig(prev: AppConfig, next: AppConfig): ConfigPatch {
  const delta: ConfigPatch = {}
  for (const sec of CONFIG_SECTIONS) {
    const prevSec = prev[sec] as unknown as Record<string, unknown>
    const nextSec = next[sec] as unknown as Record<string, unknown>
    const bucket: Record<string, unknown> = {}
    for (const key of Object.keys(nextSec)) {
      if (nextSec[key] !== prevSec[key]) {
        bucket[key] = nextSec[key]
      }
    }
    if (Object.keys(bucket).length > 0) {
      delta[sec] = bucket as never
    }
  }
  return delta
}

function mergeConfigPatch(base: ConfigPatch, incoming: ConfigPatch): ConfigPatch {
  const out: ConfigPatch = { ...base }
  for (const sec of CONFIG_SECTIONS) {
    const inc = incoming[sec]
    if (!inc || Object.keys(inc).length === 0) continue
    out[sec] = {
      ...(out[sec] ?? {}),
      ...inc,
    } as never
  }
  return out
}

function isConfigPatchEmpty(patch: ConfigPatch): boolean {
  return CONFIG_SECTIONS.every((sec) => !patch[sec] || Object.keys(patch[sec]!).length === 0)
}

function applyConfigPatch(base: AppConfig, patch: ConfigPatch): AppConfig {
  return {
    appearance: { ...base.appearance, ...(patch.appearance ?? {}) },
    block_colors: { ...base.block_colors, ...(patch.block_colors ?? {}) },
    editor: { ...base.editor, ...(patch.editor ?? {}) },
    shortcuts: { ...base.shortcuts, ...(patch.shortcuts ?? {}) },
    advanced: { ...base.advanced, ...(patch.advanced ?? {}) },
  }
}

function isVersionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('[VERSION_CONFLICT]') || msg.toLowerCase().includes('version mismatch')
}

function cloneBlocksForNewPage(blocks: Block[], newPageId: string): Block[] {
  const idMap = new Map<string, string>()
  const assignIds = (list: Block[]) => {
    for (const blk of list) {
      if (!idMap.has(blk.id)) {
        idMap.set(blk.id, generateShortId('blk'))
      }
      if (blk.children?.length) {
        assignIds(blk.children)
      }
    }
  }
  assignIds(blocks)

  const remap = (list: Block[], parentId: string | null): Block[] =>
    list.map((blk) => {
      const nextId = idMap.get(blk.id) ?? generateShortId('blk')
      const nextProps = { ...blk.props }
      delete nextProps.preserve_unloaded_children
      const remappedParent =
        parentId ?? (blk.parent_block_id ? (idMap.get(blk.parent_block_id) ?? null) : null)
      return {
        ...blk,
        id: nextId,
        page_id: newPageId,
        parent_block_id: remappedParent,
        props: nextProps,
        children: blk.children ? remap(blk.children, nextId) : undefined,
      }
    })

  return remap(blocks, null)
}

interface FallbackToastItem {
  id: string
  message: string
  variant: NotifyVariant
  actionLabel?: string
  onAction?: () => void
}

const DEFAULT_APP_INFO: AppInfo = {
  version: '0.1.11',
  update_endpoint:
    'https://github.com/lyufeng000/NoteBook/releases/latest/download/latest.json',
  repo_url: 'https://github.com/lyufeng000/NoteBook',
}

const LAYOUT_STORAGE_KEY = 'notebook_ui_layout_v1'

interface PersistedLayout {
  sidebarOpen: boolean
  sidebarWidth: number
  tocOpen: boolean
}

const DEFAULT_SIDEBAR_WIDTH = 284
const MIN_SIDEBAR_WIDTH = 276
const MAX_SIDEBAR_WIDTH = 380

function loadPersistedLayout(): PersistedLayout {
  const defaults: PersistedLayout = {
    sidebarOpen: true,
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
    tocOpen: true,
  }
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LAYOUT_STORAGE_KEY) : null
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<PersistedLayout>
    const persistedWidth =
      typeof parsed.sidebarWidth === 'number' && parsed.sidebarWidth <= MAX_SIDEBAR_WIDTH
        ? parsed.sidebarWidth < MIN_SIDEBAR_WIDTH
          ? DEFAULT_SIDEBAR_WIDTH
          : parsed.sidebarWidth
        : defaults.sidebarWidth
    return {
      sidebarOpen: typeof parsed.sidebarOpen === 'boolean' ? parsed.sidebarOpen : defaults.sidebarOpen,
      sidebarWidth: persistedWidth,
      tocOpen: typeof parsed.tocOpen === 'boolean' ? parsed.tocOpen : defaults.tocOpen,
    }
  } catch {
    return defaults
  }
}

function isUnnamedPageTitle(name: string): boolean {
  const trimmed = name.trim()
  return trimmed === '' || trimmed === '未命名页面'
}

function isBlockContentBlank(content: unknown): boolean {
  if (!content) return true
  if (typeof content === 'string') return content.trim() === ''
  if (Array.isArray(content)) {
    return content.every((node) => {
      if (!node || typeof node !== 'object') return true
      const n = node as { type?: string; text?: string; content?: unknown }
      if (n.type === 'text') return !n.text || n.text.trim() === ''
      if (n.type && n.type !== 'paragraph') return false
      return isBlockContentBlank(n.content)
    })
  }
  if (typeof content === 'object') {
    const obj = content as { text?: string; content?: unknown }
    if (typeof obj.text === 'string' && obj.text.trim() !== '') return false
    if ('content' in obj) return isBlockContentBlank(obj.content)
  }
  return true
}

function areBlocksBlank(blocks: Block[]): boolean {
  if (blocks.length === 0) return true
  if (blocks.length > 1) return false
  const only = blocks[0]
  if (only.type !== 'paragraph') return false
  if ((only.plain_text ?? '').trim() !== '') return false
  if ((only.children_count ?? 0) > 0) return false
  if (only.children && only.children.length > 0) return false
  return isBlockContentBlank(only.content)
}

function isLiveEditorBlank(): boolean {
  if (typeof document === 'undefined') return true
  const pm = document.querySelector('.ProseMirror')
  if (!pm) return true
  const text = (pm.textContent ?? '').replace(/\u200B/g, '').trim()
  if (text.length > 0) return false
  const hasRichNode = pm.querySelector(
    'h1, h2, h3, h4, pre, table, img, iframe, blockquote, ul, ol, hr, [data-type="mathBlock"], [data-type="callout"], [data-type="subpageLink"], [data-type="htmlEmbed"], [data-type="toggleHeading"], [data-type="toggleBlock"]'
  )
  return !hasRichNode
}

function resolveSystemDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
}

interface HistorySnapshot {
  history: string[]
  index: number
}

function chooseFallbackAfterDeletion(
  remainingPages: Page[],
  deletedIds: Set<string>,
  activeId: string | null,
  previousPages: Page[],
  previousHistory: HistorySnapshot
): { id: string | null; preferBackward: boolean } {
  const available = new Set(
    remainingPages.filter((p) => !deletedIds.has(p.id)).map((p) => p.id)
  )
  if (available.size === 0) return { id: null, preferBackward: true }
  const { history, index } = previousHistory
  let anchor = index
  if (activeId && history[index] !== activeId) anchor = history.lastIndexOf(activeId)
  for (let i = anchor - 1; i >= 0; i--) {
    if (available.has(history[i])) return { id: history[i], preferBackward: true }
  }
  for (let i = anchor + 1; i < history.length; i++) {
    if (available.has(history[i])) return { id: history[i], preferBackward: false }
  }
  const oldPos = previousPages.findIndex((p) => p.id === activeId)
  if (oldPos >= 0) {
    for (let i = oldPos - 1; i >= 0; i--) {
      if (available.has(previousPages[i].id)) return { id: previousPages[i].id, preferBackward: true }
    }
    for (let i = oldPos + 1; i < previousPages.length; i++) {
      if (available.has(previousPages[i].id)) return { id: previousPages[i].id, preferBackward: false }
    }
  }
  return { id: remainingPages.find((p) => available.has(p.id))?.id ?? null, preferBackward: true }
}

function historyAfterDeletion(
  oldHistory: string[],
  oldIndex: number,
  deletedIds: Set<string>,
  activeId: string | null,
  activeDeleted: boolean,
  fallbackId: string | null,
  preferBackward: boolean
): HistorySnapshot {
  const deletedIndices: number[] = []
  oldHistory.forEach((id, i) => {
    if (deletedIds.has(id)) deletedIndices.push(i)
  })
  const cleaned = oldHistory.filter((id) => !deletedIds.has(id))
  let insertionIndex = oldIndex >= 0 ? oldIndex : cleaned.length
  for (const idx of deletedIndices) {
    if (idx < insertionIndex) insertionIndex -= 1
  }
  insertionIndex = Math.max(0, Math.min(cleaned.length, insertionIndex))
  if (!activeDeleted) {
    if (activeId && cleaned.includes(activeId)) {
      const mapped =
        oldIndex >= 0 && oldIndex < oldHistory.length && oldHistory[oldIndex] === activeId
          ? insertionIndex
          : cleaned.indexOf(activeId)
      return { history: cleaned, index: mapped }
    }
    return { history: cleaned, index: -1 }
  }
  if (!fallbackId) return { history: [], index: -1 }
  if (cleaned.includes(fallbackId)) {
    let pos = -1
    if (preferBackward) {
      for (let i = Math.min(cleaned.length - 1, insertionIndex - 1); i >= 0; i--) {
        if (cleaned[i] === fallbackId) {
          pos = i
          break
        }
      }
      if (pos < 0) pos = cleaned.indexOf(fallbackId)
    } else {
      for (let i = Math.min(insertionIndex, cleaned.length - 1); i < cleaned.length; i++) {
        if (cleaned[i] === fallbackId) {
          pos = i
          break
        }
      }
      if (pos < 0) pos = cleaned.lastIndexOf(fallbackId)
    }
    return { history: cleaned, index: pos }
  }
  const inserted = [...cleaned]
  inserted.splice(insertionIndex, 0, fallbackId)
  return { history: inserted, index: insertionIndex }
}

export function App() {
  // Workspace & active page state
  const [groups, setGroups] = useState<Group[]>([])
  const [pages, setPages] = useState<Page[]>([])
  const [trashCount, setTrashCount] = useState(0)
  const [activePageId, setActivePageId] = useState<string | null>(null)
  const [activePageDetail, setActivePageDetail] = useState<PageDetail | null>(null)
  const [titleFocusSignal, setTitleFocusSignal] = useState<{ pageId: string; seq: number } | null>(null)
  const titleFocusSeqRef = useRef(0)
  const creatingPageRef = useRef(false)
  const groupsRef = useRef<Group[]>(groups)
  groupsRef.current = groups
  const pagesRef = useRef<Page[]>(pages)
  pagesRef.current = pages
  const activePageIdRef = useRef<string | null>(activePageId)
  activePageIdRef.current = activePageId
  const activePageDetailRef = useRef<PageDetail | null>(activePageDetail)
  activePageDetailRef.current = activePageDetail
  const pageRequestSeqRef = useRef(0)
  const workspaceRequestSeqRef = useRef(0)
  const navigationSeqRef = useRef(0)
  const bootstrapGenerationRef = useRef(0)
  const [loadingPage, setLoadingPage] = useState(false)
  const [savingState, setSavingState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [saveErrorMessage, setSaveErrorMessage] = useState<string | null>(null)
  const saveErrorMessageRef = useRef<string | null>(null)
  saveErrorMessageRef.current = saveErrorMessage
  const [conflictVersion, setConflictVersion] = useState<number | null>(null)
  const conflictVersionRef = useRef<number | null>(null)
  conflictVersionRef.current = conflictVersion
  const [titleResetSeq, setTitleResetSeq] = useState(0)
  const [rescuedDraft, setRescuedDraft] = useState<RescuedDraft | null>(null)
  const [savingRescuedDraft, setSavingRescuedDraft] = useState(false)
  const flushPendingTitleRef = useRef<(() => Promise<boolean>) | null>(null)
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280
  )

  // Layout state (pure DOM skeleton, persisted across restarts)
  const initialLayout = useMemo(loadPersistedLayout, [])
  const [sidebarOpen, setSidebarOpen] = useState(initialLayout.sidebarOpen)
  const [sidebarWidth, setSidebarWidth] = useState(initialLayout.sidebarWidth)
  const [isResizingSidebar, setIsResizingSidebar] = useState(false)
  const [tocOpen, setTocOpen] = useState(initialLayout.tocOpen)
  const [tocItems, setTocItems] = useState<TocItem[]>([])
  const [activeTocBlockId, setActiveTocBlockId] = useState<string | null>(null)

  // Browser-like navigation history
  const [history, setHistory] = useState<string[]>([])
  const [historyIndex, setHistoryIndex] = useState(-1)
  const historyRef = useRef({ history: [] as string[], index: -1 })
  historyRef.current = { history, index: historyIndex }

  // Config & Theme
  const [config, setConfig] = useState<AppConfig>(DEFAULT_APP_CONFIG)
  const [configLoaded, setConfigLoaded] = useState(false)
  const [systemDark, setSystemDark] = useState<boolean>(resolveSystemDark)

  // Floating overlays & dialogs
  const [searchOpen, setSearchOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('appearance')
  const [snapshotsOpen, setSnapshotsOpen] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const [transferOpen, setTransferOpen] = useState(false)
  const [transferInitialTab, setTransferInitialTab] = useState<'export' | 'import'>('export')

  // Auto-update state
  const [appInfo, setAppInfo] = useState<AppInfo>(DEFAULT_APP_INFO)
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null)
  const [updateChecking, setUpdateChecking] = useState(false)
  const [updateInstalling, setUpdateInstalling] = useState(false)
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressEvent | null>(null)
  const [updateCheckedManually, setUpdateCheckedManually] = useState(false)

  // In-page search (pierces collapsed blocks)
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusSignal, setFindFocusSignal] = useState(0)
  const [findQuery, setFindQuery] = useState('')
  const [findMatches, setFindMatches] = useState<PageFindMatch[]>([])
  const [findIndex, setFindIndex] = useState(0)
  const findIndexRef = useRef(0)
  findIndexRef.current = findIndex
  const activeFindKeyRef = useRef<{ blockId: string; matchIndexInBlock: number } | null>(null)
  const lastFindQueryKeyRef = useRef('')
  const [findLoading, setFindLoading] = useState(false)
  const [findRevision, setFindRevision] = useState(0)
  const findRevisionRef = useRef(0)
  const findOpenRef = useRef(findOpen)
  findOpenRef.current = findOpen

  // Fallback toasts when Liquid Glass is disabled
  const [fallbackToasts, setFallbackToasts] = useState<FallbackToastItem[]>([])

  const editorRef = useRef<NoteEditorHandle | null>(null)
  const mainScrollRef = useRef<HTMLElement | null>(null)
  const pendingScrollBlockRef = useRef<{ blockId: string; ancestorBlockIds?: string[] } | null>(null)
  const pendingScrollTimerRef = useRef<number | null>(null)
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  const configSaveTimerRef = useRef<number | null>(null)
  const configRevisionRef = useRef(0)
  const pendingConfigPatchRef = useRef<{ patch: ConfigPatch; revision: number } | null>(null)
  const configWriteChainRef = useRef<Promise<boolean>>(Promise.resolve(true))
  const configRef = useRef(config)
  configRef.current = config
  const configLoadedRef = useRef(configLoaded)
  configLoadedRef.current = configLoaded
  const preBootConfigPatchRef = useRef<ConfigPatch>({})
  const closingRef = useRef(false)
  const metaRequestSeqRef = useRef<Record<string, Record<string, number>>>({})

  const resolvedTheme: 'light' | 'dark' = useMemo(() => {
    if (config.appearance.theme === 'dark') return 'dark'
    if (config.appearance.theme === 'light') return 'light'
    return systemDark ? 'dark' : 'light'
  }, [config.appearance.theme, systemDark])

  const glassEnabled = config.appearance.liquid_glass_enabled
  const glassEnabledRef = useRef(glassEnabled)
  glassEnabledRef.current = glassEnabled

  const notify = useCallback((message: string, variant: NotifyVariant = 'info') => {
    if (glassEnabledRef.current) {
      if (variant === 'success') toast.success(message)
      else if (variant === 'error') toast.error(message)
      else if (variant === 'warning') toast.warning(message)
      else toast.info(message)
      return
    }
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    setFallbackToasts((prev) => [...prev.slice(-3), { id, message, variant }])
    window.setTimeout(() => {
      setFallbackToasts((prev) => prev.filter((t) => t.id !== id))
    }, 3200)
  }, [])

  // Persist sidebar & right TOC collapse state across reloads/restarts
  useEffect(() => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(
          LAYOUT_STORAGE_KEY,
          JSON.stringify({ sidebarOpen, sidebarWidth, tocOpen })
        )
      }
    } catch {
      // ignore storage errors
    }
  }, [sidebarOpen, sidebarWidth, tocOpen])

  // Listen to OS dark mode changes & responsive viewport width
  useEffect(() => {
    if (typeof window === 'undefined') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches)
    const onResize = () => setViewportWidth(window.innerWidth)
    mq.addEventListener('change', onChange)
    window.addEventListener('resize', onResize)
    return () => {
      mq.removeEventListener('change', onChange)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  // Dispose shared WebGL2 Liquid Glass engines & global observers whenever disabled
  useEffect(() => {
    if (!configLoaded || glassEnabled) return
    let alive = true
    const raf = requestAnimationFrame(() => {
      if (!alive) return
      disposeGlassEngine()
      disposeGlassRuntime()
      disposeGlassGather()
    })
    return () => {
      alive = false
      cancelAnimationFrame(raf)
    }
  }, [configLoaded, glassEnabled])

  useEffect(() => {
    return () => {
      if (pendingScrollTimerRef.current !== null) {
        window.clearTimeout(pendingScrollTimerRef.current)
      }
      resizeCleanupRef.current?.()
    }
  }, [])

  // Sync theme, glass toggle, reduced motion & CSS variables onto document root
  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('dark', resolvedTheme === 'dark')
    root.classList.toggle('nb-reduced-motion', config.appearance.reduced_motion)
    root.dataset.nbGlass = config.appearance.liquid_glass_enabled ? 'on' : 'off'
    setGlassTempo(config.appearance.reduced_motion ? 'quick' : 'default')

    const lineHeight =
      config.appearance.line_height_density === 'compact'
        ? '1.52'
        : config.appearance.line_height_density === 'relaxed'
          ? '1.92'
          : '1.72'
    const paragraphGap =
      config.appearance.line_height_density === 'compact'
        ? '0.4rem'
        : config.appearance.line_height_density === 'relaxed'
          ? '0.95rem'
          : '0.65rem'

    const bodyFont =
      config.appearance.font_family === 'system-ui'
        ? 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", sans-serif'
        : `"${config.appearance.font_family}", system-ui, -apple-system, "Microsoft YaHei UI", sans-serif`
    const codeFont = `"${config.appearance.code_font_family}", "JetBrains Mono", Consolas, monospace`

    root.style.setProperty('--nb-font-body', bodyFont)
    root.style.setProperty('--nb-font-code', codeFont)
    root.style.setProperty('--nb-font-size', `${config.appearance.font_size}px`)
    root.style.setProperty('--nb-code-font-size', `${config.appearance.code_font_size}px`)
    root.style.setProperty(
      '--nb-code-line-height',
      `${Math.round(config.appearance.code_font_size * 1.62)}px`
    )
    root.style.setProperty('--nb-line-height', lineHeight)
    root.style.setProperty('--nb-paragraph-gap', paragraphGap)
    root.style.setProperty('--nb-math-scale', String(config.appearance.math_scale))
    root.style.setProperty('--nb-content-max-width', `${config.appearance.content_max_width}px`)
    root.style.setProperty('--nb-caret-width', `${config.editor.smooth_caret_width}px`)
    root.style.setProperty('--nb-caret-speed', String(config.editor.smooth_caret_speed))

    // Apply per-block-type default highlight & container colors from Settings -> 重点颜色
    const bc = config.block_colors ?? DEFAULT_APP_CONFIG.block_colors
    const setOrClearVar = (name: string, val: string | null) => {
      if (val) root.style.setProperty(name, val)
      else root.style.removeProperty(name)
    }

    const quoteVars = resolveBlockBgVars(bc.quote_bg, resolvedTheme)
    setOrClearVar('--nb-default-quote-bg', quoteVars?.bg ?? null)
    setOrClearVar('--nb-default-quote-box-border', quoteVars?.border ?? null)
    setOrClearVar('--nb-default-quote-bar', resolveReadableAccentHex(bc.quote_border, resolvedTheme))

    const calloutVars = resolveBlockBgVars(bc.callout_bg, resolvedTheme)
    setOrClearVar('--nb-default-callout-bg', calloutVars?.bg ?? null)
    setOrClearVar('--nb-default-callout-border', calloutVars?.border ?? null)

    const codeVars = resolveBlockBgVars(bc.code_bg, resolvedTheme)
    setOrClearVar('--nb-default-code-bg', codeVars?.bg ?? null)
    setOrClearVar('--nb-default-code-border', codeVars?.border ?? null)
    root.dataset.nbCodeBgCustom = codeVars ? 'on' : 'off'

    const mathVars = resolveBlockBgVars(bc.math_bg, resolvedTheme)
    setOrClearVar('--nb-default-math-bg', mathVars?.bg ?? null)
    setOrClearVar('--nb-default-math-border', mathVars?.border ?? null)
    root.dataset.nbMathBgCustom = mathVars ? 'on' : 'off'

    setOrClearVar(
      '--nb-inline-code-color',
      resolveReadableAccentHex(bc.inline_code_color, resolvedTheme)
    )

    const hlHex = normalizeHexColor(bc.highlight_bg)
    setOrClearVar(
      '--nb-highlight-bg',
      hlHex ? hexToHighlightRgba(hlHex, resolvedTheme === 'dark' ? 0.3 : 0.36) : null
    )
  }, [config, resolvedTheme])

  // Sync native OS window title bar theme immediately once config is loaded & on every theme switch
  useEffect(() => {
    if (!configLoaded) return
    void notebookApi.setWindowTheme(config.appearance.theme)
  }, [configLoaded, config.appearance.theme])
  const loadWorkspaceTree = useCallback(async () => {
    const requestId = ++workspaceRequestSeqRef.current
    const [tree, trash] = await Promise.all([
      notebookApi.getWorkspaceTree(),
      notebookApi.listTrash().catch(() => []),
    ])
    if (requestId === workspaceRequestSeqRef.current) {
      setGroups(tree.groups)
      setPages(tree.pages)
      setTrashCount(trash.length)
    }
    return tree
  }, [])

  const flushBlocksOnly = useCallback(async (): Promise<boolean> => {
    const editor = editorRef.current
    if (!editor) return true
    try {
      return await editor.flushSave()
    } catch (err) {
      notify(`保存当前页面失败：${String(err)}`, 'error')
      return false
    }
  }, [notify])

  const flushCurrentEditor = useCallback(
    async (options?: { skipTitle?: boolean }): Promise<boolean> => {
      if (!options?.skipTitle && flushPendingTitleRef.current) {
        try {
          const titleOk = await flushPendingTitleRef.current()
          if (!titleOk) return false
        } catch (err) {
          notify(`保存页面标题失败：${String(err)}`, 'error')
          return false
        }
      }
      return flushBlocksOnly()
    },
    [flushBlocksOnly, notify]
  )

  const applyPageDetail = useCallback((detail: PageDetail) => {
    if (pendingScrollTimerRef.current !== null) {
      window.clearTimeout(pendingScrollTimerRef.current)
      pendingScrollTimerRef.current = null
    }
    const prevId = activePageIdRef.current
    activePageIdRef.current = detail.page.id
    activePageDetailRef.current = detail
    setActivePageId(detail.page.id)
    setActivePageDetail(detail)
    setPages((prev) => prev.map((p) => (p.id === detail.page.id ? detail.page : p)))
    setSavingState('idle')
    saveErrorMessageRef.current = null
    setSaveErrorMessage(null)
    if (prevId !== detail.page.id) {
      conflictVersionRef.current = null
      setConflictVersion(null)
    }
    setLoadingPage(false)
    if (pendingScrollBlockRef.current) {
      const { blockId: targetId, ancestorBlockIds } = pendingScrollBlockRef.current
      const pageId = detail.page.id
      pendingScrollBlockRef.current = null
      pendingScrollTimerRef.current = window.setTimeout(() => {
        pendingScrollTimerRef.current = null
        void (async () => {
          if (activePageIdRef.current !== pageId) return
          await editorRef.current?.expandPathToBlock(targetId, ancestorBlockIds)
          if (activePageIdRef.current !== pageId) return
          await editorRef.current?.scrollToBlock(targetId, { highlight: true })
        })()
      }, 80)
    }
  }, [])

  // Direct loads (bootstrap / hot reload) validate a monotonically increasing request id so a
  // slow response can never replace a newer navigation or a newer external refresh.
  const loadPage = useCallback(
    async (pageId: string): Promise<PageDetail | null> => {
      const requestId = ++pageRequestSeqRef.current
      setLoadingPage(true)
      try {
        const detail = await notebookApi.getPage(pageId, true)
        if (requestId !== pageRequestSeqRef.current) return null
        applyPageDetail(detail)
        return detail
      } catch (err) {
        if (requestId !== pageRequestSeqRef.current) return null
        setLoadingPage(false)
        notify(`加载页面失败：${String(err)}`, 'error')
        return null
      }
    },
    [applyPageDetail, notify]
  )

  const commitHistory = useCallback((nextHistory: string[], nextIndex: number) => {
    const normalized =
      nextHistory.length === 0 || nextIndex < 0
        ? -1
        : Math.max(0, Math.min(nextHistory.length - 1, nextIndex))
    historyRef.current = { history: nextHistory, index: normalized }
    setHistory(nextHistory)
    setHistoryIndex(normalized)
  }, [])

  // Transactional page switch: stay on the current page until the old editor is flushed and the
  // target detail is available. State refs and React state are committed together.
  const openPageTransactional = useCallback(
    async (
      pageId: string,
      options?: { skipFlushCurrent?: boolean; quiet?: boolean }
    ): Promise<'ok' | 'stale' | 'save-error' | 'load-error'> => {
      const navigationToken = ++navigationSeqRef.current
      const requestId = ++pageRequestSeqRef.current
      setLoadingPage(false)
      const isCurrentRequest = () =>
        navigationToken === navigationSeqRef.current && requestId === pageRequestSeqRef.current

      if (
        pageId === activePageIdRef.current &&
        activePageDetailRef.current?.page.id === pageId
      ) {
        return 'ok'
      }

      if (!options?.skipFlushCurrent) {
        const flushed = await flushCurrentEditor()
        if (!isCurrentRequest()) return 'stale'
        if (!flushed) {
          if (!options?.quiet) {
            notify('当前页面保存失败，已保留在当前页面，请先处理保存问题后再切换', 'error')
          }
          return 'save-error'
        }
      }
      if (!isCurrentRequest()) return 'stale'

      setLoadingPage(true)
      let detail: PageDetail
      try {
        detail = await notebookApi.getPage(pageId, true)
      } catch (err) {
        if (!isCurrentRequest()) return 'stale'
        setLoadingPage(false)
        if (!options?.quiet) notify(`加载页面失败：${String(err)}`, 'error')
        return 'load-error'
      }
      if (!isCurrentRequest()) return 'stale'
      if (detail.page.id !== pageId) {
        setLoadingPage(false)
        if (!options?.quiet) notify('加载页面失败：返回的页面标识不匹配', 'error')
        return 'load-error'
      }

      // Edits made while the local page fetch was pending must also land before we swap editors.
      if (!options?.skipFlushCurrent) {
        const flushedAgain = await flushCurrentEditor()
        if (!isCurrentRequest()) return 'stale'
        if (!flushedAgain) {
          setLoadingPage(false)
          if (!options?.quiet) {
            notify('当前页面保存失败，已保留在当前页面，请先处理保存问题后再切换', 'error')
          }
          return 'save-error'
        }
      }
      if (!isCurrentRequest()) return 'stale'

      setFindOpen(false)
      setFindQuery('')
      setFindMatches([])
      setFindLoading(false)
      setTocItems([])
      setActiveTocBlockId(null)
      applyPageDetail(detail)
      return 'ok'
    },
    [applyPageDetail, flushCurrentEditor, notify]
  )

  const navigateToPage = useCallback(
    async (
      pageId: string,
      options?: { pushHistory?: boolean; blockId?: string | null; ancestorBlockIds?: string[] }
    ): Promise<boolean> => {
      const pushHistory = options?.pushHistory ?? true
      if (
        pageId === activePageIdRef.current &&
        activePageDetailRef.current?.page.id === pageId
      ) {
        navigationSeqRef.current += 1
        pageRequestSeqRef.current += 1
        setLoadingPage(false)
        if (options?.blockId) {
          await editorRef.current?.expandPathToBlock(options.blockId, options.ancestorBlockIds)
          await editorRef.current?.scrollToBlock(options.blockId, { highlight: true })
        }
        return true
      }

      pendingScrollBlockRef.current = options?.blockId
        ? { blockId: options.blockId, ancestorBlockIds: options.ancestorBlockIds }
        : null
      const status = await openPageTransactional(pageId)
      if (status !== 'ok') {
        if (status !== 'stale') pendingScrollBlockRef.current = null
        return false
      }
      if (pushHistory) {
        const { history: curHist, index: curIdx } = historyRef.current
        const nextHist = [...curHist.slice(0, curIdx + 1), pageId].slice(-60)
        commitHistory(nextHist, nextHist.length - 1)
      }
      return true
    },
    [commitHistory, openPageTransactional]
  )

  const handleReloadFromDisk = useCallback(async () => {
    const pageId = activePageIdRef.current
    if (!pageId) return
    try {
      const detail = await notebookApi.getPage(pageId, true)
      if (activePageIdRef.current !== pageId) return
      editorRef.current?.reloadFromDisk(detail.blocks, detail.page.version)
      setConflictVersion(null)
      conflictVersionRef.current = null
      setSaveErrorMessage(null)
      setTitleResetSeq((n) => n + 1)
      applyPageDetail(detail)
      notify('已放弃冲突修改并重载磁盘最新版本', 'info')
    } catch (err) {
      notify(`重载磁盘版本失败：${String(err)}`, 'error')
    }
  }, [applyPageDetail, notify])

  const handleForceOverwrite = useCallback(async () => {
    const pageId = activePageIdRef.current
    if (!pageId || !editorRef.current) return
    try {
      const latest = await notebookApi.getPage(pageId, false)
      if (activePageIdRef.current !== pageId || !editorRef.current) return
      const ok = await editorRef.current.forceOverwrite(latest.page.version)
      if (ok) {
        setConflictVersion(null)
        conflictVersionRef.current = null
        setSaveErrorMessage(null)
        if (flushPendingTitleRef.current) {
          await flushPendingTitleRef.current().catch(() => false)
        }
        notify('已使用本地编辑强制覆盖磁盘版本', 'success')
      }
    } catch (err) {
      notify(`强制覆盖保存失败：${String(err)}`, 'error')
    }
  }, [notify])

  // ==========================================================================
  // Debounced, serialized incremental config persistence (awaitable before close / update)
  // ==========================================================================
  const flushConfigSave = useCallback(async (): Promise<boolean> => {
    while (true) {
      if (configSaveTimerRef.current !== null) {
        window.clearTimeout(configSaveTimerRef.current)
        configSaveTimerRef.current = null
      }
      const pending = pendingConfigPatchRef.current
      if (pending) {
        pendingConfigPatchRef.current = null
        if (!isConfigPatchEmpty(pending.patch)) {
          const nextWrite = configWriteChainRef.current.then(async () => {
            try {
              const fresh = await notebookApi.patchConfig(
                pending.patch as Record<string, unknown>
              )
              const merged = pendingConfigPatchRef.current
                ? applyConfigPatch(fresh, pendingConfigPatchRef.current.patch)
                : fresh
              configRef.current = merged
              setConfig(merged)
              return true
            } catch (err) {
              pendingConfigPatchRef.current = pendingConfigPatchRef.current
                ? {
                    patch: mergeConfigPatch(pending.patch, pendingConfigPatchRef.current.patch),
                    revision: pendingConfigPatchRef.current.revision,
                  }
                : pending
              notify(`保存配置失败：${String(err)}`, 'error')
              return false
            }
          })
          configWriteChainRef.current = nextWrite
        }
      }
      const ok = await configWriteChainRef.current
      if (!ok) return false
      if (!pendingConfigPatchRef.current) return true
    }
  }, [notify])

  const openSettingsAt = useCallback(
    (tab: SettingsTab = 'appearance') => {
      setSettingsInitialTab(tab)
      setSettingsOpen(true)
      void (async () => {
        try {
          await flushConfigSave()
          const fresh = await notebookApi.reloadConfig()
          const merged = pendingConfigPatchRef.current
            ? applyConfigPatch(fresh, pendingConfigPatchRef.current.patch)
            : fresh
          configRef.current = merged
          setConfig(merged)
        } catch {
          // keep current in-memory config if reload fails
        }
      })()
    },
    [flushConfigSave]
  )

  const openTransferAt = useCallback((tab: 'export' | 'import' = 'export') => {
    setTransferInitialTab(tab)
    setTransferOpen(true)
  }, [])

  const notifyUpdateAvailable = useCallback(
    (latestVersion: string) => {
      if (glassEnabled) {
        toast.info({
          title: `发现新版本 v${latestVersion}`,
          description: '点击前往设置查看更新日志并一键升级',
          duration: 8000,
          action: {
            label: '查看更新',
            onAction: () => openSettingsAt('shortcuts'),
          },
        })
        return
      }
      const id = `upd-${Date.now()}`
      setFallbackToasts((prev) => [
        ...prev.slice(-3),
        {
          id,
          message: `发现新版本 v${latestVersion}`,
          variant: 'info',
          actionLabel: '查看更新',
          onAction: () => {
            setFallbackToasts((curr) => curr.filter((t) => t.id !== id))
            openSettingsAt('shortcuts')
          },
        },
      ])
      window.setTimeout(() => {
        setFallbackToasts((prev) => prev.filter((t) => t.id !== id))
      }, 8000)
    },
    [glassEnabled, openSettingsAt]
  )

  const handleCheckForUpdates = useCallback(async () => {
    setUpdateChecking(true)
    try {
      const res = await notebookApi.checkForUpdates()
      setUpdateInfo(res)
      setUpdateCheckedManually(true)
      if (res.error) {
        notify(`检查更新失败：${res.error}`, 'error')
        throw new Error(res.error)
      }
      if (res.available && res.latest_version) {
        notify(`发现新版本 v${res.latest_version}`, 'info')
      }
    } finally {
      setUpdateChecking(false)
    }
  }, [notify])

  const handleChangeConfig = useCallback(
    (next: AppConfig) => {
      const delta = diffAppConfig(configRef.current, next)
      if (isConfigPatchEmpty(delta)) return
      const revision = ++configRevisionRef.current
      if (!configLoadedRef.current) {
        preBootConfigPatchRef.current = mergeConfigPatch(preBootConfigPatchRef.current, delta)
      }
      configRef.current = next
      setConfig(next)
      pendingConfigPatchRef.current = pendingConfigPatchRef.current
        ? {
            patch: mergeConfigPatch(pendingConfigPatchRef.current.patch, delta),
            revision,
          }
        : { patch: delta, revision }
      if (configSaveTimerRef.current !== null) {
        window.clearTimeout(configSaveTimerRef.current)
      }
      configSaveTimerRef.current = window.setTimeout(() => {
        configSaveTimerRef.current = null
        if (revision !== configRevisionRef.current) return
        void flushConfigSave()
      }, 220)
    },
    [flushConfigSave]
  )

  const handleResetConfig = useCallback(async () => {
    const revision = ++configRevisionRef.current
    if (configSaveTimerRef.current !== null) {
      window.clearTimeout(configSaveTimerRef.current)
      configSaveTimerRef.current = null
    }
    // Drop debounced pre-reset updates; an already in-flight update stays ahead of reset in the
    // serialized write chain so it can never land after the reset response.
    pendingConfigPatchRef.current = null
    preBootConfigPatchRef.current = {}
    const resetTask = configWriteChainRef.current.then(async () => {
      try {
        const fresh = await notebookApi.resetConfig()
        if (revision === configRevisionRef.current) {
          configRef.current = fresh
          setConfig(fresh)
        }
        return true
      } catch (err) {
        if (revision === configRevisionRef.current) {
          notify(`恢复默认设置失败：${String(err)}`, 'error')
        }
        return false
      }
    })
    configWriteChainRef.current = resetTask
    const ok = await resetTask
    if (ok && revision === configRevisionRef.current) {
      notify('已恢复默认设置', 'success')
    }
    if (!ok) throw new Error('恢复默认设置失败')
  }, [notify])

  const handleInstallUpdate = useCallback(async () => {
    if (updateInstalling) return
    setUpdateInstalling(true)
    setUpdateProgress({ downloaded: 0, total: null, stage: 'downloading', message: '正在保存当前笔记并下载更新…' })
    let downloadedReady = false
    try {
      // Phase 1: Flush editor and config before downloading the update package.
      const flushed = await flushCurrentEditor()
      if (!flushed) {
        throw new Error('当前页面保存失败，已取消安装更新')
      }
      const configSaved = await flushConfigSave()
      if (!configSaved) {
        throw new Error('配置保存失败，已取消安装更新')
      }

      const downloaded = await notebookApi.downloadUpdate()
      downloadedReady = Boolean(downloaded)

      // Phase 2: Re-flush editor and config before closing DB and restarting into the update.
      setUpdateProgress({
        downloaded: downloaded?.size_bytes ?? 0,
        total: downloaded?.size_bytes ?? null,
        stage: 'installing',
        message: '下载完成，正在最终保存笔记与配置…',
      })
      const flushedAfter = await flushCurrentEditor()
      const configSavedAfter = flushedAfter ? await flushConfigSave() : false
      if (!flushedAfter || !configSavedAfter) {
        await notebookApi.cancelDownloadedUpdate()
        downloadedReady = false
        throw new Error(
          !flushedAfter
            ? '更新下载完成后最终保存页面失败，已安全中止安装'
            : '更新下载完成后最终保存配置失败，已安全中止安装'
        )
      }

      await notebookApi.applyDownloadedUpdate()
      if (!isTauriEnv()) {
        setUpdateInstalling(false)
      }
    } catch (err) {
      if (downloadedReady) {
        await notebookApi.cancelDownloadedUpdate()
      }
      setUpdateInstalling(false)
      const msg = err instanceof Error ? err.message : String(err)
      setUpdateProgress({ downloaded: 0, total: null, stage: 'error', message: msg })
      notify(msg.startsWith('安装更新失败') ? msg : `安装更新失败：${msg}`, 'error')
      throw err
    }
  }, [updateInstalling, notify, flushCurrentEditor, flushConfigSave])

  // Initial bootstrap: StrictMode-safe via request generation (a bad ref guard used to swallow
  // the second setup and leave the app permanently uninitialised in development).
  useEffect(() => {
    let alive = true
    const generation = ++bootstrapGenerationRef.current
    const isCurrent = () => alive && generation === bootstrapGenerationRef.current
    void (async () => {
      try {
        const [cfg, info, tree, trash] = await Promise.all([
          notebookApi.getConfig().catch(() => DEFAULT_APP_CONFIG),
          notebookApi.getAppInfo().catch(() => DEFAULT_APP_INFO),
          notebookApi.getWorkspaceTree(),
          notebookApi.listTrash().catch(() => []),
        ])
        if (!isCurrent()) return
        if (configRevisionRef.current === 0) {
          configRef.current = cfg
          setConfig(cfg)
        } else {
          const patch = preBootConfigPatchRef.current
          preBootConfigPatchRef.current = {}
          const merged = applyConfigPatch(cfg, patch)
          configRef.current = merged
          setConfig(merged)
          if (!isConfigPatchEmpty(patch)) {
            const rev = ++configRevisionRef.current
            pendingConfigPatchRef.current = pendingConfigPatchRef.current
              ? {
                  patch: mergeConfigPatch(patch, pendingConfigPatchRef.current.patch),
                  revision: rev,
                }
              : { patch, revision: rev }
            void flushConfigSave()
          }
        }
        configLoadedRef.current = true
        setConfigLoaded(true)
        setAppInfo(info)
        setGroups(tree.groups)
        setPages(tree.pages)
        setTrashCount(trash.length)
        const firstPage = tree.pages[0]
        if (firstPage && !activePageIdRef.current) {
          const detail = await loadPage(firstPage.id)
          if (!isCurrent()) return
          if (detail && activePageIdRef.current === detail.page.id && historyRef.current.history.length === 0) {
            commitHistory([detail.page.id], 0)
          }
        }
      } catch (err) {
        if (isCurrent()) notify(`初始化失败：${String(err)}`, 'error')
      }
    })()
    return () => {
      alive = false
      if (bootstrapGenerationRef.current === generation) {
        bootstrapGenerationRef.current += 1
      }
    }
  }, [loadPage, commitHistory, notify])

  // Subscribe to updater download/install progress events (`nb://update-progress`)
  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | null = null
    void notebookApi
      .subscribeUpdateProgress((ev) => {
        if (cancelled) return
        setUpdateProgress(ev)
        if (ev.stage === 'error') {
          setUpdateInstalling(false)
        }
      })
      .then((fn) => {
        if (cancelled) fn()
        else unlisten = fn
      })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  // Non-blocking silent update check 4 seconds after mount
  const notifyUpdateRef = useRef(notifyUpdateAvailable)
  notifyUpdateRef.current = notifyUpdateAvailable
  useEffect(() => {
    let cancelled = false
    const timer = window.setTimeout(() => {
      void notebookApi
        .checkForUpdates()
        .then((res) => {
          if (cancelled) return
          if (res.available && res.latest_version) {
            setUpdateInfo(res)
            notifyUpdateRef.current(res.latest_version)
          }
        })
        .catch(() => {
          // Silent on offline / network / missing release
        })
    }, 4000)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [])

  // Subscribe to external CLI / DB changes (`nb://db-changed`) for live hot-reload
  const recoverAfterDeletionRef = useRef<
    (
      deletedIds: Set<string>,
      previousPages: Page[],
      previousHistory: HistorySnapshot,
      remainingPages: Page[]
    ) => Promise<void>
  >(async () => {})

  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | null = null
    void notebookApi
      .subscribeDbChanged(async (payload) => {
        if (cancelled || !config.advanced.hot_reload_enabled || closingRef.current) return
        const previousPages = pagesRef.current
        const previousHistory = { ...historyRef.current }
        const tree = await loadWorkspaceTree()
        if (cancelled) return
        const targetPageId = activePageIdRef.current
        if (targetPageId && !tree.pages.some((p) => p.id === targetPageId)) {
          const currentDetail = activePageDetailRef.current
          const liveTitleEl =
            typeof document !== 'undefined'
              ? document.querySelector<HTMLInputElement>('input[aria-label="页面标题"]')
              : null
          const liveTitle = liveTitleEl?.value.trim() || currentDetail?.page.name || '未命名页面'
          const titleDirty =
            Boolean(currentDetail && liveTitleEl) &&
            (liveTitleEl!.value.trim() || '未命名页面') !== currentDetail!.page.name
          const hasUnsaved = Boolean(
            editorRef.current?.isDirty?.() ||
              conflictVersionRef.current !== null ||
              saveErrorMessageRef.current !== null ||
              titleDirty
          )
          let rescued = false
          if (hasUnsaved && currentDetail && currentDetail.page.id === targetPageId) {
            let rescuedBlocks: Block[] = currentDetail.blocks
            try {
              const snap = editorRef.current?.snapshotBlocks()
              if (snap && snap.length > 0) rescuedBlocks = snap
            } catch {
              // fallback to last known blocks
            }
            setRescuedDraft({
              title: liveTitle,
              icon: currentDetail.page.icon,
              fullWidth: currentDetail.page.full_width,
              groupId: currentDetail.page.group_id,
              blocks: rescuedBlocks,
              deletedAt: Date.now(),
            })
            rescued = true
          }
          await recoverAfterDeletionRef.current(
            new Set([targetPageId]),
            previousPages,
            previousHistory,
            tree.pages
          )
          if (!cancelled) {
            notify(
              rescued
                ? '当前页面已在外部删除，已保留未保存草稿，可在顶部另存为新页面'
                : '当前页面已在外部删除，已自动切换',
              'warning'
            )
          }
          return
        }
        if (
          targetPageId &&
          activePageDetailRef.current?.page.id === targetPageId &&
          (!payload.page_ids ||
            payload.page_ids.length === 0 ||
            payload.page_ids.includes(targetPageId))
        ) {
          // Flush local edits first. If the external writer already bumped this page, the optimistic
          // lock rejects the local save and we keep local content instead of syncing external over it.
          const saved = await flushCurrentEditor()
          if (cancelled) return
          if (!saved) {
            if (activePageIdRef.current === targetPageId) {
              notify('检测到外部更新，但当前页面保存失败或存在版本冲突，已暂缓热刷新并保留本地编辑', 'warning')
            }
            return
          }
          if (cancelled || activePageIdRef.current !== targetPageId) return
          const detail = await loadPage(targetPageId)
          if (!cancelled && detail) {
            findRevisionRef.current += 1
            setFindRevision(findRevisionRef.current)
            notify('检测到外部 CLI 更新，已热刷新当前页面', 'info')
          }
        }
      })
      .then((fn) => {
        if (cancelled) {
          fn()
        } else {
          unlisten = fn
        }
      })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [config.advanced.hot_reload_enabled, loadWorkspaceTree, flushCurrentEditor, loadPage, notify])

  const canGoBack = historyIndex > 0
  const canGoForward = historyIndex >= 0 && historyIndex < history.length - 1

  // History travel skips entries whose pages were deleted/missing and commits the index only
  // after the target actually opened. A save failure keeps both page and history position.
  const travelHistory = useCallback(
    async (direction: -1 | 1): Promise<void> => {
      const { history: curHist, index: curIdx } = historyRef.current
      let cursor = curIdx + direction
      const invalidIndices = new Set<number>()
      while (cursor >= 0 && cursor < curHist.length) {
        const target = curHist[cursor]
        if (!target || target === activePageIdRef.current) {
          cursor += direction
          continue
        }
        pendingScrollBlockRef.current = null
        const status = await openPageTransactional(target, { quiet: true })
        if (status === 'stale') return
        if (status === 'save-error') return
        if (status === 'ok') {
          if (invalidIndices.size > 0) {
            const newHist = curHist.filter((_, i) => !invalidIndices.has(i))
            let removedBefore = 0
            invalidIndices.forEach((i) => {
              if (i < cursor) removedBefore += 1
            })
            commitHistory(newHist, cursor - removedBefore)
          } else {
            historyRef.current = { ...historyRef.current, index: cursor }
            setHistoryIndex(cursor)
          }
          return
        }
        invalidIndices.add(cursor)
        cursor += direction
      }
      if (invalidIndices.size > 0) {
        const newHist = curHist.filter((_, i) => !invalidIndices.has(i))
        let removedBeforeCur = 0
        invalidIndices.forEach((i) => {
          if (i < curIdx) removedBeforeCur += 1
        })
        let nextIndex = curIdx - removedBeforeCur
        if (curIdx >= 0 && curIdx < curHist.length && curHist[curIdx] === activePageIdRef.current) {
          if (newHist[nextIndex] !== activePageIdRef.current) {
            nextIndex = newHist.indexOf(activePageIdRef.current)
          }
        } else {
          nextIndex = activePageIdRef.current ? newHist.indexOf(activePageIdRef.current) : -1
        }
        commitHistory(newHist, nextIndex)
        notify('历史记录中的页面已不存在，已跳过失效记录', 'warning')
      }
    },
    [commitHistory, notify, openPageTransactional]
  )

  const goBack = useCallback(() => {
    void travelHistory(-1)
  }, [travelHistory])

  const goForward = useCallback(() => {
    void travelHistory(1)
  }, [travelHistory])

  const openPageFind = useCallback(async () => {
    const saved = await flushCurrentEditor()
    if (!saved) {
      notify('当前编辑保存失败，无法打开页内查找，请先处理保存问题', 'error')
      return
    }
    setFindOpen(true)
    setFindFocusSignal((n) => n + 1)
  }, [flushCurrentEditor, notify])

  // Global keyboard shortcuts & mouse side buttons (Back=3 / Forward=4)
  useEffect(() => {
    const isRecordingTarget = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return false
      return Boolean(
        target.closest(
          'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'
        )
      )
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      // Other modals own their keyboard handling; never navigate/toggle underneath them.
      if (settingsOpen || snapshotsOpen || trashOpen || transferOpen) return

      // Reserved save shortcut always takes precedence over customizable actions.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if (!searchOpen) {
          void flushCurrentEditor()
        }
        return
      }

      if (matchesShortcut(e, config.shortcuts.global_search)) {
        e.preventDefault()
        setSearchOpen((v) => !v)
        return
      }
      if (searchOpen) return

      const hasGlobalModifier =
        e.ctrlKey || e.metaKey || e.altKey || /^F([1-9]|1[0-9]|2[0-4])$/.test(e.key)
      if (isRecordingTarget(e.target) && !hasGlobalModifier) return

      if (matchesShortcut(e, config.shortcuts.page_find)) {
        e.preventDefault()
        void openPageFind()
        return
      }
      if (matchesShortcut(e, config.shortcuts.nav_back)) {
        e.preventDefault()
        goBack()
        return
      }
      if (matchesShortcut(e, config.shortcuts.nav_forward)) {
        e.preventDefault()
        goForward()
        return
      }
      if (matchesShortcut(e, config.shortcuts.toggle_sidebar)) {
        e.preventDefault()
        setSidebarOpen((v) => !v)
        return
      }
      if (matchesShortcut(e, config.shortcuts.toggle_toc)) {
        e.preventDefault()
        setTocOpen((v) => !v)
        return
      }
      if (matchesShortcut(e, config.shortcuts.toggle_all_folds)) {
        e.preventDefault()
        if (editorRef.current?.hasCollapsedFolds()) {
          editorRef.current.expandAll()
        } else {
          editorRef.current?.collapseAll()
        }
      }
    }

    const onMouseUp = (e: MouseEvent) => {
      if (settingsOpen || searchOpen || snapshotsOpen || trashOpen || transferOpen) return
      if (e.button === 3) {
        e.preventDefault()
        goBack()
      } else if (e.button === 4) {
        e.preventDefault()
        goForward()
      }
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mouseup', onMouseUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mouseup', onMouseUp)
    }
  }, [
    config.shortcuts,
    settingsOpen,
    searchOpen,
    snapshotsOpen,
    trashOpen,
    transferOpen,
    goBack,
    goForward,
    openPageFind,
    flushCurrentEditor,
  ])

  // Clear TOC immediately whenever no page is open (e.g. after deleting last page/group)
  useEffect(() => {
    if (!activePageDetail) {
      setTocItems([])
      setActiveTocBlockId(null)
    }
  }, [activePageDetail])

  // Lightweight TOC scroll spy on center reading container
  useEffect(() => {
    const scroller = mainScrollRef.current
    if (!scroller || tocItems.length === 0) return
    let rafId = 0
    const updateActiveHeading = () => {
      rafId = 0
      const topLine = scroller.getBoundingClientRect().top + 110
      let currentId: string | null = tocItems[0]?.blockId ?? null
      for (const item of tocItems) {
        const el = scroller.querySelector<HTMLElement>(`[data-block-id="${item.blockId}"]`)
        if (!el) continue
        if (el.getBoundingClientRect().top <= topLine) {
          currentId = item.blockId
        }
      }
      setActiveTocBlockId(currentId)
    }
    const onScroll = () => {
      if (!rafId) rafId = requestAnimationFrame(updateActiveHeading)
    }
    updateActiveHeading()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [tocItems, activePageId])

  const handleEditorSaved = useCallback((pageId: string, _version: number) => {
    if (findOpenRef.current && pageId === activePageIdRef.current) {
      findRevisionRef.current += 1
      setFindRevision(findRevisionRef.current)
    }
  }, [])

  // In-page search piercing collapsed blocks. Every open/query re-check flushes the editor first;
  // a successful save advances the revision and aborts the stale run so the refreshed text is searched.
  useEffect(() => {
    if (!findOpen || !activePageId) return
    const q = findQuery.trim()
    if (!q) {
      lastFindQueryKeyRef.current = ''
      activeFindKeyRef.current = null
      setFindMatches([])
      setFindIndex(0)
      setFindLoading(false)
      editorRef.current?.setFindHighlight('', null)
      return
    }
    let alive = true
    const pageId = activePageId
    const queryKey = `${pageId}::${q}`
    const isSameSearch = lastFindQueryKeyRef.current === queryKey
    const revisionAtStart = findRevisionRef.current
    setFindLoading(true)
    const timer = window.setTimeout(async () => {
      try {
        const saved = await flushCurrentEditor()
        if (!alive) return
        if (!saved) {
          if (findRevisionRef.current === revisionAtStart) setFindLoading(false)
          return
        }
        if (findRevisionRef.current !== revisionAtStart || activePageIdRef.current !== pageId) return
        const matches = await notebookApi.searchInPage(pageId, q)
        if (!alive || findRevisionRef.current !== revisionAtStart || activePageIdRef.current !== pageId) {
          return
        }
        lastFindQueryKeyRef.current = queryKey
        setFindMatches(matches)
        let targetIdx = 0
        if (isSameSearch && matches.length > 0) {
          const prevKey = activeFindKeyRef.current
          const preserved = prevKey
            ? matches.findIndex(
                (m) =>
                  m.block_id === prevKey.blockId &&
                  m.match_index_in_block === prevKey.matchIndexInBlock
              )
            : -1
          targetIdx =
            preserved >= 0 ? preserved : Math.min(findIndexRef.current, matches.length - 1)
        }
        setFindIndex(targetIdx)
        const target = matches[targetIdx] ?? null
        activeFindKeyRef.current = target
          ? { blockId: target.block_id, matchIndexInBlock: target.match_index_in_block }
          : null
        editorRef.current?.setFindHighlight(q, target)
        if (target && !isSameSearch) {
          await editorRef.current?.expandPathToBlock(target.block_id, target.ancestor_block_ids)
          if (!alive || findRevisionRef.current !== revisionAtStart) return
          await editorRef.current?.scrollToBlock(target.block_id, {
            highlight: true,
            query: q,
            matchIndexInBlock: target.match_index_in_block,
          })
        }
      } catch (err) {
        if (alive && findRevisionRef.current === revisionAtStart) {
          notify(`页内查找失败：${String(err)}`, 'error')
        }
      } finally {
        if (alive && findRevisionRef.current === revisionAtStart) setFindLoading(false)
      }
    }, 120)

    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [findOpen, findQuery, activePageId, findRevision, flushCurrentEditor, notify])

  const jumpToFindIndex = useCallback(
    async (nextIdx: number) => {
      if (findMatches.length === 0) return
      const wrapped = ((nextIdx % findMatches.length) + findMatches.length) % findMatches.length
      setFindIndex(wrapped)
      const match = findMatches[wrapped]
      activeFindKeyRef.current = {
        blockId: match.block_id,
        matchIndexInBlock: match.match_index_in_block,
      }
      editorRef.current?.setFindHighlight(findQuery.trim(), match)
      await editorRef.current?.expandPathToBlock(match.block_id, match.ancestor_block_ids)
      await editorRef.current?.scrollToBlock(match.block_id, {
        highlight: true,
        query: findQuery.trim(),
        matchIndexInBlock: match.match_index_in_block,
      })
    },
    [findMatches, findQuery]
  )

  const handleCloseFind = useCallback(() => {
    lastFindQueryKeyRef.current = ''
    activeFindKeyRef.current = null
    setFindOpen(false)
    setFindQuery('')
    setFindMatches([])
    setFindLoading(false)
    editorRef.current?.setFindHighlight('', null)
  }, [])

  const cancelNativeClose = useCallback(async () => {
    try {
      await notebookApi.cancelClose()
    } catch (err) {
      notify(`取消关闭状态失败：${String(err)}`, 'error')
    }
  }, [notify])

  // Native CloseRequested arrives as `nb://close-requested`. The window stays alive until both
  // the current editor and pending config are durably saved; failures cancel the host watchdog.
  const handleCloseRequested = useCallback(async () => {
    if (closingRef.current) return
    closingRef.current = true
    try {
      const editorSaved = await flushCurrentEditor()
      const configSaved = editorSaved ? await flushConfigSave() : false
      if (!editorSaved || !configSaved || conflictVersionRef.current !== null) {
        await cancelNativeClose()
        const reason =
          conflictVersionRef.current !== null
            ? '当前页面存在外部版本冲突，未保存更改可能丢失。'
            : !editorSaved
              ? '当前页面保存失败，仍有未保存更改。'
              : '配置保存失败。'
        const forceClose =
          typeof window !== 'undefined' &&
          window.confirm(
            `${reason}\n\n点击“确定”将放弃未保存修改并强制关闭窗口；\n点击“取消”将留在当前窗口继续处理。`
          )
        if (forceClose) {
          await notebookApi.confirmClose()
          return
        }
        notify('已保持窗口打开，请先处理保存或冲突后再关闭', 'warning')
        return
      }
      await notebookApi.confirmClose()
    } catch (err) {
      await cancelNativeClose()
      notify(`关闭前保存失败，窗口保持打开：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      closingRef.current = false
    }
  }, [cancelNativeClose, flushConfigSave, flushCurrentEditor, notify])

  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | null = null
    void notebookApi
      .subscribeCloseRequested(() => {
        if (cancelled) return
        void handleCloseRequested()
      })
      .then((fn) => {
        if (cancelled) fn()
        else unlisten = fn
      })
      .catch((err) => {
        if (!cancelled) notify(`无法监听窗口关闭请求：${String(err)}`, 'error')
      })
    return () => {
      cancelled = true
      unlisten?.()
      unlisten = null
    }
  }, [handleCloseRequested, notify])

  const startSidebarResize = (e: React.MouseEvent) => {
    e.preventDefault()
    resizeCleanupRef.current?.()
    const startX = e.clientX
    const startW = sidebarWidth
    setIsResizingSidebar(true)
    const onMove = (ev: MouseEvent) => {
      const maxForViewport = Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, viewportWidth - 360))
      const next = Math.min(maxForViewport, Math.max(MIN_SIDEBAR_WIDTH, startW + (ev.clientX - startX)))
      setSidebarWidth(next)
    }
    const cleanup = () => {
      setIsResizingSidebar(false)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', cleanup)
      window.removeEventListener('blur', cleanup)
      resizeCleanupRef.current = null
    }
    resizeCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', cleanup)
    window.addEventListener('blur', cleanup)
  }

  const nextMetaRequest = (pageId: string, field: string): number => {
    const byField = metaRequestSeqRef.current[pageId] ?? (metaRequestSeqRef.current[pageId] = {})
    const next = (byField[field] ?? 0) + 1
    byField[field] = next
    return next
  }
  const isLatestMetaRequest = (pageId: string, field: string, requestId: number): boolean =>
    metaRequestSeqRef.current[pageId]?.[field] === requestId

  const applyPagePatch = useCallback(
    (pageId: string, patch: Partial<Page>, breadcrumbs?: PageBreadcrumb[]) => {
      const mergePage = (page: Page): Page => {
        const next = { ...page, ...patch }
        next.version = Math.max(page.version, patch.version ?? page.version)
        next.updated_at = Math.max(page.updated_at, patch.updated_at ?? page.updated_at)
        return next
      }
      setPages((prev) => prev.map((p) => (p.id === pageId ? mergePage(p) : p)))
      const isCurrentActive =
        activePageIdRef.current === pageId && activePageDetailRef.current?.page.id === pageId
      const inBreadcrumbs = Boolean(
        activePageDetailRef.current?.breadcrumbs?.some((b) => b.id === pageId)
      )
      if (!isCurrentActive && !inBreadcrumbs) {
        return
      }
      const computeNextDetail = (prev: PageDetail | null): PageDetail | null => {
        if (!prev) return prev
        const patchIsActive = prev.page.id === pageId
        const nextPage = patchIsActive ? mergePage(prev.page) : prev.page
        let nextBreadcrumbs = breadcrumbs && patchIsActive ? breadcrumbs : prev.breadcrumbs
        if (!breadcrumbs || !patchIsActive) {
          const nextName = patch.name
          const nextIcon = patch.icon
          if (nextName !== undefined || nextIcon !== undefined) {
            nextBreadcrumbs = nextBreadcrumbs.map((b) => {
              if (b.id !== pageId) return b
              return {
                ...b,
                ...(nextName !== undefined ? { name: nextName } : {}),
                ...(nextIcon !== undefined ? { icon: nextIcon } : {}),
              }
            })
          }
        }
        return { ...prev, page: nextPage, breadcrumbs: nextBreadcrumbs }
      }
      activePageDetailRef.current = computeNextDetail(activePageDetailRef.current)
      setActivePageDetail(computeNextDetail)
    },
    []
  )

  const clearActivePageState = useCallback(() => {
    if (pendingScrollTimerRef.current !== null) {
      window.clearTimeout(pendingScrollTimerRef.current)
      pendingScrollTimerRef.current = null
    }
    navigationSeqRef.current += 1
    pageRequestSeqRef.current += 1
    pendingScrollBlockRef.current = null
    activePageIdRef.current = null
    activePageDetailRef.current = null
    setActivePageId(null)
    setActivePageDetail(null)
    setTocItems([])
    setActiveTocBlockId(null)
    setFindOpen(false)
    setFindQuery('')
    setFindMatches([])
    setFindLoading(false)
    setSavingState('idle')
    saveErrorMessageRef.current = null
    setSaveErrorMessage(null)
    conflictVersionRef.current = null
    setConflictVersion(null)
    setLoadingPage(false)
  }, [])

  const recoverAfterWorkspaceDeletion = useCallback(
    async (
      deletedIds: Set<string>,
      previousPages: Page[],
      previousHistory: HistorySnapshot,
      remainingPages: Page[]
    ) => {
      const oldActiveId = activePageIdRef.current ?? activePageDetailRef.current?.page.id ?? null
      const deleted = new Set(deletedIds)
      if (oldActiveId && !remainingPages.some((p) => p.id === oldActiveId)) {
        deleted.add(oldActiveId)
      }
      const activeDeleted = Boolean(oldActiveId && deleted.has(oldActiveId))
      if (!activeDeleted) {
        const nextHistory = historyAfterDeletion(
          previousHistory.history,
          previousHistory.index,
          deleted,
          oldActiveId,
          false,
          null,
          true
        )
        commitHistory(nextHistory.history, nextHistory.index)
        return
      }
      const choice = chooseFallbackAfterDeletion(
        remainingPages,
        deleted,
        oldActiveId,
        previousPages,
        previousHistory
      )
      const nextHistory = historyAfterDeletion(
        previousHistory.history,
        previousHistory.index,
        deleted,
        oldActiveId,
        true,
        choice.id,
        choice.preferBackward
      )
      clearActivePageState()
      commitHistory(nextHistory.history, nextHistory.index)
      if (!choice.id) {
        commitHistory([], -1)
        return
      }
      const status = await openPageTransactional(choice.id, {
        skipFlushCurrent: true,
        quiet: true,
      })
      if (status === 'load-error') {
        commitHistory(nextHistory.history, -1)
        notify('切换备用页面失败，请从侧栏重新选择页面', 'error')
      }
    },
    [clearActivePageState, commitHistory, notify, openPageTransactional]
  )
  recoverAfterDeletionRef.current = recoverAfterWorkspaceDeletion

  // Workspace CRUD handlers
  const handleCreateGroup = async (name: string) => {
    try {
      await notebookApi.createGroup(name)
      await loadWorkspaceTree()
      notify(`已新建分组「${name}」`, 'success')
    } catch (err) {
      notify(`新建分组失败：${String(err)}`, 'error')
    }
  }

  const handleRenameGroup = async (id: string, name: string) => {
    try {
      await notebookApi.updateGroup({ id, name })
      await loadWorkspaceTree()
    } catch (err) {
      notify(`重命名分组失败：${String(err)}`, 'error')
    }
  }

  const handleToggleGroupCollapse = async (id: string, collapsed: boolean) => {
    setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, collapsed } : g)))
    try {
      await notebookApi.updateGroup({ id, collapsed })
    } catch (err) {
      setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, collapsed: !collapsed } : g)))
      notify(`更新分组折叠状态失败：${String(err)}`, 'error')
    }
  }

  const handleDeleteGroup = async (id: string) => {
    try {
      const previousPages = pagesRef.current
      const previousHistory = { ...historyRef.current }
      await notebookApi.deleteGroup(id)
      const tree = await loadWorkspaceTree()
      const remainingIds = new Set(tree.pages.map((p) => p.id))
      const deletedIds = new Set(
        previousPages.filter((p) => !remainingIds.has(p.id)).map((p) => p.id)
      )
      await recoverAfterWorkspaceDeletion(deletedIds, previousPages, previousHistory, tree.pages)
      notify(`分组已移入回收站（${configRef.current.advanced.trash_retention_days} 天内可恢复）`, 'info')
    } catch (err) {
      notify(`删除分组失败：${String(err)}`, 'error')
    }
  }

  const handleCreatePage = async (
    groupId: string,
    parentId: string | null = null,
    title = '未命名页面',
    options?: { navigate?: boolean }
  ): Promise<Page> => {
    if (creatingPageRef.current) {
      throw new Error('页面创建中，请稍候')
    }

    const shouldNavigate = options?.navigate !== false
    creatingPageRef.current = true
    try {
      if (shouldNavigate) {
        const flushed = await flushCurrentEditor()
        if (!flushed) {
          throw new Error('当前页面存在未保存修改，已取消新建页面')
        }
      }

      const wantBlankDefault = shouldNavigate && isUnnamedPageTitle(title)
      if (wantBlankDefault) {
        const candidates = pagesRef.current.filter(
          (p) =>
            p.deleted_at === null &&
            p.group_id === groupId &&
            p.parent_id === parentId &&
            isUnnamedPageTitle(p.name)
        )

        // Check active page first if it is among candidates so unsaved live edits are respected
        const currentDetail = activePageDetailRef.current
        const ordered = currentDetail
          ? [
              ...candidates.filter((c) => c.id === currentDetail.page.id),
              ...candidates.filter((c) => c.id !== currentDetail.page.id),
            ]
          : candidates

        for (const candidate of ordered) {
          let blank = false
          if (currentDetail && currentDetail.page.id === candidate.id) {
            const liveTitleEl =
              typeof document !== 'undefined'
                ? document.querySelector<HTMLInputElement>('input[aria-label="页面标题"]')
                : null
            const liveTitleOk = liveTitleEl ? isUnnamedPageTitle(liveTitleEl.value) : true
            blank = liveTitleOk && areBlocksBlank(currentDetail.blocks) && isLiveEditorBlank()
          } else {
            try {
              const detail = await notebookApi.getPage(candidate.id)
              blank = isUnnamedPageTitle(detail.page.name) && areBlocksBlank(detail.blocks)
            } catch {
              blank = false
            }
          }

          if (blank) {
            if (activePageDetailRef.current?.page.id !== candidate.id) {
              await navigateToPage(candidate.id)
            }
            setTitleFocusSignal({ pageId: candidate.id, seq: ++titleFocusSeqRef.current })
            notify('当前已有空白页面，已为你定位', 'info')
            return candidate
          }
        }
      }

      const created = await notebookApi.createPage({
        name: title,
        group_id: groupId,
        parent_id: parentId,
        full_width: configRef.current.appearance.default_full_width,
      })
      await loadWorkspaceTree()
      if (shouldNavigate) {
        const navigated = await navigateToPage(created.id)
        if (navigated) {
          setTitleFocusSignal({ pageId: created.id, seq: ++titleFocusSeqRef.current })
        }
      }
      return created
    } finally {
      creatingPageRef.current = false
    }
  }

  const handleSaveRescuedDraft = useCallback(async () => {
    if (!rescuedDraft || savingRescuedDraft) return
    setSavingRescuedDraft(true)
    try {
      let targetGroupId = groupsRef.current.some((g) => g.id === rescuedDraft.groupId)
        ? rescuedDraft.groupId
        : (groupsRef.current[0]?.id ?? null)
      if (!targetGroupId) {
        const createdGroup = await notebookApi.createGroup('恢复草稿')
        targetGroupId = createdGroup.id
      }
      const baseTitle = rescuedDraft.title.trim() || '未命名页面'
      const created = await notebookApi.createPage({
        name: `${baseTitle}（恢复草稿）`,
        group_id: targetGroupId,
        parent_id: null,
        icon: rescuedDraft.icon,
        full_width: rescuedDraft.fullWidth,
      })
      const remappedBlocks = cloneBlocksForNewPage(rescuedDraft.blocks, created.id)
      if (remappedBlocks.length > 0) {
        await notebookApi.savePageBlocks({
          page_id: created.id,
          expected_version: created.version,
          blocks: remappedBlocks,
          source: 'manual',
        })
      }
      setRescuedDraft(null)
      await loadWorkspaceTree()
      await navigateToPage(created.id)
      notify(`已将未保存草稿另存为「${created.name}」`, 'success')
    } catch (err) {
      notify(`另存草稿失败：${String(err)}`, 'error')
    } finally {
      setSavingRescuedDraft(false)
    }
  }, [rescuedDraft, savingRescuedDraft, loadWorkspaceTree, navigateToPage, notify])

  const handleRenamePage = async (id: string, name: string): Promise<boolean> => {
    const trimmed = name.trim()
    if (!trimmed) return false
    if (id === activePageIdRef.current) {
      if (conflictVersionRef.current !== null) {
        notify('当前页面存在外部版本冲突，请先处理冲突后再重命名', 'warning')
        return false
      }
      const saved = await flushBlocksOnly()
      if (!saved || conflictVersionRef.current !== null) return false
    }
    const activeDetail =
      id === activePageDetailRef.current?.page.id ? activePageDetailRef.current : null
    const requestId = nextMetaRequest(id, 'name')
    try {
      const updated = await notebookApi.updatePage({
        id,
        name: trimmed,
        ...(activeDetail ? { expected_version: activeDetail.page.version } : {}),
      })
      if (updated.id !== id || !isLatestMetaRequest(id, 'name', requestId)) return false
      // Merge only this field; newer responses for other fields must not be overwritten.
      applyPagePatch(id, {
        name: updated.name,
        version: updated.version,
        updated_at: updated.updated_at,
      })
      return true
    } catch (err) {
      if (isLatestMetaRequest(id, 'name', requestId)) {
        if (isVersionConflictError(err)) {
          if (id === activePageIdRef.current) {
            const ver = activePageDetailRef.current?.page.version ?? 0
            conflictVersionRef.current = ver
            setConflictVersion(ver)
          }
          notify('重命名失败：页面已被外部修改（版本冲突），请先重载或覆盖保存', 'error')
        } else {
          notify(`重命名页面失败：${String(err)}`, 'error')
        }
      }
      return false
    }
  }

  const handleChangePageIcon = async (icon: string | null) => {
    const target = activePageDetailRef.current
    if (!target) return
    if (conflictVersionRef.current !== null) {
      notify('当前页面存在外部版本冲突，请先处理冲突后再修改图标', 'warning')
      return
    }
    const saved = await flushBlocksOnly()
    if (!saved || conflictVersionRef.current !== null) return
    const latestDetail = activePageDetailRef.current
    if (!latestDetail || latestDetail.page.id !== target.page.id) return
    const pageId = latestDetail.page.id
    const requestId = nextMetaRequest(pageId, 'icon')
    try {
      const updated = await notebookApi.updatePage({
        id: pageId,
        icon,
        expected_version: latestDetail.page.version,
      })
      if (updated.id !== pageId || !isLatestMetaRequest(pageId, 'icon', requestId)) return
      applyPagePatch(pageId, {
        icon: updated.icon,
        version: updated.version,
        updated_at: updated.updated_at,
      })
    } catch (err) {
      if (isLatestMetaRequest(pageId, 'icon', requestId)) {
        if (isVersionConflictError(err)) {
          if (pageId === activePageIdRef.current) {
            const ver = activePageDetailRef.current?.page.version ?? 0
            conflictVersionRef.current = ver
            setConflictVersion(ver)
          }
          notify('更新页面图标失败：页面已被外部修改（版本冲突），请先重载或覆盖保存', 'error')
        } else {
          notify(`更新页面图标失败：${String(err)}`, 'error')
        }
      }
    }
  }

  const handleToggleFullWidth = async () => {
    const target = activePageDetailRef.current
    if (!target) return
    if (conflictVersionRef.current !== null) {
      notify('当前页面存在外部版本冲突，请先处理冲突后再切换宽幅', 'warning')
      return
    }
    const saved = await flushBlocksOnly()
    if (!saved || conflictVersionRef.current !== null) return
    const latestDetail = activePageDetailRef.current
    if (!latestDetail || latestDetail.page.id !== target.page.id) return
    const pageId = latestDetail.page.id
    const next = !latestDetail.page.full_width
    const requestId = nextMetaRequest(pageId, 'full_width')
    try {
      const updated = await notebookApi.updatePage({
        id: pageId,
        full_width: next,
        expected_version: latestDetail.page.version,
      })
      if (updated.id !== pageId || !isLatestMetaRequest(pageId, 'full_width', requestId)) return
      applyPagePatch(pageId, {
        full_width: updated.full_width,
        version: updated.version,
        updated_at: updated.updated_at,
      })
    } catch (err) {
      if (isLatestMetaRequest(pageId, 'full_width', requestId)) {
        if (isVersionConflictError(err)) {
          if (pageId === activePageIdRef.current) {
            const ver = activePageDetailRef.current?.page.version ?? 0
            conflictVersionRef.current = ver
            setConflictVersion(ver)
          }
          notify('切换页面宽幅失败：页面已被外部修改（版本冲突），请先重载或覆盖保存', 'error')
        } else {
          notify(`切换页面宽幅失败：${String(err)}`, 'error')
        }
      }
    }
  }

  const handleDeletePage = async (id: string) => {
    try {
      const previousPages = pagesRef.current
      const previousHistory = { ...historyRef.current }
      await notebookApi.deletePage(id)
      const tree = await loadWorkspaceTree()
      const remainingIds = new Set(tree.pages.map((p) => p.id))
      const deletedIds = new Set<string>([id])
      for (const page of previousPages) {
        if (!remainingIds.has(page.id)) deletedIds.add(page.id)
      }
      await recoverAfterWorkspaceDeletion(deletedIds, previousPages, previousHistory, tree.pages)
      notify(`页面已移入回收站（${configRef.current.advanced.trash_retention_days} 天内可恢复）`, 'info')
    } catch (err) {
      notify(`删除页面失败：${String(err)}`, 'error')
    }
  }

  const handleMovePage = async (params: {
    id: string
    target_group_id: string
    target_parent_id: string | null
    target_sort_order: number
  }) => {
    if (params.id === activePageDetailRef.current?.page.id) {
      if (conflictVersionRef.current !== null) {
        notify('当前页面存在外部版本冲突，请先处理冲突后再移动页面', 'warning')
        return
      }
      const flushed = await flushBlocksOnly()
      if (!flushed || conflictVersionRef.current !== null) {
        notify(
          conflictVersionRef.current !== null
            ? '当前页面存在外部版本冲突，请先处理冲突后再移动页面'
            : '当前页面保存失败，已取消移动页面',
          conflictVersionRef.current !== null ? 'warning' : 'error'
        )
        return
      }
    }
    const requestId = nextMetaRequest(params.id, 'move')
    try {
      await notebookApi.movePage(params)
      await loadWorkspaceTree()
      if (!isLatestMetaRequest(params.id, 'move', requestId)) return
      const activeId = activePageIdRef.current
      if (!activeId) return
      if (conflictVersionRef.current !== null) return
      // Refresh breadcrumbs if the active page or one of its ancestors moved. Only metadata and
      // breadcrumbs are merged; the live editor `blocks` reference is never replaced here.
      const detail = await notebookApi.getPage(activeId, true)
      if (!isLatestMetaRequest(params.id, 'move', requestId)) return
      if (activePageIdRef.current !== activeId || activePageDetailRef.current?.page.id !== activeId) {
        return
      }
      if (conflictVersionRef.current !== null) return
      applyPagePatch(
        activeId,
        {
          group_id: detail.page.group_id,
          parent_id: detail.page.parent_id,
          sort_order: detail.page.sort_order,
          version: detail.page.version,
          updated_at: detail.page.updated_at,
        },
        detail.breadcrumbs
      )
    } catch (err) {
      if (isLatestMetaRequest(params.id, 'move', requestId)) {
        notify(`移动页面失败：${String(err)}`, 'error')
      }
    }
  }

  // Editor callbacks
  const handleSaveBlocks = useCallback(
    async (pageId: string, blocks: Block[], expectedVersion: number) => {
      if (!pageId) throw new Error('No page identity')
      if (activePageIdRef.current === pageId) setSavingState('saving')
      try {
        const res = await notebookApi.savePageBlocks({
          page_id: pageId,
          expected_version: expectedVersion,
          blocks,
          source: 'manual',
        })
        if (res.page_id !== pageId) throw new Error('保存返回的页面标识不匹配')
        // Only patch the page that acknowledged this save. Never clobber a newer external
        // version with a late/stale acknowledgement, and keep `blocks` identity untouched so
        // NoteEditor can distinguish metadata/ack bumps from external content replacements.
        if (
          activePageDetailRef.current &&
          activePageDetailRef.current.page.id === pageId &&
          res.version >= activePageDetailRef.current.page.version
        ) {
          activePageDetailRef.current = {
            ...activePageDetailRef.current,
            page: {
              ...activePageDetailRef.current.page,
              version: res.version,
              updated_at: Math.max(activePageDetailRef.current.page.updated_at, res.updated_at),
            },
          }
        }
        setActivePageDetail((prev) => {
          if (!prev || prev.page.id !== pageId) return prev
          if (res.version < prev.page.version) return prev
          return {
            ...prev,
            page: {
              ...prev.page,
              version: res.version,
              updated_at: Math.max(prev.page.updated_at, res.updated_at),
            },
          }
        })
        setPages((prev) =>
          prev.map((p) => {
            if (p.id !== pageId) return p
            if (res.version < p.version) return p
            return { ...p, version: res.version, updated_at: Math.max(p.updated_at, res.updated_at) }
          })
        )
        if (activePageIdRef.current === pageId) {
          setSavingState('idle')
          setSaveErrorMessage(null)
        }
        return res
      } catch (err) {
        if (activePageIdRef.current === pageId) setSavingState('error')
        throw err
      }
    },
    []
  )
  const handleLoadChildBlocks = useCallback(
    async (parentBlockId: string, options?: { recursiveAll?: boolean }) => {
      const pageId = activePageIdRef.current
      if (!pageId) return []
      return notebookApi.getChildBlocks(pageId, parentBlockId, Boolean(options?.recursiveAll))
    },
    []
  )

  const handleUploadAsset = useCallback(
    async (file: File) => notebookApi.uploadAsset(file),
    []
  )

  const handleGenerateHtmlTemplate = useCallback(
    async (req: HtmlTemplateRequest) =>
      notebookApi.generateHtmlTemplate({ ...req, theme: resolvedTheme }),
    [resolvedTheme]
  )

  const handleCreateSubpageFromEditor = useCallback(
    async (title?: string) => {
      const currentDetail = activePageDetailRef.current
      const groupId = currentDetail?.page.group_id ?? groupsRef.current[0]?.id
      if (!groupId) throw new Error('No available group')
      return handleCreatePage(
        groupId,
        currentDetail?.page.id ?? null,
        title || '未命名子页面',
        { navigate: false }
      )
    },
    []
  )

  const handleSelectTocHeading = useCallback(async (item: TocItem) => {
    setActiveTocBlockId(item.blockId)
    await editorRef.current?.expandPathToBlock(item.blockId, item.ancestorIds)
    await editorRef.current?.scrollToBlock(item.blockId, { highlight: true })
  }, [])

  const activeGroup = useMemo(() => {
    if (!activePageDetail) return null
    return groups.find((g) => g.id === activePageDetail.page.group_id) ?? null
  }, [groups, activePageDetail])

  const activeBreadcrumbs: PageBreadcrumb[] = useMemo(() => {
    if (!activePageDetail) return []
    if (activePageDetail.breadcrumbs?.length) return activePageDetail.breadcrumbs
    return [
      {
        id: activePageDetail.page.id,
        name: activePageDetail.page.name,
        icon: activePageDetail.page.icon,
      },
    ]
  }, [activePageDetail])

  const activeFindMatch =
    findIndex >= 0 && findIndex < findMatches.length ? findMatches[findIndex] : null

  const handleMainCanvasClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (!activePageDetail || loadingPage) return
      if (e.button !== 0 || e.defaultPrevented) return

      const sel = window.getSelection()
      if (sel && !sel.isCollapsed) return

      const target = e.target instanceof Element ? e.target : null
      if (!target) return

      if (
        target.closest(
          'button, a, input, textarea, select, [role="button"], [role="menu"], [role="menuitem"], [role="dialog"], [data-glass-host], [data-glass-popup], [data-icon-picker-popover], [data-page-title-banner]'
        )
      ) {
        return
      }

      const mainEl = mainScrollRef.current
      if (!mainEl) return
      // Ignore clicks on the vertical scrollbar track
      if (target === mainEl && e.clientX > mainEl.getBoundingClientRect().left + mainEl.clientWidth) {
        return
      }

      const pm = mainEl.querySelector<HTMLElement>('.nb-prosemirror')
      if (!pm) return

      const lastBlock = pm.lastElementChild as HTMLElement | null
      const lastBottom = lastBlock
        ? lastBlock.getBoundingClientRect().bottom
        : pm.getBoundingClientRect().top
      const isBelowLastBlock = e.clientY > lastBottom + 2

      if (target.closest('.nb-prosemirror') && !isBelowLastBlock) {
        return
      }
      if (
        target.closest('[data-block-id], .nb-block-gutter, .nb-gutter-rail') &&
        !isBelowLastBlock
      ) {
        return
      }

      const titleEl = mainEl.querySelector<HTMLElement>('[data-page-title-banner]')
      const titleBottom = titleEl ? titleEl.getBoundingClientRect().bottom : 0
      if (!isBelowLastBlock && (lastBlock || e.clientY <= titleBottom)) {
        return
      }

      editorRef.current?.focusOrAppendTrailingParagraph()
    },
    [activePageDetail, loadingPage]
  )

  const effectiveSidebarWidth = viewportWidth < 1160 ? Math.min(sidebarWidth, 224) : sidebarWidth
  const effectiveTocWidth = viewportWidth < 1160 ? 200 : 256

  return (
    <div
      className={cn(
        'flex h-full w-full overflow-hidden bg-[var(--nb-bg)] text-[var(--nb-text)]',
        isResizingSidebar && 'select-none [&_iframe]:pointer-events-none'
      )}
    >
      {/* Column 1: Left Pure DOM Sidebar (smooth collapsible & mirrored with TocSidebar) */}
      <Sidebar
        open={sidebarOpen}
        width={effectiveSidebarWidth}
        isResizing={isResizingSidebar}
        reducedMotion={config.appearance.reduced_motion}
        glassEnabled={glassEnabled}
        groups={groups}
        pages={pages}
        activePageId={activePageId}
        trashCount={trashCount}
        searchShortcutLabel={formatShortcutDisplay(config.shortcuts.global_search)}
        onSelectPage={(id) => void navigateToPage(id)}
        onCreateGroup={handleCreateGroup}
        onRenameGroup={handleRenameGroup}
        onToggleGroupCollapse={handleToggleGroupCollapse}
        onDeleteGroup={handleDeleteGroup}
        onCreatePage={async (groupId, parentId) => {
          await handleCreatePage(groupId, parentId ?? null)
        }}
        onRenamePage={handleRenamePage}
        onDeletePage={handleDeletePage}
        onMovePage={handleMovePage}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenTrash={() => setTrashOpen(true)}
        onOpenTransfer={() => openTransferAt('export')}
        onOpenSettings={() => openSettingsAt('appearance')}
        onOpenUpdate={() => openSettingsAt('shortcuts')}
        availableUpdateVersion={updateInfo?.available ? updateInfo.latest_version : null}
        onCollapseSidebar={() => setSidebarOpen(false)}
      />
      {sidebarOpen && (
        <div
          role="separator"
          aria-orientation="vertical"
          onMouseDown={startSidebarResize}
          className="w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-[var(--nb-accent)]/40"
        />
      )}

      {/* Column 2: Center Header + Pure DOM Reading/Editing Canvas */}
      <div className="relative flex min-w-0 flex-1 flex-col bg-[var(--nb-bg)]">
        <PageHeader
          page={activePageDetail?.page ?? null}
          group={activeGroup}
          breadcrumbs={activeBreadcrumbs}
          glassEnabled={glassEnabled}
          sidebarOpen={sidebarOpen}
          tocOpen={tocOpen}
          tocShortcutLabel={formatShortcutDisplay(config.shortcuts.toggle_toc)}
          findShortcutLabel={formatShortcutDisplay(config.shortcuts.page_find)}
          navBackShortcutLabel={formatShortcutDisplay(config.shortcuts.nav_back)}
          navForwardShortcutLabel={formatShortcutDisplay(config.shortcuts.nav_forward)}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          savingState={savingState}
          conflictVersion={conflictVersion}
          onReloadFromDisk={() => void handleReloadFromDisk()}
          onForceOverwrite={() => void handleForceOverwrite()}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          onToggleToc={() => setTocOpen((v) => !v)}
          onGoBack={goBack}
          onGoForward={goForward}
          onNavigatePage={(id) => void navigateToPage(id)}
          onToggleFullWidth={() => void handleToggleFullWidth()}
          onExpandAll={() => {
            editorRef.current?.expandAll()
          }}
          onCollapseAll={() => {
            editorRef.current?.collapseAll()
          }}
          onOpenPageFind={() => {
            void openPageFind()
          }}
          onOpenSnapshots={() => setSnapshotsOpen(true)}
          onOpenTransfer={() => openTransferAt('export')}
        />

        {/* Floating In-page Find Bar (Liquid Glass) */}
        <PageFindBar
          open={findOpen}
          focusSignal={findFocusSignal}
          glassEnabled={glassEnabled}
          query={findQuery}
          matches={findMatches}
          activeIndex={findIndex}
          loading={findLoading}
          onQueryChange={setFindQuery}
          onPrev={() => void jumpToFindIndex(findIndex - 1)}
          onNext={() => void jumpToFindIndex(findIndex + 1)}
          onClose={handleCloseFind}
        />

        {rescuedDraft && (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/12 px-4 py-2 text-xs text-amber-900 dark:text-amber-200"
          >
            <span className="min-w-0 flex-1 truncate font-medium">
              原页面「{rescuedDraft.title}」已在外部删除，已保留您的未保存草稿（{rescuedDraft.blocks.length} 个块）
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={savingRescuedDraft}
                onClick={() => void handleSaveRescuedDraft()}
                className="cursor-pointer rounded-full bg-amber-600 px-3 py-1 text-[11px] font-semibold text-white transition-[filter] hover:brightness-110 disabled:opacity-50"
              >
                {savingRescuedDraft ? '正在保存…' : '另存为新页面'}
              </button>
              <button
                type="button"
                disabled={savingRescuedDraft}
                onClick={() => setRescuedDraft(null)}
                className="cursor-pointer rounded-full border border-amber-600/30 bg-white/80 px-2.5 py-1 text-[11px] font-medium text-amber-900 hover:bg-white disabled:opacity-50 dark:bg-neutral-800 dark:text-amber-200 dark:hover:bg-neutral-700"
              >
                放弃草稿
              </button>
            </div>
          </div>
        )}

        {activePageDetail && saveErrorMessage && conflictVersion === null && (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-red-500/25 bg-red-500/10 px-4 py-2 text-xs text-[var(--nb-danger)]"
          >
            <span className="min-w-0 flex-1 truncate font-medium" title={saveErrorMessage}>
              保存失败：{saveErrorMessage}
            </span>
            <button
              type="button"
              onClick={() => void editorRef.current?.retrySave()}
              className="shrink-0 cursor-pointer rounded-full bg-red-600 px-3 py-1 text-[11px] font-semibold text-white transition-[filter] hover:brightness-110"
            >
              立即重试
            </button>
          </div>
        )}

        <main
          ref={mainScrollRef}
          onClick={handleMainCanvasClick}
          className={cn(
            'nb-scroll min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 sm:px-5 lg:px-8',
            Boolean(activePageDetail) && 'cursor-text'
          )}
        >
          {loadingPage && !activePageDetail ? (
            <div className="flex h-full items-center justify-center text-sm text-[var(--nb-muted)]">
              正在打开笔记…
            </div>
          ) : activePageDetail ? (
            <div
              className={cn(
                'mx-auto w-full min-w-0 transition-[max-width] duration-200',
                activePageDetail.page.full_width ? 'max-w-none pr-2' : ''
              )}
              style={
                activePageDetail.page.full_width
                  ? undefined
                  : { maxWidth: 'calc(var(--nb-content-max-width) + 68px)' }
              }
            >
              <div className="cursor-default">
                <PageTitleBanner
                  page={activePageDetail.page}
                  glassEnabled={glassEnabled}
                  titleFocusSignal={titleFocusSignal}
                  titleResetSeq={titleResetSeq}
                  onRename={(name) => handleRenamePage(activePageDetail.page.id, name)}
                  onChangeIcon={handleChangePageIcon}
                  onFocusEditor={() => editorRef.current?.focus('start')}
                  onRegisterFlushTitle={(fn) => {
                    flushPendingTitleRef.current = fn
                  }}
                />
              </div>

              <EditorHost
                ref={editorRef}
                key={activePageDetail.page.id}
                page={activePageDetail.page}
                blocks={activePageDetail.blocks}
                allPages={pages}
                config={config}
                resolvedTheme={resolvedTheme}
                findQuery={findOpen ? findQuery : ''}
                activeFindMatch={findOpen ? activeFindMatch : null}
                onSaveBlocks={handleSaveBlocks}
                onSaved={handleEditorSaved}
                onLoadChildBlocks={handleLoadChildBlocks}
                onUploadAsset={handleUploadAsset}
                onGenerateHtmlTemplate={handleGenerateHtmlTemplate}
                onNavigatePage={(id) => void navigateToPage(id)}
                onCreateSubpage={handleCreateSubpageFromEditor}
                onTocChange={setTocItems}
                onConflictChange={(inConflict) => {
                  const next = inConflict ? (activePageDetailRef.current?.page.version ?? 0) : null
                  conflictVersionRef.current = next
                  setConflictVersion(next)
                }}
                onSaveErrorChange={(msg) => {
                  saveErrorMessageRef.current = msg
                  setSaveErrorMessage(msg)
                }}
                onNotify={notify}
              />
            </div>
          ) : (
            <div className="nb-empty-ambient flex h-full flex-col items-center justify-center gap-4 text-center">
              <BrandMark size={48} className="shadow-md" />
              <div className="space-y-1">
                <p className="text-[15px] font-medium text-[var(--nb-text)]">当前尚无打开的页面</p>
                <p className="text-xs text-[var(--nb-muted)]">
                  纯本地单文件存储 · 支持 LaTeX 公式、多层折叠标题与自定义 HTML 挂载
                </p>
              </div>
              {groups[0] && (
                <AdaptiveGlassButton
                  glassEnabled={glassEnabled}
                  material="tinted"
                  size="md"
                  pull={true}
                  icon={<Plus className="size-4" />}
                  iconPosition="start"
                  onClick={() => void handleCreatePage(groups[0].id, null)}
                  className="bg-blue-600 text-white hover:brightness-105"
                >
                  新建笔记页面
                </AdaptiveGlassButton>
              )}
            </div>
          )}
        </main>
      </div>

      {/* Column 3: Right Pure DOM TOC Outline (collapsible & smoothly animated, mirrored with Sidebar) */}
      <TocSidebar
        open={tocOpen}
        width={effectiveTocWidth}
        glassEnabled={glassEnabled}
        reducedMotion={config.appearance.reduced_motion}
        shortcutLabel={formatShortcutDisplay(config.shortcuts.toggle_toc)}
        items={tocItems}
        activeBlockId={activeTocBlockId}
        onSelectHeading={(item) => void handleSelectTocHeading(item)}
        onCollapse={() => setTocOpen(false)}
      />

      {/* ==================================================================== */}
      {/* Liquid Glass Floating Overlays & Dialogs                             */}
      {/* ==================================================================== */}

      <GlobalSearchModal
        open={searchOpen}
        glassEnabled={glassEnabled}
        pages={pages}
        resolvedTheme={resolvedTheme}
        maxSnapshots={config.advanced.snapshot_max_per_page}
        retentionDays={config.advanced.trash_retention_days}
        beforeSearch={flushCurrentEditor}
        onClose={() => setSearchOpen(false)}
        onSelectHit={(pageId, blockId, ancestorBlockIds) => {
          void navigateToPage(pageId, { blockId, ancestorBlockIds })
        }}
        onQuickAction={(action) => {
          if (action === 'new_page' && groups[0]) {
            void handleCreatePage(activePageDetail?.page.group_id ?? groups[0].id, null)
          } else if (action === 'toggle_theme') {
            handleChangeConfig({
              ...config,
              appearance: {
                ...config.appearance,
                theme: resolvedTheme === 'dark' ? 'light' : 'dark',
              },
            })
          } else if (action === 'settings') {
            openSettingsAt('appearance')
          } else if (action === 'trash') {
            setTrashOpen(true)
          } else if (action === 'snapshots') {
            setSnapshotsOpen(true)
          }
        }}
      />

      <SettingsDialog
        open={settingsOpen}
        initialTab={settingsInitialTab}
        config={config}
        resolvedTheme={resolvedTheme}
        appInfo={appInfo}
        updateInfo={updateInfo}
        updateChecking={updateChecking}
        updateInstalling={updateInstalling}
        updateProgress={updateProgress}
        updateCheckedManually={updateCheckedManually}
        onOpenChange={setSettingsOpen}
        onChangeConfig={handleChangeConfig}
        onResetConfig={handleResetConfig}
        onCheckForUpdates={handleCheckForUpdates}
        onInstallUpdate={handleInstallUpdate}
      />

      <SnapshotsDialog
        open={snapshotsOpen}
        glassEnabled={glassEnabled}
        page={activePageDetail?.page ?? null}
        maxSnapshots={config.advanced.snapshot_max_per_page}
        onOpenChange={setSnapshotsOpen}
        beforeAction={flushCurrentEditor}
        onRestored={(detail) => {
          if (
            activePageIdRef.current === detail.page.id &&
            activePageDetailRef.current?.page.id === detail.page.id
          ) {
            activePageDetailRef.current = detail
            setActivePageDetail(detail)
            setSavingState('idle')
            setSaveErrorMessage(null)
            setConflictVersion(null)
            setTitleResetSeq((n) => n + 1)
            findRevisionRef.current += 1
            setFindRevision(findRevisionRef.current)
          }
          setPages((prev) => prev.map((p) => (p.id === detail.page.id ? detail.page : p)))
        }}
        onNotify={notify}
      />

      <TrashDialog
        open={trashOpen}
        glassEnabled={glassEnabled}
        retentionDays={config.advanced.trash_retention_days}
        onOpenChange={setTrashOpen}
        beforeAction={flushCurrentEditor}
        onChanged={async () => {
          await loadWorkspaceTree()
        }}
        onNotify={notify}
      />

      <TransferDialog
        open={transferOpen}
        initialTab={transferInitialTab}
        glassEnabled={glassEnabled}
        activePage={activePageDetail?.page ?? null}
        pages={pages}
        groups={groups}
        onOpenChange={setTransferOpen}
        beforeAction={flushCurrentEditor}
        onImported={async () => {
          await loadWorkspaceTree()
        }}
        onNotify={notify}
      />

      {/* Toast Notifications: Liquid Glass Toaster or pure CSS fallback */}
      {glassEnabled ? (
        <GlassToaster
          side="bottom"
          align="end"
          gather={!config.appearance.reduced_motion}
          labels={{ less: '收起', clear: '清空' }}
        />
      ) : (
        fallbackToasts.length > 0 && (
          <div className="pointer-events-none fixed right-4 bottom-4 z-[90] flex flex-col gap-2">
            {fallbackToasts.map((t) => (
              <div
                key={t.id}
                className={cn(
                  'pointer-events-auto flex items-center gap-3 rounded-xl border border-[var(--nb-border)] bg-[var(--nb-bg)] px-4 py-2.5 text-xs font-medium text-[var(--nb-text)] shadow-lg',
                  t.variant === 'error' && 'border-red-500/40 text-[var(--nb-danger)]',
                  t.variant === 'success' && 'border-emerald-500/40'
                )}
              >
                <span>{t.message}</span>
                {t.actionLabel && t.onAction && (
                  <button
                    type="button"
                    onClick={t.onAction}
                    className="cursor-pointer rounded-full bg-[var(--nb-accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--nb-accent)] hover:brightness-110"
                  >
                    {t.actionLabel}
                  </button>
                )}
              </div>
            ))}
          </div>
        )
      )}
    </div>
  )
}

export default App
