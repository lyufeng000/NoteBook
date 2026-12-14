import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  extractHexFromCssColor,
  loadRecentColors,
  normalizeHexColor,
  pushRecentColor,
  type CustomColorBucket,
} from '@/lib/colors'
import { cn } from '@/lib/utils'

export interface CustomColorControlProps {
  value?: string
  defaultHex?: string
  bucket: CustomColorBucket
  label?: string
  compact?: boolean
  liveApply?: boolean
  onApply: (hex: string) => void
  className?: string
}

export function CustomColorControl({
  value = '',
  defaultHex = '#2563eb',
  bucket,
  label,
  compact = false,
  liveApply = false,
  onApply,
  className,
}: CustomColorControlProps) {
  const resolvedValueHex = extractHexFromCssColor(value) ?? normalizeHexColor(defaultHex) ?? '#2563eb'
  const [draft, setDraft] = useState(resolvedValueHex)
  const [recentColors, setRecentColors] = useState<string[]>(() => loadRecentColors(bucket))

  useEffect(() => {
    const next = extractHexFromCssColor(value)
    setDraft(next ?? normalizeHexColor(defaultHex) ?? '#2563eb')
  }, [value, defaultHex])

  useEffect(() => {
    setRecentColors(loadRecentColors(bucket))
  }, [bucket])

  const parsedDraft = normalizeHexColor(draft)
  const pickerHex = parsedDraft ?? resolvedValueHex

  const commitHex = (rawHex: string) => {
    const hex = normalizeHexColor(rawHex)
    if (!hex) return
    setDraft(hex)
    setRecentColors(pushRecentColor(bucket, hex))
    onApply(hex)
  }

  return (
    <div className={cn('min-w-0 space-y-1.5', className)} data-allow-focus="true">
      {label && (
        <div className="text-[11px] font-medium text-[var(--nb-muted)]">{label}</div>
      )}

      <div className="flex items-center gap-1.5" data-allow-focus="true">
        {/* 1:1 native color wheel swatch */}
        <label
          data-allow-focus="true"
          title="打开系统取色器"
          className={cn(
            'relative block aspect-square shrink-0 cursor-pointer overflow-hidden rounded-lg border border-black/15 shadow-2xs transition-transform hover:scale-105 dark:border-white/20',
            compact ? 'h-7 w-7' : 'h-8 w-8'
          )}
          style={{ backgroundColor: pickerHex }}
        >
          <input
            type="color"
            data-allow-focus="true"
            aria-label={label ? `${label}取色器` : '系统取色器'}
            value={pickerHex}
            onMouseDown={(e) => e.stopPropagation()}
            onChange={(e) => {
              const hex = normalizeHexColor(e.target.value)
              if (!hex) return
              setDraft(hex)
              if (liveApply) {
                onApply(hex)
              }
            }}
            onBlur={(e) => {
              const hex = normalizeHexColor(e.target.value)
              if (hex) {
                setRecentColors(pushRecentColor(bucket, hex))
                if (!liveApply && hex !== extractHexFromCssColor(value)) {
                  onApply(hex)
                }
              }
            }}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          />
        </label>

        {/* Hex input */}
        <input
          type="text"
          data-allow-focus="true"
          spellCheck={false}
          maxLength={9}
          value={draft}
          placeholder="#2563EB"
          aria-label={label ? `${label}十六进制` : '十六进制颜色'}
          onMouseDown={(e) => e.stopPropagation()}
          onChange={(e) => {
            const val = e.target.value
            setDraft(val)
            if (liveApply) {
              const hex = normalizeHexColor(val)
              if (hex) onApply(hex)
            }
          }}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter') {
              e.preventDefault()
              if (parsedDraft) commitHex(parsedDraft)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              ;(e.currentTarget as HTMLInputElement).blur()
            }
          }}
          className={cn(
            'min-w-0 flex-1 rounded-lg border border-[var(--nb-border)] bg-[var(--nb-bg)] px-2 font-mono text-xs text-[var(--nb-text)] outline-none focus:border-[var(--nb-accent)]',
            compact ? 'h-7' : 'h-8'
          )}
        />

        {/* 1:1 Apply button */}
        <button
          type="button"
          data-allow-focus="true"
          disabled={!parsedDraft}
          title="应用自定义颜色"
          aria-label="应用自定义颜色"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => {
            if (parsedDraft) commitHex(parsedDraft)
          }}
          className={cn(
            'flex aspect-square shrink-0 cursor-pointer items-center justify-center rounded-lg transition-opacity disabled:cursor-not-allowed disabled:opacity-35',
            compact ? 'h-7 w-7' : 'h-8 w-8',
            parsedDraft
              ? 'bg-blue-600 text-white hover:brightness-110'
              : 'border border-[var(--nb-border)] bg-[var(--nb-surface)] text-[var(--nb-muted)]'
          )}
        >
          <Check className="h-3.5 w-3.5" />
        </button>
      </div>

      {recentColors.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5" data-allow-focus="true">
          <span className="text-[10.5px] text-[var(--nb-muted)]">最近</span>
          {recentColors.map((hex) => {
            const isSelected = extractHexFromCssColor(value) === hex
            return (
              <button
                key={hex}
                type="button"
                data-allow-focus="true"
                title={hex}
                aria-label={`使用最近颜色 ${hex}`}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => commitHex(hex)}
                style={{ backgroundColor: hex }}
                className={cn(
                  'aspect-square h-5 w-5 shrink-0 cursor-pointer rounded-full border border-black/15 transition-transform hover:scale-110 dark:border-white/20',
                  isSelected &&
                    'ring-2 ring-[var(--nb-accent)] ring-offset-1 dark:ring-offset-neutral-900'
                )}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}
