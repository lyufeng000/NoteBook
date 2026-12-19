import type { JSONContent } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { Block, BlockBgColor, BlockProps, BlockType, HtmlEmbedProps, TocItem } from '@/lib/types'
import { NAMED_BLOCK_BG_COLORS, normalizeHexColor } from '@/lib/colors'
import { generateShortId } from '@/lib/utils'

const INLINE_NODE_TYPES = new Set(['text', 'inlineMath', 'hardBreak'])

export function clampHeadingLevel(level: unknown): 1 | 2 | 3 | 4 {
  const n = Number(level)
  if (n === 1 || n === 2 || n === 3 || n === 4) return n
  if (n > 4) return 4
  return 1
}

export function normalizeBgColor(color: unknown): BlockBgColor {
  if (typeof color === 'string') {
    const trimmed = color.trim()
    if ((NAMED_BLOCK_BG_COLORS as ReadonlyArray<string>).includes(trimmed)) {
      return trimmed as BlockBgColor
    }
    const hex = normalizeHexColor(trimmed)
    if (hex) {
      return hex as BlockBgColor
    }
  }
  return 'default'
}

export function createDefaultHtmlEmbedProps(partial?: Partial<HtmlEmbedProps>): HtmlEmbedProps {
  return {
    html: partial?.html ?? '',
    title: partial?.title ?? '交互 HTML 组件',
    width_mode: partial?.width_mode ?? 'content_pct',
    width_pct: partial?.width_pct ?? 100,
    width_px: partial?.width_px,
    height_mode: partial?.height_mode ?? 'aspect_ratio',
    aspect_ratio: partial?.aspect_ratio ?? '16:9',
    viewport_height_pct: partial?.viewport_height_pct ?? 65,
    height_px: partial?.height_px,
    lock_fixed_px: partial?.lock_fixed_px ?? false,
    view_mode: partial?.view_mode ?? 'preview',
    allow_external_cdn: partial?.allow_external_cdn ?? false,
  }
}

export function createEmptyParagraphJson(blockId?: string): JSONContent {
  return {
    type: 'paragraph',
    attrs: { blockId: blockId ?? generateShortId('blk') },
    content: [],
  }
}

function isInlineContentArray(content: unknown): content is JSONContent[] {
  if (!Array.isArray(content) || content.length === 0) return false
  const first = content[0] as Record<string, unknown> | null
  return Boolean(first && typeof first === 'object' && typeof first.type === 'string' && INLINE_NODE_TYPES.has(first.type))
}

function sanitizeInlineContent(content: unknown, fallbackPlainText?: string): JSONContent[] {
  if (Array.isArray(content) && content.length > 0) {
    const out: JSONContent[] = []
    for (const item of content) {
      if (!item || typeof item !== 'object') continue
      const node = item as JSONContent
      if (node.type === 'text') {
        if (typeof node.text === 'string' && node.text.length > 0) {
          out.push(node)
        }
      } else if (node.type === 'inlineMath') {
        out.push({
          type: 'inlineMath',
          attrs: { latex: String(node.attrs?.latex ?? '') },
          ...(Array.isArray(node.marks) && node.marks.length > 0 ? { marks: node.marks } : {}),
        })
      } else if (node.type === 'hardBreak') {
        out.push({
          type: 'hardBreak',
          ...(Array.isArray(node.marks) && node.marks.length > 0 ? { marks: node.marks } : {}),
        })
      }
    }
    return out
  }
  if (typeof content === 'string' && content.length > 0) {
    return [{ type: 'text', text: content }]
  }
  if (fallbackPlainText && fallbackPlainText.length > 0) {
    return [{ type: 'text', text: fallbackPlainText }]
  }
  return []
}

function normalizeListContent(block: Block): JSONContent[] {
  if (Array.isArray(block.content) && block.content.length > 0) {
    const first = block.content[0] as Record<string, unknown> | null
    if (first && first.type === 'listItem') {
      return block.content as JSONContent[]
    }
    if (isInlineContentArray(block.content)) {
      const childrenNodes = block.children?.length ? blocksToTipTapNodes(block.children) : []
      return [
        {
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              attrs: { blockId: generateShortId('blk') },
              content: sanitizeInlineContent(block.content),
            },
            ...childrenNodes,
          ],
        },
      ]
    }
  }
  if (block.plain_text) {
    return [
      {
        type: 'listItem',
        content: [
          {
            type: 'paragraph',
            attrs: { blockId: generateShortId('blk') },
            content: [{ type: 'text', text: block.plain_text }],
          },
        ],
      },
    ]
  }
  return [
    {
      type: 'listItem',
      content: [createEmptyParagraphJson()],
    },
  ]
}

