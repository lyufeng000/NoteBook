import { InputRule, Node, mergeAttributes, type Editor, type JSONContent } from '@tiptap/core'
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { NodeView } from '@tiptap/pm/view'
import { ChevronRight, Loader2 } from 'lucide-react'
import type { Block } from '@/lib/types'
import { generateShortId } from '@/lib/utils'
import { useEditorContext, type EditorContextValue } from '../EditorContext'
import { blocksToTipTapNodes, clampHeadingLevel, createEmptyParagraphJson } from '../serializer'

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

function findParentToggleFromSummary(doc: ProseMirrorNode, summaryPos: number): {
  parentPos: number
  parentNode: ProseMirrorNode
} | null {
  const $pos = doc.resolve(summaryPos)
  for (let d = $pos.depth; d >= 0; d--) {
    const n = $pos.node(d)
    if (n.type.name === 'toggleHeading' || n.type.name === 'toggleBlock') {
      return { parentPos: d === 0 ? 0 : $pos.before(d), parentNode: n }
    }
  }
  return null
}

/**
 * Toggle expand/collapse on a collapsible block (`toggleHeading` or `toggleBlock`).
 * Handles lazy-loading child blocks via `onLoadChildBlocks` when `childrenLoaded === false`.
 */
export async function setCollapsibleState(
  editor: Editor,
  blockId: string,
  nextCollapsed: boolean,
  ctx: Pick<EditorContextValue, 'onLoadChildBlocks' | 'setBlockLoading' | 'onToggleFoldPersist' | 'onNotify'>
): Promise<boolean> {
  const target = findBlockNodePos(editor.state.doc, blockId)
  if (!target) return false
  const { pos, node } = target
  if (node.type.name !== 'toggleHeading' && node.type.name !== 'toggleBlock') return false

  const currentlyCollapsed = Boolean(node.attrs.collapsed)
  const childrenLoaded = node.attrs.childrenLoaded !== false

  // Collapsing: update parent & body attrs atomically (ToggleBody NodeView unmounts DOM!)
  if (nextCollapsed) {
    if (currentlyCollapsed) return true
    const summarySize = node.child(0).nodeSize
    const bodyPos = pos + 1 + summarySize
    const bodyNode = node.child(1)
    const tr = editor.state.tr
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, collapsed: true })
    tr.setNodeMarkup(bodyPos, undefined, { ...bodyNode.attrs, collapsed: true })
    // Move cursor out if selection was inside the body being collapsed
    const { from } = editor.state.selection
    if (from > bodyPos && from < pos + node.nodeSize) {
      tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1 + summarySize - 1), -1))
    }
    tr.setMeta('nbToggleOperation', true)
    editor.view.dispatch(tr)
    ctx.onToggleFoldPersist()
    return true
  }

  // Expanding: if children have not been loaded from SQLite yet, fetch lazily first
  if (!childrenLoaded) {
    ctx.setBlockLoading(blockId, true)
    try {
      const loadedBlocks: Block[] = await ctx.onLoadChildBlocks(blockId)
      // Re-resolve position in case doc changed while awaiting
      const fresh = findBlockNodePos(editor.state.doc, blockId)
      if (!fresh) return false
      const freshNode = fresh.node
      const freshPos = fresh.pos
      const summaryNode = freshNode.child(0)
      const bodyNode = freshNode.child(1)
      const bodyPos = freshPos + 1 + summaryNode.nodeSize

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
      const newParent = freshNode.type.create(
        {
          ...freshNode.attrs,
          collapsed: false,
          childrenLoaded: true,
          hasChildren: loadedBlocks.length > 0,
          childrenCount: loadedBlocks.length,
        },
        [summaryNode, newBody]
      )

      const tr = editor.state.tr.replaceWith(freshPos, freshPos + freshNode.nodeSize, newParent)
      tr.setMeta('addToHistory', false)
      tr.setMeta('nbToggleOperation', true)
      editor.view.dispatch(tr)
      ctx.onToggleFoldPersist()
      return true
    } catch (err) {
      ctx.onNotify?.(`加载折叠子块失败：${err instanceof Error ? err.message : String(err)}`, 'error')
      return false
    } finally {
      ctx.setBlockLoading(blockId, false)
    }
  }

  // Already loaded: simply expand (ensure at least one empty paragraph inside body so user can type)
  if (!currentlyCollapsed) return true
  const summaryNode = node.child(0)
  const bodyNode = node.child(1)
  const bodyPos = pos + 1 + summaryNode.nodeSize
  const tr = editor.state.tr
  tr.setNodeMarkup(pos, undefined, { ...node.attrs, collapsed: false })
  tr.setNodeMarkup(bodyPos, undefined, { ...bodyNode.attrs, collapsed: false })
  if (bodyNode.childCount === 0) {
    const emptyP = editor.schema.nodeFromJSON(createEmptyParagraphJson())
    tr.insert(bodyPos + 1, emptyP)
  }
  tr.setMeta('nbToggleOperation', true)
  editor.view.dispatch(tr)
  ctx.onToggleFoldPersist()
  return true
}

