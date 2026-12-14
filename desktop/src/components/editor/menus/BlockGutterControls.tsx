import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Copy,
  GripVertical,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import type { BlockBgColor } from '@/lib/types'
import { generateShortId } from '@/lib/utils'
import { normalizeBgColor } from '../serializer'
import { BlockBgColorPalette } from './BlockColorPicker'
import { useEditorContext } from '../EditorContext'
import { FloatingGlassSurface } from '../FloatingGlassSurface'
import {
  canConvertBlock,
  convertBlockAtPos,
  deleteBlockAtPos,
  duplicateBlockAtPos,
  moveBlockSibling,
  moveBlockToPos,
  setBlockBgColorAtPos,
  type ConvertibleTarget,
} from '../extensions/blockConversions'
import { clampHeadingLevel } from '../serializer'

interface HoveredBlockInfo {
  blockId: string
  pos: number
  node: ProseMirrorNode
  top: number
  blockLeft: number
  blockTop: number
  blockBottom: number
}

interface DropIndicator {
  top: number
  left: number
  width: number
  targetPos: number
}

const MENU_CONVERSIONS: ReadonlyArray<{ label: string; target: ConvertibleTarget }> = [
  { label: '正文段落', target: { kind: 'paragraph' } },
  { label: 'H1 标题', target: { kind: 'heading', level: 1 } },
  { label: 'H2 标题', target: { kind: 'heading', level: 2 } },
  { label: 'H3 标题', target: { kind: 'heading', level: 3 } },
  { label: 'H4 标题', target: { kind: 'heading', level: 4 } },
  { label: 'H1 可折叠标题', target: { kind: 'toggleHeading', level: 1 } },
  { label: 'H2 可折叠标题', target: { kind: 'toggleHeading', level: 2 } },
  { label: 'H3 可折叠标题', target: { kind: 'toggleHeading', level: 3 } },
  { label: 'H4 可折叠标题', target: { kind: 'toggleHeading', level: 4 } },
  { label: '普通折叠块', target: { kind: 'toggleBlock' } },
  { label: '引用块', target: { kind: 'blockquote' } },
  { label: '提示框 Callout', target: { kind: 'callout' } },
  { label: '无序列表', target: { kind: 'bulletList' } },
  { label: '有序列表', target: { kind: 'orderedList' } },
  { label: '代码块', target: { kind: 'codeBlock' } },
]

function findBlockByIdInDoc(doc: ProseMirrorNode, blockId: string): { pos: number; node: ProseMirrorNode } | null {
  let found: { pos: number; node: ProseMirrorNode } | null = null
  doc.descendants((node, pos) => {
    if (found) return false
    if (node.attrs?.blockId === blockId) {
      found = { pos, node }
      return false
    }
    return true
  })
  return found
}

const GUTTER_PILL_HEIGHT = 28
const GUTTER_FIXED_LEFT = 4

function readFirstLineHeight(el: HTMLElement, fallbackHeight: number): number {
  const cs = window.getComputedStyle(el)
  const lh = Number.parseFloat(cs.lineHeight)
  if (Number.isFinite(lh) && lh > 0) return lh
  const fs = Number.parseFloat(cs.fontSize)
  if (Number.isFinite(fs) && fs > 0) return fs * 1.5
  return fallbackHeight
}