function normalizeTableContent(block: Block): JSONContent[] {
  // Prefer TipTap tableRow JSON if already present
  if (Array.isArray(block.content) && block.content.length > 0) {
    const first = block.content[0] as Record<string, unknown> | null
    if (first && first.type === 'tableRow') {
      return block.content as JSONContent[]
    }
  }
  // Fallback: props.table_data as 2D array of strings
  const rawTable = block.props.table_data
  if (Array.isArray(rawTable) && rawTable.length > 0) {
    const hasHeader = block.props.has_header_row !== false
    return rawTable.map((row, rowIdx) => {
      const cells = Array.isArray(row) ? row : [String(row ?? '')]
      const cellType = hasHeader && rowIdx === 0 ? 'tableHeader' : 'tableCell'
      return {
        type: 'tableRow',
        content: cells.map((cell) => ({
          type: cellType,
          content: [
            {
              type: 'paragraph',
              attrs: { blockId: generateShortId('blk') },
              content: String(cell ?? '').length > 0 ? [{ type: 'text', text: String(cell) }] : [],
            },
          ],
        })),
      }
    })
  }
  // Default 2x2 table
  return [
    {
      type: 'tableRow',
      content: [
        { type: 'tableHeader', content: [createEmptyParagraphJson()] },
        { type: 'tableHeader', content: [createEmptyParagraphJson()] },
      ],
    },
    {
      type: 'tableRow',
      content: [
        { type: 'tableCell', content: [createEmptyParagraphJson()] },
        { type: 'tableCell', content: [createEmptyParagraphJson()] },
      ],
    },
  ]
}

function normalizeContainerChildren(block: Block): JSONContent[] {
  const nodes: JSONContent[] = []
  if (Array.isArray(block.content) && block.content.length > 0) {
    if (isInlineContentArray(block.content)) {
      nodes.push({
        type: 'paragraph',
        attrs: { blockId: generateShortId('blk') },
        content: sanitizeInlineContent(block.content),
      })
    } else {
      for (const item of block.content as JSONContent[]) {
        if (item && typeof item === 'object' && item.type) {
          nodes.push(item)
        }
      }
    }
  } else if (block.plain_text && (!block.children || block.children.length === 0)) {
    nodes.push({
      type: 'paragraph',
      attrs: { blockId: generateShortId('blk') },
      content: [{ type: 'text', text: block.plain_text }],
    })
  }

  if (block.children && block.children.length > 0) {
    nodes.push(...blocksToTipTapNodes(block.children))
  }

  if (nodes.length === 0) {
    nodes.push(createEmptyParagraphJson())
  }
  return nodes
}

