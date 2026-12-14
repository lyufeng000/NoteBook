import { Fragment, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'

/**
 * Insert parsed Markdown block nodes without letting ProseMirror's fitting algorithm split
 * an inline-only `toggleSummary` (which would duplicate the surrounding toggle and its blockId).
 *
 * A block paste inside a toggle title is moved immediately AFTER the owning toggle in its parent
 * container. The toggle (including collapsed/childrenLoaded/childrenCount lazy attributes) is
 * never recreated or split. Regular block containers keep the normal paste behaviour.
 */
export function insertPastedBlockNodes(
  state: EditorState,
  blockNodes: ProseMirrorNode[],
  targetPos?: number
): Transaction {
  const tr = state.tr
  if (blockNodes.length === 0) return tr

  // When pasting a single paragraph into an existing non-empty textblock (including toggleSummary),
  // insert its inline content directly so we never split sentences into 3 paragraphs or eject inline pastes.
  if (
    targetPos === undefined &&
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
    targetPos !== undefined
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

  if (summaryDepth > 1) {
    const toggleDepth = summaryDepth - 1
    const toggleNode = $anchor.node(toggleDepth)
    if (toggleNode.type.name === 'toggleHeading' || toggleNode.type.name === 'toggleBlock') {
      const toggleEnd = $anchor.after(toggleDepth)
      if (targetPos === undefined && !state.selection.empty) tr.deleteSelection()
      // `toggleEnd` is exclusive; mapping with positive bias stays after the (possibly shortened) toggle.
      const insertAt = tr.mapping.map(toggleEnd, 1)
      const $insert = tr.doc.resolve(insertAt)
      const fragment = Fragment.fromArray(blockNodes)
      if ($insert.parent.canReplace($insert.index(), $insert.index(), fragment)) {
        tr.insert(insertAt, fragment)
        const insertedEnd = insertAt + fragment.size
        tr.setSelection(TextSelection.near(tr.doc.resolve(insertedEnd), -1))
        return tr
      }
      // Never fall through to the inline-summary insertion path: it is guaranteed to split the toggle.
      return tr
    }
  }

  if (targetPos === undefined) {
    tr.deleteSelection()
  }
  const insertAt =
    targetPos !== undefined
      ? Math.max(0, Math.min(targetPos, tr.doc.content.size))
      : tr.selection.from
  const $ins = tr.doc.resolve(insertAt)
  // If inside an empty paragraph, replace that paragraph cleanly with the pasted blocks.
  if (targetPos === undefined && $ins.parent.type.name === 'paragraph' && $ins.parent.content.size === 0) {
    tr.replaceWith($ins.before(), $ins.after(), blockNodes)
  } else {
    tr.insert(insertAt, blockNodes)
  }
  return tr
}
