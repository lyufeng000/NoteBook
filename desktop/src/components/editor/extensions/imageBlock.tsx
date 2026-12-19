import { useCallback, useEffect, useRef, useState } from 'react'
import { Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Image as ImageIcon, Trash2, Upload } from 'lucide-react'
import { resolveAssetUrl } from '@/lib/ipc'
import { useEditorContext } from '../EditorContext'
import {
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
} from '../FloatingGlassSurface'

const WIDTH_PRESETS = [50, 75, 100]

function sanitizeWidthPct(val: unknown): number {
  const num = typeof val === 'number' ? val : Number.parseFloat(String(val ?? '100'))
  if (!Number.isFinite(num)) return 100
  return Math.min(100, Math.max(20, Math.round(num)))
}

function ImageBlockNodeView({ node, updateAttributes, editor, selected, deleteNode }: NodeViewProps) {
  const ctx = useEditorContext()
  const assetHash = String(node.attrs.assetHash ?? '')
  const fallbackSrc = String(node.attrs.src ?? '')
  const widthPct = sanitizeWidthPct(node.attrs.widthPct)
  const caption = String(node.attrs.caption ?? '')
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  const resolvedUrl = resolveAssetUrl(assetHash, fallbackSrc)
  const figureRef = useRef<HTMLElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const [draggingPct, setDraggingPct] = useState<number | null>(null)
  const [uploading, setUploading] = useState(false)
  const [imgError, setImgError] = useState(false)
  const [captionDraft, setCaptionDraft] = useState(caption)
  const captionDraftRef = useRef(captionDraft)
  captionDraftRef.current = captionDraft
  const captionRef = useRef(caption)
  captionRef.current = caption
  const [hovered, setHovered] = useState(false)
  const glassEnabled = ctx.config.appearance.liquid_glass_enabled

  useEffect(() => {
    setImgError(false)
  }, [resolvedUrl])

  useEffect(() => {
    setCaptionDraft(caption)
  }, [caption])

  const flushCaptionDraft = useCallback((): boolean => {
    if (!editor.isEditable || editor.isDestroyed) return false
    if (captionDraftRef.current === captionRef.current) return false
    updateAttributes({ caption: captionDraftRef.current })
    return true
  }, [editor, updateAttributes])

  const hasPendingCaptionDraft = useCallback((): boolean => {
    return captionDraftRef.current !== captionRef.current
  }, [])

  useEffect(() => {
    return ctx.registerDraftFlusher(flushCaptionDraft, hasPendingCaptionDraft)
  }, [ctx.registerDraftFlusher, flushCaptionDraft, hasPendingCaptionDraft])

  useEffect(() => () => dragCleanupRef.current?.(), [])

  const displayPct = draggingPct ?? widthPct

  const handleResizeStart = (side: 'left' | 'right', e: React.PointerEvent) => {
    if (!editor.isEditable || e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    dragCleanupRef.current?.()
    const parentEl = figureRef.current?.parentElement
    if (!parentEl) return
    const containerWidth = parentEl.getBoundingClientRect().width
    if (containerWidth <= 0) return
    const startX = e.clientX
    const startWidthPx = (widthPct / 100) * containerWidth

    const calcPct = (clientX: number) => {
      const delta = (clientX - startX) * (side === 'right' ? 2 : -2)
      const nextPx = Math.max(containerWidth * 0.2, Math.min(containerWidth, startWidthPx + delta))
      return Math.round((nextPx / containerWidth) * 100)
    }

    const onMove = (ev: PointerEvent) => {
      setDraggingPct(calcPct(ev.clientX))
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      dragCleanupRef.current = null
    }

    const onUp = (ev: PointerEvent) => {
      cleanup()
      const pct = calcPct(ev.clientX)
      setDraggingPct(null)
      updateAttributes({ widthPct: pct })
    }

    const onCancel = () => {
      cleanup()
      setDraggingPct(null)
    }

    dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const handleReplaceFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !editor.isEditable) return
    setUploading(true)
    try {
      const res = await ctx.onUploadAsset(file)
      if (!editor.isDestroyed) {
        setImgError(false)
        updateAttributes({ assetHash: res.hash, src: res.url })
      }
      ctx.onNotify?.(`图片已入库（${res.filename}）`, 'success')
    } catch (err) {
      ctx.onNotify?.(`上传图片失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setUploading(false)
    }
  }

  return (
    <NodeViewWrapper
      as="div"
      data-type="image-block"
      data-block-id={blockId}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={`nb-image-block group ${selected ? 'is-selected' : ''}`}
      contentEditable={false}
    >
      <figure
        ref={figureRef}
        className="nb-image-figure"
        style={{ width: `${displayPct}%` }}
      >
        {resolvedUrl ? (
          <div className="relative overflow-hidden rounded-lg border border-neutral-200/80 bg-neutral-100/60 dark:border-neutral-800 dark:bg-neutral-900/60">
            {imgError ? (
              <div className="flex min-h-[120px] flex-col items-center justify-center gap-1.5 px-4 py-6 text-xs text-neutral-500 dark:text-neutral-400">
                <ImageIcon className="h-5 w-5 opacity-60" />
                <span>图片加载失败</span>
              </div>
            ) : (
              <img
                src={resolvedUrl}
                alt={caption || '嵌入图片'}
                draggable={false}
                onError={() => setImgError(true)}
                className="block h-auto w-full select-none object-contain"
              />
            )}

            {editor.isEditable && !imgError && (
              <>
                <div
                  role="separator"
                  aria-label="向左调整图片宽度"
                  onPointerDown={(e) => handleResizeStart('left', e)}
                  className="nb-image-resize-handle nb-image-resize-left"
                />
                <div
                  role="separator"
                  aria-label="向右调整图片宽度"
                  onPointerDown={(e) => handleResizeStart('right', e)}
                  className="nb-image-resize-handle nb-image-resize-right"
                />
              </>
            )}

            {draggingPct !== null && (
              <div className="pointer-events-none absolute left-1/2 top-2 -translate-x-1/2 rounded-full border border-white/20 bg-neutral-900/80 px-3 py-0.5 text-xs font-semibold text-white shadow-md backdrop-blur-md">
                {draggingPct}%
              </div>
            )}

            {editor.isEditable && (hovered || selected || imgError) && (
              <div className="nb-image-hover-bar" style={{ opacity: 1 }}>
                <AdaptiveGlassButtonGroup
                  glassEnabled={glassEnabled}
                  material="clear"
                  size="sm"
                  aria-label="图片控制条"
                >
                  {WIDTH_PRESETS.map((pct) => (
                    <AdaptiveGlassButtonGroupItem
                      key={pct}
                      active={Math.abs(widthPct - pct) <= 2}
                      onClick={() => updateAttributes({ widthPct: pct })}
                      className="px-2 text-[11px]"
                    >
                      {pct}%
                    </AdaptiveGlassButtonGroupItem>
                  ))}
                  <AdaptiveGlassButtonGroupSeparator />
                  <AdaptiveGlassButtonGroupItem
                    title="替换图片"
                    aria-label="替换图片"
                    onClick={() => fileInputRef.current?.click()}
                    className="aspect-square !w-7 !px-0"
                  >
                    <Upload className="h-3.5 w-3.5" />
                  </AdaptiveGlassButtonGroupItem>
                  <AdaptiveGlassButtonGroupItem
                    title="删除图片"
                    aria-label="删除图片"
                    onClick={() => deleteNode()}
                    className="aspect-square !w-7 !px-0 text-red-600 dark:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </AdaptiveGlassButtonGroupItem>
                </AdaptiveGlassButtonGroup>
              </div>
            )}
          </div>
        ) : (
          <div className="flex w-full items-center gap-2 rounded-xl border border-dashed border-neutral-300 bg-neutral-50/80 px-3 py-6 text-sm text-neutral-500 dark:border-neutral-700 dark:bg-neutral-900/50 dark:text-neutral-400">
            <button
              type="button"
              disabled={uploading || !editor.isEditable}
              onClick={() => {
                if (!editor.isEditable) return
                fileInputRef.current?.click()
              }}
              className="flex flex-1 cursor-pointer items-center justify-center gap-2 py-2 transition-colors hover:text-[var(--nb-accent)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <ImageIcon className="h-5 w-5" />
              <span>{uploading ? '正在去重入库…' : '点击选择图片，或直接粘贴截屏 / 拖拽图片到编辑器'}</span>
            </button>
            {editor.isEditable && (
              <button
                type="button"
                title="删除空图片块"
                aria-label="删除空图片块"
                onClick={() => deleteNode()}
                className="nb-glass-micro flex aspect-square h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-red-600 dark:text-red-400"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        )}

        <figcaption className="mt-1.5 text-center">
          <input
            type="text"
            value={captionDraft}
            disabled={!editor.isEditable}
            onChange={(e) => setCaptionDraft(e.target.value)}
            onBlur={() => {
              if (editor.isEditable && captionDraft !== caption) {
                updateAttributes({ caption: captionDraft })
              }
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault()
                if (editor.isEditable && captionDraft !== caption) {
                  updateAttributes({ caption: captionDraft })
                }
                ctx.triggerSave()
                return
              }
              if (e.key === 'Enter') {
                e.preventDefault()
                if (editor.isEditable && captionDraft !== caption) {
                  updateAttributes({ caption: captionDraft })
                }
                editor.commands.focus()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setCaptionDraft(caption)
                editor.commands.focus()
              }
            }}
            placeholder="添加图片说明…"
            className="w-full bg-transparent text-center text-xs text-neutral-500 outline-none placeholder:text-neutral-400/70 focus:text-neutral-800 dark:text-neutral-400 dark:focus:text-neutral-200"
          />
        </figcaption>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handleReplaceFile}
        />
      </figure>
    </NodeViewWrapper>
  )
}

export const ImageBlock = Node.create({
  name: 'imageBlock',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      assetHash: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-asset-hash') || '',
        renderHTML: (attrs) => ({ 'data-asset-hash': attrs.assetHash || '' }),
      },
      src: {
        default: '',
        parseHTML: (el) => el.querySelector('img')?.getAttribute('src') || el.getAttribute('data-src') || '',
        renderHTML: (attrs) => ({ 'data-src': attrs.src || '' }),
      },
      widthPct: {
        default: 100,
        parseHTML: (el) => sanitizeWidthPct(el.getAttribute('data-width-pct')),
        renderHTML: (attrs) => ({ 'data-width-pct': attrs.widthPct ?? 100 }),
      },
      caption: {
        default: '',
        parseHTML: (el) => el.querySelector('figcaption')?.textContent || '',
        renderHTML: (attrs) => ({ 'data-caption': attrs.caption || '' }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'figure[data-type="image-block"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'figure',
      mergeAttributes(HTMLAttributes, { 'data-type': 'image-block', class: 'nb-image-block' }),
      ['img', { src: HTMLAttributes['data-src'] || '', alt: HTMLAttributes['data-caption'] || '' }],
      ['figcaption', {}, HTMLAttributes['data-caption'] || ''],
    ]
  },

  addNodeView() {
    return ReactNodeViewRenderer(ImageBlockNodeView)
  },
})
