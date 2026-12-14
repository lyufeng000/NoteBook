import { ChevronRight, ListTree, PanelRightClose } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { TocItem } from '@/lib/types'
import { cn } from '@/lib/utils'
import { AdaptiveGlassButton } from './GlassSurface'

export interface TocSidebarProps {
  open: boolean
  width?: number
  glassEnabled: boolean
  reducedMotion?: boolean
  shortcutLabel?: string
  items: TocItem[]
  activeBlockId: string | null
  onSelectHeading: (item: TocItem) => void
  onCollapse: () => void
}

export function TocSidebar({
  open,
  width = 256,
  glassEnabled,
  reducedMotion = false,
  shortcutLabel = 'Ctrl+Shift+O',
  items,
  activeBlockId,
  onSelectHeading,
  onCollapse,
}: TocSidebarProps) {
  const asideRef = useRef<HTMLElement>(null)
  const [glassSettled, setGlassSettled] = useState(open)

  useEffect(() => {
    const el = asideRef.current as (HTMLElement & { inert: boolean }) | null
    if (el) el.inert = !open
  }, [open])

  useEffect(() => {
    if (!open) {
      setGlassSettled(false)
      return
    }
    if (reducedMotion) {
      setGlassSettled(true)
      return
    }
    const timer = window.setTimeout(() => setGlassSettled(true), 260)
    return () => window.clearTimeout(timer)
  }, [open, reducedMotion])

  const glassActive = glassEnabled && open && glassSettled

  return (
    <aside
      ref={asideRef}
      aria-label="目录大纲"
      aria-hidden={!open}
      style={{ width: open ? `${width}px` : '0px' }}
      className={cn(
        'nb-chrome-toc h-full shrink-0 overflow-hidden text-[var(--nb-text)]',
        reducedMotion
          ? 'transition-none'
          : 'transition-[width] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
        open ? 'border-l border-[var(--nb-border)]' : 'pointer-events-none border-l-0'
      )}
    >
      {/* Fixed-width inner column avoids text wrapping jitter while sliding (mirrored with Sidebar) */}
      <div
        style={{ width: `${width}px` }}
        className={cn(
          'flex h-full flex-col',
          reducedMotion
            ? 'transition-none'
            : 'transition-[transform,opacity] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
          open ? 'translate-x-0 opacity-100' : 'translate-x-3 opacity-0'
        )}
      >
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--nb-border)] px-3 text-[12px] font-semibold tracking-wide text-[var(--nb-muted)]">
          <div className="flex items-center gap-2">
            <ListTree className="size-3.5" />
            <span>目录大纲</span>
            {items.length > 0 && (
              <span className="nb-glass-chip rounded-full px-1.5 py-0.5 font-mono text-[10.5px] font-normal text-[var(--nb-text-secondary)]">
                {items.length}
              </span>
            )}
          </div>

          {open && (
            <AdaptiveGlassButton
              glassEnabled={glassActive}
              material="clear"
              size="sm"
              pull={true}
              onClick={onCollapse}
              title={`收起目录大纲 (${shortcutLabel})`}
              aria-label="收起目录大纲"
              aria-expanded={true}
              data-toc-toggle="true"
              className="aspect-square! h-8! w-8! min-w-8! shrink-0! p-0! [&_svg]:size-3.5!"
            >
              <PanelRightClose className="size-3.5" />
            </AdaptiveGlassButton>
          )}
        </div>

        <nav className="nb-scroll min-h-0 flex-1 overflow-y-auto px-2.5 py-3">
          {items.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs leading-relaxed text-[var(--nb-muted)]">
              当前页面暂无 H1–H4 标题
              <div className="mt-1 opacity-75">输入 # 至 #### 自动生成目录</div>
            </div>
          ) : (
            <ul className="space-y-0.5">
              {items.map((item) => {
                const isActive = item.blockId === activeBlockId
                const indentPx = (item.level - 1) * 12
                return (
                  <li key={item.blockId}>
                    <button
                      type="button"
                      tabIndex={open ? 0 : -1}
                      onClick={() => onSelectHeading(item)}
                      style={{ paddingLeft: `${10 + indentPx}px` }}
                      title={item.text}
                      className={cn(
                        'group flex w-full cursor-pointer items-center gap-1.5 rounded-xl border border-transparent py-1.5 pr-2 text-left text-[12.5px] leading-snug transition-all',
                        isActive
                          ? 'nb-glass-active font-medium text-[var(--nb-accent)]'
                          : 'text-[var(--nb-text-secondary)] hover:bg-black/[0.04] hover:text-[var(--nb-text)] dark:hover:bg-white/[0.07]'
                      )}
                    >
                      {item.isToggle && (
                        <ChevronRight
                          className={cn(
                            'size-3 shrink-0 text-[var(--nb-muted)] transition-transform',
                            !item.collapsed && 'rotate-90'
                          )}
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate">{item.text || '未命名标题'}</span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--nb-muted)] opacity-0 transition-opacity group-hover:opacity-75">
                        H{item.level}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </nav>
      </div>
    </aside>
  )
}