export function blockToTipTapNode(block: Block): JSONContent {
  const id = block.id || generateShortId('blk')
  const props = block.props ?? {}

  switch (block.type) {
    case 'paragraph':
      return {
        type: 'paragraph',
        attrs: { blockId: id },
        content: sanitizeInlineContent(block.content, block.plain_text),
      }

    case 'heading':
      return {
        type: 'heading',
        attrs: {
          blockId: id,
          level: clampHeadingLevel(props.level),
        },
        content: sanitizeInlineContent(block.content, block.plain_text),
      }

    case 'toggle_heading':
    case 'toggle': {
      const isHeading = block.type === 'toggle_heading'
      const collapsed = Boolean(props.collapsed)
      const level = isHeading ? clampHeadingLevel(props.level) : 0
      const hasExplicitChildrenArray = Array.isArray(block.children)
      const diskChildrenCount = block.children_count ?? (hasExplicitChildrenArray ? block.children!.length : 0)
      const hasUnloadedChildren = !hasExplicitChildrenArray && (Boolean(props.has_children) || diskChildrenCount > 0)
      const childrenLoaded = !hasUnloadedChildren
      const hasChildren = hasUnloadedChildren || (hasExplicitChildrenArray && block.children!.length > 0)

      let bodyContent: JSONContent[] = []
      if (childrenLoaded) {
        if (block.children && block.children.length > 0) {
          bodyContent = blocksToTipTapNodes(block.children)
        } else if (!collapsed) {
          bodyContent = [createEmptyParagraphJson()]
        }
      }

      return {
        type: isHeading ? 'toggleHeading' : 'toggleBlock',
        attrs: {
          blockId: id,
          ...(isHeading ? { level } : {}),
          collapsed,
          hasChildren,
          childrenLoaded,
          childrenCount: hasExplicitChildrenArray ? block.children!.length : diskChildrenCount,
        },
        content: [
          {
            type: 'toggleSummary',
            attrs: {
              level: isHeading ? level : 0,
              collapsed,
              childrenLoaded,
              hiddenCount: hasExplicitChildrenArray ? block.children!.length : diskChildrenCount,
            },
            content: sanitizeInlineContent(block.content, block.plain_text),
          },
          {
            type: 'toggleBody',
            attrs: { collapsed },
            content: bodyContent,
          },
        ],
      }
    }

    case 'bullet_list':
      return {
        type: 'bulletList',
        attrs: { blockId: id },
        content: normalizeListContent(block),
      }

    case 'ordered_list':
      return {
        type: 'orderedList',
        attrs: { blockId: id },
        content: normalizeListContent(block),
      }

    case 'quote': {
      const collapsed = Boolean(props.collapsed)
      const hasExplicitChildrenArray = Array.isArray(block.children)
      const diskChildrenCount =
        block.children_count ?? (hasExplicitChildrenArray ? block.children!.length : 0)
      const hasUnloadedChildren =
        !hasExplicitChildrenArray && (Boolean(props.has_children) || diskChildrenCount > 0)
      const childrenLoaded = !hasUnloadedChildren
      const hasChildren =
        hasUnloadedChildren || (hasExplicitChildrenArray && block.children!.length > 0)
      const childrenCount = hasExplicitChildrenArray ? block.children!.length : diskChildrenCount
      return {
        type: 'blockquote',
        attrs: {
          blockId: id,
          bgColor: normalizeBgColor(props.bg_color),
          collapsed,
          hasChildren,
          childrenLoaded,
          childrenCount,
        },
        content: normalizeContainerChildren(block),
      }
    }

    case 'callout': {
      const collapsed = Boolean(props.collapsed)
      const hasExplicitChildrenArray = Array.isArray(block.children)
      const diskChildrenCount =
        block.children_count ?? (hasExplicitChildrenArray ? block.children!.length : 0)
      const hasUnloadedChildren =
        !hasExplicitChildrenArray && (Boolean(props.has_children) || diskChildrenCount > 0)
      const childrenLoaded = !hasUnloadedChildren
      const hasChildren =
        hasUnloadedChildren || (hasExplicitChildrenArray && block.children!.length > 0)
      const childrenCount = hasExplicitChildrenArray ? block.children!.length : diskChildrenCount
      const collapsible = typeof props.collapsed === 'boolean' || hasUnloadedChildren
      return {
        type: 'callout',
        attrs: {
          blockId: id,
          icon: typeof props.icon === 'string' && props.icon.length > 0 ? props.icon : '✦',
          bgColor: normalizeBgColor(props.bg_color ?? 'default'),
          collapsed,
          collapsible,
          hasChildren,
          childrenLoaded,
          childrenCount,
        },
        content: normalizeContainerChildren(block),
      }
    }

    case 'divider':
      return {
        type: 'horizontalRule',
        attrs: { blockId: id },
      }

    case 'code_block': {
      let codeText = ''
      if (Array.isArray(block.content)) {
        codeText = (block.content as JSONContent[])
          .map((n) => (typeof n?.text === 'string' ? n.text : ''))
          .join('')
      } else if (typeof block.content === 'string') {
        codeText = block.content
      } else if (block.plain_text) {
        codeText = block.plain_text
      }
      return {
        type: 'codeBlock',
        attrs: {
          blockId: id,
          language: typeof props.language === 'string' && props.language.length > 0 ? props.language : null,
          showLineNumbers: typeof props.show_line_numbers === 'boolean' ? props.show_line_numbers : null,
          wrap: typeof props.wrap === 'boolean' ? props.wrap : null,
          bgColor: normalizeBgColor(props.bg_color),
        },
        content: codeText.length > 0 ? [{ type: 'text', text: codeText }] : [],
      }
    }

    case 'math_block':
      return {
        type: 'mathBlock',
        attrs: {
          blockId: id,
          latex: typeof props.latex === 'string' ? props.latex : block.plain_text || '',
          bgColor: normalizeBgColor(props.bg_color),
        },
      }

    case 'table':
      return {
        type: 'table',
        attrs: { blockId: id },
        content: normalizeTableContent(block),
      }

    case 'image':
      return {
        type: 'imageBlock',
        attrs: {
          blockId: id,
          assetHash: typeof props.asset_hash === 'string' ? props.asset_hash : '',
          src: typeof props.src === 'string' ? props.src : '',
          widthPct: typeof props.width_pct === 'number' ? props.width_pct : 100,
          caption: typeof props.caption === 'string' ? props.caption : '',
        },
      }

    case 'subpage_link':
      return {
        type: 'subpageLink',
        attrs: {
          blockId: id,
          targetPageId: typeof props.target_page_id === 'string' ? props.target_page_id : '',
          targetPageName:
            typeof props.target_page_name === 'string'
              ? props.target_page_name
              : block.plain_text || '未命名页面',
        },
      }

    case 'toc':
      return {
        type: 'tocBlock',
        attrs: { blockId: id },
      }

    case 'html_embed':
      return {
        type: 'htmlEmbed',
        attrs: {
          blockId: id,
          htmlEmbed: createDefaultHtmlEmbedProps(props.html_embed),
        },
      }

    default:
      return {
        type: 'paragraph',
        attrs: { blockId: id },
        content: sanitizeInlineContent(block.content, block.plain_text),
      }
  }
}

