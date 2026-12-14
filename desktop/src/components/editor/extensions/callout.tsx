import { useState, useRef, useEffect, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Node, mergeAttributes, wrappingInputRule } from '@tiptap/core'
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { isCustomHexColor, isPastelHex } from '@/lib/colors'
import type { BlockBgColor } from '@/lib/types'
import { normalizeBgColor } from '../serializer'
import { BlockBgColorPalette } from '../menus/BlockColorPicker'
import { useEditorContext } from '../EditorContext'
import { FloatingGlassSurface } from '../FloatingGlassSurface'

const CALLOUT_ICONS = ['✦', 'ℹ', '⚠', '★', '✎', '∑', '⚡', '⌘', '◈', '✓', '✕', '⚑']

function CalloutNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const ctx = useEditorContext()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null)
  const triggerRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const icon = String(node.attrs.icon || '✦')
  const rawBg = node.attrs.bgColor
  const bgColor = (rawBg ? normalizeBgColor(rawBg) : 'default') as BlockBgColor
  const isCustomBg = isCustomHexColor(bgColor)
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  useEffect(() => {
    if (!pickerOpen) {
      setCoords(null)
      return
    }
    const updateCoords = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const w = 260
      const h = popoverRef.current?.offsetHeight || 290
      const x = Math.max(12, Math.min(window.innerWidth - w - 12, rect.left))
      const y =
        rect.bottom + 8 + h < window.innerHeight
          ? rect.bottom + 8
          : Math.max(12, rect.top - h - 8)
      setCoords({ x, y })
    }
    updateCoords()
    const raf = requestAnimationFrame(updateCoords)
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as globalThis.Node
      if (
        triggerRef.current &&
        !triggerRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setPickerOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPickerOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('scroll', updateCoords, true)
    window.addEventListener('resize', updateCoords)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('mousedown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('scroll', updateCoords, true)
      window.removeEventListener('resize', updateCoords)
    }
  }, [pickerOpen])

  return (
    <NodeViewWrapper
      as="aside"
      data-type="callout"
      data-block-id={blockId}
      data-bg-color={bgColor}
      data-bg-tone={isCustomBg ? (isPastelHex(bgColor) ? 'pastel' : 'vivid') : undefined}
      style={isCustomBg ? ({ '--nb-custom-bg': bgColor } as CSSProperties) : undefined}
      className={`nb-callout ${isCustomBg ? 'nb-bg-custom' : `nb-bg-${bgColor}`}`}
    >
      <div className="nb-callout-icon-wrap" contentEditable={false} ref={triggerRef}>
        <button
          type="button"
          className="nb-callout-icon-btn nb-glass-micro"
          title="更换图标与底色"
          onClick={() => {
            if (!editor.isEditable) return
            setPickerOpen((v) => !v)
          }}
        >
          {icon}
        </button>

        {pickerOpen &&
          coords &&
          createPortal(
            <div
              ref={popoverRef}
              style={{ position: 'fixed', left: `${coords.x}px`, top: `${coords.y}px`, zIndex: 40 }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              <FloatingGlassSurface
                enabled={ctx.config.appearance.liquid_glass_enabled}
                blur={4}
                className="w-[260px] p-3"
              >
                <div className="mb-1.5 text-[11px] font-medium opacity-65">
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
                      className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-sm transition-colors ${
                        sym === icon
                          ? 'nb-glass-active text-[var(--nb-accent-text)]'
                          : 'nb-glass-micro'
                      }`}
                    >
                      {sym}
                    </button>
                  ))}
                </div>
                <BlockBgColorPalette
                  value={bgColor}
                  onSelect={(nextBg) => {
                    updateAttributes({ bgColor: nextBg })
                    setPickerOpen(false)
                  }}
                />
              </FloatingGlassSurface>
            </div>,
            document.body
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
        default: 'default' as BlockBgColor,
        parseHTML: (el) => {
          const raw = el.getAttribute('data-bg-color')
          return raw ? normalizeBgColor(raw) : ('default' as BlockBgColor)
        },
        renderHTML: (attrs) => {
          const val = attrs.bgColor ? normalizeBgColor(attrs.bgColor) : ('default' as BlockBgColor)
          if (isCustomHexColor(val)) {
            return {
              'data-bg-color': val,
              'data-bg-tone': isPastelHex(val) ? 'pastel' : 'vivid',
              style: `--nb-custom-bg: ${val}`,
            }
          }
          return { 'data-bg-color': val }
        },
      },
    }
  },

  parseHTML() {
    return [{ tag: 'aside[data-type="callout"]' }, { tag: 'div[data-type="callout"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    const val = HTMLAttributes['data-bg-color']
    const isCustom = isCustomHexColor(val)
    return [
      'aside',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'callout',
        class: `nb-callout ${isCustom ? 'nb-bg-custom' : `nb-bg-${val || 'default'}`}`,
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
        getAttributes: () => ({ icon: '✦', bgColor: 'default' }),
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
            if ($from.index(d) === 0 && $from.parent.content.size === 0) {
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
