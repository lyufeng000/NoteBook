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

  useEffect(() => {
    if (!open) return
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [open, onClose])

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
      className="relative z-[45] flex shrink-0 flex-col items-end gap-1.5 border-b border-[var(--nb-border)] bg-[var(--nb-bg)]/95 px-3 py-1.5 backdrop-blur-md"
    >
      <div className="flex w-full flex-wrap items-center justify-end gap-2">
        <AdaptiveGlassInput
          glassEnabled={glassEnabled}
          size="sm"
          start={<Search className="size-3.5" />}
          clearable
          clearLabel="清空查找"
          value={query}
          onValueChange={(val) => onQueryChange(val)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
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
          className="w-full max-w-[280px] min-w-[160px] flex-1 sm:w-64 sm:flex-initial"
        />

        {countText && (
          <span
            aria-live="polite"
            className="shrink-0 whitespace-nowrap rounded-full bg-black/[0.04] px-2 py-0.5 font-mono text-[11.5px] tabular-nums text-[var(--nb-muted)] dark:bg-white/[0.08]"
          >
            {countText}
          </span>
        )}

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
        <div className="flex items-center gap-1.5 rounded-full border border-[var(--nb-accent)]/25 bg-[var(--nb-accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--nb-accent-text)] backdrop-blur-md">
          <CornerDownRight className="size-3 shrink-0" />
          <span>已自动展开折叠块以定位匹配项</span>
        </div>
      )}
    </div>
  )
}
