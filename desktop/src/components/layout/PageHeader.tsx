import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  History,
  ListTree,
  Maximize2,
  Minimize2,
  PanelLeftOpen,
  Pin,
  PinOff,
  Search,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Group, Page, PageBreadcrumb } from '@/lib/types'
import { cn } from '@/lib/utils'

export interface PageHeaderProps {
  page: Page | null
  group: Group | null
  breadcrumbs: PageBreadcrumb[]
  sidebarOpen: boolean
  tocOpen: boolean
  canGoBack: boolean
  canGoForward: boolean
  savingState: 'idle' | 'saving' | 'saved' | 'error'
  onToggleSidebar: () => void
  onToggleToc: () => void
  onGoBack: () => void
  onGoForward: () => void
  onNavigatePage: (pageId: string) => void
  onTogglePin: () => void
  onToggleFullWidth: () => void
  onExpandAll: () => void
  onCollapseAll: () => void
  onOpenPageFind: () => void
  onOpenSnapshots: () => void
}

export function PageHeader({
  page,
  group,
  breadcrumbs,
  sidebarOpen,
  tocOpen,
  canGoBack,
  canGoForward,
  savingState,
  onToggleSidebar,
  onToggleToc,
  onGoBack,
  onGoForward,
  onNavigatePage,
  onTogglePin,
  onToggleFullWidth,
  onExpandAll,
  onCollapseAll,
  onOpenPageFind,
  onOpenSnapshots,
}: PageHeaderProps) {
  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--nb-border)] bg-[var(--nb-bg)] px-3 select-none">
      {/* Left: sidebar toggle + history nav + breadcrumbs */}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {!sidebarOpen && (
          <button
            type="button"
            onClick={onToggleSidebar}
            title="展开左侧栏"
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
          >
            <PanelLeftOpen className="size-4" />
          </button>
        )}

        <div className="mr-1 flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={onGoBack}
            disabled={!canGoBack}
            title="后退 (Alt+← 或鼠标后退键)"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] transition-colors hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)] disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ArrowLeft className="size-4" />
          </button>
          <button
            type="button"
            onClick={onGoForward}
            disabled={!canGoForward}
            title="前进 (Alt+→ 或鼠标前进键)"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] transition-colors hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)] disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ArrowRight className="size-4" />
          </button>
        </div>

        {/* Breadcrumbs */}
        <nav aria-label="页面路径" className="flex min-w-0 items-center gap-1 text-[13px]">
          {group && (
            <>
              <span className="shrink-0 truncate max-w-[120px] text-[var(--nb-muted)]">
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
                    'flex max-w-[200px] items-center gap-1 truncate rounded px-1.5 py-0.5 text-left transition-colors',
                    isLast
                      ? 'cursor-default font-medium text-[var(--nb-text)]'
                      : 'cursor-pointer text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]'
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

      {/* Right: status + view & fold & snapshots & TOC controls */}
      {page && (
        <div className="flex shrink-0 items-center gap-0.5">
          {savingState !== 'idle' && (
            <span
              className={cn(
                'mr-2 text-[11.5px]',
                savingState === 'error' ? 'text-[var(--nb-danger)]' : 'text-[var(--nb-muted)]'
              )}
            >
              {savingState === 'saving'
                ? '保存中…'
                : savingState === 'saved'
                  ? '已本地保存'
                  : '保存失败'}
            </span>
          )}

          <button
            type="button"
            onClick={onOpenPageFind}
            title="页内查找（穿透折叠块，Ctrl+F）"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
          >
            <Search className="size-4" />
          </button>

          <button
            type="button"
            onClick={onExpandAll}
            title="一键展开本页全部折叠块"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
          >
            <ChevronsUpDown className="size-4" />
          </button>

          <button
            type="button"
            onClick={onCollapseAll}
            title="一键折叠本页全部折叠块"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
          >
            <ChevronsDownUp className="size-4" />
          </button>

          <span className="mx-1 h-4 w-px bg-[var(--nb-border)]" />

          <button
            type="button"
            onClick={onToggleFullWidth}
            title={page.full_width ? '切换为标准居中栏宽' : '切换为宽幅阅读'}
            className={cn(
              'flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs transition-colors',
              page.full_width
                ? 'bg-[var(--nb-accent-soft)] text-[var(--nb-accent)]'
                : 'text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]'
            )}
          >
            {page.full_width ? (
              <Minimize2 className="size-3.5" />
            ) : (
              <Maximize2 className="size-3.5" />
            )}
            <span className="hidden md:inline">{page.full_width ? '宽幅' : '标准宽'}</span>
          </button>

          <button
            type="button"
            onClick={onTogglePin}
            title={page.pinned ? '取消置顶' : '置顶到常用页'}
            className={cn(
              'flex h-7 w-7 cursor-pointer items-center justify-center rounded-md transition-colors',
              page.pinned
                ? 'text-[var(--nb-accent)] hover:bg-[var(--nb-surface-hover)]'
                : 'text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]'
            )}
          >
            {page.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
          </button>

          <button
            type="button"
            onClick={onOpenSnapshots}
            title="页面历史快照与一键回滚"
            className="flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-[var(--nb-muted)] transition-colors hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
          >
            <History className="size-3.5" />
            <span className="hidden lg:inline">历史</span>
          </button>

          <button
            type="button"
            onClick={onToggleToc}
            title={tocOpen ? '隐藏目录大纲' : '显示目录大纲'}
            className={cn(
              'flex h-7 w-7 cursor-pointer items-center justify-center rounded-md transition-colors',
              tocOpen
                ? 'bg-[var(--nb-surface-active)] text-[var(--nb-text)]'
                : 'text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]'
            )}
          >
            <ListTree className="size-4" />
          </button>
        </div>
      )}
    </header>
  )
}

const PRESET_ICONS = ['∫', 'λ', '∑', '∂', '◈', '⌘', '✦', '✎', '📐', '📘', '⚡', '🧩']

export function PageTitleBanner({
  page,
  onRename,
  onChangeIcon,
  onFocusEditor,
}: {
  page: Page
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
        <button
          type="button"
          onClick={() => setPickerOpen((v) => !v)}
          title="点击更换页面图标"
          className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-xl text-2xl transition-colors hover:bg-[var(--nb-surface-hover)]"
        >
          {page.icon || '📄'}
        </button>

        {pickerOpen && (
          <div className="absolute top-12 left-0 z-20 flex flex-wrap gap-1 rounded-xl border border-[var(--nb-border)] bg-[var(--nb-bg)] p-2 shadow-lg">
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
