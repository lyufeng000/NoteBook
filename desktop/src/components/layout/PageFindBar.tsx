import { ChevronDown, ChevronUp, CornerDownRight, Search, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { PageFindMatch } from '@/lib/types'
import {
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
  AdaptiveGlassInput,
} from './GlassSurface'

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
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      const input = containerRef.current?.querySelector<HTMLInputElement>('input')
      input?.focus()
      input?.select()
    }, 20)
    return () => window.clearTimeout(timer)
  }, [open, focusSignal])

  if (!open) return null

  const activeMatch = activeIndex >= 0 && activeIndex < matches.length ? matches[activeIndex] : null
  const piercedFold = (activeMatch?.ancestor_block_ids?.length ?? 0) > 0
  const countText = loading
    ? '…'
    : query.trim() === ''
      ? ''
      : matches.length === 0
        ? '0 / 0'
        : `${activeIndex + 1} / ${matches.length}`

  return (
    <div
      ref={containerRef}
      className="pointer-events-none absolute top-14 right-5 z-30 flex flex-col items-end gap-1.5"
    >
      <div className="pointer-events-auto flex items-center gap-2">
        <AdaptiveGlassInput
          glassEnabled={glassEnabled}
          size="sm"
          start={<Search className="size-3.5" />}
          end={
            countText ? (
              <span className="shrink-0 font-mono text-[11px] tabular-nums opacity-70">
                {countText}
              </span>
            ) : undefined
          }
          clearable
          clearLabel="清空查找"
          value={query}
          onValueChange={(val) => onQueryChange(val)}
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
          className="w-72"
        />

        <AdaptiveGlassButtonGroup
          glassEnabled={glassEnabled}
          size="sm"
          material="clear"
          aria-label="页内查找跳转"
        >
          <AdaptiveGlassButtonGroupItem
            onClick={onPrev}
            disabled={matches.length === 0}
            title="上一个匹配 (Shift+Enter)"
            aria-label="上一个匹配"
            className="aspect-square! h-7! w-7! min-w-7! p-0!"
          >
            <ChevronUp className="size-4" />
          </AdaptiveGlassButtonGroupItem>
          <AdaptiveGlassButtonGroupItem
            onClick={onNext}
            disabled={matches.length === 0}
            title="下一个匹配 (Enter)"
            aria-label="下一个匹配"
            className="aspect-square! h-7! w-7! min-w-7! p-0!"
          >
            <ChevronDown className="size-4" />
          </AdaptiveGlassButtonGroupItem>
          <AdaptiveGlassButtonGroupSeparator className="mx-0!" />
          <AdaptiveGlassButtonGroupItem
            onClick={onClose}
            title="关闭查找 (Esc)"
            aria-label="关闭页内查找"
            className="aspect-square! h-7! w-7! min-w-7! p-0!"
          >
            <X className="size-4" />
          </AdaptiveGlassButtonGroupItem>
        </AdaptiveGlassButtonGroup>
      </div>

      {piercedFold && (
        <div className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-[var(--nb-accent)]/25 bg-[var(--nb-accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--nb-accent-text)] backdrop-blur-md">
          <CornerDownRight className="size-3 shrink-0" />
          <span>已自动展开折叠块以定位匹配项</span>
        </div>
      )}
    </div>
  )
}
