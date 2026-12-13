import { ChevronDown, ChevronUp, CornerDownRight, Search, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { PageFindMatch } from '@/lib/types'
import { FloatingGlassPanel } from './GlassSurface'

export interface PageFindBarProps {
  open: boolean
  focusSignal?: number
  glassEnabled: boolean
  query: string
  matches: PageFindMatch[]
  activeIndex: number
  loading: boolean
  onQueryChange: (q: string) => void
  onPrev: () => void
  onNext: () => void
  onClose: () => void
}

export function PageFindBar({
  open,
  focusSignal = 0,
  glassEnabled,
  query,
  matches,
  activeIndex,
  loading,
  onQueryChange,
  onPrev,
  onNext,
  onClose,
}: PageFindBarProps) {
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
    }
  }, [open, focusSignal])

  if (!open) return null

  const activeMatch = activeIndex >= 0 && activeIndex < matches.length ? matches[activeIndex] : null
  const piercedFold = (activeMatch?.ancestor_block_ids?.length ?? 0) > 0

  return (
    <div className="pointer-events-none fixed top-14 right-6 z-40">
      <FloatingGlassPanel
        glassEnabled={glassEnabled}
        tint={0.82}
        blur={10}
        className="pointer-events-auto flex flex-col gap-1.5 rounded-2xl px-3 py-2 shadow-xl"
      >
        <div className="flex items-center gap-1.5">
          <Search className="size-4 shrink-0 text-[var(--nb-muted)]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                onClose()
              } else if (e.key === 'Enter') {
                e.preventDefault()
                if (e.shiftKey) onPrev()
                else onNext()
              }
            }}
            placeholder="页内查找（自动穿透折叠块）…"
            className="h-7 w-56 bg-transparent text-[13px] text-[var(--nb-text)] outline-none placeholder:text-[var(--nb-muted)]"
          />

          <span className="min-w-[46px] text-right font-mono text-[11.5px] text-[var(--nb-muted)]">
            {loading
              ? '…'
              : query.trim() === ''
                ? ''
                : matches.length === 0
                  ? '0 / 0'
                  : `${activeIndex + 1} / ${matches.length}`}
          </span>

          <div className="flex items-center gap-0.5 border-l border-black/10 pl-1.5 dark:border-white/10">
            <button
              type="button"
              onClick={onPrev}
              disabled={matches.length === 0}
              title="上一个匹配 (Shift+Enter)"
              className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--nb-text)] hover:bg-black/8 disabled:cursor-not-allowed disabled:opacity-30 dark:hover:bg-white/10"
            >
              <ChevronUp className="size-4" />
            </button>
            <button
              type="button"
              onClick={onNext}
              disabled={matches.length === 0}
              title="下一个匹配 (Enter)"
              className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--nb-text)] hover:bg-black/8 disabled:cursor-not-allowed disabled:opacity-30 dark:hover:bg-white/10"
            >
              <ChevronDown className="size-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="关闭 (Esc)"
              className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/10"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>

        {piercedFold && (
          <div className="flex items-center gap-1 pl-5 text-[11px] text-[var(--nb-accent)]">
            <CornerDownRight className="size-3" />
            <span>命中位于折叠块内，已自动展开定位</span>
          </div>
        )}
      </FloatingGlassPanel>
    </div>
  )
}
