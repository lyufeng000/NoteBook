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
  PanelRightClose,
  PanelRightOpen,
  Search,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverTrigger,
} from '@/components/liquid-glass/glass-popover'
import type { Group, Page, PageBreadcrumb } from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  AdaptiveGlassButton,
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
} from './GlassSurface'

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
            className="h-8 w-8 px-0"
          >
            <PanelLeftOpen className="size-4" />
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
            reveal="后退"
            onClick={onGoBack}
            disabled={!canGoBack}
            title="后退 (Alt+← 或鼠标后退键)"
          >
            <ArrowLeft className="size-3.5" />
          </AdaptiveGlassButtonGroupItem>
          <AdaptiveGlassButtonGroupSeparator />
          <AdaptiveGlassButtonGroupItem
            reveal="前进"
            onClick={onGoForward}
            disabled={!canGoForward}
            title="前进 (Alt+→ 或鼠标前进键)"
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
                  {crumb.icon && <span className="text-[12px]">{crumb.icon}</span>}
                  <span className="truncate">{crumb.name}</span>
                </button>
              </span>
            )
          })}
        </nav>
      </div>

      {/* Right: nested authentic GlassButtonGroups (smooth reveal glide + GlassSwap morph + ALWAYS-VISIBLE TOC) */}
      <div className="flex shrink-0 items-center gap-2.5">
        {page && savingState !== 'idle' && (
          <span
            className={cn(
              'nb-glass-chip rounded-full px-2.5 py-0.5 text-[11.5px]',
              savingState === 'error' ? 'text-[var(--nb-danger)]' : 'text-[var(--nb-text-secondary)]'
            )}
          >
            {savingState === 'saving'
              ? '保存中…'
              : savingState === 'saved'
                ? '已本地保存'
                : '保存失败'}
          </span>
        )}

        <AdaptiveGlassButtonGroup
          glassEnabled={glassEnabled}
          tempo="quick"
          aria-label="页面操作工具栏"
        >
          {page && (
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
          )}

          {page && (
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
          )}

          {/* Always-visible TOC toggle glass body (works on both active page and empty state) */}
          <AdaptiveGlassButtonGroup
            glassEnabled={glassEnabled}
            size="sm"
            material="clear"
            aria-label="目录大纲切换"
          >
            <AdaptiveGlassButtonGroupItem
              active={tocOpen}
              onClick={onToggleToc}
              aria-expanded={tocOpen}
              aria-label={tocOpen ? '收起目录大纲' : '展开目录大纲'}
              title={`${tocOpen ? '收起目录大纲' : '展开目录大纲'} (${tocShortcutLabel})`}
              className="px-3"
            >
              {tocOpen ? (
                <PanelRightClose className="size-3.5" />
              ) : (
                <PanelRightOpen className="size-3.5" />
              )}
              {'大纲'}
            </AdaptiveGlassButtonGroupItem>
          </AdaptiveGlassButtonGroup>
        </AdaptiveGlassButtonGroup>
      </div>
    </header>
  )
}

const PRESET_ICONS = ['∫', 'λ', '∑', '∂', '◈', '⌘', '✦', '✎', '📐', '📘', '⚡', '🧩']

export function PageTitleBanner({
  page,
  glassEnabled = true,
  onRename,
  onChangeIcon,
  onFocusEditor,
}: {
  page: Page
  glassEnabled?: boolean
  onRename: (name: string) => Promise<void>
  onChangeIcon: (icon: string | null) => Promise<void>
  onFocusEditor: () => void
}) {
  const [titleDraft, setTitleDraft] = useState(page.name)
  const [pickerOpen, setPickerOpen] = useState(false)

  useEffect(() => {
    setTitleDraft(page.name)
  }, [page.id, page.name])

  const commitTitle = () => {
    const trimmed = titleDraft.trim() || '未命名页面'
    if (trimmed !== page.name) {
      void onRename(trimmed)
    } else {
      setTitleDraft(page.name)
    }
  }

  return (
    <div className="mb-5 pt-7">
      <div className="relative flex items-center gap-2.5">
        {glassEnabled ? (
          <GlassPopover open={pickerOpen} onOpenChange={setPickerOpen} tempo="quick">
            <GlassPopoverTrigger
              aria-label="点击更换页面图标"
              title="点击更换页面图标"
              className="h-10 w-10 rounded-2xl px-0 text-2xl"
            >
              {page.icon || '📄'}
            </GlassPopoverTrigger>
            <GlassPopoverContent over="edge" side="bottom" align="start" className="w-60 p-3">
              <div className="flex flex-wrap gap-1.5">
                {PRESET_ICONS.map((ic) => (
                  <button
                    key={ic}
                    type="button"
                    onClick={() => {
                      setPickerOpen(false)
                      void onChangeIcon(ic)
                    }}
                    className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-xl text-base transition-colors hover:bg-black/10 dark:hover:bg-white/15"
                  >
                    {ic}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    setPickerOpen(false)
                    void onChangeIcon(null)
                  }}
                  className="h-8 cursor-pointer rounded-xl px-2.5 text-xs font-medium opacity-75 hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/15"
                >
                  清除
                </button>
              </div>
            </GlassPopoverContent>
          </GlassPopover>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setPickerOpen((v) => !v)}
              title="点击更换页面图标"
              className="nb-glass-micro flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-xl text-2xl"
            >
              {page.icon || '📄'}
            </button>
            {pickerOpen && (
              <div className="absolute top-12 left-0 z-20 flex flex-wrap gap-1 rounded-2xl border border-[var(--nb-border)] bg-[var(--nb-bg)] p-2 shadow-lg">
                {PRESET_ICONS.map((ic) => (
                  <button
                    key={ic}
                    type="button"
                    onClick={() => {
                      setPickerOpen(false)
                      void onChangeIcon(ic)
                    }}
                    className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-base hover:bg-[var(--nb-surface-hover)]"
                  >
                    {ic}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    setPickerOpen(false)
                    void onChangeIcon(null)
                  }}
                  className="h-8 cursor-pointer rounded-lg px-2 text-xs text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
                >
                  清除
                </button>
              </div>
            )}
          </>
        )}

        <input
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

      <div className="mt-2 flex items-center gap-3 pl-12 text-[11.5px] text-[var(--nb-muted)]">
        <span className="font-mono opacity-80">ID: {page.id}</span>
        <span>·</span>
        <span>v{page.version}</span>
      </div>
    </div>
  )
}
