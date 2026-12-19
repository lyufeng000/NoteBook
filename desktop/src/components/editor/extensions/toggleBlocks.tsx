import { InputRule, Node, mergeAttributes, type Editor, type JSONContent } from '@tiptap/core'
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Plugin, PluginKey, NodeSelection, TextSelection } from '@tiptap/pm/state'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { NodeView } from '@tiptap/pm/view'
import { ChevronRight, Loader2 } from 'lucide-react'
import type { Block } from '@/lib/types'
import { generateShortId } from '@/lib/utils'
import { useEditorContext, useEditorLoading, type EditorContextValue } from '../EditorContext'
import { blocksToTipTapNodes, clampHeadingLevel, createEmptyParagraphJson } from '../serializer'
import { refreshSmoothCaret } from './smoothCaret'

const toggleSyncPluginKey = new PluginKey('nbToggleSync')

export type ToggleLazyBridge = Pick<
  EditorContextValue,
  'onLoadChildBlocks' | 'setBlockLoading' | 'onToggleFoldPersist' | 'onNotify'
>

/**
 * Shared runtime bridge kept synced by NoteEditor so keyboard shortcuts (`Backspace`
 * at start of an unloaded collapsed toggle) and block-conversion commands can lazily
 * hydrate disk children before unwrapping — preventing any child block loss.
 */
export const toggleLazyRuntimeBridge: { current: ToggleLazyBridge | null } = {
  current: null,
}

export function findToggleNodeById(doc: ProseMirrorNode, blockId: string): { pos: number; node: ProseMirrorNode } | null {
  return findBlockNodePos(doc, blockId)
}

function syncToggleSummaryDomSelection(
  editor: Editor,
  blockId: string,
  expectedDoc?: ProseMirrorNode,
  expectedSelection?: TextSelection
): boolean {
  if (editor.isDestroyed) return true
  if (expectedDoc && editor.state.doc !== expectedDoc) return true
  if (expectedSelection && !editor.state.selection.eq(expectedSelection)) return true

  const fresh = findToggleNodeById(editor.state.doc, blockId)
  if (!fresh || fresh.node.childCount < 1) return true
  const summary = fresh.node.child(0)
  if (summary.type.name !== 'toggleSummary') return true

  const summaryStart = fresh.pos + 2
  const summaryEnd = summaryStart + summary.content.size
  const curSel = editor.state.selection
  const inSummary = curSel.empty && curSel.from >= summaryStart && curSel.from <= summaryEnd
  const targetPos = inSummary ? curSel.from : summaryStart

  if (!inSummary) {
    const repairTr = editor.state.tr.setSelection(TextSelection.create(editor.state.doc, targetPos))
    repairTr.setMeta('addToHistory', false)
    editor.view.dispatch(repairTr)
  }

  let contentEl: HTMLElement | null = null
  let domInSummary = false
  try {
    const summaryDom = editor.view.nodeDOM(fresh.pos + 1)
    if (summaryDom instanceof HTMLElement) {
      contentEl =
        summaryDom.querySelector<HTMLElement>('[data-node-view-content-react]') ??
        summaryDom.querySelector<HTMLElement>('[data-node-view-content]') ??
        summaryDom
    }
    const domSel = window.getSelection()
    if (contentEl && domSel && domSel.rangeCount > 0 && domSel.anchorNode) {
      domInSummary = contentEl.contains(domSel.anchorNode)
    }
  } catch {
    domInSummary = false
  }

  let repairedDom = false
  if (!editor.view.hasFocus()) {
    editor.view.focus()
    repairedDom = true
  }

  if (!domInSummary && contentEl) {
    try {
      const domAtPos = editor.view.domAtPos(targetPos)
      const domSel = window.getSelection()
      if (domSel && domAtPos?.node && contentEl.contains(domAtPos.node)) {
        const range = document.createRange()
        const maxOffset =
          domAtPos.node.nodeType === globalThis.Node.TEXT_NODE
            ? (domAtPos.node.textContent?.length ?? 0)
            : domAtPos.node.childNodes.length
        range.setStart(domAtPos.node, Math.max(0, Math.min(domAtPos.offset, maxOffset)))
        range.collapse(true)
        domSel.removeAllRanges()
        domSel.addRange(range)
        domInSummary = true
        repairedDom = true
      } else if (domSel) {
        const range = document.createRange()
        range.selectNodeContents(contentEl)
        range.collapse(true)
        domSel.removeAllRanges()
        domSel.addRange(range)
        domInSummary = true
        repairedDom = true
      }
    } catch {
      // NodeView DOM may still be mounting; microtask/rAF retry will align it
    }
  }

  if (repairedDom && domInSummary) {
    refreshSmoothCaret(editor.view)
  }

  return domInSummary && editor.view.hasFocus()
}

/**
 * Ensures focus and DOM selection reside stably inside `toggleSummary`'s editable
 * `[data-node-view-content]` after inserting or converting a toggle block (guards
 * against React 19 + ReactNodeView async mount timing without interfering if the
 * user already typed or moved selection).
 */
export function ensureToggleSummaryDomFocus(
  editor: Editor,
  blockId: string,
  expectedDoc?: ProseMirrorNode,
  expectedSelection?: TextSelection
): void {
  if (syncToggleSummaryDomSelection(editor, blockId, expectedDoc, expectedSelection)) {
    return
  }
  queueMicrotask(() => {
    if (syncToggleSummaryDomSelection(editor, blockId, expectedDoc, expectedSelection)) {
      return
    }
    requestAnimationFrame(() => {
      syncToggleSummaryDomSelection(editor, blockId, expectedDoc, expectedSelection)
    })
  })
}

export interface InsertToggleAtSelectionOptions {
  isHeading: boolean
  level?: 1 | 2 | 3 | 4
  collapsed?: boolean
  deleteRange?: { from: number; to: number } | null
}

/**
 * Atomically delete an optional trigger range (e.g. `/th1`) and insert or replace
 * a `toggleHeading` / `toggleBlock` in a single ProseMirror transaction, placing
 * the caret squarely inside `toggleSummary` (`inserted.pos + 2`) rather than `toggleBody`.
 */
