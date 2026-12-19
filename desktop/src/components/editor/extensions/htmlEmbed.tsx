import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import {
  Check,
  Code2,
  Columns2,
  Copy,
  Eye,
  Lock,
  Maximize2,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Unlock,
} from 'lucide-react'
import { isTauriEnv, notebookApi } from '@/lib/ipc'
import type {
  HtmlEmbedProps,
  HtmlEmbedViewMode,
  HtmlHeightMode,
  HtmlWidthMode,
} from '@/lib/types'
import { useEditorContext } from '../EditorContext'
import {
  AdaptiveGlassActionButton,
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
  AdaptiveGlassInput,
  AdaptiveGlassSelect,
  AdaptiveGlassTabs,
  FloatingGlassSurface,
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverTrigger,
} from '../FloatingGlassSurface'
import { createDefaultHtmlEmbedProps } from '../serializer'
import { computeCodeBlockBackspace, computeCodeBlockIndent } from './codeBlockIndent'
import { buildSandboxedSrcdoc } from './htmlEmbedSrcdoc'

const ASPECT_PRESETS = ['16:9', '4:3', '1:1', '21:9']
const VIEWPORT_HEIGHT_PRESETS = [50, 65, 80]

function parseAspectRatioToCss(ratio?: string): string {
  if (!ratio) return '16 / 9'
  const clean = ratio.trim()
  const colonMatch = clean.match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/)
  if (colonMatch) {
    const w = Math.max(0.2, Number(colonMatch[1]))
    const h = Math.max(0.2, Number(colonMatch[2]))
    return `${w} / ${h}`
  }
  const num = Number(clean)
  if (Number.isFinite(num) && num > 0.2 && num < 10) {
    return `${num.toFixed(2)} / 1`
  }
  return '16 / 9'
}

function formatRatioFromPx(width: number, height: number): string {
  if (height <= 0) return '16:9'
  const r = width / height
  // Snap close to standard ratios for clean human-readable config
  const standards: Array<[string, number]> = [
    ['21:9', 21 / 9],
    ['16:9', 16 / 9],
    ['16:10', 16 / 10],
    ['3:2', 3 / 2],
    ['4:3', 4 / 3],
    ['1:1', 1],
    ['3:4', 3 / 4],
  ]
  for (const [label, val] of standards) {
    if (Math.abs(r - val) < 0.05) return label
  }
  return `${Math.round(r * 100)}:100`
}

export { buildSandboxedSrcdoc, HTML_EMBED_STRICT_CSP } from './htmlEmbedSrcdoc'
export type { HtmlEmbedTheme } from './htmlEmbedSrcdoc'

