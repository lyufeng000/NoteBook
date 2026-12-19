import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import { InputRule, Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import katex from 'katex'
import { Check, Copy, Palette, Sigma, Trash2 } from 'lucide-react'
import { isCustomHexColor, isPastelHex } from '@/lib/colors'
import { matchesShortcut } from '@/lib/shortcuts'
import type { BlockBgColor } from '@/lib/types'
import { generateShortId } from '@/lib/utils'
import { normalizeBgColor } from '../serializer'
import { BlockBgColorPalette } from '../menus/BlockColorPicker'
import { useEditorContext } from '../EditorContext'
import {
  AdaptiveGlassButton,
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
  FloatingGlassSurface,
} from '../FloatingGlassSurface'

// Shared mutable ref updated by NoteEditor so auto-pair & custom shortcut respond live to config changes
export const mathEditorRuntimeConfig = {
  autoPairMath: true,
  inlineMathShortcut: 'Mod+Shift+E',
}

function renderKatexSafe(latex: string, displayMode: boolean): { html: string; hasError: boolean; errorMsg?: string } {
  const trimmed = latex.trim()
  if (!trimmed) {
    return { html: '', hasError: false }
  }
  try {
    const html = katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
      errorColor: '#dc2626',
    })
    const hasError = html.includes('katex-error')
    return { html, hasError }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      html: `<span class="katex-error" style="color:#dc2626">${trimmed.replace(/</g, '&lt;')}</span>`,
      hasError: true,
      errorMsg: msg,
    }
  }
}

// ============================================================================
// InlineMath ($...$) Node + Click-to-Edit Popover + $ Auto-Pair Plugin
// ============================================================================

const inlineMathPluginKey = new PluginKey('nbInlineMathAutoPair')