export function insertToggleAtSelection(
  editor: Editor,
  options: InsertToggleAtSelectionOptions
): boolean {
  const { state } = editor
  const blockId = generateShortId('blk')
  const toggleNode = state.schema.nodeFromJSON(
    buildToggleNodeJson({
      isHeading: options.isHeading,
      level: options.level,
      collapsed: options.collapsed ?? false,
      blockId,
    })
  )

  const tr = state.tr
  if (options.deleteRange) {
    const from = Math.max(0, Math.min(options.deleteRange.from, tr.doc.content.size))
    const to = Math.max(from, Math.min(options.deleteRange.to, tr.doc.content.size))
    if (to > from) {
      tr.delete(from, to)
    }
  } else if (!tr.selection.empty) {
    tr.deleteSelection()
  }

  const $pos = tr.doc.resolve(tr.selection.from)
  let inserted = false

  // 1. Replace current empty paragraph in place when its parent container accepts toggle blocks
  if ($pos.parent.type.name === 'paragraph' && $pos.parent.content.size === 0 && $pos.depth >= 1) {
    const parentDepth = $pos.depth - 1
    const container = $pos.node(parentDepth)
    const childIndex = $pos.index(parentDepth)
    if (container.canReplaceWith(childIndex, childIndex + 1, toggleNode.type)) {
      tr.replaceWith($pos.before(), $pos.after(), toggleNode)
      inserted = true
    }
  }

  // 2. Otherwise insert at the nearest enclosing block boundary whose container accepts toggle blocks
  if (!inserted) {
    for (let d = $pos.depth; d >= 1; d--) {
      const container = $pos.node(d - 1)
      const childIndex = $pos.index(d - 1)
      const insertBefore = d === $pos.depth && $pos.parentOffset === 0
      const targetIndex = insertBefore ? childIndex : childIndex + 1
      if (container.canReplaceWith(targetIndex, targetIndex, toggleNode.type)) {
        const insertPos = insertBefore ? $pos.before(d) : $pos.after(d)
        tr.insert(insertPos, toggleNode)
        inserted = true
        break
      }
    }
  }

  // 3. Fallback: append to document root
  if (!inserted) {
    tr.insert(tr.doc.content.size, toggleNode)
  }

  const located = findToggleNodeById(tr.doc, blockId)
  if (!located) return false

  tr.setSelection(TextSelection.create(tr.doc, located.pos + 2))
  tr.scrollIntoView()

  editor.view.focus()
  editor.view.dispatch(tr)

  const docAfterDispatch = editor.state.doc
  const selAfterDispatch =
    editor.state.selection instanceof TextSelection ? editor.state.selection : undefined
  ensureToggleSummaryDomFocus(editor, blockId, docAfterDispatch, selAfterDispatch)
  return true
}

