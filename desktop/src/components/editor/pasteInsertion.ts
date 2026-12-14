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
  blockNodes: ProseMirrorNode[]
): Transaction {
  let tr = state.tr
  if (blockNodes.length === 0) return tr

  const { $from } = state.selection
  let summaryDepth = -1
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name === 'toggleSummary') {
      summaryDepth = d
      break
    }
  }

  if (summaryDepth > 1) {
    const toggleDepth = summaryDepth - 1
    const toggleNode = $from.node(toggleDepth)
    if (toggleNode.type.name === 'toggleHeading' || toggleNode.type.name === 'toggleBlock') {
      const toggleEnd = $from.after(toggleDepth)
      if (!state.selection.empty) tr.deleteSelection()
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

  tr.deleteSelection()
  const insertAt = tr.selection.from
  const $ins = tr.doc.resolve(insertAt)
  // If inside an empty paragraph, replace that paragraph cleanly with the pasted blocks.
  if ($ins.parent.type.name === 'paragraph' && $ins.parent.content.size === 0) {
    tr.replaceWith($ins.before(), $ins.after(), blockNodes)
  } else {
    tr.insert(insertAt, blockNodes)
  }
  return tr
}
