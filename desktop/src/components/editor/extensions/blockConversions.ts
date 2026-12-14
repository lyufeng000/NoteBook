import type { Editor, JSONContent } from '@tiptap/core'
import type { Fragment, Node as ProseMirrorNode } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import type { BlockBgColor } from '@/lib/types'
import { generateShortId } from '@/lib/utils'
import {
  buildToggleNodeJson,
  ensureToggleSummaryDomFocus,
  findToggleNodeById,
  setCollapsibleState,
  toggleLazyRuntimeBridge,
} from './toggleBlocks'
import { codeBlockRuntimeConfig } from './codeBlock'
import { createEmptyParagraphJson } from '../serializer'

export type ConvertibleTarget =
  | { kind: 'paragraph' }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 }
  | { kind: 'toggleHeading'; level: 1 | 2 | 3 | 4 }
  | { kind: 'toggleBlock' }
  | { kind: 'blockquote'; bgColor?: BlockBgColor }
  | { kind: 'callout'; bgColor?: BlockBgColor; icon?: string }
  | { kind: 'bulletList' }
  | { kind: 'orderedList' }
  | { kind: 'codeBlock' }

function extractPrimaryInlineAndExtraChildren(node: ProseMirrorNode): {
  inlineJson: JSONContent[]
  extraChildren: ProseMirrorNode[]
  plainText: string
} {
  const name = node.type.name
  if (name === 'paragraph' || name === 'heading') {
    const json = node.toJSON() as JSONContent
    return {
      inlineJson: json.content ?? [],
      extraChildren: [],
      plainText: node.textContent,
    }
  }
  if (name === 'toggleHeading' || name === 'toggleBlock') {
    const summary = node.childCount > 0 ? node.child(0) : null
    const body = node.childCount > 1 ? node.child(1) : null
    const summaryJson = summary ? (summary.toJSON() as JSONContent) : { content: [] }
    const extras: ProseMirrorNode[] = []
    if (body && node.attrs.childrenLoaded !== false) {
      body.forEach((child) => {
        if (!(body.childCount === 1 && child.type.name === 'paragraph' && child.content.size === 0)) {
          extras.push(child)
        }
      })
    }
    return {
      inlineJson: summaryJson.content ?? [],
      extraChildren: extras,
      plainText: summary ? summary.textContent : '',
    }
  }
  if (name === 'blockquote' || name === 'callout') {
    const first = node.childCount > 0 ? node.child(0) : null
    const extras: ProseMirrorNode[] = []
    if (first && first.type.name === 'paragraph') {
      for (let i = 1; i < node.childCount; i++) {
        extras.push(node.child(i))
      }
      return {
        inlineJson: (first.toJSON() as JSONContent).content ?? [],
        extraChildren: extras,
        plainText: first.textContent,
      }
    }
    for (let i = 0; i < node.childCount; i++) {
      extras.push(node.child(i))
    }
    return { inlineJson: [], extraChildren: extras, plainText: node.textContent }
  }
  if (name === 'codeBlock') {
    const text = node.textContent
    return {
      inlineJson: text ? [{ type: 'text', text }] : [],
      extraChildren: [],
      plainText: text,
    }
  }
  if (name === 'bulletList' || name === 'orderedList') {
    const firstItem = node.childCount > 0 ? node.child(0) : null
    const firstPara = firstItem && firstItem.childCount > 0 ? firstItem.child(0) : null
    return {
      inlineJson: firstPara ? ((firstPara.toJSON() as JSONContent).content ?? []) : [],
      extraChildren: [],
      plainText: node.textContent,
    }
  }
  return { inlineJson: [], extraChildren: [], plainText: node.textContent }
}

/**
 * One-click block conversion at a specific ProseMirror block position.
 * Seamlessly supports H1–H4 <-> H1–H4 ToggleHeading (preserving text & children),
 * Paragraph, Toggle, Quote, Callout, Lists, and Code Block.
 */
