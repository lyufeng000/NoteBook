import { useEffect, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react'
import { GlassCard, type GlassCardProps } from '@/components/liquid-glass/glass-card'
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from '@/components/liquid-glass/glass-dialog'
import { GlassButton, type GlassButtonProps } from '@/components/liquid-glass/glass-button'
import { cn } from '@/lib/utils'

/**
 * Floating surface that renders Liquid Glass when enabled,
 * and degrades cleanly to crisp pure CSS frosted surface when disabled in Settings.
 */
export function FloatingGlassPanel({
  glassEnabled,
  className,
  children,
  tint = 0.78,
  blur = 8,
  optics,
  style,
  ...rest
}: {
  glassEnabled: boolean
  className?: string
  children?: ReactNode
  tint?: number
  blur?: number
  optics?: GlassCardProps['optics']
  style?: CSSProperties
} & Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'children' | 'style'>) {
  if (!glassEnabled) {
    return (
      <div
        className={cn(
          'rounded-2xl border border-[var(--nb-border)] bg-[var(--nb-bg)]/95 text-[var(--nb-text)] shadow-[0_20px_50px_rgba(0,0,0,0.16)] backdrop-blur-md dark:shadow-[0_20px_50px_rgba(0,0,0,0.45)]',
          className
        )}
        style={style}
        {...rest}
      >
        {children}
      </div>
    )
  }

  return (
    <GlassCard
      tint={tint}
      blur={blur}
      optics={optics}
      className={cn('text-[var(--nb-text)]', className)}
      style={style}
      {...rest}
    >
      {children}
    </GlassCard>
  )
}

/**
 * Modal dialog wrapper that uses Liquid GlassDialog when glassEnabled is true,
 * and clean pure-CSS accessible dialog backdrop/pane when degraded.
 */
export function AdaptiveGlassDialog({
  open,
  onOpenChange,
  glassEnabled,
  title,
  description,
  maxWidthClass = 'w-[min(42rem,calc(100vw-2rem))]',
  children,
  footer,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  glassEnabled: boolean
  title: ReactNode
  description?: ReactNode
  maxWidthClass?: string
  children: ReactNode
  footer?: ReactNode
}) {
  useEffect(() => {
    if (glassEnabled || !open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onOpenChange(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [glassEnabled, open, onOpenChange])

  if (!glassEnabled) {
    if (!open) return null
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onOpenChange(false)
        }}
      >
        <div
          className={cn(
            'flex max-h-[calc(100dvh-2.5rem)] flex-col overflow-hidden rounded-2xl border border-[var(--nb-border)] bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-2xl',
            maxWidthClass
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-[var(--nb-border)] px-6 py-4">
            <div className="min-w-0">
              <h2 className="text-[16px] font-semibold leading-snug text-[var(--nb-text)]">
                {title}
              </h2>
              {description && (
                <p className="mt-0.5 text-xs text-[var(--nb-muted)]">{description}</p>
              )}
            </div>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
              aria-label="关闭"
            >
              ✕
            </button>
          </div>
          <div className="nb-scroll min-h-0 flex-1 overflow-y-auto px-6 py-4">{children}</div>
          {footer && (
            <div className="flex items-center justify-end gap-2 border-t border-[var(--nb-border)] px-6 py-3.5">
              {footer}
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <GlassDialog open={open} onOpenChange={onOpenChange}>
      <GlassDialogContent
        dim={0.32}
        tint={0.76}
        blur={12}
        className={cn(
          'z-50 max-h-[calc(100dvh-2.5rem)] rounded-[28px] p-0',
          maxWidthClass
        )}
      >
        <div className="flex max-h-[calc(100dvh-2.5rem)] w-full flex-col overflow-hidden rounded-[28px]">
          <div className="flex items-start justify-between gap-4 border-b border-black/8 px-6 py-4 dark:border-white/10">
            <div className="min-w-0">
              <GlassDialogTitle className="text-[16px] font-semibold">
                {title}
              </GlassDialogTitle>
              {description && (
                <GlassDialogDescription className="mt-1 text-xs opacity-70">
                  {description}
                </GlassDialogDescription>
              )}
            </div>
            <GlassDialogClose
              variant="quiet"
              className="h-8 w-8 shrink-0 px-0 text-sm"
              aria-label="关闭"
            >
              ✕
            </GlassDialogClose>
          </div>
          <div className="nb-scroll min-h-0 flex-1 overflow-y-auto px-6 py-4">
            {children}
          </div>
          {footer && (
            <GlassDialogFooter
              stack={false}
              className="mx-0 mt-0 flex-nowrap items-center justify-end gap-2 border-t border-black/8 px-6 py-3 *:grow-0 *:basis-auto dark:border-white/10"
            >
              {footer}
            </GlassDialogFooter>
          )}
        </div>
      </GlassDialogContent>
    </GlassDialog>
  )
}

/**
 * Action button using GlassButton when glassEnabled is true, clean native button when degraded.
 */
export function AdaptiveActionButton({
  glassEnabled,
  variant = 'default',
  size = 'sm',
  className,
  children,
  onClick,
  disabled,
  title,
}: {
  glassEnabled: boolean
  variant?: 'default' | 'primary' | 'danger'
  size?: GlassButtonProps['size']
  className?: string
  children?: ReactNode
  onClick?: () => void
  disabled?: boolean
  title?: string
}) {
  const variantClasses =
    variant === 'primary'
      ? 'bg-[var(--nb-accent)] text-white hover:brightness-105'
      : variant === 'danger'
        ? 'text-[var(--nb-danger)] hover:bg-red-500/10'
        : ''

  if (!glassEnabled) {
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        title={title}
        className={cn(
          'inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[var(--nb-border)] bg-[var(--nb-surface)] px-3.5 text-[13px] font-medium text-[var(--nb-text)] transition-colors hover:bg-[var(--nb-surface-hover)] disabled:cursor-not-allowed disabled:opacity-45',
          variant === 'primary' &&
            'border-transparent bg-[var(--nb-accent)] text-white hover:brightness-110',
          variant === 'danger' &&
            'border-red-500/30 bg-red-500/8 text-[var(--nb-danger)] hover:bg-red-500/15',
          className
        )}
      >
        {children}
      </button>
    )
  }

  return (
    <GlassButton
      size={size}
      material={variant === 'primary' ? 'tinted' : 'clear'}
      pull={false}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(variantClasses, className)}
    >
      {children}
    </GlassButton>
  )
}
