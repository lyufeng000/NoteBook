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
import { GlassTabs } from '@/components/liquid-glass'
import type {
  HtmlEmbedProps,
  HtmlEmbedViewMode,
  HtmlHeightMode,
  HtmlWidthMode,
} from '@/lib/types'
import { useEditorContext } from '../EditorContext'
import { FloatingGlassSurface } from '../FloatingGlassSurface'
import { createDefaultHtmlEmbedProps } from '../serializer'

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

function buildSandboxedSrcdoc(
  rawHtml: string,
  theme: 'light' | 'dark',
  allowExternalCdn: boolean
): string {
  const textColor = theme === 'dark' ? '#f1f5f9' : '#0f172a'
  const themeVarsStyle = `<style id="nb-host-theme-vars">
:root {
  color-scheme: ${theme};
  --nb-bg: ${theme === 'dark' ? '#0f172a' : '#ffffff'};
  --nb-surface: ${theme === 'dark' ? '#161b22' : '#f8fafc'};
  --nb-text: ${textColor};
  --nb-fg: ${textColor};
  --nb-muted: ${theme === 'dark' ? '#94a3b8' : '#475569'};
  --nb-border: ${theme === 'dark' ? 'rgba(148, 163, 184, 0.24)' : 'rgba(148, 163, 184, 0.32)'};
  --nb-accent: ${theme === 'dark' ? '#60a5fa' : '#2563eb'};
}
</style>`

  const cspMeta = allowExternalCdn
    ? ''
    : `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none';" />`

  const autoResizeScript = `<script id="nb-host-resize-bridge">
(function(){
  if (window.__nbResizeBridgeInstalled) return;
  window.__nbResizeBridgeInstalled = true;
  var lastH = 0;
  function postHeight(){
    try {
      var bodyH = document.body ? document.body.scrollHeight : 0;
      var docH = document.documentElement ? document.documentElement.scrollHeight : 0;
      var h = Math.max(bodyH, docH);
      if (h > 0 && Math.abs(h - lastH) >= 2) {
        lastH = h;
        window.parent.postMessage({ type: 'nb-html-embed-resize', height: h }, '*');
      }
    } catch (_) {}
  }
  if (typeof ResizeObserver !== 'undefined') {
    window.addEventListener('DOMContentLoaded', function(){
      if (document.body) new ResizeObserver(postHeight).observe(document.body);
      postHeight();
    });
  }
  window.addEventListener('load', postHeight);
  setTimeout(postHeight, 80);
})();
</script>`

  const trimmed = rawHtml.trim()
  if (!trimmed) {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />${cspMeta}${themeVarsStyle}<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:var(--nb-surface);color:var(--nb-muted);font-size:13px;padding:24px;text-align:center;}</style></head><body><div>暂无 HTML 源码 · 点击上方「一键生成模板」或切换「源码 / 分屏」开始编写</div>${autoResizeScript}</body></html>`
  }

  let doc = trimmed
  if (/<head[^>]*>/i.test(doc)) {
    doc = doc.replace(/<head[^>]*>/i, (m) => `${m}\n${cspMeta}\n${themeVarsStyle}`)
  } else if (/<html[^>]*>/i.test(doc)) {
    doc = doc.replace(/<html[^>]*>/i, (m) => `${m}\n<head>${cspMeta}${themeVarsStyle}</head>`)
  } else {
    doc = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />${cspMeta}${themeVarsStyle}</head><body>${doc}</body></html>`
  }

  if (/<\/body>/i.test(doc)) {
    doc = doc.replace(/<\/body>/i, `${autoResizeScript}\n</body>`)
  } else {
    doc += autoResizeScript
  }

  return doc
}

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
  const [dragPreview, setDragPreview] = useState<{
    widthPx: number
    heightPx: number
    label: string
  } | null>(null)

  const frameRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const scopePopoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setCodeDraft(embed.html)
    setDebouncedHtml(embed.html)
  }, [embed.html])

  useEffect(() => {
    if (embed.view_mode && embed.view_mode !== viewMode) {
      setViewMode(embed.view_mode)
    }
  }, [embed.view_mode])

  // Debounce live preview while typing in code/split mode
  useEffect(() => {
    if (codeDraft === debouncedHtml) return
    const timer = window.setTimeout(() => {
      setDebouncedHtml(codeDraft)
    }, 260)
    return () => window.clearTimeout(timer)
  }, [codeDraft, debouncedHtml])

  // Listen for auto-height ResizeObserver messages strictly from THIS iframe instance
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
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

  const patchEmbed = useCallback(
    (patch: Partial<HtmlEmbedProps>) => {
      updateAttributes({
        htmlEmbed: {
          ...embed,
          ...patch,
        },
      })
    },
    [embed, updateAttributes]
  )

  const handleViewModeChange = (next: HtmlEmbedViewMode) => {
    setViewMode(next)
    patchEmbed({ view_mode: next })
  }

  const handleGenerateTemplate = async () => {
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
    e.preventDefault()
    e.stopPropagation()
    const frameEl = frameRef.current
    if (!frameEl) return
    const rect = frameEl.getBoundingClientRect()
    const parentWidth = frameEl.parentElement?.getBoundingClientRect().width || paneWidth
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
        const refW = embed.width_mode === 'viewport_pct' ? paneWidth : parentWidth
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

    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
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
        const refW = embed.width_mode === 'viewport_pct' ? paneWidth : parentWidth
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

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const allowCdn = embed.allow_external_cdn ?? ctx.config.advanced.html_allow_external_cdn
  const srcdoc = useMemo(
    () => buildSandboxedSrcdoc(debouncedHtml, ctx.resolvedTheme, allowCdn),
    [debouncedHtml, ctx.resolvedTheme, allowCdn]
  )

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

  return (
    <NodeViewWrapper
      as="div"
      data-type="html-embed"
      data-block-id={blockId}
      className={`nb-html-embed-outer ${selected ? 'is-selected' : ''}`}
      contentEditable={false}
    >
      <div style={outerStyle} className="nb-html-embed-shell">
        {/* Liquid Glass Floating Control Bar */}
        <div className="mb-2 flex justify-center">
          <FloatingGlassSurface
            enabled={ctx.config.appearance.liquid_glass_enabled}
            blur={6}
            tint={0.82}
            className="flex w-full flex-wrap items-center gap-2 rounded-2xl px-2.5 py-1.5"
          >
            <input
              type="text"
              value={embed.title ?? ''}
              disabled={!editor.isEditable}
              onChange={(e) => patchEmbed({ title: e.target.value })}
              onKeyDown={(e) => e.stopPropagation()}
              placeholder="HTML 挂载标题…"
              className="min-w-[110px] max-w-[200px] flex-1 bg-transparent text-xs font-semibold outline-none placeholder:text-neutral-400"
            />

            {/* View mode tabs: Preview / Split / Code */}
            {ctx.config.appearance.liquid_glass_enabled ? (
              <GlassTabs<HtmlEmbedViewMode>
                aria-label="HTML 视图模式"
                size="sm"
                value={viewMode}
                onValueChange={handleViewModeChange}
                options={tabOptions}
              />
            ) : (
              <div className="inline-flex items-center rounded-full bg-black/[0.06] p-0.5 dark:bg-white/[0.08]">
                {tabOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => handleViewModeChange(opt.value)}
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                      viewMode === opt.value
                        ? 'bg-white text-neutral-900 shadow-xs dark:bg-neutral-700 dark:text-white'
                        : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white'
                    }`}
                  >
                    {opt.icon}
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            )}

            {/* Scope & Dimension Popover Trigger */}
            <div className="relative" ref={scopePopoverRef}>
              <button
                type="button"
                onClick={() => setScopeOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  scopeOpen
                    ? 'border-blue-500 bg-blue-500/12 text-blue-600 dark:text-blue-400'
                    : 'border-black/10 bg-black/[0.03] text-neutral-700 hover:bg-black/[0.07] dark:border-white/12 dark:bg-white/[0.06] dark:text-neutral-200'
                }`}
              >
                <SlidersHorizontal className="h-3 w-3" />
                <span>{scopeBadgeText}</span>
              </button>

              {scopeOpen && (
                <div className="absolute right-0 top-full z-50 mt-2 w-80" onMouseDown={(e) => e.stopPropagation()}>
                  <FloatingGlassSurface
                    enabled={ctx.config.appearance.liquid_glass_enabled}
                    className="space-y-3 p-3.5 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold">划定挂载范围（响应式）</span>
                      <button
                        type="button"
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
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                          embed.lock_fixed_px
                            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            : 'bg-black/5 text-neutral-500 hover:text-neutral-900 dark:bg-white/10 dark:text-neutral-300'
                        }`}
                      >
                        {embed.lock_fixed_px ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                        <span>{embed.lock_fixed_px ? '已锁像素' : '流式比例'}</span>
                      </button>
                    </div>

                    {/* Width presets */}
                    <div>
                      <div className="mb-1 text-[11px] text-neutral-500 dark:text-neutral-400">宽度范围</div>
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
                              onClick={() =>
                                patchEmbed({
                                  lock_fixed_px: false,
                                  width_mode: preset.mode,
                                  width_pct: preset.pct,
                                })
                              }
                              className={`rounded-lg border px-1.5 py-1 text-[11px] font-medium transition-colors ${
                                active
                                  ? 'border-blue-500 bg-blue-500/15 text-blue-600 dark:text-blue-400'
                                  : 'border-black/10 hover:bg-black/5 dark:border-white/12 dark:hover:bg-white/8'
                              }`}
                            >
                              {preset.label}
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    {/* Height mode */}
                    <div>
                      <div className="mb-1 text-[11px] text-neutral-500 dark:text-neutral-400">高度模式</div>
                      <div className="mb-2 grid grid-cols-3 gap-1">
                        {(
                          [
                            { value: 'aspect_ratio', label: '宽高比' },
                            { value: 'viewport_pct', label: '视口高度%' },
                            { value: 'auto_height', label: '自动撑高' },
                          ] as Array<{ value: HtmlHeightMode; label: string }>
                        ).map((hm) => (
                          <button
                            key={hm.value}
                            type="button"
                            onClick={() =>
                              patchEmbed({
                                lock_fixed_px: false,
                                height_mode: hm.value,
                              })
                            }
                            className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${
                              !embed.lock_fixed_px && embed.height_mode === hm.value
                                ? 'border-blue-500 bg-blue-500/15 text-blue-600 dark:text-blue-400'
                                : 'border-black/10 hover:bg-black/5 dark:border-white/12 dark:hover:bg-white/8'
                            }`}
                          >
                            {hm.label}
                          </button>
                        ))}
                      </div>

                      {!embed.lock_fixed_px && embed.height_mode === 'aspect_ratio' && (
                        <div className="flex items-center gap-1">
                          {ASPECT_PRESETS.map((r) => (
                            <button
                              key={r}
                              type="button"
                              onClick={() => patchEmbed({ aspect_ratio: r })}
                              className={`flex-1 rounded-md border py-1 text-[11px] ${
                                embed.aspect_ratio === r
                                  ? 'border-blue-500 bg-blue-500/12 text-blue-600 dark:text-blue-400'
                                  : 'border-black/10 hover:bg-black/5 dark:border-white/12'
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
                              onClick={() => patchEmbed({ viewport_height_pct: pct })}
                              className={`flex-1 rounded-md border py-1 text-[11px] ${
                                (embed.viewport_height_pct ?? 65) === pct
                                  ? 'border-blue-500 bg-blue-500/12 text-blue-600 dark:text-blue-400'
                                  : 'border-black/10 hover:bg-black/5 dark:border-white/12'
                              }`}
                            >
                              {pct}% vh
                            </button>
                          ))}
                        </div>
                      )}

                      {!embed.lock_fixed_px && embed.height_mode === 'auto_height' && (
                        <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                          通过内部 ResizeObserver 自动上报内容高度，消除双滚动条。
                        </p>
                      )}
                    </div>

                    <div className="flex items-center justify-between border-t border-black/8 pt-2 dark:border-white/10">
                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-neutral-600 dark:text-neutral-300">
                        <input
                          type="checkbox"
                          checked={allowCdn}
                          onChange={(e) => patchEmbed({ allow_external_cdn: e.target.checked })}
                          className="rounded"
                        />
                        <span>允许沙箱内访问外部 CDN</span>
                      </label>
                      <span className="text-[10px] text-neutral-400">沙箱隔离</span>
                    </div>
                  </FloatingGlassSurface>
                </div>
              )}
            </div>

            {/* One-click Responsive Template Generator */}
            {editor.isEditable && (
              <button
                type="button"
                disabled={generating}
                onClick={handleGenerateTemplate}
                title="按当前范围一键生成响应式单文件 HTML 模板"
                className="inline-flex items-center gap-1 rounded-full bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white shadow-xs transition-colors hover:bg-blue-500 disabled:opacity-50"
              >
                <Sparkles className="h-3 w-3" />
                <span>{generating ? '生成中…' : '生成模板'}</span>
              </button>
            )}

            <div className="ml-auto flex items-center gap-0.5">
              <button
                type="button"
                title="复制 HTML 源码"
                onClick={handleCopyHtml}
                className="rounded-lg p-1.5 text-neutral-500 hover:bg-black/6 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/10 dark:hover:text-white"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                title="重新加载沙箱"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="rounded-lg p-1.5 text-neutral-500 hover:bg-black/6 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/10 dark:hover:text-white"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
              {editor.isEditable && (
                <button
                  type="button"
                  title="删除 HTML 挂载块"
                  onClick={() => deleteNode()}
                  className="rounded-lg p-1.5 text-neutral-400 hover:bg-rose-500/10 hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </FloatingGlassSurface>
        </div>

        {/* Sandboxed Viewport / Source / Split Body */}
        <div
          ref={frameRef}
          className="nb-html-embed-frame"
          style={viewMode === 'preview' ? previewStageStyle : undefined}
        >
          {dragPreview && (
            <div className="pointer-events-none absolute left-1/2 top-3 z-30 -translate-x-1/2 rounded-full bg-neutral-950/85 px-3 py-1 text-xs font-medium text-white shadow-md backdrop-blur-sm">
              {dragPreview.label}
            </div>
          )}

          {/* Prevent iframe from swallowing pointermove while resizing */}
          {dragPreview && <div className="absolute inset-0 z-20 cursor-nwse-resize" />}

          {viewMode === 'preview' && (
            <iframe
              key={reloadNonce}
              ref={iframeRef}
              title={embed.title || 'HTML 沙箱预览'}
              sandbox="allow-scripts allow-forms allow-popups"
              srcDoc={srcdoc}
              className="block h-full w-full border-0 bg-transparent"
            />
          )}

          {viewMode === 'code' && (
            <textarea
              value={codeDraft}
              disabled={!editor.isEditable}
              onChange={(e) => {
                setCodeDraft(e.target.value)
                patchEmbed({ html: e.target.value })
              }}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Tab') {
                  e.preventDefault()
                  const el = e.currentTarget
                  const start = el.selectionStart
                  const end = el.selectionEnd
                  const indent = ' '.repeat(ctx.config.editor.tab_size)
                  const next = codeDraft.slice(0, start) + indent + codeDraft.slice(end)
                  setCodeDraft(next)
                  patchEmbed({ html: next })
                  requestAnimationFrame(() => el.setSelectionRange(start + indent.length, start + indent.length))
                }
              }}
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
                onChange={(e) => {
                  setCodeDraft(e.target.value)
                  patchEmbed({ html: e.target.value })
                }}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Tab') {
                    e.preventDefault()
                    const el = e.currentTarget
                    const start = el.selectionStart
                    const end = el.selectionEnd
                    const indent = ' '.repeat(ctx.config.editor.tab_size)
                    const next = codeDraft.slice(0, start) + indent + codeDraft.slice(end)
                    setCodeDraft(next)
                    patchEmbed({ html: next })
                    requestAnimationFrame(() => el.setSelectionRange(start + indent.length, start + indent.length))
                  }
                }}
                spellCheck={false}
                placeholder="编辑 HTML 源码（右侧实时预览）…"
                className="block h-full min-h-[360px] w-full resize-none bg-neutral-50 p-3 font-mono text-xs leading-relaxed text-neutral-900 outline-none dark:bg-neutral-950 dark:text-neutral-100"
              />
              <div className="relative h-full min-h-[360px] w-full">
                <iframe
                  key={reloadNonce}
                  ref={iframeRef}
                  title={embed.title || 'HTML 沙箱分屏预览'}
                  sandbox="allow-scripts allow-forms allow-popups"
                  srcDoc={srcdoc}
                  className="absolute inset-0 block h-full w-full border-0 bg-transparent"
                />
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
