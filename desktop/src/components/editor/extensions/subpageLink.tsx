import { useEffect, useRef, useState } from 'react'
import { Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { ArrowUpRight, FileText, Link2 } from 'lucide-react'
import { useEditorContext } from '../EditorContext'
import { FloatingGlassSurface } from '../FloatingGlassSurface'

function SubpageLinkNodeView({ node, updateAttributes, editor, selected }: NodeViewProps) {
  const ctx = useEditorContext()
  const targetPageId = String(node.attrs.targetPageId ?? '')
  const storedName = String(node.attrs.targetPageName ?? '未命名页面')
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  const [pickerOpen, setPickerOpen] = useState(false)
  const [search, setSearch] = useState('')
  const wrapRef = useRef<HTMLDivElement>(null)

  const livePage = ctx.allPages.find((p) => p.id === targetPageId && p.deleted_at === null)
  const displayName = livePage ? livePage.name : storedName
  const displayIcon = livePage?.icon || null

  useEffect(() => {
    if (!pickerOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as globalThis.Node)) {
        setPickerOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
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
      <button
        type="button"
        onClick={() => {
          if (targetPageId && livePage) {
            ctx.onNavigatePage(targetPageId)
          } else {
            setPickerOpen(true)
          }
        }}
        className="nb-subpage-link-card"
      >
        <span className="nb-subpage-icon">
          {displayIcon ? (
            <span>{displayIcon}</span>
          ) : (
            <FileText className="h-4 w-4 text-neutral-500 dark:text-neutral-400" />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate text-left font-medium">{displayName}</span>
        {!livePage && targetPageId && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">
            目标页未找到
          </span>
        )}
        <span className="font-mono text-[11px] text-neutral-400">{targetPageId}</span>
        <ArrowUpRight className="h-4 w-4 shrink-0 text-neutral-400 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-blue-500" />
      </button>

      {editor.isEditable && (
        <button
          type="button"
          title="切换链接目标页面"
          onClick={(e) => {
            e.stopPropagation()
            setPickerOpen((v) => !v)
          }}
          className="nb-subpage-switch-btn"
        >
          <Link2 className="h-3.5 w-3.5" />
        </button>
      )}

      {pickerOpen && (
        <div className="absolute left-0 top-full z-40 mt-1.5 w-80" onMouseDown={(e) => e.stopPropagation()}>
          <FloatingGlassSurface
            enabled={ctx.config.appearance.liquid_glass_enabled}
            className="p-2"
          >
            <input
              type="text"
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Escape') setPickerOpen(false)
              }}
              placeholder="搜索页面名或短 ID…"
              className="mb-1.5 w-full rounded-lg border border-neutral-300/80 bg-white/80 px-2.5 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900/90"
            />
            <div className="max-h-52 overflow-y-auto">
              {filteredPages.length === 0 ? (
                <div className="px-2 py-3 text-center text-xs text-neutral-400">暂无匹配页面</div>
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
                    className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-black/6 dark:hover:bg-white/10 ${
                      p.id === targetPageId ? 'bg-blue-500/12 text-blue-600 dark:text-blue-400' : ''
                    }`}
                  >
                    <span className="w-4 text-center">{p.icon || '📄'}</span>
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    <span className="font-mono text-[10px] text-neutral-400">{p.id}</span>
                  </button>
                ))
              )}
            </div>
          </FloatingGlassSurface>
        </div>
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
