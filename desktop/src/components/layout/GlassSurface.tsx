import { X } from 'lucide-react'
import {
  Children,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from 'react'
import { GlassActionButton, type GlassActionButtonProps } from '@/components/liquid-glass/glass-action-button'
import { GlassButton, type GlassButtonProps } from '@/components/liquid-glass/glass-button'
import {
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassButtonGroupText,
  type GlassButtonGroupItemProps,
  type GlassButtonGroupProps,
} from '@/components/liquid-glass/glass-button-group'
import { GlassCard, type GlassCardProps } from '@/components/liquid-glass/glass-card'
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from '@/components/liquid-glass/glass-dialog'
import {
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuSeparator,
  GlassDropdownMenuTrigger,
} from '@/components/liquid-glass/glass-dropdown-menu'
import { GlassInput, type GlassInputProps } from '@/components/liquid-glass/glass-input'
import {
  GlassPopover,
  GlassPopoverClose,
  GlassPopoverContent,
  GlassPopoverDescription,
  GlassPopoverTitle,
  GlassPopoverTrigger,
} from '@/components/liquid-glass/glass-popover'
import { GlassSelect, type GlassSelectOption, type GlassSelectProps } from '@/components/liquid-glass/glass-select'
import {
  GlassSlideToConfirm,
  type GlassSlideToConfirmProps,
} from '@/components/liquid-glass/glass-slide-to-confirm'
import { GlassTabs, type GlassTabOption, type GlassTabsProps } from '@/components/liquid-glass/glass-tabs'
import { cn } from '@/lib/utils'

// Re-export authentic Liquid Glass UI components so both shell & editor share one clean entry point
export {
  GlassActionButton,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassButtonGroupText,
  GlassCard,
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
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
  GlassSlideToConfirm,
  GlassTabs,
  type GlassActionButtonProps,
  type GlassButtonGroupItemProps,
  type GlassButtonGroupProps,
  type GlassButtonProps,
  type GlassCardProps,
  type GlassInputProps,
  type GlassSelectOption,
  type GlassSelectProps,
  type GlassSlideToConfirmProps,
  type GlassTabOption,
  type GlassTabsProps,
}

// ============================================================================
// Pointer vs Keyboard modality tracker for clean dialog close focus behavior
// ============================================================================

let lastInteractionWasPointer = false
let modalityTrackerInstalled = false

function ensureModalityTracker() {
  if (modalityTrackerInstalled || typeof window === 'undefined') return
  modalityTrackerInstalled = true
  window.addEventListener(
    'pointerdown',
    () => {
      lastInteractionWasPointer = true
    },
    true
  )
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Tab' || e.key === 'Enter' || e.key === ' ' || e.key.startsWith('Arrow')) {
        lastInteractionWasPointer = false
      }
    },
    true
  )
}

ensureModalityTracker()

// ============================================================================
// Authentic Liquid Glass Adaptive Wrappers
// When `glassEnabled === true`: renders the UNMODIFIED official Liquid Glass UI
// component with full native WebGL2 optics, spring `swell`, gel `pull`, `GlassSwap`,
// `reveal`, gooey droplets, liquid neck stretch, and `GlassLens`.
// When `glassEnabled === false`: renders zero-<canvas> pure CSS fallbacks.
// ============================================================================

const GroupGlassContext = createContext(true)

/**
 * Official `GlassButtonGroup` when `glassEnabled`, crisp pure-CSS toolbar when degraded.
 * Preserves full native `swell`, nested toolbar `followGlass`, `reveal` hover expansion & `GlassSwap`.
 */