/**
 * Expand all collapsed ancestor toggles leading to `blockId` (supports both in-memory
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
      if ((anc.type.name === 'toggleHeading' || anc.type.name === 'toggleBlock') && anc.attrs.collapsed) {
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
        const sSize = hit.node.child(0).nodeSize
        const bPos = hit.pos + 1 + sSize
        tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, collapsed: false })
        tr.setNodeMarkup(bPos, undefined, { ...hit.node.child(1).attrs, collapsed: false })
      }
      tr.setMeta('nbToggleOperation', true)
      editor.view.dispatch(tr)
    }
    return true
  }

  if (expandLoadedAncestors(blockId)) {
    return true
  }

  // 3. Fallback BFS across lazy-unloaded collapsed toggles when ancestor chain wasn't provided
  const visited = new Set<string>()
  for (let pass = 0; pass < 8; pass++) {
    const unloadedIds: string[] = []
    editor.state.doc.descendants((node) => {
      if (
        (node.type.name === 'toggleHeading' || node.type.name === 'toggleBlock') &&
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
  // Loop until no collapsed or unloaded toggles remain (handles multi-level nested lazy loads)
  for (let depth = 0; depth < 12; depth++) {
    const collapsedIds: string[] = []
    editor.state.doc.descendants((node) => {
      if (
        (node.type.name === 'toggleHeading' || node.type.name === 'toggleBlock') &&
        (node.attrs.collapsed || node.attrs.childrenLoaded === false) &&
        typeof node.attrs.blockId === 'string'
      ) {
        collapsedIds.push(node.attrs.blockId)
      }
      return true
    })
    if (collapsedIds.length === 0) break
    for (const id of collapsedIds) {
      await setCollapsibleState(editor, id, false, ctx)
    }
  }
}

export function collapseAllCollapsibles(editor: Editor, onPersist?: () => void): void {
  const tr = editor.state.tr
  let changed = false
  const updates: Array<{ pos: number; bodyPos: number }> = []

  editor.state.doc.descendants((node, pos) => {
    if ((node.type.name === 'toggleHeading' || node.type.name === 'toggleBlock') && !node.attrs.collapsed) {
      const sSize = node.child(0).nodeSize
      updates.push({ pos, bodyPos: pos + 1 + sSize })
    }
    return true
  })

  // Apply in reverse document order so positions remain valid
  for (let i = updates.length - 1; i >= 0; i--) {
    const { pos, bodyPos } = updates[i]
    const pNode = tr.doc.nodeAt(pos)
    const bNode = tr.doc.nodeAt(bodyPos)
    if (pNode && bNode) {
      tr.setNodeMarkup(pos, undefined, { ...pNode.attrs, collapsed: true })
      tr.setNodeMarkup(bodyPos, undefined, { ...bNode.attrs, collapsed: true })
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
  const pos = typeof getPos === 'function' ? getPos() : null
  const parentInfo = pos !== null ? findParentToggleFromSummary(editor.state.doc, pos) : null
  const parentNode = parentInfo?.parentNode ?? null
  const blockId = typeof parentNode?.attrs.blockId === 'string' ? parentNode.attrs.blockId : ''
  const collapsed = Boolean(node.attrs.collapsed)
  const childrenLoaded = node.attrs.childrenLoaded !== false
  const hiddenCount = Number(node.attrs.hiddenCount ?? 0)
  const isLoading = blockId ? ctx.loadingBlockIds.has(blockId) : false

  const level = Number(node.attrs.level ?? 0)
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
      className={`nb-toggle-summary-row ${level > 0 ? `nb-toggle-level-${level}` : 'nb-toggle-plain'}`}
    >
      <button
        type="button"
        contentEditable={false}
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleToggle}
        aria-expanded={!collapsed}
        aria-label={collapsed ? '展开折叠块' : '收起折叠块'}
        className={`nb-toggle-chevron nb-glass-micro ${collapsed ? '' : 'is-open'}`}
      >
        {isLoading ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-500" />
        ) : (
          <ChevronRight className="h-4 w-4 transition-transform duration-150" />
        )}
      </button>

      <div className="min-w-0 flex-1">
        <NodeViewContent
          as={HeadingTag}
          className={
            level > 0 ? `nb-toggle-heading-text nb-h${level}` : 'nb-toggle-plain-text'
          }
        />
      </div>

      {collapsed && (hiddenCount > 0 || !childrenLoaded) && (
        <button
          type="button"
          contentEditable={false}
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
    return [{ tag: 'summary[data-type="toggle-summary"]' }]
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
        if (!selection.empty) return false
        const $from = selection.$from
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
        const trailingSlice = atEnd ? null : state.doc.slice($from.pos, summaryEndPos)

        const tr = state.tr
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
          // Insert/focus first paragraph INSIDE expanded toggleBody
          const mappedParentPos = tr.mapping.map(parentPos)
          const mappedParent = tr.doc.nodeAt(mappedParentPos)
          if (!mappedParent) return false
          const bodyStart = mappedParentPos + 1 + mappedParent.child(0).nodeSize + 1
          tr.insert(bodyStart, newPara)
          tr.setSelection(TextSelection.near(tr.doc.resolve(bodyStart + 1), 1))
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

        // Skip collapsed toggleBody cleanly to next sibling block
        const afterPos = $from.after(parentDepth)
        if (afterPos < state.doc.content.size) {
          const nextSel = TextSelection.near(state.doc.resolve(afterPos), 1)
          editor.view.dispatch(state.tr.setSelection(nextSel))
          return true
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
          if ($from.parent.type.name !== 'paragraph') return
          const level = clampHeadingLevel(match[1].length)
          const blockPos = $from.before()
          const blockEnd = $from.after()
          const node = state.schema.nodeFromJSON(
            buildToggleNodeJson({ isHeading: true, level, collapsed: false })
          )
          state.tr.replaceWith(blockPos, blockEnd, node)
          state.tr.setSelection(TextSelection.near(state.tr.doc.resolve(blockPos + 2), 1))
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

          // Prevent cursor from ever getting trapped inside a collapsed toggleBody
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
          if ($from.parent.type.name !== 'paragraph') return
          const blockPos = $from.before()
          const blockEnd = $from.after()
          const node = state.schema.nodeFromJSON(
            buildToggleNodeJson({ isHeading: false, collapsed: false })
          )
          state.tr.replaceWith(blockPos, blockEnd, node)
          state.tr.setSelection(TextSelection.near(state.tr.doc.resolve(blockPos + 2), 1))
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
          hiddenCount: options.bodyNodes?.length ?? 0,
        },
        content: options.summaryContent ?? [],
      },
      {
        type: 'toggleBody',
        attrs: { collapsed },
        content:
          options.bodyNodes && options.bodyNodes.length > 0
            ? options.bodyNodes
            : collapsed
              ? []
              : [createEmptyParagraphJson()],
      },
    ],
  }
}
