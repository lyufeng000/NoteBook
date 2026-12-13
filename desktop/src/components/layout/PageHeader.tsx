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
  canGoBack: boolean
  canGoForward: boolean
  savingState: 'idle' | 'saving' | 'saved' | 'error'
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
  canGoBack,
  canGoForward,
  savingState,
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
            title="后退 (Alt+← 或鼠标后退键)"
            className="aspect-square! h-7! w-7! min-w-7! p-0!"
          >
            <ArrowLeft className="size-3.5" />
          </AdaptiveGlassButtonGroupItem>
          <AdaptiveGlassButtonGroupSeparator />
          <AdaptiveGlassButtonGroupItem
            onClick={onGoForward}
            disabled={!canGoForward}
            aria-label="前进"
            title="前进 (Alt+→ 或鼠标前进键)"
            className="aspect-square! h-7! w-7! min-w-7! p-0!"
          >
            <ArrowRight className="size-3.5" />
          </AdaptiveGlassButtonGroupItem>
        </AdaptiveGlassButtonGroup>

        {/* Breadcrumbs */}
        <nav aria-label="页面路径" className="flex min-w-0 items-center gap-1 text-[13px]">
          {group && (
            <>
              <span className="max-w-[120px] shrink-0 truncate text-[var(--nb-muted)]">
                {group.name}
              </span>
              {breadcrumbs.length > 0 && (
                <ChevronRight className="size-3.5 shrink-0 text-[var(--nb-muted)]/60" />
              )}
            </>
          )}
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1
            return (
              <span key={crumb.id} className="flex min-w-0 items-center gap-1">
                {idx > 0 && (
                  <ChevronRight className="size-3.5 shrink-0 text-[var(--nb-muted)]/60" />
                )}
                <button
                  type="button"
                  onClick={() => !isLast && onNavigatePage(crumb.id)}
                  className={cn(
                    'flex max-w-[200px] items-center gap-1 truncate rounded-full px-2 py-0.5 text-left transition-colors',
                    isLast
                      ? 'cursor-default font-medium text-[var(--nb-text)]'
                      : 'nb-glass-micro cursor-pointer text-[var(--nb-muted)] hover:text-[var(--nb-text)]'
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
        {page && savingState === 'error' && (
          <span
            role="alert"
            className="nb-glass-chip rounded-full px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--nb-danger)]"
          >
            保存失败
          </span>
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
                title="页内查找（穿透折叠块，Ctrl+F）"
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
                {page.full_width ? '宽幅' : '标准宽'}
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
  titleFocusSignal = 0,
  onRename,
  onChangeIcon,
  onFocusEditor,
}: {
  page: Page
  glassEnabled?: boolean
  titleFocusSignal?: number
  onRename: (name: string) => Promise<void>
  onChangeIcon: (icon: string | null) => Promise<void>
  onFocusEditor: () => void
}) {
  const [titleDraft, setTitleDraft] = useState(page.name)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [customIconDraft, setCustomIconDraft] = useState(page.icon ?? '')
  const [iconError, setIconError] = useState<string | null>(null)
  const [pickerPos, setPickerPos] = useState<{ top: number; left: number } | null>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setTitleDraft(page.name)
  }, [page.id, page.name])

  useEffect(() => {
    if (!pickerOpen) return
    setCustomIconDraft(page.icon ?? '')
    setIconError(null)
    const updatePos = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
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
      if (e.key === 'Escape') {
        e.preventDefault()
        setPickerOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', updatePos)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', updatePos)
    }
  }, [pickerOpen, page.icon])

  useEffect(() => {
    if (titleFocusSignal <= 0) return
    const timer = window.setTimeout(() => {
      const el = titleInputRef.current
      if (!el) return
      el.focus()
      el.select()
    }, 30)
    return () => window.clearTimeout(timer)
  }, [titleFocusSignal, page.id])

  const commitTitle = () => {
    const trimmed = titleDraft.trim() || '未命名页面'
    if (trimmed !== page.name) {
      void onRename(trimmed)
    } else {
      setTitleDraft(page.name)
    }
  }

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
    <div className="mb-5 pt-7">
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
              className="fixed z-50 w-[356px] max-w-[calc(100vw-1.5rem)]"
            >
              <FloatingGlassPanel
                glassEnabled={glassEnabled}
                tint={0.88}
                blur={16}
                className="rounded-3xl border border-black/10 p-3.5 shadow-[0_20px_54px_rgba(0,0,0,0.16)] dark:border-white/14 dark:shadow-[0_24px_60px_rgba(0,0,0,0.48)]"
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
          onChange={(e) => setTitleDraft(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commitTitle()
              onFocusEditor()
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
