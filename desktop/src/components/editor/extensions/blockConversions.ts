import type { Editor, JSONContent } from '@tiptap/core'
import { Fragment, type Node as ProseMirrorNode, type Schema } from '@tiptap/pm/model'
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

const LIST_NODE_NAMES = new Set(['bulletList', 'orderedList'])

/**
 * Only these blocks have a lossless conversion path. Everything else (atomic or complex
 * blocks such as mathBlock, imageBlock, htmlEmbed, subpageLink, tocBlock, table,
 * horizontalRule, and unknown future node types) is rejected before any transaction is built.
 */
const SUPPORTED_SOURCE_NODE_NAMES = new Set([
  'paragraph',
  'heading',
  'toggleHeading',
  'toggleBlock',
  'blockquote',
  'callout',
  'codeBlock',
  'bulletList',
  'orderedList',
])

const ALL_CONVERTIBLE_TARGETS: ReadonlyArray<ConvertibleTarget> = [
  { kind: 'paragraph' },
  { kind: 'heading', level: 1 },
  { kind: 'heading', level: 2 },
  { kind: 'heading', level: 3 },
  { kind: 'heading', level: 4 },
  { kind: 'toggleHeading', level: 1 },
  { kind: 'toggleHeading', level: 2 },
  { kind: 'toggleHeading', level: 3 },
  { kind: 'toggleHeading', level: 4 },
  { kind: 'toggleBlock' },
  { kind: 'blockquote' },
  { kind: 'callout' },
  { kind: 'bulletList' },
  { kind: 'orderedList' },
  { kind: 'codeBlock' },
]

/**
 * Pure capability check used by menus before rendering a conversion action.
 * Returns false for every target when the source block is atomic/complex or unknown.
 */
export function canConvertBlock(
  node: ProseMirrorNode | null | undefined,
  target: ConvertibleTarget
): boolean {
  if (!node || !target) return false
  if (!SUPPORTED_SOURCE_NODE_NAMES.has(node.type.name)) return false
  switch (target.kind) {
    case 'paragraph':
    case 'toggleBlock':
    case 'blockquote':
    case 'callout':
    case 'bulletList':
    case 'orderedList':
    case 'codeBlock':
      return true
    case 'heading':
    case 'toggleHeading':
      return target.level === 1 || target.level === 2 || target.level === 3 || target.level === 4
    default:
      return false
  }
}

/** All conversion targets that are safe for the given source node. */
export function getConvertibleTargets(
  node: ProseMirrorNode | null | undefined
): ConvertibleTarget[] {
  if (!node) return []
  return ALL_CONVERTIBLE_TARGETS.filter((target) => canConvertBlock(node, target)).map((target) => ({ ...target }))
}

interface BlockIdAllocator {
  used: Set<string>
  fresh: () => string
}

function hasBlockIdAttribute(node: ProseMirrorNode): boolean {
  return Boolean(node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, 'blockId'))
}

function createBlockIdAllocator(
  doc: ProseMirrorNode,
  excludedFrom: number,
  excludedTo: number
): BlockIdAllocator {
  const used = new Set<string>()
  doc.descendants((node, pos) => {
    if (pos >= excludedFrom && pos < excludedTo) return false
    if (hasBlockIdAttribute(node)) {
      const id = node.attrs.blockId
      if (typeof id === 'string' && id) used.add(id)
    }
    return true
  })
  const allocator: BlockIdAllocator = {
    used,
    fresh: () => {
      let id = generateShortId('blk')
      while (used.has(id)) id = generateShortId('blk')
      used.add(id)
      return id
    },
  }
  return allocator
}

/**
 * Canonicalize every blockId inside a node that is about to be kept or moved.
 * The first occurrence keeps its id; missing or duplicate ids get a fresh unique one.
 */
function adoptNodeWithUniqueIds(node: ProseMirrorNode, allocator: BlockIdAllocator): ProseMirrorNode {
  let attrs = node.attrs
  let attrsChanged = false
  if (hasBlockIdAttribute(node)) {
    const current = typeof attrs.blockId === 'string' ? attrs.blockId : ''
    let next = current
    if (!current || allocator.used.has(current)) {
      next = allocator.fresh()
    } else {
      allocator.used.add(current)
    }
    if (next !== attrs.blockId) {
      attrs = { ...attrs, blockId: next }
      attrsChanged = true
    }
  }
  let contentChanged = false
  let nextChildren: ProseMirrorNode[] | null = null
  if (node.childCount > 0) {
    const children: ProseMirrorNode[] = []
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i)
      const adopted = adoptNodeWithUniqueIds(child, allocator)
      if (adopted !== child) contentChanged = true
      children.push(adopted)
    }
    if (contentChanged) nextChildren = children
  }
  if (!attrsChanged && !contentChanged) return node
  return node.type.create(attrs, nextChildren ?? node.content, node.marks)
}