function InlineMathNodeView({ node, updateAttributes, editor, getPos, selected, deleteNode }: NodeViewProps) {
  const ctx = useEditorContext()
  const glassEnabled = ctx.config.appearance.liquid_glass_enabled
  const latex = String(node.attrs.latex ?? '')
  const [editing, setEditing] = useState(() => latex.length === 0)
  const [draft, setDraft] = useState(latex)
  const initialLatexRef = useRef(latex)
  const [popoverCoords, setPopoverCoords] = useState<{ x: number; y: number } | null>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const wrapRef = useRef<HTMLSpanElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const latexRef = useRef(latex)
  latexRef.current = latex
  const editingRef = useRef(editing)
  editingRef.current = editing

  useEffect(() => {
    setDraft(latex)
    if (!editing) {
      initialLatexRef.current = latex
    }
  }, [latex, editing])

  const flushInlineDraft = useCallback((): boolean => {
    if (!editor.isEditable || editor.isDestroyed || !editingRef.current) return false
    const trimmed = draftRef.current.trim()
    if (!trimmed || trimmed === latexRef.current) return false
    initialLatexRef.current = trimmed
    updateAttributes({ latex: trimmed })
    return true
  }, [editor, updateAttributes])

  const hasPendingInlineDraft = useCallback((): boolean => {
    if (!editingRef.current) return false
    const trimmed = draftRef.current.trim()
    return trimmed.length > 0 && trimmed !== latexRef.current
  }, [])

  useEffect(() => {
    return ctx.registerDraftFlusher(flushInlineDraft, hasPendingInlineDraft)
  }, [ctx.registerDraftFlusher, flushInlineDraft, hasPendingInlineDraft])

  const syncInlineTextareaHeight = useCallback(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.max(32, Math.min(200, el.scrollHeight))
    el.style.height = `${nextHeight}px`
    el.style.overflowY = el.scrollHeight > 200 ? 'auto' : 'hidden'
  }, [])

  useLayoutEffect(() => {
    if (!editing || !popoverCoords) return
    syncInlineTextareaHeight()
  }, [editing, draft, popoverCoords, syncInlineTextareaHeight])

  const rendered = useMemo(() => renderKatexSafe(editing ? draft : latex, false), [editing, draft, latex])

  useEffect(() => {
    if (!editing) {
      setPopoverCoords(null)
      return
    }
    const updateCoords = () => {
      const rect = wrapRef.current?.getBoundingClientRect()
      if (!rect) return
      const w = 336
      const h = popoverRef.current?.offsetHeight || (rendered.hasError ? 245 : 210)
      const x = Math.max(12, Math.min(window.innerWidth - w - 12, rect.left))
      const y =
        rect.bottom + 8 + h < window.innerHeight
          ? rect.bottom + 8
          : Math.max(12, rect.top - h - 8)
      setPopoverCoords((prev) =>
        prev && Math.abs(prev.x - x) < 0.5 && Math.abs(prev.y - y) < 0.5 ? prev : { x, y }
      )
    }
    updateCoords()
    let ro: ResizeObserver | null = null
    const raf = requestAnimationFrame(() => {
      updateCoords()
      syncInlineTextareaHeight()
      if (typeof ResizeObserver !== 'undefined' && popoverRef.current) {
        ro = new ResizeObserver(updateCoords)
        ro.observe(popoverRef.current)
      }
      const el = inputRef.current
      if (el) {
        el.focus()
        const len = el.value.length
        el.setSelectionRange(len, len)
      }
    })
    window.addEventListener('scroll', updateCoords, true)
    window.addEventListener('resize', updateCoords)
    return () => {
      cancelAnimationFrame(raf)
      ro?.disconnect()
      window.removeEventListener('scroll', updateCoords, true)
      window.removeEventListener('resize', updateCoords)
    }
  }, [editing, rendered.hasError, syncInlineTextareaHeight])

  const commit = useCallback(
    (nextValue: string, moveCursorAfter = true) => {
      const trimmed = nextValue.trim()
      setEditing(false)
      if (!trimmed) {
        deleteNode()
        return
      }
      initialLatexRef.current = trimmed
      if (trimmed !== latex) {
        updateAttributes({ latex: trimmed })
      }
      if (moveCursorAfter && typeof getPos === 'function') {
        const pos = getPos()
        if (typeof pos === 'number') {
          requestAnimationFrame(() => {
            if (editor.isDestroyed) return
            const target = Math.min(pos + node.nodeSize, editor.state.doc.content.size)
            editor.commands.focus()
            editor.commands.setTextSelection(target)
          })
        }
      }
    },
    [deleteNode, editor, getPos, latex, node.nodeSize, updateAttributes]
  )

  const cancelEdit = useCallback(() => {
    const initial = initialLatexRef.current
    setEditing(false)
    if (!initial.trim()) {
      deleteNode()
      return
    }
    setDraft(initial)
    if (typeof getPos === 'function') {
      const pos = getPos()
      if (typeof pos === 'number') {
        requestAnimationFrame(() => {
          if (editor.isDestroyed) return
          const target = Math.min(pos + node.nodeSize, editor.state.doc.content.size)
          editor.commands.focus()
          editor.commands.setTextSelection(target)
        })
      }
    }
  }, [deleteNode, editor, getPos, node.nodeSize])

  useEffect(() => {
    if (!editing) return
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as globalThis.Node
      if (
        wrapRef.current &&
        !wrapRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        commit(draft, false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [editing, draft, commit])

  return (
    <NodeViewWrapper
      as="span"
      ref={wrapRef}
      data-type="inline-math"
      data-latex={latex}
      className={`nb-inline-math ${selected ? 'is-selected' : ''} ${rendered.hasError ? 'has-error' : ''}`}
      contentEditable={false}
    >
      <span
        role="button"
        tabIndex={0}
        title="点击编辑行内公式"
        onClick={(e) => {
          e.stopPropagation()
          if (!editor.isEditable) return
          setEditing(true)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && editor.isEditable) {
            e.preventDefault()
            setEditing(true)
          }
        }}
        className="nb-inline-math-render"
      >
        {rendered.html ? (
          <span dangerouslySetInnerHTML={{ __html: rendered.html }} />
        ) : (
          <span className="nb-math-placeholder">空公式</span>
        )}
      </span>

      {editing &&
        popoverCoords &&
        createPortal(
          <div
            ref={popoverRef}
            style={{ position: 'fixed', left: `${popoverCoords.x}px`, top: `${popoverCoords.y}px`, zIndex: 40 }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <FloatingGlassSurface
              enabled={glassEnabled}
              blur={4}
              className="w-[336px] p-3"
            >
              <div className="mb-2 flex items-center justify-between text-[11px] opacity-75">
                <span className="inline-flex items-center gap-1 font-medium">
                  <Sigma className="h-3.5 w-3.5 text-[var(--nb-accent)]" /> 行内 LaTeX 公式
                </span>
                <span className="nb-glass-chip rounded-md px-1.5 py-0.5 text-[10px]">
                  Enter 确定 · Shift+Enter 换行
                </span>
              </div>
              <textarea
                ref={inputRef}
                rows={1}
                wrap="soft"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => {
                  const trimmed = draftRef.current.trim()
                  if (editor.isEditable && trimmed && trimmed !== latexRef.current) {
                    initialLatexRef.current = trimmed
                    updateAttributes({ latex: trimmed })
                  }
                }}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return
                  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault()
                    const trimmed = draft.trim()
                    if (editor.isEditable && trimmed && trimmed !== latex) {
                      initialLatexRef.current = trimmed
                      updateAttributes({ latex: trimmed })
                    }
                    ctx.triggerSave()
                    return
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    commit(draft, true)
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    cancelEdit()
                  }
                }}
                placeholder="例如: x_0, \frac{a}{b}, \alpha + \beta"
                className="nb-math-editor-textarea w-full resize-none rounded-xl border border-current/15 bg-black/[0.03] px-2.5 py-1.5 font-mono text-xs leading-relaxed text-[var(--nb-text)] outline-none placeholder:text-[var(--nb-muted)] focus:border-[var(--nb-accent)] dark:bg-white/[0.06]"
              />
              <div className="mt-2.5 flex min-h-8 items-center justify-between rounded-xl border border-current/10 bg-black/[0.03] px-2.5 py-1.5 dark:bg-white/[0.06]">
                <div className="max-h-36 min-w-0 flex-1 overflow-y-auto overflow-x-auto break-words text-sm">
                  {rendered.html ? (
                    <span dangerouslySetInnerHTML={{ __html: rendered.html }} />
                  ) : (
                    <span className="text-xs opacity-60">实时预览</span>
                  )}
                </div>
                <button
                  type="button"
                  title="删除公式"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setEditing(false)
                    deleteNode()
                  }}
                  className="ml-2 flex aspect-square h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full p-0 opacity-65 transition-colors hover:bg-red-500/12 hover:text-red-600 hover:opacity-100 dark:hover:text-red-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
              {rendered.hasError && (
                <div className="mt-1.5 text-[11px] text-red-600 dark:text-red-400">
                  LaTeX 语法未完成或有误，已启用温和容错预览
                </div>
              )}
            </FloatingGlassSurface>
          </div>,
          document.body
        )}
    </NodeViewWrapper>
  )
}

