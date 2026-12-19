import {
  AlertCircle,
  FileText,
  History,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Sun,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { notebookApi } from '@/lib/ipc'
import type { GlobalSearchHit, Page } from '@/lib/types'
import { cn } from '@/lib/utils'
import { FloatingGlassPanel } from './GlassSurface'
import { PageIcon } from './PageIcon'

export interface GlobalSearchModalProps {
  open: boolean
  glassEnabled: boolean
  pages: Page[]
  resolvedTheme: 'light' | 'dark'
  maxSnapshots?: number
  retentionDays?: number
  beforeSearch?: () => Promise<boolean>
  onClose: () => void
  onSelectHit: (pageId: string, blockId?: string | null, ancestorBlockIds?: string[]) => void
  onQuickAction: (action: 'new_page' | 'toggle_theme' | 'settings' | 'trash' | 'snapshots') => void
}

type SearchLayerFilter = 'all' | 'pages' | 'content' | 'commands'

interface PaletteEntry {
  key: string
  category: 'pages' | 'content' | 'commands'
  categoryLabel: string
  label: string
  description: string
  icon: ReactNode
  badge?: string | null
  run: () => void
}

export function GlobalSearchModal({
  open,
  glassEnabled,
  pages,
  resolvedTheme,
  maxSnapshots = 20,
  retentionDays = 30,
  beforeSearch,
  onClose,
  onSelectHit,
  onQuickAction,
}: GlobalSearchModalProps) {
  const [query, setQuery] = useState('')
  const [layer, setLayer] = useState<SearchLayerFilter>('all')
  const [remoteHits, setRemoteHits] = useState<GlobalSearchHit[]>([])
  const [remoteHitsQuery, setRemoteHitsQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const [selectedIdx, setSelectedIdx] = useState(0)
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])
  const beforeSearchRef = useRef(beforeSearch)
  beforeSearchRef.current = beforeSearch
  const searchSeqRef = useRef(0)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const skipFocusRestoreRef = useRef(false)
  const wasOpenRef = useRef(false)

  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true
      skipFocusRestoreRef.current = false
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false
      const target = previousFocusRef.current
      const shouldRestore = !skipFocusRestoreRef.current
      previousFocusRef.current = null
      skipFocusRestoreRef.current = false
      if (shouldRestore && target && target.isConnected) {
        const raf = requestAnimationFrame(() => {
          if (target.isConnected) {
            target.focus({ preventScroll: true })
          }
        })
        return () => cancelAnimationFrame(raf)
      }
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      searchSeqRef.current += 1
      setQuery('')
      setLayer('all')
      setRemoteHits([])
      setRemoteHitsQuery('')
      setSearching(false)
      setSearchError(null)
      setSelectedIdx(0)
      return
    }
    void beforeSearchRef.current?.().catch(() => false)
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
    }, 20)
    return () => window.clearTimeout(timer)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        if (query) {
          setQuery('')
          return
        }
        if (layer !== 'all') {
          setLayer('all')
          return
        }
        onClose()
        return
      }
      if (e.key === 'Tab') {
        const container = dialogRef.current
        if (!container) return
        const focusable = Array.from(
          container.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        ).filter((el) => el.offsetParent !== null || el.getClientRects().length > 0)
        if (focusable.length === 0) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        const active = document.activeElement as HTMLElement | null
        if (e.shiftKey) {
          if (!active || active === first || !container.contains(active)) {
            e.preventDefault()
            last.focus()
          }
        } else if (!active || active === last || !container.contains(active)) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, query, layer, onClose])

  useEffect(() => {
    if (!open) return
    const q = query.trim()
    if (!q || layer === 'pages' || layer === 'commands') {
      searchSeqRef.current += 1
      setRemoteHits([])
      setRemoteHitsQuery('')
      setSearchError(null)
      setSearching(false)
      return
    }
    const seq = ++searchSeqRef.current
    setRemoteHits([])
    setRemoteHitsQuery('')
    setSearchError(null)
    setSearching(true)
    const timer = window.setTimeout(() => {
      void notebookApi
        .searchGlobal(q, 24)
        .then((res) => {
          if (seq !== searchSeqRef.current) return
          setRemoteHits(res)
          setRemoteHitsQuery(q)
          setSearchError(null)
          setSelectedIdx(0)
        })
        .catch((err) => {
          if (seq !== searchSeqRef.current) return
          setRemoteHits([])
          setRemoteHitsQuery('')
          setSearchError(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (seq === searchSeqRef.current) setSearching(false)
        })
    }, 150)
    return () => {
      window.clearTimeout(timer)
    }
  }, [open, query, layer, retryNonce])

  const entries = useMemo<PaletteEntry[]>(() => {
    const trimmedQuery = query.trim()
    const q = trimmedQuery.toLowerCase()
    const list: PaletteEntry[] = []

    const showPages = layer === 'all' || layer === 'pages'
    const showContent = layer === 'all' || layer === 'content'
    const showCommands = layer === 'all' || layer === 'commands'

    if (showPages) {
      const matchedPages = pages
        .filter((p) => !q || p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
        .slice(0, q ? 12 : 8)
      for (const p of matchedPages) {
        list.push({
          key: `page:${p.id}`,
          category: 'pages',
          categoryLabel: '页面',
          label: p.name,
          description: `ID: ${p.id}`,
          icon: <PageIcon icon={p.icon} size={16} />,
          run: () => {
            skipFocusRestoreRef.current = true
            onSelectHit(p.id, null)
            onClose()
          },
        })
      }
    }

    if (showContent && trimmedQuery && remoteHitsQuery === trimmedQuery) {
      for (let i = 0; i < remoteHits.length; i++) {
        const hit = remoteHits[i]
        list.push({
          key: `hit:${hit.page_id}:${hit.block_id ?? 'root'}:${i}`,
          category: 'content',
          categoryLabel: '正文与公式',
          label: hit.page_name,
          description: hit.snippet || hit.page_path,
          badge: hit.block_type,
          icon: <FileText className="size-4 opacity-70" />,
          run: () => {
            skipFocusRestoreRef.current = true
            onSelectHit(hit.page_id, hit.block_id, hit.ancestor_block_ids)
            onClose()
          },
        })
      }
    }

    if (showCommands) {
      const commands: Array<{
        id: 'new_page' | 'toggle_theme' | 'snapshots' | 'settings' | 'trash'
        label: string
        description: string
        keywords: string
        icon: ReactNode
      }> = [
        {
          id: 'new_page',
          label: '新建笔记页面',
          description: '在当前分组创建一篇新笔记',
          keywords: 'new create 新建 页面',
          icon: <Plus className="size-4" />,
        },
        {
          id: 'toggle_theme',
          label: resolvedTheme === 'dark' ? '切换为浅色主题' : '切换为深色主题',
          description: '立即切换阅读外观模式',
          keywords: 'theme dark light 主题 暗黑 浅色',
          icon: resolvedTheme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />,
        },
        {
          id: 'snapshots',
          label: '查看当前页历史快照',
          description: `回滚至最近 ${maxSnapshots} 条历史版本`,
          keywords: 'history snapshot 历史 快照 回滚',
          icon: <History className="size-4" />,
        },
        {
          id: 'settings',
          label: '打开偏好设置',
          description: '排版、字体、公式缩放、平滑光标与快捷键',
          keywords: 'settings config 设置 字体 光标 快捷键',
          icon: <Settings className="size-4" />,
        },
        {
          id: 'trash',
          label: '打开回收站',
          description: `恢复 ${retentionDays} 天内软删除的页面或分组`,
          keywords: 'trash delete 回收站 删除',
          icon: <Trash2 className="size-4" />,
        },
      ]
      for (const cmd of commands) {
        const hay = `${cmd.label} ${cmd.description} ${cmd.keywords}`.toLowerCase()
        if (!q || hay.includes(q)) {
          list.push({
            key: `cmd:${cmd.id}`,
            category: 'commands',
            categoryLabel: '指令',
            label: cmd.label,
            description: cmd.description,
            icon: cmd.icon,
            run: () => {
              skipFocusRestoreRef.current = true
              onClose()
              onQuickAction(cmd.id)
            },
          })
        }
      }
    }

    return list
  }, [pages, remoteHits, remoteHitsQuery, query, layer, resolvedTheme, maxSnapshots, retentionDays, onSelectHit, onClose, onQuickAction])

  useEffect(() => {
    setSelectedIdx((prev) => {
      if (entries.length === 0) return 0
      return Math.max(0, Math.min(prev, entries.length - 1))
    })
  }, [entries.length])

  useEffect(() => {
    if (!open || entries.length === 0) return
    optionRefs.current[selectedIdx]?.scrollIntoView({ block: 'nearest' })
  }, [open, selectedIdx, entries.length])

  if (!open) return null

  const layerTabs: Array<{ id: SearchLayerFilter; label: string; icon?: ReactNode }> = [
    { id: 'all', label: '全部' },
    { id: 'pages', label: '页面', icon: <FileText className="size-3" /> },
    { id: 'content', label: '正文与公式', icon: <Search className="size-3" /> },
    { id: 'commands', label: '指令', icon: <Sparkles className="size-3" /> },
  ]

  const paletteContent = (
    <>
      <div className="flex items-center gap-2.5 border-b border-black/8 px-4 py-3 dark:border-white/10">
        <Search className="size-4 shrink-0 text-[var(--nb-muted)]" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setSelectedIdx(0)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setSelectedIdx((i) => (entries.length === 0 ? 0 : Math.min(entries.length - 1, i + 1)))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setSelectedIdx((i) => Math.max(0, i - 1))
            } else if (e.key === 'Enter' && entries[selectedIdx]) {
              e.preventDefault()
              entries[selectedIdx].run()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              if (query) setQuery('')
              else if (layer !== 'all') setLayer('all')
              else onClose()
            }
          }}
          aria-label="搜索笔记与指令"
          placeholder="搜索页面名、正文、代码块、LaTeX 公式或快捷指令…"
          className="min-w-0 flex-1 bg-transparent text-sm text-[var(--nb-text)] outline-none placeholder:text-[var(--nb-muted)]"
        />
        {query && (
          <button
            type="button"
            aria-label="清空搜索内容"
            onClick={() => {
              setQuery('')
              inputRef.current?.focus()
            }}
            className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[11px] text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/10"
          >
            ✕
          </button>
        )}
        <button
          type="button"
          aria-label="关闭全局搜索"
          title="关闭 (Esc)"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/10"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-b border-black/6 px-3.5 py-2 dark:border-white/8">
        {layerTabs.map((item) => {
          const active = layer === item.id
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setLayer(item.id)
                setSelectedIdx(0)
                inputRef.current?.focus()
              }}
              className={cn(
                'inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors',
                active
                  ? 'bg-[var(--nb-accent-soft)] text-[var(--nb-accent-text)]'
                  : 'text-[var(--nb-muted)] hover:bg-black/[0.05] hover:text-[var(--nb-text)] dark:hover:bg-white/[0.08]'
              )}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          )
        })}
        {searching && (
          <span className="ml-auto text-[11px] text-[var(--nb-muted)]">正在检索正文…</span>
        )}
      </div>

      <div role="listbox" aria-label="搜索结果" className="nb-scroll max-h-80 overflow-y-auto p-1.5">
        {searchError && (layer === 'all' || layer === 'content') && query.trim() !== '' && (
          <div
            role="alert"
            className="mb-1.5 flex items-center justify-between gap-2.5 rounded-xl border border-red-500/25 bg-red-500/10 px-3 py-2 text-xs text-[var(--nb-danger)]"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="size-4 shrink-0" />
              <span className="truncate" title={searchError}>
                正文检索失败：{searchError}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setSearchError(null)
                setRetryNonce((n) => n + 1)
                inputRef.current?.focus()
              }}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:brightness-110"
            >
              <RefreshCw className="size-3" />
              <span>重试</span>
            </button>
          </div>
        )}
        {entries.length === 0 ? (
          searchError && (layer === 'all' || layer === 'content') && query.trim() !== '' ? null : searching ? (
            <div className="py-10 text-center text-xs text-[var(--nb-muted)]">
              正在检索正文与公式…
            </div>
          ) : (
            <div className="py-10 text-center text-xs text-[var(--nb-muted)]">
              未找到匹配的笔记、公式片段或指令
            </div>
          )
        ) : (
          entries.map((entry, idx) => (
            <button
              key={entry.key}
              ref={(el) => {
                optionRefs.current[idx] = el
              }}
              role="option"
              aria-selected={idx === selectedIdx}
              type="button"
              onMouseEnter={() => setSelectedIdx(idx)}
              onClick={entry.run}
              className={cn(
                'flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors',
                idx === selectedIdx
                  ? 'bg-[var(--nb-accent-soft)] text-[var(--nb-text)]'
                  : 'hover:bg-black/[0.04] dark:hover:bg-white/[0.06]'
              )}
            >
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-black/[0.05] text-[var(--nb-text-secondary)] dark:bg-white/[0.08]">
                {entry.icon}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13.5px] font-medium text-[var(--nb-text)]">
                    {entry.label}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {entry.badge && (
                      <span className="rounded bg-black/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-[var(--nb-muted)] dark:bg-white/[0.08]">
                        {entry.badge}
                      </span>
                    )}
                    <span className="text-[11px] text-[var(--nb-muted)]">
                      {entry.categoryLabel}
                    </span>
                  </span>
                </span>
                <span className="block truncate text-xs text-[var(--nb-muted)]">
                  {entry.description}
                </span>
              </span>
            </button>
          ))
        )}
      </div>

      <div className="flex items-center justify-between border-t border-black/8 bg-black/[0.03] px-4 py-2 text-[11.5px] text-[var(--nb-muted)] dark:border-white/10 dark:bg-white/[0.04]">
        <span>↑↓ 选择 · Enter 跳转（自动展开所在折叠块）</span>
        <span>{query ? 'Esc 清空' : 'Esc 关闭'}</span>
      </div>
    </>
  )

  return (
    <div
      data-nb-global-search=""
      role="dialog"
      aria-modal="true"
      aria-label="全局搜索"
      className="fixed inset-0 z-[80] flex items-start justify-center bg-black/35 px-4 pt-[12vh] backdrop-blur-[3px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div ref={dialogRef} className="w-full max-w-xl">
        {glassEnabled ? (
          <FloatingGlassPanel
            glassEnabled={true}
            tint={0.94}
            blur={20}
            className="w-full overflow-hidden rounded-3xl text-[var(--nb-text)] shadow-2xl"
          >
            {paletteContent}
          </FloatingGlassPanel>
        ) : (
          <div className="w-full overflow-hidden rounded-2xl border border-[var(--nb-border)] bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-2xl">
            {paletteContent}
          </div>
        )}
      </div>
    </div>
  )
}
