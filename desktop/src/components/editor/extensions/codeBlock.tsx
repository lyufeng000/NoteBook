import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight'
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { common, createLowlight } from 'lowlight'
import { Check, Copy, Hash, Palette, WrapText } from 'lucide-react'
import { isCustomHexColor, isPastelHex } from '@/lib/colors'
import type { BlockBgColor } from '@/lib/types'
import { generateShortId } from '@/lib/utils'
import { normalizeBgColor } from '../serializer'
import { BlockBgColorPalette } from '../menus/BlockColorPicker'
import { useEditorContext } from '../EditorContext'
import {
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
  AdaptiveGlassSelect,
  FloatingGlassSurface,
} from '../FloatingGlassSurface'
import { computeCodeBlockBackspace, computeCodeBlockIndent } from './codeBlockIndent'
import { LineHeightCache } from './codeBlockMetrics'

export { computeCodeBlockBackspace, computeCodeBlockIndent } from './codeBlockIndent'
export type {
  CodeBlockBackspaceOptions,
  CodeBlockIndentDirection,
  CodeBlockIndentOptions,
  CodeBlockIndentResult,
  CodeBlockTextEdit,
} from './codeBlockIndent'

export const nbLowlight = createLowlight(common)
const codeBlockDefaultsPluginKey = new PluginKey('nbCodeBlockDefaults')

const CODE_LANGUAGES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'plaintext', label: 'Plain Text' },
  { value: 'typescript', label: 'TypeScript' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'rust', label: 'Rust' },
  { value: 'python', label: 'Python' },
  { value: 'c', label: 'C' },
  { value: 'cpp', label: 'C++' },
  { value: 'csharp', label: 'C#' },
  { value: 'java', label: 'Java' },
  { value: 'go', label: 'Go' },
  { value: 'sql', label: 'SQL' },
  { value: 'bash', label: 'Bash / Shell' },
  { value: 'json', label: 'JSON' },
  { value: 'xml', label: 'HTML / XML' },
  { value: 'css', label: 'CSS' },
  { value: 'yaml', label: 'YAML' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'diff', label: 'Diff' },
]

const LANGUAGE_ALIAS_MAP: Record<string, string> = {
  text: 'plaintext',
  txt: 'plaintext',
  plain: 'plaintext',
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  rs: 'rust',
  py: 'python',
  py3: 'python',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  fish: 'bash',
  html: 'xml',
  htm: 'xml',
  xhtml: 'xml',
  svg: 'xml',
  yml: 'yaml',
  md: 'markdown',
}

export function normalizeCodeLanguage(raw: unknown): string {
  const key = String(raw ?? '').trim().toLowerCase()
  if (!key) return ''
  return LANGUAGE_ALIAS_MAP[key] ?? key
}

// Shared runtime config for tab indentation
export const codeBlockRuntimeConfig = {
  tabSize: 2 as 2 | 4,
  defaultLanguage: 'typescript',
  defaultLineNumbers: true,
  defaultWordWrap: false,
}

function CodeBlockNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const ctx = useEditorContext()
  const [copied, setCopied] = useState(false)
  const [colorPickerOpen, setColorPickerOpen] = useState(false)
  const [colorCoords, setColorCoords] = useState<{ x: number; y: number } | null>(null)
  const colorBtnWrapRef = useRef<HTMLDivElement>(null)
  const colorPopoverRef = useRef<HTMLDivElement>(null)
  const preRef = useRef<HTMLPreElement>(null)
  const [wrappedLineHeights, setWrappedLineHeights] = useState<number[] | null>(null)
  const lineHeightCacheRef = useRef<LineHeightCache | null>(null)
  const publishedLineHeightsRef = useRef<number[] | null>(null)
  const measureFrameRef = useRef<number | null>(null)
  const previousFontConfigRef = useRef<string | null>(null)

  const language =
    normalizeCodeLanguage(node.attrs.language) ||
    normalizeCodeLanguage(ctx.config.editor.default_code_language) ||
    'plaintext'
  const showLineNumbers =
    typeof node.attrs.showLineNumbers === 'boolean'
      ? node.attrs.showLineNumbers
      : ctx.config.editor.code_show_line_numbers
  const wrap =
    typeof node.attrs.wrap === 'boolean' ? node.attrs.wrap : ctx.config.editor.code_word_wrap
  const bgColor = normalizeBgColor(node.attrs.bgColor)
  const isColored = bgColor !== 'default'
  const isCustomBg = isCustomHexColor(bgColor)
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  useEffect(() => {
    if (!colorPickerOpen) {
      setColorCoords(null)
      return
    }
    const rect = colorBtnWrapRef.current?.getBoundingClientRect()
    if (rect) {
      const w = 260
      const h = 210
      const x = Math.max(12, Math.min(window.innerWidth - w - 12, rect.right - w))
      const y = rect.bottom + 8 + h < window.innerHeight ? rect.bottom + 8 : Math.max(12, rect.top - h)
      setColorCoords({ x, y })
    }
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
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [colorPickerOpen])

  const codeLines = useMemo(() => {
    const text = node.textContent || ''
    return text.split('\n')
  }, [node.textContent])
  const lineCount = Math.max(1, codeLines.length)

  const codeLinesRef = useRef(codeLines)
  codeLinesRef.current = codeLines
  const fontSizeRef = useRef(ctx.config.appearance.code_font_size)
  fontSizeRef.current = ctx.config.appearance.code_font_size
  const scheduleMeasureRef = useRef<((invalidateCache?: boolean) => void) | null>(null)

  useEffect(() => {
    const publishLineHeights = (next: number[] | null) => {
      const prev = publishedLineHeightsRef.current
      const unchanged =
        prev === next ||
        (prev !== null &&
          next !== null &&
          prev.length === next.length &&
          prev.every((height, index) => height === next[index]))
      if (!unchanged) {
        publishedLineHeightsRef.current = next
        setWrappedLineHeights(next)
      }
    }

    if (!showLineNumbers || !wrap) {
      publishLineHeights(null)
      scheduleMeasureRef.current = null
      return
    }
    const pre = preRef.current
    if (!pre) {
      publishLineHeights(null)
      scheduleMeasureRef.current = null
      return
    }

    const cache = (lineHeightCacheRef.current ??= new LineHeightCache())
    let disposed = false

    const measure = () => {
      if (disposed) return
      const lines = codeLinesRef.current
      const codeEl = pre.querySelector<HTMLElement>('code') ?? pre
      const rectWidth = codeEl.getBoundingClientRect().width
      const contentWidth = rectWidth > 0 ? rectWidth : codeEl.clientWidth
      if (contentWidth <= 0) return

      const cs = window.getComputedStyle(codeEl)
      const parsedLh = Number.parseFloat(cs.lineHeight)
      const baseLineH =
        Number.isFinite(parsedLh) && parsedLh > 0
          ? Math.round(parsedLh)
          : Math.round(fontSizeRef.current * 1.62)
      const signature = [
        contentWidth,
        baseLineH,
        cs.fontFamily,
        cs.fontSize,
        cs.lineHeight,
        cs.fontWeight,
        cs.fontStyle,
        cs.letterSpacing,
        cs.wordSpacing,
        cs.tabSize,
        cs.fontStretch,
        cs.fontKerning,
        cs.fontFeatureSettings,
        cs.fontVariantLigatures,
        cs.textTransform,
        cs.textRendering,
      ].join('\u001f')

      const { missing } = cache.resolve(lines, signature)
      if (missing.length > 0) {
        const measurer = document.createElement('div')
        measurer.setAttribute('aria-hidden', 'true')
        const ms = measurer.style
        ms.position = 'fixed'
        ms.visibility = 'hidden'
        ms.pointerEvents = 'none'
        ms.top = '-99999px'
        ms.left = '-99999px'
        ms.boxSizing = 'border-box'
        ms.width = `${contentWidth}px`
        ms.whiteSpace = 'pre-wrap'
        ms.wordBreak = 'break-word'
        ms.overflowWrap = 'break-word'
        ms.fontFamily = cs.fontFamily
        ms.fontSize = cs.fontSize
        ms.lineHeight = cs.lineHeight
        ms.fontWeight = cs.fontWeight
        ms.fontStyle = cs.fontStyle
        ms.letterSpacing = cs.letterSpacing
        ms.wordSpacing = cs.wordSpacing
        ms.tabSize = cs.tabSize
        ms.fontStretch = cs.fontStretch
        ms.fontKerning = cs.fontKerning
        ms.fontFeatureSettings = cs.fontFeatureSettings
        ms.fontVariantLigatures = cs.fontVariantLigatures
        ms.textTransform = cs.textTransform
        ms.textRendering = cs.textRendering

        const lineDivs = missing.map((line) => {
          const div = document.createElement('div')
          div.textContent = line.length > 0 ? line : '\u200b'
          measurer.appendChild(div)
          return div
        })

        document.body.appendChild(measurer)
        try {
          for (let i = 0; i < missing.length; i += 1) {
            const height = Math.max(baseLineH, Math.round(lineDivs[i].getBoundingClientRect().height))
            cache.record(missing[i], height)
          }
        } finally {
          measurer.remove()
        }
      }

      cache.prune(lines)
      const next = lines.map((line) => cache.get(line) ?? baseLineH)
      publishLineHeights(next)
    }

    const scheduleMeasure = (invalidateCache = false) => {
      if (invalidateCache) cache.reset()
      if (measureFrameRef.current !== null) return
      measureFrameRef.current = window.requestAnimationFrame(() => {
        measureFrameRef.current = null
        if (!disposed) measure()
      })
    }

    scheduleMeasureRef.current = scheduleMeasure
    scheduleMeasure()

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => scheduleMeasure()) : null
    observer?.observe(pre)

    const onFontsLoadingDone = () => scheduleMeasure(true)
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    fonts?.addEventListener('loadingdone', onFontsLoadingDone)

    return () => {
      disposed = true
      scheduleMeasureRef.current = null
      observer?.disconnect()
      fonts?.removeEventListener('loadingdone', onFontsLoadingDone)
      if (measureFrameRef.current !== null) {
        window.cancelAnimationFrame(measureFrameRef.current)
        measureFrameRef.current = null
      }
    }
  }, [showLineNumbers, wrap])

  useLayoutEffect(() => {
    if (!showLineNumbers || !wrap) return
    const fontConfigKey = `${ctx.config.appearance.code_font_size}|${ctx.config.appearance.code_font_family}`
    const fontConfigChanged =
      previousFontConfigRef.current !== null && previousFontConfigRef.current !== fontConfigKey
    previousFontConfigRef.current = fontConfigKey
    scheduleMeasureRef.current?.(fontConfigChanged)
  }, [
    showLineNumbers,
    wrap,
    codeLines,
    ctx.config.appearance.code_font_size,
    ctx.config.appearance.code_font_family,
  ])

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(node.textContent)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      ctx.onNotify?.('复制代码失败', 'warning')
    }
  }

  const glassEnabled = ctx.config.appearance.liquid_glass_enabled

  const colorClass = isColored ? (isCustomBg ? 'nb-bg-custom' : `nb-bg-${bgColor}`) : ''

  return (
    <NodeViewWrapper
      as="div"
      data-type="code-block"
      data-block-id={blockId}
      data-bg-color={bgColor}
      data-bg-tone={isCustomBg ? (isPastelHex(bgColor) ? 'pastel' : 'vivid') : undefined}
      style={isCustomBg ? ({ '--nb-custom-bg': bgColor } as CSSProperties) : undefined}
      className={`nb-code-block ${wrap ? 'is-wrapped' : ''} ${colorClass}`.trim()}
    >
      <div className="nb-code-block-header flex-wrap gap-2" contentEditable={false}>
        <AdaptiveGlassSelect
          glassEnabled={glassEnabled}
          label=""
          value={language}
          disabled={!editor.isEditable}
          onValueChange={(val) => val && updateAttributes({ language: normalizeCodeLanguage(val) })}
          options={CODE_LANGUAGES as unknown as Array<{ value: string; label: string }>}
          tempo="quick"
          className="nb-code-glass-select !w-auto min-w-[128px] max-w-full !gap-0"
        />

        <AdaptiveGlassButtonGroup
          glassEnabled={glassEnabled}
          material="clear"
          size="sm"
          aria-label="代码块控制"
        >
          <AdaptiveGlassButtonGroupItem
            active={showLineNumbers}
            title={showLineNumbers ? '隐藏行号' : '显示行号'}
            onClick={() => updateAttributes({ showLineNumbers: !showLineNumbers })}
          >
            <Hash className="h-3.5 w-3.5" />
            <span>行号</span>
          </AdaptiveGlassButtonGroupItem>

          <AdaptiveGlassButtonGroupItem
            active={wrap}
            title={wrap ? '取消自动换行' : '开启自动换行'}
            onClick={() => updateAttributes({ wrap: !wrap })}
          >
            <WrapText className="h-3.5 w-3.5" />
            <span>换行</span>
          </AdaptiveGlassButtonGroupItem>

          {editor.isEditable && (
            <div ref={colorBtnWrapRef} className="inline-flex">
              <AdaptiveGlassButtonGroupItem
                active={colorPickerOpen || isColored}
                title="代码块底色"
                aria-label="代码块底色"
                onClick={() => setColorPickerOpen((v) => !v)}
                className="aspect-square !w-7 !px-0"
              >
                <Palette className="h-3.5 w-3.5" />
              </AdaptiveGlassButtonGroupItem>
            </div>
          )}

          <AdaptiveGlassButtonGroupSeparator />

          <AdaptiveGlassButtonGroupItem
            title="一键复制代码"
            onClick={handleCopy}
          >
            {copied ? (
              <span key="copied" className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                <Check className="h-3.5 w-3.5" />
                <span>已复制</span>
              </span>
            ) : (
              <span key="copy" className="inline-flex items-center gap-1">
                <Copy className="h-3.5 w-3.5" />
                <span>复制</span>
              </span>
            )}
          </AdaptiveGlassButtonGroupItem>
        </AdaptiveGlassButtonGroup>
      </div>

      <div className="nb-code-block-body">
        {showLineNumbers && (
          <div className="nb-code-gutter" aria-hidden="true" contentEditable={false}>
            {Array.from({ length: lineCount }, (_, idx) => {
              const lineH = wrap && wrappedLineHeights?.[idx] ? wrappedLineHeights[idx] : undefined
              return (
                <span
                  key={idx}
                  className="nb-code-line-no"
                  style={lineH ? { height: `${lineH}px` } : undefined}
                >
                  {idx + 1}
                </span>
              )
            })}
          </div>
        )}
        <pre ref={preRef} className="nb-code-pre">
          <NodeViewContent as="code" className={`language-${language}`} />
        </pre>
      </div>

      {colorPickerOpen &&
        colorCoords &&
        createPortal(
          <div
            ref={colorPopoverRef}
            style={{ position: 'fixed', left: `${colorCoords.x}px`, top: `${colorCoords.y}px`, zIndex: 70 }}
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

export const NbCodeBlock = CodeBlockLowlight.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      language: {
        default: null as string | null,
        parseHTML: (el) => {
          const dataLang = el.getAttribute('data-language')
          if (dataLang) return normalizeCodeLanguage(dataLang) || null
          const codeEl = el.querySelector('code')
          if (codeEl) {
            for (const cls of Array.from(codeEl.classList)) {
              if (cls.startsWith('language-') && cls.length > 'language-'.length) {
                return normalizeCodeLanguage(cls.slice('language-'.length)) || null
              }
            }
          }
          return null
        },
        renderHTML: (attrs) => ({
          'data-language': attrs.language || codeBlockRuntimeConfig.defaultLanguage || 'plaintext',
        }),
      },
      showLineNumbers: {
        default: null as boolean | null,
        parseHTML: (el) => {
          const raw = el.getAttribute('data-line-numbers')
          if (raw === 'true') return true
          if (raw === 'false') return false
          return null
        },
        renderHTML: (attrs) =>
          typeof attrs.showLineNumbers === 'boolean'
            ? { 'data-line-numbers': attrs.showLineNumbers ? 'true' : 'false' }
            : {},
      },
      wrap: {
        default: null as boolean | null,
        parseHTML: (el) => {
          const raw = el.getAttribute('data-wrap')
          if (raw === 'true') return true
          if (raw === 'false') return false
          return null
        },
        renderHTML: (attrs) =>
          typeof attrs.wrap === 'boolean'
            ? { 'data-wrap': attrs.wrap ? 'true' : 'false' }
            : {},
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

  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockNodeView)
  },

  addProseMirrorPlugins() {
    const parentPlugins = this.parent?.() ?? []
    return [
      ...parentPlugins,
      new Plugin({
        key: codeBlockDefaultsPluginKey,
        appendTransaction(transactions, _oldState, newState) {
          if (!transactions.some((tr) => tr.docChanged)) return null
          const tr = newState.tr
          let modified = false
          newState.doc.descendants((node, pos) => {
            if (node.type.name === 'codeBlock' && !node.attrs.language) {
              tr.setNodeMarkup(pos, undefined, {
                ...node.attrs,
                language: codeBlockRuntimeConfig.defaultLanguage || 'plaintext',
              })
              modified = true
            }
            return true
          })
          if (!modified) return null
          tr.setMeta('addToHistory', false)
          return tr
        },
      }),
    ]
  },

  addKeyboardShortcuts() {
    const parentShortcuts = this.parent?.() ?? {}
    const blockTypeName = this.name

    const handleCodeBlockEnter = (editor: Parameters<NonNullable<typeof parentShortcuts.Enter>>[0]['editor']) => {
      const { selection, schema } = editor.state
      const { $from, $to } = selection
      if ($from.parent.type.name !== blockTypeName || !$from.sameParent($to)) {
        return false
      }

      const blockText = $from.parent.textContent
      const fromOffset = $from.parentOffset
      const toOffset = $to.parentOffset

      // Preserve triple-Enter at end of block (even on auto-indented blank lines) to exit back into body paragraph
      const trailingBlankMatch = blockText.match(/\n[ \t]*\n[ \t]*$/)
      if (selection.empty && fromOffset === blockText.length && trailingBlankMatch) {
        if (trailingBlankMatch[0] === '\n\n') {
          return parentShortcuts.Enter?.({ editor }) ?? false
        }
        const trimLen = trailingBlankMatch[0].length
        const cleanFrom = selection.from - trimLen
        const tr = editor.state.tr
        tr.delete(cleanFrom, selection.from)
        const afterCode = tr.selection.$from.after()
        const para = schema.nodes.paragraph.create({ blockId: generateShortId('blk') })
        tr.insert(afterCode, para)
        tr.setSelection(TextSelection.create(tr.doc, afterCode + 1))
        editor.view.dispatch(tr.scrollIntoView())
        return true
      }

      const lineStart = fromOffset <= 0 ? 0 : blockText.lastIndexOf('\n', fromOffset - 1) + 1
      const lineEndIdx = blockText.indexOf('\n', toOffset)
      const lineEnd = lineEndIdx === -1 ? blockText.length : lineEndIdx

      const textBeforeCursor = blockText.slice(lineStart, fromOffset)
      const textAfterCursor = blockText.slice(toOffset, lineEnd)
      const baseIndent = textBeforeCursor.match(/^[ \t]*/)?.[0] ?? ''
      const indentUnit = ' '.repeat(codeBlockRuntimeConfig.tabSize)

      const trimmedBefore = textBeforeCursor.trimEnd()
      const trimmedAfter = textAfterCursor.trimStart()
      const leadingSpacesAfter = textAfterCursor.length - trimmedAfter.length

      const lastChar = trimmedBefore.slice(-1)
      const nextChar = trimmedAfter.slice(0, 1)
      const isBracketPair =
        (lastChar === '{' && nextChar === '}') ||
        (lastChar === '[' && nextChar === ']') ||
        (lastChar === '(' && nextChar === ')')

      const trimmedLineStart = textBeforeCursor.trimStart()
      const isCommentLine =
        trimmedLineStart.startsWith('//') ||
        trimmedLineStart.startsWith('#') ||
        trimmedLineStart.startsWith('*')
      const opensBlock =
        !isCommentLine &&
        (lastChar === '{' || lastChar === '[' || lastChar === '(' || lastChar === ':')

      const tr = editor.state.tr
      if (isBracketPair) {
        const insert = `\n${baseIndent}${indentUnit}\n${baseIndent}`
        tr.replaceWith(selection.from, selection.to + leadingSpacesAfter, schema.text(insert))
        const caretPos = selection.from + 1 + baseIndent.length + indentUnit.length
        tr.setSelection(TextSelection.create(tr.doc, caretPos))
      } else {
        const nextIndent = opensBlock ? `${baseIndent}${indentUnit}` : baseIndent
        const insert = `\n${nextIndent}`
        tr.replaceWith(selection.from, selection.to, schema.text(insert))
        tr.setSelection(TextSelection.create(tr.doc, selection.from + insert.length))
      }

      editor.view.dispatch(tr.scrollIntoView())
      return true
    }

    const adjustCodeBlockIndent = (
      editor: Parameters<NonNullable<typeof parentShortcuts.Tab>>[0]['editor'],
      direction: 'indent' | 'outdent'
    ) => {
      const { selection, schema } = editor.state
      const { $from, $to } = selection
      if ($from.parent.type.name !== blockTypeName || !$from.sameParent($to)) {
        return false
      }

      const blockStart = $from.start()
      const result = computeCodeBlockIndent({
        text: $from.parent.textContent,
        from: $from.parentOffset,
        to: $to.parentOffset,
        direction,
        tabSize: codeBlockRuntimeConfig.tabSize,
        backward: selection.anchor > selection.head,
      })
      if (!result.changed) return true

      const tr = editor.state.tr
      // Apply back-to-front so every edit address remains in original block coordinates.
      for (let i = result.edits.length - 1; i >= 0; i -= 1) {
        const edit = result.edits[i]
        const editFrom = blockStart + edit.from
        const editTo = blockStart + edit.to
        if (editTo > editFrom) {
          if (edit.insert.length > 0) {
            tr.replaceWith(editFrom, editTo, schema.text(edit.insert))
          } else {
            tr.delete(editFrom, editTo)
          }
        } else if (edit.insert.length > 0) {
          tr.insert(editFrom, schema.text(edit.insert))
        }
      }

      const fromPos = blockStart + result.selection.from
      const toPos = blockStart + result.selection.to
      const anchorPos = result.selection.backward ? toPos : fromPos
      const headPos = result.selection.backward ? fromPos : toPos
      tr.setSelection(TextSelection.create(tr.doc, anchorPos, headPos))
      editor.view.dispatch(tr.scrollIntoView())
      return true
    }

    const handleCodeBlockBackspace = (
      editor: Parameters<NonNullable<typeof parentShortcuts.Tab>>[0]['editor']
    ) => {
      if (editor.view.composing) return false

      const { selection } = editor.state
      const { $from, $to } = selection
      if (!selection.empty || $from.parent.type.name !== blockTypeName || !$from.sameParent($to)) {
        return parentShortcuts.Backspace?.({ editor }) ?? false
      }

      const result = computeCodeBlockBackspace({
        text: $from.parent.textContent,
        from: $from.parentOffset,
        to: $to.parentOffset,
        tabSize: codeBlockRuntimeConfig.tabSize,
      })
      if (!result.changed || result.edits.length === 0) {
        return parentShortcuts.Backspace?.({ editor }) ?? false
      }

      const blockStart = $from.start()
      const tr = editor.state.tr
      for (let i = result.edits.length - 1; i >= 0; i -= 1) {
        const edit = result.edits[i]
        tr.delete(blockStart + edit.from, blockStart + edit.to)
      }
      tr.setSelection(TextSelection.create(tr.doc, blockStart + result.selection.from))
      editor.view.dispatch(tr.scrollIntoView())
      return true
    }

    return {
      ...parentShortcuts,
      Enter: ({ editor }) => handleCodeBlockEnter(editor),
      Backspace: ({ editor }) => handleCodeBlockBackspace(editor),
      Tab: ({ editor }) => adjustCodeBlockIndent(editor, 'indent'),
      'Shift-Tab': ({ editor }) => adjustCodeBlockIndent(editor, 'outdent'),
      'Mod-Enter': ({ editor }) => {
        if (!editor.isActive(blockTypeName)) return false
        return editor.commands.exitCode()
      },
    }
  },
}).configure({
  lowlight: nbLowlight,
  defaultLanguage: null,
})
