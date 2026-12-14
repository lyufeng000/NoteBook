import { useEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import {
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpToLine,
  Columns3,
  Rows3,
  TableProperties,
  Trash2,
} from 'lucide-react'
import { useEditorContext } from '../EditorContext'
import {
  AdaptiveGlassButtonGroup,
  AdaptiveGlassButtonGroupItem,
  AdaptiveGlassButtonGroupSeparator,
} from '../FloatingGlassSurface'

export interface TableControlsProps {
  editor: Editor
}

/**
 * Contextual floating official Liquid Glass `GlassButtonGroup` shown above the
 * active table when the caret is actively focused inside a table cell.
 * Automatically hides when focus leaves the editor or enters an inner input/textarea.
 */
export function TableControls({ editor }: TableControlsProps) {
  const ctx = useEditorContext()
  const barRef = useRef<HTMLDivElement>(null)
  const [barPos, setBarPos] = useState<{ x: number; y: number; visible: boolean }>({
    x: 0,
    y: 0,
    visible: false,
  })

  useEffect(() => {
    let observedTable: HTMLElement | null = null
    let tableRo: ResizeObserver | null = null

    const sync = () => {
      const active = document.activeElement
      const focusedToolbar = Boolean(active && barRef.current?.contains(active))
      const focusedInnerControl =
        active &&
        !focusedToolbar &&
        (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')
      const focusedInsideEditor =
        focusedToolbar || (Boolean(active) && !focusedInnerControl && editor.view.dom.contains(active))

      if (!editor.isEditable || (!editor.isFocused && !focusedToolbar) || !focusedInsideEditor || !editor.isActive('table')) {
        setBarPos((prev) => (prev.visible ? { ...prev, visible: false } : prev))
        return
      }
      const { $from } = editor.state.selection
      for (let d = $from.depth; d > 0; d--) {
        if ($from.node(d).type.name === 'table') {
          const dom = editor.view.nodeDOM($from.before(d))
          if (dom instanceof HTMLElement) {
            if (dom !== observedTable && typeof ResizeObserver !== 'undefined') {
              tableRo?.disconnect()
              observedTable = dom
              tableRo = new ResizeObserver(sync)
              tableRo.observe(dom)
            }
            const rect = dom.getBoundingClientRect()
            if (rect.height === 0 || rect.bottom < 56 || rect.top > window.innerHeight - 16) {
              setBarPos((prev) => (prev.visible ? { ...prev, visible: false } : prev))
              return
            }
            const halfW = Math.max(200, (barRef.current?.offsetWidth ?? 390) / 2 + 12)
            const x = Math.max(halfW, Math.min(window.innerWidth - halfW, rect.left + rect.width / 2))
            const y = Math.max(58, rect.top - 8)
            setBarPos({ x, y, visible: true })
            return
          }
        }
      }
      setBarPos((prev) => (prev.visible ? { ...prev, visible: false } : prev))
    }

    editor.on('selectionUpdate', sync)
    editor.on('update', sync)
    editor.on('focus', sync)
    editor.on('blur', sync)
    document.addEventListener('focusin', sync)
    window.addEventListener('scroll', sync, true)
    window.addEventListener('resize', sync)
    return () => {
      tableRo?.disconnect()
      editor.off('selectionUpdate', sync)
      editor.off('update', sync)
      editor.off('focus', sync)
      editor.off('blur', sync)
      document.removeEventListener('focusin', sync)
      window.removeEventListener('scroll', sync, true)
      window.removeEventListener('resize', sync)
    }
  }, [editor])

  if (!barPos.visible) return null

  return (
    <div
      ref={barRef}
      style={{
        position: 'fixed',
        left: `${barPos.x}px`,
        top: `${barPos.y}px`,
        transform: 'translate(-50%, -100%)',
        zIndex: 35,
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <AdaptiveGlassButtonGroup
        glassEnabled={ctx.config.appearance.liquid_glass_enabled}
        material="clear"
        size="sm"
        aria-label="表格操作工具栏"
      >
        <AdaptiveGlassButtonGroupItem
          reveal="表头"
          title="切换表头行"
          onClick={() => editor.chain().focus().toggleHeaderRow().run()}
        >
          <TableProperties className="h-3.5 w-3.5" />
        </AdaptiveGlassButtonGroupItem>

        <AdaptiveGlassButtonGroupSeparator />

        <AdaptiveGlassButtonGroupItem
          title="在上方插入行"
          aria-label="上方插行"
          onClick={() => editor.chain().focus().addRowBefore().run()}
          className="aspect-square !w-7 !px-0"
        >
          <ArrowUpToLine className="h-3.5 w-3.5" />
        </AdaptiveGlassButtonGroupItem>
        <AdaptiveGlassButtonGroupItem
          title="在下方插入行"
          aria-label="下方插行"
          onClick={() => editor.chain().focus().addRowAfter().run()}
          className="aspect-square !w-7 !px-0"
        >
          <ArrowDownToLine className="h-3.5 w-3.5" />
        </AdaptiveGlassButtonGroupItem>
        <AdaptiveGlassButtonGroupItem
          title="删除当前行"
          aria-label="删除当前行"
          onClick={() => editor.chain().focus().deleteRow().run()}
          className="aspect-square !w-7 !px-0 text-red-600 dark:text-red-400"
        >
          <Rows3 className="h-3.5 w-3.5" />
        </AdaptiveGlassButtonGroupItem>

        <AdaptiveGlassButtonGroupSeparator />

        <AdaptiveGlassButtonGroupItem
          title="在左侧插入列"
          aria-label="左侧插列"
          onClick={() => editor.chain().focus().addColumnBefore().run()}
          className="aspect-square !w-7 !px-0"
        >
          <ArrowLeftToLine className="h-3.5 w-3.5" />
        </AdaptiveGlassButtonGroupItem>
        <AdaptiveGlassButtonGroupItem
          title="在右侧插入列"
          aria-label="右侧插列"
          onClick={() => editor.chain().focus().addColumnAfter().run()}
          className="aspect-square !w-7 !px-0"
        >
          <ArrowRightToLine className="h-3.5 w-3.5" />
        </AdaptiveGlassButtonGroupItem>
        <AdaptiveGlassButtonGroupItem
          title="删除当前列"
          aria-label="删除当前列"
          onClick={() => editor.chain().focus().deleteColumn().run()}
          className="aspect-square !w-7 !px-0 text-red-600 dark:text-red-400"
        >
          <Columns3 className="h-3.5 w-3.5" />
        </AdaptiveGlassButtonGroupItem>

        <AdaptiveGlassButtonGroupSeparator />

        <AdaptiveGlassButtonGroupItem
          reveal="删表"
          title="删除整个表格"
          onClick={() => editor.chain().focus().deleteTable().run()}
          className="text-red-600 dark:text-red-400"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </AdaptiveGlassButtonGroupItem>
      </AdaptiveGlassButtonGroup>
    </div>
  )
}