export const InlineMath = Node.create({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-latex') || el.textContent || '',
        renderHTML: (attrs) => ({ 'data-latex': attrs.latex || '' }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'span[data-type="inline-math"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'inline-math', class: 'nb-inline-math' })]
  },

  addNodeView() {
    return ReactNodeViewRenderer(InlineMathNodeView)
  },

  addInputRules() {
    return [
      new InputRule({
        find: /(?:^|[^\\$])\$([^$\n]+?)\$$/,
        handler: ({ state, range, match }) => {
          const full = match[0]
          const latex = match[1]?.trim()
          if (!latex) return
          const hasLeadingChar = full.length > 0 && full[0] !== '$'
          const from = hasLeadingChar ? range.from + 1 : range.from
          let to = range.to
          if (mathEditorRuntimeConfig.autoPairMath) {
            const $to = state.doc.resolve(to)
            if ($to.parentOffset < $to.parent.content.size && state.doc.textBetween(to, to + 1) === '$') {
              to += 1
            }
          }
          const node = this.type.create({ latex })
          state.tr.replaceWith(from, to, node)
        },
      }),
    ]
  },

  addProseMirrorPlugins() {
    const inlineMathType = this.type
    return [
      new Plugin({
        key: inlineMathPluginKey,
        props: {
          handleTextInput(view, from, to, text) {
            if (!view.editable || text !== '$') return false
            const { state } = view
            const $from = state.doc.resolve(from)
            // Never auto-pair inside code blocks or inline code marks
            if ($from.parent.type.name === 'codeBlock') return false
            if ($from.marks().some((m) => m.type.name === 'code')) return false

            // Ignore escaped \$
            const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc')
            if (textBefore.endsWith('\\')) return false

            const textAfter = $from.parent.textBetween($from.parentOffset, $from.parent.content.size, undefined, '\ufffc')

            // Case 1: Empty paired `$|$` -> typing second `$` converts empty paragraph to MathBlock!
            if (from === to && textBefore === '$' && textAfter === '$' && $from.parent.type.name === 'paragraph') {
              const mathBlockType = state.schema.nodes.mathBlock
              if (mathBlockType) {
                const blockPos = $from.before()
                const blockEnd = $from.after()
                const tr = state.tr.replaceWith(
                  blockPos,
                  blockEnd,
                  mathBlockType.create({ blockId: generateShortId('blk'), latex: '' })
                )
                view.dispatch(tr)
                return true
              }
            }

            // Case 2: Closing a paired `$...|$` -> convert immediately into inlineMath node!
            if (from === to && textAfter.startsWith('$')) {
              const lastOpenIdx = textBefore.lastIndexOf('$')
              if (lastOpenIdx !== -1 && (lastOpenIdx === 0 || textBefore[lastOpenIdx - 1] !== '\\')) {
                const inner = textBefore.slice(lastOpenIdx + 1)
                if (inner.trim().length > 0) {
                  const openDocPos = $from.start() + lastOpenIdx
                  const closeDocPos = from + 1
                  const tr = state.tr.replaceWith(
                    openDocPos,
                    closeDocPos,
                    inlineMathType.create({ latex: inner.trim() })
                  )
                  view.dispatch(tr)
                  return true
                }
              }
            }

            // Case 3: Auto-pair `$` -> `$|$` when enabled in config
            if (mathEditorRuntimeConfig.autoPairMath && from === to) {
              // If user just typed second `$` right after `$` at line start (without auto-pair), let $$ work naturally
              if (textBefore === '$' && $from.parent.type.name === 'paragraph' && textAfter.length === 0) {
                const mathBlockType = state.schema.nodes.mathBlock
                if (mathBlockType) {
                  const tr = state.tr.replaceWith(
                    $from.before(),
                    $from.after(),
                    mathBlockType.create({ blockId: generateShortId('blk'), latex: '' })
                  )
                  view.dispatch(tr)
                  return true
                }
              }

              // Check if there is already an unclosed `$` before cursor — if so, let normal input rule close it!
              let unescapedCount = 0
              for (let i = 0; i < textBefore.length; i++) {
                if (textBefore[i] === '\\') {
                  i++
                  continue
                }
                if (textBefore[i] === '$') unescapedCount++
              }
              if (unescapedCount % 2 === 1) {
                return false
              }

              const tr = state.tr.insertText('$$', from, to)
              tr.setSelection(TextSelection.create(tr.doc, from + 1))
              view.dispatch(tr)
              return true
            }

            // Also handle `$$` at start of empty paragraph when auto-pair is off
            if (!mathEditorRuntimeConfig.autoPairMath && from === to && textBefore === '$' && textAfter === '' && $from.parent.type.name === 'paragraph') {
              const mathBlockType = state.schema.nodes.mathBlock
              if (mathBlockType) {
                const tr = state.tr.replaceWith(
                  $from.before(),
                  $from.after(),
                  mathBlockType.create({ blockId: generateShortId('blk'), latex: '' })
                )
                view.dispatch(tr)
                return true
              }
            }

            return false
          },

          handleKeyDown(view, event) {
            if (!view.editable) return false
            // Dynamic inline math shortcut synced from Settings (`config.shortcuts.inline_math`)
            if (matchesShortcut(event, mathEditorRuntimeConfig.inlineMathShortcut)) {
              const { state } = view
              if (state.selection.$from.parent.type.name === 'codeBlock') return false
              event.preventDefault()
              const { from, to, empty } = state.selection
              const selectedText = empty ? '' : state.doc.textBetween(from, to, ' ')
              const node = inlineMathType.create({ latex: selectedText.trim() })
              const tr = state.tr.replaceWith(from, to, node)
              view.dispatch(tr)
              return true
            }

            if (event.key !== 'Backspace' || !mathEditorRuntimeConfig.autoPairMath) return false
            const { state } = view
            const { from, to, empty } = state.selection
            if (!empty) return false
            const $from = state.doc.resolve(from)
            if ($from.parent.type.name === 'codeBlock') return false
            const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 1), $from.parentOffset)
            const after = $from.parent.textBetween($from.parentOffset, Math.min($from.parent.content.size, $from.parentOffset + 1))
            if (before === '$' && after === '$') {
              const tr = state.tr.delete(from - 1, to + 1)
              view.dispatch(tr)
              return true
            }
            return false
          },
        },
      }),
    ]
  },
})

