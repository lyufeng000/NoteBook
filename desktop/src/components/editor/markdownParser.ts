import type { JSONContent } from '@tiptap/core'
import { generateShortId } from '@/lib/utils'

/**
 * Heuristic check to determine whether pasted plain text contains Markdown / LaTeX / Table
 * structure worthy of smart block conversion rather than plain single-line text paste.
 */
export function looksLikeRichMarkdown(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  // Display math $$...$$ or \[...\]
  if (/(^|\n)\s*\$\$/.test(trimmed) || /\\\[[\s\S]+?\\\]/.test(trimmed)) return true
  // Inline math $...$ or \(...\)
  if (/(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/.test(trimmed) || /\\\((.+?)\\\)/.test(trimmed)) return true
  // Fenced code block
  if (/(^|\n)\s*```/.test(trimmed)) return true
  // Markdown headings
  if (/(^|\n)#{1,6}\s+\S/.test(trimmed)) return true
  // GFM table
  if (/(^|\n)\|.+\|\s*\n\|[\s:|-]+\|/.test(trimmed)) return true
  // Blockquotes / Callouts / Lists / Dividers (multi-line or structured)
  if (/(^|\n)>\s+/.test(trimmed)) return true
  if (/(^|\n)\s*([-*+]|\d+\.)\s+\S/.test(trimmed) && trimmed.includes('\n')) return true
  if (/(^|\n)\s*(---|\*\*\*|___)\s*($|\n)/.test(trimmed)) return true
  // Bold / inline code / markdown link
  if (/\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]]+\]\(https?:\/\/[^)]+\)/.test(trimmed)) return true
  return false
}

/**
 * Parse inline markdown syntax including:
 * - Inline LaTeX: `$...$` and `\(...\)`
 * - Inline code: `` `...` ``
 * - Links: `[label](url)`
 * - Bold: `**...**` / `__...__`
 * - Strikethrough: `~~...~~`
 * - Italic: `*...*` / `_..._`
 */
export function parseInlineMarkdown(input: string): JSONContent[] {
  const nodes: JSONContent[] = []
  let i = 0
  const len = input.length
  let buffer = ''

  const flushBuffer = () => {
    if (buffer.length > 0) {
      nodes.push({ type: 'text', text: buffer })
      buffer = ''
    }
  }

  while (i < len) {
    // Escaped character
    if (input[i] === '\\' && i + 1 < len) {
      const next = input[i + 1]
      // LaTeX \( ... \)
      if (next === '(') {
        const end = input.indexOf('\\)', i + 2)
        if (end !== -1) {
          flushBuffer()
          const latex = input.slice(i + 2, end).trim()
          if (latex) {
            nodes.push({ type: 'inlineMath', attrs: { latex } })
          }
          i = end + 2
          continue
        }
      }
      if ('$`*_[]\\'.includes(next)) {
        buffer += next
        i += 2
        continue
      }
    }

    // Inline math $...$ (avoid $$)
    if (input[i] === '$' && input[i + 1] !== '$') {
      let end = -1
      for (let j = i + 1; j < len; j++) {
        if (input[j] === '\\') {
          j++
          continue
        }
        if (input[j] === '$') {
          end = j
          break
        }
      }
      if (end > i + 1) {
        const inner = input.slice(i + 1, end)
        if (inner.trim().length > 0 && !/^\s/.test(inner) && !/\s$/.test(inner)) {
          flushBuffer()
          nodes.push({ type: 'inlineMath', attrs: { latex: inner.trim() } })
          i = end + 1
          continue
        }
      }
    }

    // Inline code `...`
    if (input[i] === '`') {
      const end = input.indexOf('`', i + 1)
      if (end > i + 1) {
        flushBuffer()
        nodes.push({
          type: 'text',
          text: input.slice(i + 1, end),
          marks: [{ type: 'code' }],
        })
        i = end + 1
        continue
      }
    }

    // Link [text](url)
    if (input[i] === '[') {
      const closeBracket = input.indexOf(']', i + 1)
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const closeParen = input.indexOf(')', closeBracket + 2)
        if (closeParen !== -1) {
          const label = input.slice(i + 1, closeBracket)
          const href = input.slice(closeBracket + 2, closeParen).trim()
          if (label && href) {
            flushBuffer()
            nodes.push({
              type: 'text',
              text: label,
              marks: [{ type: 'link', attrs: { href } }],
            })
            i = closeParen + 1
            continue
          }
        }
      }
    }

    // Bold **...**
    if (input.startsWith('**', i)) {
      const end = input.indexOf('**', i + 2)
      if (end > i + 2) {
        flushBuffer()
        const innerNodes = parseInlineMarkdown(input.slice(i + 2, end))
        for (const n of innerNodes) {
          if (n.type === 'text') {
            n.marks = [...(n.marks ?? []), { type: 'bold' }]
          }
          nodes.push(n)
        }
        i = end + 2
        continue
      }
    }

    // Strikethrough ~~...~~
    if (input.startsWith('~~', i)) {
      const end = input.indexOf('~~', i + 2)
      if (end > i + 2) {
        flushBuffer()
        const innerNodes = parseInlineMarkdown(input.slice(i + 2, end))
        for (const n of innerNodes) {
          if (n.type === 'text') {
            n.marks = [...(n.marks ?? []), { type: 'strike' }]
          }
          nodes.push(n)
        }
        i = end + 2
        continue
      }
    }

    // Italic *...* (single asterisk not followed by space)
    if (input[i] === '*' && input[i + 1] !== '*' && input[i + 1] !== ' ') {
      const end = input.indexOf('*', i + 1)
      if (end > i + 1 && input[end - 1] !== ' ') {
        flushBuffer()
        const innerNodes = parseInlineMarkdown(input.slice(i + 1, end))
        for (const n of innerNodes) {
          if (n.type === 'text') {
            n.marks = [...(n.marks ?? []), { type: 'italic' }]
          }
          nodes.push(n)
        }
        i = end + 1
        continue
      }
    }

    buffer += input[i]
    i++
  }

  flushBuffer()
  return nodes
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  let inMath = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '\\' && i + 1 < trimmed.length) {
      cur += ch + trimmed[i + 1]
      i++
      continue
    }
    if (ch === '$') {
      inMath = !inMath
      cur += ch
      continue
    }
    if (ch === '|' && !inMath) {
      cells.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  cells.push(cur.trim())
  return cells
}

