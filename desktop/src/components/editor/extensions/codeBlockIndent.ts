export type CodeBlockIndentDirection = 'indent' | 'outdent'

export interface CodeBlockIndentOptions {
  text: string
  from: number
  to: number
  direction: CodeBlockIndentDirection
  tabSize: number
  backward?: boolean
}

export interface CodeBlockBackspaceOptions {
  text: string
  from: number
  to: number
  tabSize: number
}

export interface CodeBlockTextEdit {
  from: number
  to: number
  insert: string
}

export interface CodeBlockIndentResult {
  text: string
  edits: CodeBlockTextEdit[]
  selection: {
    from: number
    to: number
    backward: boolean
  }
  changed: boolean
}

function clampOffset(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(max, Math.trunc(value)))
}

/** Start offset of the line containing `offset` (a cursor at column 0 belongs to that line). */
function getLineStart(text: string, offset: number): number {
  if (offset <= 0) return 0
  return text.lastIndexOf('\n', offset - 1) + 1
}

function collectOutdentEdits(text: string, lineStarts: readonly number[], tabSize: number): CodeBlockTextEdit[] {
  const edits: CodeBlockTextEdit[] = []
  for (const start of lineStarts) {
    let removeLen = 0
    if (text[start] === '\t') {
      removeLen = 1
    } else {
      while (removeLen < tabSize && text[start + removeLen] === ' ') {
        removeLen += 1
      }
    }
    if (removeLen > 0) {
      edits.push({ from: start, to: start + removeLen, insert: '' })
    }
  }
  return edits
}

/**
 * Map an original text position through non-overlapping line edits.
 * Insertions at a boundary move the position to the right so selected text stays selected;
 * positions inside removed leading whitespace collapse to the start of that whitespace.
 */
function mapPositionThroughEdits(position: number, edits: readonly CodeBlockTextEdit[]): number {
  let delta = 0
  for (const edit of edits) {
    if (edit.from === edit.to) {
      if (position < edit.from) break
      delta += edit.insert.length
      continue
    }
    if (position < edit.from) break
    if (position <= edit.to) return edit.from + delta
    delta -= edit.to - edit.from
  }
  return position + delta
}

function applyEdits(text: string, edits: readonly CodeBlockTextEdit[]): string {
  let next = text
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const edit = edits[i]
    next = next.slice(0, edit.from) + edit.insert + next.slice(edit.to)
  }
  return next
}

function getSelectionLineStarts(text: string, from: number, to: number): number[] {
  const firstLineStart = getLineStart(text, from)
  // Selecting a line's terminating newline should not also indent the next line.
  const effectiveEnd = to > from && text[to - 1] === '\n' ? to - 1 : to
  const lineStarts = [firstLineStart]
  let searchFrom = firstLineStart
  while (true) {
    const newline = text.indexOf('\n', searchFrom)
    if (newline === -1) break
    const nextLineStart = newline + 1
    if (nextLineStart > effectiveEnd) break
    lineStarts.push(nextLineStart)
    searchFrom = nextLineStart
  }
  return lineStarts
}

/**
 * Pure code-block indentation calculation shared by the ProseMirror shortcut and tests.
 *
 * - Collapsed Tab inserts one indent unit at the caret.
 * - Collapsed Shift-Tab outdents the caret's line.
 * - Non-empty selections indent/outdent every line they touch without replacing the selection.
 */