// ============================================================================
// MathBlock ($$...$$) Node + Click-to-Edit Live Preview Panel
// ============================================================================

const MATH_SNIPPETS = [
  { label: '分式', code: '\\frac{a}{b}' },
  { label: '求和', code: '\\sum_{k=1}^{n} ' },
  { label: '积分', code: '\\int_{a}^{b} f(x)\\,dx' },
  { label: '极限', code: '\\lim_{x \\to 0} ' },
  { label: '矩阵', code: '\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}' },
  { label: '分段', code: '\\begin{cases} x, & x \\ge 0 \\\\ -x, & x < 0 \\end{cases}' },
  { label: '对齐', code: '\\begin{aligned} a &= b + c \\\\ &= d \\end{aligned}' },
]

function MathBlockNodeView({ node, updateAttributes, editor, selected, deleteNode }: NodeViewProps) {
  const ctx = useEditorContext()
  const glassEnabled = ctx.config.appearance.liquid_glass_enabled
  const latex = String(node.attrs.latex ?? '')
  const bgColor = normalizeBgColor(node.attrs.bgColor)
  const isColored = bgColor !== 'default'
  const isCustomBg = isCustomHexColor(bgColor)
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined
  const [editing, setEditing] = useState(() => latex.trim().length === 0)
  const [hovered, setHovered] = useState(false)
  const [draft, setDraft] = useState(latex)
  const [copied, setCopied] = useState(false)
  const [colorPickerOpen, setColorPickerOpen] = useState(false)
  const [colorCoords, setColorCoords] = useState<{ x: number; y: number } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const colorBtnWrapRef = useRef<HTMLDivElement>(null)
  const colorPopoverRef = useRef<HTMLDivElement>(null)
  const initialBlockLatexRef = useRef(latex)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const latexRef = useRef(latex)
  latexRef.current = latex

  useEffect(() => {
    setDraft(latex)
    if (!editing) {
      initialBlockLatexRef.current = latex
    }
  }, [latex, editing])

  const flushBlockDraft = useCallback((): boolean => {
    if (!editor.isEditable || editor.isDestroyed) return false
    if (draftRef.current === latexRef.current) return false
    initialBlockLatexRef.current = draftRef.current
    updateAttributes({ latex: draftRef.current })
    return true
  }, [editor, updateAttributes])

  const hasPendingBlockDraft = useCallback((): boolean => {
    return draftRef.current !== latexRef.current
  }, [])

  useEffect(() => {
    return ctx.registerDraftFlusher(flushBlockDraft, hasPendingBlockDraft)
  }, [ctx.registerDraftFlusher, flushBlockDraft, hasPendingBlockDraft])

  const syncBlockTextareaHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.max(60, Math.min(480, el.scrollHeight))
    el.style.height = `${nextHeight}px`
    el.style.overflowY = el.scrollHeight > 480 ? 'auto' : 'hidden'
  }, [])

  useLayoutEffect(() => {
    if (!editing) return
    syncBlockTextareaHeight()
  }, [editing, draft, syncBlockTextareaHeight])

  useEffect(() => {
    if (!editing) return
    const el = textareaRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let lastWidth = el.clientWidth
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth
        syncBlockTextareaHeight()
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [editing, syncBlockTextareaHeight])

  useEffect(() => {
    if (!colorPickerOpen) {
      setColorCoords(null)
      return
    }
    const updateColorCoords = () => {
      const rect = colorBtnWrapRef.current?.getBoundingClientRect()
      if (!rect) return
      const w = 260
      const h = colorPopoverRef.current?.offsetHeight || 220
      const x = Math.max(12, Math.min(window.innerWidth - w - 12, rect.right - w))
      const y =
        rect.bottom + 8 + h < window.innerHeight
          ? rect.bottom + 8
          : Math.max(12, rect.top - h - 8)
      setColorCoords({ x, y })
    }
    updateColorCoords()
    const raf = requestAnimationFrame(updateColorCoords)
    const onDown = (e: MouseEvent) => {
      const target = e.target as globalThis.Node
      if (
        !colorBtnWrapRef.current?.contains(target) &&
        !colorPopoverRef.current?.contains(target)
      ) {
        setColorPickerOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setColorPickerOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', updateColorCoords, true)
    window.addEventListener('resize', updateColorCoords)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', updateColorCoords, true)
      window.removeEventListener('resize', updateColorCoords)
    }
  }, [colorPickerOpen])

  useEffect(() => {
    if (editing) {
      initialBlockLatexRef.current = latex
      requestAnimationFrame(() => {
        textareaRef.current?.focus()
      })
    }
  }, [editing])

  const commitBlockEdit = (nextLatex: string) => {
    initialBlockLatexRef.current = nextLatex
    if (nextLatex !== latex) {
      updateAttributes({ latex: nextLatex })
    }
    setEditing(false)
    editor.commands.focus()
  }

  const cancelBlockEdit = () => {
    const initial = initialBlockLatexRef.current
    setDraft(initial)
    setEditing(false)
    editor.commands.focus()
  }

  const rendered = useMemo(() => renderKatexSafe(editing ? draft : latex, true), [editing, draft, latex])

  const insertSnippet = (snippet: string) => {
    if (!editor.isEditable) return
    const el = textareaRef.current
    if (!el) {
      setDraft((prev) => prev + snippet)
      return
    }
    const start = el.selectionStart ?? draft.length
    const end = el.selectionEnd ?? draft.length
    const next = draft.slice(0, start) + snippet + draft.slice(end)
    setDraft(next)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(start + snippet.length, start + snippet.length)
    })
  }

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    try {
      await navigator.clipboard.writeText(draft)
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    } catch {
      ctx.onNotify?.('复制失败', 'warning')
    }
  }

  const colorClass = isColored ? (isCustomBg ? 'nb-bg-custom' : `nb-bg-${bgColor}`) : ''

  return (
    <NodeViewWrapper
      as="div"
      data-type="math-block"
      data-block-id={blockId}
      data-latex={latex}
      data-bg-color={bgColor}
      data-bg-tone={isCustomBg ? (isPastelHex(bgColor) ? 'pastel' : 'vivid') : undefined}
      style={isCustomBg ? ({ '--nb-custom-bg': bgColor } as CSSProperties) : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={`nb-math-block group ${colorClass} ${selected ? 'is-selected' : ''} ${editing ? 'is-editing' : ''} ${rendered.hasError ? 'has-error' : ''}`}
      contentEditable={false}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => {
          if (!editor.isEditable) return
          if (editing) {
            if (draft !== latex) {
              initialBlockLatexRef.current = draft
              updateAttributes({ latex: draft })
            }
            setEditing(false)
          } else {
            setEditing(true)
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && editor.isEditable) {
            e.preventDefault()
            setEditing(true)
          }
        }}
        className="nb-math-block-display"
        title={editing ? '点击收起源码编辑' : '点击编辑 LaTeX 公式源码'}
      >
        {rendered.html ? (
          <div className="nb-math-katex-wrap" dangerouslySetInnerHTML={{ __html: rendered.html }} />
        ) : (
          <div className="nb-math-block-empty">
            <Sigma className="h-4 w-4 opacity-60" />
            <span>点击输入独立 LaTeX 公式（支持矩阵、分块数组与多行对齐）</span>
          </div>
        )}
      </div>

      {(hovered || editing || colorPickerOpen) && (
        <div
          className="nb-math-block-hover-actions"
          style={{ opacity: 1 }}
          onClick={(e) => e.stopPropagation()}
        >
          <AdaptiveGlassButtonGroup
            glassEnabled={glassEnabled}
            material="clear"
            size="sm"
            aria-label="公式块操作"
          >
            {editor.isEditable && (
              <>
                <div ref={colorBtnWrapRef} className="inline-flex">
                  <AdaptiveGlassButtonGroupItem
                    active={colorPickerOpen || isColored}
                    title="公式块底色"
                    aria-label="公式块底色"
                    onClick={() => setColorPickerOpen((v) => !v)}
                    className="aspect-square !w-7 !px-0"
                  >
                    <Palette className="h-3.5 w-3.5" />
                  </AdaptiveGlassButtonGroupItem>
                </div>
                <AdaptiveGlassButtonGroupSeparator />
              </>
            )}
            <AdaptiveGlassButtonGroupItem
              title="复制 LaTeX 源码"
              aria-label="复制公式源码"
              onClick={handleCopy}
              className="aspect-square !w-7 !px-0"
            >
              {copied ? (
                <Check key="ok" className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <Copy key="cp" className="h-3.5 w-3.5" />
              )}
            </AdaptiveGlassButtonGroupItem>
            {editor.isEditable && (
              <>
                <AdaptiveGlassButtonGroupSeparator />
                <AdaptiveGlassButtonGroupItem
                  active={editing}
                  onClick={() => {
                    if (editing) {
                      commitBlockEdit(draft)
                    } else {
                      setEditing(true)
                    }
                  }}
                >
                  {editing ? '完成' : '编辑源码'}
                </AdaptiveGlassButtonGroupItem>
              </>
            )}
          </AdaptiveGlassButtonGroup>
        </div>
      )}

      {rendered.hasError && (
        <div className="px-3 pb-1.5 text-center text-[11px] text-[var(--nb-danger)]">
          公式语法存在未闭合或无法识别的命令，已使用温和容错标红显示（不会中断页面渲染）
        </div>
      )}

      {editing && editor.isEditable && (
        <div className="nb-math-editor-drawer" onMouseDown={(e) => e.stopPropagation()}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {MATH_SNIPPETS.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  onClick={() => insertSnippet(s.code)}
                  className="nb-glass-chip h-6 cursor-pointer rounded-full px-2.5 text-[11px] font-medium text-[var(--nb-text-secondary)] transition-colors hover:border-[var(--nb-accent)] hover:text-[var(--nb-accent)]"
                >
                  {s.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => deleteNode()}
                title="删除公式块"
                className="nb-glass-micro flex aspect-square h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full p-0 text-[var(--nb-muted)] hover:bg-red-500/12 hover:text-red-600 dark:hover:text-red-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
              <AdaptiveGlassButton
                glassEnabled={glassEnabled}
                material="tinted"
                size="sm"
                onClick={() => commitBlockEdit(draft)}
                className="h-8 bg-[var(--nb-accent)] px-3.5 text-xs text-[var(--nb-accent-contrast)]"
              >
                完成 (Ctrl+Enter)
              </AdaptiveGlassButton>
            </div>
          </div>

          <textarea
            ref={textareaRef}
            rows={2}
            wrap="soft"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              // Persist draft if user clicks outside drawer while still open
              if (editor.isEditable && draft !== latex) {
                initialBlockLatexRef.current = draft
                updateAttributes({ latex: draft })
              }
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault()
                if (editor.isEditable && draft !== latex) {
                  initialBlockLatexRef.current = draft
                  updateAttributes({ latex: draft })
                }
                ctx.triggerSave()
                return
              }
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault()
                commitBlockEdit(draft)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                cancelBlockEdit()
              }
            }}
            placeholder="输入 LaTeX 公式源码，例如：\sum_{n=1}^{\infty} \frac{1}{n^2} = \frac{\pi^2}{6}"
            className="nb-math-editor-textarea w-full resize-none rounded-xl border border-[var(--nb-border)] bg-[var(--nb-bg)] px-3 py-2 font-mono text-xs leading-relaxed text-[var(--nb-text)] outline-none focus:border-[var(--nb-accent)]"
          />
        </div>
      )}

      {colorPickerOpen &&
        colorCoords &&
        createPortal(
          <div
            ref={colorPopoverRef}
            style={{ position: 'fixed', left: `${colorCoords.x}px`, top: `${colorCoords.y}px`, zIndex: 40 }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <FloatingGlassSurface enabled={glassEnabled} blur={4} className="w-[260px] p-3">
              <BlockBgColorPalette
                value={bgColor}
                onSelect={(nextBg) => {
                  updateAttributes({ bgColor: nextBg })
                  setColorPickerOpen(false)
                }}
              />
            </FloatingGlassSurface>
          </div>,
          document.body
        )}
    </NodeViewWrapper>
  )
}

