import {
  ArrowDownUp,
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  History,
  Maximize2,
  Minimize2,
  PanelLeftOpen,
  PanelRightOpen,
  Search,
  X,
} from 'lucide-react'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Group, Page, PageBreadcrumb } from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  AdaptiveGlassButton,
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
  FloatingGlassPanel,
} from './GlassSurface'
import { PageIcon, validatePageIconInput } from './PageIcon'

export interface PageHeaderProps {
  page: Page | null
  group: Group | null
  breadcrumbs: PageBreadcrumb[]
  glassEnabled: boolean
  sidebarOpen: boolean
  tocOpen: boolean
  tocShortcutLabel: string
  findShortcutLabel: string
  navBackShortcutLabel: string
  navForwardShortcutLabel: string
  canGoBack: boolean
  canGoForward: boolean
  savingState: 'idle' | 'saving' | 'saved' | 'error'
  conflictVersion?: number | null
  onReloadFromDisk?: () => void
  onForceOverwrite?: () => void
  onToggleSidebar: () => void
  onToggleToc: () => void
  onGoBack: () => void
  onGoForward: () => void
  onNavigatePage: (pageId: string) => void
  onToggleFullWidth: () => void
  onExpandAll: () => void
  onCollapseAll: () => void
  onOpenPageFind: () => void
  onOpenSnapshots: () => void
  onOpenTransfer: () => void
}

