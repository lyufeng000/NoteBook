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
import { CustomColorControl } from '@/components/layout/CustomColorControl'
import { extractHexFromCssColor, hexToHighlightRgba } from '@/lib/colors'
import { useEditorContext } from '../EditorContext'
import {
  AdaptiveGlassButton,
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
  AdaptiveGlassInput,
  FloatingGlassSurface,
  GlassButtonGroupItem,
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuTrigger,
} from '../FloatingGlassSurface'
import {
  canConvertBlock,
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
  const glassEnabled = ctx.config.appearance.liquid_glass_enabled
  const [pos, setPos] = useState<{ x: number; y: number; visible: boolean }>({
    x: 0,
    y: 0,
    visible: false,
  })
  const [subPanel, setSubPanel] = useState<'none' | 'turnInto' | 'color' | 'link'>('none')
  const [turnMenuOpen, setTurnMenuOpen] = useState(false)
  const turnMenuOpenRef = useRef(turnMenuOpen)
  turnMenuOpenRef.current = turnMenuOpen
  const [linkDraft, setLinkDraft] = useState('')
  const barRef = useRef<HTMLDivElement>(null)
  const subPanelRef = useRef(subPanel)
  subPanelRef.current = subPanel
  const savedSelectionRef = useRef<{ from: number; to: number } | null>(null)

  const syncPosition = useCallback(() => {
    if (!editor.isEditable || editor.isDestroyed) {
      setPos((p) => (p.visible ? { ...p, visible: false } : p))
      return
    }
    const activeEl = document.activeElement
    const editingInsideBar = Boolean(activeEl && barRef.current?.contains(activeEl))
    const holdingMenu = turnMenuOpenRef.current || (editingInsideBar && (subPanelRef.current === 'color' || subPanelRef.current === 'link'))
    const { selection } = editor.state
    if (!selection.empty && !(selection instanceof NodeSelection) && !editor.isActive('codeBlock')) {
      savedSelectionRef.current = { from: selection.from, to: selection.to }
    } else if (holdingMenu) {
      return
    }

    if (
      selection.empty ||
      selection instanceof NodeSelection ||
      editor.isActive('codeBlock')
    ) {
      if (holdingMenu) {
        return
      }
      setPos((p) => (p.visible ? { ...p, visible: false } : p))
      setSubPanel('none')
      setTurnMenuOpen(false)
      return
    }

    if (!editor.isFocused && !holdingMenu) {
      setPos((p) => (p.visible ? { ...p, visible: false } : p))
      setSubPanel('none')
      setTurnMenuOpen(false)
      return
    }

    const domSel = window.getSelection()
    if (
      !domSel ||
      domSel.rangeCount === 0 ||
      domSel.isCollapsed ||
      (domSel.anchorNode && !editor.view.dom.contains(domSel.anchorNode))
    ) {
      if (holdingMenu) {
        return
      }
      setPos((p) => (p.visible ? { ...p, visible: false } : p))
      return
    }

    const rect = domSel.getRangeAt(0).getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      if (holdingMenu) {
        return
      }
      setPos((p) => (p.visible ? { ...p, visible: false } : p))
      return
    }

    const barWidth = Math.max(380, barRef.current?.offsetWidth || 420)
    const centerX = rect.left + rect.width / 2
    const x = Math.max(barWidth / 2 + 12, Math.min(window.innerWidth - barWidth / 2 - 12, centerX))
    // Avoid overlapping TableControls above table or clipping off viewport bottom on multi-line selections
    const inTable = editor.isActive('table')
    let y: number
    if (inTable && rect.bottom + 54 <= window.innerHeight - 16) {
      y = rect.bottom + 52
    } else if (rect.top > 76 && rect.top <= window.innerHeight - 16) {
      y = rect.top - 10
    } else if (rect.bottom + 54 <= window.innerHeight - 16) {
      y = rect.bottom + 52
    } else {
      y = Math.max(68, Math.min(window.innerHeight - 24, window.innerHeight * 0.28))
    }
    setPos({ x, y, visible: true })
  }, [editor])

  useEffect(() => {
    const onSelectionUpdate = () => {
      requestAnimationFrame(syncPosition)
    }
    editor.on('selectionUpdate', onSelectionUpdate)
    editor.on('transaction', onSelectionUpdate)
    window.addEventListener('scroll', onSelectionUpdate, true)
    window.addEventListener('resize', onSelectionUpdate)
    return () => {
      editor.off('selectionUpdate', onSelectionUpdate)
      editor.off('transaction', onSelectionUpdate)
      window.removeEventListener('scroll', onSelectionUpdate, true)
      window.removeEventListener('resize', onSelectionUpdate)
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

  const applyWithSavedSelection = (runOnChain: () => void) => {
    const saved = savedSelectionRef.current
    if (editor.state.selection.empty && saved) {
      const maxPos = editor.state.doc.content.size
      const from = Math.max(0, Math.min(maxPos, saved.from))
      const to = Math.max(from, Math.min(maxPos, saved.to))
      if (to > from) {
        editor.chain().focus().setTextSelection({ from, to }).run()
      }
    }
    runOnChain()
  }

  const applyLink = () => {
    const trimmed = linkDraft.trim()
    applyWithSavedSelection(() => {
      if (!trimmed) {
        editor.chain().focus().unsetLink().run()
      } else {
        const normalized = /^(https?:\/\/|mailto:|nb-page:\/\/|#)/i.test(trimmed)
          ? trimmed
          : `https://${trimmed}`
        editor.chain().focus().extendMarkRange('link').setLink({ href: normalized }).run()
      }
    })
    setSubPanel('none')
  }

  const currentTextColor = String(editor.getAttributes('textStyle').color ?? '')
  const currentHighlightColor = String(editor.getAttributes('highlight').color ?? '')
  const currentHighlightHex = extractHexFromCssColor(currentHighlightColor) ?? ''

  const canConvertInlineMath = editor.state.selection.$from.sameParent(editor.state.selection.$to)

  const convertToInlineMath = () => {
    const { selection } = editor.state
    if (!selection.$from.sameParent(selection.$to)) return
    const { from, to } = selection
    const selectedText = editor.state.doc.textBetween(from, to, ' ').trim()
    editor
      .chain()
      .focus()
      .insertContentAt({ from, to }, { type: 'inlineMath', attrs: { latex: selectedText } })
      .run()
    setSubPanel('none')
  }

  const activeBlock = getActiveBlockPosition(editor)
  const safeTurnIntoOptions = activeBlock
    ? TURN_INTO_OPTIONS.filter((opt) => canConvertBlock(activeBlock.node, opt.target))
    : []

  const handleTurnInto = (target: ConvertibleTarget) => {
    const active = getActiveBlockPosition(editor)
    if (active && canConvertBlock(active.node, target)) {
      convertBlockAtPos(editor, active.pos, target)
    }
    setSubPanel('none')
    setTurnMenuOpen(false)
  }

  const toolbarContent = (
    <AdaptiveGlassButtonGroup
      glassEnabled={glassEnabled}
      material="clear"
      size="sm"
      aria-label="文本格式工具栏"
    >
      {glassEnabled ? (
        <GlassDropdownMenuTrigger asChild>
          <GlassButtonGroupItem
            title="转换当前块类型"
            className={`px-2.5 ${turnMenuOpen ? 'bg-[var(--nb-accent-soft)] text-[var(--nb-accent-text)]' : ''}`}
          >
            <span>转换</span>
            <ChevronDown className="h-3 w-3 opacity-75" />
          </GlassButtonGroupItem>
        </GlassDropdownMenuTrigger>
      ) : (
        <AdaptiveGlassButtonGroupItem
          active={subPanel === 'turnInto'}
          onClick={() => setSubPanel((p) => (p === 'turnInto' ? 'none' : 'turnInto'))}
          title="转换当前块类型"
          className="px-2.5"
        >
          <span>转换</span>
          <ChevronDown className="h-3 w-3 opacity-75" />
        </AdaptiveGlassButtonGroupItem>
      )}

      <AdaptiveGlassButtonGroupSeparator />

      <AdaptiveGlassButtonGroupItem
        active={editor.isActive('bold')}
        title="加粗 (Ctrl+B)"
        aria-label="加粗"
        onClick={() => editor.chain().focus().toggleBold().run()}
        className="aspect-square !w-7 !px-0"
      >
        <Bold className="h-3.5 w-3.5" />
      </AdaptiveGlassButtonGroupItem>
      <AdaptiveGlassButtonGroupItem
        active={editor.isActive('italic')}
        title="斜体 (Ctrl+I)"
        aria-label="斜体"
        onClick={() => editor.chain().focus().toggleItalic().run()}
        className="aspect-square !w-7 !px-0"
      >
        <Italic className="h-3.5 w-3.5" />
      </AdaptiveGlassButtonGroupItem>
      <AdaptiveGlassButtonGroupItem
        active={editor.isActive('underline')}
        title="下划线 (Ctrl+U)"
        aria-label="下划线"
        onClick={() => editor.chain().focus().toggleUnderline().run()}
        className="aspect-square !w-7 !px-0"
      >
        <Underline className="h-3.5 w-3.5" />
      </AdaptiveGlassButtonGroupItem>
      <AdaptiveGlassButtonGroupItem
        active={editor.isActive('strike')}
        title="删除线"
        aria-label="删除线"
        onClick={() => editor.chain().focus().toggleStrike().run()}
        className="aspect-square !w-7 !px-0"
      >
        <Strikethrough className="h-3.5 w-3.5" />
      </AdaptiveGlassButtonGroupItem>
      <AdaptiveGlassButtonGroupItem
        active={editor.isActive('code')}
        title="行内代码"
        aria-label="行内代码"
        onClick={() => editor.chain().focus().toggleCode().run()}
        className="aspect-square !w-7 !px-0"
      >
        <Code className="h-3.5 w-3.5" />
      </AdaptiveGlassButtonGroupItem>

      <AdaptiveGlassButtonGroupSeparator />

      <AdaptiveGlassButtonGroupItem
        reveal="公式"
        title="转为行内公式"
        disabled={!canConvertInlineMath}
        onClick={convertToInlineMath}
      >
        <Sigma className="h-3.5 w-3.5" />
      </AdaptiveGlassButtonGroupItem>

      <AdaptiveGlassButtonGroupItem
        active={editor.isActive('link') || subPanel === 'link'}
        title="插入 / 编辑链接"
        aria-label="链接"
        onClick={openLinkInput}
        className="aspect-square !w-7 !px-0"
      >
        <Link2 className="h-3.5 w-3.5" />
      </AdaptiveGlassButtonGroupItem>

      <AdaptiveGlassButtonGroupItem
        active={subPanel === 'color' || editor.isActive('highlight')}
        title="文字颜色与背景高亮"
        aria-label="颜色与高亮"
        onClick={() => setSubPanel((p) => (p === 'color' ? 'none' : 'color'))}
        className="aspect-square !w-7 !px-0"
      >
        <Palette className="h-3.5 w-3.5" />
      </AdaptiveGlassButtonGroupItem>
    </AdaptiveGlassButtonGroup>
  )

  return (
    <div
      ref={barRef}
      style={{
        position: 'fixed',
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        transform: 'translate(-50%, -100%)',
        zIndex: 38,
      }}
      onMouseDown={(e) => {
        // Keep editor selection intact unless focusing an input or custom color picker control
        const targetEl = e.target as HTMLElement
        if (targetEl.tagName !== 'INPUT' && !targetEl.closest('[data-allow-focus="true"]')) {
          e.preventDefault()
        }
      }}
    >
      {glassEnabled ? (
        <GlassDropdownMenu
          open={turnMenuOpen}
          onOpenChange={setTurnMenuOpen}
          tempo="quick"
        >
          {toolbarContent}
          <GlassDropdownMenuContent
            align="start"
            className="nb-glass-dropdown-scroll z-[42] text-[13px]"
          >
            {safeTurnIntoOptions.length > 0 ? (
              safeTurnIntoOptions.map((opt) => (
                <GlassDropdownMenuItem
                  key={opt.label}
                  className="!h-7 shrink-0 rounded-xl px-3 text-[13px]"
                  onSelect={() => handleTurnInto(opt.target)}
                >
                  {opt.label}
                </GlassDropdownMenuItem>
              ))
            ) : (
              <div className="px-3 py-2 text-xs leading-relaxed opacity-60">
                该块包含独立内容，暂不支持无损转换为其他类型
              </div>
            )}
          </GlassDropdownMenuContent>
        </GlassDropdownMenu>
      ) : (
        toolbarContent
      )}

      {/* Sub-panel wrapper uses absolute positioning so opening a tall sub-panel
          never pushes the toolbar pill off the top edge of the viewport */}
      {(() => {
        const spaceAbove = pos.y - 54
        const spaceBelow = window.innerHeight - pos.y - 16
        const openSubPanelUpward = spaceAbove > spaceBelow && spaceAbove > 220
        const subPanelPositionCls = openSubPanelUpward
          ? 'absolute bottom-full left-1/2 mb-2 -translate-x-1/2'
          : 'absolute top-full left-1/2 mt-2 -translate-x-1/2'

        return (
          <>
            {/* Degraded Turn-Into Panel (only when Liquid Glass is disabled) */}
            {!glassEnabled && subPanel === 'turnInto' && (
              <div className={subPanelPositionCls}>
                <FloatingGlassSurface enabled={false} className={safeTurnIntoOptions.length > 0 ? 'grid w-64 grid-cols-2 gap-1 p-1.5' : 'w-64 p-2.5'}>
                  {safeTurnIntoOptions.length > 0 ? (
                    safeTurnIntoOptions.map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        onClick={() => handleTurnInto(opt.target)}
                        className="nb-glass-micro cursor-pointer rounded-xl px-2.5 py-1.5 text-left text-xs text-[var(--nb-text)]"
                      >
                        {opt.label}
                      </button>
                    ))
                  ) : (
                    <div className="text-xs leading-relaxed opacity-60">
                      该块包含独立内容，暂不支持无损转换为其他类型
                    </div>
                  )}
                </FloatingGlassSurface>
              </div>
            )}

            {/* Sub-panel: Link Editor (Official GlassCard + GlassInput + GlassButton) */}
            {subPanel === 'link' && (
              <div className={subPanelPositionCls}>
                <FloatingGlassSurface
                  enabled={glassEnabled}
                  className="flex w-80 items-center gap-2 p-2.5"
                >
            <AdaptiveGlassInput
              glassEnabled={glassEnabled}
              size="sm"
              autoFocus
              value={linkDraft}
              onValueChange={(v) => setLinkDraft(v)}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  applyLink()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setSubPanel('none')
                }
              }}
              placeholder="输入链接地址 https://..."
              className="min-w-0 flex-1"
            />
            <AdaptiveGlassButton
              glassEnabled={glassEnabled}
              material="tinted"
              size="sm"
              title="应用链接"
              onClick={applyLink}
              className="aspect-square !h-8 !w-8 !min-w-8 shrink-0 !px-0 bg-[var(--nb-accent)] text-[var(--nb-accent-contrast)]"
            >
              <Check className="h-3.5 w-3.5" />
            </AdaptiveGlassButton>
            {editor.isActive('link') && (
              <AdaptiveGlassButton
                glassEnabled={glassEnabled}
                size="sm"
                title="移除链接"
                onClick={() => {
                  applyWithSavedSelection(() => {
                    editor.chain().focus().extendMarkRange('link').unsetLink().run()
                  })
                  setSubPanel('none')
                }}
                className="aspect-square !h-8 !w-8 !min-w-8 shrink-0 !px-0 text-red-600 dark:text-red-400"
              >
                <Unlink className="h-3.5 w-3.5" />
              </AdaptiveGlassButton>
            )}
                </FloatingGlassSurface>
              </div>
            )}

            {/* Sub-panel: Text Color & Background Highlight (Official GlassCard) */}
            {subPanel === 'color' && (
              <div className={subPanelPositionCls}>
                <FloatingGlassSurface
                  enabled={glassEnabled}
                  className="nb-scroll max-h-[calc(100vh-120px)] w-72 space-y-3 overflow-y-auto p-3"
                >
            <div className="space-y-2">
              <div className="flex items-center gap-1 text-[11px] font-medium text-[var(--nb-muted)]">
                <Palette className="h-3 w-3" /> 文字颜色
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {TEXT_COLORS.map((c) => {
                  const isActive =
                    (!c.value && !currentTextColor) ||
                    (Boolean(c.value) &&
                      extractHexFromCssColor(currentTextColor) ===
                        extractHexFromCssColor(c.value))
                  return (
                    <button
                      key={c.label}
                      type="button"
                      title={c.label}
                      onClick={() => {
                        applyWithSavedSelection(() => {
                          if (!c.value) {
                            editor.chain().focus().unsetColor().run()
                          } else {
                            editor.chain().focus().setColor(c.value).run()
                          }
                        })
                        setSubPanel('none')
                      }}
                      className={`nb-glass-chip flex h-7 cursor-pointer items-center justify-center rounded-lg text-xs font-bold transition-transform hover:scale-105 ${
                        isActive ? 'ring-2 ring-[var(--nb-accent)] ring-offset-1 dark:ring-offset-neutral-900' : ''
                      }`}
                      style={{ color: c.value || undefined }}
                    >
                      A
                    </button>
                  )
                })}
              </div>
              <CustomColorControl
                compact
                bucket="text"
                label="自定义文字颜色"
                value={currentTextColor}
                defaultHex="#e11d48"
                onApply={(hex) => {
                  applyWithSavedSelection(() => {
                    editor.chain().focus().setColor(hex).run()
                  })
                  setSubPanel('none')
                }}
              />
            </div>

            <div className="space-y-2 border-t border-current/10 pt-2.5">
              <div className="flex items-center gap-1 text-[11px] font-medium text-[var(--nb-muted)]">
                <Highlighter className="h-3 w-3" /> 背景高亮
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {HIGHLIGHT_COLORS.map((c) => (
                  <button
                    key={c.label}
                    type="button"
                    title={c.label}
                    onClick={() => {
                      applyWithSavedSelection(() => {
                        if (!c.value) {
                          editor.chain().focus().unsetHighlight().run()
                        } else {
                          editor.chain().focus().setHighlight({ color: c.value }).run()
                        }
                      })
                      setSubPanel('none')
                    }}
                    className={`flex h-7 cursor-pointer items-center justify-center rounded-lg border border-[var(--nb-border)] text-[11px] transition-transform hover:scale-105 ${
                      (!c.value && !currentHighlightColor) ||
                      (Boolean(c.value) && currentHighlightColor === c.value)
                        ? 'ring-2 ring-[var(--nb-accent)] ring-offset-1 dark:ring-offset-neutral-900'
                        : ''
                    }`}
                    style={{ backgroundColor: c.value || undefined }}
                  >
                    {c.value ? 'A' : '×'}
                  </button>
                ))}
              </div>
              <CustomColorControl
                compact
                bucket="highlight"
                label="自定义高亮颜色"
                value={currentHighlightHex}
                defaultHex="#facc15"
                onApply={(hex) => {
                  applyWithSavedSelection(() => {
                    editor.chain().focus().setHighlight({ color: hexToHighlightRgba(hex, 0.34) }).run()
                  })
                  setSubPanel('none')
                }}
              />
            </div>
                </FloatingGlassSurface>
              </div>
            )}
          </>
        )
      })()}
    </div>
  )
}
