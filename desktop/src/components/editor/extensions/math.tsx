import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { InputRule, Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import katex from 'katex'
import { Check, Copy, Sigma, Trash2 } from 'lucide-react'
import { matchesShortcut } from '@/lib/shortcuts'
import { generateShortId } from '@/lib/utils'
import { useEditorContext } from '../EditorContext'
import { FloatingGlassSurface } from '../FloatingGlassSurface'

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
  const latex = String(node.attrs.latex ?? '')
  const [editing, setEditing] = useState(() => latex.length === 0)
  const [draft, setDraft] = useState(latex)
  const inputRef = useRef<HTMLInputElement>(null)
  const wrapRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    setDraft(latex)
  }, [latex])

  useEffect(() => {
    if (editing) {
      requestAnimationFrame(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
    }
  }, [editing])

  const commit = useCallback(
    (nextValue: string, moveCursorAfter = true) => {
      const trimmed = nextValue.trim()
      setEditing(false)
      if (!trimmed) {
        deleteNode()
        return
      }
      if (trimmed !== latex) {
        updateAttributes({ latex: trimmed })
      }
      if (moveCursorAfter && typeof getPos === 'function') {
        const pos = getPos()
        if (typeof pos === 'number') {
          requestAnimationFrame(() => {
            const target = Math.min(pos + node.nodeSize, editor.state.doc.content.size)
            editor.commands.focus()
            editor.commands.setTextSelection(target)
          })
        }
      }
    },
    [deleteNode, editor, getPos, latex, node.nodeSize, updateAttributes]
  )

  useEffect(() => {
    if (!editing) return
    const handleOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as globalThis.Node)) {
        commit(draft, false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [editing, draft, commit])

  const rendered = useMemo(() => renderKatexSafe(editing ? draft : latex, false), [editing, draft, latex])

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

      {editing && (
        <div
          className="absolute left-0 top-full z-50 mt-1.5"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <FloatingGlassSurface
            enabled={ctx.config.appearance.liquid_glass_enabled}
            className="w-80 p-2.5"
          >
            <div className="mb-1.5 flex items-center justify-between text-[11px] text-neutral-500 dark:text-neutral-400">
              <span className="inline-flex items-center gap-1 font-medium">
                <Sigma className="h-3.5 w-3.5" /> 行内 LaTeX 公式
              </span>
              <span>Enter 确认 · Esc 取消</span>
            </div>
            <input
              ref={inputRef}
              type="text"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value)
                updateAttributes({ latex: e.target.value })
              }}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commit(draft, true)
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  commit(draft, true)
                }
              }}
              placeholder="例如: x_0, \\frac{a}{b}, \\alpha + \\beta"
              className="w-full rounded-lg border border-neutral-300/80 bg-white/80 px-2.5 py-1.5 font-mono text-xs text-neutral-900 outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900/90 dark:text-neutral-100"
            />
            <div className="mt-2 flex min-h-8 items-center justify-between rounded-lg bg-black/[0.03] px-2.5 py-1.5 dark:bg-white/[0.05]">
              <div className="min-w-0 flex-1 overflow-x-auto text-sm">
                {rendered.html ? (
                  <span dangerouslySetInnerHTML={{ __html: rendered.html }} />
                ) : (
                  <span className="text-xs text-neutral-400">实时预览</span>
                )}
              </div>
              <button
                type="button"
                title="删除公式"
                onClick={() => {
                  setEditing(false)
                  deleteNode()
                }}
                className="ml-2 rounded p-1 text-neutral-400 hover:bg-rose-500/10 hover:text-rose-500"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
            {rendered.hasError && (
              <div className="mt-1 text-[11px] text-rose-500">
                LaTeX 语法未完成或有误，已启用温和容错预览
              </div>
            )}
          </FloatingGlassSurface>
        </div>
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
          // Preserve leading char if regex matched a non-$ prefix
          const hasLeadingChar = full.length > 0 && full[0] !== '$'
          const from = hasLeadingChar ? range.from + 1 : range.from
          const to = range.to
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
            if (text !== '$') return false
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
  const latex = String(node.attrs.latex ?? '')
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined
  const [editing, setEditing] = useState(() => latex.trim().length === 0)
  const [draft, setDraft] = useState(latex)
  const [copied, setCopied] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    setDraft(latex)
  }, [latex])

  useEffect(() => {
    if (editing) {
      requestAnimationFrame(() => {
        textareaRef.current?.focus()
      })
    }
  }, [editing])

  const rendered = useMemo(() => renderKatexSafe(editing ? draft : latex, true), [editing, draft, latex])

  const insertSnippet = (snippet: string) => {
    const el = textareaRef.current
    if (!el) {
      const next = draft + snippet
      setDraft(next)
      updateAttributes({ latex: next })
      return
    }
    const start = el.selectionStart ?? draft.length
    const end = el.selectionEnd ?? draft.length
    const next = draft.slice(0, start) + snippet + draft.slice(end)
    setDraft(next)
    updateAttributes({ latex: next })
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

  return (
    <NodeViewWrapper
      as="div"
      data-type="math-block"
      data-block-id={blockId}
      data-latex={latex}
      className={`nb-math-block group ${selected ? 'is-selected' : ''} ${editing ? 'is-editing' : ''} ${rendered.hasError ? 'has-error' : ''}`}
      contentEditable={false}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => {
          if (!editor.isEditable) return
          setEditing((v) => !v)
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

        <div className="nb-math-block-hover-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={handleCopy}
            title="复制 LaTeX 源码"
            className="rounded-md px-1.5 py-1 text-[11px] text-neutral-500 hover:bg-black/6 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/10 dark:hover:text-white"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => setEditing((v) => !v)}
            className="rounded-md px-2 py-0.5 text-[11px] font-medium text-neutral-500 hover:bg-black/6 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/10 dark:hover:text-white"
          >
            {editing ? '完成' : '编辑源码'}
          </button>
        </div>
      </div>

      {rendered.hasError && (
        <div className="px-3 pb-1.5 text-center text-[11px] text-rose-500">
          公式语法存在未闭合或无法识别的命令，已使用温和容错标红显示（不会中断页面渲染）
        </div>
      )}

      {editing && (
        <div className="nb-math-editor-drawer" onMouseDown={(e) => e.stopPropagation()}>
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1">
              {MATH_SNIPPETS.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  onClick={() => insertSnippet(s.code)}
                  className="rounded-md border border-neutral-200/80 bg-white/70 px-1.5 py-0.5 text-[11px] text-neutral-600 transition-colors hover:border-blue-400 hover:text-blue-600 dark:border-neutral-700 dark:bg-neutral-800/80 dark:text-neutral-300 dark:hover:border-blue-500 dark:hover:text-blue-400"
                >
                  {s.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => deleteNode()}
                title="删除公式块"
                className="rounded-md p-1 text-neutral-400 hover:bg-rose-500/10 hover:text-rose-500"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditing(false)
                  editor.commands.focus()
                }}
                className="rounded-md bg-blue-600 px-2.5 py-0.5 text-xs font-medium text-white hover:bg-blue-500"
              >
                完成 (Ctrl+Enter)
              </button>
            </div>
          </div>

          <textarea
            ref={textareaRef}
            rows={Math.min(8, Math.max(2, draft.split('\n').length))}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              updateAttributes({ latex: e.target.value })
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault()
                setEditing(false)
                editor.commands.focus()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setEditing(false)
                editor.commands.focus()
              }
            }}
            placeholder="输入 LaTeX 公式源码，例如：\sum_{n=1}^{\infty} \frac{1}{n^2} = \frac{\pi^2}{6}"
            className="w-full resize-y rounded-lg border border-neutral-300/90 bg-white px-3 py-2 font-mono text-xs leading-relaxed text-neutral-900 outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
          />
        </div>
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
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-type="math-block"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'math-block', class: 'nb-math-block' })]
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