export function blocksToTipTapNodes(blocks: Block[]): JSONContent[] {
  const sorted = [...blocks].sort((a, b) => a.sort_order - b.sort_order)
  return sorted.map(blockToTipTapNode)
}

export function blocksToTipTapDoc(blocks: Block[]): JSONContent {
  const content = blocksToTipTapNodes(blocks)
  return {
    type: 'doc',
    content: content.length > 0 ? content : [createEmptyParagraphJson()],
  }
}

// ============================================================================
// TipTap / ProseMirror Doc -> Block[] Tree Serializer
// ============================================================================

export function extractInlinePlainText(node: ProseMirrorNode): string {
  const parts: string[] = []
  node.forEach((child) => {
    if (child.isText) {
      parts.push(child.text ?? '')
    } else if (child.type.name === 'inlineMath') {
      parts.push(String(child.attrs.latex ?? ''))
    } else if (child.type.name === 'hardBreak') {
      parts.push('\n')
    } else if (child.childCount > 0) {
      parts.push(extractInlinePlainText(child))
    }
  })
  return parts.join('')
}

export function extractNodePlainText(node: ProseMirrorNode): string {
  const name = node.type.name
  if (name === 'mathBlock') return String(node.attrs.latex ?? '')
  if (name === 'imageBlock') return String(node.attrs.caption ?? '')
  if (name === 'subpageLink') return String(node.attrs.targetPageName ?? '')
  if (name === 'tocBlock') return '目录'
  if (name === 'htmlEmbed') {
    const embed = node.attrs.htmlEmbed as HtmlEmbedProps | undefined
    return `${embed?.title ?? 'HTML Embed'} HTML Embed`.trim()
  }
  if (name === 'horizontalRule') return ''
  if (name === 'codeBlock') return node.textContent
  if (name === 'paragraph' || name === 'heading' || name === 'toggleSummary') {
    return extractInlinePlainText(node)
  }
  const chunks: string[] = []
  node.forEach((child) => {
    const t = extractNodePlainText(child)
    if (t) chunks.push(t)
  })
  return chunks.join(' ')
}

function serializeChildList(
  parentNode: ProseMirrorNode,
  pageId: string,
  parentBlockId: string | null,
  now: number
): Block[] {
  const out: Block[] = []
  for (let i = 0; i < parentNode.childCount; i++) {
    const child = parentNode.child(i)
    const block = serializeNodeToBlock(child, pageId, parentBlockId, (i + 1) * 1000, now)
    if (block) out.push(block)
  }
  return out
}