export function AdaptiveGlassButtonGroup({
  glassEnabled,
  material = 'clear',
  size = 'sm',
  orientation = 'horizontal',
  className = '',
  children,
  ...rest
}: { glassEnabled: boolean } & GlassButtonGroupProps) {
  const childArray = Children.toArray(children)
  const hasNestedGroups = childArray.some(
    (child) =>
      isValidElement(child) &&
      (child.type === GlassButtonGroup || child.type === AdaptiveGlassButtonGroup)
  )

  if (hasNestedGroups) {
    if (!glassEnabled) {
      return (
        <GroupGlassContext.Provider value={false}>
          <div
            role="toolbar"
            className={cn(
              'inline-flex shrink-0 gap-2',
              orientation === 'vertical' ? 'flex-col items-stretch' : 'items-center',
              className
            )}
            {...rest}
          >
            {children}
          </div>
        </GroupGlassContext.Provider>
      )
    }

    const unwrapped = Children.map(children, (child) => {
      if (isValidElement(child) && child.type === AdaptiveGlassButtonGroup) {
        const {
          glassEnabled: _childGlass,
          material: childMaterial = 'clear',
          size: childSize = 'sm',
          ...innerProps
        } = child.props as { glassEnabled: boolean } & GlassButtonGroupProps
        return <GlassButtonGroup material={childMaterial} size={childSize} {...innerProps} />
      }
      return child
    })

    return (
      <GroupGlassContext.Provider value={true}>
        <GlassButtonGroup
          orientation={orientation}
          className={className}
          {...rest}
        >
          {unwrapped}
        </GlassButtonGroup>
      </GroupGlassContext.Provider>
    )
  }

  if (!glassEnabled) {
    return (
      <GroupGlassContext.Provider value={false}>
        <div
          role="toolbar"
          className={cn(
            'inline-flex shrink-0 items-center gap-0.5 rounded-full border border-[var(--nb-border)] bg-[var(--nb-surface)] p-0.5 text-[var(--nb-text)]',
            orientation === 'vertical' && 'flex-col items-stretch rounded-2xl',
            className
          )}
          {...rest}
        >
          {children}
        </div>
      </GroupGlassContext.Provider>
    )
  }

  return (
    <GroupGlassContext.Provider value={true}>
      <GlassButtonGroup
        material={material}
        size={size}
        orientation={orientation}
        className={className}
        {...rest}
      >
        {children}
      </GlassButtonGroup>
    </GroupGlassContext.Provider>
  )
}

/**
 * Official `GlassButtonGroupItem` (with native `reveal` & `GlassSwap`) when inside glass group,
 * clean native button when degraded. Uses concentric inset focus ring so keyboard focus never collides with rim.
 */
export function AdaptiveGlassButtonGroupItem({
  active = false,
  reveal,
  className = '',
  children,
  ...rest
}: { active?: boolean } & GlassButtonGroupItemProps) {
  const glassEnabled = useContext(GroupGlassContext)
  const focusCls =
    'focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--nb-accent)]/80 focus-visible:bg-black/[0.06] dark:focus-visible:bg-white/[0.11]'
  const activeCls = active
    ? 'bg-[var(--nb-accent-soft)] text-[var(--nb-accent-text)]'
    : ''

  if (!glassEnabled) {
    return (
      <button
        type="button"
        aria-label={rest['aria-label'] ?? reveal}
        className={cn(
          'inline-flex h-7 min-w-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium text-[var(--nb-text-secondary)] outline-none transition-colors hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)] disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5 [&_svg]:shrink-0',
          focusCls,
          activeCls,
          className
        )}
        {...rest}
      >
        {children}
      </button>
    )
  }

  return (
    <GlassButtonGroupItem
      reveal={reveal}
      className={cn(focusCls, activeCls, className)}
      {...rest}
    >
      {children}
    </GlassButtonGroupItem>
  )
}

export function AdaptiveGlassButtonGroupSeparator({ className = '' }: { className?: string }) {
  const glassEnabled = useContext(GroupGlassContext)
  if (!glassEnabled) {
    return <span aria-hidden className={cn('mx-0.5 h-3.5 w-px shrink-0 bg-[var(--nb-border)]', className)} />
  }
  return <GlassButtonGroupSeparator className={className} />
}

/**
 * Official `GlassButton` with full native `swell`, gel `pull`, and `GlassSwap` when `glassEnabled`,
 * crisp native button when degraded.
 */
