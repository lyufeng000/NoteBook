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
  version: '0.1.6',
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
  const activePageDetailRef = useRef<PageDetail | null>(activePageDetail)
  activePageDetailRef.current = activePageDetail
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

  // Fallback toasts when Liquid Glass is disabled
  const [fallbackToasts, setFallbackToasts] = useState<FallbackToastItem[]>([])

  const editorRef = useRef<NoteEditorHandle | null>(null)
  const mainScrollRef = useRef<HTMLElement | null>(null)
  const pendingScrollBlockRef = useRef<string | null>(null)
  const configSaveTimerRef = useRef<number | null>(null)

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
    const [tree, trash] = await Promise.all([
      notebookApi.getWorkspaceTree(),
      notebookApi.listTrash().catch(() => []),
    ])
    setGroups(tree.groups)
    setPages(tree.pages)
    setTrashCount(trash.length)
    return tree
  }, [])

  const loadPage = useCallback(
    async (pageId: string) => {
      setLoadingPage(true)
      try {
        const detail = await notebookApi.getPage(pageId, true)
        setActivePageDetail(detail)
        setSavingState('idle')
        if (pendingScrollBlockRef.current) {
          const targetId = pendingScrollBlockRef.current
          pendingScrollBlockRef.current = null
          window.setTimeout(() => {
            void editorRef.current?.expandPathToBlock(targetId)
            void editorRef.current?.scrollToBlock(targetId, { highlight: true })
          }, 80)
        }
      } catch (err) {
        notify(`加载页面失败：${String(err)}`, 'error')
      } finally {
        setLoadingPage(false)
      }
    },
    [notify]
  )

  const navigateToPage = useCallback(
    async (pageId: string, options?: { pushHistory?: boolean; blockId?: string | null }) => {
      const pushHistory = options?.pushHistory ?? true
      if (options?.blockId) {
        pendingScrollBlockRef.current = options.blockId
      }

      if (pageId === activePageId) {
        if (options?.blockId) {
          pendingScrollBlockRef.current = null
          await editorRef.current?.expandPathToBlock(options.blockId)
          await editorRef.current?.scrollToBlock(options.blockId, { highlight: true })
        }
        return
      }

      // Flush pending saves of current page before switching
      try {
        await editorRef.current?.flushSave()
      } catch {
        // continue switching
      }

      setActivePageId(pageId)
      setFindOpen(false)
      setFindQuery('')
      setFindMatches([])
      setTocItems([])
      setActiveTocBlockId(null)

      if (pushHistory) {
        const { history: curHist, index: curIdx } = historyRef.current
        const nextHist = [...curHist.slice(0, curIdx + 1), pageId].slice(-60)
        setHistory(nextHist)
        setHistoryIndex(nextHist.length - 1)
      }

      await loadPage(pageId)
    },
    [activePageId, loadPage]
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

  const handleInstallUpdate = useCallback(async () => {
    if (updateInstalling) return
    setUpdateInstalling(true)
    setUpdateProgress({ downloaded: 0, total: null, stage: 'downloading', message: '正在保存当前笔记并下载更新…' })
    try {
      // Guarantee current note edits are flushed to SQLite before updater checkpoints & restarts
      await editorRef.current?.flushSave()
      await notebookApi.installUpdate()
    } catch (err) {
      setUpdateInstalling(false)
      setUpdateProgress({ downloaded: 0, total: null, stage: 'error', message: String(err) })
      notify(`安装更新失败：${String(err)}`, 'error')
    }
  }, [updateInstalling, notify])

  // Initial bootstrap: runs strictly once on mount
  const bootstrappedRef = useRef(false)
  useEffect(() => {
    if (bootstrappedRef.current) return
    bootstrappedRef.current = true
    let alive = true
    void (async () => {
      try {
        const [cfg, info, tree] = await Promise.all([
          notebookApi.getConfig().catch(() => DEFAULT_APP_CONFIG),
          notebookApi.getAppInfo().catch(() => DEFAULT_APP_INFO),
          loadWorkspaceTree(),
        ])
        if (!alive) return
        setConfig(cfg)
        setConfigLoaded(true)
        setAppInfo(info)
        const firstPage = tree.pages[0]
        if (firstPage) {
          setActivePageId(firstPage.id)
          setHistory([firstPage.id])
          setHistoryIndex(0)
          await loadPage(firstPage.id)
        }
      } catch (err) {
        if (alive) notify(`初始化失败：${String(err)}`, 'error')
      }
    })()
    return () => {
      alive = false
    }
  }, [loadWorkspaceTree, loadPage, notify])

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
        if (cancelled || !config.advanced.hot_reload_enabled) return
        await loadWorkspaceTree()
        if (cancelled) return
        if (
          activePageId &&
          (!payload.page_ids ||
            payload.page_ids.length === 0 ||
            payload.page_ids.includes(activePageId))
        ) {
          await loadPage(activePageId)
          if (!cancelled) notify('检测到外部 CLI 更新，已热刷新当前页面', 'info')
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
  }, [activePageId, config.advanced.hot_reload_enabled, loadWorkspaceTree, loadPage, notify])

  const canGoBack = historyIndex > 0
  const canGoForward = historyIndex >= 0 && historyIndex < history.length - 1

  const goBack = useCallback(() => {
    const { history: curHist, index: curIdx } = historyRef.current
    if (curIdx <= 0) return
    const targetIdx = curIdx - 1
    setHistoryIndex(targetIdx)
    void navigateToPage(curHist[targetIdx], { pushHistory: false })
  }, [navigateToPage])

  const goForward = useCallback(() => {
    const { history: curHist, index: curIdx } = historyRef.current
    if (curIdx < 0 || curIdx >= curHist.length - 1) return
    const targetIdx = curIdx + 1
    setHistoryIndex(targetIdx)
    void navigateToPage(curHist[targetIdx], { pushHistory: false })
  }, [navigateToPage])

  // Global keyboard shortcuts & mouse side buttons (Back=3 / Forward=4)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Do not intercept while Settings dialog is recording a shortcut
      if (settingsOpen && e.key !== 'Escape') return

      if (matchesShortcut(e, config.shortcuts.global_search)) {
        e.preventDefault()
        setSearchOpen((v) => !v)
        return
      }
      if (matchesShortcut(e, config.shortcuts.page_find)) {
        e.preventDefault()
        setFindOpen(true)
        setFindFocusSignal((n) => n + 1)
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
  }, [config.shortcuts, settingsOpen, goBack, goForward, allExpandedHint])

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

  // In-page search piercing collapsed blocks
  useEffect(() => {
    if (!findOpen || !activePageId) return
    const q = findQuery.trim()
    if (!q) {
      setFindMatches([])
      setFindIndex(0)
      editorRef.current?.setFindHighlight('', null)
      return
    }
    let alive = true
    setFindLoading(true)
    const timer = window.setTimeout(async () => {
      try {
        const matches = await notebookApi.searchInPage(activePageId, q)
        if (!alive) return
        setFindMatches(matches)
        setFindIndex(0)
        const first = matches[0] ?? null
        editorRef.current?.setFindHighlight(q, first)
        if (first) {
          await editorRef.current?.expandPathToBlock(first.block_id)
          await editorRef.current?.scrollToBlock(first.block_id, {
            highlight: true,
            query: q,
            matchIndexInBlock: first.match_index_in_block,
          })
        }
      } finally {
        if (alive) setFindLoading(false)
      }
    }, 120)

    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [findOpen, findQuery, activePageId])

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
    editorRef.current?.setFindHighlight('', null)
  }, [])

  // Config updates (debounced write to data/config.json)
  const handleChangeConfig = useCallback(
    (next: AppConfig) => {
      setConfig(next)
      if (configSaveTimerRef.current) window.clearTimeout(configSaveTimerRef.current)
      configSaveTimerRef.current = window.setTimeout(() => {
        void notebookApi.updateConfig(next).catch((err) => {
          notify(`保存配置失败：${String(err)}`, 'error')
        })
      }, 220)
    },
    [notify]
  )

  const handleResetConfig = useCallback(async () => {
    const fresh = await notebookApi.resetConfig()
    setConfig(fresh)
    notify('已恢复默认设置', 'success')
  }, [notify])

  // Sidebar resize drag handle (disables width transition during live drag for zero lag)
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
    await notebookApi.deleteGroup(id)
    const tree = await loadWorkspaceTree()
    if (activePageId && !tree.pages.some((p) => p.id === activePageId)) {
      const next = tree.pages[0]
      if (next) await navigateToPage(next.id)
      else {
        setActivePageId(null)
        setActivePageDetail(null)
        setTocItems([])
        setActiveTocBlockId(null)
      }
    }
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
    const updated = await notebookApi.updatePage({ id, name })
    setPages((prev) => prev.map((p) => (p.id === id ? updated : p)))
    setActivePageDetail((prev) =>
      prev && prev.page.id === id
        ? {
            ...prev,
            page: updated,
            breadcrumbs: prev.breadcrumbs.map((b) => (b.id === id ? { ...b, name } : b)),
          }
        : prev
    )
  }

  const handleChangePageIcon = async (icon: string | null) => {
    if (!activePageDetail) return
    const updated = await notebookApi.updatePage({ id: activePageDetail.page.id, icon })
    setPages((prev) => prev.map((p) => (p.id === updated.id ? updated : p)))
    setActivePageDetail((prev) =>
      prev
        ? {
            ...prev,
            page: updated,
            breadcrumbs: prev.breadcrumbs.map((b) =>
              b.id === updated.id ? { ...b, icon: updated.icon } : b
            ),
          }
        : prev
    )
  }

  const handleToggleFullWidth = async () => {
    if (!activePageDetail) return
    const next = !activePageDetail.page.full_width
    const updated = await notebookApi.updatePage({
      id: activePageDetail.page.id,
      full_width: next,
    })
    setPages((prev) => prev.map((p) => (p.id === updated.id ? updated : p)))
    setActivePageDetail((prev) => (prev ? { ...prev, page: updated } : prev))
  }

  const handleDeletePage = async (id: string) => {
    await notebookApi.deletePage(id)
    const tree = await loadWorkspaceTree()
    if (activePageId === id || !tree.pages.some((p) => p.id === activePageId)) {
      const fallback = tree.pages[0]
      if (fallback) await navigateToPage(fallback.id)
      else {
        setActivePageId(null)
        setActivePageDetail(null)
        setTocItems([])
        setActiveTocBlockId(null)
      }
    }
    notify('页面已移入回收站（30 天内可恢复）', 'info')
  }

  const handleMovePage = async (params: {
    id: string
    target_group_id: string
    target_parent_id: string | null
    target_sort_order: number
  }) => {
    await notebookApi.movePage(params)
    await loadWorkspaceTree()
    if (activePageId) {
      // Refresh breadcrumbs if current page or ancestor moved
      const detail = await notebookApi.getPage(activePageId, true)
      setActivePageDetail((prev) =>
        prev ? { ...prev, page: detail.page, breadcrumbs: detail.breadcrumbs } : detail
      )
    }
  }

  // Editor callbacks
  const handleSaveBlocks = useCallback(
    async (blocks: Block[], expectedVersion: number) => {
      if (!activePageId) throw new Error('No active page')
      try {
        const res = await notebookApi.savePageBlocks({
          page_id: activePageId,
          expected_version: expectedVersion,
          blocks,
          source: 'manual',
        })
        setActivePageDetail((prev) =>
          prev && prev.page.id === activePageId
            ? { ...prev, page: { ...prev.page, version: res.version, updated_at: res.updated_at } }
            : prev
        )
        setPages((prev) =>
          prev.map((p) =>
            p.id === activePageId ? { ...p, version: res.version, updated_at: res.updated_at } : p
          )
        )
        setSavingState((prev) => (prev === 'idle' ? prev : 'idle'))
        return res
      } catch (err) {
        setSavingState('error')
        throw err
      }
    },
    [activePageId, notify]
  )

  const handleLoadChildBlocks = useCallback(
    async (parentBlockId: string) => {
      if (!activePageId) return []
      return notebookApi.getChildBlocks(activePageId, parentBlockId)
    },
    [activePageId]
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
            setFindOpen(true)
            setFindFocusSignal((n) => n + 1)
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
                activePageDetail.page.full_width ? 'max-w-none px-2' : ''
              )}
              style={
                activePageDetail.page.full_width
                  ? undefined
                  : { maxWidth: 'var(--nb-content-max-width)' }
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
        onRestored={(detail) => {
          setActivePageDetail(detail)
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