function serializeNodeToBlock(
  node: ProseMirrorNode,
  pageId: string,
  parentBlockId: string | null,
  sortOrder: number,
  now: number
): Block | null {
  const blockId = (typeof node.attrs.blockId === 'string' && node.attrs.blockId) || generateShortId('blk')
  const json = node.toJSON() as JSONContent

  switch (node.type.name) {
    case 'paragraph':
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'paragraph',
        sort_order: sortOrder,
        props: {},
        content: json.content ?? [],
        plain_text: extractInlinePlainText(node),
        updated_at: now,
      }

    case 'heading':
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'heading',
        sort_order: sortOrder,
        props: { level: clampHeadingLevel(node.attrs.level) },
        content: json.content ?? [],
        plain_text: extractInlinePlainText(node),
        updated_at: now,
      }

    case 'toggleHeading':
    case 'toggleBlock': {
      const isHeading = node.type.name === 'toggleHeading'
      const summaryNode = node.childCount > 0 ? node.child(0) : null
      const bodyNode = node.childCount > 1 ? node.child(1) : null
      const collapsed = Boolean(node.attrs.collapsed)
      const childrenLoaded = node.attrs.childrenLoaded !== false
      const summaryJson = summaryNode ? (summaryNode.toJSON() as JSONContent) : { content: [] }
      const props: BlockProps = {
        ...(isHeading ? { level: clampHeadingLevel(node.attrs.level) } : {}),
        toggleable: true,
        collapsed,
      }

      if (!childrenLoaded) {
        props.has_children = Boolean(node.attrs.hasChildren)
        if (collapsed && Boolean(node.attrs.hasChildren)) {
          props.preserve_unloaded_children = true
        }
        return {
          id: blockId,
          page_id: pageId,
          parent_block_id: parentBlockId,
          type: isHeading ? 'toggle_heading' : 'toggle',
          sort_order: sortOrder,
          props,
          content: summaryJson.content ?? [],
          plain_text: summaryNode ? extractInlinePlainText(summaryNode) : '',
          updated_at: now,
          children: undefined,
          children_count: Number(node.attrs.childrenCount ?? 0),
        }
      }

      const children = bodyNode ? serializeChildList(bodyNode, pageId, blockId, now) : []
      props.has_children = children.length > 0
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: isHeading ? 'toggle_heading' : 'toggle',
        sort_order: sortOrder,
        props,
        content: summaryJson.content ?? [],
        plain_text: summaryNode ? extractInlinePlainText(summaryNode) : '',
        updated_at: now,
        children,
        children_count: children.length,
      }
    }

    case 'bulletList':
    case 'orderedList':
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: node.type.name === 'bulletList' ? 'bullet_list' : 'ordered_list',
        sort_order: sortOrder,
        props: {},
        content: json.content ?? [],
        plain_text: extractNodePlainText(node),
        updated_at: now,
      }

    case 'blockquote':
    case 'callout': {
      const isCallout = node.type.name === 'callout'
      const collapsed = Boolean(node.attrs.collapsed)
      const childrenLoaded = node.attrs.childrenLoaded !== false
      const hasUnloadedChildren = collapsed && Boolean(node.attrs.hasChildren) && !childrenLoaded
      const firstChild = node.childCount > 0 ? node.child(0) : null
      let inlineContent: JSONContent[] = []
      const extraChildren: Block[] = []
      let plainText = ''

      if (
        firstChild &&
        firstChild.type.name === 'paragraph' &&
        (firstChild.content.size > 0 || node.childCount === 1)
      ) {
        inlineContent = (firstChild.toJSON() as JSONContent).content ?? []
        plainText = extractInlinePlainText(firstChild)
        for (let i = 1; i < node.childCount; i++) {
          const b = serializeNodeToBlock(node.child(i), pageId, blockId, i * 1000, now)
          if (b) {
            extraChildren.push(b)
          }
        }
      } else {
        for (let i = 0; i < node.childCount; i++) {
          const b = serializeNodeToBlock(node.child(i), pageId, blockId, (i + 1) * 1000, now)
          if (b) {
            extraChildren.push(b)
          }
        }
      }

      const props: BlockProps = {
        bg_color: normalizeBgColor(node.attrs.bgColor),
      }
      if (isCallout) {
        props.icon = typeof node.attrs.icon === 'string' ? node.attrs.icon : '✦'
      }
      if (collapsed) {
        props.collapsed = true
      }

      if (hasUnloadedChildren && extraChildren.length === 0) {
        props.has_children = true
        props.preserve_unloaded_children = true
        return {
          id: blockId,
          page_id: pageId,
          parent_block_id: parentBlockId,
          type: isCallout ? 'callout' : 'quote',
          sort_order: sortOrder,
          props,
          content: inlineContent,
          plain_text: plainText.trim(),
          updated_at: now,
          children: undefined,
          children_count: Number(node.attrs.childrenCount ?? 0),
        }
      }

      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: isCallout ? 'callout' : 'quote',
        sort_order: sortOrder,
        props,
        content: inlineContent,
        plain_text: plainText.trim(),
        updated_at: now,
        children: extraChildren,
        children_count: extraChildren.length,
      }
    }

    case 'horizontalRule':
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'divider',
        sort_order: sortOrder,
        props: {},
        content: [],
        plain_text: '',
        updated_at: now,
      }

    case 'codeBlock': {
      const code = node.textContent
      const bgColor = normalizeBgColor(node.attrs.bgColor)
      const props: BlockProps = {
        language: typeof node.attrs.language === 'string' && node.attrs.language ? node.attrs.language : 'plaintext',
      }
      if (typeof node.attrs.showLineNumbers === 'boolean') {
        props.show_line_numbers = node.attrs.showLineNumbers
      }
      if (typeof node.attrs.wrap === 'boolean') {
        props.wrap = node.attrs.wrap
      }
      if (bgColor !== 'default') {
        props.bg_color = bgColor
      }
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'code_block',
        sort_order: sortOrder,
        props,
        content: code.length > 0 ? [{ type: 'text', text: code }] : [],
        plain_text: code,
        updated_at: now,
      }
    }

    case 'mathBlock': {
      const latex = String(node.attrs.latex ?? '')
      const bgColor = normalizeBgColor(node.attrs.bgColor)
      const props: BlockProps = { latex }
      if (bgColor !== 'default') {
        props.bg_color = bgColor
      }
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'math_block',
        sort_order: sortOrder,
        props,
        content: [],
        plain_text: latex,
        updated_at: now,
      }
    }

    case 'table': {
      let hasHeaderRow = false
      const colWidths: number[] = []
      if (node.childCount > 0) {
        const firstRow = node.child(0)
        for (let c = 0; c < firstRow.childCount; c++) {
          const cell = firstRow.child(c)
          if (cell.type.name === 'tableHeader') hasHeaderRow = true
          const cw = cell.attrs.colwidth as number[] | null | undefined
          if (Array.isArray(cw) && cw.length > 0) {
            colWidths.push(...cw)
          }
        }
      }
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'table',
        sort_order: sortOrder,
        props: {
          has_header_row: hasHeaderRow,
          ...(colWidths.length > 0 ? { col_widths: colWidths } : {}),
        },
        content: json.content ?? [],
        plain_text: extractNodePlainText(node),
        updated_at: now,
      }
    }

    case 'imageBlock':
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'image',
        sort_order: sortOrder,
        props: {
          asset_hash: String(node.attrs.assetHash ?? ''),
          src: String(node.attrs.src ?? ''),
          width_pct: Number(node.attrs.widthPct ?? 100),
          caption: String(node.attrs.caption ?? ''),
        },
        content: [],
        plain_text: String(node.attrs.caption ?? ''),
        updated_at: now,
      }

    case 'subpageLink':
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'subpage_link',
        sort_order: sortOrder,
        props: {
          target_page_id: String(node.attrs.targetPageId ?? ''),
          target_page_name: String(node.attrs.targetPageName ?? ''),
        },
        content: [],
        plain_text: String(node.attrs.targetPageName ?? ''),
        updated_at: now,
      }

    case 'tocBlock':
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'toc',
        sort_order: sortOrder,
        props: {},
        content: [],
        plain_text: '目录',
        updated_at: now,
      }

    case 'htmlEmbed': {
      const embed = createDefaultHtmlEmbedProps(node.attrs.htmlEmbed as Partial<HtmlEmbedProps>)
      return {
        id: blockId,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: 'html_embed',
        sort_order: sortOrder,
        props: {
          html_embed: embed,
        },
        content: [],
        plain_text: `${embed.title || 'HTML'} HTML Embed`,
        updated_at: now,
      }
    }

    default:
      return null
  }
}