function HtmlEmbedNodeView({ node, updateAttributes, editor, selected, deleteNode }: NodeViewProps) {
  const ctx = useEditorContext()
  const embed = useMemo(
    () => createDefaultHtmlEmbedProps(node.attrs.htmlEmbed as Partial<HtmlEmbedProps> | undefined),
    [node.attrs.htmlEmbed]
  )
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  const [viewMode, setViewMode] = useState<HtmlEmbedViewMode>(embed.view_mode ?? 'preview')
  const [codeDraft, setCodeDraft] = useState(embed.html)
  const [debouncedHtml, setDebouncedHtml] = useState(embed.html)
  const [scopeOpen, setScopeOpen] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [copied, setCopied] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [autoHeightPx, setAutoHeightPx] = useState<number>(320)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewFallback, setPreviewFallback] = useState(false)
  const [dragPreview, setDragPreview] = useState<{
    widthPx: number
    heightPx: number
    label: string
  } | null>(null)

  const frameRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const previewTokenRef = useRef<string | null>(null)
  const scopePopoverRef = useRef<HTMLDivElement>(null)
  const codeDraftRef = useRef(codeDraft)
  codeDraftRef.current = codeDraft
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const heightModeRef = useRef(embed.height_mode)
  heightModeRef.current = embed.height_mode

  const patchEmbed = useCallback(
    (patch: Partial<HtmlEmbedProps>) => {
      if (!editor.isEditable) return
      updateAttributes({
        htmlEmbed: {
          ...embed,
          ...patch,
        },
      })
    },
    [editor.isEditable, embed, updateAttributes]
  )
  const patchEmbedRef = useRef(patchEmbed)
  patchEmbedRef.current = patchEmbed
  const embedHtmlRef = useRef(embed.html)
  embedHtmlRef.current = embed.html

  useEffect(() => {
    if (embed.html !== codeDraftRef.current) {
      setCodeDraft(embed.html)
      setDebouncedHtml(embed.html)
    }
  }, [embed.html])

  useEffect(() => {
    if (embed.view_mode && embed.view_mode !== viewMode) {
      setViewMode(embed.view_mode)
    }
  }, [embed.view_mode])

  // Debounce live preview & model persistence while typing in code/split mode
  useEffect(() => {
    if (codeDraft === debouncedHtml && codeDraft === embed.html) return
    const timer = window.setTimeout(() => {
      setDebouncedHtml(codeDraft)
      if (editor.isEditable && codeDraft !== embedHtmlRef.current) {
        patchEmbedRef.current({ html: codeDraft })
      }
    }, 260)
    return () => window.clearTimeout(timer)
  }, [codeDraft, debouncedHtml, embed.html, editor.isEditable])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
      if (editor.isEditable && codeDraftRef.current !== embedHtmlRef.current) {
        patchEmbedRef.current({ html: codeDraftRef.current })
      }
    }
  }, [editor.isEditable])

  // Listen for auto-height ResizeObserver messages strictly from THIS iframe instance
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (heightModeRef.current !== 'auto_height') return
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return
      const data = event.data as { type?: string; height?: number } | null
      if (data?.type === 'nb-html-embed-resize' && typeof data.height === 'number' && Number.isFinite(data.height)) {
        const clamped = Math.max(140, Math.min(2600, Math.ceil(data.height)))
        setAutoHeightPx(clamped)
      }
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [])

  // Close scope popover on outside click
  useEffect(() => {
    if (!scopeOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (scopePopoverRef.current && !scopePopoverRef.current.contains(e.target as globalThis.Node)) {
        setScopeOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [scopeOpen])

  const flushCodeDraft = useCallback((): boolean => {
    const draft = codeDraftRef.current
    setDebouncedHtml(draft)
    if (editor.isEditable && !editor.isDestroyed && draft !== embedHtmlRef.current) {
      patchEmbedRef.current({ html: draft })
      return true
    }
    return false
  }, [editor])

  const hasPendingCodeDraft = useCallback((): boolean => {
    return codeDraftRef.current !== embedHtmlRef.current
  }, [])

  useEffect(() => {
    return ctx.registerDraftFlusher(flushCodeDraft, hasPendingCodeDraft)
  }, [ctx.registerDraftFlusher, flushCodeDraft, hasPendingCodeDraft])

  const handleViewModeChange = (next: HtmlEmbedViewMode) => {
    const draft = codeDraftRef.current
    setDebouncedHtml(draft)
    setViewMode(next)
    if (editor.isEditable) {
      patchEmbed({
        ...(draft !== embed.html ? { html: draft } : {}),
        view_mode: next,
      })
    }
  }

  const handleGenerateTemplate = async () => {
    if (!editor.isEditable) return
    setGenerating(true)
    try {
      // Normalize fixed_px lock back to responsive parameters so generated templates stay 100% fluid
      const normalizedWidthMode: HtmlWidthMode =
        embed.lock_fixed_px || embed.width_mode === 'fixed_px' ? 'content_pct' : embed.width_mode
      const normalizedHeightMode: HtmlHeightMode =
        embed.lock_fixed_px || embed.height_mode === 'fixed_px' ? 'aspect_ratio' : embed.height_mode
      const normalizedAspect =
        embed.aspect_ratio || ctx.config.advanced.html_default_aspect_ratio || '16:9'

      const html = await ctx.onGenerateHtmlTemplate({
        title: embed.title || 'NoteBook 交互组件',
        width_mode: normalizedWidthMode,
        width_pct: embed.width_pct || 100,
        height_mode: normalizedHeightMode,
        aspect_ratio: normalizedAspect,
        viewport_height_pct: embed.viewport_height_pct ?? 65,
        theme: ctx.resolvedTheme,
      })
      setCodeDraft(html)
      setDebouncedHtml(html)
      const nextMode: HtmlEmbedViewMode = viewMode === 'preview' ? 'split' : viewMode
      setViewMode(nextMode)
      patchEmbed({ html, view_mode: nextMode })
      ctx.onNotify?.('已按当前挂载范围生成响应式 HTML 模板', 'success')
    } catch (err) {
      ctx.onNotify?.(`模板生成失败：${err instanceof Error ? err.message : String(err)}`, 'error')
      throw err
    } finally {
      setGenerating(false)
    }
  }

  const handleCopyHtml = async () => {
    try {
      await navigator.clipboard.writeText(codeDraft)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
      ctx.onNotify?.('HTML 源码已复制到剪贴板', 'info')
    } catch {
      ctx.onNotify?.('复制失败', 'warning')
    }
  }

  // Compute responsive container width & breakout style
  const paneWidth = Math.max(360, ctx.viewportSize.width - 48)
  const paneHeight = Math.max(360, ctx.viewportSize.height - 80)

  const outerStyle = useMemo<React.CSSProperties>(() => {
    if (dragPreview) {
      return {
        width: `${dragPreview.widthPx}px`,
        maxWidth: `${paneWidth}px`,
        marginLeft: '50%',
        transform: 'translateX(-50%)',
      }
    }

    if (embed.lock_fixed_px && embed.width_px) {
      return {
        width: `${Math.min(paneWidth, Math.max(240, embed.width_px))}px`,
        marginLeft: '50%',
        transform: 'translateX(-50%)',
      }
    }

    if (embed.width_mode === 'viewport_pct') {
      const targetPx = Math.round(paneWidth * (Math.min(100, Math.max(30, embed.width_pct)) / 100))
      return {
        width: `${targetPx}px`,
        marginLeft: '50%',
        transform: 'translateX(-50%)',
      }
    }

    // Default: content_pct within reading column
    const pct = Math.min(100, Math.max(30, embed.width_pct || 100))
    return {
      width: `${pct}%`,
      marginLeft: 'auto',
      marginRight: 'auto',
    }
  }, [dragPreview, embed.lock_fixed_px, embed.width_px, embed.width_mode, embed.width_pct, paneWidth])

  const previewStageStyle = useMemo<React.CSSProperties>(() => {
    if (dragPreview) {
      return { height: `${dragPreview.heightPx}px` }
    }
    if (embed.lock_fixed_px && embed.height_px) {
      return { height: `${Math.max(140, embed.height_px)}px` }
    }
    if (embed.height_mode === 'aspect_ratio') {
      return {
        aspectRatio: parseAspectRatioToCss(embed.aspect_ratio),
        minHeight: '180px',
      }
    }
    if (embed.height_mode === 'viewport_pct') {
      const pct = Math.min(95, Math.max(20, embed.viewport_height_pct ?? 65))
      return {
        height: `${Math.round((paneHeight * pct) / 100)}px`,
      }
    }
    if (embed.height_mode === 'auto_height') {
      return {
        height: `${autoHeightPx}px`,
      }
    }
    return {
      height: `${Math.max(180, embed.height_px ?? 380)}px`,
    }
  }, [
    dragPreview,
    embed.lock_fixed_px,
    embed.height_px,
    embed.height_mode,
    embed.aspect_ratio,
    embed.viewport_height_pct,
    paneHeight,
    autoHeightPx,
  ])

  const startResizeDrag = (axis: 'x' | 'y' | 'xy', e: React.PointerEvent) => {
    if (!editor.isEditable || e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    dragCleanupRef.current?.()
    const frameEl = frameRef.current
    if (!frameEl) return
    const rect = frameEl.getBoundingClientRect()
    const outerWidth =
      frameEl.closest('.nb-html-embed-outer')?.getBoundingClientRect().width || paneWidth
    const startX = e.clientX
    const startY = e.clientY
    const startW = rect.width
    const startH = rect.height

    const computeNext = (ev: PointerEvent) => {
      const dx = axis === 'y' ? 0 : (ev.clientX - startX) * 2
      const dy = axis === 'x' ? 0 : ev.clientY - startY
      const nextW = Math.round(Math.max(280, Math.min(paneWidth, startW + dx)))
      const nextH = Math.round(Math.max(140, Math.min(1800, startH + dy)))

      let label: string
      if (embed.lock_fixed_px) {
        label = `固定锁定 · ${nextW} × ${nextH} px`
      } else {
        const refW = embed.width_mode === 'viewport_pct' ? paneWidth : outerWidth
        const wPct = Math.min(100, Math.max(30, Math.round((nextW / refW) * 100)))
        const wTag = embed.width_mode === 'viewport_pct' ? `视口 ${wPct}%` : `正文 ${wPct}%`
        if (embed.height_mode === 'viewport_pct') {
          const hPct = Math.min(95, Math.max(20, Math.round((nextH / paneHeight) * 100)))
          label = `${wTag} · 视口高 ${hPct}% (${nextW}×${nextH})`
        } else {
          const ratio = formatRatioFromPx(nextW, nextH)
          label = `${wTag} · 比例 ${ratio} (${nextW}×${nextH})`
        }
      }
      return { nextW, nextH, label }
    }

    const onMove = (ev: PointerEvent) => {
      const { nextW, nextH, label } = computeNext(ev)
      setDragPreview({ widthPx: nextW, heightPx: nextH, label })
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      dragCleanupRef.current = null
    }

    const onUp = (ev: PointerEvent) => {
      cleanup()
      const { nextW, nextH } = computeNext(ev)
      setDragPreview(null)

      if (embed.lock_fixed_px) {
        patchEmbed({
          width_mode: 'fixed_px',
          height_mode: 'fixed_px',
          width_px: nextW,
          height_px: nextH,
        })
        return
      }

      const patch: Partial<HtmlEmbedProps> = {}
      if (axis === 'x' || axis === 'xy') {
        const refW = embed.width_mode === 'viewport_pct' ? paneWidth : outerWidth
        patch.width_pct = Math.min(100, Math.max(30, Math.round((nextW / refW) * 100)))
      }
      if (axis === 'y' || axis === 'xy') {
        if (embed.height_mode === 'viewport_pct') {
          patch.viewport_height_pct = Math.min(95, Math.max(20, Math.round((nextH / paneHeight) * 100)))
        } else {
          patch.height_mode = 'aspect_ratio'
          patch.aspect_ratio = formatRatioFromPx(nextW, nextH)
        }
      }
      patchEmbed(patch)
    }

    const onCancel = () => {
      cleanup()
      setDragPreview(null)
    }

    dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const allowCdn = embed.allow_external_cdn ?? ctx.config.advanced.html_allow_external_cdn
  const iframeSandbox = allowCdn ? 'allow-scripts allow-forms allow-popups' : 'allow-scripts'
  const handleCodeKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation()
    if (e.nativeEvent.isComposing || e.keyCode === 229) return

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      flushCodeDraft()
      ctx.triggerSave()
      return
    }

    if (!editor.isEditable) return

    const el = e.currentTarget
    const tabSize = ctx.config.editor.tab_size

    if (e.key === 'Tab') {
      e.preventDefault()
      const start = el.selectionStart
      const end = el.selectionEnd
      if (!e.shiftKey && start === end) {
        const indent = ' '.repeat(tabSize)
        if (document.execCommand('insertText', false, indent)) {
          setCodeDraft(el.value)
          return
        }
        const next = el.value.slice(0, start) + indent + el.value.slice(end)
        setCodeDraft(next)
        requestAnimationFrame(() => el.setSelectionRange(start + indent.length, start + indent.length))
        return
      }

      const result = computeCodeBlockIndent({
        text: el.value,
        from: start,
        to: end,
        direction: e.shiftKey ? 'outdent' : 'indent',
        tabSize,
        backward: el.selectionDirection === 'backward',
      })
      if (!result.changed) return
      setCodeDraft(result.text)
      requestAnimationFrame(() => {
        el.setSelectionRange(
          result.selection.from,
          result.selection.to,
          result.selection.backward ? 'backward' : 'forward'
        )
      })
      return
    }

    if (
      e.key === 'Backspace' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      el.selectionStart === el.selectionEnd
    ) {
      const result = computeCodeBlockBackspace({
        text: el.value,
        from: el.selectionStart,
        to: el.selectionEnd,
        tabSize,
      })
      if (!result.changed || result.edits.length !== 1) return
      const edit = result.edits[0]
      if (edit.to - edit.from <= 1) return
      e.preventDefault()
      el.setSelectionRange(edit.from, edit.to)
      if (document.execCommand('delete')) {
        setCodeDraft(el.value)
        return
      }
      setCodeDraft(result.text)
      requestAnimationFrame(() => el.setSelectionRange(result.selection.from, result.selection.to))
    }
  }
  const srcdoc = useMemo(
    () => buildSandboxedSrcdoc(debouncedHtml, ctx.resolvedTheme, allowCdn),
    [debouncedHtml, ctx.resolvedTheme, allowCdn]
  )

  const tauriEnv = isTauriEnv()
  const needsIframe = viewMode === 'preview' || viewMode === 'split'

  // Register HTML embed preview on a dedicated Tauri protocol origin so sandboxed iframes
  // do not inherit the main window's `script-src 'self'` CSP in production builds.
  useEffect(() => {
    if (!tauriEnv) return
    if (!needsIframe) {
      if (previewTokenRef.current) {
        const oldToken = previewTokenRef.current
        previewTokenRef.current = null
        setPreviewUrl(null)
        void notebookApi.unregisterHtmlEmbedPreview(oldToken)
      }
      return
    }

    let cancelled = false
    setPreviewFallback(false)
    void (async () => {
      try {
        const handle = await notebookApi.registerHtmlEmbedPreview(srcdoc, allowCdn)
        if (cancelled) {
          if (handle?.token) {
            void notebookApi.unregisterHtmlEmbedPreview(handle.token)
          }
          return
        }
        if (handle) {
          const prevToken = previewTokenRef.current
          previewTokenRef.current = handle.token
          setPreviewUrl(handle.url)
          setPreviewFallback(false)
          if (prevToken && prevToken !== handle.token) {
            void notebookApi.unregisterHtmlEmbedPreview(prevToken)
          }
        } else {
          setPreviewUrl(null)
          setPreviewFallback(true)
        }
      } catch {
        if (!cancelled) {
          setPreviewUrl(null)
          setPreviewFallback(true)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [tauriEnv, needsIframe, srcdoc, allowCdn, reloadNonce])

  useEffect(() => {
    return () => {
      if (previewTokenRef.current) {
        const token = previewTokenRef.current
        previewTokenRef.current = null
        void notebookApi.unregisterHtmlEmbedPreview(token)
      }
    }
  }, [])

  const postThemeToIframe = useCallback(() => {
    const win = iframeRef.current?.contentWindow
    if (!win) return
    const isDark = ctx.resolvedTheme === 'dark'
    const textColor = isDark ? '#f1f5f9' : '#0f172a'
    win.postMessage(
      {
        type: 'nb:theme',
        theme: ctx.resolvedTheme,
        tokens: {
          '--nb-bg': isDark ? '#0f172a' : '#ffffff',
          '--nb-surface': isDark ? '#161b22' : '#f8fafc',
          '--nb-text': textColor,
          '--nb-fg': textColor,
          '--nb-muted': isDark ? '#94a3b8' : '#475569',
          '--nb-border': isDark ? 'rgba(148, 163, 184, 0.24)' : 'rgba(148, 163, 184, 0.32)',
          '--nb-accent': isDark ? '#60a5fa' : '#2563eb',
        },
      },
      '*'
    )
  }, [ctx.resolvedTheme])

  useEffect(() => {
    if (!needsIframe) return
    postThemeToIframe()
  }, [needsIframe, postThemeToIframe])

  const useProtocolSrc = tauriEnv && !previewFallback

  const scopeBadgeText = embed.lock_fixed_px
    ? `固定 ${embed.width_px ?? 640}×${embed.height_px ?? 360}px`
    : `${embed.width_mode === 'viewport_pct' ? '视口' : '正文'} ${embed.width_pct}% · ${
        embed.height_mode === 'aspect_ratio'
          ? embed.aspect_ratio || '16:9'
          : embed.height_mode === 'viewport_pct'
            ? `视口高 ${embed.viewport_height_pct ?? 65}%`
            : '自动撑高'
      }`

  const tabOptions = useMemo(
    () => [
      { value: 'preview' as const, label: '预览', icon: <Eye className="h-3.5 w-3.5" /> },
      { value: 'split' as const, label: '分屏', icon: <Columns2 className="h-3.5 w-3.5" /> },
      { value: 'code' as const, label: '源码', icon: <Code2 className="h-3.5 w-3.5" /> },
    ],
    []
  )

  const glassEnabled = ctx.config.appearance.liquid_glass_enabled

  const heightModeOptions = useMemo(
    () => [
      { value: 'aspect_ratio', label: '宽高比（等比缩放）' },
      { value: 'viewport_pct', label: '编辑区视口高度 %' },
      { value: 'auto_height', label: '内容自动撑高' },
    ],
    []
  )

  const scopePanelBody = (
    <div className="space-y-3 text-xs" onMouseDown={(e) => e.stopPropagation()}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">划定挂载范围（响应式）</span>
        <button
          type="button"
          disabled={!editor.isEditable}
          onClick={() => {
            const nextLock = !embed.lock_fixed_px
            const rect = frameRef.current?.getBoundingClientRect()
            patchEmbed({
              lock_fixed_px: nextLock,
              ...(nextLock && rect
                ? {
                    width_mode: 'fixed_px',
                    height_mode: 'fixed_px',
                    width_px: Math.round(rect.width),
                    height_px: Math.round(rect.height),
                  }
                : {
                    width_mode: 'content_pct',
                    height_mode: 'aspect_ratio',
                  }),
            })
          }}
          className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            embed.lock_fixed_px
              ? 'bg-amber-500/18 text-amber-700 dark:text-amber-300'
              : 'nb-glass-chip opacity-80 hover:opacity-100'
          }`}
        >
          {embed.lock_fixed_px ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
          <span>{embed.lock_fixed_px ? '已锁像素' : '流式比例'}</span>
        </button>
      </div>

      {/* Component title input */}
      <AdaptiveGlassInput
        glassEnabled={glassEnabled}
        size="sm"
        value={embed.title ?? ''}
        disabled={!editor.isEditable}
        onValueChange={(v) => patchEmbed({ title: v })}
        onKeyDown={(e) => {
          e.stopPropagation()
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault()
            ctx.triggerSave()
          }
        }}
        placeholder="组件标题…"
        className="w-full"
      />

      {/* Width presets */}
      <div>
        <div className="mb-1.5 text-[11px] opacity-65">宽度范围</div>
        <div className="grid grid-cols-4 gap-1">
          {(
            [
              { label: '正文 80%', mode: 'content_pct', pct: 80 },
              { label: '正文 100%', mode: 'content_pct', pct: 100 },
              { label: '视口 85%', mode: 'viewport_pct', pct: 85 },
              { label: '视口 100%', mode: 'viewport_pct', pct: 100 },
            ] as Array<{ label: string; mode: HtmlWidthMode; pct: number }>
          ).map((preset) => {
            const active =
              !embed.lock_fixed_px &&
              embed.width_mode === preset.mode &&
              embed.width_pct === preset.pct
            return (
              <button
                key={preset.label}
                type="button"
                disabled={!editor.isEditable}
                onClick={() =>
                  patchEmbed({
                    lock_fixed_px: false,
                    width_mode: preset.mode,
                    width_pct: preset.pct,
                  })
                }
                className={`cursor-pointer rounded-lg px-1.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  active
                    ? 'nb-glass-active text-[var(--nb-accent-text)]'
                    : 'nb-glass-chip opacity-80 hover:opacity-100'
                }`}
              >
                {preset.label}
              </button>
            )
          })}
        </div>
      </div>

      {/* Height mode */}
      <div className="space-y-2">
        <AdaptiveGlassSelect
          glassEnabled={glassEnabled}
          label="高度模式"
          disabled={!editor.isEditable}
          value={embed.height_mode === 'fixed_px' ? 'aspect_ratio' : embed.height_mode}
          onValueChange={(v) => {
            if (!v) return
            patchEmbed({
              lock_fixed_px: false,
              height_mode: v as HtmlHeightMode,
            })
          }}
          options={heightModeOptions}
          tempo="quick"
          className="nb-compact-select !w-full"
        />

        {!embed.lock_fixed_px && embed.height_mode === 'aspect_ratio' && (
          <div className="flex items-center gap-1">
            {ASPECT_PRESETS.map((r) => (
              <button
                key={r}
                type="button"
                disabled={!editor.isEditable}
                onClick={() => patchEmbed({ aspect_ratio: r })}
                className={`flex-1 cursor-pointer rounded-lg py-1 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
                  embed.aspect_ratio === r
                    ? 'nb-glass-active text-[var(--nb-accent-text)]'
                    : 'nb-glass-chip opacity-80 hover:opacity-100'
                }`}
              >
                {r}
              </button>
            ))}
          </div>
        )}

        {!embed.lock_fixed_px && embed.height_mode === 'viewport_pct' && (
          <div className="flex items-center gap-1">
            {VIEWPORT_HEIGHT_PRESETS.map((pct) => (
              <button
                key={pct}
                type="button"
                disabled={!editor.isEditable}
                onClick={() => patchEmbed({ viewport_height_pct: pct })}
                className={`flex-1 cursor-pointer rounded-lg py-1 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
                  (embed.viewport_height_pct ?? 65) === pct
                    ? 'nb-glass-active text-[var(--nb-accent-text)]'
                    : 'nb-glass-chip opacity-80 hover:opacity-100'
                }`}
              >
                {pct}% vh
              </button>
            ))}
          </div>
        )}

        {!embed.lock_fixed_px && embed.height_mode === 'auto_height' && (
          <p className="text-[11px] opacity-65">
            通过内部 ResizeObserver 自动上报内容高度，消除双滚动条。
          </p>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-current/10 pt-2">
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] opacity-85">
          <input
            type="checkbox"
            disabled={!editor.isEditable}
            checked={allowCdn}
            onChange={(e) => patchEmbed({ allow_external_cdn: e.target.checked })}
            className="rounded"
          />
          <span>允许沙箱内访问外部 CDN</span>
        </label>
        <span className="nb-glass-chip rounded-md px-1.5 py-0.5 text-[10px] opacity-70">
          沙箱隔离
        </span>
      </div>
    </div>
  )

  return (
    <NodeViewWrapper
      as="div"
      data-type="html-embed"
      data-block-id={blockId}
      className={`nb-html-embed-outer ${selected ? 'is-selected' : ''}`}
      contentEditable={false}
    >
      <div style={outerStyle} className="nb-html-embed-shell">
        {/* Official Liquid Glass Floating Control Bar (≥ 8px spacing between distinct glass controls) */}
        <div className="nb-html-embed-toolbar mb-2.5 flex min-w-0 flex-wrap items-center gap-2 rounded-2xl border border-[var(--nb-border)] bg-[var(--nb-surface)]/65 px-3 py-2">
          <input
            type="text"
            value={embed.title ?? ''}
            disabled={!editor.isEditable}
            onChange={(e) => patchEmbed({ title: e.target.value })}
            onKeyDown={(e) => {
              e.stopPropagation()
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault()
                ctx.triggerSave()
              }
            }}
            placeholder="HTML 挂载标题…"
            className="min-w-[96px] flex-1 basis-28 bg-transparent text-xs font-semibold text-[var(--nb-text)] outline-none placeholder:text-[var(--nb-muted)]"
          />

          {/* Official GlassTabs with sliding GlassLens */}
          <AdaptiveGlassTabs<HtmlEmbedViewMode>
            glassEnabled={glassEnabled}
            aria-label="HTML 视图模式"
            size="sm"
            value={viewMode}
            onValueChange={handleViewModeChange}
            options={tabOptions}
          />

          {/* Scope & Dimension Popover (Official GlassPopover with morph opening when glassEnabled) */}
          {glassEnabled ? (
            <GlassPopover open={scopeOpen} onOpenChange={setScopeOpen} from="top" tempo="quick">
              <GlassPopoverTrigger className="!h-8 !px-3 !text-[12px] !font-medium">
                <SlidersHorizontal className="!size-3.5" />
                <span>{scopeBadgeText}</span>
              </GlassPopoverTrigger>
              <GlassPopoverContent
                over="edge"
                side="bottom"
                align="end"
                className="z-[40] !w-80 !p-4"
              >
                {scopePanelBody}
              </GlassPopoverContent>
            </GlassPopover>
          ) : (
            <div className="relative" ref={scopePopoverRef}>
              <button
                type="button"
                onClick={() => setScopeOpen((v) => !v)}
                className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors ${
                  scopeOpen
                    ? 'border-[var(--nb-accent)] bg-[var(--nb-accent-soft)] text-[var(--nb-accent)]'
                    : 'border-[var(--nb-border)] bg-[var(--nb-bg)] text-[var(--nb-text-secondary)] hover:bg-[var(--nb-surface-hover)]'
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span>{scopeBadgeText}</span>
              </button>
              {scopeOpen && (
                <div className="absolute right-0 top-full z-40 mt-2 w-80 max-w-[calc(100vw-24px)]">
                  <FloatingGlassSurface enabled={false} className="p-3.5">
                    {scopePanelBody}
                  </FloatingGlassSurface>
                </div>
              )}
            </div>
          )}

          {/* Official GlassActionButton with signature gooey droplet melt on template generation */}
          {editor.isEditable && (
            <AdaptiveGlassActionButton
              glassEnabled={glassEnabled}
              material="tinted"
              size="sm"
              pendingLabel="生成中"
              successLabel="已生成"
              errorLabel="重试"
              resetAfter={1800}
              icon={<Sparkles className="h-3.5 w-3.5" />}
              onAction={handleGenerateTemplate}
              title="按当前范围一键生成响应式单文件 HTML 模板"
              className="bg-[var(--nb-accent)] text-[var(--nb-accent-contrast)]"
            >
              生成模板
            </AdaptiveGlassActionButton>
          )}

          {/* Official GlassButtonGroup for utility actions (Copy / Reload / Delete) */}
          <div className="ml-auto">
            <AdaptiveGlassButtonGroup
              glassEnabled={glassEnabled}
              material="clear"
              size="sm"
              aria-label="HTML 沙箱工具"
            >
              <AdaptiveGlassButtonGroupItem
                title="复制 HTML 源码"
                aria-label="复制源码"
                onClick={handleCopyHtml}
                className="aspect-square !w-7 !px-0"
              >
                {copied ? (
                  <Check key="ok" className="h-3.5 w-3.5 text-emerald-500" />
                ) : (
                  <Copy key="cp" className="h-3.5 w-3.5" />
                )}
              </AdaptiveGlassButtonGroupItem>
              <AdaptiveGlassButtonGroupItem
                reveal="刷新"
                title="重新加载沙箱"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </AdaptiveGlassButtonGroupItem>
              {editor.isEditable && (
                <>
                  <AdaptiveGlassButtonGroupSeparator />
                  <AdaptiveGlassButtonGroupItem
                    title="删除 HTML 挂载块"
                    aria-label="删除"
                    onClick={() => deleteNode()}
                    className="aspect-square !w-7 !px-0 text-red-600 dark:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </AdaptiveGlassButtonGroupItem>
                </>
              )}
            </AdaptiveGlassButtonGroup>
          </div>
        </div>

        {/* Sandboxed Viewport / Source / Split Body */}
        <div
          ref={frameRef}
          className="nb-html-embed-frame"
          style={viewMode === 'preview' ? previewStageStyle : undefined}
        >
          {dragPreview && (
            <div className="pointer-events-none absolute left-1/2 top-3 z-30 -translate-x-1/2 rounded-full border border-white/20 bg-neutral-900/80 px-3.5 py-1 text-xs font-medium text-white shadow-lg backdrop-blur-md">
              {dragPreview.label}
            </div>
          )}

          {/* Prevent iframe from swallowing pointermove while resizing */}
          {dragPreview && <div className="absolute inset-0 z-20 cursor-nwse-resize" />}

          {viewMode === 'preview' &&
            (useProtocolSrc ? (
              previewUrl ? (
                <iframe
                  key={reloadNonce}
                  ref={iframeRef}
                  title={embed.title || 'HTML 沙箱预览'}
                  sandbox={iframeSandbox}
                  src={previewUrl}
                  onLoad={postThemeToIframe}
                  className="block h-full w-full border-0 bg-transparent"
                />
              ) : (
                <div className="block h-full w-full bg-[var(--nb-surface)]" />
              )
            ) : (
              <iframe
                key={reloadNonce}
                ref={iframeRef}
                title={embed.title || 'HTML 沙箱预览'}
                sandbox={iframeSandbox}
                srcDoc={srcdoc}
                onLoad={postThemeToIframe}
                className="block h-full w-full border-0 bg-transparent"
              />
            ))}

          {viewMode === 'code' && (
            <textarea
              value={codeDraft}
              disabled={!editor.isEditable}
              onChange={(e) => setCodeDraft(e.target.value)}
              onBlur={flushCodeDraft}
              onKeyDown={handleCodeKeyDown}
              spellCheck={false}
              placeholder="在此贴入单文件响应式 HTML / CSS / JS 源码，或点击上方「生成模板」…"
              className="block min-h-[340px] w-full resize-y bg-neutral-50 p-3.5 font-mono text-xs leading-relaxed text-neutral-900 outline-none dark:bg-neutral-950 dark:text-neutral-100"
            />
          )}

          {viewMode === 'split' && (
            <div className="grid min-h-[360px] grid-cols-1 divide-y divide-neutral-200 dark:divide-neutral-800 md:grid-cols-2 md:divide-x md:divide-y-0">
              <textarea
                value={codeDraft}
                disabled={!editor.isEditable}
                onChange={(e) => setCodeDraft(e.target.value)}
                onBlur={flushCodeDraft}
                onKeyDown={handleCodeKeyDown}
                spellCheck={false}
                placeholder="编辑 HTML 源码（右侧实时预览）…"
                className="block h-full min-h-[360px] w-full resize-none bg-neutral-50 p-3 font-mono text-xs leading-relaxed text-neutral-900 outline-none dark:bg-neutral-950 dark:text-neutral-100"
              />
              <div className="relative h-full min-h-[360px] w-full">
                {useProtocolSrc ? (
                  previewUrl ? (
                    <iframe
                      key={reloadNonce}
                      ref={iframeRef}
                      title={embed.title || 'HTML 沙箱分屏预览'}
                      sandbox={iframeSandbox}
                      src={previewUrl}
                      onLoad={postThemeToIframe}
                      className="absolute inset-0 block h-full w-full border-0 bg-transparent"
                    />
                  ) : (
                    <div className="absolute inset-0 block h-full w-full bg-[var(--nb-surface)]" />
                  )
                ) : (
                  <iframe
                    key={reloadNonce}
                    ref={iframeRef}
                    title={embed.title || 'HTML 沙箱分屏预览'}
                    sandbox={iframeSandbox}
                    srcDoc={srcdoc}
                    onLoad={postThemeToIframe}
                    className="absolute inset-0 block h-full w-full border-0 bg-transparent"
                  />
                )}
              </div>
            </div>
          )}

          {/* Edge & Corner Drag Handles (convert dragged px back to responsive ratio unless locked) */}
          {editor.isEditable && viewMode === 'preview' && (
            <>
              <div
                role="separator"
                title="拖拽调整宽度百分比"
                onPointerDown={(e) => startResizeDrag('x', e)}
                className="nb-html-resize-right"
              />
              <div
                role="separator"
                title="拖拽调整高度比例"
                onPointerDown={(e) => startResizeDrag('y', e)}
                className="nb-html-resize-bottom"
              />
              <div
                role="separator"
                title="拖拽同时调整宽高比例"
                onPointerDown={(e) => startResizeDrag('xy', e)}
                className="nb-html-resize-corner"
              >
                <Maximize2 className="h-2.5 w-2.5 rotate-90" />
              </div>
            </>
          )}
        </div>
      </div>
    </NodeViewWrapper>
  )
}

export const HtmlEmbedBlock = Node.create({
  name: 'htmlEmbed',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      htmlEmbed: {
        default: createDefaultHtmlEmbedProps(),
        parseHTML: (el) => {
          const raw = el.getAttribute('data-html-embed')
          if (raw) {
            try {
              return createDefaultHtmlEmbedProps(JSON.parse(raw) as Partial<HtmlEmbedProps>)
            } catch {
              return createDefaultHtmlEmbedProps()
            }
          }
          return createDefaultHtmlEmbedProps()
        },
        renderHTML: (attrs) => ({
          'data-html-embed': JSON.stringify(attrs.htmlEmbed ?? createDefaultHtmlEmbedProps()),
        }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-type="html-embed"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'html-embed', class: 'nb-html-embed-outer' })]
  },

  addNodeView() {
    return ReactNodeViewRenderer(HtmlEmbedNodeView)
  },
})
