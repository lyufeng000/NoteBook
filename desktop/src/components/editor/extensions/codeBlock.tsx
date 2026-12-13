import { useMemo, useState } from 'react'
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight'
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { common, createLowlight } from 'lowlight'
import { Check, Copy, Hash, WrapText } from 'lucide-react'
import { useEditorContext } from '../EditorContext'
import {
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
  AdaptiveGlassSelect,
} from '../FloatingGlassSurface'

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

  const language = String(node.attrs.language || ctx.config.editor.default_code_language || 'plaintext')
  const showLineNumbers =
    typeof node.attrs.showLineNumbers === 'boolean'
      ? node.attrs.showLineNumbers
      : ctx.config.editor.code_show_line_numbers
  const wrap =
    typeof node.attrs.wrap === 'boolean' ? node.attrs.wrap : ctx.config.editor.code_word_wrap
  const blockId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : undefined

  const lineCount = useMemo(() => {
    const text = node.textContent || ''
    return Math.max(1, text.split('\n').length)
  }, [node.textContent])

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

  return (
    <NodeViewWrapper
      as="div"
      data-type="code-block"
      data-block-id={blockId}
      className={`nb-code-block ${wrap ? 'is-wrapped' : ''}`}
    >
      <div className="nb-code-block-header" contentEditable={false}>
        <AdaptiveGlassSelect
          glassEnabled={glassEnabled}
          label=""
          value={language}
          disabled={!editor.isEditable}
          onValueChange={(val) => val && updateAttributes({ language: val })}
          options={CODE_LANGUAGES as unknown as Array<{ value: string; label: string }>}
          tempo="quick"
          className="nb-code-glass-select !w-40 !gap-0"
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
            {Array.from({ length: lineCount }, (_, idx) => (
              <span key={idx} className="nb-code-line-no">
                {idx + 1}
              </span>
            ))}
          </div>
        )}
        <pre className="nb-code-pre">
          <NodeViewContent as="code" className={`language-${language}`} />
        </pre>
      </div>
    </NodeViewWrapper>
  )
}

export const NbCodeBlock = CodeBlockLowlight.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      language: {
        default: null as string | null,
        parseHTML: (el) =>
          el.getAttribute('data-language') ||
          el.querySelector('code')?.className.replace(/^language-/, '') ||
          null,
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
    return {
      ...this.parent?.(),
      Tab: ({ editor }) => {
        if (!editor.isActive('codeBlock')) return false
        const indent = ' '.repeat(codeBlockRuntimeConfig.tabSize)
        return editor.commands.insertContent(indent)
      },
      'Mod-Enter': ({ editor }) => {
        if (!editor.isActive('codeBlock')) return false
        return editor.commands.exitCode()
      },
    }
  },
}).configure({
  lowlight: nbLowlight,
  defaultLanguage: null,
})