export function AdaptiveGlassButton({
  glassEnabled,
  material = 'clear',
  size = 'sm',
  pull = true,
  className = '',
  children,
  icon,
  iconPosition = 'start',
  ...rest
}: { glassEnabled: boolean } & GlassButtonProps) {
  const focusCls =
    'focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--nb-accent)]/80 focus-visible:ring-offset-0'

  if (!glassEnabled) {
    const sizeCls =
      size === 'lg'
        ? 'h-12 px-6 text-[15px]'
        : size === 'md'
          ? 'h-10 px-5 text-sm'
          : 'h-8 px-4 text-[13px]'
    return (
      <button
        type="button"
        className={cn(
          'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[var(--nb-border)] bg-[var(--nb-surface)] font-semibold whitespace-nowrap text-[var(--nb-text)] outline-none transition-colors hover:bg-[var(--nb-surface-hover)] disabled:cursor-not-allowed disabled:opacity-45 [&_svg]:size-4 [&_svg]:shrink-0',
          sizeCls,
          focusCls,
          className
        )}
        {...(rest as ButtonHTMLAttributes<HTMLButtonElement>)}
      >
        {icon && iconPosition === 'start' && icon}
        {children}
        {icon && iconPosition === 'end' && icon}
      </button>
    )
  }

  return (
    <GlassButton
      material={material}
      size={size}
      pull={pull}
      icon={icon}
      iconPosition={iconPosition}
      className={cn(focusCls, className)}
      {...rest}
    >
      {children}
    </GlassButton>
  )
}

/**
 * Official `GlassActionButton` (signature gooey droplet melt + pulse swell on async actions)
 * when `glassEnabled`, clean async button when degraded.
 */
export function AdaptiveGlassActionButton({
  glassEnabled,
  onAction,
  onActionError,
  pendingLabel,
  successLabel,
  errorLabel,
  children,
  className = '',
  size = 'sm',
  material = 'clear',
  ...rest
}: { glassEnabled: boolean } & GlassActionButtonProps) {
  const [fallbackState, setFallbackState] = useState<'idle' | 'pending' | 'success' | 'error'>('idle')
  const fallbackTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (fallbackTimerRef.current !== null) {
        window.clearTimeout(fallbackTimerRef.current)
      }
    }
  }, [])

  if (!glassEnabled) {
    const scheduleReset = () => {
      if (!rest.resetAfter) return
      if (fallbackTimerRef.current !== null) {
        window.clearTimeout(fallbackTimerRef.current)
      }
      fallbackTimerRef.current = window.setTimeout(() => {
        fallbackTimerRef.current = null
        setFallbackState('idle')
      }, rest.resetAfter)
    }

    const run = async () => {
      if (fallbackState === 'pending') return
      if (fallbackTimerRef.current !== null) {
        window.clearTimeout(fallbackTimerRef.current)
        fallbackTimerRef.current = null
      }
      setFallbackState('pending')
      try {
        const res = await (onAction() as unknown as Promise<unknown>)
        if (res && typeof res === 'object' && '__nbCancelled' in res) {
          setFallbackState('idle')
          return
        }
        setFallbackState('success')
        scheduleReset()
      } catch (err) {
        setFallbackState('error')
        onActionError?.(err)
        scheduleReset()
      }
    }
    const label =
      fallbackState === 'pending'
        ? (pendingLabel ?? children)
        : fallbackState === 'success'
          ? (successLabel ?? children)
          : fallbackState === 'error'
            ? (errorLabel ?? children)
            : children
    return (
      <button
        type="button"
        title={rest.title}
        aria-label={rest['aria-label']}
        disabled={rest.disabled || fallbackState === 'pending'}
        onClick={() => void run()}
        className={cn(
          'inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[var(--nb-border)] bg-[var(--nb-surface)] px-4 text-[13px] font-semibold text-[var(--nb-text)] transition-colors hover:bg-[var(--nb-surface-hover)] disabled:cursor-not-allowed disabled:opacity-45',
          className
        )}
      >
        {rest.icon && <span className="inline-flex shrink-0 items-center">{rest.icon}</span>}
        <span>{label}</span>
      </button>
    )
  }

  return (
    <GlassActionButton
      onAction={onAction}
      onActionError={onActionError}
      pendingLabel={pendingLabel}
      successLabel={successLabel}
      errorLabel={errorLabel}
      size={size}
      material={material}
      className={className}
      {...rest}
    >
      {children}
    </GlassActionButton>
  )
}

/**
 * Official `GlassSelect` (liquid neck stretch) when `glassEnabled`, native `<select>` when degraded.
 */