export function convertBlockAtPos(editor: Editor, blockPos: number, target: ConvertibleTarget): boolean {
  const { state } = editor
  const node = state.doc.nodeAt(blockPos)
  if (!node) return false

  const isSourceToggle = node.type.name === 'toggleHeading' || node.type.name === 'toggleBlock'
  const isTargetToggle = target.kind === 'toggleHeading' || target.kind === 'toggleBlock'

  // Guard: converting a lazy-unloaded collapsed toggle into a non-collapsible block MUST
  // hydrate its disk children first via `onLoadChildBlocks` so zero nested blocks are lost!
  if (
    isSourceToggle &&
    !isTargetToggle &&
    node.attrs.childrenLoaded === false &&
    Boolean(node.attrs.hasChildren)
  ) {
    const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : ''
    const bridge = toggleLazyRuntimeBridge.current
    if (!blockId || !bridge) {
      return false
    }
    void (async () => {
      const ok = await setCollapsibleState(editor, blockId, false, bridge)
      if (!ok || editor.isDestroyed) return
      const fresh = findToggleNodeById(editor.state.doc, blockId)
      if (!fresh || fresh.node.attrs.childrenLoaded === false) return
      convertBlockAtPos(editor, fresh.pos, target)
    })()
    return true
  }

  const blockId = (typeof node.attrs.blockId === 'string' && node.attrs.blockId) || generateShortId('blk')
  const { inlineJson, extraChildren, plainText } = extractPrimaryInlineAndExtraChildren(node)
  const schema = state.schema

  let replacements: ProseMirrorNode[] = []

  switch (target.kind) {
    case 'paragraph': {
      const p = schema.nodeFromJSON({
        type: 'paragraph',
        attrs: { blockId },
        content: inlineJson,
      })
      replacements = [p, ...extraChildren]
      break
    }

    case 'heading': {
      const h = schema.nodeFromJSON({
        type: 'heading',
        attrs: { blockId, level: target.level },
        content: inlineJson,
      })
      replacements = [h, ...extraChildren]
      break
    }

    case 'toggleHeading': {
      // If already a toggleHeading or toggleBlock, preserve existing body (including lazy state!)
      if (node.type.name === 'toggleHeading' || node.type.name === 'toggleBlock') {
        const summary = node.child(0)
        const body = node.child(1)
        const newSummary = schema.nodes.toggleSummary.create(
          { ...summary.attrs, level: target.level },
          summary.content
        )
        const newToggle = schema.nodes.toggleHeading.create(
          {
            blockId,
            level: target.level,
            collapsed: Boolean(node.attrs.collapsed),
            hasChildren: Boolean(node.attrs.hasChildren),
            childrenLoaded: node.attrs.childrenLoaded !== false,
            childrenCount: Number(node.attrs.childrenCount ?? 0),
          },
          [newSummary, body]
        )
        replacements = [newToggle]
      } else {
        const bodyJson = extraChildren.length > 0 ? extraChildren.map((c) => c.toJSON()) : [createEmptyParagraphJson()]
        const newToggle = schema.nodeFromJSON(
          buildToggleNodeJson({
            isHeading: true,
            level: target.level,
            collapsed: false,
            summaryContent: inlineJson,
            bodyNodes: bodyJson,
            blockId,
          })
        )
        replacements = [newToggle]
      }
      break
    }

    case 'toggleBlock': {
      if (node.type.name === 'toggleHeading' || node.type.name === 'toggleBlock') {
        const summary = node.child(0)
        const body = node.child(1)
        const newSummary = schema.nodes.toggleSummary.create(
          { ...summary.attrs, level: 0 },
          summary.content
        )
        const newToggle = schema.nodes.toggleBlock.create(
          {
            blockId,
            collapsed: Boolean(node.attrs.collapsed),
            hasChildren: Boolean(node.attrs.hasChildren),
            childrenLoaded: node.attrs.childrenLoaded !== false,
            childrenCount: Number(node.attrs.childrenCount ?? 0),
          },
          [newSummary, body]
        )
        replacements = [newToggle]
      } else {
        const bodyJson = extraChildren.length > 0 ? extraChildren.map((c) => c.toJSON()) : [createEmptyParagraphJson()]
        const newToggle = schema.nodeFromJSON(
          buildToggleNodeJson({
            isHeading: false,
            collapsed: false,
            summaryContent: inlineJson,
            bodyNodes: bodyJson,
            blockId,
          })
        )
        replacements = [newToggle]
      }
      break
    }

    case 'blockquote': {
      const innerPara = schema.nodeFromJSON({
        type: 'paragraph',
        attrs: { blockId: generateShortId('blk') },
        content: inlineJson,
      })
      const quote = schema.nodes.blockquote.create(
        { blockId, bgColor: target.bgColor ?? (node.attrs.bgColor as BlockBgColor) ?? 'default' },
        [innerPara, ...extraChildren]
      )
      replacements = [quote]
      break
    }

    case 'callout': {
      const innerPara = schema.nodeFromJSON({
        type: 'paragraph',
        attrs: { blockId: generateShortId('blk') },
        content: inlineJson,
      })
      const callout = schema.nodes.callout.create(
        {
          blockId,
          icon: target.icon ?? (typeof node.attrs.icon === 'string' ? node.attrs.icon : '✦'),
          bgColor: target.bgColor ?? (node.attrs.bgColor as BlockBgColor) ?? 'default',
        },
        [innerPara, ...extraChildren]
      )
      replacements = [callout]
      break
    }

    case 'bulletList':
    case 'orderedList': {
      const list = schema.nodeFromJSON({
        type: target.kind,
        attrs: { blockId },
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                attrs: { blockId: generateShortId('blk') },
                content: inlineJson,
              },
            ],
          },
        ],
      })
      replacements = [list, ...extraChildren]
      break
    }

    case 'codeBlock': {
      const code = schema.nodeFromJSON({
        type: 'codeBlock',
        attrs: {
          blockId,
          language: codeBlockRuntimeConfig.defaultLanguage || 'plaintext',
          showLineNumbers: null,
          wrap: null,
        },
        content: plainText ? [{ type: 'text', text: plainText }] : [],
      })
      replacements = [code, ...extraChildren]
      break
    }
  }

  const tr = state.tr.replaceWith(blockPos, blockPos + node.nodeSize, replacements)
  const firstNode = tr.doc.nodeAt(blockPos) ?? replacements[0]

  if (firstNode) {
    if (target.kind === 'toggleHeading' || target.kind === 'toggleBlock') {
      const located = findToggleNodeById(tr.doc, blockId)
      const togglePos = located?.pos ?? blockPos
      const toggleNode = located?.node ?? firstNode
      const summary = toggleNode.childCount > 0 ? toggleNode.child(0) : null
      const summaryEndPos = Math.min(
        togglePos + 2 + (summary ? summary.content.size : 0),
        tr.doc.content.size
      )
      tr.setSelection(TextSelection.create(tr.doc, summaryEndPos))
    } else if (
      target.kind === 'paragraph' ||
      target.kind === 'heading' ||
      target.kind === 'codeBlock'
    ) {
      const endPos = Math.min(blockPos + 1 + firstNode.content.size, tr.doc.content.size)
      tr.setSelection(TextSelection.create(tr.doc, endPos))
    } else {
      const containerPos = Math.min(blockPos + 1, tr.doc.content.size)
      tr.setSelection(TextSelection.near(tr.doc.resolve(containerPos), 1))
    }
  }

  tr.scrollIntoView()
  editor.view.focus()
  editor.view.dispatch(tr)

  if (target.kind === 'toggleHeading' || target.kind === 'toggleBlock') {
    const docAfterDispatch = editor.state.doc
    const selAfterDispatch =
      editor.state.selection instanceof TextSelection ? editor.state.selection : undefined
    ensureToggleSummaryDomFocus(editor, blockId, docAfterDispatch, selAfterDispatch)
  }
  return true
}

