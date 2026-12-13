import type { HTMLAttributes, ReactNode } from 'react'
import { GlassCard } from '@/components/liquid-glass'
import { cn } from '@/lib/utils'

export interface FloatingGlassSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  enabled: boolean
  children: ReactNode
  blur?: number
  tint?: number
  className?: string
}

/**
 * Adaptive floating surface for editor overlays (Slash menu, Bubble toolbar,
 * Block action menu, HTML embed control bar, Math popover).
 * Uses Liquid Glass UI (`GlassCard`) when `config.appearance.liquid_glass_enabled` is true,
 * and gracefully degrades to crisp frosted CSS when disabled.
 */
export function FloatingGlassSurface({
  enabled,
  children,
  blur = 8,
  tint = 0.86,
  className,
  ...rest
}: FloatingGlassSurfaceProps) {
  if (enabled) {
    return (
      <GlassCard
        blur={blur}
        tint={tint}
        className={cn(
          'rounded-2xl border border-black/10 dark:border-white/15 text-[var(--nb-text,#0f172a)] dark:text-[var(--nb-text,#f1f5f9)]',
          className
        )}
        {...rest}
      >
        {children}
      </GlassCard>
    )
  }

  return (
    <div
      className={cn(
        'rounded-2xl border border-neutral-200/90 bg-white/95 text-neutral-900 shadow-lg backdrop-blur-md dark:border-neutral-700/80 dark:bg-neutral-900/95 dark:text-neutral-100',
        className
      )}
      {...rest}
    >
      {children}
    </div>
  )
}
