import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { ArrowUpRight, Link2, Search, Trash2 } from 'lucide-react'
import { PageIcon } from '@/components/layout/PageIcon'
import { useEditorContext } from '../EditorContext'
import { AdaptiveGlassInput, FloatingGlassSurface } from '../FloatingGlassSurface'

const pendingAutoOpenPickerIds = new Set<string>()

/**
 * Request that the newly mounted `SubpageLinkNodeView` for `blockId` immediately open
 * its target-page picker popover once.
 */
export function requestOpenSubpagePicker(blockId: string): void {
  if (blockId) {
    pendingAutoOpenPickerIds.add(blockId)
  }
}

function consumePendingSubpagePicker(blockId?: string): boolean {
  if (!blockId || !pendingAutoOpenPickerIds.has(blockId)) return false
  pendingAutoOpenPickerIds.delete(blockId)
  return true
}

function SubpageLinkNodeView({ node, updateAttributes, editor, getPos, selected, deleteNode }: NodeViewProps) {
  const ctx = useEditorContext()
  const glassEnabled = ctx.config.appearance.liquid_glass_enabled
  const targetPageId = String(node.attrs.targetPageId ?? '')
  const storedName = String(node.attrs.targetPageName ?? '未命名页面')
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  const [pickerOpen, setPickerOpen] = useState(() =>
    editor.isEditable ? consumePendingSubpagePicker(blockId) : false
  )
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null)
  const [search, setSearch] = useState('')
  const wrapRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (editor.isEditable && consumePendingSubpagePicker(blockId)) {
      setPickerOpen(true)
    }
  }, [blockId, editor.isEditable])

  const livePage = ctx.allPages.find((p) => p.id === targetPageId && p.deleted_at === null)
  const displayName = livePage ? livePage.name : storedName
  const displayIcon = livePage?.icon || null

  useEffect(() => {
    if (!editor.isEditable || editor.isDestroyed) return
    if (!livePage || livePage.name === storedName) return
    const pos = typeof getPos === 'function' ? getPos() : null
    if (typeof pos !== 'number') return
    const curNode = editor.state.doc.nodeAt(pos)
    if (!curNode || curNode.type.name !== 'subpageLink') return
    const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
      ...curNode.attrs,
      targetPageName: livePage.name,
    })
    tr.setMeta('addToHistory', false)
    editor.view.dispatch(tr)
  }, [editor, getPos, livePage, storedName])

  useEffect(() => {
    if (!pickerOpen) {
      setCoords(null)
      setSearch('')
      return
    }
    const updateCoords = () => {
      const rect = wrapRef.current?.getBoundingClientRect()
      if (!rect) return
      const w = 320
      const h = popoverRef.current?.offsetHeight || 280
      const x = Math.max(12, Math.min(window.innerWidth - w - 12, rect.left))
      const y =
        rect.bottom + 8 + h < window.innerHeight
          ? rect.bottom + 8
          : Math.max(12, rect.top - h - 8)
      setCoords({ x, y })
    }
    updateCoords()
    const raf = requestAnimationFrame(updateCoords)
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as globalThis.Node
      if (
        wrapRef.current &&
        !wrapRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setPickerOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPickerOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('scroll', updateCoords, true)
    window.addEventListener('resize', updateCoords)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('scroll', updateCoords, true)
      window.removeEventListener('resize', updateCoords)
    }
  }, [pickerOpen])

  const filteredPages = ctx.allPages.filter(
    (p) =>
      p.deleted_at === null &&
      p.id !== ctx.pageId &&
      (!search.trim() ||
        p.name.toLowerCase().includes(search.trim().toLowerCase()) ||
        p.id.toLowerCase().includes(search.trim().toLowerCase()))
  )

  return (
    <NodeViewWrapper
      as="div"
      ref={wrapRef}
      data-type="subpage-link"
      data-block-id={blockId}
      data-target-page-id={targetPageId}
      className={`nb-subpage-link group relative ${selected ? 'is-selected' : ''}`}
      contentEditable={false}
    >
      <div
        role="link"
        tabIndex={0}
        onClick={(e) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey) return
          if (targetPageId && livePage) {
            ctx.onNavigatePage(targetPageId)
          } else if (editor.isEditable) {
            setPickerOpen(true)
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            if (targetPageId && livePage) {
              ctx.onNavigatePage(targetPageId)
            } else if (editor.isEditable) {
              setPickerOpen(true)
            }
          }
        }}
        className="nb-subpage-link-card"
      >
        <PageIcon
          icon={displayIcon}
          size={20}
          className="text-neutral-500 dark:text-neutral-400"
          imgClassName="rounded-[4px]"
        />
        <span className="min-w-0 flex-1 truncate text-left font-medium">{displayName}</span>
        {!livePage && targetPageId && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">
            目标页未找到
          </span>
        )}
        {targetPageId && (
          <span className="font-mono text-[11px] text-neutral-400">{targetPageId}</span>
        )}
        <ArrowUpRight className="h-4 w-4 shrink-0 text-neutral-400 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--nb-accent)]" />
      </div>

      {editor.isEditable && (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            title="切换链接目标页面"
            onClick={(e) => {
              e.stopPropagation()
              setPickerOpen((v) => !v)
            }}
            className="nb-subpage-switch-btn nb-glass-micro rounded-full"
          >
            <Link2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="删除子页面卡片"
            aria-label="删除子页面卡片"
            onClick={(e) => {
              e.stopPropagation()
              deleteNode()
            }}
            className="nb-subpage-switch-btn nb-glass-micro rounded-full hover:text-red-600 dark:hover:text-red-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {pickerOpen &&
        coords &&
        createPortal(
          <div
            ref={popoverRef}
            style={{ position: 'fixed', left: `${coords.x}px`, top: `${coords.y}px`, zIndex: 40 }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <FloatingGlassSurface
              enabled={glassEnabled}
              blur={4}
              className="w-80 p-3"
            >
              <AdaptiveGlassInput
                glassEnabled={glassEnabled}
                size="sm"
                autoFocus
                start={<Search className="h-3.5 w-3.5" />}
                value={search}
                onValueChange={(v) => setSearch(v)}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Escape') setPickerOpen(false)
                }}
                placeholder="搜索页面名或短 ID…"
                className="mb-2 w-full"
              />
              <div className="nb-scroll max-h-52 space-y-0.5 overflow-y-auto">
                {filteredPages.length === 0 ? (
                  <div className="px-2 py-3 text-center text-xs opacity-60">暂无匹配页面</div>
                ) : (
                  filteredPages.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        updateAttributes({
                          targetPageId: p.id,
                          targetPageName: p.name,
                        })
                        setPickerOpen(false)
                      }}
                      className={`flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs transition-colors ${
                        p.id === targetPageId
                          ? 'nb-glass-active text-[var(--nb-accent-text)]'
                          : 'nb-glass-micro'
                      }`}
                    >
                      <PageIcon icon={p.icon} size={16} imgClassName="rounded-[3px]" />
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                      <span className="nb-glass-chip rounded px-1.5 py-0.5 font-mono text-[10px] opacity-70">
                        {p.id}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </FloatingGlassSurface>
          </div>,
          document.body
        )}
    </NodeViewWrapper>
  )
}

export const SubpageLinkBlock = Node.create({
  name: 'subpageLink',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      targetPageId: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-target-page-id') || '',
        renderHTML: (attrs) => ({ 'data-target-page-id': attrs.targetPageId || '' }),
      },
      targetPageName: {
        default: '未命名页面',
        parseHTML: (el) => el.getAttribute('data-target-page-name') || el.textContent || '未命名页面',
        renderHTML: (attrs) => ({ 'data-target-page-name': attrs.targetPageName || '' }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-type="subpage-link"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-type': 'subpage-link', class: 'nb-subpage-link' }),
      HTMLAttributes['data-target-page-name'] || '页面链接',
    ]
  },

  addNodeView() {
    return ReactNodeViewRenderer(SubpageLinkNodeView)
  },
})