function inlineContentToPlainText(content: Fragment): string {
  let text = ''
  content.forEach((child) => {
    if (child.isText) {
      text += child.text ?? ''
      return
    }
    if (child.type.name === 'hardBreak') {
      text += '\n'
      return
    }
    if (child.type.name === 'inlineMath') {
      text += typeof child.attrs.latex === 'string' ? child.attrs.latex : ''
      return
    }
    if (child.childCount > 0) {
      text += inlineContentToPlainText(child.content)
      return
    }
    text += child.textContent
  })
  return text
}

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
      plainText: inlineContentToPlainText(node.content),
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
      plainText: summary ? inlineContentToPlainText(summary.content) : '',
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
        plainText: inlineContentToPlainText(first.content),
      }
    }
    for (let i = 0; i < node.childCount; i++) {
      extras.push(node.child(i))
    }
    // No leading paragraph was lifted into the primary slot, so the plain-text target
    // must stay empty here; all of the text lives in the preserved child blocks.
    return { inlineJson: [], extraChildren: extras, plainText: '' }
  }
  if (name === 'codeBlock') {
    const text = node.textContent
    return {
      inlineJson: text ? [{ type: 'text', text }] : [],
      extraChildren: [],
      plainText: text,
    }
  }
  return { inlineJson: [], extraChildren: [], plainText: '' }
}

/**
 * Flatten nested lists recursively in document order. Nested list containers disappear,
 * every non-list child (paragraphs, code blocks, callouts, atom blocks, ...) is emitted.
 * Non-list sub-blocks are later preserved as-is; paragraph leaves are converted to the target.
 */
function collectListLeaves(listNode: ProseMirrorNode, leaves: ProseMirrorNode[]): void {
  for (let i = 0; i < listNode.childCount; i++) {
    const child = listNode.child(i)
    if (child.type.name === 'listItem') {
      for (let j = 0; j < child.childCount; j++) {
        const grandChild = child.child(j)
        if (LIST_NODE_NAMES.has(grandChild.type.name)) {
          collectListLeaves(grandChild, leaves)
        } else {
          leaves.push(grandChild)
        }
      }
    } else if (LIST_NODE_NAMES.has(child.type.name)) {
      collectListLeaves(child, leaves)
    } else {
      leaves.push(child)
    }
  }
}