function findBlockNodePos(doc: ProseMirrorNode, blockId: string): { pos: number; node: ProseMirrorNode } | null {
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

function isValidNodeViewPosition(pos: unknown): pos is number {
  return typeof pos === 'number' && Number.isSafeInteger(pos) && pos >= 0
}

/**
 * Reads a NodeView `getPos()` without letting an unmounted/stale view crash React render.
 * Tiptap may return `undefined` (or throw after teardown); only finite non-negative
 * integer positions are accepted here. Document bounds are checked before resolving.
 */
export function getValidNodeViewPos(getPos?: (() => unknown) | null): number | null {
  if (typeof getPos !== 'function') return null
  try {
    const pos = getPos()
    return isValidNodeViewPosition(pos) ? pos : null
  } catch {
    return null
  }
}

export function findParentToggleFromSummary(doc: ProseMirrorNode, summaryPos: number): {
  parentPos: number
  parentNode: ProseMirrorNode
} | null {
  if (!isValidNodeViewPosition(summaryPos) || summaryPos > doc.content.size) return null
  try {
    const $pos = doc.resolve(summaryPos)
    for (let d = $pos.depth; d >= 0; d--) {
      const n = $pos.node(d)
      if (n.type.name === 'toggleHeading' || n.type.name === 'toggleBlock') {
        return { parentPos: d === 0 ? 0 : $pos.before(d), parentNode: n }
      }
    }
  } catch {
    return null
  }
  return null
}

const inFlightToggleLoads = new WeakMap<Editor, Map<string, Promise<boolean>>>()

const COLLAPSIBLE_NODE_TYPES = new Set(['toggleHeading', 'toggleBlock', 'callout'])

function isToggleContainer(typeName: string): boolean {
  return typeName === 'toggleHeading' || typeName === 'toggleBlock'
}

function isExpandableContainer(typeName: string): boolean {
  return (
    typeName === 'toggleHeading' ||
    typeName === 'toggleBlock' ||
    typeName === 'callout' ||
    typeName === 'blockquote'
  )
}

/**
 * Returns true if at least one collapsible block (`toggleHeading`, `toggleBlock`,
 * or `callout`) in the document is currently collapsed.
 */
export function hasCollapsedCollapsibles(doc: ProseMirrorNode): boolean {
  let found = false
  doc.descendants((node) => {
    if (found) return false
    if (COLLAPSIBLE_NODE_TYPES.has(node.type.name) && Boolean(node.attrs.collapsed)) {
      found = true
      return false
    }
    return true
  })
  return found
}

/**
 * Toggle expand/collapse on a collapsible block (`toggleHeading`, `toggleBlock`, `callout`,
 * or `blockquote`). Handles lazy-loading child blocks via `onLoadChildBlocks` when
 * `childrenLoaded === false`.
 */
export async function setCollapsibleState(
  editor: Editor,
  blockId: string,
  nextCollapsed: boolean,
  ctx: Pick<EditorContextValue, 'onLoadChildBlocks' | 'setBlockLoading' | 'onToggleFoldPersist' | 'onNotify'>
): Promise<boolean> {
  if (editor.isDestroyed) return false
  const target = findBlockNodePos(editor.state.doc, blockId)
  if (!target) return false
  const { pos, node } = target
  if (!isExpandableContainer(node.type.name)) return false

  const isToggle = isToggleContainer(node.type.name)
  const isCallout = node.type.name === 'callout'
  const currentlyCollapsed = Boolean(node.attrs.collapsed)
  const childrenLoaded = node.attrs.childrenLoaded !== false

  // Collapsing: update container attrs atomically
  if (nextCollapsed) {
    if (currentlyCollapsed) return true
    const tr = editor.state.tr
    if (isToggle) {
      const summarySize = node.child(0).nodeSize
      const bodyPos = pos + 1 + summarySize
      const bodyNode = node.child(1)
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, collapsed: true })
      tr.setNodeMarkup(bodyPos, undefined, { ...bodyNode.attrs, collapsed: true })
      // Move cursor out if selection was inside the body being collapsed
      const { from } = editor.state.selection
      if (from > bodyPos && from < pos + node.nodeSize) {
        tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1 + summarySize - 1), -1))
      }
    } else {
      tr.setNodeMarkup(pos, undefined, {
        ...node.attrs,
        collapsed: true,
        ...(isCallout ? { collapsible: true } : {}),
      })
      if (node.childCount > 0) {
        const firstChildEnd = pos + 1 + node.child(0).nodeSize - 1
        const { from } = editor.state.selection
        if (from > firstChildEnd && from < pos + node.nodeSize) {
          tr.setSelection(TextSelection.near(tr.doc.resolve(firstChildEnd), -1))
        }
      }
    }
    tr.setMeta('nbToggleOperation', true)
    editor.view.dispatch(tr)
    ctx.onToggleFoldPersist()
    return true
  }

  // Expanding: if children have not been loaded from SQLite yet, fetch lazily first (deduplicated per blockId)
  if (!childrenLoaded) {
    let editorMap = inFlightToggleLoads.get(editor)
    if (!editorMap) {
      editorMap = new Map()
      inFlightToggleLoads.set(editor, editorMap)
    }
    const existingPromise = editorMap.get(blockId)
    if (existingPromise) {
      return existingPromise
    }

    const loadPromise = (async (): Promise<boolean> => {
      ctx.setBlockLoading(blockId, true)
      try {
        const loadedBlocks: Block[] = await ctx.onLoadChildBlocks(blockId)
        if (editor.isDestroyed) return false
        // Re-resolve position in case doc changed while awaiting
        const fresh = findBlockNodePos(editor.state.doc, blockId)
        if (!fresh) return false
        const freshNode = fresh.node
        if (!isExpandableContainer(freshNode.type.name)) return false
        if (freshNode.attrs.childrenLoaded !== false) {
          // Already hydrated by an earlier operation
          return !freshNode.attrs.collapsed
            ? true
            : setCollapsibleState(editor, blockId, false, ctx)
        }
        const freshPos = fresh.pos

        if (isToggleContainer(freshNode.type.name)) {
          const summaryNode = freshNode.child(0)
          const bodyNode = freshNode.child(1)
          const summaryPos = freshPos + 1
          const bodyPos = summaryPos + summaryNode.nodeSize

          const childJsonNodes =
            loadedBlocks.length > 0 ? blocksToTipTapNodes(loadedBlocks) : [createEmptyParagraphJson()]
          const pmChildren: ProseMirrorNode[] = []
          for (const jsonNode of childJsonNodes) {
            try {
              pmChildren.push(editor.schema.nodeFromJSON(jsonNode))
            } catch {
              pmChildren.push(editor.schema.nodeFromJSON(createEmptyParagraphJson()))
            }
          }

          const newBody = editor.schema.nodes.toggleBody.create(
            { ...bodyNode.attrs, collapsed: false },
            pmChildren
          )

          const prevSel = editor.state.selection
          const selInSummary =
            prevSel.from >= summaryPos && prevSel.to <= summaryPos + summaryNode.nodeSize

          // Mutate parent attrs, summary attrs, and replace ONLY toggleBody so ToggleSummary NodeView & cursor stay intact!
          const tr = editor.state.tr
          tr.setNodeMarkup(freshPos, undefined, {
            ...freshNode.attrs,
            collapsed: false,
            childrenLoaded: true,
            hasChildren: loadedBlocks.length > 0,
            childrenCount: loadedBlocks.length,
          })
          tr.setNodeMarkup(summaryPos, undefined, {
            ...summaryNode.attrs,
            collapsed: false,
            childrenLoaded: true,
            hiddenCount: loadedBlocks.length,
          })
          tr.replaceWith(bodyPos, bodyPos + bodyNode.nodeSize, newBody)
          if (selInSummary) {
            const maxPos = tr.doc.content.size
            const sFrom = Math.max(0, Math.min(maxPos, prevSel.from))
            const sTo = Math.max(0, Math.min(maxPos, prevSel.to))
            tr.setSelection(TextSelection.create(tr.doc, sFrom, sTo))
          }
          tr.setMeta('addToHistory', false)
          tr.setMeta('nbToggleOperation', true)
          editor.view.dispatch(tr)
          ctx.onToggleFoldPersist()
          return true
        }

        // Callout / Blockquote container lazy hydration: append loaded child blocks after existing header child
        const pmChildren: ProseMirrorNode[] = []
        if (loadedBlocks.length > 0) {
          for (const jsonNode of blocksToTipTapNodes(loadedBlocks)) {
            try {
              pmChildren.push(editor.schema.nodeFromJSON(jsonNode))
            } catch {
              pmChildren.push(editor.schema.nodeFromJSON(createEmptyParagraphJson()))
            }
          }
        }
        const tr = editor.state.tr
        if (pmChildren.length > 0) {
          const insertPos = freshPos + freshNode.nodeSize - 1
          tr.insert(insertPos, pmChildren)
        }
        tr.setNodeMarkup(freshPos, undefined, {
          ...freshNode.attrs,
          collapsed: false,
          ...(freshNode.type.name === 'callout' ? { collapsible: true } : {}),
          childrenLoaded: true,
          hasChildren: loadedBlocks.length > 0 || freshNode.childCount > 1,
          childrenCount: loadedBlocks.length,
        })
        tr.setMeta('addToHistory', false)
        tr.setMeta('nbToggleOperation', true)
        editor.view.dispatch(tr)
        ctx.onToggleFoldPersist()
        return true
      } catch (err) {
        if (!editor.isDestroyed) {
          ctx.onNotify?.(`加载折叠子块失败：${err instanceof Error ? err.message : String(err)}`, 'error')
        }
        return false
      } finally {
        ctx.setBlockLoading(blockId, false)
        editorMap?.delete(blockId)
      }
    })()

    editorMap.set(blockId, loadPromise)
    return loadPromise
  }

  // Already loaded: simply expand
  if (!currentlyCollapsed) return true
  const tr = editor.state.tr
  if (isToggle) {
    const summaryNode = node.child(0)
    const bodyNode = node.child(1)
    const bodyPos = pos + 1 + summaryNode.nodeSize
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, collapsed: false })
    tr.setNodeMarkup(bodyPos, undefined, { ...bodyNode.attrs, collapsed: false })
    if (bodyNode.childCount === 0) {
      const emptyP = editor.schema.nodeFromJSON(createEmptyParagraphJson())
      tr.insert(bodyPos + 1, emptyP)
    }
  } else {
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      collapsed: false,
      ...(isCallout ? { collapsible: true } : {}),
    })
  }
  tr.setMeta('nbToggleOperation', true)
  editor.view.dispatch(tr)
  ctx.onToggleFoldPersist()
  return true
}

