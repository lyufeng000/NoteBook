import { useRef, useState } from 'react'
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

function ImageBlockNodeView({ node, updateAttributes, editor, selected, deleteNode }: NodeViewProps) {
  const ctx = useEditorContext()
  const assetHash = String(node.attrs.assetHash ?? '')
  const fallbackSrc = String(node.attrs.src ?? '')
  const widthPct = Math.min(100, Math.max(20, Number(node.attrs.widthPct ?? 100)))
  const caption = String(node.attrs.caption ?? '')
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  const resolvedUrl = resolveAssetUrl(assetHash, fallbackSrc)
  const figureRef = useRef<HTMLElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [draggingPct, setDraggingPct] = useState<number | null>(null)
  const [uploading, setUploading] = useState(false)
  const [hovered, setHovered] = useState(false)
  const glassEnabled = ctx.config.appearance.liquid_glass_enabled

  const displayPct = draggingPct ?? widthPct

  const handleResizeStart = (side: 'left' | 'right', e: React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const parentEl = figureRef.current?.parentElement
    if (!parentEl) return
    const containerWidth = parentEl.getBoundingClientRect().width
    if (containerWidth <= 0) return
    const startX = e.clientX
    const startWidthPx = (widthPct / 100) * containerWidth

    const onMove = (ev: PointerEvent) => {
      const delta = (ev.clientX - startX) * (side === 'right' ? 2 : -2)
      const nextPx = Math.max(containerWidth * 0.2, Math.min(containerWidth, startWidthPx + delta))
      const pct = Math.round((nextPx / containerWidth) * 100)
      setDraggingPct(pct)
    }

    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      const delta = (ev.clientX - startX) * (side === 'right' ? 2 : -2)
      const nextPx = Math.max(containerWidth * 0.2, Math.min(containerWidth, startWidthPx + delta))
      const pct = Math.round((nextPx / containerWidth) * 100)
      setDraggingPct(null)
      updateAttributes({ widthPct: pct })
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const handleReplaceFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setUploading(true)
    try {
      const res = await ctx.onUploadAsset(file)
      updateAttributes({ assetHash: res.hash, src: res.url })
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
            <img
              src={resolvedUrl}
              alt={caption || '嵌入图片'}
              draggable={false}
              className="block h-auto w-full select-none object-contain"
            />

            {editor.isEditable && (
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

            {editor.isEditable && (hovered || selected) && (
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
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-neutral-300 bg-neutral-50/80 py-8 text-sm text-neutral-500 transition-colors hover:border-[var(--nb-accent)] hover:text-[var(--nb-accent)] dark:border-neutral-700 dark:bg-neutral-900/50 dark:text-neutral-400"
          >
            <ImageIcon className="h-5 w-5" />
            <span>{uploading ? '正在去重入库…' : '点击选择图片，或直接粘贴截屏 / 拖拽图片到编辑器'}</span>
          </button>
        )}

        <figcaption className="mt-1.5 text-center">
          <input
            type="text"
            value={caption}
            disabled={!editor.isEditable}
            onChange={(e) => updateAttributes({ caption: e.target.value })}
            onKeyDown={(e) => e.stopPropagation()}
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
        parseHTML: (el) => Number(el.getAttribute('data-width-pct') || 100),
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
