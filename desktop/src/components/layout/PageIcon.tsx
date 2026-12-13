import { FileText } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

/**
 * Strict URL protocol whitelist for remote page icons:
 * allows ONLY `https://` and `http://` with a valid hostname.
 * Rejects `javascript:`, `data:`, `file:`, `vbscript:`, etc.
 */
export function isSafeIconUrl(raw: string | null | undefined): boolean {
  if (!raw) return false
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

export type PageIconValidationResult =
  | { ok: true; value: string | null }
  | { ok: false; error: string }

/**
 * Validates user-supplied custom page icon input (system Emoji, Unicode symbol, or safe http(s) URL).
 */
export function validatePageIconInput(raw: string): PageIconValidationResult {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }

  if (/^https?:\/\//i.test(trimmed)) {
    if (!isSafeIconUrl(trimmed)) {
      return { ok: false, error: '图标链接格式无效，请输入完整的 https:// 或 http:// 地址' }
    }
    return { ok: true, value: trimmed }
  }

  if (SCHEME_RE.test(trimmed)) {
    return { ok: false, error: '仅支持 https:// 或 http:// 图标链接，或直接输入系统 Emoji / 符号' }
  }

  if (trimmed.length > 32) {
    return { ok: false, error: '自定义图标文字过长，请输入单个 Emoji / 符号或图片链接' }
  }

  return { ok: true, value: trimmed }
}

export interface PageIconProps {
  icon?: string | null
  /** Square side length in px (strict 1:1 aspect ratio). Default: 16 */
  size?: number
  className?: string
  imgClassName?: string
  /** Optional custom fallback when icon is unset or remote image fails to load */
  fallback?: ReactNode
}

/**
 * Unified strict 1:1 square page icon renderer.
 * Supports safe `https://` / `http://` image URLs (with graceful fallback on error),
 * OS Emoji (`Win+.`), Unicode symbols, and default document fallback.
 */
export function PageIcon({
  icon,
  size = 16,
  className,
  imgClassName,
  fallback,
}: PageIconProps) {
  const trimmed = icon?.trim() ?? ''
  const isUrl = isSafeIconUrl(trimmed)
  const [imgFailed, setImgFailed] = useState(false)

  useEffect(() => {
    setImgFailed(false)
  }, [trimmed])

  const renderFallback = () =>
    fallback ?? (
      <FileText
        aria-hidden
        style={{ width: Math.round(size * 0.82), height: Math.round(size * 0.82) }}
        className="shrink-0 opacity-75"
      />
    )

  return (
    <span
      data-page-icon=""
      style={{ width: `${size}px`, height: `${size}px` }}
      className={cn(
        'inline-flex aspect-square shrink-0 items-center justify-center overflow-hidden leading-none select-none',
        className
      )}
    >
      {isUrl ? (
        imgFailed ? (
          renderFallback()
        ) : (
          <img
            src={trimmed}
            alt=""
            draggable={false}
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className={cn('h-full w-full object-contain', imgClassName)}
          />
        )
      ) : trimmed && !SCHEME_RE.test(trimmed) ? (
        <span
          aria-hidden
          style={{ fontSize: `${Math.round(size * 0.78)}px` }}
          className="inline-flex h-full w-full items-center justify-center leading-none"
        >
          {trimmed}
        </span>
      ) : (
        renderFallback()
      )}
    </span>
  )
}