const CALLOUT_MAP: Record<string, { icon: string; bgColor: string }> = {
  NOTE: { icon: 'ℹ', bgColor: 'blue' },
  INFO: { icon: 'ℹ', bgColor: 'blue' },
  TIP: { icon: '✦', bgColor: 'green' },
  HINT: { icon: '✦', bgColor: 'green' },
  IMPORTANT: { icon: '★', bgColor: 'purple' },
  WARNING: { icon: '⚠', bgColor: 'yellow' },
  CAUTION: { icon: '⚠', bgColor: 'red' },
  DANGER: { icon: '✕', bgColor: 'red' },
}

/**
 * Convert multi-line Markdown (including AI-generated LaTeX equations, GFM tables,
 * fenced code blocks, callouts, quotes, lists, headings) into TipTap block JSON nodes.
 */
export function parseMarkdownToTipTapNodes(markdown: string): JSONContent[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const blocks: JSONContent[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    // Skip blank lines
    if (!trimmed) {
      i++
      continue
    }

    // Fenced code block ```lang
    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_+-]*)\s*$/)
    if (fenceMatch) {
      const lang = fenceMatch[1] || ''
      i++
      const codeLines: string[] = []
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++ // consume closing ```
      const codeText = codeLines.join('\n')
      blocks.push({
        type: 'codeBlock',
        attrs: {
          blockId: generateShortId('blk'),
          language: lang || null,
          showLineNumbers: null,
          wrap: null,
        },
        content: codeText ? [{ type: 'text', text: codeText }] : [],
      })
      continue
    }

    // Single-line display math: $$ ... $$ or \[ ... \]
    const singleMath = trimmed.match(/^\$\$(.+)\$\$$/) || trimmed.match(/^\\\[(.+)\\\]$/)
    if (singleMath) {
      blocks.push({
        type: 'mathBlock',
        attrs: {
          blockId: generateShortId('blk'),
          latex: singleMath[1].trim(),
        },
      })
      i++
      continue
    }

    // Multi-line display math: $$ ... $$ or \[ ... \]
    if (trimmed === '$$' || trimmed === '\\[' || trimmed.startsWith('$$')) {
      const isBracket = trimmed === '\\['
      const endMarker = isBracket ? '\\]' : '$$'
      const firstRest = isBracket ? '' : trimmed.slice(2).trim()
      const mathLines: string[] = []
      if (firstRest) mathLines.push(firstRest)
      i++
      while (i < lines.length) {
        const curTrim = lines[i].trim()
        if (curTrim === endMarker) {
          i++
          break
        }
        if (curTrim.endsWith(endMarker)) {
          mathLines.push(lines[i].slice(0, lines[i].lastIndexOf(endMarker)))
          i++
          break
        }
        mathLines.push(lines[i])
        i++
      }
      blocks.push({
        type: 'mathBlock',
        attrs: {
          blockId: generateShortId('blk'),
          latex: mathLines.join('\n').trim(),
        },
      })
      continue
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({
        type: 'horizontalRule',
        attrs: { blockId: generateShortId('blk') },
      })
      i++
      continue
    }

    // Headings # .. #### (clamp H5/H6 to H4)
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4
      blocks.push({
        type: 'heading',
        attrs: {
          blockId: generateShortId('blk'),
          level,
        },
        content: parseInlineMarkdown(headingMatch[2].trim()),
      })
      i++
      continue
    }

    // GFM Table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()) &&
      lines[i + 1].includes('-')
    ) {
      const headerCells = splitTableRow(line)
      i += 2 // skip header + separator
      const bodyRows: string[][] = []
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        bodyRows.push(splitTableRow(lines[i]))
        i++
      }
      const colCount = Math.max(
        headerCells.length,
        ...bodyRows.map((r) => r.length),
        1
      )
      const makeRow = (cells: string[], isHeader: boolean): JSONContent => ({
        type: 'tableRow',
        content: Array.from({ length: colCount }, (_, colIdx) => ({
          type: isHeader ? 'tableHeader' : 'tableCell',
          content: [
            {
              type: 'paragraph',
              attrs: { blockId: generateShortId('blk') },
              content: parseInlineMarkdown(cells[colIdx] ?? ''),
            },
          ],
        })),
      })
      blocks.push({
        type: 'table',
        attrs: { blockId: generateShortId('blk') },
        content: [makeRow(headerCells, true), ...bodyRows.map((r) => makeRow(r, false))],
      })
      continue
    }

    // Callout (> [!NOTE] ...) or Blockquote (> ...)
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      const calloutHeader = quoteLines[0]?.match(/^\[!([A-Za-z]+)\]\s*(.*)$/)
      if (calloutHeader) {
        const key = calloutHeader[1].toUpperCase()
        const style = CALLOUT_MAP[key] ?? { icon: '✦', bgColor: 'blue' }
        const firstLineRest = calloutHeader[2]?.trim()
        const bodyLines = [...(firstLineRest ? [firstLineRest] : []), ...quoteLines.slice(1)]
        const innerBlocks = bodyLines.length > 0 ? parseMarkdownToTipTapNodes(bodyLines.join('\n')) : []
        blocks.push({
          type: 'callout',
          attrs: {
            blockId: generateShortId('blk'),
            icon: style.icon,
            bgColor: style.bgColor,
          },
          content:
            innerBlocks.length > 0
              ? innerBlocks
              : [{ type: 'paragraph', attrs: { blockId: generateShortId('blk') }, content: [] }],
        })
      } else {
        const innerBlocks = parseMarkdownToTipTapNodes(quoteLines.join('\n'))
        blocks.push({
          type: 'blockquote',
          attrs: {
            blockId: generateShortId('blk'),
            bgColor: 'default',
          },
          content:
            innerBlocks.length > 0
              ? innerBlocks
              : [{ type: 'paragraph', attrs: { blockId: generateShortId('blk') }, content: [] }],
        })
      }
      continue
    }

    // Bullet list
    if (/^\s*[-*+]\s+/.test(line)) {
      const listItems: JSONContent[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const text = lines[i].replace(/^\s*[-*+]\s+/, '')
        listItems.push({
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              attrs: { blockId: generateShortId('blk') },
              content: parseInlineMarkdown(text),
            },
          ],
        })
        i++
      }
      blocks.push({
        type: 'bulletList',
        attrs: { blockId: generateShortId('blk') },
        content: listItems,
      })
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const listItems: JSONContent[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const text = lines[i].replace(/^\s*\d+\.\s+/, '')
        listItems.push({
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              attrs: { blockId: generateShortId('blk') },
              content: parseInlineMarkdown(text),
            },
          ],
        })
        i++
      }
      blocks.push({
        type: 'orderedList',
        attrs: { blockId: generateShortId('blk') },
        content: listItems,
      })
      continue
    }

    // Regular paragraph (consume consecutive plain lines)
    const paraLines: string[] = [line]
    i++
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,6}\s+|```|\$\$|\\\[|>\s?|\s*[-*+]\s+|\s*\d+\.\s+|(-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i].trim()) &&
      !(lines[i].includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()))
    ) {
      paraLines.push(lines[i])
      i++
    }
    blocks.push({
      type: 'paragraph',
      attrs: { blockId: generateShortId('blk') },
      content: parseInlineMarkdown(paraLines.join(' ')),
    })
  }

  return blocks
}