export function setBlockBgColorAtPos(editor: Editor, blockPos: number, bgColor: BlockBgColor): boolean {
  const { state } = editor
  const node = state.doc.nodeAt(blockPos)
  if (!node) return false
  if (
    node.type.name !== 'blockquote' &&
    node.type.name !== 'callout' &&
    node.type.name !== 'codeBlock' &&
    node.type.name !== 'mathBlock'
  ) {
    return false
  }
  const tr = state.tr.setNodeMarkup(blockPos, undefined, { ...node.attrs, bgColor })
  editor.view.dispatch(tr)
  return true
}

export function duplicateBlockAtPos(editor: Editor, blockPos: number): boolean {
  const { state } = editor
  const node = state.doc.nodeAt(blockPos)
  if (!node) return false
  const clonedJson = JSON.parse(JSON.stringify(node.toJSON())) as Record<string, unknown>
  // Clear blockIds recursively so BlockIdExtension assigns fresh unique IDs
  const stripIds = (obj: Record<string, unknown>) => {
    if (obj.attrs && typeof obj.attrs === 'object') {
      ;(obj.attrs as Record<string, unknown>).blockId = generateShortId('blk')
    }
    if (Array.isArray(obj.content)) {
      for (const child of obj.content) {
        if (child && typeof child === 'object') stripIds(child as Record<string, unknown>)
      }
    }
  }
  stripIds(clonedJson)
  const cloned = state.schema.nodeFromJSON(clonedJson)
  const insertAt = blockPos + node.nodeSize
  const tr = state.tr.insert(insertAt, cloned)
  editor.view.dispatch(tr)
  return true
}