export const MathBlock = Node.create({
  name: 'mathBlock',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-latex') || el.textContent || '',
        renderHTML: (attrs) => ({ 'data-latex': attrs.latex || '' }),
      },
      bgColor: {
        default: 'default' as BlockBgColor,
        parseHTML: (el) => normalizeBgColor(el.getAttribute('data-bg-color')),
        renderHTML: (attrs) => {
          const val = normalizeBgColor(attrs.bgColor)
          if (val === 'default') return {}
          if (isCustomHexColor(val)) {
            return {
              'data-bg-color': val,
              'data-bg-tone': isPastelHex(val) ? 'pastel' : 'vivid',
              style: `--nb-custom-bg: ${val}`,
            }
          }
          return { 'data-bg-color': val }
        },
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-type="math-block"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    const val = HTMLAttributes['data-bg-color']
    const isColored = Boolean(val && val !== 'default')
    const colorCls = isColored
      ? isCustomHexColor(val)
        ? ' nb-bg-custom'
        : ` nb-bg-${val}`
      : ''
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'math-block', class: `nb-math-block${colorCls}` })]
  },

  addNodeView() {
    return ReactNodeViewRenderer(MathBlockNodeView)
  },

  addInputRules() {
    return [
      new InputRule({
        find: /^\$\$\s$/,
        handler: ({ state, range }) => {
          const $from = state.doc.resolve(range.from)
          if ($from.parent.type.name !== 'paragraph') return
          const blockPos = $from.before()
          const blockEnd = $from.after()
          state.tr.replaceWith(
            blockPos,
            blockEnd,
            this.type.create({ blockId: generateShortId('blk'), latex: '' })
          )
        },
      }),
    ]
  },
})