export function PageHeader({
  page,
  group,
  breadcrumbs,
  glassEnabled,
  sidebarOpen,
  tocOpen,
  tocShortcutLabel,
  findShortcutLabel,
  navBackShortcutLabel,
  navForwardShortcutLabel,
  canGoBack,
  canGoForward,
  savingState,
  conflictVersion = null,
  onReloadFromDisk,
  onForceOverwrite,
  onToggleSidebar,
  onToggleToc,
  onGoBack,
  onGoForward,
  onNavigatePage,
  onToggleFullWidth,
  onExpandAll,
  onCollapseAll,
  onOpenPageFind,
  onOpenSnapshots,
  onOpenTransfer,
}: PageHeaderProps) {
  return (
    <header className="nb-chrome-header flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--nb-border)] px-3 select-none">
      {/* Left: sidebar expand + authentic GlassButtonGroup Back/Forward (with hover reveal) + breadcrumbs */}
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {!sidebarOpen && (
          <AdaptiveGlassButton
            glassEnabled={glassEnabled}
            material="clear"
            size="sm"
            pull={true}
            onClick={onToggleSidebar}
            title="展开左侧栏"
            aria-label="展开左侧栏"
            aria-expanded={false}
            className="aspect-square! h-8! w-8! min-w-8! shrink-0! p-0! [&_svg]:size-3.5!"
          >
            <PanelLeftOpen className="size-3.5" />
          </AdaptiveGlassButton>
        )}

        <AdaptiveGlassButtonGroup
          glassEnabled={glassEnabled}
          size="sm"
          material="clear"
          tempo="quick"
          aria-label="浏览历史导航"
        >
          <AdaptiveGlassButtonGroupItem
            onClick={onGoBack}
            disabled={!canGoBack}
            aria-label="后退"
            title={`后退 (${navBackShortcutLabel} 或鼠标后退键)`}
            className="aspect-square! h-7! w-7! min-w-7! p-0!"
          >
            <ArrowLeft className="size-3.5" />
          </AdaptiveGlassButtonGroupItem>
          <AdaptiveGlassButtonGroupSeparator />
          <AdaptiveGlassButtonGroupItem
            onClick={onGoForward}
            disabled={!canGoForward}
            aria-label="前进"
            title={`前进 (${navForwardShortcutLabel} 或鼠标前进键)`}
            className="aspect-square! h-7! w-7! min-w-7! p-0!"
          >
            <ArrowRight className="size-3.5" />
          </AdaptiveGlassButtonGroupItem>
        </AdaptiveGlassButtonGroup>

        {/* Breadcrumbs */}
        <nav aria-label="页面路径" className="flex min-w-0 items-center gap-1 overflow-hidden text-[13px]">
          {group && (
            <>
              <span className="hidden max-w-[100px] shrink truncate text-[var(--nb-muted)] md:inline-block">
                {group.name}
              </span>
              {breadcrumbs.length > 0 && (
                <ChevronRight className="hidden size-3.5 shrink-0 text-[var(--nb-muted)]/60 md:inline-block" />
              )}
            </>
          )}
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1
            return (
              <span
                key={crumb.id}
                className={cn(
                  'flex items-center gap-1',
                  isLast ? 'min-w-[80px] max-w-[220px] shrink-0 sm:max-w-[280px]' : 'min-w-0 shrink'
                )}
              >
                {idx > 0 && (
                  <ChevronRight className="size-3.5 shrink-0 text-[var(--nb-muted)]/60" />
                )}
                <button
                  type="button"
                  title={crumb.name}
                  onClick={() => !isLast && onNavigatePage(crumb.id)}
                  className={cn(
                    'flex items-center gap-1 truncate rounded-full px-2 py-0.5 text-left transition-colors',
                    isLast
                      ? 'max-w-full cursor-default font-medium text-[var(--nb-text)]'
                      : 'nb-glass-micro max-w-[120px] cursor-pointer text-[var(--nb-muted)] hover:text-[var(--nb-text)]'
                  )}
                >
                  {crumb.icon && <PageIcon icon={crumb.icon} size={14} />}
                  <span className="truncate">{crumb.name}</span>
                </button>
              </span>
            )
          })}
        </nav>
      </div>

      {/* Right: page action GlassButtonGroups + single merged TOC expand button ONLY when collapsed */}
      <div className="flex shrink-0 items-center gap-2">
        {page && conflictVersion != null ? (
          <div
            role="alert"
            className="flex shrink-0 items-center gap-1.5 rounded-full border border-red-500/30 bg-red-500/12 px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--nb-danger)]"
          >
            <span className="hidden sm:inline">外部版本冲突</span>
            <span className="sm:hidden">冲突</span>
            {onReloadFromDisk && (
              <button
                type="button"
                onClick={onReloadFromDisk}
                className="cursor-pointer rounded-full bg-white/90 px-2 py-0.5 text-[11px] font-semibold text-neutral-900 shadow-2xs hover:bg-white dark:bg-neutral-800 dark:text-neutral-100"
              >
                重载磁盘版本
              </button>
            )}
            {onForceOverwrite && (
              <button
                type="button"
                onClick={onForceOverwrite}
                className="cursor-pointer rounded-full bg-red-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:brightness-110"
              >
                覆盖保存
              </button>
            )}
          </div>
        ) : (
          page &&
          savingState === 'error' && (
            <span
              role="alert"
              className="nb-glass-chip rounded-full px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--nb-danger)]"
            >
              保存失败
            </span>
          )
        )}

        {page && (
          <AdaptiveGlassButtonGroup
            glassEnabled={glassEnabled}
            tempo="quick"
            aria-label="页面操作工具栏"
          >
            <AdaptiveGlassButtonGroup
              glassEnabled={glassEnabled}
              size="sm"
              material="clear"
              aria-label="页内查找与折叠"
            >
              <AdaptiveGlassButtonGroupItem
                reveal="查找"
                onClick={onOpenPageFind}
                title={`页内查找（穿透折叠块，${findShortcutLabel}）`}
              >
                <Search className="size-3.5" />
              </AdaptiveGlassButtonGroupItem>
              <AdaptiveGlassButtonGroupSeparator />
              <AdaptiveGlassButtonGroupItem
                reveal="全展"
                onClick={onExpandAll}
                title="一键展开本页全部折叠块"
              >
                <ChevronsUpDown className="size-3.5" />
              </AdaptiveGlassButtonGroupItem>
              <AdaptiveGlassButtonGroupItem
                reveal="全折"
                onClick={onCollapseAll}
                title="一键折叠本页全部折叠块"
              >
                <ChevronsDownUp className="size-3.5" />
              </AdaptiveGlassButtonGroupItem>
            </AdaptiveGlassButtonGroup>

            <AdaptiveGlassButtonGroup
              glassEnabled={glassEnabled}
              size="sm"
              material="clear"
              aria-label="版面、快照与导出"
            >
              <AdaptiveGlassButtonGroupItem
                active={page.full_width}
                onClick={onToggleFullWidth}
                title={page.full_width ? '切换为标准居中栏宽' : '切换为宽幅阅读'}
                className="px-2.5"
              >
                {page.full_width ? (
                  <Minimize2 className="size-3.5" />
                ) : (
                  <Maximize2 className="size-3.5" />
                )}
                <span className="hidden lg:inline">{page.full_width ? '宽幅' : '标准宽'}</span>
              </AdaptiveGlassButtonGroupItem>
              <AdaptiveGlassButtonGroupSeparator />
              <AdaptiveGlassButtonGroupItem
                reveal="历史"
                onClick={onOpenSnapshots}
                title="页面历史快照与一键回滚"
              >
                <History className="size-3.5" />
              </AdaptiveGlassButtonGroupItem>
              <AdaptiveGlassButtonGroupSeparator />
              <AdaptiveGlassButtonGroupItem
                reveal="导出"
                onClick={onOpenTransfer}
                title="导入与导出当前笔记"
              >
                <ArrowDownUp className="size-3.5" />
              </AdaptiveGlassButtonGroupItem>
            </AdaptiveGlassButtonGroup>
          </AdaptiveGlassButtonGroup>
        )}

        {/* Merged single TOC toggle: visible in PageHeader top-right corner ONLY when TOC is collapsed */}
        {!tocOpen && (
          <AdaptiveGlassButton
            glassEnabled={glassEnabled}
            material="clear"
            size="sm"
            pull={true}
            onClick={onToggleToc}
            aria-expanded={false}
            aria-label="展开目录大纲"
            title={`展开目录大纲 (${tocShortcutLabel})`}
            data-toc-toggle="true"
            className="h-8! gap-1.5! px-3! text-[12.5px]! font-medium [&_svg]:size-3.5!"
          >
            <PanelRightOpen className="size-3.5" />
            <span>大纲</span>
          </AdaptiveGlassButton>
        )}
      </div>
    </header>
  )
}