export function tipTapDocToBlocks(doc: ProseMirrorNode, pageId: string): Block[] {
  const now = Date.now()
  return serializeChildList(doc, pageId, null, now)
}

// ============================================================================
// Live TOC Extraction
// ============================================================================

export function extractTocItemsFromDoc(doc: ProseMirrorNode): TocItem[] {
  const items: TocItem[] = []

  const walk = (container: ProseMirrorNode, ancestors: string[]) => {
    for (let i = 0; i < container.childCount; i++) {
      const child = container.child(i)
      const name = child.type.name
      const blockId = typeof child.attrs.blockId === 'string' ? child.attrs.blockId : ''

      if (name === 'heading') {
        items.push({
          blockId,
          level: clampHeadingLevel(child.attrs.level),
          text: extractInlinePlainText(child).trim() || '无标题',
          isToggle: false,
          collapsed: false,
          ancestorIds: [...ancestors],
        })
      } else if (name === 'toggleHeading') {
        const summary = child.childCount > 0 ? child.child(0) : null
        const body = child.childCount > 1 ? child.child(1) : null
        items.push({
          blockId,
          level: clampHeadingLevel(child.attrs.level),
          text: (summary ? extractInlinePlainText(summary).trim() : '') || '无标题',
          isToggle: true,
          collapsed: Boolean(child.attrs.collapsed),
          ancestorIds: [...ancestors],
        })
        if (body && body.childCount > 0) {
          walk(body, blockId ? [...ancestors, blockId] : ancestors)
        }
      } else if (name === 'toggleBlock') {
        const body = child.childCount > 1 ? child.child(1) : null
        if (body && body.childCount > 0) {
          walk(body, blockId ? [...ancestors, blockId] : ancestors)
        }
      } else if (name === 'callout' || name === 'blockquote') {
        walk(child, blockId && Boolean(child.attrs.collapsed) ? [...ancestors, blockId] : ancestors)
      }
    }
  }

  walk(doc, [])
  return items
}