function computeGutterTop(nodeType: string, anchorEl: HTMLElement, surfaceRect: DOMRect): number {
  const blockRect = anchorEl.getBoundingClientRect()
  const baseTop = blockRect.top - surfaceRect.top

  if (nodeType === 'horizontalRule') {
    return baseTop + (blockRect.height - GUTTER_PILL_HEIGHT) / 2
  }

  if (nodeType === 'paragraph' || nodeType === 'heading') {
    const firstLineHeight = Math.min(blockRect.height, readFirstLineHeight(anchorEl, blockRect.height))
    return baseTop + (firstLineHeight - GUTTER_PILL_HEIGHT) / 2
  }

  if (nodeType === 'toggleHeading' || nodeType === 'toggleBlock') {
    const summaryEl =
      anchorEl.querySelector<HTMLElement>('.nb-toggle-summary-row [data-node-view-content]') ??
      anchorEl.querySelector<HTMLElement>('.nb-toggle-summary-row') ??
      anchorEl
    const lineRect = summaryEl.getBoundingClientRect()
    const firstLineHeight = Math.min(lineRect.height, readFirstLineHeight(summaryEl, lineRect.height))
    return lineRect.top - surfaceRect.top + (firstLineHeight - GUTTER_PILL_HEIGHT) / 2
  }

  if (nodeType === 'bulletList' || nodeType === 'orderedList' || nodeType === 'blockquote') {
    const firstPara = anchorEl.querySelector<HTMLElement>('p')
    if (firstPara) {
      const pRect = firstPara.getBoundingClientRect()
      const firstLineHeight = Math.min(pRect.height, readFirstLineHeight(firstPara, pRect.height))
      return pRect.top - surfaceRect.top + (firstLineHeight - GUTTER_PILL_HEIGHT) / 2
    }
  }

  if (nodeType === 'codeBlock') {
    const headerEl = anchorEl.querySelector<HTMLElement>('.nb-code-block-header')
    if (headerEl) {
      const headerRect = headerEl.getBoundingClientRect()
      return headerRect.top - surfaceRect.top + (headerRect.height - GUTTER_PILL_HEIGHT) / 2
    }
  }

  // Multi-line card/container blocks (`codeBlock`, `table`, `callout`, `mathBlock`, `imageBlock`, `htmlEmbed`)
  return baseTop + 2
}

export interface BlockGutterControlsProps {
  editor: Editor
  surfaceRef: React.RefObject<HTMLDivElement | null>
}

