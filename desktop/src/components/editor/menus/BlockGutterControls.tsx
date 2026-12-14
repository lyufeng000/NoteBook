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
  canMoveBlockToPos,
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

interface DragGhostMeta {
  blockId: string
  typeLabel: string
  previewText: string
  isDivider: boolean
  initialX: number
  initialY: number
}

function clampPreviewText(raw: string, maxLen = 48): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxLen) return collapsed
  return `${collapsed.slice(0, maxLen - 1)}…`
}

function describeDraggedBlock(node: ProseMirrorNode): Omit<DragGhostMeta, 'blockId' | 'initialX' | 'initialY'> {
  const name = node.type.name
  switch (name) {
    case 'horizontalRule':
      return { typeLabel: '分割线', previewText: '', isDivider: true }
    case 'heading': {
      const level = clampHeadingLevel(node.attrs?.level)
      const text = clampPreviewText(node.textContent)
      return { typeLabel: `H${level}`, previewText: text || '空标题', isDivider: false }
    }
    case 'toggleHeading': {
      const level = clampHeadingLevel(node.attrs?.level)
      const summaryText = node.childCount > 0 ? node.child(0).textContent : ''
      const text = clampPreviewText(summaryText)
      return { typeLabel: `折叠 H${level}`, previewText: text || '空折叠标题', isDivider: false }
    }
    case 'toggleBlock': {
      const summaryText = node.childCount > 0 ? node.child(0).textContent : ''
      const text = clampPreviewText(summaryText)
      return { typeLabel: '折叠块', previewText: text || '空折叠块', isDivider: false }
    }
    case 'codeBlock': {
      const langRaw = typeof node.attrs?.language === 'string' ? node.attrs.language.trim() : ''
      const typeLabel = langRaw ? langRaw.toUpperCase() : 'CODE'
      const firstLine = node.textContent
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      return {
        typeLabel,
        previewText: firstLine ? clampPreviewText(firstLine) : '空代码块',
        isDivider: false,
      }
    }
    case 'blockquote':
      return {
        typeLabel: '引用',
        previewText: clampPreviewText(node.textContent) || '空引用块',
        isDivider: false,
      }
    case 'callout':
      return {
        typeLabel: '提示框',
        previewText: clampPreviewText(node.textContent) || '空提示框',
        isDivider: false,
      }
    case 'bulletList':
      return {
        typeLabel: '无序列表',
        previewText: clampPreviewText(node.textContent) || '空列表',
        isDivider: false,
      }
    case 'orderedList':
      return {
        typeLabel: '有序列表',
        previewText: clampPreviewText(node.textContent) || '空列表',
        isDivider: false,
      }
    case 'table':
      return {
        typeLabel: '表格',
        previewText: `${node.childCount} 行表格`,
        isDivider: false,
      }
    case 'imageBlock': {
      const caption = typeof node.attrs?.caption === 'string' ? clampPreviewText(node.attrs.caption) : ''
      return { typeLabel: '图片', previewText: caption || '图片块', isDivider: false }
    }
    case 'mathBlock': {
      const latex = typeof node.attrs?.latex === 'string' ? clampPreviewText(node.attrs.latex) : ''
      return { typeLabel: '公式', previewText: latex || 'LaTeX 公式块', isDivider: false }
    }
    case 'htmlEmbed': {
      const title = typeof node.attrs?.title === 'string' ? clampPreviewText(node.attrs.title) : ''
      return { typeLabel: 'HTML', previewText: title || 'HTML 嵌入块', isDivider: false }
    }
    case 'subpageLink': {
      const title = typeof node.attrs?.title === 'string' ? clampPreviewText(node.attrs.title) : ''
      return { typeLabel: '子页面', previewText: title || '子页面链接', isDivider: false }
    }
    case 'tocBlock':
      return { typeLabel: '目录', previewText: '页面目录块', isDivider: false }
    default:
      return {
        typeLabel: '段落',
        previewText: clampPreviewText(node.textContent) || '空段落',
        isDivider: false,
      }
  }
}