function convertListBlock(
  schema: Schema,
  source: ProseMirrorNode,
  target: ConvertibleTarget,
  allocator: BlockIdAllocator,
  sourceBlockId: string
): ProseMirrorNode[] {
  // Switching list style keeps every listItem, nested list and non-list sub-block intact.
  if (target.kind === 'bulletList' || target.kind === 'orderedList') {
    const listType = schema.nodes[target.kind]
    if (!listType) return []
    return [listType.create({ ...source.attrs, blockId: sourceBlockId }, source.content)]
  }

  // A toggle can hold the complete original list as its body without flattening any level.
  if (target.kind === 'toggleHeading' || target.kind === 'toggleBlock') {
    const innerListType = schema.nodes[source.type.name]
    const toggleType = schema.nodes[target.kind]
    if (!innerListType || !toggleType) return []
    const isHeading = target.kind === 'toggleHeading'
    const level = isHeading ? target.level : 0
    const innerList = innerListType.create(
      { ...source.attrs, blockId: allocator.fresh() },
      source.content
    )
    const summary = schema.nodes.toggleSummary.create({
      level,
      collapsed: false,
      childrenLoaded: true,
      hiddenCount: 1,
    })
    const body = schema.nodes.toggleBody.create({ collapsed: false }, [innerList])
    const toggleAttrs: Record<string, unknown> = {
      blockId: sourceBlockId,
      collapsed: false,
      hasChildren: true,
      childrenLoaded: true,
      childrenCount: 1,
    }
    if (isHeading) toggleAttrs.level = target.level
    return [toggleType.create(toggleAttrs, [summary, body])]
  }

  const leaves: ProseMirrorNode[] = []
  collectListLeaves(source, leaves)
  if (leaves.length === 0) return []

  const replacements: ProseMirrorNode[] = []
  let sourceIdAvailable = true
  const takeRootId = (): string => {
    if (sourceIdAvailable) {
      sourceIdAvailable = false
      return sourceBlockId
    }
    return allocator.fresh()
  }

  for (const leaf of leaves) {
    if (leaf.type.name !== 'paragraph') {
      // Headings, code blocks, quote/callout/toggle containers and atomic sub-blocks
      // are already carried by their original node, including any nested content.
      replacements.push(leaf)
      continue
    }
    switch (target.kind) {
      case 'paragraph': {
        replacements.push(schema.nodes.paragraph.create({ blockId: takeRootId() }, leaf.content))
        break
      }
      case 'heading': {
        replacements.push(
          schema.nodes.heading.create({ blockId: takeRootId(), level: target.level }, leaf.content)
        )
        break
      }
      case 'codeBlock': {
        const text = inlineContentToPlainText(leaf.content)
        replacements.push(
          schema.nodes.codeBlock.create(
            {
              blockId: takeRootId(),
              language: codeBlockRuntimeConfig.defaultLanguage || 'plaintext',
              showLineNumbers: null,
              wrap: null,
            },
            text ? schema.text(text) : undefined
          )
        )
        break
      }
      case 'blockquote': {
        const outerId = takeRootId()
        const innerParagraph = schema.nodes.paragraph.create({ blockId: allocator.fresh() }, leaf.content)
        replacements.push(
          schema.nodes.blockquote.create(
            {
              blockId: outerId,
              bgColor: target.bgColor ?? (source.attrs.bgColor as BlockBgColor | undefined) ?? 'default',
            },
            [innerParagraph]
          )
        )
        break
      }
      case 'callout': {
        const outerId = takeRootId()
        const innerParagraph = schema.nodes.paragraph.create({ blockId: allocator.fresh() }, leaf.content)
        replacements.push(
          schema.nodes.callout.create(
            {
              blockId: outerId,
              icon:
                target.icon ??
                (typeof source.attrs.icon === 'string' ? source.attrs.icon : undefined) ??
                '✦',
              bgColor: target.bgColor ?? (source.attrs.bgColor as BlockBgColor | undefined) ?? 'default',
            },
            [innerParagraph]
          )
        )
        break
      }
      default:
        return []
    }
  }
  return replacements
}

function convertNonListBlock(
  schema: Schema,
  source: ProseMirrorNode,
  target: ConvertibleTarget,
  allocator: BlockIdAllocator,
  sourceBlockId: string
): ProseMirrorNode[] {
  const { inlineJson, extraChildren, plainText } = extractPrimaryInlineAndExtraChildren(source)

  switch (target.kind) {
    case 'paragraph': {
      const p = schema.nodeFromJSON({
        type: 'paragraph',
        attrs: { blockId: sourceBlockId },
        content: inlineJson,
      })
      return [p, ...extraChildren]
    }

    case 'heading': {
      const h = schema.nodeFromJSON({
        type: 'heading',
        attrs: { blockId: sourceBlockId, level: target.level },
        content: inlineJson,
      })
      return [h, ...extraChildren]
    }

    case 'toggleHeading':
    case 'toggleBlock': {
      const isHeading = target.kind === 'toggleHeading'
      const level = isHeading ? target.level : 0
      // Existing toggles keep their body node untouched (including lazy-loading state).
      if (source.type.name === 'toggleHeading' || source.type.name === 'toggleBlock') {
        const summary = source.child(0)
        const body = source.child(1)
        const newSummary = schema.nodes.toggleSummary.create(
          { ...summary.attrs, level },
          summary.content
        )
        const toggleAttrs: Record<string, unknown> = {
          blockId: sourceBlockId,
          collapsed: Boolean(source.attrs.collapsed),
          hasChildren: Boolean(source.attrs.hasChildren),
          childrenLoaded: source.attrs.childrenLoaded !== false,
          childrenCount: Number(source.attrs.childrenCount ?? 0),
        }
        if (isHeading) toggleAttrs.level = target.level
        const newToggle = isHeading
          ? schema.nodes.toggleHeading.create(toggleAttrs, [newSummary, body])
          : schema.nodes.toggleBlock.create(toggleAttrs, [newSummary, body])
        return [newToggle]
      }
      const bodyJson =
        extraChildren.length > 0
          ? extraChildren.map((child) => child.toJSON())
          : [createEmptyParagraphJson(allocator.fresh())]
      const newToggle = schema.nodeFromJSON(
        buildToggleNodeJson({
          isHeading,
          level: isHeading ? target.level : undefined,
          collapsed: false,
          summaryContent: inlineJson,
          bodyNodes: bodyJson,
          blockId: sourceBlockId,
        })
      )
      return [newToggle]
    }

    case 'blockquote': {
      const innerPara = schema.nodeFromJSON({
        type: 'paragraph',
        attrs: { blockId: allocator.fresh() },
        content: inlineJson,
      })
      const quote = schema.nodes.blockquote.create(
        {
          blockId: sourceBlockId,
          bgColor: target.bgColor ?? (source.attrs.bgColor as BlockBgColor | undefined) ?? 'default',
        },
        [innerPara, ...extraChildren]
      )
      return [quote]
    }

    case 'callout': {
      const innerPara = schema.nodeFromJSON({
        type: 'paragraph',
        attrs: { blockId: allocator.fresh() },
        content: inlineJson,
      })
      const callout = schema.nodes.callout.create(
        {
          blockId: sourceBlockId,
          icon:
            target.icon ??
            (typeof source.attrs.icon === 'string' ? source.attrs.icon : undefined) ??
            '✦',
          bgColor: target.bgColor ?? (source.attrs.bgColor as BlockBgColor | undefined) ?? 'default',
        },
        [innerPara, ...extraChildren]
      )
      return [callout]
    }

    case 'bulletList':
    case 'orderedList': {
      const innerPara = schema.nodeFromJSON({
        type: 'paragraph',
        attrs: { blockId: allocator.fresh() },
        content: inlineJson,
      })
      const list = schema.nodes[target.kind].create({ blockId: sourceBlockId }, [innerPara])
      return [list, ...extraChildren]
    }

    case 'codeBlock': {
      const code = schema.nodeFromJSON({
        type: 'codeBlock',
        attrs: {
          blockId: sourceBlockId,
          language: codeBlockRuntimeConfig.defaultLanguage || 'plaintext',
          showLineNumbers: null,
          wrap: null,
        },
        content: plainText ? [{ type: 'text', text: plainText }] : [],
      })
      return [code, ...extraChildren]
    }
  }

  return []
}

