import type { CSSProperties, HTMLAttributes, ReactNode } from 'react'
import {
  AdaptiveActionButton,
  AdaptiveGlassActionButton,
  AdaptiveGlassButton,
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
  AdaptiveGlassInput,
  AdaptiveGlassSelect,
  AdaptiveGlassTabs,
  FloatingGlassPanel,
  GlassActionButton,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassCard,
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuSeparator,
  GlassDropdownMenuTrigger,
  GlassInput,
  GlassPopover,
  GlassPopoverClose,
  GlassPopoverContent,
  GlassPopoverDescription,
  GlassPopoverTitle,
  GlassPopoverTrigger,
  GlassSelect,
  GlassTabs,
} from '@/components/layout/GlassSurface'
import type { GlassOptics } from '@/components/liquid-glass/glass-layer'
import { cn } from '@/lib/utils'

export {
  AdaptiveActionButton,
  AdaptiveGlassActionButton,
  AdaptiveGlassButton,
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
  AdaptiveGlassInput,
  AdaptiveGlassSelect,
  AdaptiveGlassTabs,
  FloatingGlassPanel,
  GlassActionButton,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassCard,
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuSeparator,
  GlassDropdownMenuTrigger,
  GlassInput,
  GlassPopover,
  GlassPopoverClose,
  GlassPopoverContent,
  GlassPopoverDescription,
  GlassPopoverTitle,
  GlassPopoverTrigger,
  GlassSelect,
  GlassTabs,
}

export interface FloatingGlassSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  enabled: boolean
  children: ReactNode
  blur?: number
  tint?: number
  live?: boolean
  optics?: GlassOptics
  style?: CSSProperties
  className?: string
}

/**
 * Adaptive floating surface backed directly by the unmodified official `GlassCard`
 * (via `FloatingGlassPanel`) when `enabled === true`, and a zero-`<canvas>` pure CSS
 * fallback when `enabled === false`.
 */
export function FloatingGlassSurface({
  enabled,
  children,
  blur,
  tint,
  live,
  optics,
  className,
  style,
  ...rest
}: FloatingGlassSurfaceProps) {
  return (
    <FloatingGlassPanel
      glassEnabled={enabled}
      blur={blur}
      tint={tint}
      live={live}
      optics={optics}
      className={cn('rounded-[24px] text-[var(--nb-text)]', className)}
      style={style}
      {...rest}
    >
      {children}
    </FloatingGlassPanel>
  )
}