/**
 * Expand all collapsed ancestor toggles/callouts leading to `blockId` (supports both in-memory
 * collapsed nodes and lazy-unloaded nodes on disk!).
 */
export async function expandPathToBlockInEditor(
  editor: Editor,
  blockId: string,
  knownAncestors: string[] | undefined,
  ctx: Pick<EditorContextValue, 'onLoadChildBlocks' | 'setBlockLoading' | 'onToggleFoldPersist' | 'onNotify'>
): Promise<boolean> {
  // 1. Fast path: expand explicit ancestor IDs from outermost to innermost
  if (knownAncestors && knownAncestors.length > 0) {
    for (const ancId of knownAncestors) {
      await setCollapsibleState(editor, ancId, false, ctx)
    }
    if (findBlockNodePos(editor.state.doc, blockId)) {
      return true
    }
  }

  // 2. Check if blockId is already in the ProseMirror doc and expand its collapsed ancestors
  const expandLoadedAncestors = (targetId: string): boolean => {
    const found = findBlockNodePos(editor.state.doc, targetId)
    if (!found) return false
    const $pos = editor.state.doc.resolve(found.pos)
    const collapsedIds: string[] = []
    for (let d = 1; d <= $pos.depth; d++) {
      const anc = $pos.node(d)
      if (isExpandableContainer(anc.type.name) && anc.attrs.collapsed) {
        if (typeof anc.attrs.blockId === 'string') {
          collapsedIds.push(anc.attrs.blockId)
        }
      }
    }
    if (collapsedIds.length > 0) {
      const tr = editor.state.tr
      for (const ancId of collapsedIds) {
        const hit = findBlockNodePos(tr.doc, ancId)
        if (!hit) continue
        if (isToggleContainer(hit.node.type.name)) {
          const sSize = hit.node.child(0).nodeSize
          const bPos = hit.pos + 1 + sSize
          tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, collapsed: false })
          tr.setNodeMarkup(bPos, undefined, { ...hit.node.child(1).attrs, collapsed: false })
        } else {
          tr.setNodeMarkup(hit.pos, undefined, {
            ...hit.node.attrs,
            collapsed: false,
            ...(hit.node.type.name === 'callout' ? { collapsible: true } : {}),
          })
        }
      }
      tr.setMeta('nbToggleOperation', true)
      editor.view.dispatch(tr)
    }
    return true
  }

  if (expandLoadedAncestors(blockId)) {
    return true
  }

  // 3. Fallback BFS across lazy-unloaded collapsed containers when ancestor chain wasn't provided
  const visited = new Set<string>()
  for (let pass = 0; pass < 8; pass++) {
    const unloadedIds: string[] = []
    editor.state.doc.descendants((node) => {
      if (
        isExpandableContainer(node.type.name) &&
        node.attrs.childrenLoaded === false &&
        typeof node.attrs.blockId === 'string' &&
        !visited.has(node.attrs.blockId)
      ) {
        unloadedIds.push(node.attrs.blockId)
      }
      return true
    })
    if (unloadedIds.length === 0) break
    for (const id of unloadedIds) {
      visited.add(id)
      await setCollapsibleState(editor, id, false, ctx)
      if (expandLoadedAncestors(blockId)) {
        return true
      }
    }
  }

  return Boolean(findBlockNodePos(editor.state.doc, blockId))
}

export async function expandAllCollapsibles(
  editor: Editor,
  ctx: Pick<EditorContextValue, 'onLoadChildBlocks' | 'setBlockLoading' | 'onToggleFoldPersist' | 'onNotify'>
): Promise<void> {
  // Loop until no unvisited collapsed or unloaded toggles/callouts remain (handles nested lazy loads safely)
  const visited = new Set<string>()
  for (let depth = 0; depth < 12; depth++) {
    if (editor.isDestroyed) break
    const collapsedIds: string[] = []
    editor.state.doc.descendants((node) => {
      if (
        COLLAPSIBLE_NODE_TYPES.has(node.type.name) &&
        (node.attrs.collapsed || node.attrs.childrenLoaded === false) &&
        typeof node.attrs.blockId === 'string' &&
        !visited.has(node.attrs.blockId)
      ) {
        collapsedIds.push(node.attrs.blockId)
      }
      return true
    })
    if (collapsedIds.length === 0) break
    for (const id of collapsedIds) {
      if (editor.isDestroyed) return
      visited.add(id)
      await setCollapsibleState(editor, id, false, ctx)
    }
  }
}

export function collapseAllCollapsibles(editor: Editor, onPersist?: () => void): void {
  const tr = editor.state.tr
  let changed = false
  const updates: Array<{ pos: number; bodyPos: number | null }> = []

  editor.state.doc.descendants((node, pos) => {
    if (isToggleContainer(node.type.name) && !node.attrs.collapsed) {
      const sSize = node.child(0).nodeSize
      updates.push({ pos, bodyPos: pos + 1 + sSize })
    } else if (
      node.type.name === 'callout' &&
      !node.attrs.collapsed &&
      Boolean(node.attrs.collapsible)
    ) {
      updates.push({ pos, bodyPos: null })
    }
    return true
  })

  // Apply in reverse document order so positions remain valid
  for (let i = updates.length - 1; i >= 0; i--) {
    const { pos, bodyPos } = updates[i]
    const pNode = tr.doc.nodeAt(pos)
    if (!pNode) continue
    if (bodyPos !== null) {
      const bNode = tr.doc.nodeAt(bodyPos)
      if (bNode) {
        tr.setNodeMarkup(pos, undefined, { ...pNode.attrs, collapsed: true })
        tr.setNodeMarkup(bodyPos, undefined, { ...bNode.attrs, collapsed: true })
        changed = true
      }
    } else {
      tr.setNodeMarkup(pos, undefined, { ...pNode.attrs, collapsed: true, collapsible: true })
      changed = true
    }
  }

  if (changed) {
    // Ensure selection is safe (at start of document if it was hidden)
    tr.setSelection(TextSelection.near(tr.doc.resolve(1), 1))
    tr.setMeta('nbToggleOperation', true)
    editor.view.dispatch(tr)
    onPersist?.()
  }
}