export function AdaptiveGlassSelect({
  glassEnabled,
  label,
  options,
  value,
  onValueChange,
  placeholder,
  disabled,
  className = '',
  tempo = 'quick',
}: { glassEnabled: boolean } & GlassSelectProps) {
  if (!glassEnabled) {
    return (
      <label className={cn('flex flex-col gap-1.5', className)}>
        {label && <span className="text-xs font-medium text-[var(--nb-text)]">{label}</span>}
        <select
          value={value ?? ''}
          disabled={disabled}
          onChange={(e) => onValueChange?.(e.target.value)}
          className="h-9 w-full rounded-xl border border-[var(--nb-border)] bg-[var(--nb-bg)] px-3 text-xs text-[var(--nb-text)] outline-none focus:border-[var(--nb-accent)]"
        >
          {placeholder && !value && (
            <option value="" disabled>
              {placeholder}
            </option>
          )}
          {options.map((o) => (
            <option key={o.value} value={o.value} disabled={o.disabled}>
              {typeof o.label === 'string' ? o.label : o.value}
            </option>
          ))}
        </select>
      </label>
    )
  }

  return (
    <GlassSelect
      label={label}
      options={options}
      value={value}
      onValueChange={onValueChange}
      placeholder={placeholder}
      disabled={disabled}
      tempo={tempo}
      className={className}
    />
  )
}

/**
 * Official `GlassInput` (gooey clear droplet) when `glassEnabled`, native `<input>` when degraded.
 */
export function AdaptiveGlassInput({
  glassEnabled,
  size = 'sm',
  start,
  end,
  clearable = true,
  clearLabel = '清空',
  value,
  onValueChange,
  placeholder,
  className = '',
  inputClassName = '',
  onKeyDown,
  ...rest
}: { glassEnabled: boolean } & GlassInputProps) {
  if (!glassEnabled) {
    return (
      <div
        className={cn(
          'flex h-8 items-center gap-2 rounded-full border border-[var(--nb-border)] bg-[var(--nb-bg)] px-3 text-[13px] text-[var(--nb-text)]',
          className
        )}
      >
        {start && <span className="flex shrink-0 opacity-65">{start}</span>}
        <input
          value={value ?? ''}
          placeholder={placeholder}
          disabled={rest.disabled}
          readOnly={rest.readOnly}
          autoFocus={rest.autoFocus}
          name={rest.name}
          id={rest.id}
          maxLength={rest.maxLength}
          aria-label={rest['aria-label']}
          onChange={(e) =>
            onValueChange?.(e.target.value, {
              reason: 'input-change',
              event: e.nativeEvent,
              source: 'keyboard',
              cancel: () => {},
              canceled: false,
            })
          }
          onKeyDown={onKeyDown}
          className={cn(
            'min-w-0 flex-1 bg-transparent text-[13px] text-[var(--nb-text)] outline-none placeholder:text-[var(--nb-muted)] disabled:cursor-not-allowed disabled:opacity-60',
            inputClassName
          )}
        />
        {clearable && Boolean(value) && (
          <button
            type="button"
            aria-label={clearLabel}
            onClick={(e) =>
              onValueChange?.('', {
                reason: 'clear-press',
                event: e.nativeEvent,
                source: 'mouse',
                cancel: () => {},
                canceled: false,
              })
            }
            className="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-[10px] text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
          >
            ✕
          </button>
        )}
        {end && <span className="flex shrink-0 opacity-65">{end}</span>}
      </div>
    )
  }

  return (
    <GlassInput
      size={size}
      start={start}
      end={end}
      clearable={clearable}
      clearLabel={clearLabel}
      value={value}
      onValueChange={onValueChange}
      placeholder={placeholder}
      className={className}
      inputClassName={inputClassName}
      onKeyDown={onKeyDown}
      {...rest}
    />
  )
}

/**
 * Official `GlassSlideToConfirm` (liquid thumb drag-to-confirm) when `glassEnabled`,
 * two-step confirm button when degraded.
 */