/**
 * One-click block conversion at a specific ProseMirror block position.
 * Text blocks and containers keep all inline marks and child blocks.
 * Lists expand recursively to multiple target blocks, while list-to-list and list-to-toggle
 * retain their complete nested structure. Atomic/complex blocks are never modified.
 */
export function convertBlockAtPos(editor: Editor, blockPos: number, target: ConvertibleTarget): boolean {
  const { state } = editor
  if (!Number.isInteger(blockPos) || blockPos < 0 || blockPos >= state.doc.content.size) return false
  const node = state.doc.nodeAt(blockPos)
  if (!node || !canConvertBlock(node, target)) return false

  const isSourceToggle = node.type.name === 'toggleHeading' || node.type.name === 'toggleBlock'
  const isTargetToggle = target.kind === 'toggleHeading' || target.kind === 'toggleBlock'

  // Guard: converting a lazy-unloaded collapsed toggle into a non-collapsible block MUST
  // hydrate its disk children first via onLoadChildBlocks so zero nested blocks are lost!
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

  const schema = state.schema
  let replacements: ProseMirrorNode[] = []
  let sourceBlockId = ''

  try {
    const allocator = createBlockIdAllocator(state.doc, blockPos, blockPos + node.nodeSize)
    const source = adoptNodeWithUniqueIds(node, allocator)
    sourceBlockId =
      typeof source.attrs.blockId === 'string' && source.attrs.blockId
        ? source.attrs.blockId
        : allocator.fresh()
    replacements = LIST_NODE_NAMES.has(source.type.name)
      ? convertListBlock(schema, source, target, allocator, sourceBlockId)
      : convertNonListBlock(schema, source, target, allocator, sourceBlockId)
  } catch {
    return false
  }

  if (replacements.length === 0) return false

  try {
    const $pos = state.doc.resolve(blockPos)
    if ($pos.nodeAfter !== node) return false
    if (!$pos.parent.canReplace($pos.index(), $pos.index() + 1, Fragment.fromArray(replacements))) {
      return false
    }
  } catch {
    return false
  }

  const tr = state.tr.replaceWith(blockPos, blockPos + node.nodeSize, replacements)
  const firstNode = tr.doc.nodeAt(blockPos) ?? replacements[0]

  if (firstNode) {
    if (target.kind === 'toggleHeading' || target.kind === 'toggleBlock') {
      const located = findToggleNodeById(tr.doc, sourceBlockId)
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
    ensureToggleSummaryDomFocus(editor, sourceBlockId, docAfterDispatch, selAfterDispatch)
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
