import { useCallback, useEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { NodeSelection } from '@tiptap/pm/state'
import {
  Bold,
  Check,
  ChevronDown,
  Code,
  Highlighter,
  Italic,
  Link2,
  Palette,
  Sigma,
  Strikethrough,
  Underline,
  Unlink,
} from 'lucide-react'
import { useEditorContext } from '../EditorContext'
import { FloatingGlassSurface } from '../FloatingGlassSurface'
import {
  convertBlockAtPos,
  getActiveBlockPosition,
  type ConvertibleTarget,
} from '../extensions/blockConversions'

const TEXT_COLORS = [
  { label: '默认', value: '' },
  { label: '灰色', value: '#64748b' },
  { label: '棕色', value: '#92400e' },
  { label: '橙色', value: '#ea580c' },
  { label: '琥珀', value: '#b45309' },
  { label: '绿色', value: '#15803d' },
  { label: '蓝色', value: '#2563eb' },
  { label: '紫色', value: '#7c3aed' },
  { label: '粉色', value: '#db2777' },
  { label: '红色', value: '#dc2626' },
]

const HIGHLIGHT_COLORS = [
  { label: '清除高亮', value: '' },
  { label: '浅灰', value: 'rgba(148, 163, 184, 0.28)' },
  { label: '浅黄', value: 'rgba(250, 204, 21, 0.35)' },
  { label: '浅橙', value: 'rgba(251, 146, 60, 0.32)' },
  { label: '浅绿', value: 'rgba(52, 211, 153, 0.28)' },
  { label: '浅蓝', value: 'rgba(56, 189, 248, 0.28)' },
  { label: '浅紫', value: 'rgba(167, 139, 250, 0.30)' },
  { label: '浅粉', value: 'rgba(244, 114, 182, 0.28)' },
  { label: '浅红', value: 'rgba(248, 113, 113, 0.30)' },
]

const TURN_INTO_OPTIONS: ReadonlyArray<{ label: string; target: ConvertibleTarget }> = [
  { label: '正文段落', target: { kind: 'paragraph' } },
  { label: '标题 H1', target: { kind: 'heading', level: 1 } },
  { label: '标题 H2', target: { kind: 'heading', level: 2 } },
  { label: '标题 H3', target: { kind: 'heading', level: 3 } },
  { label: '标题 H4', target: { kind: 'heading', level: 4 } },
  { label: 'H1 折叠标题', target: { kind: 'toggleHeading', level: 1 } },
  { label: 'H2 折叠标题', target: { kind: 'toggleHeading', level: 2 } },
  { label: 'H3 折叠标题', target: { kind: 'toggleHeading', level: 3 } },
  { label: 'H4 折叠标题', target: { kind: 'toggleHeading', level: 4 } },
  { label: '普通折叠块', target: { kind: 'toggleBlock' } },
  { label: '引用块', target: { kind: 'blockquote' } },
  { label: '提示框 Callout', target: { kind: 'callout' } },
]

export interface SelectionBubbleMenuProps {
  editor: Editor
}

export function SelectionBubbleMenu({ editor }: SelectionBubbleMenuProps) {
  const ctx = useEditorContext()
  const [pos, setPos] = useState<{ x: number; y: number; visible: boolean }>({
    x: 0,
    y: 0,
    visible: false,
  })
  const [subPanel, setSubPanel] = useState<'none' | 'turnInto' | 'color' | 'link'>('none')
  const [linkDraft, setLinkDraft] = useState('')
  const barRef = useRef<HTMLDivElement>(null)

  const syncPosition = useCallback(() => {
    if (!editor.isEditable || editor.isDestroyed) {
      setPos((p) => (p.visible ? { ...p, visible: false } : p))
      return
    }
    const { selection } = editor.state
    if (
      selection.empty ||
      selection instanceof NodeSelection ||
      editor.isActive('codeBlock')
    ) {
      setPos((p) => (p.visible ? { ...p, visible: false } : p))
      setSubPanel('none')
      return
    }

    const domSel = window.getSelection()
    if (!domSel || domSel.rangeCount === 0 || domSel.isCollapsed) {
      setPos((p) => (p.visible ? { ...p, visible: false } : p))
      return
    }

    const rect = domSel.getRangeAt(0).getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      setPos((p) => (p.visible ? { ...p, visible: false } : p))
      return
    }

    const barWidth = 380
    const centerX = rect.left + rect.width / 2
    const x = Math.max(barWidth / 2 + 12, Math.min(window.innerWidth - barWidth / 2 - 12, centerX))
    const y = rect.top > 72 ? rect.top - 10 : rect.bottom + 46
    setPos({ x, y, visible: true })
  }, [editor])

  useEffect(() => {
    const onSelectionUpdate = () => {
      requestAnimationFrame(syncPosition)
    }
    editor.on('selectionUpdate', onSelectionUpdate)
    editor.on('transaction', onSelectionUpdate)
    return () => {
      editor.off('selectionUpdate', onSelectionUpdate)
      editor.off('transaction', onSelectionUpdate)
    }
  }, [editor, syncPosition])

  useEffect(() => {
    if (!pos.visible) return
    const handleOutside = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as globalThis.Node)) {
        setSubPanel('none')
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [pos.visible])

  if (!pos.visible) return null

  const openLinkInput = () => {
    if (subPanel === 'link') {
      setSubPanel('none')
      return
    }
    const currentHref = (editor.getAttributes('link').href as string | undefined) ?? ''
    setLinkDraft(currentHref)
    setSubPanel('link')
  }

  const applyLink = () => {
    const trimmed = linkDraft.trim()
    if (!trimmed) {
      editor.chain().focus().unsetLink().run()
    } else {
      const normalized = /^(https?:\/\/|mailto:|#)/i.test(trimmed) ? trimmed : `https://${trimmed}`
      editor.chain().focus().extendMarkRange('link').setLink({ href: normalized }).run()
    }
    setSubPanel('none')
  }

  const convertToInlineMath = () => {
    const { from, to } = editor.state.selection
    const selectedText = editor.state.doc.textBetween(from, to, ' ').trim()
    editor
      .chain()
      .focus()
      .insertContentAt({ from, to }, { type: 'inlineMath', attrs: { latex: selectedText } })
      .run()
    setSubPanel('none')
  }

  const btnCls = (active: boolean) =>
    `inline-flex h-7 w-7 items-center justify-center rounded-lg text-xs transition-colors ${
      active
        ? 'bg-blue-500/18 text-blue-600 dark:bg-blue-400/22 dark:text-blue-300'
        : 'text-neutral-700 hover:bg-black/6 dark:text-neutral-200 dark:hover:bg-white/10'
    }`

  return (
    <div
      ref={barRef}
      style={{
        position: 'fixed',
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        transform: 'translate(-50%, -100%)',
        zIndex: 55,
      }}
      onMouseDown={(e) => {
        // Keep editor selection intact unless focusing link input
        if ((e.target as HTMLElement).tagName !== 'INPUT') {
          e.preventDefault()
        }
      }}
    >
      <FloatingGlassSurface
        enabled={ctx.config.appearance.liquid_glass_enabled}
        blur={10}
        tint={0.88}
        className="flex items-center gap-0.5 rounded-2xl px-1.5 py-1"
      >
        {/* Turn-into dropdown trigger */}
        <button
          type="button"
          onClick={() => setSubPanel((p) => (p === 'turnInto' ? 'none' : 'turnInto'))}
          className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-neutral-700 hover:bg-black/6 dark:text-neutral-200 dark:hover:bg-white/10"
          title="转换当前块类型"
        >
          <span>转换</span>
          <ChevronDown className="h-3 w-3 opacity-70" />
        </button>

        <span className="mx-0.5 h-4 w-px bg-black/10 dark:bg-white/15" />

        <button
          type="button"
          title="加粗 (Ctrl+B)"
          onClick={() => editor.chain().focus().toggleBold().run()}
          className={btnCls(editor.isActive('bold'))}
        >
          <Bold className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="斜体 (Ctrl+I)"
          onClick={() => editor.chain().focus().toggleItalic().run()}
          className={btnCls(editor.isActive('italic'))}
        >
          <Italic className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="下划线 (Ctrl+U)"
          onClick={() => editor.chain().focus().toggleUnderline().run()}
          className={btnCls(editor.isActive('underline'))}
        >
          <Underline className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="删除线"
          onClick={() => editor.chain().focus().toggleStrike().run()}
          className={btnCls(editor.isActive('strike'))}
        >
          <Strikethrough className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="行内代码"
          onClick={() => editor.chain().focus().toggleCode().run()}
          className={btnCls(editor.isActive('code'))}
        >
          <Code className="h-3.5 w-3.5" />
        </button>

        <span className="mx-0.5 h-4 w-px bg-black/10 dark:bg-white/15" />

        <button
          type="button"
          title="转为行内公式 (Ctrl+Shift+E)"
          onClick={convertToInlineMath}
          className={btnCls(false)}
        >
          <Sigma className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          title="插入 / 编辑链接"
          onClick={openLinkInput}
          className={btnCls(editor.isActive('link') || subPanel === 'link')}
        >
          <Link2 className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          title="文字颜色与背景高亮"
          onClick={() => setSubPanel((p) => (p === 'color' ? 'none' : 'color'))}
          className={btnCls(subPanel === 'color' || editor.isActive('highlight'))}
        >
          <Palette className="h-3.5 w-3.5" />
        </button>
      </FloatingGlassSurface>

      {/* Sub-panel: Turn Into */}
      {subPanel === 'turnInto' && (
        <div className="mt-1.5">
          <FloatingGlassSurface
            enabled={ctx.config.appearance.liquid_glass_enabled}
            className="grid w-64 grid-cols-2 gap-0.5 p-1.5"
          >
            {TURN_INTO_OPTIONS.map((opt) => (
              <button
                key={opt.label}
                type="button"
                onClick={() => {
                  const active = getActiveBlockPosition(editor)
                  if (active) {
                    convertBlockAtPos(editor, active.pos, opt.target)
                  }
                  setSubPanel('none')
                }}
                className="rounded-lg px-2 py-1.5 text-left text-xs hover:bg-black/6 dark:hover:bg-white/10"
              >
                {opt.label}
              </button>
            ))}
          </FloatingGlassSurface>
        </div>
      )}

      {/* Sub-panel: Link Editor */}
      {subPanel === 'link' && (
        <div className="mt-1.5">
          <FloatingGlassSurface
            enabled={ctx.config.appearance.liquid_glass_enabled}
            className="flex w-72 items-center gap-1.5 p-2"
          >
            <input
              type="url"
              autoFocus
              value={linkDraft}
              onChange={(e) => setLinkDraft(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Enter') {
                  e.preventDefault()
                  applyLink()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setSubPanel('none')
                }
              }}
              placeholder="输入链接地址 https://..."
              className="min-w-0 flex-1 rounded-lg border border-neutral-300/80 bg-white/85 px-2 py-1 text-xs outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900"
            />
            <button
              type="button"
              title="应用链接"
              onClick={applyLink}
              className="rounded-lg bg-blue-600 p-1.5 text-white hover:bg-blue-500"
            >
              <Check className="h-3.5 w-3.5" />
            </button>
            {editor.isActive('link') && (
              <button
                type="button"
                title="移除链接"
                onClick={() => {
                  editor.chain().focus().unsetLink().run()
                  setSubPanel('none')
                }}
                className="rounded-lg p-1.5 text-rose-500 hover:bg-rose-500/12"
              >
                <Unlink className="h-3.5 w-3.5" />
              </button>
            )}
          </FloatingGlassSurface>
        </div>
      )}

      {/* Sub-panel: Text Color & Background Highlight */}
      {subPanel === 'color' && (
        <div className="mt-1.5">
          <FloatingGlassSurface
            enabled={ctx.config.appearance.liquid_glass_enabled}
            className="w-64 space-y-2.5 p-2.5"
          >
            <div>
              <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                <Palette className="h-3 w-3" /> 文字颜色
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {TEXT_COLORS.map((c) => (
                  <button
                    key={c.label}
                    type="button"
                    title={c.label}
                    onClick={() => {
                      if (!c.value) {
                        editor.chain().focus().unsetColor().run()
                      } else {
                        editor.chain().focus().setColor(c.value).run()
                      }
                      setSubPanel('none')
                    }}
                    className="flex h-7 items-center justify-center rounded-lg border border-black/10 text-xs font-bold transition-transform hover:scale-105 dark:border-white/15"
                    style={{ color: c.value || undefined }}
                  >
                    A
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                <Highlighter className="h-3 w-3" /> 背景高亮
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {HIGHLIGHT_COLORS.map((c) => (
                  <button
                    key={c.label}
                    type="button"
                    title={c.label}
                    onClick={() => {
                      if (!c.value) {
                        editor.chain().focus().unsetHighlight().run()
                      } else {
                        editor.chain().focus().setHighlight({ color: c.value }).run()
                      }
                      setSubPanel('none')
                    }}
                    className="flex h-7 items-center justify-center rounded-lg border border-black/10 text-[11px] transition-transform hover:scale-105 dark:border-white/15"
                    style={{ backgroundColor: c.value || undefined }}
                  >
                    {c.value ? 'A' : '×'}
                  </button>
                ))}
              </div>
            </div>
          </FloatingGlassSurface>
        </div>
      )}
    </div>
  )
}
