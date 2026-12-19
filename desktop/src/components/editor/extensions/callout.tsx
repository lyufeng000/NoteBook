import { useState, useRef, useEffect, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Node, mergeAttributes, wrappingInputRule } from '@tiptap/core'
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { ChevronRight, Loader2 } from 'lucide-react'
import { isCustomHexColor, isPastelHex } from '@/lib/colors'
import type { BlockBgColor } from '@/lib/types'
import { generateShortId } from '@/lib/utils'
import { normalizeBgColor } from '../serializer'
import { BlockBgColorPalette } from '../menus/BlockColorPicker'
import { useEditorContext, useEditorLoading } from '../EditorContext'
import { FloatingGlassSurface } from '../FloatingGlassSurface'
import {
  findToggleNodeById,
  setCollapsibleState,
  toggleLazyRuntimeBridge,
} from './toggleBlocks'

const CALLOUT_ICONS = ['✦', 'ℹ', '⚠', '★', '✎', '∑', '⚡', '⌘', '◈', '✓', '✕', '⚑']

function CalloutNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const ctx = useEditorContext()
  const loadingBlockIds = useEditorLoading()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null)
  const triggerRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const icon = String(node.attrs.icon || '✦')
  const rawBg = node.attrs.bgColor
  const bgColor = (rawBg ? normalizeBgColor(rawBg) : 'default') as BlockBgColor
  const isCustomBg = isCustomHexColor(bgColor)
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined
  const collapsed = Boolean(node.attrs.collapsed)
  const collapsible = Boolean(node.attrs.collapsible)
  const childrenLoaded = node.attrs.childrenLoaded !== false
  const childrenCount = Number(node.attrs.childrenCount ?? 0)
  const isLoading = blockId ? loadingBlockIds.has(blockId) : false

  // Only reveal fold controls on callouts that are collapsed or carry collapsible state so normal callouts keep their clean appearance
  const [everCollapsible, setEverCollapsible] = useState(
    () => collapsed || collapsible || !childrenLoaded
  )
  useEffect(() => {
    if (collapsed || collapsible || !childrenLoaded) {
      setEverCollapsible(true)
    }
  }, [collapsed, collapsible, childrenLoaded])

  const showFoldControls = collapsed || collapsible || !childrenLoaded || everCollapsible
  const hiddenCount = childrenLoaded ? Math.max(0, node.childCount - 1) : childrenCount

  const handleToggleCollapse = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!blockId) return
    void setCollapsibleState(editor, blockId, !collapsed, ctx)
  }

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
      data-collapsed={collapsed ? 'true' : 'false'}
      data-bg-tone={isCustomBg ? (isPastelHex(bgColor) ? 'pastel' : 'vivid') : undefined}
      style={isCustomBg ? ({ '--nb-custom-bg': bgColor } as CSSProperties) : undefined}
      className={`nb-callout ${isCustomBg ? 'nb-bg-custom' : `nb-bg-${bgColor}`} ${collapsed ? 'is-collapsed' : ''}`}
    >
      <div
        className={`nb-callout-icon-wrap ${showFoldControls ? 'nb-callout-header-row' : ''}`}
        contentEditable={false}
        ref={triggerRef}
      >
        {showFoldControls && (
          <button
            type="button"
            disabled={isLoading}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleToggleCollapse}
            aria-expanded={!collapsed}
            aria-label={collapsed ? '展开提示框' : '收起提示框'}
            title={collapsed ? '展开提示框' : '收起提示框'}
            className={`nb-callout-toggle-btn ${collapsed ? '' : 'is-open'}`}
          >
            {isLoading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--nb-accent)]" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 transition-transform duration-150" />
            )}
          </button>
        )}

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

      {collapsed && (hiddenCount > 0 || !childrenLoaded) && (
        <button
          type="button"
          contentEditable={false}
          disabled={isLoading}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleToggleCollapse}
          title="点击展开隐藏子块"
          className="nb-callout-collapsed-badge nb-glass-chip self-center"
        >
          {isLoading ? '加载中…' : `${hiddenCount > 0 ? hiddenCount : '…'} 个子块`}
        </button>
      )}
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
      collapsed: {
        default: false,
        parseHTML: (el) => el.getAttribute('data-collapsed') === 'true',
        renderHTML: (attrs) => (attrs.collapsed ? { 'data-collapsed': 'true' } : {}),
      },
      collapsible: {
        default: false,
        parseHTML: (el) => el.getAttribute('data-collapsed') === 'true',
        renderHTML: () => ({}),
      },
      hasChildren: {
        default: false,
        renderHTML: (attrs) => (attrs.hasChildren ? { 'data-has-children': 'true' } : {}),
      },
      childrenLoaded: {
        default: true,
        renderHTML: (attrs) =>
          attrs.childrenLoaded === false ? { 'data-children-loaded': 'false' } : {},
      },
      childrenCount: {
        default: 0,
      },
    }
  },

  parseHTML() {
    return [{ tag: 'aside[data-type="callout"]' }, { tag: 'div[data-type="callout"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    const val = HTMLAttributes['data-bg-color']
    const isCustom = isCustomHexColor(val)
    const collapsedCls = HTMLAttributes['data-collapsed'] === 'true' ? ' is-collapsed' : ''
    return [
      'aside',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'callout',
        class: `nb-callout ${isCustom ? 'nb-bg-custom' : `nb-bg-${val || 'default'}`}${collapsedCls}`,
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
      Enter: ({ editor }) => {
        const { state } = editor
        const { selection } = state
        const $selFrom = selection.$from
        const $selTo = selection.$to
        if (!selection.empty && !$selFrom.sameParent($selTo)) return false

        for (let d = $selFrom.depth; d > 0; d--) {
          const anc = $selFrom.node(d)
          if (anc.type.name === 'callout') {
            if (!anc.attrs.collapsed) return false
            // Inside a collapsed callout's visible header child: create a new paragraph right AFTER the callout
            const origCalloutAfter = $selFrom.after(d)
            const tr = state.tr
            if (!selection.empty) {
              tr.deleteSelection()
            }
            const $from = tr.selection.$from
            const atEnd = $from.parentOffset === $from.parent.content.size
            const paraEndPos = $from.end()
            const trailingSlice = atEnd ? null : tr.doc.slice($from.pos, paraEndPos)
            if (!atEnd) {
              tr.delete($from.pos, paraEndPos)
            }
            const mappedAfter = tr.mapping.map(origCalloutAfter, 1)
            const newPara = state.schema.nodes.paragraph.create(
              { blockId: generateShortId('blk') },
              trailingSlice ? trailingSlice.content : undefined
            )
            tr.insert(mappedAfter, newPara)
            tr.setSelection(TextSelection.near(tr.doc.resolve(mappedAfter + 1), 1))
            editor.view.dispatch(tr)
            return true
          }
        }
        return false
      },

      Backspace: ({ editor }) => {
        const { state } = editor
        const { selection } = state
        if (!selection.empty) return false
        const $from = selection.$from
        // If cursor is at start of the first empty paragraph inside a callout, unwrap callout
        if ($from.parentOffset !== 0) return false
        for (let d = $from.depth; d > 0; d--) {
          const calloutNode = $from.node(d)
          if (calloutNode.type.name === 'callout') {
            if ($from.index(d) === 0 && $from.parent.content.size === 0) {
              // Guard: hydrate lazily-unloaded disk children before unwrapping so zero child blocks are lost
              if (
                calloutNode.attrs.childrenLoaded === false &&
                Boolean(calloutNode.attrs.hasChildren)
              ) {
                const blockId =
                  typeof calloutNode.attrs.blockId === 'string' ? calloutNode.attrs.blockId : ''
                const bridge = toggleLazyRuntimeBridge.current
                if (!blockId || !bridge) return true
                void (async () => {
                  const ok = await setCollapsibleState(editor, blockId, false, bridge)
                  if (!ok || editor.isDestroyed) return
                  const fresh = findToggleNodeById(editor.state.doc, blockId)
                  if (!fresh || fresh.node.attrs.childrenLoaded === false) return
                  editor.commands.lift('callout')
                })()
                return true
              }
              return editor.commands.lift('callout')
            }
            break
          }
        }
        return false
      },

      ArrowDown: ({ editor }) => {
        const { state } = editor
        const { selection } = state
        if (!selection.empty) return false
        const $from = selection.$from
        for (let d = $from.depth; d > 0; d--) {
          const anc = $from.node(d)
          if (anc.type.name === 'callout') {
            if (!anc.attrs.collapsed) return false
            if (!editor.view.endOfTextblock('down')) return false
            const afterPos = $from.after(d)
            if (afterPos < state.doc.content.size) {
              const nextNode = state.doc.nodeAt(afterPos)
              const nextSel = TextSelection.near(state.doc.resolve(afterPos), 1)
              if (nextSel.from >= afterPos) {
                editor.view.dispatch(state.tr.setSelection(nextSel))
                return true
              }
              if (nextNode && nextNode.isAtom) {
                editor.view.dispatch(state.tr.setSelection(NodeSelection.create(state.doc, afterPos)))
                return true
              }
            }
            return false
          }
        }
        return false
      },
    }
  },
})