function formatGhostTransform(clientX: number, clientY: number): string {
  const x = Math.min(window.innerWidth - 180, Math.max(8, clientX + 14))
  const y = Math.min(window.innerHeight - 44, Math.max(8, clientY - 18))
  return `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`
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
  const [dragBlockId, setDragBlockId] = useState<string | null>(null)
  const [dragGhost, setDragGhost] = useState<DragGhostMeta | null>(null)
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const gutterRef = useRef<HTMLDivElement>(null)
  const ghostRef = useRef<HTMLDivElement>(null)
  const suppressNextMenuClickRef = useRef(false)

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

      // Promote inner paragraph inside single-block Quote/Callout, single-item List, or Table
      // without swallowing individual paragraphs inside multi-block Callouts/Quotes or multi-item Lists.
      if (found.node.type.name === 'paragraph') {
        const $pos = editor.state.doc.resolve(found.pos)
        for (let d = $pos.depth; d >= 1; d--) {
          const anc = $pos.node(d)
          const shouldPromote =
            anc.type.name === 'table' ||
            ((anc.type.name === 'blockquote' ||
              anc.type.name === 'callout' ||
              anc.type.name === 'bulletList' ||
              anc.type.name === 'orderedList') &&
              anc.childCount === 1)
          if (shouldPromote) {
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
      if (menuOpen || dragBlockId !== null) return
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
        // When sliding vertically down the gutter padding outside blocks, resolve the block aligned with Y
        if (inLeftCorridor) {
          const probeEl = document.elementFromPoint(surfaceRect.left + Math.max(84, surfaceRect.width * 0.25), e.clientY)
          const probedInfo = resolveBlockFromElement(probeEl)
          if (probedInfo) {
            setHovered(probedInfo)
          }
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
      if (!menuOpen && dragBlockId === null) {
        setHovered(null)
      }
    }

    surface.addEventListener('mousemove', onMouseMove)
    surface.addEventListener('mouseleave', onMouseLeave)
    return () => {
      surface.removeEventListener('mousemove', onMouseMove)
      surface.removeEventListener('mouseleave', onMouseLeave)
    }
  }, [surfaceRef, menuOpen, dragBlockId, resolveBlockFromElement])

  // Re-sync gutter pill Y position after moves, conversions, wraps, or scroll
  useEffect(() => {
    const surface = surfaceRef.current
    if (!surface || !hovered) return
    const syncHoveredPosition = () => {
      const cur = hoveredRef.current
      if (!cur || editor.isDestroyed) return
      const fresh = findBlockByIdInDoc(editor.state.doc, cur.blockId)
      const anchorEl = surface.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(cur.blockId)}"]`)
      if (!fresh || !anchorEl) {
        if (!menuOpen && dragBlockId === null) setHovered(null)
        return
      }
      const surfaceRect = surface.getBoundingClientRect()
      const blockRect = anchorEl.getBoundingClientRect()
      const nextTop = computeGutterTop(fresh.node.type.name, anchorEl, surfaceRect)
      const nextBlockLeft = blockRect.left - surfaceRect.left
      const nextBlockTop = blockRect.top - surfaceRect.top
      const nextBlockBottom = blockRect.bottom - surfaceRect.top
      if (
        Math.abs(cur.top - nextTop) > 0.5 ||
        Math.abs(cur.blockTop - nextBlockTop) > 0.5 ||
        Math.abs(cur.blockBottom - nextBlockBottom) > 0.5 ||
        cur.pos !== fresh.pos
      ) {
        setHovered({
          blockId: cur.blockId,
          pos: fresh.pos,
          node: fresh.node,
          top: nextTop,
          blockLeft: nextBlockLeft,
          blockTop: nextBlockTop,
          blockBottom: nextBlockBottom,
        })
      }
    }
    editor.on('transaction', syncHoveredPosition)
    window.addEventListener('scroll', syncHoveredPosition, true)
    window.addEventListener('resize', syncHoveredPosition)
    return () => {
      editor.off('transaction', syncHoveredPosition)
      window.removeEventListener('scroll', syncHoveredPosition, true)
      window.removeEventListener('resize', syncHoveredPosition)
    }
  }, [editor, surfaceRef, Boolean(hovered), menuOpen, dragBlockId])

  // Close block action menu on outside click or Escape & dynamically clamp menu height
  useEffect(() => {
    if (!menuOpen) return
    const clampMenu = () => {
      const el = menuRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (rect.bottom > window.innerHeight - 12) {
        setMenuCoords((prev) => ({
          ...prev,
          y: Math.max(12, window.innerHeight - rect.height - 12),
        }))
      }
    }
    const raf = requestAnimationFrame(clampMenu)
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
      cancelAnimationFrame(raf)
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  // Drag-and-drop across single-column blocks and inside expanded toggle/callout containers
  const computeDropTarget = useCallback(
    (clientY: number, activeDragBlockId: string): DropIndicator | null => {
      const surface = surfaceRef.current
      if (!surface) return null
      const dragged = findBlockByIdInDoc(editor.state.doc, activeDragBlockId)
      if (!dragged) return null

      const draggedEl = surface.querySelector<HTMLElement>(
        `[data-block-id="${CSS.escape(activeDragBlockId)}"]`
      )
      if (draggedEl) {
        const draggedRect = draggedEl.getBoundingClientRect()
        if (
          draggedRect.height > 0 &&
          clientY >= draggedRect.top &&
          clientY <= draggedRect.bottom
        ) {
          return null
        }
      }

      const surfaceRect = surface.getBoundingClientRect()
      const candidates = Array.from(surface.querySelectorAll<HTMLElement>('[data-block-id]'))
      const draggedEnd = dragged.pos + dragged.node.nodeSize

      interface DropSlot {
        targetPos: number
        minClientY: number
        maxClientY: number
        centerClientY: number
        top: number
        left: number
        right: number
      }

      interface HoveredCandidate {
        pos: number
        afterPos: number
        depth: number
        rect: DOMRect
      }

      let hoveredCandidate: HoveredCandidate | null = null
      const slots = new Map<number, DropSlot>()
      const recordEdge = (targetPos: number, edgeClientY: number, rectLeft: number, rectWidth: number) => {
        const existing = slots.get(targetPos)
        if (!existing) {
          slots.set(targetPos, {
            targetPos,
            minClientY: edgeClientY,
            maxClientY: edgeClientY,
            centerClientY: edgeClientY,
            top: edgeClientY - surfaceRect.top,
            left: rectLeft - surfaceRect.left,
            right: rectLeft - surfaceRect.left + rectWidth,
          })
          return
        }
        existing.minClientY = Math.min(existing.minClientY, edgeClientY)
        existing.maxClientY = Math.max(existing.maxClientY, edgeClientY)
        existing.centerClientY = (existing.minClientY + existing.maxClientY) / 2
        existing.top = existing.centerClientY - surfaceRect.top
        existing.left = Math.min(existing.left, rectLeft - surfaceRect.left)
        existing.right = Math.max(existing.right, rectLeft - surfaceRect.left + rectWidth)
      }

      for (const el of candidates) {
        const rect = el.getBoundingClientRect()
        if (rect.height === 0) continue
        const blockId = el.getAttribute('data-block-id')
        if (!blockId) continue
        const found = findBlockByIdInDoc(editor.state.doc, blockId)
        if (!found) continue

        // Skip inner nodes inside table cells or list items so blocks are never dropped into cells/items
        const $found = editor.state.doc.resolve(found.pos)
        let insideCellOrListItem = false
        for (let d = $found.depth; d >= 1; d--) {
          const ancName = $found.node(d).type.name
          if (ancName === 'tableCell' || ancName === 'tableHeader' || ancName === 'listItem') {
            insideCellOrListItem = true
            break
          }
        }
        if (insideCellOrListItem) continue

        const afterPos = found.pos + found.node.nodeSize
        if (
          (afterPos <= dragged.pos || found.pos >= draggedEnd) &&
          clientY >= rect.top &&
          clientY <= rect.bottom &&
          (!hoveredCandidate || $found.depth >= hoveredCandidate.depth)
        ) {
          hoveredCandidate = { pos: found.pos, afterPos, depth: $found.depth, rect }
        }

        recordEdge(found.pos, rect.top, rect.left, rect.width)
        recordEdge(afterPos, rect.bottom, rect.left, rect.width)
      }

      // For tall immediate neighbor blocks (e.g. code blocks, images), cap the deadzone at 20px
      // so the drop line switches sides without forcing a drag past the block's midpoint.
      if (hoveredCandidate) {
        const deadzone = Math.min(hoveredCandidate.rect.height / 2, 20)
        if (hoveredCandidate.afterPos === dragged.pos) {
          if (clientY <= hoveredCandidate.rect.bottom - deadzone) {
            const slot = slots.get(hoveredCandidate.pos)
            if (slot && canMoveBlockToPos(editor.state.doc, dragged.pos, slot.targetPos)) {
              return {
                top: slot.top,
                left: slot.left,
                width: slot.right - slot.left,
                targetPos: slot.targetPos,
              }
            }
          }
          return null
        }
        if (hoveredCandidate.pos === draggedEnd) {
          if (clientY >= hoveredCandidate.rect.top + deadzone) {
            const slot = slots.get(hoveredCandidate.afterPos)
            if (slot && canMoveBlockToPos(editor.state.doc, dragged.pos, slot.targetPos)) {
              return {
                top: slot.top,
                left: slot.left,
                width: slot.right - slot.left,
                targetPos: slot.targetPos,
              }
            }
          }
          return null
        }
      }

      let best: DropSlot | null = null
      let bestDist = Infinity
      let bestCenterDist = Infinity

      for (const slot of slots.values()) {
        const dist =
          clientY >= slot.minClientY && clientY <= slot.maxClientY
            ? 0
            : Math.min(Math.abs(clientY - slot.minClientY), Math.abs(clientY - slot.maxClientY))
        const centerDist = Math.abs(clientY - slot.centerClientY)
        if (dist < bestDist || (dist === bestDist && centerDist < bestCenterDist)) {
          bestDist = dist
          bestCenterDist = centerDist
          best = slot
        }
      }

      if (!best || !canMoveBlockToPos(editor.state.doc, dragged.pos, best.targetPos)) {
        return null
      }

      return {
        top: best.top,
        left: best.left,
        width: best.right - best.left,
        targetPos: best.targetPos,
      }
    },
    [editor, surfaceRef]
  )

  useEffect(() => {
    if (dragBlockId === null) return

    const surface = surfaceRef.current
    const draggingSelector = `[data-block-id="${CSS.escape(dragBlockId)}"]`
    const applyDraggingClass = () => {
      if (!surface) return
      const el = surface.querySelector<HTMLElement>(draggingSelector)
      if (el && !el.classList.contains('nb-block-dragging')) {
        el.classList.add('nb-block-dragging')
      }
    }
    applyDraggingClass()

    const prevBodyCursor = document.body.style.cursor
    const prevBodyUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'grabbing'
    document.body.style.userSelect = 'none'

    const finishDrag = () => {
      setDragBlockId(null)
      setDragGhost(null)
      setDropIndicator(null)
      requestAnimationFrame(() => {
        suppressNextMenuClickRef.current = false
      })
    }

    const onPointerMove = (e: PointerEvent) => {
      if (ghostRef.current) {
        ghostRef.current.style.transform = formatGhostTransform(e.clientX, e.clientY)
      }
      const nextInd = computeDropTarget(e.clientY, dragBlockId)
      setDropIndicator((prev) => {
        if (prev === nextInd) return prev
        if (
          prev &&
          nextInd &&
          prev.targetPos === nextInd.targetPos &&
          Math.abs(prev.top - nextInd.top) < 0.5 &&
          Math.abs(prev.left - nextInd.left) < 0.5 &&
          Math.abs(prev.width - nextInd.width) < 0.5
        ) {
          return prev
        }
        return nextInd
      })
    }
    const onPointerUp = (e: PointerEvent) => {
      const dragged = findBlockByIdInDoc(editor.state.doc, dragBlockId)
      const ind = computeDropTarget(e.clientY, dragBlockId)
      if (dragged && ind) {
        moveBlockToPos(editor, dragged.pos, ind.targetPos)
      }
      finishDrag()
    }
    const onPointerCancel = () => {
      finishDrag()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        finishDrag()
      }
    }
    editor.on('transaction', applyDraggingClass)
    editor.on('focus', applyDraggingClass)
    editor.on('blur', applyDraggingClass)
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      editor.off('transaction', applyDraggingClass)
      editor.off('focus', applyDraggingClass)
      editor.off('blur', applyDraggingClass)
      surface?.querySelectorAll('.nb-block-dragging').forEach((el) => {
        el.classList.remove('nb-block-dragging')
      })
      document.body.style.cursor = prevBodyCursor
      document.body.style.userSelect = prevBodyUserSelect
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [dragBlockId, computeDropTarget, editor, surfaceRef])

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
    if (e.type !== 'contextmenu' && suppressNextMenuClickRef.current) {
      suppressNextMenuClickRef.current = false
      return
    }
    e.preventDefault()
    e.stopPropagation()
    const menuW = 264
    const estH = 540
    const x = Math.max(12, Math.min(window.innerWidth - menuW - 12, e.clientX))
    const y = Math.max(12, Math.min(window.innerHeight - estH - 12, e.clientY + 6))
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
          className={`inline-flex h-7 items-center gap-0.5 rounded-full border border-[var(--nb-border)] bg-[var(--nb-bg)]/90 px-0.5 shadow-xs backdrop-blur-sm select-none transition-opacity ${
            dragBlockId !== null ? 'opacity-45' : ''
          }`}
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
            onMouseDown={(e) => e.preventDefault()}
            onPointerDown={(e) => {
              const targetBlockId = hovered?.blockId
              if (e.button !== 0 || !targetBlockId) return
              suppressNextMenuClickRef.current = false
              const startX = e.clientX
              const startY = e.clientY
              const cleanup = () => {
                window.removeEventListener('pointermove', onMove)
                window.removeEventListener('pointerup', onUp)
                window.removeEventListener('pointercancel', onCancel)
              }
              const onMove = (ev: PointerEvent) => {
                if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 5) {
                  suppressNextMenuClickRef.current = true
                  cleanup()
                  setMenuOpen(false)
                  const dragged = findBlockByIdInDoc(editor.state.doc, targetBlockId)
                  if (dragged) {
                    const summary = describeDraggedBlock(dragged.node)
                    setDragGhost({
                      blockId: targetBlockId,
                      ...summary,
                      initialX: ev.clientX,
                      initialY: ev.clientY,
                    })
                  }
                  setDragBlockId(targetBlockId)
                  setDropIndicator(computeDropTarget(ev.clientY, targetBlockId))
                }
              }
              const onUp = () => {
                cleanup()
              }
              const onCancel = () => {
                cleanup()
                suppressNextMenuClickRef.current = false
              }
              window.addEventListener('pointermove', onMove)
              window.addEventListener('pointerup', onUp)
              window.addEventListener('pointercancel', onCancel)
            }}
            onClick={openBlockMenu}
            onContextMenu={openBlockMenu}
            className="nb-glass-micro flex aspect-square h-6 w-6 shrink-0 cursor-grab items-center justify-center rounded-full p-0 text-[var(--nb-muted)] hover:text-[var(--nb-text)] active:cursor-grabbing"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Keep dragged block placeholder styling resilient across ProseMirror DOM reconciliations */}
      {dragBlockId && (
        <style>{`
          .nb-prosemirror [data-block-id="${CSS.escape(dragBlockId)}"] {
            opacity: 0.38;
            outline: 1.5px dashed color-mix(in srgb, var(--nb-accent) 62%, transparent);
            outline-offset: 3px;
            border-radius: 8px;
            background-color: color-mix(in srgb, var(--nb-accent) 6%, transparent);
            transition: opacity 0.12s ease, outline-color 0.12s ease;
          }
        `}</style>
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
          className="nb-drag-drop-line pointer-events-none h-0.5 rounded-full bg-[var(--nb-accent)]"
        />
      )}

      {/* Floating Cursor-Following Ghost Preview while dragging */}
      {dragGhost &&
        createPortal(
          <div
            ref={ghostRef}
            data-nb-drag-ghost="true"
            data-reduced-motion={ctx.config.appearance.reduced_motion ? 'true' : 'false'}
            style={{ transform: formatGhostTransform(dragGhost.initialX, dragGhost.initialY) }}
            className="nb-drag-ghost"
          >
            <div className="nb-drag-ghost-inner text-xs">
              <GripVertical className="h-3.5 w-3.5 shrink-0 text-[var(--nb-accent)]" />
              <span className="shrink-0 rounded bg-[var(--nb-accent)]/12 px-1.5 py-0.5 text-[10px] font-semibold text-[var(--nb-accent-text)]">
                {dragGhost.typeLabel}
              </span>
              {dragGhost.isDivider ? (
                <span className="h-[1.5px] w-24 rounded-full bg-[var(--nb-divider)] opacity-80" />
              ) : (
                <span className="max-w-[220px] truncate opacity-85">{dragGhost.previewText}</span>
              )}
            </div>
          </div>,
          document.body
        )}

      {/* Official Liquid Glass Block Action & Type Conversion Menu (portaled outside .nb-editor-canvas) */}
      {menuOpen &&
        activeNode &&
        activePos >= 0 &&
        createPortal(
          <div
            ref={menuRef}
            style={{ position: 'fixed', left: `${menuCoords.x}px`, top: `${menuCoords.y}px`, zIndex: 40 }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <FloatingGlassSurface
              enabled={ctx.config.appearance.liquid_glass_enabled}
              blur={4}
              className="nb-scroll max-h-[calc(100vh-24px)] w-64 overflow-y-auto p-2 text-xs"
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
                  <div className="nb-scroll grid max-h-60 grid-cols-2 gap-0.5 overflow-y-auto px-0.5 pb-1">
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