export function deleteBlockAtPos(editor: Editor, blockPos: number): boolean {
  const { state } = editor
  const node = state.doc.nodeAt(blockPos)
  if (!node) return false
  const tr = state.tr.delete(blockPos, blockPos + node.nodeSize)
  if (tr.doc.childCount === 0) {
    tr.insert(0, state.schema.nodeFromJSON(createEmptyParagraphJson()))
  }
  editor.view.dispatch(tr)
  return true
}

export function moveBlockSibling(editor: Editor, blockPos: number, direction: 'up' | 'down'): boolean {
  const { state } = editor
  const node = state.doc.nodeAt(blockPos)
  if (!node) return false
  const $pos = state.doc.resolve(blockPos)
  const parent = $pos.parent
  const index = $pos.index()

  if (direction === 'up' && index === 0) return false
  if (direction === 'down' && index >= parent.childCount - 1) return false

  const targetIndex = direction === 'up' ? index - 1 : index + 1
  const sibling = parent.child(targetIndex)

  const tr = state.tr
  if (direction === 'up') {
    const siblingPos = blockPos - sibling.nodeSize
    tr.delete(blockPos, blockPos + node.nodeSize)
    tr.insert(siblingPos, node)
    tr.setSelection(TextSelection.near(tr.doc.resolve(siblingPos + 1), 1))
  } else {
    const afterSibling = blockPos + node.nodeSize + sibling.nodeSize
    tr.insert(afterSibling, node)
    tr.delete(blockPos, blockPos + node.nodeSize)
    const nextPos = blockPos + sibling.nodeSize
    tr.setSelection(TextSelection.near(tr.doc.resolve(nextPos + 1), 1))
  }

  editor.view.dispatch(tr)
  return true
}

/**
 * Find the enclosing top-level or container-direct block position for the current selection.
 */
export function getActiveBlockPosition(editor: Editor): { pos: number; node: ProseMirrorNode } | null {
  const { $from } = editor.state.selection
  for (let d = $from.depth; d >= 1; d--) {
    const n = $from.node(d)
    if (typeof n.attrs?.blockId === 'string' && n.type.name !== 'paragraph') {
      // If inside a toggleSummary, prefer the outer toggleHeading/toggleBlock
      return { pos: $from.before(d), node: n }
    }
    if (d === 1 || $from.node(d - 1).type.name === 'toggleBody' || $from.node(d - 1).type.name === 'callout') {
      return { pos: $from.before(d), node: n }
    }
  }
  return null
}

/**
 * Move a block node from `fromPos` to `targetPos` (supports reordering AND dropping inside
 * expanded `toggleBody` / `callout` containers!).
 */
export function moveBlockToPos(editor: Editor, fromPos: number, targetPos: number): boolean {
  const { state } = editor
  const node = state.doc.nodeAt(fromPos)
  if (!node) return false

  const fromEnd = fromPos + node.nodeSize
  // Do not drop a container block inside itself
  if (targetPos >= fromPos && targetPos <= fromEnd) return false

  const tr = state.tr
  // Check target parent accepts block content
  const $target = state.doc.resolve(targetPos)
  const targetParent = $target.parent
  const frag: Fragment = state.schema.nodes.doc.create(null, node).content
  if (!targetParent.canReplaceWith($target.index(), $target.index(), node.type)) {
    return false
  }

  if (targetPos > fromPos) {
    tr.insert(targetPos, frag)
    tr.delete(fromPos, fromEnd)
  } else {
    tr.delete(fromPos, fromEnd)
    tr.insert(targetPos, frag)
  }

  editor.view.dispatch(tr)
  return true
}