const ICON_CATEGORIES: { label: string; icons: string[] }[] = [
  {
    label: '文档与笔记',
    icons: ['📄', '📝', '📘', '📚', '🗂️', '📑', '🗒️', '📌', '🔖', '✍️', '📰', '📖', '🧾', '🗃️'],
  },
  {
    label: '数学与科学',
    icons: ['∫', 'λ', '∑', '∂', 'π', '∞', '📐', '🧮', '🔬', '🧪', '🧬', '⚛️', '📊', '📈'],
  },
  {
    label: '开发与架构',
    icons: ['⌘', '⚡', '🧩', '💻', '🛠️', '⚙️', '🔧', '🌐', '🔗', '📦', '🗄️', '🚀', '🤖', '🔐'],
  },
  {
    label: '效率与标记',
    icons: ['✦', '◈', '⭐', '🔥', '💡', '🎯', '✅', '🧭', '⏳', '📅', '🏷️', '🧠', '🎨', '🌈'],
  },
]

const IconPresetGrid = memo(function IconPresetGrid({
  currentIcon,
  onPick,
}: {
  currentIcon?: string | null
  onPick: (ic: string) => void
}) {
  return (
    <div className="nb-scroll max-h-60 space-y-2.5 overflow-y-auto pr-1">
      {ICON_CATEGORIES.map((cat) => (
        <div key={cat.label}>
          <div className="mb-1 text-[11px] font-medium text-[var(--nb-muted)]">{cat.label}</div>
          <div className="grid grid-cols-7 gap-1">
            {cat.icons.map((ic) => {
              const selected = currentIcon === ic
              return (
                <button
                  key={ic}
                  type="button"
                  onClick={() => onPick(ic)}
                  className={cn(
                    'inline-flex aspect-square h-8 w-8 cursor-pointer items-center justify-center rounded-xl transition-colors',
                    selected
                      ? 'bg-[var(--nb-accent-soft)] ring-1 ring-[var(--nb-accent)]/50'
                      : 'hover:bg-black/8 dark:hover:bg-white/12'
                  )}
                  title={`选择图标 ${ic}`}
                >
                  <PageIcon icon={ic} size={18} />
                </button>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
})

export function PageTitleBanner({
  page,
  glassEnabled = true,
  titleFocusSignal = null,
  titleResetSeq = 0,
  onRename,
  onChangeIcon,
  onFocusEditor,
  onRegisterFlushTitle,
}: {
  page: Page
  glassEnabled?: boolean
  titleFocusSignal?: { pageId: string; seq: number } | null
  titleResetSeq?: number
  onRename: (name: string) => Promise<boolean>
  onChangeIcon: (icon: string | null) => Promise<void>
  onFocusEditor: () => void
  onRegisterFlushTitle?: (fn: (() => Promise<boolean>) | null) => void
}) {
  const [titleDraft, setTitleDraft] = useState(page.name)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [customIconDraft, setCustomIconDraft] = useState(page.icon ?? '')
  const [iconError, setIconError] = useState<string | null>(null)
  const [pickerPos, setPickerPos] = useState<{ top: number; left: number } | null>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const titleDraftRef = useRef(page.name)
  const committedNameRef = useRef(page.name)
  const inFlightCommitRef = useRef<{ value: string; promise: Promise<boolean> } | null>(null)
  const lastFocusedSeqRef = useRef(0)
  const skipNextBlurCommitRef = useRef(false)
  const onRenameRef = useRef(onRename)
  onRenameRef.current = onRename

  useEffect(() => {
    committedNameRef.current = page.name
    titleDraftRef.current = page.name
    inFlightCommitRef.current = null
    setTitleDraft(page.name)
  }, [page.id, page.name, titleResetSeq])

  useEffect(() => {
    if (!pickerOpen) return
    setCustomIconDraft(page.icon ?? '')
    setIconError(null)
    const updatePos = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        setPickerOpen(false)
        return
      }
      const width = 356
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
      const top = Math.min(rect.bottom + 8, window.innerHeight - 380)
      setPickerPos({ top: Math.max(12, top), left })
    }
    updatePos()
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      setPickerOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        setPickerOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', updatePos)
    window.addEventListener('scroll', updatePos, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', updatePos)
      window.removeEventListener('scroll', updatePos, true)
    }
  }, [pickerOpen, page.icon])

  useEffect(() => {
    if (!titleFocusSignal || titleFocusSignal.pageId !== page.id) return
    if (titleFocusSignal.seq <= lastFocusedSeqRef.current) return
    lastFocusedSeqRef.current = titleFocusSignal.seq
    const timer = window.setTimeout(() => {
      const el = titleInputRef.current
      if (!el) return
      el.focus()
      el.select()
    }, 30)
    return () => window.clearTimeout(timer)
  }, [titleFocusSignal, page.id])

  const commitTitle = useCallback(async (): Promise<boolean> => {
    const trimmed = titleDraftRef.current.trim() || '未命名页面'
    const currentInFlight = inFlightCommitRef.current
    if (currentInFlight) {
      if (currentInFlight.value === trimmed) {
        return currentInFlight.promise
      }
      await currentInFlight.promise.catch(() => false)
    }
    const latestTrimmed = titleDraftRef.current.trim() || '未命名页面'
    if (latestTrimmed !== committedNameRef.current) {
      const entry: { value: string; promise: Promise<boolean> } = {
        value: latestTrimmed,
        promise: Promise.resolve(false),
      }
      entry.promise = (async () => {
        try {
          const ok = await onRenameRef.current(latestTrimmed)
          if (ok) {
            committedNameRef.current = latestTrimmed
            if ((titleDraftRef.current.trim() || '未命名页面') === latestTrimmed) {
              titleDraftRef.current = latestTrimmed
              setTitleDraft(latestTrimmed)
            }
          }
          return ok
        } catch {
          return false
        } finally {
          if (inFlightCommitRef.current === entry) {
            inFlightCommitRef.current = null
          }
        }
      })()
      inFlightCommitRef.current = entry
      return entry.promise
    }
    titleDraftRef.current = committedNameRef.current
    setTitleDraft(committedNameRef.current)
    return true
  }, [])

  useEffect(() => {
    if (!onRegisterFlushTitle) return
    onRegisterFlushTitle(commitTitle)
    return () => onRegisterFlushTitle(null)
  }, [onRegisterFlushTitle, commitTitle])

  const applyCustomIcon = () => {
    const check = validatePageIconInput(customIconDraft)
    if (!check.ok) {
      setIconError(check.error)
      return
    }
    setIconError(null)
    setPickerOpen(false)
    void onChangeIcon(check.value)
  }

  const handlePickPreset = useCallback(
    (ic: string) => {
      setPickerOpen(false)
      void onChangeIcon(ic)
    },
    [onChangeIcon]
  )

  const previewValidation = validatePageIconInput(customIconDraft)
  const previewIconValue = previewValidation.ok ? previewValidation.value : page.icon

  const pickerBody = (
    <div className="flex flex-col gap-3 text-[var(--nb-text)]">
      {/* Custom Emoji / Unicode / https:// URL input + live 1:1 preview (native controls inside outer GlassPopover to avoid nested WebGL2 storm) */}
      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <div
            title="实时 1:1 图标预览"
            className="flex aspect-square h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-black/10 bg-[#f5f7fb] dark:border-white/12 dark:bg-[#1e222b]"
          >
            <PageIcon icon={previewIconValue} size={22} />
          </div>
          <div className="flex h-9 min-w-0 flex-1 items-center gap-1.5 rounded-full border border-black/10 bg-white/95 px-3 shadow-2xs focus-within:border-[var(--nb-accent)] focus-within:ring-2 focus-within:ring-[var(--nb-accent)]/20 dark:border-white/14 dark:bg-neutral-800/95">
            <input
              type="text"
              aria-label="自定义页面图标或链接"
              value={customIconDraft}
              onChange={(e) => {
                setCustomIconDraft(e.target.value)
                if (iconError) setIconError(null)
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  applyCustomIcon()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setPickerOpen(false)
                }
              }}
              placeholder="Emoji (Win+.) 或 https:// 链接"
              className="min-w-0 flex-1 bg-transparent text-xs text-neutral-900 outline-none placeholder:text-neutral-400 dark:text-neutral-100 dark:placeholder:text-neutral-500"
            />
            {customIconDraft.length > 0 && (
              <button
                type="button"
                aria-label="清空图标输入"
                onClick={() => {
                  setCustomIconDraft('')
                  setIconError(null)
                }}
                className="flex aspect-square h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-neutral-400 transition-colors hover:bg-black/8 hover:text-neutral-700 dark:hover:bg-white/12 dark:hover:text-neutral-200"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={applyCustomIcon}
            className="inline-flex h-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#0088ff] px-3.5 text-xs font-semibold text-white shadow-xs transition-[filter,transform] duration-150 hover:brightness-105 active:scale-[0.97]"
          >
            应用
          </button>
        </div>
        {iconError ? (
          <p className="text-[11px] font-medium text-[var(--nb-danger)]">{iconError}</p>
        ) : (
          <p className="text-[11px] text-[var(--nb-muted)]">
            支持系统 Emoji（Win+.）、Unicode 符号或 https:// 图片图标链接，回车立即应用
          </p>
        )}
      </div>

      {/* Memoized 56 curated square icons (zero re-render while typing) */}
      <IconPresetGrid currentIcon={page.icon} onPick={handlePickPreset} />

      <div className="flex items-center justify-between border-t border-black/8 pt-2 dark:border-white/10">
        <span className="text-[11px] text-[var(--nb-muted)]">点击图标即刻生效</span>
        <button
          type="button"
          onClick={() => {
            setPickerOpen(false)
            void onChangeIcon(null)
          }}
          className="h-7 cursor-pointer rounded-lg px-2.5 text-xs font-medium text-[var(--nb-muted)] transition-colors hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/12"
        >
          恢复默认图标
        </button>
      </div>
    </div>
  )

  return (
    <div data-page-title-banner="true" className="mb-5 pt-7 pl-[40px] min-[1121px]:pl-[68px]">
      <div className="relative flex items-center gap-3">
        <div ref={triggerRef} className="shrink-0">
          <AdaptiveGlassButton
            glassEnabled={glassEnabled}
            material="clear"
            size="sm"
            pull={true}
            onClick={() => setPickerOpen((v) => !v)}
            aria-label="点击更换页面图标"
            aria-expanded={pickerOpen}
            title="点击更换页面图标"
            data-page-icon-trigger="true"
            className="aspect-square! h-11! w-11! min-w-11! shrink-0! rounded-2xl! p-0!"
          >
            <PageIcon icon={page.icon} size={24} />
          </AdaptiveGlassButton>
        </div>

        {pickerOpen &&
          pickerPos &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={popoverRef}
              data-icon-picker-popover="true"
              style={{ top: `${pickerPos.top}px`, left: `${pickerPos.left}px` }}
              className="fixed z-[55] w-[356px] max-w-[calc(100vw-1.5rem)]"
            >
              <FloatingGlassPanel
                glassEnabled={glassEnabled}
                tint={0.88}
                blur={16}
                className="rounded-3xl p-3.5"
              >
                {pickerBody}
              </FloatingGlassPanel>
            </div>,
            document.body
          )}

        <input
          ref={titleInputRef}
          type="text"
          value={titleDraft}
          onChange={(e) => {
            titleDraftRef.current = e.target.value
            setTitleDraft(e.target.value)
          }}
          onBlur={() => {
            if (skipNextBlurCommitRef.current) {
              skipNextBlurCommitRef.current = false
              return
            }
            void commitTitle()
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter') {
              e.preventDefault()
              void commitTitle().then((ok) => {
                if (ok) {
                  if (document.activeElement === titleInputRef.current) {
                    skipNextBlurCommitRef.current = true
                  }
                  onFocusEditor()
                }
              })
            }
          }}
          placeholder="无标题页面"
          aria-label="页面标题"
          className="min-w-0 flex-1 bg-transparent text-[30px] font-bold leading-tight tracking-tight text-[var(--nb-text)] outline-none placeholder:text-[var(--nb-muted)]/45"
        />
      </div>

      <div className="mt-2 flex items-center gap-3 pl-14 text-[11.5px] text-[var(--nb-muted)]">
        <span className="font-mono opacity-80">ID: {page.id}</span>
        <span>·</span>
        <span>v{page.version}</span>
      </div>
    </div>
  )
}