// ============================================================================
// ToggleSummary React NodeView (semantic <h1>..<h4> or <div> + chevron button)
// ============================================================================

function ToggleSummaryView({ editor, getPos, node }: NodeViewProps) {
  const ctx = useEditorContext()
  const loadingBlockIds = useEditorLoading()
  const pos = getValidNodeViewPos(getPos)
  const parentInfo = pos !== null ? findParentToggleFromSummary(editor.state.doc, pos) : null
  const parentNode = parentInfo?.parentNode ?? null
  const blockId = typeof parentNode?.attrs.blockId === 'string' ? parentNode.attrs.blockId : ''
  const collapsed = Boolean(node.attrs.collapsed)
  const childrenLoaded = node.attrs.childrenLoaded !== false
  const hiddenCount = Number(node.attrs.hiddenCount ?? 0)
  const isLoading = blockId ? loadingBlockIds.has(blockId) : false

  const level = Number(node.attrs.level ?? 0)
  const isEmpty = node.content.size === 0
  const placeholderText = level > 0 ? `可折叠标题 H${level}` : '折叠块标题…'
  const HeadingTag =
    level === 1 ? 'h1' : level === 2 ? 'h2' : level === 3 ? 'h3' : level === 4 ? 'h4' : 'div'

  const handleToggle = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!blockId) return
    void setCollapsibleState(editor, blockId, !collapsed, ctx)
  }

  return (
    <NodeViewWrapper
      as="div"
      data-empty={isEmpty ? 'true' : 'false'}
      className={`nb-toggle-summary-row ${level > 0 ? `nb-toggle-level-${level}` : 'nb-toggle-plain'}`}
    >
      <button
        type="button"
        contentEditable={false}
        disabled={isLoading}
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleToggle}
        aria-expanded={!collapsed}
        aria-label={collapsed ? '展开折叠块' : '收起折叠块'}
        className={`nb-toggle-chevron nb-glass-micro ${collapsed ? '' : 'is-open'}`}
      >
        {isLoading ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--nb-accent)]" />
        ) : (
          <ChevronRight className="h-4 w-4 transition-transform duration-150" />
        )}
      </button>

      <div className="min-w-0 flex-1">
        <NodeViewContent
          as={HeadingTag}
          data-placeholder={placeholderText}
          className={
            level > 0 ? `nb-toggle-heading-text nb-h${level}` : 'nb-toggle-plain-text'
          }
        />
      </div>

      {collapsed && (hiddenCount > 0 || !childrenLoaded) && (
        <button
          type="button"
          contentEditable={false}
          disabled={isLoading}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleToggle}
          title="点击展开隐藏子块"
          className="nb-toggle-collapsed-badge nb-glass-chip"
        >
          {isLoading ? '加载中…' : `${hiddenCount > 0 ? hiddenCount : '…'} 个子块`}
        </button>
      )}
    </NodeViewWrapper>
  )
}

