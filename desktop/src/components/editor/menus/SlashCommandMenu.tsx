import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import {
  ChevronRight,
  Code2,
  FileCode2,
  FilePlus2,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Image as ImageIcon,
  Link2,
  List,
  ListOrdered,
  ListTree,
  MessageSquareQuote,
  Minus,
  Pilcrow,
  Sigma,
  Sparkles,
  Table2,
  Type,
} from 'lucide-react'
import { generateShortId } from '@/lib/utils'
import { useEditorContext } from '../EditorContext'
import { FloatingGlassSurface } from '../FloatingGlassSurface'
import { insertToggleAtSelection } from '../extensions/toggleBlocks'
import { requestOpenSubpagePicker } from '../extensions/subpageLink'
import { insertPastedBlockNodes } from '../pasteInsertion'
import { createDefaultHtmlEmbedProps } from '../serializer'

interface SlashItem {
  id: string
  category: string
  label: string
  description: string
  keywords: string[]
  icon: React.ReactNode
  action: (editor: Editor, range?: { from: number; to: number } | null) => void | Promise<void>
  handlesRange?: boolean
}

interface SlashState {
  open: boolean
  query: string
  range: { from: number; to: number } | null
  x: number
  y: number
}

export interface SlashCommandMenuProps {
  editor: Editor
}

