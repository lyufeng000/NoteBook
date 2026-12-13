import {
  FileText,
  History,
  Moon,
  Plus,
  Search,
  Settings,
  Sparkles,
  Sun,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  GlassSearch,
  type GlassSearchItem,
  type GlassSearchLayer,
} from '@/components/liquid-glass/glass-search'
import { notebookApi } from '@/lib/ipc'
import type { GlobalSearchHit, Page } from '@/lib/types'
import { cn } from '@/lib/utils'

export interface GlobalSearchModalProps {
  open: boolean
  glassEnabled: boolean
  pages: Page[]
  resolvedTheme: 'light' | 'dark'
  onClose: () => void
  onSelectHit: (pageId: string, blockId?: string | null) => void
  onQuickAction: (action: 'new_page' | 'toggle_theme' | 'settings' | 'trash' | 'snapshots') => void
}

export function GlobalSearchModal({
  open,
  glassEnabled,
  pages,
  resolvedTheme,
  onClose,
  onSelectHit,
  onQuickAction,
}: GlobalSearchModalProps) {
  // Fallback state for pure CSS mode
  const [fallbackQuery, setFallbackQuery] = useState('')
  const [fallbackHits, setFallbackHits] = useState<GlobalSearchHit[]>([])
  const [selectedIdx, setSelectedIdx] = useState(0)
  const fallbackInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) {
      setFallbackQuery('')
      setFallbackHits([])
      setSelectedIdx(0)
      return
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // Auto focus GlassSearch's inner input when mounted
  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      if (glassEnabled) {
        const input = document.querySelector<HTMLInputElement>(
          '[data-nb-global-search] input'
        )
        input?.focus()
      } else {
        fallbackInputRef.current?.focus()
      }
    }, 30)
    return () => window.clearTimeout(timer)
  }, [open, glassEnabled])

  // Fallback async search when glass is disabled
  useEffect(() => {
    if (!open || glassEnabled) return
    let active = true
    const q = fallbackQuery.trim()
    if (!q) {
      setFallbackHits(
        pages.slice(0, 12).map((p) => ({
          page_id: p.id,
          page_name: p.name,
          page_path: p.name,
          block_id: null,
          block_type: null,
          snippet: p.pinned ? '常用置顶页面' : `ID: ${p.id}`,
        }))
      )
      setSelectedIdx(0)
      return
    }
    void notebookApi.searchGlobal(q, 24).then((res) => {
      if (active) {
        setFallbackHits(res)
        setSelectedIdx(0)
      }
    })
    return () => {
      active = false
    }
  }, [open, glassEnabled, fallbackQuery, pages])

  const layers = useMemo<GlassSearchLayer[]>(() => {
    const pageItems: GlassSearchItem[] = pages.map((p) => ({
      value: `page:${p.id}`,
      label: p.name,
      description: p.pinned ? `常用置顶 · ${p.id}` : p.id,
      keywords: [p.id, p.name],
      icon: <span className="text-sm">{p.icon || '📄'}</span>,
    }))

    const commandItems: GlassSearchItem[] = [
      {
        value: 'cmd:new_page',
        label: '新建笔记页面',
        description: '在当前分组创建一篇新笔记',
        keywords: ['new', 'create', '新建', '页面'],
        icon: <Plus className="size-4" />,
      },
      {
        value: 'cmd:toggle_theme',
        label: resolvedTheme === 'dark' ? '切换为浅色主题' : '切换为深色主题',
        description: '立即切换阅读外观模式',
        keywords: ['theme', 'dark', 'light', '主题', '暗黑'],
        icon: resolvedTheme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />,
      },
      {
        value: 'cmd:snapshots',
        label: '查看当前页历史快照',
        description: '回滚至最近 20 条历史版本',
        keywords: ['history', 'snapshot', '历史', '快照', '回滚'],
        icon: <History className="size-4" />,
      },
      {
        value: 'cmd:settings',
        label: '打开偏好设置',
        description: '排版、字体、公式缩放、平滑光标与快捷键',
        keywords: ['settings', 'config', '设置', '字体', '光标'],
        icon: <Settings className="size-4" />,
      },
      {
        value: 'cmd:trash',
        label: '打开回收站',
        description: '恢复 30 天内软删除的页面或分组',
        keywords: ['trash', 'delete', '回收站'],
        icon: <Trash2 className="size-4" />,
      },
    ]

    return [
      {
        value: 'pages',
        label: '页面',
        icon: <FileText className="size-4" />,
        items: pageItems,
      },
      {
        value: 'content',
        label: '正文与公式',
        icon: <Search className="size-4" />,
        search: async (query, signal) => {
          const hits = await notebookApi.searchGlobal(query, 24)
          if (signal.aborted) return []
          return hits.map((hit, idx) => ({
            value: `hit:${hit.page_id}::${hit.block_id ?? ''}::${idx}`,
            label: hit.page_name,
            description: hit.snippet || hit.page_path,
            keywords: [hit.page_name, hit.page_path, hit.snippet],
            icon: <FileText className="size-4 opacity-70" />,
          }))
        },
      },
      {
        value: 'commands',
        label: '指令',
        icon: <Sparkles className="size-4" />,
        items: commandItems,
      },
    ]
  }, [pages, resolvedTheme])

  if (!open) return null

  const handleGlassAction = (item: GlassSearchItem) => {
    if (item.value.startsWith('page:')) {
      onSelectHit(item.value.slice(5), null)
      onClose()
      return
    }
    if (item.value.startsWith('hit:')) {
      const [pageId, blockId] = item.value.slice(4).split('::')
      if (pageId) {
        onSelectHit(pageId, blockId || null)
      }
      onClose()
      return
    }
    if (item.value.startsWith('cmd:')) {
      const act = item.value.slice(4) as
        | 'new_page'
        | 'toggle_theme'
        | 'settings'
        | 'trash'
        | 'snapshots'
      onClose()
      onQuickAction(act)
    }
  }

  return (
    <div
      data-nb-global-search=""
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/28 px-4 pt-[13vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      {glassEnabled ? (
        <div className="w-full max-w-xl">
          <GlassSearch
            layers={layers}
            label="全局搜索"
            placeholder="搜索页面名、正文、代码块或 LaTeX 公式…"
            arrive
            tempo="quick"
            layersAfter={500}
            empty="未找到匹配的笔记或公式片段"
            onAction={handleGlassAction}
            className="w-full"
          />
          <div className="mt-2.5 flex items-center justify-between px-3 text-[11.5px] text-white/80 drop-shadow-sm">
            <span>↑↓ 选择 · Enter 跳转（自动展开所在折叠块）</span>
            <span>Esc 关闭</span>
          </div>
        </div>
      ) : (
        <div className="w-full max-w-xl overflow-hidden rounded-2xl border border-[var(--nb-border)] bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-2xl">
          <div className="flex items-center gap-2.5 border-b border-[var(--nb-border)] px-4 py-3">
            <Search className="size-4 text-[var(--nb-muted)]" />
            <input
              ref={fallbackInputRef}
              value={fallbackQuery}
              onChange={(e) => setFallbackQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setSelectedIdx((i) => Math.min(fallbackHits.length - 1, i + 1))
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setSelectedIdx((i) => Math.max(0, i - 1))
                } else if (e.key === 'Enter' && fallbackHits[selectedIdx]) {
                  e.preventDefault()
                  const hit = fallbackHits[selectedIdx]
                  onSelectHit(hit.page_id, hit.block_id)
                  onClose()
                }
              }}
              placeholder="搜索页面名、正文、代码块或 LaTeX 公式…"
              className="flex-1 bg-transparent text-sm text-[var(--nb-text)] outline-none placeholder:text-[var(--nb-muted)]"
            />
            <button
              type="button"
              onClick={onClose}
              className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)]"
            >
              <X className="size-4" />
            </button>
          </div>
          <div className="nb-scroll max-h-80 overflow-y-auto p-1.5">
            {fallbackHits.length === 0 ? (
              <div className="py-10 text-center text-xs text-[var(--nb-muted)]">
                未找到匹配的笔记或公式片段
              </div>
            ) : (
              fallbackHits.map((hit, idx) => (
                <button
                  key={`${hit.page_id}-${hit.block_id ?? 'root'}-${idx}`}
                  type="button"
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => {
                    onSelectHit(hit.page_id, hit.block_id)
                    onClose()
                  }}
                  className={cn(
                    'flex w-full cursor-pointer flex-col gap-0.5 rounded-xl px-3 py-2 text-left transition-colors',
                    idx === selectedIdx
                      ? 'bg-[var(--nb-accent-soft)] text-[var(--nb-text)]'
                      : 'hover:bg-[var(--nb-surface-hover)]'
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13.5px] font-medium">{hit.page_name}</span>
                    {hit.block_type && (
                      <span className="shrink-0 rounded bg-[var(--nb-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--nb-muted)]">
                        {hit.block_type}
                      </span>
                    )}
                  </div>
                  <span className="truncate text-xs text-[var(--nb-muted)]">{hit.snippet}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  )
}