export function AdaptiveGlassSlideToConfirm({
  glassEnabled,
  children,
  onConfirm,
  size = 'sm',
  fillClassName = 'bg-red-500 text-white',
  ...rest
}: { glassEnabled: boolean } & GlassSlideToConfirmProps) {
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)

  if (!glassEnabled) {
    return armed ? (
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await onConfirm()
            } finally {
              setBusy(false)
              setArmed(false)
            }
          }}
          className="h-8 cursor-pointer rounded-full bg-red-600 px-3.5 text-xs font-semibold text-white hover:brightness-110 disabled:opacity-50"
        >
          {busy ? (rest.pendingLabel ?? '处理中…') : '确认执行'}
        </button>
        <button
          type="button"
          onClick={() => setArmed(false)}
          className="h-8 cursor-pointer rounded-full border border-[var(--nb-border)] px-3 text-xs text-[var(--nb-text)]"
        >
          取消
        </button>
      </div>
    ) : (
      <button
        type="button"
        disabled={rest.disabled}
        onClick={() => setArmed(true)}
        className="h-8 cursor-pointer rounded-full border border-red-500/35 bg-red-500/10 px-4 text-xs font-semibold text-[var(--nb-danger)] hover:bg-red-500/18 disabled:opacity-45"
      >
        {children}
      </button>
    )
  }

  return (
    <GlassSlideToConfirm
      size={size}
      fillClassName={fillClassName}
      onConfirm={onConfirm}
      {...rest}
    >
      {children}
    </GlassSlideToConfirm>
  )
}

/**
 * Official `GlassTabs` (sliding `GlassLens`) when `glassEnabled`, crisp segmented pills when degraded.
 */
export function AdaptiveGlassTabs<T extends string>({
  glassEnabled,
  options,
  value,
  onValueChange,
  size = 'md',
  className = '',
  ...aria
}: { glassEnabled: boolean } & GlassTabsProps<T>) {
  if (!glassEnabled) {
    return (
      <div
        role="radiogroup"
        aria-label={aria['aria-label']}
        className={cn('inline-flex rounded-full bg-[var(--nb-surface)] p-0.5', className)}
      >
        {options.map((o) => {
          const active = o.value === value
          return (
            <button
              key={o.value}
              type="button"
              onClick={() => onValueChange(o.value)}
              className={cn(
                'inline-flex cursor-pointer items-center gap-1.5 rounded-full font-medium transition-colors',
                size === 'sm' ? 'h-7 px-3 text-xs' : 'h-8 px-3.5 text-[13px]',
                active
                  ? 'bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-xs'
                  : 'text-[var(--nb-muted)] hover:text-[var(--nb-text)]'
              )}
            >
              {o.icon}
              <span>{o.label}</span>
            </button>
          )
        })}
      </div>
    )
  }

  return (
    <GlassTabs
      options={options}
      value={value}
      onValueChange={onValueChange}
      size={size}
      className={className}
      {...aria}
    />
  )
}

const DEFAULT_FLOATING_GLASS_DARK_OPTICS = {
  tintColor: '#282828',
  borderColor: '#ffffff',
  borderAlpha: 0.3,
  outlineColor: '#000000',
  outlineAlpha: 0.24,
} as const

const DEFAULT_FLOATING_GLASS_OPTICS: NonNullable<GlassCardProps['optics']> = {
  borderColor: '#0f172a',
  borderAlpha: 0.16,
  borderWidth: 1,
  outlineColor: '#0f172a',
  outlineAlpha: 0.08,
  outlineWidth: 0.6,
  dark: DEFAULT_FLOATING_GLASS_DARK_OPTICS,
}

/**
 * Floating surface using official `GlassCard` with crisp light/dark optics and a `-z-[2]`
 * contour/elevation rim when `glassEnabled`, and a crisp pure CSS surface when degraded.
 */
