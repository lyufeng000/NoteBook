import { Extension } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

interface TextblockTarget {
  pos: number
  node: ProseMirrorNode
  rect: DOMRect
}

function getVisibleRect(dom: globalThis.Node | null | undefined): DOMRect | null {
  if (!(dom instanceof HTMLElement)) return null
  const rect = dom.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  return rect
}

function getBlockVisualRect(
  view: EditorView,
  node: ProseMirrorNode,
  nodePos: number
): DOMRect | null {
  const dom = view.nodeDOM(nodePos)
  if (!(dom instanceof HTMLElement)) return null
  if (
    node.type.name === 'toggleBody' &&
    dom.classList.contains('nb-toggle-body-collapsed')
  ) {
    return null
  }
  return getVisibleRect(dom)
}

function findBoundaryTextblock(
  view: EditorView,
  node: ProseMirrorNode,
  nodePos: number,
  side: 'start' | 'end'
): TextblockTarget | null {
  const name = node.type.name

  if (name === 'paragraph' || name === 'heading') {
    const rect = getVisibleRect(view.nodeDOM(nodePos))
    return rect ? { pos: nodePos, node, rect } : null
  }

  if (name === 'toggleSummary') {
    const dom = view.nodeDOM(nodePos)
    if (!(dom instanceof HTMLElement)) return null
    const contentEl =
      dom.querySelector<HTMLElement>('[data-node-view-content-react]') ??
      dom.querySelector<HTMLElement>('[data-node-view-content]') ??
      dom
    const rect = getVisibleRect(contentEl)
    return rect ? { pos: nodePos, node, rect } : null
  }

  if (
    name === 'blockquote' ||
    name === 'callout' ||
    name === 'bulletList' ||
    name === 'orderedList' ||
    name === 'listItem' ||
    name === 'toggleBody'
  ) {
    if (!getBlockVisualRect(view, node, nodePos) || node.childCount === 0) {
      return null
    }
    if (side === 'start') {
      return findBoundaryTextblock(view, node.child(0), nodePos + 1, 'start')
    }
    const lastChild = node.child(node.childCount - 1)
    const lastPos = nodePos + node.nodeSize - 1 - lastChild.nodeSize
    return findBoundaryTextblock(view, lastChild, lastPos, 'end')
  }

  if (name === 'toggleBlock' || name === 'toggleHeading') {
    if (!getBlockVisualRect(view, node, nodePos) || node.childCount === 0) {
      return null
    }
    const summary = node.child(0)
    const summaryPos = nodePos + 1
    if (side === 'start') {
      return findBoundaryTextblock(view, summary, summaryPos, 'start')
    }
    if (!node.attrs?.collapsed && node.childCount >= 2) {
      const body = node.child(1)
      const bodyPos = summaryPos + summary.nodeSize
      const bodyTarget = findBoundaryTextblock(view, body, bodyPos, 'end')
      if (bodyTarget) return bodyTarget
    }
    return findBoundaryTextblock(view, summary, summaryPos, 'end')
  }

  return null
}

/**
 * Resolves pointer coordinates that fall inside vertical CSS margin gaps between
 * blocks (where ProseMirror's `posAtCoords` snaps to the block boundary and loses
 * horizontal X alignment) onto the nearest adjacent textblock at the same X.
 */
export const BlockGapClickExtension = Extension.create({
  name: 'blockGapClick',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('nbBlockGapClick'),
        view(editorView) {
          const ownDescriptor = Object.getOwnPropertyDescriptor(editorView, 'posAtCoords')
          const basePosAtCoords = editorView.posAtCoords.bind(editorView)

          editorView.posAtCoords = (coords) => {
            const base = basePosAtCoords(coords)
            if (!base || editorView.isDestroyed) return base

            const { doc } = editorView.state
            const $pos = doc.resolve(base.pos)
            if ($pos.parent.inlineContent) return base

            if (base.inside > -1) {
              const insideNode = doc.nodeAt(base.inside)
              if (insideNode?.isAtom) return base
            }

            const nodeBefore = $pos.nodeBefore
            const beforePos = nodeBefore ? $pos.pos - nodeBefore.nodeSize : -1
            const nodeAfter = $pos.nodeAfter
            const afterPos = nodeAfter ? $pos.pos : -1

            // Preserve clicks below the last top-level block for trailing paragraph handling
            if ($pos.depth === 0 && !nodeAfter) {
              return base
            }

            const rawAboveRect = nodeBefore
              ? getBlockVisualRect(editorView, nodeBefore, beforePos)
              : null
            const rawBelowRect = nodeAfter
              ? getBlockVisualRect(editorView, nodeAfter, afterPos)
              : null
            const aboveCandidate = nodeBefore
              ? findBoundaryTextblock(editorView, nodeBefore, beforePos, 'end')
              : null
            const belowCandidate = nodeAfter
              ? findBoundaryTextblock(editorView, nodeAfter, afterPos, 'start')
              : null
            const parentRect =
              $pos.depth > 0 ? getVisibleRect(editorView.nodeDOM($pos.before())) : null

            let target: TextblockTarget | null = null
            let edge: 'top' | 'bottom' = 'top'

            if (rawAboveRect && rawBelowRect) {
              if (
                rawAboveRect.bottom > rawBelowRect.top + 1 ||
                coords.top < rawAboveRect.bottom - 1 ||
                coords.top > rawBelowRect.top + 1
              ) {
                return base
              }
              const distAbove = Math.max(0, coords.top - rawAboveRect.bottom)
              const distBelow = Math.max(0, rawBelowRect.top - coords.top)
              if (distAbove <= distBelow) {
                if (!aboveCandidate) return base
                target = aboveCandidate
                edge = 'bottom'
              } else {
                if (!belowCandidate) return base
                target = belowCandidate
                edge = 'top'
              }
            } else if (!rawAboveRect && rawBelowRect && belowCandidate) {
              if (coords.top > rawBelowRect.top + 1 || rawBelowRect.top - coords.top > 32) {
                return base
              }
              if ($pos.depth > 0 && parentRect && coords.top < parentRect.top - 1) {
                return base
              }
              target = belowCandidate
              edge = 'top'
            } else if (rawAboveRect && !rawBelowRect && aboveCandidate && $pos.depth > 0) {
              if (coords.top < rawAboveRect.bottom - 1 || coords.top - rawAboveRect.bottom > 32) {
                return base
              }
              if (parentRect && coords.top > parentRect.bottom + 1) {
                return base
              }
              target = aboveCandidate
              edge = 'bottom'
            } else {
              return base
            }

            const inset = Math.min(6, Math.max(1, target.rect.height / 3))
            const clampedTop =
              edge === 'top' ? target.rect.top + inset : target.rect.bottom - inset
            const xPad = Math.min(1, target.rect.width / 2)
            const clampedLeft = Math.max(
              target.rect.left + xPad,
              Math.min(target.rect.right - xPad, coords.left)
            )

            const snapped = basePosAtCoords({ left: clampedLeft, top: clampedTop })
            if (!snapped) return base

            try {
              const $snapped = doc.resolve(snapped.pos)
              if (
                $snapped.parent.inlineContent &&
                snapped.pos >= target.pos + 1 &&
                snapped.pos <= target.pos + target.node.nodeSize - 1
              ) {
                return snapped
              }
            } catch {
              return base
            }

            return base
          }

          return {
            destroy() {
              if (ownDescriptor) {
                Object.defineProperty(editorView, 'posAtCoords', ownDescriptor)
              } else {
                delete (editorView as Partial<EditorView>).posAtCoords
              }
            },
          }
        },
      }),
    ]
  },
})
