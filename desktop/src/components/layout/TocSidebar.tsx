import { ChevronRight, ListTree } from 'lucide-react'
import type { TocItem } from '@/lib/types'
import { cn } from '@/lib/utils'

export interface TocSidebarProps {
  items: TocItem[]
  activeBlockId: string | null
  onSelectHeading: (item: TocItem) => void
}

export function TocSidebar({ items, activeBlockId, onSelectHeading }: TocSidebarProps) {
  return (
    <aside
      aria-label="目录大纲"
      className="flex h-full w-60 shrink-0 flex-col border-l border-[var(--nb-border)] bg-[var(--nb-sidebar-bg)]/55 text-[var(--nb-text)]"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--nb-border)] px-3.5 text-[12px] font-semibold tracking-wide text-[var(--nb-muted)]">
        <ListTree className="size-3.5" />
        <span>目录大纲</span>
        {items.length > 0 && (
          <span className="ml-auto rounded-full bg-[var(--nb-surface)] px-1.5 py-0.5 text-[11px] font-normal">
            {items.length}
          </span>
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
                    onClick={() => onSelectHeading(item)}
                    style={{ paddingLeft: `${8 + indentPx}px` }}
                    title={item.text}
                    className={cn(
                      'group flex w-full cursor-pointer items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-[12.5px] leading-snug transition-colors',
                      isActive
                        ? 'bg-[var(--nb-accent-soft)] font-medium text-[var(--nb-accent)]'
                        : 'text-[var(--nb-text-secondary)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]'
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
                    <span className="shrink-0 font-mono text-[10px] text-[var(--nb-muted)] opacity-0 transition-opacity group-hover:opacity-70">
                      H{item.level}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </nav>
    </aside>
  )
}