export const ToggleSummary = Node.create({
  name: 'toggleSummary',
  content: 'inline*',
  defining: true,
  isolating: true,

  addAttributes() {
    return {
      level: {
        default: 0,
        parseHTML: (el) => Number(el.getAttribute('data-level') || 0),
        renderHTML: (attrs) => ({ 'data-level': attrs.level ?? 0 }),
      },
      collapsed: {
        default: false,
      },
      childrenLoaded: {
        default: true,
      },
      hiddenCount: {
        default: 0,
      },
    }
  },

  parseHTML() {
    return [
      { tag: 'h1[data-type="toggle-summary"]' },
      { tag: 'h2[data-type="toggle-summary"]' },
      { tag: 'h3[data-type="toggle-summary"]' },
      { tag: 'h4[data-type="toggle-summary"]' },
      { tag: 'div[data-type="toggle-summary"]' },
      { tag: 'summary[data-type="toggle-summary"]' },
    ]
  },

  renderHTML({ node, HTMLAttributes }) {
    const level = Number(node.attrs.level || 0)
    const tag = level >= 1 && level <= 4 ? `h${level}` : 'div'
    return [tag, mergeAttributes(HTMLAttributes, { 'data-type': 'toggle-summary' }), 0]
  },

  addNodeView() {
    return ReactNodeViewRenderer(ToggleSummaryView)
  },

  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        const { state } = editor
        const { selection } = state
        const $selFrom = selection.$from
        const $selTo = selection.$to
        if ($selFrom.parent.type.name !== 'toggleSummary') return false
        if (!selection.empty && !$selFrom.sameParent($selTo)) return false

        const tr = state.tr
        if (!selection.empty) {
          tr.deleteSelection()
        }
        const $from = tr.selection.$from
        if ($from.parent.type.name !== 'toggleSummary') return false

        const parentDepth = $from.depth - 1
        if (parentDepth < 1) return false
        const parentNode = $from.node(parentDepth)
        if (parentNode.type.name !== 'toggleHeading' && parentNode.type.name !== 'toggleBlock') {
          return false
        }

        const parentPos = $from.before(parentDepth)
        const collapsed = Boolean(parentNode.attrs.collapsed)
        const atEnd = $from.parentOffset === $from.parent.content.size

        // Slice trailing content if cursor was in the middle of the summary
        const summaryEndPos = $from.end()
        const trailingSlice = atEnd ? null : tr.doc.slice($from.pos, summaryEndPos)

        if (!atEnd) {
          tr.delete($from.pos, summaryEndPos)
        }

        const newPara = state.schema.nodes.paragraph.create(
          { blockId: generateShortId('blk') },
          trailingSlice ? trailingSlice.content : undefined
        )

        if (collapsed) {
          // Insert new paragraph right AFTER the collapsed toggle container
          const afterToggle = tr.mapping.map(parentPos + parentNode.nodeSize)
          tr.insert(afterToggle, newPara)
          tr.setSelection(TextSelection.near(tr.doc.resolve(afterToggle + 1), 1))
        } else {
          // Focus existing sole empty paragraph inside expanded toggleBody when splitting at end,
          // otherwise insert a new paragraph at the top of toggleBody.
          const mappedParentPos = tr.mapping.map(parentPos)
          const mappedParent = tr.doc.nodeAt(mappedParentPos)
          if (!mappedParent) return false
          const bodyNode = mappedParent.child(1)
          const bodyStart = mappedParentPos + 1 + mappedParent.child(0).nodeSize + 1
          const soleEmptyPara =
            atEnd &&
            bodyNode.childCount === 1 &&
            bodyNode.child(0).type.name === 'paragraph' &&
            bodyNode.child(0).content.size === 0
          if (soleEmptyPara) {
            tr.setSelection(TextSelection.create(tr.doc, bodyStart + 1))
          } else {
            tr.insert(bodyStart, newPara)
            tr.setSelection(TextSelection.near(tr.doc.resolve(bodyStart + 1), 1))
          }
        }

        editor.view.dispatch(tr)
        return true
      },

      Backspace: ({ editor }) => {
        const { state } = editor
        const { selection } = state
        if (!selection.empty) return false
        const $from = selection.$from
        if ($from.parent.type.name !== 'toggleSummary' || $from.parentOffset !== 0) return false

        const parentDepth = $from.depth - 1
        if (parentDepth < 1) return false
        const parentNode = $from.node(parentDepth)
        if (parentNode.type.name !== 'toggleHeading' && parentNode.type.name !== 'toggleBlock') {
          return false
        }

        const unwrapLoadedToggle = (targetPos: number, targetNode: ProseMirrorNode) => {
          const curState = editor.state
          const summaryNode = targetNode.child(0)
          const bodyNode = targetNode.child(1)
          const isHeading = targetNode.type.name === 'toggleHeading'

          const replacementNodes: ProseMirrorNode[] = []
          if (isHeading) {
            replacementNodes.push(
              curState.schema.nodes.heading.create(
                {
                  blockId: targetNode.attrs.blockId || generateShortId('blk'),
                  level: clampHeadingLevel(targetNode.attrs.level),
                },
                summaryNode.content
              )
            )
          } else {
            replacementNodes.push(
              curState.schema.nodes.paragraph.create(
                { blockId: targetNode.attrs.blockId || generateShortId('blk') },
                summaryNode.content
              )
            )
          }

          // Preserve loaded children by lifting them right below the unwrapped heading/paragraph
          if (targetNode.attrs.childrenLoaded !== false && bodyNode.childCount > 0) {
            bodyNode.forEach((child) => {
              if (!(bodyNode.childCount === 1 && child.type.name === 'paragraph' && child.content.size === 0)) {
                replacementNodes.push(child)
              }
            })
          }

          const tr = curState.tr.replaceWith(targetPos, targetPos + targetNode.nodeSize, replacementNodes)
          tr.setSelection(TextSelection.near(tr.doc.resolve(targetPos + 1), 1))
          editor.view.dispatch(tr)
        }

        // Guard: if this collapsed toggle still has unloaded disk children, hydrate them first
        // before unwrapping so zero nested blocks/equations are ever lost!
        if (parentNode.attrs.childrenLoaded === false && Boolean(parentNode.attrs.hasChildren)) {
          const blockId = typeof parentNode.attrs.blockId === 'string' ? parentNode.attrs.blockId : ''
          const bridge = toggleLazyRuntimeBridge.current
          if (!blockId || !bridge) {
            return true
          }
          void (async () => {
            const ok = await setCollapsibleState(editor, blockId, false, bridge)
            if (!ok || editor.isDestroyed) return
            const fresh = findBlockNodePos(editor.state.doc, blockId)
            if (!fresh) return
            if (fresh.node.attrs.childrenLoaded === false) return
            unwrapLoadedToggle(fresh.pos, fresh.node)
          })()
          return true
        }

        const parentPos = $from.before(parentDepth)
        unwrapLoadedToggle(parentPos, parentNode)
        return true
      },

      ArrowDown: ({ editor }) => {
        const { state } = editor
        const { selection } = state
        if (!selection.empty) return false
        const $from = selection.$from
        if ($from.parent.type.name !== 'toggleSummary') return false
        const parentDepth = $from.depth - 1
        if (parentDepth < 1) return false
        const parentNode = $from.node(parentDepth)
        if (!parentNode.attrs.collapsed) return false

        // Allow native downward movement across wrapped lines inside toggleSummary first
        if (!editor.view.endOfTextblock('down')) return false

        // Skip collapsed toggleBody cleanly to next sibling block
        const afterPos = $from.after(parentDepth)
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
      },
    }
  },
})

// ============================================================================
// ToggleBody Native Lazy-Render ProseMirror NodeView
// When `collapsed === true`, `contentDOM` is intentionally omitted so ProseMirror
// NEVER builds child DOM or mounts React/KaTeX NodeViews for collapsed subtrees!
// ============================================================================

class LazyToggleBodyNodeView implements NodeView {
  dom: HTMLElement
  contentDOM?: HTMLElement
  private collapsed: boolean

  constructor(node: ProseMirrorNode) {
    this.collapsed = Boolean(node.attrs.collapsed)
    this.dom = document.createElement('div')
    if (this.collapsed) {
      this.dom.className = 'nb-toggle-body nb-toggle-body-collapsed'
      this.dom.setAttribute('data-type', 'toggle-body')
      this.dom.setAttribute('data-collapsed', 'true')
      this.dom.hidden = true
      // Intentionally do NOT set this.contentDOM -> ZERO child DOM & ZERO KaTeX rendered!
    } else {
      this.dom.className = 'nb-toggle-body'
      this.dom.setAttribute('data-type', 'toggle-body')
      this.dom.setAttribute('data-collapsed', 'false')
      this.contentDOM = this.dom
    }
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type.name !== 'toggleBody') return false
    const nextCollapsed = Boolean(node.attrs.collapsed)
    // Returning false instructs ProseMirror to cleanly tear down / reconstruct the NodeView,
    // immediately unmounting or mounting child DOM & KaTeX!
    if (nextCollapsed !== this.collapsed) {
      return false
    }
    return true
  }

  stopEvent(): boolean {
    return this.collapsed
  }

  ignoreMutation(): boolean {
    return this.collapsed
  }
}