export function computeCodeBlockIndent(options: CodeBlockIndentOptions): CodeBlockIndentResult {
  const source = options.text
  const from = clampOffset(options.from, source.length)
  const to = Math.max(from, clampOffset(options.to, source.length))
  const tabSize = Number.isFinite(options.tabSize) ? Math.max(1, Math.floor(options.tabSize)) : 2
  const indentUnit = ' '.repeat(tabSize)
  const requestBackward = Boolean(options.backward)

  if (from === to) {
    if (options.direction === 'indent') {
      const edit: CodeBlockTextEdit = { from, to: from, insert: indentUnit }
      const caret = from + indentUnit.length
      return {
        text: applyEdits(source, [edit]),
        edits: [edit],
        selection: { from: caret, to: caret, backward: false },
        changed: true,
      }
    }

    const edits = collectOutdentEdits(source, [getLineStart(source, from)], tabSize)
    if (edits.length === 0) {
      return {
        text: source,
        edits: [],
        selection: { from, to, backward: false },
        changed: false,
      }
    }
    const nextText = applyEdits(source, edits)
    const nextFrom = mapPositionThroughEdits(from, edits)
    return {
      text: nextText,
      edits,
      selection: { from: nextFrom, to: nextFrom, backward: false },
      changed: true,
    }
  }

  const lineStarts = getSelectionLineStarts(source, from, to)
  const edits = options.direction === 'indent'
    ? lineStarts.map((start): CodeBlockTextEdit => ({ from: start, to: start, insert: indentUnit }))
    : collectOutdentEdits(source, lineStarts, tabSize)

  if (edits.length === 0) {
    return {
      text: source,
      edits: [],
      selection: { from, to, backward: requestBackward },
      changed: false,
    }
  }

  const nextFrom = mapPositionThroughEdits(from, edits)
  const nextTo = mapPositionThroughEdits(to, edits)
  return {
    text: applyEdits(source, edits),
    edits,
    selection: {
      from: nextFrom,
      to: nextTo,
      backward: requestBackward && nextFrom !== nextTo,
    },
    changed: true,
  }
}

/**
 * Outdent-on-Backspace calculation for code blocks and source textareas.
 * When the caret is collapsed inside pure leading indentation of a line, pressing Backspace
 * deletes spaces back to the previous tab stop (or deletes one literal `\t`).
 */
export function computeCodeBlockBackspace(options: CodeBlockBackspaceOptions): CodeBlockIndentResult {
  const source = options.text
  const from = clampOffset(options.from, source.length)
  const to = clampOffset(options.to, source.length)
  const tabSize = Number.isFinite(options.tabSize) ? Math.max(1, Math.floor(options.tabSize)) : 2

  const noChange = (): CodeBlockIndentResult => ({
    text: source,
    edits: [],
    selection: { from, to, backward: false },
    changed: false,
  })

  if (from !== to || from <= 0) {
    return noChange()
  }

  const lineStart = getLineStart(source, from)
  if (from <= lineStart) {
    return noChange()
  }

  const beforeCaret = source.slice(lineStart, from)
  if (!/^[ \t]+$/.test(beforeCaret)) {
    return noChange()
  }

  if (source[from - 1] === '\t') {
    const edit: CodeBlockTextEdit = { from: from - 1, to: from, insert: '' }
    const caret = from - 1
    return {
      text: applyEdits(source, [edit]),
      edits: [edit],
      selection: { from: caret, to: caret, backward: false },
      changed: true,
    }
  }

  if (source[from - 1] === ' ') {
    let visualCol = 0
    for (let i = 0; i < beforeCaret.length; i += 1) {
      if (beforeCaret[i] === '\t') {
        visualCol += tabSize - (visualCol % tabSize)
      } else {
        visualCol += 1
      }
    }

    let trailingSpaces = 0
    for (let i = beforeCaret.length - 1; i >= 0 && beforeCaret[i] === ' '; i -= 1) {
      trailingSpaces += 1
    }

    const remainder = visualCol % tabSize
    const targetDelete = remainder === 0 ? tabSize : remainder
    const deleteLen = Math.min(trailingSpaces, targetDelete)
    if (deleteLen <= 0) {
      return noChange()
    }

    const edit: CodeBlockTextEdit = { from: from - deleteLen, to: from, insert: '' }
    const caret = from - deleteLen
    return {
      text: applyEdits(source, [edit]),
      edits: [edit],
      selection: { from: caret, to: caret, backward: false },
      changed: true,
    }
  }

  return noChange()
}
