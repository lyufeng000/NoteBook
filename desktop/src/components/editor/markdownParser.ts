import type { JSONContent } from '@tiptap/core'
import { generateShortId } from '@/lib/utils'
import { normalizeCodeLanguage } from './extensions/codeBlock'

function findBalancedParenEnd(input: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < input.length; i++) {
    const ch = input[i]
    if (ch === '\\' && i + 1 < input.length) {
      i++
      continue
    }
    if (ch === '(') {
      depth++
    } else if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function isValidInlineMathSpan(input: string, startDollar: number, endDollar: number): boolean {
  if (endDollar <= startDollar + 1) return false
  const inner = input.slice(startDollar + 1, endDollar)
  if (!inner.trim() || /^\s/.test(inner) || /\s$/.test(inner)) return false
  const nextAfter = input[endDollar + 1] || ''
  if (/[A-Za-z0-9_]/.test(nextAfter)) return false
  // Guard currency expressions like $10-$20
  if (/^\d+(?:[.,]\d+)?-?$/.test(inner.trim())) return false
  return true
}

/**
 * Heuristic check to determine whether pasted plain text contains Markdown / LaTeX / Table
 * structure worthy of smart block conversion rather than plain single-line text paste.
 */
export function looksLikeRichMarkdown(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  // Display math $$...$$ or \[...\]
  if (/(^|\n)\s*\$\$/.test(trimmed) || /\\\[[\s\S]+?\\\]/.test(trimmed)) return true
  // Inline math $...$ or \(...\) (avoid currency like $10-$20 or $100 and $200)
  const dollarMatch = trimmed.match(/(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$(?![A-Za-z0-9_])/)
  if (
    (dollarMatch && !/^\d+(?:[.,]\d+)?(?:\s|-|$)/.test(dollarMatch[1].trim())) ||
    /\\\((.+?)\\\)/.test(trimmed)
  ) {
    return true
  }
  // Fenced code block (3+ backticks)
  if (/(^|\n)\s*`{3,}/.test(trimmed)) return true
  // Markdown headings
  if (/(^|\n)#{1,6}\s+\S/.test(trimmed)) return true
  // GFM table
  if (/(^|\n)\|.+\|\s*\n\|[\s:|-]+\|/.test(trimmed)) return true
  // Blockquotes / Callouts / Lists / Dividers (multi-line or structured)
  if (/(^|\n)>\s+/.test(trimmed)) return true
  if (/(^|\n)\s*([-*+]|\d+\.)\s+\S/.test(trimmed) && trimmed.includes('\n')) return true
  if (/(^|\n)\s*(---|\*\*\*|___)\s*($|\n)/.test(trimmed)) return true
  // Bold / inline code / markdown link or image
  if (/\*\*[^*\n]+\*\*|`[^`\n]+`|!?\[[^\]]*\]\(https?:\/\/[^)]+\)/.test(trimmed)) return true
  return false
}

/**
 * Parse inline markdown syntax including:
 * - Inline code: `` `...` ``
 * - Inline LaTeX: `$...$` and `\(...\)`
 * - Images/Links: `![alt](url)` and `[label](url)` (with balanced parens)
 * - Bold+Italic: `***...***`
 * - Bold: `**...**`
 * - Strikethrough: `~~...~~`
 * - Italic: `*...*`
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

    // Inline code `...` BEFORE $...$ so shell vars like `$HOME` inside backticks stay code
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

    // Inline math $...$ (avoid $$ and currency/env false positives)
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
      if (end !== -1 && isValidInlineMathSpan(input, i, end)) {
        const inner = input.slice(i + 1, end)
        flushBuffer()
        nodes.push({ type: 'inlineMath', attrs: { latex: inner.trim() } })
        i = end + 1
        continue
      }
    }

    // Inline image ![alt](url)
    if (input.startsWith('![', i)) {
      const closeBracket = input.indexOf(']', i + 2)
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const closeParen = findBalancedParenEnd(input, closeBracket + 1)
        if (closeParen !== -1) {
          const alt = input.slice(i + 2, closeBracket).trim()
          const href = input.slice(closeBracket + 2, closeParen).trim()
          if (href) {
            flushBuffer()
            nodes.push({
              type: 'text',
              text: alt || href,
              marks: [{ type: 'link', attrs: { href } }],
            })
            i = closeParen + 1
            continue
          }
        }
      }
    }

    // Link [text](url) with balanced parenthesis support
    if (input[i] === '[') {
      const closeBracket = input.indexOf(']', i + 1)
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const closeParen = findBalancedParenEnd(input, closeBracket + 1)
        if (closeParen !== -1) {
          const label = input.slice(i + 1, closeBracket)
          const href = input.slice(closeBracket + 2, closeParen).trim()
          if (label && href) {
            flushBuffer()
            const innerNodes = parseInlineMarkdown(label)
            if (innerNodes.length > 0) {
              for (const n of innerNodes) {
                if (n.type === 'text') {
                  n.marks = [...(n.marks ?? []), { type: 'link', attrs: { href } }]
                }
                nodes.push(n)
              }
            } else {
              nodes.push({
                type: 'text',
                text: label,
                marks: [{ type: 'link', attrs: { href } }],
              })
            }
            i = closeParen + 1
            continue
          }
        }
      }
    }

    // Bold + Italic ***...***
    if (input.startsWith('***', i)) {
      const end = input.indexOf('***', i + 3)
      if (end > i + 3) {
        flushBuffer()
        const innerNodes = parseInlineMarkdown(input.slice(i + 3, end))
        for (const n of innerNodes) {
          if (n.type === 'text') {
            n.marks = [...(n.marks ?? []), { type: 'bold' }, { type: 'italic' }]
          }
          nodes.push(n)
        }
        i = end + 3
        continue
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
  let inCode = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '\\' && i + 1 < trimmed.length) {
      cur += ch + trimmed[i + 1]
      i++
      continue
    }
    if (ch === '`' && !inMath) {
      inCode = !inCode
      cur += ch
      continue
    }
    if (ch === '$' && !inCode && trimmed[i + 1] !== '$') {
      if (inMath) {
        inMath = false
      } else {
        // Only treat $ as math if it pairs cleanly with a later non-currency $ on this line
        let close = -1
        for (let j = i + 1; j < trimmed.length; j++) {
          if (trimmed[j] === '\\') {
            j++
            continue
          }
          if (trimmed[j] === '$') {
            close = j
            break
          }
        }
        if (close !== -1 && isValidInlineMathSpan(trimmed, i, close)) {
          inMath = true
        }
      }
      cur += ch
      continue
    }
    if (ch === '|' && !inMath && !inCode) {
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

    // Fenced code block ```... (supports languages with #, +, metadata, and 4+ backticks)
    const fenceMatch = trimmed.match(/^(`{3,})([^\n]*)$/)
    if (fenceMatch) {
      const fence = fenceMatch[1]
      const info = fenceMatch[2].trim()
      const rawLang = (info.split(/\s+/)[0] || '').split(':')[0]
      const lang = normalizeCodeLanguage(rawLang)
      const closeRe = new RegExp(`^\`{${fence.length},}\\s*$`)
      i++
      const codeLines: string[] = []
      while (i < lines.length && !closeRe.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++ // consume closing fence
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

    // Single-line display math: $$ ... $$ or \[ ... \] (including trailing prose on the same line)
    const inlineDisplayMatch =
      trimmed.match(/^\$\$(.+?)\$\$(?:\s+(.*))?$/) || trimmed.match(/^\\\[(.+?)\\\](?:\s+(.*))?$/)
    if (inlineDisplayMatch) {
      blocks.push({
        type: 'mathBlock',
        attrs: {
          blockId: generateShortId('blk'),
          latex: inlineDisplayMatch[1].trim(),
        },
      })
      if (inlineDisplayMatch[2] && inlineDisplayMatch[2].trim()) {
        lines[i] = inlineDisplayMatch[2].trim()
      } else {
        i++
      }
      continue
    }

    // Multi-line display math: $$ ... $$ or \[ ... \]
    if (trimmed === '$$' || trimmed === '\\[' || trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const isBracket = trimmed.startsWith('\\[')
      const endMarker = isBracket ? '\\]' : '$$'
      const firstRest = trimmed.slice(2).trim()
      const mathLines: string[] = []
      if (firstRest) mathLines.push(firstRest)
      const startIdx = i
      let closed = false
      i++
      while (i < lines.length) {
        const curTrim = lines[i].trim()
        if (curTrim === endMarker) {
          i++
          closed = true
          break
        }
        if (curTrim.endsWith(endMarker)) {
          mathLines.push(lines[i].slice(0, lines[i].lastIndexOf(endMarker)))
          i++
          closed = true
          break
        }
        mathLines.push(lines[i])
        i++
      }
      if (!closed && firstRest && trimmed !== '$$' && trimmed !== '\\[') {
        // Rewind if an accidental leading $$ line had trailing prose and never closed
        i = startIdx
      } else {
        blocks.push({
          type: 'mathBlock',
          attrs: {
            blockId: generateShortId('blk'),
            latex: mathLines.join('\n').trim(),
          },
        })
        continue
      }
    }

    // Standalone image line: ![alt](url)
    if (trimmed.startsWith('![')) {
      const closeBracket = trimmed.indexOf(']', 2)
      if (closeBracket !== -1 && trimmed[closeBracket + 1] === '(') {
        const closeParen = findBalancedParenEnd(trimmed, closeBracket + 1)
        if (closeParen === trimmed.length - 1) {
          const alt = trimmed.slice(2, closeBracket).trim()
          const src = trimmed.slice(closeBracket + 2, closeParen).trim()
          if (src) {
            blocks.push({
              type: 'imageBlock',
              attrs: {
                blockId: generateShortId('blk'),
                assetHash: '',
                src,
                widthPct: 100,
                caption: alt,
              },
            })
            i++
            continue
          }
        }
      }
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

    // Bullet / Ordered list (preserving nested sublists by indentation)
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const listMatcher = /^(\s*)(?:([-*+])|(\d+)\.)\s+(.*)$/
      const entries: Array<{ indent: number; kind: 'bulletList' | 'orderedList'; text: string }> = []
      while (i < lines.length) {
        const m = lines[i].match(listMatcher)
        if (!m) break
        entries.push({
          indent: m[1].replace(/\t/g, '  ').length,
          kind: m[2] ? 'bulletList' : 'orderedList',
          text: m[4],
        })
        i++
      }

      const buildListTree = (
        startIdx: number,
        minIndent: number,
        targetKind: 'bulletList' | 'orderedList',
        isRoot: boolean
      ): { node: JSONContent; nextIdx: number } => {
        const items: JSONContent[] = []
        let idx = startIdx
        while (idx < entries.length) {
          const entry = entries[idx]
          if (entry.indent < minIndent) break
          if (entry.indent === minIndent && entry.kind !== targetKind) break
          if (entry.indent > minIndent) {
            const sub = buildListTree(idx, entry.indent, entry.kind, false)
            if (items.length > 0) {
              const prevItem = items[items.length - 1]
              prevItem.content = [...(prevItem.content ?? []), sub.node]
            } else {
              items.push({
                type: 'listItem',
                content: [sub.node],
              })
            }
            idx = sub.nextIdx
            continue
          }
          items.push({
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                attrs: { blockId: generateShortId('blk') },
                content: parseInlineMarkdown(entry.text),
              },
            ],
          })
          idx++
          // Attach deeper indented sublist directly beneath this listItem
          if (idx < entries.length && entries[idx].indent > minIndent) {
            const sub = buildListTree(idx, entries[idx].indent, entries[idx].kind, false)
            const curItem = items[items.length - 1]
            curItem.content = [...(curItem.content ?? []), sub.node]
            idx = sub.nextIdx
          }
        }
        return {
          node: {
            type: targetKind,
            ...(isRoot ? { attrs: { blockId: generateShortId('blk') } } : {}),
            content: items,
          },
          nextIdx: idx,
        }
      }

      let cursor = 0
      while (cursor < entries.length) {
        const res = buildListTree(cursor, entries[cursor].indent, entries[cursor].kind, true)
        blocks.push(res.node)
        cursor = res.nextIdx
      }
      continue
    }

    // Regular paragraph (consume consecutive plain lines)
    const paraLines: string[] = [line]
    i++
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,6}\s+|`{3,}|\$\$|\\\[|>\s?|\s*[-*+]\s+|\s*\d+\.\s+|(-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i].trim()) &&
      !/^!\[[^\]]*\]\(.+\)\s*$/.test(lines[i].trim()) &&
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