export const ToggleBody = Node.create({
  name: 'toggleBody',
  content: 'block*',
  defining: true,

  addAttributes() {
    return {
      collapsed: {
        default: false,
        parseHTML: (el) => el.getAttribute('data-collapsed') === 'true',
        renderHTML: (attrs) => ({ 'data-collapsed': attrs.collapsed ? 'true' : 'false' }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-type="toggle-body"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'toggle-body', class: 'nb-toggle-body' }), 0]
  },

  addNodeView() {
    return ({ node }) => new LazyToggleBodyNodeView(node)
  },

  addKeyboardShortcuts() {
    return {
      Backspace: ({ editor }) => {
        const { state } = editor
        const { selection } = state
        if (!selection.empty) return false
        const $from = selection.$from
        if ($from.parentOffset !== 0) return false
        const bodyDepth = $from.depth - 1
        if (bodyDepth < 2) return false
        const bodyNode = $from.node(bodyDepth)
        if (bodyNode.type.name !== 'toggleBody') return false
        if ($from.index(bodyDepth) !== 0) return false
        const toggleNode = $from.node(bodyDepth - 1)
        if (toggleNode.type.name !== 'toggleHeading' && toggleNode.type.name !== 'toggleBlock') {
          return false
        }
        const togglePos = $from.before(bodyDepth - 1)
        const summaryNode = toggleNode.child(0)
        const summaryEndPos = togglePos + 1 + summaryNode.nodeSize - 1
        const firstChild = $from.parent
        const tr = state.tr
        if (
          firstChild.type.name === 'paragraph' &&
          firstChild.content.size === 0 &&
          bodyNode.childCount > 1
        ) {
          const childPos = $from.before($from.depth)
          tr.delete(childPos, childPos + firstChild.nodeSize)
        }
        tr.setSelection(TextSelection.create(tr.doc, summaryEndPos))
        editor.view.dispatch(tr)
        return true
      },
    }
  },
})

// ============================================================================
// ToggleHeading (H1-H4 Collapsible Heading) & ToggleBlock (Plain Collapsible)
// ============================================================================

export const ToggleHeading = Node.create({
  name: 'toggleHeading',
  group: 'block',
  content: 'toggleSummary toggleBody',
  defining: true,

  addAttributes() {
    return {
      level: {
        default: 2,
        parseHTML: (el) => clampHeadingLevel(el.getAttribute('data-level')),
        renderHTML: (attrs) => ({ 'data-level': clampHeadingLevel(attrs.level) }),
      },
      collapsed: {
        default: false,
        parseHTML: (el) => el.getAttribute('data-collapsed') === 'true',
        renderHTML: (attrs) => ({ 'data-collapsed': attrs.collapsed ? 'true' : 'false' }),
      },
      hasChildren: {
        default: false,
        renderHTML: (attrs) => ({ 'data-has-children': attrs.hasChildren ? 'true' : 'false' }),
      },
      childrenLoaded: {
        default: true,
        renderHTML: (attrs) => ({ 'data-children-loaded': attrs.childrenLoaded !== false ? 'true' : 'false' }),
      },
      childrenCount: {
        default: 0,
      },
    }
  },

  parseHTML() {
    return [{ tag: 'section[data-type="toggle-heading"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'section',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'toggle-heading',
        class: 'nb-toggle-block nb-toggle-heading',
      }),
      0,
    ]
  },

  addInputRules() {
    return [
      new InputRule({
        find: /^>(#{1,4})\s$/,
        handler: ({ state, range, match }) => {
          const $from = state.doc.resolve(range.from)
          if ($from.parent.type.name !== 'paragraph' || $from.depth < 1) return null
          const container = $from.node($from.depth - 1)
          const childIndex = $from.index($from.depth - 1)
          if (!container.canReplaceWith(childIndex, childIndex + 1, state.schema.nodes.toggleHeading)) {
            return null
          }

          const level = clampHeadingLevel(match[1].length)
          const blockPos = $from.before()
          const blockEnd = $from.after()
          const trailingOffset = Math.max(
            0,
            Math.min(range.to - $from.start(), $from.parent.content.size)
          )
          const trailingContent = $from.parent.content.cut(trailingOffset)
          const blockId = generateShortId('blk')

          const summaryNode = state.schema.nodes.toggleSummary.create(
            { level, collapsed: false, childrenLoaded: true, hiddenCount: 1 },
            trailingContent
          )
          const bodyNode = state.schema.nodes.toggleBody.create({ collapsed: false }, [
            state.schema.nodeFromJSON(createEmptyParagraphJson()),
          ])
          const node = state.schema.nodes.toggleHeading.create(
            {
              blockId,
              level,
              collapsed: false,
              hasChildren: false,
              childrenLoaded: true,
              childrenCount: 0,
            },
            [summaryNode, bodyNode]
          )

          state.tr.replaceWith(blockPos, blockEnd, node)
          const inserted = findToggleNodeById(state.tr.doc, blockId)
          if (inserted) {
            state.tr.setSelection(TextSelection.create(state.tr.doc, inserted.pos + 2))
          }
          const editor = this.editor
          queueMicrotask(() => {
            ensureToggleSummaryDomFocus(editor, blockId)
          })
        },
      }),
    ]
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: toggleSyncPluginKey,
        appendTransaction(transactions, _oldState, newState) {
          if (!transactions.some((tr) => tr.docChanged || tr.selectionSet)) return null
          const tr = newState.tr
          let modified = false

          // Keep toggleSummary & toggleBody attrs strictly in sync with parent toggle
          newState.doc.descendants((node, pos) => {
            if (node.type.name === 'toggleHeading' || node.type.name === 'toggleBlock') {
              const expectedLevel = node.type.name === 'toggleHeading' ? clampHeadingLevel(node.attrs.level) : 0
              const expectedCollapsed = Boolean(node.attrs.collapsed)
              const expectedLoaded = node.attrs.childrenLoaded !== false
              const summary = node.childCount > 0 ? node.child(0) : null
              const body = node.childCount > 1 ? node.child(1) : null
              const expectedHiddenCount = expectedLoaded
                ? (body ? body.childCount : 0)
                : Number(node.attrs.childrenCount ?? 0)
              if (
                summary &&
                (summary.attrs.level !== expectedLevel ||
                  Boolean(summary.attrs.collapsed) !== expectedCollapsed ||
                  (summary.attrs.childrenLoaded !== false) !== expectedLoaded ||
                  Number(summary.attrs.hiddenCount ?? 0) !== expectedHiddenCount)
              ) {
                tr.setNodeMarkup(pos + 1, undefined, {
                  ...summary.attrs,
                  level: expectedLevel,
                  collapsed: expectedCollapsed,
                  childrenLoaded: expectedLoaded,
                  hiddenCount: expectedHiddenCount,
                })
                modified = true
              }
              if (body && Boolean(body.attrs.collapsed) !== expectedCollapsed) {
                const bodyPos = pos + 1 + (summary ? summary.nodeSize : 0)
                tr.setNodeMarkup(bodyPos, undefined, { ...body.attrs, collapsed: expectedCollapsed })
                modified = true
              }
            }
            return true
          })

          // Prevent cursor from ever getting trapped inside a collapsed toggleBody or hidden callout children
          const $from = tr.selection.$from
          for (let d = $from.depth; d > 0; d--) {
            const n = $from.node(d)
            if (n.type.name === 'toggleBody' && n.attrs.collapsed) {
              const parentPos = $from.before(d - 1)
              const parentNode = $from.node(d - 1)
              const summaryEnd = parentPos + 1 + parentNode.child(0).nodeSize - 1
              tr.setSelection(TextSelection.near(tr.doc.resolve(summaryEnd), -1))
              modified = true
              break
            }
            if (n.type.name === 'callout' && n.attrs.collapsed && $from.index(d) > 0 && n.childCount > 0) {
              const calloutPos = $from.before(d)
              const firstChildEnd = calloutPos + 1 + n.child(0).nodeSize - 1
              tr.setSelection(TextSelection.near(tr.doc.resolve(firstChildEnd), -1))
              modified = true
              break
            }
          }

          if (!modified) return null
          tr.setMeta('addToHistory', false)
          return tr
        },
      }),
    ]
  },
})

