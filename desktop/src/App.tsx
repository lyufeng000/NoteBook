import { Plus } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { setGlassTempo } from '@/components/liquid-glass/engine'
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
import { notebookApi } from '@/lib/ipc'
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
import { cn } from '@/lib/utils'

interface FallbackToastItem {
  id: string
  message: string
  variant: NotifyVariant
  actionLabel?: string
  onAction?: () => void
}

const DEFAULT_APP_INFO: AppInfo = {
  version: '0.1.7',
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
  const [titleFocusSignal, setTitleFocusSignal] = useState(0)
  const creatingPageRef = useRef(false)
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

  // Layout state (pure DOM skeleton, persisted across restarts)
  const initialLayout = useMemo(loadPersistedLayout, [])
  const [sidebarOpen, setSidebarOpen] = useState(initialLayout.sidebarOpen)
  const [sidebarWidth, setSidebarWidth] = useState(initialLayout.sidebarWidth)
  const [isResizingSidebar, setIsResizingSidebar] = useState(false)
  const [tocOpen, setTocOpen] = useState(initialLayout.tocOpen)
  const [tocItems, setTocItems] = useState<TocItem[]>([])
  const [activeTocBlockId, setActiveTocBlockId] = useState<string | null>(null)
  const [allExpandedHint, setAllExpandedHint] = useState(false)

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
  const [findLoading, setFindLoading] = useState(false)
  const [findRevision, setFindRevision] = useState(0)
  const findRevisionRef = useRef(0)
  const findOpenRef = useRef(findOpen)
  findOpenRef.current = findOpen

  // Fallback toasts when Liquid Glass is disabled
  const [fallbackToasts, setFallbackToasts] = useState<FallbackToastItem[]>([])

  const editorRef = useRef<NoteEditorHandle | null>(null)
  const mainScrollRef = useRef<HTMLElement | null>(null)
  const pendingScrollBlockRef = useRef<string | null>(null)
  const configSaveTimerRef = useRef<number | null>(null)
  const configRevisionRef = useRef(0)
  const pendingConfigRef = useRef<{ config: AppConfig; revision: number } | null>(null)
  const configWriteChainRef = useRef<Promise<boolean>>(Promise.resolve(true))
  const configRef = useRef(config)
  configRef.current = config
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

  // Listen to OS dark mode changes
  useEffect(() => {
    if (typeof window === 'undefined') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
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

  const flushCurrentEditor = useCallback(async (): Promise<boolean> => {
    const editor = editorRef.current
    if (!editor) return true
    try {
      return await editor.flushSave()
    } catch (err) {
      notify(`保存当前页面失败：${String(err)}`, 'error')
      return false
    }
  }, [notify])

  const applyPageDetail = useCallback((detail: PageDetail) => {
    activePageIdRef.current = detail.page.id
    activePageDetailRef.current = detail
    setActivePageId(detail.page.id)
    setActivePageDetail(detail)
    setPages((prev) => prev.map((p) => (p.id === detail.page.id ? detail.page : p)))
    setSavingState('idle')
    setLoadingPage(false)
    if (pendingScrollBlockRef.current) {
      const targetId = pendingScrollBlockRef.current
      pendingScrollBlockRef.current = null
      window.setTimeout(() => {
        void editorRef.current?.expandPathToBlock(targetId)
        void editorRef.current?.scrollToBlock(targetId, { highlight: true })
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
    async (pageId: string, options?: { pushHistory?: boolean; blockId?: string | null }): Promise<boolean> => {
      const pushHistory = options?.pushHistory ?? true
      if (
        pageId === activePageIdRef.current &&
        activePageDetailRef.current?.page.id === pageId
      ) {
        if (options?.blockId) {
          await editorRef.current?.expandPathToBlock(options.blockId)
          await editorRef.current?.scrollToBlock(options.blockId, { highlight: true })
        }
        return true
      }

      pendingScrollBlockRef.current = options?.blockId ?? null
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

  const openSettingsAt = useCallback((tab: SettingsTab = 'appearance') => {
    setSettingsInitialTab(tab)
    setSettingsOpen(true)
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
      if (res.available && res.latest_version) {
        notify(`发现新版本 v${res.latest_version}`, 'info')
      }
    } finally {
      setUpdateChecking(false)
    }
  }, [notify])

  // ==========================================================================
  // Debounced, serialized config persistence (awaitable before close / update)
  // ==========================================================================
  const flushConfigSave = useCallback(async (): Promise<boolean> => {
    while (true) {
      if (configSaveTimerRef.current !== null) {
        window.clearTimeout(configSaveTimerRef.current)
        configSaveTimerRef.current = null
      }
      const pending = pendingConfigRef.current
      if (pending) {
        pendingConfigRef.current = null
        if (pending.revision === configRevisionRef.current) {
          const nextWrite = configWriteChainRef.current.then(async () => {
            try {
              await notebookApi.updateConfig(pending.config)
              return true
            } catch (err) {
              if (
                configRevisionRef.current === pending.revision &&
                pendingConfigRef.current === null
              ) {
                pendingConfigRef.current = pending
              }
              notify(`保存配置失败：${String(err)}`, 'error')
              return false
            }
          })
          configWriteChainRef.current = nextWrite
        }
      }
      const ok = await configWriteChainRef.current
      if (!ok) return false
      if (!pendingConfigRef.current) return true
    }
  }, [notify])

  const handleChangeConfig = useCallback(
    (next: AppConfig) => {
      const revision = ++configRevisionRef.current
      configRef.current = next
      setConfig(next)
      pendingConfigRef.current = { config: next, revision }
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
    pendingConfigRef.current = null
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
    try {
      // Never checkpoint/restart the updater while the current page or config is unsaved.
      const flushed = await flushCurrentEditor()
      if (!flushed) {
        setUpdateInstalling(false)
        setUpdateProgress({ downloaded: 0, total: null, stage: 'error', message: '当前页面保存失败，已取消安装更新' })
        notify('当前页面保存失败，已取消安装更新', 'error')
        return
      }
      const configSaved = await flushConfigSave()
      if (!configSaved) {
        setUpdateInstalling(false)
        setUpdateProgress({ downloaded: 0, total: null, stage: 'error', message: '配置保存失败，已取消安装更新' })
        notify('配置保存失败，已取消安装更新', 'error')
        return
      }
      await notebookApi.installUpdate()
    } catch (err) {
      setUpdateInstalling(false)
      setUpdateProgress({ downloaded: 0, total: null, stage: 'error', message: String(err) })
      notify(`安装更新失败：${String(err)}`, 'error')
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
        }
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
  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | null = null
    void notebookApi
      .subscribeDbChanged(async (payload) => {
        if (cancelled || !config.advanced.hot_reload_enabled || closingRef.current) return
        await loadWorkspaceTree()
        if (cancelled) return
        const targetPageId = activePageIdRef.current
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
      // Native IME composition and ordinary form/editor typing always belong to that control.
      if (e.isComposing || e.keyCode === 229 || isRecordingTarget(e.target)) return
      // Dialogs own their keyboard handling; never navigate/toggle the page underneath them.
      if (settingsOpen || searchOpen || snapshotsOpen || trashOpen || transferOpen) return

      if (matchesShortcut(e, config.shortcuts.global_search)) {
        e.preventDefault()
        setSearchOpen((v) => !v)
        return
      }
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
        if (allExpandedHint) {
          editorRef.current?.collapseAll()
          setAllExpandedHint(false)
        } else {
          editorRef.current?.expandAll()
          setAllExpandedHint(true)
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
    allExpandedHint,
    openPageFind,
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
      setFindMatches([])
      setFindIndex(0)
      setFindLoading(false)
      editorRef.current?.setFindHighlight('', null)
      return
    }
    let alive = true
    const pageId = activePageId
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
        setFindMatches(matches)
        setFindIndex(0)
        const first = matches[0] ?? null
        editorRef.current?.setFindHighlight(q, first)
        if (first) {
          await editorRef.current?.expandPathToBlock(first.block_id)
          if (!alive || findRevisionRef.current !== revisionAtStart) return
          await editorRef.current?.scrollToBlock(first.block_id, {
            highlight: true,
            query: q,
            matchIndexInBlock: first.match_index_in_block,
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
      editorRef.current?.setFindHighlight(findQuery.trim(), match)
      await editorRef.current?.expandPathToBlock(match.block_id)
      await editorRef.current?.scrollToBlock(match.block_id, {
        highlight: true,
        query: findQuery.trim(),
        matchIndexInBlock: match.match_index_in_block,
      })
    },
    [findMatches, findQuery]
  )

  const handleCloseFind = useCallback(() => {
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
      if (!editorSaved) {
        await cancelNativeClose()
        notify('当前笔记保存失败，窗口保持打开，请处理保存问题后重试关闭', 'error')
        return
      }
      const configSaved = await flushConfigSave()
      if (!configSaved) {
        await cancelNativeClose()
        notify('配置保存失败，窗口保持打开，请稍后重试关闭', 'error')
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
    const startX = e.clientX
    const startW = sidebarWidth
    setIsResizingSidebar(true)
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, startW + (ev.clientX - startX)))
      setSidebarWidth(next)
    }
    const onUp = () => {
      setIsResizingSidebar(false)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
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
      if (activePageIdRef.current !== pageId || activePageDetailRef.current?.page.id !== pageId) {
        return
      }
      setActivePageDetail((prev) => {
        if (!prev || prev.page.id !== pageId) return prev
        const nextPage = mergePage(prev.page)
        let nextBreadcrumbs = breadcrumbs ?? prev.breadcrumbs
        if (!breadcrumbs) {
          const nextName = patch.name
          const nextIcon = patch.icon
          if (nextName !== undefined) {
            nextBreadcrumbs = nextBreadcrumbs.map((b) => (b.id === pageId ? { ...b, name: nextName } : b))
          }
          if (nextIcon !== undefined) {
            nextBreadcrumbs = nextBreadcrumbs.map((b) => (b.id === pageId ? { ...b, icon: nextIcon } : b))
          }
        }
        return { ...prev, page: nextPage, breadcrumbs: nextBreadcrumbs }
      })
    },
    []
  )

  const clearActivePageState = useCallback(() => {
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

  // Workspace CRUD handlers
  const handleCreateGroup = async (name: string) => {
    await notebookApi.createGroup(name)
    await loadWorkspaceTree()
    notify(`已新建分组「${name}」`, 'success')
  }

  const handleRenameGroup = async (id: string, name: string) => {
    await notebookApi.updateGroup({ id, name })
    await loadWorkspaceTree()
  }

  const handleToggleGroupCollapse = async (id: string, collapsed: boolean) => {
    setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, collapsed } : g)))
    await notebookApi.updateGroup({ id, collapsed })
  }

  const handleDeleteGroup = async (id: string) => {
    const previousPages = pagesRef.current
    const previousHistory = { ...historyRef.current }
    await notebookApi.deleteGroup(id)
    const tree = await loadWorkspaceTree()
    const remainingIds = new Set(tree.pages.map((p) => p.id))
    const deletedIds = new Set(
      previousPages.filter((p) => !remainingIds.has(p.id)).map((p) => p.id)
    )
    await recoverAfterWorkspaceDeletion(deletedIds, previousPages, previousHistory, tree.pages)
    notify('分组已移入回收站（30 天内可恢复）', 'info')
  }

  const handleCreatePage = async (
    groupId: string,
    parentId: string | null = null,
    title = '未命名页面'
  ): Promise<Page> => {
    if (creatingPageRef.current) {
      const existing =
        activePageDetailRef.current?.page ??
        pagesRef.current.find(
          (p) => p.deleted_at === null && p.group_id === groupId && p.parent_id === parentId
        )
      if (existing) return existing
      // Fall back to waiting briefly if no existing page reference is available yet
      throw new Error('页面创建中，请稍候')
    }

    creatingPageRef.current = true
    try {
      const wantBlankDefault = isUnnamedPageTitle(title)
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
            setTitleFocusSignal((n) => n + 1)
            notify('当前已有空白页面，已为你定位', 'info')
            return candidate
          }
        }
      }

      const created = await notebookApi.createPage({
        name: title,
        group_id: groupId,
        parent_id: parentId,
        full_width: config.appearance.default_full_width,
      })
      await loadWorkspaceTree()
      await navigateToPage(created.id)
      setTitleFocusSignal((n) => n + 1)
      return created
    } finally {
      creatingPageRef.current = false
    }
  }

  const handleRenamePage = async (id: string, name: string) => {
    const requestId = nextMetaRequest(id, 'name')
    try {
      const updated = await notebookApi.updatePage({ id, name })
      if (updated.id !== id || !isLatestMetaRequest(id, 'name', requestId)) return
      // Merge only this field; newer responses for other fields must not be overwritten.
      applyPagePatch(id, {
        name: updated.name,
        version: updated.version,
        updated_at: updated.updated_at,
      })
    } catch (err) {
      if (isLatestMetaRequest(id, 'name', requestId)) {
        notify(`重命名页面失败：${String(err)}`, 'error')
      }
    }
  }

  const handleChangePageIcon = async (icon: string | null) => {
    const target = activePageDetailRef.current
    if (!target) return
    const pageId = target.page.id
    const requestId = nextMetaRequest(pageId, 'icon')
    try {
      const updated = await notebookApi.updatePage({ id: pageId, icon })
      if (updated.id !== pageId || !isLatestMetaRequest(pageId, 'icon', requestId)) return
      applyPagePatch(pageId, {
        icon: updated.icon,
        version: updated.version,
        updated_at: updated.updated_at,
      })
    } catch (err) {
      if (isLatestMetaRequest(pageId, 'icon', requestId)) {
        notify(`更新页面图标失败：${String(err)}`, 'error')
      }
    }
  }

  const handleToggleFullWidth = async () => {
    const target = activePageDetailRef.current
    if (!target) return
    const pageId = target.page.id
    const next = !target.page.full_width
    const requestId = nextMetaRequest(pageId, 'full_width')
    try {
      const updated = await notebookApi.updatePage({ id: pageId, full_width: next })
      if (updated.id !== pageId || !isLatestMetaRequest(pageId, 'full_width', requestId)) return
      applyPagePatch(pageId, {
        full_width: updated.full_width,
        version: updated.version,
        updated_at: updated.updated_at,
      })
    } catch (err) {
      if (isLatestMetaRequest(pageId, 'full_width', requestId)) {
        notify(`切换页面宽幅失败：${String(err)}`, 'error')
      }
    }
  }

  const handleDeletePage = async (id: string) => {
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
    notify('页面已移入回收站（30 天内可恢复）', 'info')
  }

  const handleMovePage = async (params: {
    id: string
    target_group_id: string
    target_parent_id: string | null
    target_sort_order: number
  }) => {
    const requestId = nextMetaRequest(params.id, 'move')
    try {
      await notebookApi.movePage(params)
      await loadWorkspaceTree()
      if (!isLatestMetaRequest(params.id, 'move', requestId)) return
      const activeId = activePageIdRef.current
      if (!activeId) return
      // Refresh breadcrumbs if the active page or one of its ancestors moved. Only metadata and
      // breadcrumbs are merged; the live editor `blocks` reference is never replaced here.
      const detail = await notebookApi.getPage(activeId, true)
      if (!isLatestMetaRequest(params.id, 'move', requestId)) return
      if (activePageIdRef.current !== activeId || activePageDetailRef.current?.page.id !== activeId) {
        return
      }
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
        if (activePageIdRef.current === pageId) setSavingState('idle')
        return res
      } catch (err) {
        if (activePageIdRef.current === pageId) setSavingState('error')
        throw err
      }
    },
    []
  )
  const handleLoadChildBlocks = useCallback(
    async (parentBlockId: string) => {
      const pageId = activePageIdRef.current
      if (!pageId) return []
      return notebookApi.getChildBlocks(pageId, parentBlockId)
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
      const groupId = activePageDetail?.page.group_id ?? groups[0]?.id
      if (!groupId) throw new Error('No available group')
      return handleCreatePage(groupId, activePageDetail?.page.id ?? null, title || '未命名子页面')
    },
    [activePageDetail, groups]
  )

  const handleSelectTocHeading = useCallback(async (item: TocItem) => {
    setActiveTocBlockId(item.blockId)
    await editorRef.current?.expandPathToBlock(item.blockId)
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

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--nb-bg)] text-[var(--nb-text)]">
      {/* Column 1: Left Pure DOM Sidebar (smooth collapsible & mirrored with TocSidebar) */}
      <Sidebar
        open={sidebarOpen}
        width={sidebarWidth}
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
        onOpenTransfer={() => setTransferOpen(true)}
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
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          savingState={savingState}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          onToggleToc={() => setTocOpen((v) => !v)}
          onGoBack={goBack}
          onGoForward={goForward}
          onNavigatePage={(id) => void navigateToPage(id)}
          onToggleFullWidth={() => void handleToggleFullWidth()}
          onExpandAll={() => {
            editorRef.current?.expandAll()
            setAllExpandedHint(true)
          }}
          onCollapseAll={() => {
            editorRef.current?.collapseAll()
            setAllExpandedHint(false)
          }}
          onOpenPageFind={() => {
            void openPageFind()
          }}
          onOpenSnapshots={() => setSnapshotsOpen(true)}
          onOpenTransfer={() => setTransferOpen(true)}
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

        <main
          ref={mainScrollRef}
          onClick={handleMainCanvasClick}
          className={cn(
            'nb-scroll min-h-0 flex-1 overflow-y-auto px-6 sm:px-10',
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
                'mx-auto w-full transition-[max-width] duration-200',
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
                  onRename={(name) => handleRenamePage(activePageDetail.page.id, name)}
                  onChangeIcon={handleChangePageIcon}
                  onFocusEditor={() => editorRef.current?.focus('start')}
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
        onClose={() => setSearchOpen(false)}
        onSelectHit={(pageId, blockId) => {
          void navigateToPage(pageId, { blockId })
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
        onOpenChange={setTrashOpen}
        onChanged={async () => {
          await loadWorkspaceTree()
        }}
        onNotify={notify}
      />

      <TransferDialog
        open={transferOpen}
        glassEnabled={glassEnabled}
        activePage={activePageDetail?.page ?? null}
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
          <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex flex-col gap-2">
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