export function BlockGutterControls({ editor, surfaceRef }: BlockGutterControlsProps) {
  const ctx = useEditorContext()
  const [hovered, setHovered] = useState<HoveredBlockInfo | null>(null)
  const hoveredRef = useRef<HoveredBlockInfo | null>(null)
  hoveredRef.current = hovered
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuCoords, setMenuCoords] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [dragFromPos, setDragFromPos] = useState<number | null>(null)
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const gutterRef = useRef<HTMLDivElement>(null)

  const resolveBlockFromElement = useCallback(
    (target: EventTarget | null): HoveredBlockInfo | null => {
      const surface = surfaceRef.current
      if (!surface || !(target instanceof HTMLElement)) return null
      // Don't switch hover target when pointer is over the gutter itself or its menu
      if (gutterRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return null
      }
      const blockEl = target.closest<HTMLElement>('[data-block-id]')
      if (!blockEl || !surface.contains(blockEl)) return null
      let blockId = blockEl.getAttribute('data-block-id')
      if (!blockId) return null
      let found = findBlockByIdInDoc(editor.state.doc, blockId)
      if (!found) return null
      let anchorEl: HTMLElement = blockEl

      // Promote inner paragraph inside single-paragraph Quote/Callout or inside ListItem/TableCell
      // to its enclosing block container so drag/convert/tint controls operate on the container naturally
      if (found.node.type.name === 'paragraph') {
        const $pos = editor.state.doc.resolve(found.pos)
        for (let d = $pos.depth; d >= 1; d--) {
          const anc = $pos.node(d)
          if (
            anc.type.name === 'blockquote' ||
            anc.type.name === 'callout' ||
            anc.type.name === 'bulletList' ||
            anc.type.name === 'orderedList' ||
            anc.type.name === 'table'
          ) {
            const ancId = typeof anc.attrs?.blockId === 'string' ? anc.attrs.blockId : ''
            if (ancId) {
              const ancEl = surface.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(ancId)}"]`)
              if (ancEl) {
                blockId = ancId
                found = { pos: $pos.before(d), node: anc }
                anchorEl = ancEl
              }
            }
            break
          }
          if (anc.type.name === 'toggleBody') break
        }
      }

      const surfaceRect = surface.getBoundingClientRect()
      const blockRect = anchorEl.getBoundingClientRect()
      return {
        blockId,
        pos: found.pos,
        node: found.node,
        top: computeGutterTop(found.node.type.name, anchorEl, surfaceRect),
        blockLeft: blockRect.left - surfaceRect.left,
        blockTop: blockRect.top - surfaceRect.top,
        blockBottom: blockRect.bottom - surfaceRect.top,
      }
    },
    [editor, surfaceRef]
  )

  useEffect(() => {
    const surface = surfaceRef.current
    if (!surface) return

    const onMouseMove = (e: MouseEvent) => {
      if (menuOpen || dragFromPos !== null) return
      const current = hoveredRef.current
      if (current) {
        const surfaceRect = surface.getBoundingClientRect()
        const relX = e.clientX - surfaceRect.left
        const relY = e.clientY - surfaceRect.top
        const inLeftCorridor = relX < current.blockLeft
        const inVerticalSpan =
          (relY >= current.blockTop - 4 && relY <= current.blockBottom + 4) ||
          (relY >= current.top - 4 && relY <= current.top + GUTTER_PILL_HEIGHT + 4)
        if (inLeftCorridor && inVerticalSpan) {
          return
        }
      }
      const info = resolveBlockFromElement(e.target)
      if (info) {
        setHovered((prev) =>
          prev &&
          prev.blockId === info.blockId &&
          Math.abs(prev.top - info.top) < 1 &&
          Math.abs(prev.blockLeft - info.blockLeft) < 1
            ? prev
            : info
        )
      }
    }

    const onMouseLeave = () => {
      if (!menuOpen && dragFromPos === null) {
        setHovered(null)
      }
    }

    surface.addEventListener('mousemove', onMouseMove)
    surface.addEventListener('mouseleave', onMouseLeave)
    return () => {
      surface.removeEventListener('mousemove', onMouseMove)
      surface.removeEventListener('mouseleave', onMouseLeave)
    }
  }, [surfaceRef, menuOpen, dragFromPos, resolveBlockFromElement])

  // Close block action menu on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as globalThis.Node)) {
        setMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  // Drag-and-drop across single-column blocks and inside expanded toggle/callout containers
  const computeDropTarget = useCallback(
    (clientY: number): DropIndicator | null => {
      const surface = surfaceRef.current
      if (!surface) return null
      const surfaceRect = surface.getBoundingClientRect()
      const candidates = Array.from(surface.querySelectorAll<HTMLElement>('[data-block-id]'))
      let best: DropIndicator | null = null
      let bestDist = Infinity

      for (const el of candidates) {
        const rect = el.getBoundingClientRect()
        if (rect.height === 0) continue
        const blockId = el.getAttribute('data-block-id')
        if (!blockId) continue
        const found = findBlockByIdInDoc(editor.state.doc, blockId)
        if (!found) continue

        // Before block edge
        const distTop = Math.abs(clientY - rect.top)
        if (distTop < bestDist) {
          bestDist = distTop
          best = {
            top: rect.top - surfaceRect.top,
            left: rect.left - surfaceRect.left,
            width: rect.width,
            targetPos: found.pos,
          }
        }
        // After block edge
        const distBottom = Math.abs(clientY - rect.bottom)
        if (distBottom < bestDist) {
          bestDist = distBottom
          best = {
            top: rect.bottom - surfaceRect.top,
            left: rect.left - surfaceRect.left,
            width: rect.width,
            targetPos: found.pos + found.node.nodeSize,
          }
        }
      }
      return best
    },
    [editor, surfaceRef]
  )

  useEffect(() => {
    if (dragFromPos === null) return
    const onPointerMove = (e: PointerEvent) => {
      const ind = computeDropTarget(e.clientY)
      setDropIndicator(ind)
    }
    const onPointerUp = (e: PointerEvent) => {
      const ind = computeDropTarget(e.clientY)
      if (ind) {
        moveBlockToPos(editor, dragFromPos, ind.targetPos)
      }
      setDragFromPos(null)
      setDropIndicator(null)
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
    }
  }, [dragFromPos, computeDropTarget, editor])

  const handleInsertBelow = () => {
    if (!hovered) return
    const fresh = findBlockByIdInDoc(editor.state.doc, hovered.blockId)
    if (!fresh) return

    const isEmptyParagraph =
      fresh.node.type.name === 'paragraph' &&
      fresh.node.textContent.trim().length === 0 &&
      fresh.node.childCount === 0

    // Focus first so SlashCommandMenu sees `editor.isFocused === true` on the update event
    editor.view.focus()

    if (isEmptyParagraph) {
      const startPos = fresh.pos + 1
      const tr = editor.state.tr.insertText('/', startPos)
      tr.setSelection(TextSelection.create(tr.doc, startPos + 1))
      editor.view.dispatch(tr)
      return
    }

    const insertPos = fresh.pos + fresh.node.nodeSize
    const p = editor.schema.nodes.paragraph.create(
      { blockId: generateShortId('blk') },
      editor.schema.text('/')
    )
    const tr = editor.state.tr.insert(insertPos, p)
    tr.setSelection(TextSelection.create(tr.doc, insertPos + 2))
    editor.view.dispatch(tr)
  }

  const openBlockMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const menuW = 264
    const menuH = 490
    const x = Math.max(12, Math.min(window.innerWidth - menuW - 12, e.clientX))
    const y = Math.max(12, Math.min(window.innerHeight - menuH - 12, e.clientY + 6))
    setMenuCoords({ x, y })
    setMenuOpen(true)
  }

  // Resolve live hovered node for accurate contextual actions (e.g. H3 <-> H3 ToggleHeading!)
  const liveHovered = hovered ? findBlockByIdInDoc(editor.state.doc, hovered.blockId) : null
  const activeNode = liveHovered?.node ?? null
  const activePos = liveHovered?.pos ?? -1
  const canSetBg =
    activeNode?.type.name === 'blockquote' ||
    activeNode?.type.name === 'callout' ||
    activeNode?.type.name === 'codeBlock' ||
    activeNode?.type.name === 'mathBlock'
  const safeConversions = activeNode
    ? MENU_CONVERSIONS.filter((item) => canConvertBlock(activeNode, item.target))
    : []

  // Quick toggle-heading swap helper (e.g. H3 <-> H3 可折叠标题)
  const quickToggleSwap = (() => {
    if (!activeNode) return null
    if (activeNode.type.name === 'heading') {
      const lv = clampHeadingLevel(activeNode.attrs.level)
      return {
        label: `转为 H${lv} 可折叠标题`,
        target: { kind: 'toggleHeading', level: lv } as ConvertibleTarget,
      }
    }
    if (activeNode.type.name === 'toggleHeading') {
      const lv = clampHeadingLevel(activeNode.attrs.level)
      return {
        label: `转为普通 H${lv} 标题`,
        target: { kind: 'heading', level: lv } as ConvertibleTarget,
      }
    }
    return null
  })()

  return (
    <>
      {hovered && editor.isEditable && (
        <div
          ref={gutterRef}
          style={{
            position: 'absolute',
            top: `${hovered.top}px`,
            left: `${GUTTER_FIXED_LEFT}px`,
            zIndex: 25,
          }}
          className="inline-flex h-7 items-center gap-0.5 rounded-full border border-[var(--nb-border)] bg-[var(--nb-bg)]/90 px-0.5 shadow-xs backdrop-blur-sm select-none"
        >
          <button
            type="button"
            title={
              activeNode?.type.name === 'paragraph' &&
              activeNode.textContent.trim().length === 0 &&
              activeNode.childCount === 0
                ? '在当前行插入块（呼出 / 菜单）'
                : '在下方插入新块（呼出 / 菜单）'
            }
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleInsertBelow}
            className="nb-glass-micro flex aspect-square h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full p-0 text-[var(--nb-muted)] hover:text-[var(--nb-text)]"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            title="拖拽移动块 · 点击打开块菜单与类型互转"
            onPointerDown={(e) => {
              if (e.button !== 0 || activePos < 0) return
              const startX = e.clientX
              const startY = e.clientY
              let moved = false
              const onMove = (ev: PointerEvent) => {
                if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 5) {
                  moved = true
                  window.removeEventListener('pointermove', onMove)
                  window.removeEventListener('pointerup', onUp)
                  setMenuOpen(false)
                  setDragFromPos(activePos)
                }
              }
              const onUp = () => {
                window.removeEventListener('pointermove', onMove)
                window.removeEventListener('pointerup', onUp)
                if (!moved) {
                  // Click handled by onClick
                }
              }
              window.addEventListener('pointermove', onMove)
              window.addEventListener('pointerup', onUp)
            }}
            onClick={openBlockMenu}
            onContextMenu={openBlockMenu}
            className="nb-glass-micro flex aspect-square h-6 w-6 shrink-0 cursor-grab items-center justify-center rounded-full p-0 text-[var(--nb-muted)] hover:text-[var(--nb-text)] active:cursor-grabbing"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Drag Drop Target Indicator */}
      {dropIndicator && (
        <div
          style={{
            position: 'absolute',
            top: `${dropIndicator.top - 1}px`,
            left: `${dropIndicator.left}px`,
            width: `${dropIndicator.width}px`,
            zIndex: 40,
            boxShadow: '0 0 8px color-mix(in srgb, var(--nb-accent) 60%, transparent)',
          }}
          className="pointer-events-none h-0.5 rounded-full bg-[var(--nb-accent)]"
        />
      )}

      {/* Official Liquid Glass Block Action & Type Conversion Menu (portaled outside .nb-editor-canvas) */}
      {menuOpen &&
        activeNode &&
        activePos >= 0 &&
        createPortal(
          <div
            ref={menuRef}
            style={{ position: 'fixed', left: `${menuCoords.x}px`, top: `${menuCoords.y}px`, zIndex: 65 }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <FloatingGlassSurface
              enabled={ctx.config.appearance.liquid_glass_enabled}
              blur={4}
              className="w-64 p-2 text-xs"
            >
              {quickToggleSwap && canConvertBlock(activeNode, quickToggleSwap.target) && (
                <button
                  type="button"
                  onClick={() => {
                    if (canConvertBlock(activeNode, quickToggleSwap.target)) {
                      convertBlockAtPos(editor, activePos, quickToggleSwap.target)
                    }
                    setMenuOpen(false)
                  }}
                  className="nb-glass-active mb-1.5 flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left font-medium text-[var(--nb-accent-text)] transition-colors hover:brightness-105"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>{quickToggleSwap.label}</span>
                </button>
              )}

              {safeConversions.length > 0 ? (
                <>
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider opacity-55">
                    转换为其他块类型
                  </div>
                  <div className="nb-scroll grid max-h-48 grid-cols-2 gap-0.5 overflow-y-auto px-0.5 pb-1">
                    {safeConversions.map((item) => (
                      <button
                        key={item.label}
                        type="button"
                        onClick={() => {
                          if (!canConvertBlock(activeNode, item.target)) return
                          convertBlockAtPos(editor, activePos, item.target)
                          setMenuOpen(false)
                        }}
                        className="nb-glass-micro flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1.5 text-left text-[11px]"
                      >
                        <ChevronRight className="h-2.5 w-2.5 shrink-0 opacity-45" />
                        <span className="truncate">{item.label}</span>
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <div className="px-2.5 py-2 text-[11px] leading-relaxed opacity-55">
                  该块包含独立内容，暂不支持无损转换为其他类型
                </div>
              )}

              {canSetBg && (
                <div className="border-t border-current/10 px-2 py-2">
                  <BlockBgColorPalette
                    compactHeader
                    value={normalizeBgColor(activeNode.attrs.bgColor)}
                    onSelect={(nextBg: BlockBgColor) => {
                      const fresh = hovered
                        ? findBlockByIdInDoc(editor.state.doc, hovered.blockId)
                        : null
                      setBlockBgColorAtPos(editor, fresh ? fresh.pos : activePos, nextBg)
                      setMenuOpen(false)
                    }}
                  />
                </div>
              )}

              <div className="mt-1 space-y-0.5 border-t border-current/10 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    moveBlockSibling(editor, activePos, 'up')
                    setMenuOpen(false)
                  }}
                  className="nb-glass-micro flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5"
                >
                  <ArrowUp className="h-3.5 w-3.5 opacity-75" />
                  <span>上移一层</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    moveBlockSibling(editor, activePos, 'down')
                    setMenuOpen(false)
                  }}
                  className="nb-glass-micro flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5"
                >
                  <ArrowDown className="h-3.5 w-3.5 opacity-75" />
                  <span>下移一层</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    duplicateBlockAtPos(editor, activePos)
                    setMenuOpen(false)
                  }}
                  className="nb-glass-micro flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5"
                >
                  <Copy className="h-3.5 w-3.5 opacity-75" />
                  <span>复制该块</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    deleteBlockAtPos(editor, activePos)
                    setMenuOpen(false)
                    setHovered(null)
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-red-600 hover:bg-red-500/12 dark:text-red-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除块</span>
                </button>
              </div>
            </FloatingGlassSurface>
          </div>,
          document.body
        )}
    </>
  )
}
