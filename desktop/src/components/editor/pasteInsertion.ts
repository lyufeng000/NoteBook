import { Fragment, type Node as ProseMirrorNode, type ResolvedPos } from '@tiptap/pm/model'
import { GapCursor } from '@tiptap/pm/gapcursor'
import {
  NodeSelection,
  Selection,
  TextSelection,
  type EditorState,
  type Transaction,
} from '@tiptap/pm/state'
import { canSplit } from '@tiptap/pm/transform'

interface GapCursorInternalStatics {
  valid?: ($pos: ResolvedPos) => boolean
  findGapCursorFrom?: ($pos: ResolvedPos, dir: number, mustMove?: boolean) => ResolvedPos | null
}

const GapCursorApi = GapCursor as unknown as typeof GapCursor & GapCursorInternalStatics

export interface InsertPastedBlockOptions {
  /** Delete this explicit range instead of current selection before inserting */
  replaceRange?: { from: number; to: number } | null
  /** Keep the editor's current selection mapped intact (used for async uploads if user moved focus/selection) */
  preserveSelection?: boolean
}

function placeSelectionAfterInserted(
  tr: Transaction,
  insertedEnd: number,
  lastNode: ProseMirrorNode | undefined
): void {
  const clampedEnd = Math.max(0, Math.min(insertedEnd, tr.doc.content.size))
  const $end = tr.doc.resolve(clampedEnd)

  // Non-atom blocks (paragraphs, headings, lists, callouts, quotes, code blocks):
  // place caret at the end of the last inserted block's editable text.
  if (lastNode && !lastNode.isAtom) {
    const insideSel = TextSelection.near($end, -1)
    if (!(insideSel instanceof NodeSelection)) {
      tr.setSelection(insideSel)
      return
    }
  }

  // Atom blocks (images, math blocks, dividers, HTML embeds, subpage links, TOC):
  // advance selection cleanly AFTER the inserted block so a subsequent paste never overwrites it.
  if (typeof GapCursorApi.valid === 'function' && GapCursorApi.valid($end)) {
    tr.setSelection(new GapCursor($end))
    return
  }

  const forwardSel = Selection.near($end, 1)
  if (forwardSel.from >= clampedEnd && !(forwardSel instanceof NodeSelection)) {
    tr.setSelection(forwardSel)
    return
  }

  if (typeof GapCursorApi.findGapCursorFrom === 'function') {
    const gapPos = GapCursorApi.findGapCursorFrom($end, 1)
    if (gapPos && gapPos.pos >= clampedEnd) {
      tr.setSelection(new GapCursor(gapPos))
      return
    }
  }

  const paragraphType = tr.doc.type.schema.nodes.paragraph
  if (paragraphType && $end.parent.canReplaceWith($end.index(), $end.index(), paragraphType)) {
    tr.insert(clampedEnd, paragraphType.create())
    tr.setSelection(TextSelection.create(tr.doc, clampedEnd + 1))
    return
  }

  tr.setSelection(Selection.near($end, 1))
}

function finalizeSelection(
  tr: Transaction,
  insertedEnd: number,
  lastNode: ProseMirrorNode | undefined,
  prevSelection: Selection,
  preserveSelection: boolean
): Transaction {
  tr.setMeta('nbInsertedEnd', insertedEnd)
  if (preserveSelection) {
    tr.setSelection(prevSelection.map(tr.doc, tr.mapping))
  } else {
    placeSelectionAfterInserted(tr, insertedEnd, lastNode)
  }
  return tr
}

/**
 * Insert parsed Markdown or media block nodes cleanly:
 * - Never lets ProseMirror split an inline-only `toggleSummary` (moves block paste immediately AFTER the toggle).
 * - Replaces empty paragraphs cleanly without leaving trailing blanks.
 * - Inserts at block boundary before/after non-empty paragraphs when at start/end (zero stray empty paragraphs).
 * - Splits once when inserting in the middle of a non-empty paragraph and inserts the entire batch atomically.
 * - Advances selection cleanly past atom blocks (avoiding `NodeSelection` overwrite on consecutive pastes).
 */
