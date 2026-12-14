import { Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { ChevronRight, ListTree } from 'lucide-react'
import { useEditorContext, useEditorToc } from '../EditorContext'

function TocBlockNodeView({ node, selected }: NodeViewProps) {
  const ctx = useEditorContext()
  const tocItems = useEditorToc()
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  return (
    <NodeViewWrapper
      as="nav"
      aria-label="页内目录"
      data-type="toc-block"
      data-block-id={blockId}
      className={`nb-toc-block ${selected ? 'is-selected' : ''}`}
      contentEditable={false}
    >
      <div className="nb-toc-header">
        <ListTree className="h-3.5 w-3.5" />
        <span>页内目录</span>
        <span className="ml-auto text-[11px] opacity-60">{tocItems.length} 项</span>
      </div>

      {tocItems.length === 0 ? (
        <div className="px-2 py-2 text-xs text-neutral-400">
          当前页面暂无 H1–H4 标题，添加标题后会自动同步目录
        </div>
      ) : (
        <ul className="nb-toc-list">
          {tocItems.map((item) => (
            <li
              key={item.blockId}
              style={{ paddingLeft: `${(item.level - 1) * 14}px` }}
            >
              <button
                type="button"
                onClick={() => ctx.onJumpToBlock(item.blockId)}
                className="nb-toc-item-btn"
              >
                {item.isToggle && (
                  <ChevronRight
                    className={`h-3 w-3 shrink-0 opacity-60 transition-transform ${
                      item.collapsed ? '' : 'rotate-90'
                    }`}
                  />
                )}
                <span className="truncate">{item.text}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </NodeViewWrapper>
  )
}

export const TocBlock = Node.create({
  name: 'tocBlock',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  parseHTML() {
    return [{ tag: 'nav[data-type="toc-block"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['nav', mergeAttributes(HTMLAttributes, { 'data-type': 'toc-block', class: 'nb-toc-block' })]
  },

  addNodeView() {
    return ReactNodeViewRenderer(TocBlockNodeView)
  },
})