export function extractTocItemsFromBlocks(blocks: Block[]): TocItem[] {
  const items: TocItem[] = []
  const walk = (list: Block[], ancestors: string[]) => {
    for (const b of list) {
      if (b.type === 'heading') {
        items.push({
          blockId: b.id,
          level: clampHeadingLevel(b.props.level),
          text: b.plain_text.trim() || '无标题',
          isToggle: false,
          collapsed: false,
          ancestorIds: [...ancestors],
        })
      } else if (b.type === 'toggle_heading') {
        items.push({
          blockId: b.id,
          level: clampHeadingLevel(b.props.level),
          text: b.plain_text.trim() || '无标题',
          isToggle: true,
          collapsed: Boolean(b.props.collapsed),
          ancestorIds: [...ancestors],
        })
        if (b.children?.length) {
          walk(b.children, [...ancestors, b.id])
        }
      } else if (b.type === 'toggle' && b.children?.length) {
        walk(b.children, [...ancestors, b.id])
      } else if (b.children?.length) {
        walk(b.children, Boolean(b.props.collapsed) ? [...ancestors, b.id] : ancestors)
      }
    }
  }
  walk(blocks, [])
  return items
}

export function tocSignature(items: TocItem[]): string {
  return items
    .map((it) => `${it.blockId}:${it.level}:${it.isToggle ? 1 : 0}:${it.collapsed ? 1 : 0}:${it.text}`)
    .join('|')
}

export function mapTipTapTypeToBlockType(typeName: string): BlockType {
  switch (typeName) {
    case 'heading':
      return 'heading'
    case 'toggleHeading':
      return 'toggle_heading'
    case 'toggleBlock':
      return 'toggle'
    case 'bulletList':
      return 'bullet_list'
    case 'orderedList':
      return 'ordered_list'
    case 'blockquote':
      return 'quote'
    case 'callout':
      return 'callout'
    case 'horizontalRule':
      return 'divider'
    case 'codeBlock':
      return 'code_block'
    case 'mathBlock':
      return 'math_block'
    case 'table':
      return 'table'
    case 'imageBlock':
      return 'image'
    case 'subpageLink':
      return 'subpage_link'
    case 'tocBlock':
      return 'toc'
    case 'htmlEmbed':
      return 'html_embed'
    default:
      return 'paragraph'
  }
}