export const ToggleBlock = Node.create({
  name: 'toggleBlock',
  group: 'block',
  content: 'toggleSummary toggleBody',
  defining: true,

  addAttributes() {
    return {
      collapsed: {
        default: false,
        parseHTML: (el) => el.getAttribute('data-collapsed') === 'true',
        renderHTML: (attrs) => ({ 'data-collapsed': attrs.collapsed ? 'true' : 'false' }),
      },
      hasChildren: {
        default: false,
        renderHTML: (attrs) => ({ 'data-has-children': attrs.hasChildren ? 'true' : 'false' }),
      },
      childrenLoaded: {
        default: true,
        renderHTML: (attrs) => ({ 'data-children-loaded': attrs.childrenLoaded !== false ? 'true' : 'false' }),
      },
      childrenCount: {
        default: 0,
      },
    }
  },

  parseHTML() {
    return [{ tag: 'section[data-type="toggle-block"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'section',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'toggle-block',
        class: 'nb-toggle-block nb-toggle-plain-block',
      }),
      0,
    ]
  },

  addInputRules() {
    return [
      new InputRule({
        find: /^>>\s$/,
        handler: ({ state, range }) => {
          const $from = state.doc.resolve(range.from)
          if ($from.parent.type.name !== 'paragraph' || $from.depth < 1) return null
          const container = $from.node($from.depth - 1)
          const childIndex = $from.index($from.depth - 1)
          if (!container.canReplaceWith(childIndex, childIndex + 1, state.schema.nodes.toggleBlock)) {
            return null
          }

          const blockPos = $from.before()
          const blockEnd = $from.after()
          const trailingOffset = Math.max(
            0,
            Math.min(range.to - $from.start(), $from.parent.content.size)
          )
          const trailingContent = $from.parent.content.cut(trailingOffset)
          const blockId = generateShortId('blk')

          const summaryNode = state.schema.nodes.toggleSummary.create(
            { level: 0, collapsed: false, childrenLoaded: true, hiddenCount: 1 },
            trailingContent
          )
          const bodyNode = state.schema.nodes.toggleBody.create({ collapsed: false }, [
            state.schema.nodeFromJSON(createEmptyParagraphJson()),
          ])
          const node = state.schema.nodes.toggleBlock.create(
            {
              blockId,
              collapsed: false,
              hasChildren: false,
              childrenLoaded: true,
              childrenCount: 0,
            },
            [summaryNode, bodyNode]
          )

          state.tr.replaceWith(blockPos, blockEnd, node)
          const inserted = findToggleNodeById(state.tr.doc, blockId)
          if (inserted) {
            state.tr.setSelection(TextSelection.create(state.tr.doc, inserted.pos + 2))
          }
          const editor = this.editor
          queueMicrotask(() => {
            ensureToggleSummaryDomFocus(editor, blockId)
          })
        },
      }),
    ]
  },
})

/**
 * Helper to create a toggleHeading or toggleBlock JSON payload cleanly.
 */
export function buildToggleNodeJson(options: {
  isHeading: boolean
  level?: 1 | 2 | 3 | 4
  collapsed?: boolean
  summaryContent?: JSONContent[]
  bodyNodes?: JSONContent[]
  blockId?: string
}): JSONContent {
  const collapsed = Boolean(options.collapsed)
  const level = options.isHeading ? clampHeadingLevel(options.level ?? 2) : 0
  const resolvedBodyNodes =
    options.bodyNodes && options.bodyNodes.length > 0
      ? options.bodyNodes
      : collapsed
        ? []
        : [createEmptyParagraphJson()]
  return {
    type: options.isHeading ? 'toggleHeading' : 'toggleBlock',
    attrs: {
      blockId: options.blockId ?? generateShortId('blk'),
      ...(options.isHeading ? { level } : {}),
      collapsed,
      hasChildren: (options.bodyNodes?.length ?? 0) > 0,
      childrenLoaded: true,
      childrenCount: options.bodyNodes?.length ?? 0,
    },
    content: [
      {
        type: 'toggleSummary',
        attrs: {
          level,
          collapsed,
          childrenLoaded: true,
          hiddenCount: resolvedBodyNodes.length,
        },
        content: options.summaryContent ?? [],
      },
      {
        type: 'toggleBody',
        attrs: { collapsed },
        content: resolvedBodyNodes,
      },
    ],
  }
}
