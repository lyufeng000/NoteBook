import { useEffect, useState } from 'react'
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
import { FloatingGlassSurface } from '../FloatingGlassSurface'

export interface TableControlsProps {
  editor: Editor
}

/**
 * Contextual floating toolbar shown above the active table when the caret
 * is inside a table cell. Supports adding/deleting rows & columns, toggling
 * the header row, and deleting the table.
 */
export function TableControls({ editor }: TableControlsProps) {
  const ctx = useEditorContext()
  const [barPos, setBarPos] = useState<{ x: number; y: number; visible: boolean }>({
    x: 0,
    y: 0,
    visible: false,
  })

  useEffect(() => {
    const sync = () => {
      const active = document.activeElement
      const focusedInnerControl =
        active &&
        (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')
      const focusedInsideEditor =
        Boolean(active) && !focusedInnerControl && editor.view.dom.contains(active)

      if (!editor.isEditable || !editor.isFocused || !focusedInsideEditor || !editor.isActive('table')) {
        setBarPos((prev) => (prev.visible ? { ...prev, visible: false } : prev))
        return
      }
      const { $from } = editor.state.selection
      for (let d = $from.depth; d > 0; d--) {
        if ($from.node(d).type.name === 'table') {
          const dom = editor.view.nodeDOM($from.before(d))
          if (dom instanceof HTMLElement) {
            const rect = dom.getBoundingClientRect()
            const x = Math.max(180, Math.min(window.innerWidth - 180, rect.left + rect.width / 2))
            const y = Math.max(54, rect.top - 8)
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
    return () => {
      editor.off('selectionUpdate', sync)
      editor.off('update', sync)
      editor.off('focus', sync)
      editor.off('blur', sync)
      document.removeEventListener('focusin', sync)
      window.removeEventListener('scroll', sync, true)
    }
  }, [editor])

  if (!barPos.visible) return null

  const btnCls =
    'inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-neutral-700 hover:bg-black/6 dark:text-neutral-200 dark:hover:bg-white/10'

  return (
    <div
      style={{
        position: 'fixed',
        left: `${barPos.x}px`,
        top: `${barPos.y}px`,
        transform: 'translate(-50%, -100%)',
        zIndex: 50,
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <FloatingGlassSurface
        enabled={ctx.config.appearance.liquid_glass_enabled}
        blur={8}
        tint={0.88}
        className="flex items-center gap-0.5 rounded-2xl px-1.5 py-1"
      >
        <button
          type="button"
          title="切换表头行"
          onClick={() => editor.chain().focus().toggleHeaderRow().run()}
          className={btnCls}
        >
          <TableProperties className="h-3.5 w-3.5" />
          <span>表头</span>
        </button>

        <span className="mx-0.5 h-3.5 w-px bg-black/10 dark:bg-white/15" />

        <button
          type="button"
          title="在上方插入行"
          onClick={() => editor.chain().focus().addRowBefore().run()}
          className={btnCls}
        >
          <ArrowUpToLine className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="在下方插入行"
          onClick={() => editor.chain().focus().addRowAfter().run()}
          className={btnCls}
        >
          <ArrowDownToLine className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="删除当前行"
          onClick={() => editor.chain().focus().deleteRow().run()}
          className={btnCls}
        >
          <Rows3 className="h-3.5 w-3.5 text-rose-500" />
        </button>

        <span className="mx-0.5 h-3.5 w-px bg-black/10 dark:bg-white/15" />

        <button
          type="button"
          title="在左侧插入列"
          onClick={() => editor.chain().focus().addColumnBefore().run()}
          className={btnCls}
        >
          <ArrowLeftToLine className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="在右侧插入列"
          onClick={() => editor.chain().focus().addColumnAfter().run()}
          className={btnCls}
        >
          <ArrowRightToLine className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="删除当前列"
          onClick={() => editor.chain().focus().deleteColumn().run()}
          className={btnCls}
        >
          <Columns3 className="h-3.5 w-3.5 text-rose-500" />
        </button>

        <span className="mx-0.5 h-3.5 w-px bg-black/10 dark:bg-white/15" />

        <button
          type="button"
          title="删除整个表格"
          onClick={() => editor.chain().focus().deleteTable().run()}
          className="inline-flex items-center rounded-lg p-1 text-rose-500 hover:bg-rose-500/12"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </FloatingGlassSurface>
    </div>
  )
}