export function SlashCommandMenu({ editor }: SlashCommandMenuProps) {
  const ctx = useEditorContext()
  const [slash, setSlash] = useState<SlashState>({
    open: false,
    query: '',
    range: null,
    x: 0,
    y: 0,
  })
  const [selectedIndex, setSelectedIndex] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const pageIdRef = useRef(ctx.pageId)
  pageIdRef.current = ctx.pageId
  const anchorFromRef = useRef<number | null>(null)
  const dismissedAnchorRef = useRef<{ parentStart: number; from: number } | null>(null)
  const suppressMouseHoverRef = useRef(false)

  const insertBlockJsonSafely = useCallback(
    (ed: Editor, rawNodes: Record<string, unknown> | Array<Record<string, unknown>>, targetPos?: number) => {
      if (ed.isDestroyed || !ed.isEditable) return
      const arr = Array.isArray(rawNodes) ? rawNodes : [rawNodes]
      const pmNodes = arr
        .map((n) => {
          try {
            return ed.state.schema.nodeFromJSON(n)
          } catch {
            return null
          }
        })
        .filter((n): n is NonNullable<typeof n> => n !== null)
      if (pmNodes.length === 0) return
      const tr = insertPastedBlockNodes(ed.state, pmNodes, targetPos)
      ed.view.focus()
      ed.view.dispatch(tr.scrollIntoView())
    },
    []
  )

  const isInsideToggleSummary = (ed: Editor): boolean => {
    const { $from } = ed.state.selection
    for (let d = $from.depth; d > 0; d--) {
      if ($from.node(d).type.name === 'toggleSummary') return true
    }
    return false
  }

  const items = useMemo<SlashItem[]>(
    () => [
      {
        id: 'paragraph',
        category: '基础块',
        label: '正文段落',
        description: '普通文本段落',
        keywords: ['p', 'text', 'paragraph', 'duanluo', '文本', '段落'],
        icon: <Pilcrow className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, { type: 'paragraph', attrs: { blockId: generateShortId('blk') }, content: [] })
            return
          }
          ed.chain().focus().setParagraph().run()
        },
      },
      {
        id: 'h1',
        category: '基础块',
        label: '一级标题 H1',
        description: '大标题 (# )',
        keywords: ['h1', 'heading1', 'title', '标题', '一级'],
        icon: <Heading1 className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, { type: 'heading', attrs: { blockId: generateShortId('blk'), level: 1 }, content: [] })
            return
          }
          ed.chain().focus().setHeading({ level: 1 }).run()
        },
      },
      {
        id: 'h2',
        category: '基础块',
        label: '二级标题 H2',
        description: '章节标题 (## )',
        keywords: ['h2', 'heading2', '标题', '二级'],
        icon: <Heading2 className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, { type: 'heading', attrs: { blockId: generateShortId('blk'), level: 2 }, content: [] })
            return
          }
          ed.chain().focus().setHeading({ level: 2 }).run()
        },
      },
      {
        id: 'h3',
        category: '基础块',
        label: '三级标题 H3',
        description: '小节标题 (### )',
        keywords: ['h3', 'heading3', '标题', '三级'],
        icon: <Heading3 className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, { type: 'heading', attrs: { blockId: generateShortId('blk'), level: 3 }, content: [] })
            return
          }
          ed.chain().focus().setHeading({ level: 3 }).run()
        },
      },
      {
        id: 'h4',
        category: '基础块',
        label: '四级标题 H4',
        description: '细目标题 (#### )',
        keywords: ['h4', 'heading4', '标题', '四级'],
        icon: <Heading4 className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, { type: 'heading', attrs: { blockId: generateShortId('blk'), level: 4 }, content: [] })
            return
          }
          ed.chain().focus().setHeading({ level: 4 }).run()
        },
      },
      {
        id: 'toggle_h1',
        category: '折叠结构',
        label: 'H1 可折叠标题',
        description: '支持多层嵌套与懒渲染 (># )',
        keywords: ['th1', 'toggle', 'heading', 'fold', 'zhedie', '折叠标题', '一级折叠'],
        icon: <ChevronRight className="h-4 w-4" />,
        handlesRange: true,
        action: (ed, range) => {
          insertToggleAtSelection(ed, { isHeading: true, level: 1, deleteRange: range })
        },
      },
      {
        id: 'toggle_h2',
        category: '折叠结构',
        label: 'H2 可折叠标题',
        description: '章节级折叠容器 (>## )',
        keywords: ['th2', 'toggle', 'heading', 'fold', 'zhedie', '折叠标题', '二级折叠'],
        icon: <ChevronRight className="h-4 w-4" />,
        handlesRange: true,
        action: (ed, range) => {
          insertToggleAtSelection(ed, { isHeading: true, level: 2, deleteRange: range })
        },
      },
      {
        id: 'toggle_h3',
        category: '折叠结构',
        label: 'H3 可折叠标题',
        description: '小节级折叠容器 (>### )',
        keywords: ['th3', 'toggle', 'heading', 'fold', 'zhedie', '折叠标题', '三级折叠'],
        icon: <ChevronRight className="h-4 w-4" />,
        handlesRange: true,
        action: (ed, range) => {
          insertToggleAtSelection(ed, { isHeading: true, level: 3, deleteRange: range })
        },
      },
      {
        id: 'toggle_h4',
        category: '折叠结构',
        label: 'H4 可折叠标题',
        description: '细目级折叠容器 (>#### )',
        keywords: ['th4', 'toggle', 'heading', 'fold', 'zhedie', '折叠标题', '四级折叠'],
        icon: <ChevronRight className="h-4 w-4" />,
        handlesRange: true,
        action: (ed, range) => {
          insertToggleAtSelection(ed, { isHeading: true, level: 4, deleteRange: range })
        },
      },
      {
        id: 'toggle_plain',
        category: '折叠结构',
        label: '普通折叠块 Toggle',
        description: '适合例题与解析折叠 (>> )',
        keywords: ['toggle', 'fold', 'details', 'zhedie', '折叠块', '折叠'],
        icon: <ChevronRight className="h-4 w-4" />,
        handlesRange: true,
        action: (ed, range) => {
          insertToggleAtSelection(ed, { isHeading: false, deleteRange: range })
        },
      },
      {
        id: 'math_block',
        category: '公式与代码',
        label: '独立公式块 LaTeX ($$)',
        description: 'KaTeX 居中块级公式，支持矩阵与温和容错',
        keywords: ['math', 'latex', 'katex', 'equation', 'formula', '$$', '公式', '数学'],
        icon: <Sigma className="h-4 w-4" />,
        action: (ed) => {
          insertBlockJsonSafely(ed, {
            type: 'mathBlock',
            attrs: { blockId: generateShortId('blk'), latex: '' },
          })
        },
      },
      {
        id: 'inline_math',
        category: '公式与代码',
        label: '行内公式 ($...$)',
        description: '在句子中嵌入 KaTeX 行内公式',
        keywords: ['inline', 'math', 'latex', '$', '行内公式'],
        icon: <Type className="h-4 w-4" />,
        action: (ed) => {
          ed.chain().focus().insertContent({ type: 'inlineMath', attrs: { latex: '' } }).run()
        },
      },
      {
        id: 'code_block',
        category: '公式与代码',
        label: '代码块 Code',
        description: '语法高亮、语言切换、行号与一键复制',
        keywords: ['code', 'pre', 'snippet', 'daima', '代码'],
        icon: <Code2 className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, {
              type: 'codeBlock',
              attrs: {
                blockId: generateShortId('blk'),
                language: ctx.config.editor.default_code_language || 'typescript',
              },
              content: [],
            })
            return
          }
          ed.chain()
            .focus()
            .setCodeBlock({ language: ctx.config.editor.default_code_language || 'typescript' })
            .run()
        },
      },
      {
        id: 'html_embed',
        category: '特色模块',
        label: '自定义范围 HTML 挂载块',
        description: '沙箱隔离 iframe · 响应式比例 · 一键生成模板',
        keywords: ['html', 'embed', 'iframe', 'widget', 'sandbox', '可视化', '网页', '挂载'],
        icon: <FileCode2 className="h-4 w-4 text-[var(--nb-accent)]" />,
        action: async (ed) => {
          const originPageId = pageIdRef.current
          const targetPos = ed.state.selection.from
          const defaultAspect = ctx.config.advanced.html_default_aspect_ratio || '16:9'
          let html = ''
          try {
            html = await ctx.onGenerateHtmlTemplate({
              title: '交互式 HTML 组件',
              width_mode: 'content_pct',
              width_pct: 100,
              height_mode: 'aspect_ratio',
              aspect_ratio: defaultAspect,
              theme: ctx.resolvedTheme,
            })
          } catch {
            html = ''
          }
          if (ed.isDestroyed || pageIdRef.current !== originPageId) return
          insertBlockJsonSafely(
            ed,
            {
              type: 'htmlEmbed',
              attrs: {
                blockId: generateShortId('blk'),
                htmlEmbed: createDefaultHtmlEmbedProps({
                  title: '交互式 HTML 组件',
                  aspect_ratio: defaultAspect,
                  html,
                  view_mode: 'preview',
                }),
              },
            },
            targetPos
          )
        },
      },
      {
        id: 'table',
        category: '表格与媒体',
        label: '普通表格 Table',
        description: '支持表头行、调列宽、行内富文本与 LaTeX 公式',
        keywords: ['table', 'grid', 'biaoge', '表格'],
        icon: <Table2 className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            const makeCell = (type: 'tableHeader' | 'tableCell') => ({
              type,
              content: [{ type: 'paragraph', attrs: { blockId: generateShortId('blk') }, content: [] }],
            })
            insertBlockJsonSafely(ed, {
              type: 'table',
              attrs: { blockId: generateShortId('blk') },
              content: [
                { type: 'tableRow', content: [makeCell('tableHeader'), makeCell('tableHeader'), makeCell('tableHeader')] },
                { type: 'tableRow', content: [makeCell('tableCell'), makeCell('tableCell'), makeCell('tableCell')] },
                { type: 'tableRow', content: [makeCell('tableCell'), makeCell('tableCell'), makeCell('tableCell')] },
              ],
            })
            return
          }
          ed.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
        },
      },
      {
        id: 'image',
        category: '表格与媒体',
        label: '图片块 Image',
        description: '上传/粘贴截屏去重入库，支持拖拽宽度',
        keywords: ['image', 'img', 'photo', 'pic', 'tupian', '图片'],
        icon: <ImageIcon className="h-4 w-4" />,
        action: () => {
          ctx.onRequestInsertImage()
        },
      },
      {
        id: 'callout',
        category: '排版增强',
        label: '提示框 Callout',
        description: '带图标与底色的嵌套容器，突出要点',
        keywords: ['callout', 'tip', 'note', 'alert', 'tishi', '提示'],
        icon: <Sparkles className="h-4 w-4" />,
        action: (ed) => {
          insertBlockJsonSafely(ed, {
            type: 'callout',
            attrs: { blockId: generateShortId('blk'), icon: '✦', bgColor: 'default' },
            content: [{ type: 'paragraph', attrs: { blockId: generateShortId('blk') }, content: [] }],
          })
        },
      },
      {
        id: 'quote',
        category: '排版增强',
        label: '引用块 Quote（可选浅底色）',
        description: '适合总结归纳与易错提醒',
        keywords: ['quote', 'blockquote', 'yinyong', '引用'],
        icon: <MessageSquareQuote className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, {
              type: 'blockquote',
              attrs: { blockId: generateShortId('blk'), bgColor: 'default' },
              content: [{ type: 'paragraph', attrs: { blockId: generateShortId('blk') }, content: [] }],
            })
            return
          }
          ed.chain().focus().toggleBlockquote().run()
        },
      },
      {
        id: 'quote_yellow',
        category: '排版增强',
        label: '浅黄底色引用块',
        description: '突出重点与易错点',
        keywords: ['quote', 'yellow', 'highlight', '易错', '浅黄引用'],
        icon: <MessageSquareQuote className="h-4 w-4 text-amber-500" />,
        action: (ed) => {
          insertBlockJsonSafely(ed, {
            type: 'blockquote',
            attrs: { blockId: generateShortId('blk'), bgColor: 'yellow' },
            content: [{ type: 'paragraph', attrs: { blockId: generateShortId('blk') }, content: [] }],
          })
        },
      },
      {
        id: 'bullet_list',
        category: '排版增强',
        label: '无序列表',
        description: '项目符号列表 (- )',
        keywords: ['ul', 'bullet', 'list', 'liebiao', '无序列表'],
        icon: <List className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, {
              type: 'bulletList',
              attrs: { blockId: generateShortId('blk') },
              content: [{ type: 'listItem', content: [{ type: 'paragraph', attrs: { blockId: generateShortId('blk') }, content: [] }] }],
            })
            return
          }
          ed.chain().focus().toggleBulletList().run()
        },
      },
      {
        id: 'ordered_list',
        category: '排版增强',
        label: '有序列表',
        description: '数字编号列表 (1. )',
        keywords: ['ol', 'ordered', 'number', 'list', '有序列表'],
        icon: <ListOrdered className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, {
              type: 'orderedList',
              attrs: { blockId: generateShortId('blk') },
              content: [{ type: 'listItem', content: [{ type: 'paragraph', attrs: { blockId: generateShortId('blk') }, content: [] }] }],
            })
            return
          }
          ed.chain().focus().toggleOrderedList().run()
        },
      },
      {
        id: 'divider',
        category: '排版增强',
        label: '分割线 Divider',
        description: '水平语义分割线 (---)',
        keywords: ['hr', 'divider', 'line', 'fengexian', '分割线'],
        icon: <Minus className="h-4 w-4" />,
        action: (ed) => {
          if (isInsideToggleSummary(ed)) {
            insertBlockJsonSafely(ed, { type: 'horizontalRule', attrs: { blockId: generateShortId('blk') } })
            return
          }
          ed.chain().focus().setHorizontalRule().run()
        },
      },
      {
        id: 'toc',
        category: '页面与导航',
        label: '页内目录块 TOC',
        description: '自动同步当前页 H1–H4 标题并支持点击展开跳转',
        keywords: ['toc', 'outline', 'mulu', '目录', '大纲'],
        icon: <ListTree className="h-4 w-4" />,
        action: (ed) => {
          insertBlockJsonSafely(ed, {
            type: 'tocBlock',
            attrs: { blockId: generateShortId('blk') },
          })
        },
      },
      {
        id: 'subpage_new',
        category: '页面与导航',
        label: '新建子页面入口',
        description: '创建子页面并在正文插入永久绑定 ID 的入口卡片',
        keywords: ['subpage', 'page', 'child', 'ziyemian', '子页面'],
        icon: <FilePlus2 className="h-4 w-4" />,
        action: async (ed) => {
          const originPageId = pageIdRef.current
          const targetPos = ed.state.selection.from
          if (ctx.onCreateSubpage) {
            try {
              const page = await ctx.onCreateSubpage('新建子页面')
              if (ed.isDestroyed || pageIdRef.current !== originPageId) return
              insertBlockJsonSafely(
                ed,
                {
                  type: 'subpageLink',
                  attrs: {
                    blockId: generateShortId('blk'),
                    targetPageId: page.id,
                    targetPageName: page.name,
                  },
                },
                targetPos
              )
              ctx.onNotify?.(`已创建子页面「${page.name}」`, 'success')
              return
            } catch (err) {
              ctx.onNotify?.(`创建子页面失败：${err instanceof Error ? err.message : String(err)}`, 'error')
              return
            }
          }
          if (ed.isDestroyed || pageIdRef.current !== originPageId) return
          const newBlockId = generateShortId('blk')
          requestOpenSubpagePicker(newBlockId)
          insertBlockJsonSafely(
            ed,
            {
              type: 'subpageLink',
              attrs: {
                blockId: newBlockId,
                targetPageId: '',
                targetPageName: '点击选择关联页面',
              },
            },
            targetPos
          )
        },
      },
      {
        id: 'page_link',
        category: '页面与导航',
        label: '页面链接卡片',
        description: '引用已有页面（绑定不可变 pageId）',
        keywords: ['link', 'page', 'ref', 'yemian', '页面链接'],
        icon: <Link2 className="h-4 w-4" />,
        action: (ed) => {
          const newBlockId = generateShortId('blk')
          requestOpenSubpagePicker(newBlockId)
          insertBlockJsonSafely(ed, {
            type: 'subpageLink',
            attrs: {
              blockId: newBlockId,
              targetPageId: '',
              targetPageName: '点击选择关联页面',
            },
          })
        },
      },
    ],
    [ctx, insertBlockJsonSafely]
  )

  const filtered = useMemo(() => {
    const q = slash.query.trim().toLowerCase()
    if (!q) return items
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.keywords.some((k) => k.toLowerCase().includes(q))
    )
  }, [items, slash.query])

  useEffect(() => {
    setSelectedIndex(0)
  }, [slash.query, slash.open])

  const executeItem = useCallback(
    (item: SlashItem) => {
      const range = slash.range
      setSlash((s) => ({ ...s, open: false, range: null, query: '' }))
      if (item.handlesRange) {
        void item.action(editor, range)
        return
      }
      if (range) {
        editor.chain().focus().deleteRange(range).run()
      }
      void item.action(editor, null)
    },
    [editor, slash.range]
  )

  const computeCoords = useCallback(
    (fromPos: number, measuredHeight?: number) => {
      const coords = editor.view.coordsAtPos(fromPos)
      const menuW = 316
      const menuH = measuredHeight ?? (menuRef.current?.offsetHeight || Math.min(365, 48 + filtered.length * 46))
      const x = Math.max(12, Math.min(window.innerWidth - menuW - 12, coords.left))
      const fitsBelow = coords.bottom + 8 + menuH <= window.innerHeight - 12
      const y = fitsBelow
        ? coords.bottom + 8
        : Math.max(12, Math.min(window.innerHeight - menuH - 12, coords.top - menuH - 8))
      return { x, y }
    },
    [editor, filtered.length]
  )

  // Detect `/` trigger on selection/transaction updates
  useEffect(() => {
    const updateSlash = () => {
      if (!editor.isEditable || !editor.isFocused) {
        setSlash((prev) => (prev.open ? { ...prev, open: false } : prev))
        return
      }
      if (editor.view.composing) {
        return
      }
      const { state } = editor
      const { selection } = state
      if (!selection.empty) {
        setSlash((prev) => (prev.open ? { ...prev, open: false } : prev))
        return
      }
      const $from = selection.$from
      if (
        $from.parent.type.name === 'codeBlock' ||
        $from.marks().some((m) => m.type.name === 'code')
      ) {
        setSlash((prev) => (prev.open ? { ...prev, open: false } : prev))
        return
      }
      const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc')
      const match = textBefore.match(/(?:^|\s)\/([^\s/]{0,24})$/)
      if (!match) {
        dismissedAnchorRef.current = null
        anchorFromRef.current = null
        setSlash((prev) => (prev.open ? { ...prev, open: false } : prev))
        return
      }

      const fullMatch = match[0]
      const slashOffsetInMatch = fullMatch.lastIndexOf('/')
      const slashStartInParent = $from.parentOffset - (fullMatch.length - slashOffsetInMatch)
      const from = $from.start() + slashStartInParent
      const to = selection.from
      const query = match[1] ?? ''

      const dismissed = dismissedAnchorRef.current
      if (dismissed && dismissed.parentStart === $from.start() && dismissed.from === from) {
        setSlash((prev) => (prev.open ? { ...prev, open: false } : prev))
        return
      }
      dismissedAnchorRef.current = null
      anchorFromRef.current = from

      try {
        const { x, y } = computeCoords(from)
        setSlash({ open: true, query, range: { from, to }, x, y })
      } catch {
        setSlash((prev) => (prev.open ? { ...prev, open: false } : prev))
      }
    }

    editor.on('update', updateSlash)
    editor.on('selectionUpdate', updateSlash)
    return () => {
      editor.off('update', updateSlash)
      editor.off('selectionUpdate', updateSlash)
    }
  }, [editor, computeCoords])

  // Re-clamp menu vertically after render & track scroll/resize so it never overlaps `/query` or clips
  useEffect(() => {
    if (!slash.open) return
    const syncPosition = () => {
      const from = anchorFromRef.current
      if (from === null || editor.isDestroyed) return
      try {
        const measuredH = menuRef.current?.getBoundingClientRect().height
        const { x, y } = computeCoords(from, measuredH)
        setSlash((prev) =>
          prev.open && (Math.abs(prev.x - x) > 0.5 || Math.abs(prev.y - y) > 0.5)
            ? { ...prev, x, y }
            : prev
        )
      } catch {
        // ignore if doc shrank
      }
    }
    const raf = requestAnimationFrame(syncPosition)
    window.addEventListener('scroll', syncPosition, true)
    window.addEventListener('resize', syncPosition)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('scroll', syncPosition, true)
      window.removeEventListener('resize', syncPosition)
    }
  }, [slash.open, slash.query, filtered.length, editor, computeCoords])

  // Keyboard navigation while Slash Menu is open
  useEffect(() => {
    if (!slash.open) return
    const onKeyDown = (e: KeyboardEvent) => {
      // IME composition owns Enter/Arrow/Escape until the text is committed.
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        e.stopPropagation()
        suppressMouseHoverRef.current = true
        setSelectedIndex((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        suppressMouseHoverRef.current = true
        setSelectedIndex((i) => (filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0))
      } else if (e.key === 'Enter') {
        if (filtered.length > 0) {
          e.preventDefault()
          e.stopPropagation()
          executeItem(filtered[Math.min(selectedIndex, filtered.length - 1)])
        }
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        const $from = editor.state.selection.$from
        if (slash.range) {
          dismissedAnchorRef.current = { parentStart: $from.start(), from: slash.range.from }
        }
        setSlash((s) => ({ ...s, open: false }))
      }
    }

    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as globalThis.Node)) {
        setSlash((s) => ({ ...s, open: false }))
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('mousedown', onMouseDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('mousedown', onMouseDown)
    }
  }, [slash.open, slash.range, editor, filtered, selectedIndex, executeItem])

  // Keep active item scrolled into view
  useEffect(() => {
    if (!slash.open || !listRef.current) return
    const activeEl = listRef.current.querySelector<HTMLElement>(`[data-slash-idx="${selectedIndex}"]`)
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex, slash.open])

  if (!slash.open) return null

  return (
    <div
      ref={menuRef}
      style={{ position: 'fixed', left: `${slash.x}px`, top: `${slash.y}px`, zIndex: 40 }}
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={() => {
        suppressMouseHoverRef.current = false
      }}
    >
      <FloatingGlassSurface
        enabled={ctx.config.appearance.liquid_glass_enabled}
        blur={4}
        className="w-[316px] p-2"
      >
        <div className="flex items-center justify-between border-b border-current/10 px-2.5 pb-1.5 pt-0.5 text-[11px] opacity-80">
          <span className="font-medium">
            插入块 {slash.query ? `· "${slash.query}"` : ''}
          </span>
          <span className="nb-glass-chip rounded-md px-1.5 py-0.5 text-[10px]">↑↓ · Enter</span>
        </div>

        <div ref={listRef} className="nb-scroll mt-1 max-h-[310px] overflow-y-auto pr-0.5">
          {filtered.length === 0 ? (
            <div className="px-3 py-5 text-center text-xs opacity-60">没有匹配的块类型</div>
          ) : (
            filtered.map((item, idx) => {
              const showCat = idx === 0 || filtered[idx - 1].category !== item.category
              const isSelected = idx === selectedIndex
              return (
                <div key={item.id}>
                  {showCat && (
                    <div className="px-2.5 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wider opacity-55">
                      {item.category}
                    </div>
                  )}
                  <button
                    type="button"
                    data-slash-idx={idx}
                    onMouseEnter={() => {
                      if (!suppressMouseHoverRef.current) {
                        setSelectedIndex(idx)
                      }
                    }}
                    onClick={() => executeItem(item)}
                    className={`flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition-colors ${
                      isSelected
                        ? 'nb-glass-active text-[var(--nb-accent-text)]'
                        : 'nb-glass-micro'
                    }`}
                  >
                    <span className="nb-glass-chip flex h-7 w-7 shrink-0 items-center justify-center rounded-lg">
                      {item.icon}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium">{item.label}</span>
                      <span className="block truncate text-[11px] opacity-65">
                        {item.description}
                      </span>
                    </span>
                  </button>
                </div>
              )
            })
          )}
        </div>
      </FloatingGlassSurface>
    </div>
  )
}
