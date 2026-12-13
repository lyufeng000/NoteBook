import { useState, useRef, useEffect } from 'react'
import { Node, mergeAttributes, wrappingInputRule } from '@tiptap/core'
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import type { BlockBgColor } from '@/lib/types'
import { BLOCK_BG_COLORS } from './quoteBlock'
import { useEditorContext } from '../EditorContext'
import { FloatingGlassSurface } from '../FloatingGlassSurface'

const CALLOUT_ICONS = ['✦', 'ℹ', '⚠', '★', '✎', '∑', '⚡', '⌘', '◈', '✓', '✕', '⚑']

function CalloutNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const ctx = useEditorContext()
  const [pickerOpen, setPickerOpen] = useState(false)
  const pickerRef = useRef<HTMLDivElement>(null)
  const icon = String(node.attrs.icon || '✦')
  const bgColor = (node.attrs.bgColor as BlockBgColor) || 'blue'
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  useEffect(() => {
    if (!pickerOpen) return
    const handlePointerDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as globalThis.Node)) {
        setPickerOpen(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [pickerOpen])

  return (
    <NodeViewWrapper
      as="aside"
      data-type="callout"
      data-block-id={blockId}
      data-bg-color={bgColor}
      className={`nb-callout nb-bg-${bgColor}`}
    >
      <div className="nb-callout-icon-wrap" contentEditable={false} ref={pickerRef}>
        <button
          type="button"
          className="nb-callout-icon-btn"
          title="更换图标与底色"
          onClick={() => {
            if (!editor.isEditable) return
            setPickerOpen((v) => !v)
          }}
        >
          {icon}
        </button>

        {pickerOpen && (
          <div className="absolute left-0 top-9 z-40">
            <FloatingGlassSurface
              enabled={ctx.config.appearance.liquid_glass_enabled}
              className="w-56 p-2.5"
            >
              <div className="mb-1.5 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                选择图标
              </div>
              <div className="mb-2.5 grid grid-cols-6 gap-1">
                {CALLOUT_ICONS.map((sym) => (
                  <button
                    key={sym}
                    type="button"
                    onClick={() => {
                      updateAttributes({ icon: sym })
                      setPickerOpen(false)
                    }}
                    className={`flex h-7 w-7 items-center justify-center rounded-md text-sm transition-colors hover:bg-black/8 dark:hover:bg-white/12 ${
                      sym === icon ? 'bg-blue-500/15 text-blue-600 dark:text-blue-400' : ''
                    }`}
                  >
                    {sym}
                  </button>
                ))}
              </div>
              <div className="mb-1.5 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                背景底色
              </div>
              <div className="flex flex-wrap gap-1.5">
                {BLOCK_BG_COLORS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    title={c.label}
                    onClick={() => {
                      updateAttributes({ bgColor: c.value })
                      setPickerOpen(false)
                    }}
                    className={`h-5 w-5 rounded-full border transition-transform hover:scale-110 ${c.swatchClass} ${
                      bgColor === c.value ? 'ring-2 ring-blue-500 ring-offset-1 dark:ring-offset-neutral-900' : ''
                    }`}
                  />
                ))}
              </div>
            </FloatingGlassSurface>
          </div>
        )}
      </div>

      <NodeViewContent className="nb-callout-content" />
    </NodeViewWrapper>
  )
}

export const CalloutBlock = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,

  addAttributes() {
    return {
      icon: {
        default: '✦',
        parseHTML: (el) => el.getAttribute('data-icon') || '✦',
        renderHTML: (attrs) => ({ 'data-icon': attrs.icon || '✦' }),
      },
      bgColor: {
        default: 'blue' as BlockBgColor,
        parseHTML: (el) => (el.getAttribute('data-bg-color') as BlockBgColor) || 'blue',
        renderHTML: (attrs) => ({ 'data-bg-color': attrs.bgColor || 'blue' }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'aside[data-type="callout"]' }, { tag: 'div[data-type="callout"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'aside',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'callout',
        class: `nb-callout nb-bg-${HTMLAttributes['data-bg-color'] || 'blue'}`,
      }),
      0,
    ]
  },

  addNodeView() {
    return ReactNodeViewRenderer(CalloutNodeView)
  },

  addInputRules() {
    return [
      wrappingInputRule({
        find: /^::callout\s$/,
        type: this.type,
        getAttributes: () => ({ icon: '✦', bgColor: 'blue' }),
      }),
    ]
  },

  addKeyboardShortcuts() {
    return {
      Backspace: ({ editor }) => {
        const { state } = editor
        const { selection } = state
        if (!selection.empty) return false
        const $from = selection.$from
        // If cursor is at start of the first empty paragraph inside a callout, unwrap callout
        if ($from.parentOffset !== 0) return false
        for (let d = $from.depth; d > 0; d--) {
          if ($from.node(d).type.name === 'callout') {
            if ($from.index(d) === 0 && $from.parent.textContent.length === 0) {
              return editor.commands.lift('callout')
            }
            break
          }
        }
        return false
      },
    }
  },
})