export function insertPastedBlockNodes(
  state: EditorState,
  blockNodes: ProseMirrorNode[],
  targetPos?: number,
  options?: InsertPastedBlockOptions
): Transaction {
  const tr = state.tr
  if (blockNodes.length === 0) return tr

  const preserveSelection = Boolean(options?.preserveSelection)
  const replaceRange = options?.replaceRange ?? null
  const prevSelection = state.selection
  const lastNode = blockNodes[blockNodes.length - 1]

  // When pasting a single paragraph into an existing non-empty textblock (including toggleSummary),
  // insert its inline content directly so we never split sentences into 3 paragraphs or eject inline pastes.
  if (
    targetPos === undefined &&
    !replaceRange &&
    !preserveSelection &&
    blockNodes.length === 1 &&
    blockNodes[0].type.name === 'paragraph' &&
    state.selection.$from.parent.isTextblock &&
    state.selection.$from.parent.content.size > 0
  ) {
    tr.deleteSelection()
    const inlineFrag = blockNodes[0].content
    if (inlineFrag.size > 0) {
      tr.insert(tr.selection.from, inlineFrag)
    }
    return tr
  }

  const anchorPos =
    replaceRange !== null
      ? Math.max(0, Math.min(replaceRange.from, state.doc.content.size))
      : targetPos !== undefined
        ? Math.max(0, Math.min(targetPos, state.doc.content.size))
        : state.selection.from
  const $anchor = state.doc.resolve(anchorPos)
  let summaryDepth = -1
  for (let d = $anchor.depth; d > 0; d--) {
    if ($anchor.node(d).type.name === 'toggleSummary') {
      summaryDepth = d
      break
    }
  }

  const fragment = Fragment.fromArray(blockNodes)

  if (summaryDepth > 1) {
    const toggleDepth = summaryDepth - 1
    const toggleNode = $anchor.node(toggleDepth)
    if (toggleNode.type.name === 'toggleHeading' || toggleNode.type.name === 'toggleBlock') {
      const toggleEnd = $anchor.after(toggleDepth)
      if (!preserveSelection) {
        if (replaceRange && replaceRange.to > replaceRange.from) {
          const rFrom = Math.max(0, Math.min(replaceRange.from, tr.doc.content.size))
          const rTo = Math.max(rFrom, Math.min(replaceRange.to, tr.doc.content.size))
          if (rTo > rFrom) tr.delete(rFrom, rTo)
        } else if (targetPos === undefined && !state.selection.empty) {
          tr.deleteSelection()
        }
      }
      // `toggleEnd` is exclusive; mapping with positive bias stays after the (possibly shortened) toggle.
      const insertAt = tr.mapping.map(toggleEnd, 1)
      const $insert = tr.doc.resolve(insertAt)
      if ($insert.parent.canReplace($insert.index(), $insert.index(), fragment)) {
        tr.insert(insertAt, fragment)
        const insertedEnd = insertAt + fragment.size
        return finalizeSelection(tr, insertedEnd, lastNode, prevSelection, preserveSelection)
      }
      // Never fall through to the inline-summary insertion path: it is guaranteed to split the toggle.
      return tr
    }
  }

  let insertAt: number
  if (replaceRange && !preserveSelection) {
    const rFrom = Math.max(0, Math.min(replaceRange.from, tr.doc.content.size))
    const rTo = Math.max(rFrom, Math.min(replaceRange.to, tr.doc.content.size))
    if (rTo > rFrom) {
      tr.delete(rFrom, rTo)
    }
    insertAt = Math.max(0, Math.min(rFrom, tr.doc.content.size))
  } else if (targetPos !== undefined) {
    insertAt = Math.max(0, Math.min(targetPos, tr.doc.content.size))
  } else {
    if (!preserveSelection && !tr.selection.empty) {
      tr.deleteSelection()
    }
    insertAt = tr.selection.from
  }

  const $ins = tr.doc.resolve(insertAt)

  // 1. Inside an empty paragraph -> replace that empty paragraph cleanly
  if (
    $ins.parent.type.name === 'paragraph' &&
    $ins.parent.content.size === 0 &&
    $ins.depth >= 1
  ) {
    const parentDepth = $ins.depth - 1
    const container = $ins.node(parentDepth)
    const childIndex = $ins.index(parentDepth)
    if (container.canReplace(childIndex, childIndex + 1, fragment)) {
      const from = $ins.before()
      const to = $ins.after()
      tr.replaceWith(from, to, fragment)
      const insertedEnd = from + fragment.size
      return finalizeSelection(tr, insertedEnd, lastNode, prevSelection, preserveSelection)
    }
  }

  // 2. Inside a non-empty textblock
  if ($ins.parent.isTextblock && $ins.depth >= 1) {
    const parentDepth = $ins.depth - 1
    const container = $ins.node(parentDepth)
    const childIndex = $ins.index(parentDepth)

    // 2a. At start of non-empty textblock -> insert before block boundary (no stray empty paragraph!)
    if ($ins.parentOffset === 0) {
      if (container.canReplace(childIndex, childIndex, fragment)) {
        const beforeBlock = $ins.before()
        tr.insert(beforeBlock, fragment)
        const insertedEnd = beforeBlock + fragment.size
        return finalizeSelection(tr, insertedEnd, lastNode, prevSelection, preserveSelection)
      }
    }

    // 2b. At end of non-empty textblock -> insert after block boundary (no stray empty paragraph!)
    if ($ins.parentOffset === $ins.parent.content.size) {
      if (container.canReplace(childIndex + 1, childIndex + 1, fragment)) {
        const afterBlock = $ins.after()
        tr.insert(afterBlock, fragment)
        const insertedEnd = afterBlock + fragment.size
        return finalizeSelection(tr, insertedEnd, lastNode, prevSelection, preserveSelection)
      }
    }

    // 2c. In the middle of a non-empty textblock -> split once and insert the entire batch atomically!
    if (
      $ins.parentOffset > 0 &&
      $ins.parentOffset < $ins.parent.content.size &&
      canSplit(tr.doc, insertAt)
    ) {
      const probe = tr.doc
      // Verify container can accept the pasted batch between the two split halves
      if (container.canReplace(childIndex + 1, childIndex + 1, fragment)) {
        tr.split(insertAt)
        const betweenPos = insertAt + 1
        const $between = tr.doc.resolve(betweenPos)
        if ($between.parent.canReplace($between.index(), $between.index(), fragment)) {
          tr.insert(betweenPos, fragment)
          const insertedEnd = betweenPos + fragment.size
          return finalizeSelection(tr, insertedEnd, lastNode, prevSelection, preserveSelection)
        }
        // Should not happen when container.canReplace passed; revert is not needed if we check before split
        void probe
      }
    }
  }

  // 3. Already at a block boundary (e.g. GapCursor or direct container drop position)
  if (!$ins.parent.isTextblock && $ins.parent.canReplace($ins.index(), $ins.index(), fragment)) {
    tr.insert(insertAt, fragment)
    const insertedEnd = insertAt + fragment.size
    return finalizeSelection(tr, insertedEnd, lastNode, prevSelection, preserveSelection)
  }

  // 4. Nearest enclosing container fallback (e.g. block not allowed directly inside current container)
  for (let d = $ins.depth; d >= 1; d--) {
    const container = $ins.node(d - 1)
    const childIndex = $ins.index(d - 1)
    const insertBefore = d === $ins.depth && $ins.parentOffset === 0
    const targetIndex = insertBefore ? childIndex : childIndex + 1
    if (container.canReplace(targetIndex, targetIndex, fragment)) {
      const boundaryPos = insertBefore ? $ins.before(d) : $ins.after(d)
      tr.insert(boundaryPos, fragment)
      const insertedEnd = boundaryPos + fragment.size
      return finalizeSelection(tr, insertedEnd, lastNode, prevSelection, preserveSelection)
    }
  }

  // 5. Ultimate fallback
  const beforeSize = tr.doc.content.size
  tr.insert(insertAt, fragment)
  const delta = tr.doc.content.size - beforeSize
  const insertedEnd = Math.min(tr.doc.content.size, insertAt + Math.max(0, delta))
  return finalizeSelection(tr, insertedEnd, lastNode, prevSelection, preserveSelection)
}