export function FloatingGlassPanel({
  glassEnabled,
  className,
  children,
  tint,
  blur,
  optics,
  live,
  style,
  ...rest
}: {
  glassEnabled: boolean
  className?: string
  children?: ReactNode
  tint?: number
  blur?: number
  optics?: GlassCardProps['optics']
  live?: boolean
  style?: CSSProperties
} & Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'children' | 'style'>) {
  const mergedOptics = useMemo<NonNullable<GlassCardProps['optics']>>(
    () =>
      optics
        ? {
            ...DEFAULT_FLOATING_GLASS_OPTICS,
            ...optics,
            dark: {
              ...DEFAULT_FLOATING_GLASS_DARK_OPTICS,
              ...optics.dark,
            },
          }
        : DEFAULT_FLOATING_GLASS_OPTICS,
    [optics]
  )

  if (!glassEnabled) {
    return (
      <div
        className={cn(
          'rounded-2xl border border-black/14 bg-[var(--nb-bg)]/96 text-[var(--nb-text)] shadow-[0_20px_50px_rgba(0,0,0,0.16)] backdrop-blur-md dark:border-white/16 dark:shadow-[0_20px_50px_rgba(0,0,0,0.45)]',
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
      live={live}
      optics={mergedOptics}
      className={cn(
        'border-black/14 dark:border-white/25 [&:not([data-glass-ready])]:border-black/14 dark:[&:not([data-glass-ready])]:border-white/25',
        className,
        'overflow-visible!'
      )}
      style={style}
      {...rest}
    >
      <span
        aria-hidden="true"
        className="nb-floating-glass-rim pointer-events-none absolute inset-0 -z-[2] rounded-[inherit]"
      />
      {children}
    </GlassCard>
  )
}

/**
 * Modal dialog wrapper using official `GlassDialog` (unmodified pane optics + pointer-modality focus cleanup)
 * when `glassEnabled`, and clean pure-CSS accessible dialog when degraded.
 */
export function AdaptiveGlassDialog({
  open,
  onOpenChange,
  glassEnabled,
  dismissible = true,
  title,
  description,
  maxWidthClass = 'w-[min(42rem,calc(100vw-2rem))]',
  children,
  footer,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  glassEnabled: boolean
  dismissible?: boolean
  title: ReactNode
  description?: ReactNode
  maxWidthClass?: string
  children: ReactNode
  footer?: ReactNode
}) {
  const [openedByPointer, setOpenedByPointer] = useState(false)
  const triggerElRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const bodyScrollRef = useRef<HTMLDivElement | null>(null)
  const scrollTopRef = useRef(0)
  const titleId = useId()

  useEffect(() => {
    ensureModalityTracker()
  }, [])

  useEffect(() => {
    if (!open) {
      scrollTopRef.current = 0
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const el = bodyScrollRef.current
    if (el && scrollTopRef.current > 0) {
      el.scrollTop = scrollTopRef.current
    }
  }, [open, glassEnabled])

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true
      const byPointer = lastInteractionWasPointer
      setOpenedByPointer(byPointer)
      triggerElRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false
      const trigger = triggerElRef.current
      triggerElRef.current = null
      if (openedByPointer && trigger) {
        const clearResidue = () => {
          if (document.activeElement === trigger) {
            trigger.blur()
          }
        }
        clearResidue()
        const raf = requestAnimationFrame(clearResidue)
        const timer = window.setTimeout(clearResidue, 180)
        return () => {
          cancelAnimationFrame(raf)
          window.clearTimeout(timer)
        }
      }
    }
  }, [open, openedByPointer])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        if (!dismissible) {
          e.preventDefault()
          return
        }
        e.preventDefault()
        onOpenChange(false)
        return
      }
      if (!glassEnabled && e.key === 'Tab') {
        const container = panelRef.current
        if (!container) return
        const focusable = Array.from(
          container.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        ).filter((el) => el.offsetParent !== null || el.getClientRects().length > 0)
        if (focusable.length === 0) {
          e.preventDefault()
          container.focus()
          return
        }
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        const active = document.activeElement as HTMLElement | null
        if (e.shiftKey) {
          if (!active || active === first || !container.contains(active)) {
            e.preventDefault()
            last.focus()
          }
        } else if (!active || active === last || !container.contains(active)) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [glassEnabled, open, dismissible, onOpenChange])

  useEffect(() => {
    if (glassEnabled || !open) return
    const container = panelRef.current
    if (!container) return
    const active = document.activeElement
    if (active instanceof Node && container.contains(active)) return
    const focusTarget =
      container.querySelector<HTMLElement>(
        '[autofocus], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])'
      ) ?? container
    focusTarget.focus({ preventScroll: true })
  }, [glassEnabled, open])

  const handleGuardedOpenChange = (next: boolean) => {
    if (!next && !dismissible) return
    onOpenChange(next)
  }

  if (!glassEnabled) {
    if (!open) return null
    return (
      <div
        className="fixed inset-0 z-[80] flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={(e) => {
          if (dismissible && e.target === e.currentTarget) onOpenChange(false)
        }}
      >
        <div
          ref={panelRef}
          tabIndex={-1}
          className={cn(
            'flex max-h-[calc(100dvh-2.5rem)] flex-col overflow-hidden rounded-2xl border border-[var(--nb-border)] bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-2xl outline-none',
            maxWidthClass
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-[var(--nb-border)] px-6 py-4">
            <div className="min-w-0">
              <h2 id={titleId} className="text-[16px] font-semibold leading-snug text-[var(--nb-text)]">
                {title}
              </h2>
              {description && (
                <p className="mt-0.5 text-xs text-[var(--nb-muted)]">{description}</p>
              )}
            </div>
            <button
              type="button"
              disabled={!dismissible}
              onClick={() => handleGuardedOpenChange(false)}
              className="flex aspect-square h-9 w-9 min-w-9 shrink-0 cursor-pointer items-center justify-center rounded-full p-0 text-[var(--nb-muted)] transition-colors hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)] disabled:cursor-not-allowed disabled:opacity-40"
              aria-label="关闭"
              title={dismissible ? '关闭 (Esc)' : '当前操作进行中'}
            >
              <X className="size-4" />
            </button>
          </div>
          <div
            ref={bodyScrollRef}
            onScroll={(e) => {
              scrollTopRef.current = e.currentTarget.scrollTop
            }}
            className="nb-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
          >
            <div className="min-w-0 overflow-x-clip px-6 py-4">{children}</div>
          </div>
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
    <GlassDialog open={open} dismissible={dismissible} onOpenChange={handleGuardedOpenChange}>
      <GlassDialogContent
        finalFocus={openedByPointer ? 'none' : 'trigger'}
        dim={0.34}
        tint={0.88}
        blur={18}
        onBackdropClick={() => {
          if (dismissible) handleGuardedOpenChange(false)
        }}
        className={cn(
          'z-50 max-h-[calc(100dvh-2.5rem)] rounded-[32px] p-0',
          maxWidthClass
        )}
      >
        <div className="flex max-h-[calc(100dvh-2.5rem)] w-full flex-col overflow-hidden rounded-[32px]">
          <div className="flex items-start justify-between gap-4 border-b border-black/8 px-6 py-4 dark:border-white/12">
            <div className="min-w-0">
              <GlassDialogTitle className="text-[16px] font-semibold">
                {title}
              </GlassDialogTitle>
              {description && (
                <GlassDialogDescription className="mt-1 text-xs opacity-75">
                  {description}
                </GlassDialogDescription>
              )}
            </div>
            <AdaptiveGlassButton
              glassEnabled={glassEnabled}
              material="tinted"
              size="sm"
              pull={true}
              disabled={!dismissible}
              onClick={() => handleGuardedOpenChange(false)}
              aria-label="关闭"
              title={dismissible ? '关闭 (Esc)' : '当前操作进行中'}
              className="aspect-square! h-9! w-9! min-w-9! shrink-0! rounded-full! p-0! bg-white text-neutral-700 dark:bg-neutral-800 dark:text-neutral-200"
            >
              <X className="size-4" />
            </AdaptiveGlassButton>
          </div>
          <div
            ref={bodyScrollRef}
            onScroll={(e) => {
              scrollTopRef.current = e.currentTarget.scrollTop
            }}
            className="nb-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
          >
            <div className="min-w-0 overflow-x-clip px-6 py-4">{children}</div>
          </div>
          {footer && (
            <GlassDialogFooter
              stack={false}
              className="mx-0 mt-0 flex-nowrap items-center justify-end gap-2 border-t border-black/8 px-6 py-3 *:grow-0 *:basis-auto dark:border-white/12"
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
 * Backwards-compatible action button delegating to authentic `GlassButton` with full `swell` + `pull`.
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
  return (
    <AdaptiveGlassButton
      glassEnabled={glassEnabled}
      size={size}
      material={variant === 'primary' ? 'tinted' : 'clear'}
      pull={true}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        variant === 'primary' && 'bg-[var(--nb-accent)] text-[var(--nb-accent-contrast)] hover:brightness-105',
        variant === 'danger' && 'text-red-600 dark:text-red-400',
        className
      )}
    >
      {children}
    </AdaptiveGlassButton>
  )
}

