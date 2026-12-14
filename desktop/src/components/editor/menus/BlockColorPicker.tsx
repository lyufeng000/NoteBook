import { CustomColorControl } from '@/components/layout/CustomColorControl'
import { isCustomHexColor } from '@/lib/colors'
import type { BlockBgColor } from '@/lib/types'
import { BLOCK_BG_COLORS } from '../extensions/quoteBlock'

export interface BlockBgColorPaletteProps {
  value: BlockBgColor | string
  onSelect: (bgColor: BlockBgColor) => void
  defaultHex?: string
  compactHeader?: boolean
}

/**
 * Shared preset + custom hex color palette for Quote, Callout, CodeBlock, and MathBlock.
 */
export function BlockBgColorPalette({
  value,
  onSelect,
  defaultHex = '#2563eb',
  compactHeader = false,
}: BlockBgColorPaletteProps) {
  const isCustom = isCustomHexColor(value)

  return (
    <div className="space-y-2">
      <div
        className={
          compactHeader
            ? 'text-[10px] font-semibold uppercase tracking-wider opacity-55'
            : 'text-[11px] font-medium opacity-65'
        }
      >
        背景底色
      </div>

      <div className="flex flex-wrap gap-1.5">
        {BLOCK_BG_COLORS.map((c) => (
          <button
            key={c.value}
            type="button"
            title={c.label}
            aria-label={`选择底色：${c.label}`}
            onClick={() => onSelect(c.value)}
            className={`h-5 w-5 cursor-pointer rounded-full border transition-transform hover:scale-110 ${c.swatchClass} ${
              value === c.value
                ? 'ring-2 ring-[var(--nb-accent)] ring-offset-1 dark:ring-offset-neutral-900'
                : ''
            }`}
          />
        ))}
      </div>

      <CustomColorControl
        compact
        bucket="blockBg"
        label="自定义底色"
        value={isCustom ? value : ''}
        defaultHex={defaultHex}
        onApply={(hex) => onSelect(hex as BlockBgColor)}
      />
    </div>
  )
}
