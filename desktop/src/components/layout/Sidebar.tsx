import {
  ArrowDownUp,
  ChevronDown,
  ChevronRight,
  FilePlus,
  FolderPlus,
  PanelLeftClose,
  Pencil,
  Plus,
  Search,
  Settings,
  Trash2,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import type { Group, Page, PageTreeNode } from '@/lib/types'
import { cn } from '@/lib/utils'
import { BrandMark } from './BrandMark'
import { AdaptiveGlassButton } from './GlassSurface'
import { PageIcon } from './PageIcon'

type DropPosition = 'before' | 'inside' | 'after'

const EXPANDED_PAGES_STORAGE_KEY = 'notebook.sidebar.expanded_pages.v1'

function loadPersistedExpandedPages(): Record<string, boolean> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(EXPANDED_PAGES_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') {
        out[key] = value
      }
    }
    return out
  } catch {
    return {}
  }
}

function savePersistedExpandedPages(state: Record<string, boolean>): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(EXPANDED_PAGES_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage quota or private-mode write errors
  }
}

interface DragTargetState {
  pageId: string
  position: DropPosition
}

export interface SidebarProps {
  open: boolean
  width: number
  isResizing?: boolean
  reducedMotion?: boolean
  glassEnabled: boolean
  groups: Group[]
  pages: Page[]
  activePageId: string | null
  trashCount: number
  searchShortcutLabel: string
  onSelectPage: (pageId: string) => void
  onCreateGroup: (name: string) => Promise<void>
  onRenameGroup: (id: string, name: string) => Promise<void>
  onToggleGroupCollapse: (id: string, collapsed: boolean) => Promise<void>
  onDeleteGroup: (id: string) => Promise<void>
  onCreatePage: (groupId: string, parentId?: string | null) => Promise<void>
  onRenamePage: (id: string, name: string) => Promise<void>
  onDeletePage: (id: string) => Promise<void>
  onMovePage: (params: {
    id: string
    target_group_id: string
    target_parent_id: string | null
    target_sort_order: number
  }) => Promise<void>
  onOpenSearch: () => void
  onOpenTrash: () => void
  onOpenTransfer: () => void
  onOpenSettings: () => void
  onOpenUpdate?: () => void
  availableUpdateVersion?: string | null
  onCollapseSidebar: () => void
}

function buildTreeForGroup(pages: Page[], groupId: string): PageTreeNode[] {
  const groupPages = pages
    .filter((p) => p.group_id === groupId && p.deleted_at === null)
    .sort((a, b) => a.sort_order - b.sort_order)
  const map = new Map<string, PageTreeNode>()
  for (const p of groupPages) {
    map.set(p.id, { ...p, children: [] })
  }
  const roots: PageTreeNode[] = []
  for (const node of map.values()) {
    if (node.parent_id && map.has(node.parent_id)) {
      map.get(node.parent_id)!.children.push(node)
    } else {
      roots.push(node)
    }
  }
  return roots
}

function isDescendant(pages: Page[], candidateParentId: string, draggedId: string): boolean {
  if (candidateParentId === draggedId) return true
  const byId = new Map(pages.map((p) => [p.id, p]))
  let cur = byId.get(candidateParentId)
  const seen = new Set<string>()
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    if (cur.parent_id === draggedId) return true
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
  }
  return false
}

export function Sidebar({
  open,
  width,
  isResizing = false,
  reducedMotion = false,
  glassEnabled,
  groups,
  pages,
  activePageId,
  trashCount,
  searchShortcutLabel,
  onSelectPage,
  onCreateGroup,
  onRenameGroup,
  onToggleGroupCollapse,
  onDeleteGroup,
  onCreatePage,
  onRenamePage,
  onDeletePage,
  onMovePage,
  onOpenSearch,
  onOpenTrash,
  onOpenTransfer,
  onOpenSettings,
  onOpenUpdate,
  availableUpdateVersion,
  onCollapseSidebar,
}: SidebarProps) {
  const [expandedPages, setExpandedPages] = useState<Record<string, boolean>>(
    loadPersistedExpandedPages
  )
  const updateExpandedPages = useCallback(
    (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => {
      setExpandedPages((prev) => {
        const next = updater(prev)
        if (next !== prev) {
          savePersistedExpandedPages(next)
        }
        return next
      })
    },
    []
  )
  const prevActivePageIdRef = useRef<string | null>(null)
  const pendingRevealPageIdRef = useRef<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null)
  const [groupDraft, setGroupDraft] = useState('')
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')

  const [draggedPageId, setDraggedPageId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<DragTargetState | null>(null)
  const [dropGroupId, setDropGroupId] = useState<string | null>(null)

  const asideRef = useRef<HTMLElement>(null)
  const [glassSettled, setGlassSettled] = useState(open)

  useEffect(() => {
    const el = asideRef.current as (HTMLElement & { inert: boolean }) | null
    if (el) el.inert = !open
  }, [open])

  useEffect(() => {
    if (!open) {
      setGlassSettled(false)
      return
    }
    if (reducedMotion) {
      setGlassSettled(true)
      return
    }
    const timer = window.setTimeout(() => setGlassSettled(true), 260)
    return () => window.clearTimeout(timer)
  }, [open, reducedMotion])

  const glassActive = glassEnabled && open && glassSettled
  const skipMotion = isResizing || reducedMotion

  useEffect(() => {
    if (!activePageId) return
    if (prevActivePageIdRef.current === null) {
      // First active page on boot: record ref only so persisted collapsed states stay intact.
      prevActivePageIdRef.current = activePageId
      return
    }
    if (activePageId !== prevActivePageIdRef.current) {
      prevActivePageIdRef.current = activePageId
      pendingRevealPageIdRef.current = activePageId
    }
    const targetId = pendingRevealPageIdRef.current
    if (!targetId || targetId !== activePageId) return

    const byId = new Map(pages.map((p) => [p.id, p]))
    const targetPage = byId.get(targetId)
    if (!targetPage) return

    pendingRevealPageIdRef.current = null

    const toExpand: string[] = []
    let cur: Page | undefined = targetPage
    const visited = new Set<string>()
    while (cur?.parent_id && !visited.has(cur.parent_id)) {
      visited.add(cur.parent_id)
      toExpand.push(cur.parent_id)
      cur = byId.get(cur.parent_id)
    }
    if (toExpand.length > 0) {
      updateExpandedPages((prev) => {
        let changed = false
        const next = { ...prev }
        for (const id of toExpand) {
          if (next[id] !== true) {
            next[id] = true
            changed = true
          }
        }
        return changed ? next : prev
      })
    }
  }, [activePageId, pages, updateExpandedPages])

  const treesByGroup = useMemo(() => {
    const out: Record<string, PageTreeNode[]> = {}
    for (const g of groups) {
      out[g.id] = buildTreeForGroup(pages, g.id)
    }
    return out
  }, [groups, pages])

  const defaultGroupId = useMemo(() => {
    if (activePageId) {
      const active = pages.find((p) => p.id === activePageId)
      if (active) return active.group_id
    }
    return groups[0]?.id ?? null
  }, [activePageId, pages, groups])

  const toggleExpand = (pageId: string) => {
    updateExpandedPages((prev) => ({ ...prev, [pageId]: !(prev[pageId] ?? true) }))
  }

  const commitPageRename = async (id: string) => {
    const trimmed = renameDraft.trim()
    setRenamingId(null)
    if (trimmed) {
      await onRenamePage(id, trimmed)
    }
  }

  const commitGroupRename = async (id: string) => {
    const trimmed = groupDraft.trim()
    setRenamingGroupId(null)
    if (trimmed) {
      await onRenameGroup(id, trimmed)
    }
  }

  const commitNewGroup = async () => {
    const trimmed = newGroupName.trim()
    setCreatingGroup(false)
    setNewGroupName('')
    if (trimmed) {
      await onCreateGroup(trimmed)
    }
  }

  const handleDragStart = (e: DragEvent, pageId: string) => {
    setDraggedPageId(pageId)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', pageId)
  }

  const handleDragOverPage = (e: DragEvent, targetPage: PageTreeNode) => {
    if (!draggedPageId || draggedPageId === targetPage.id) return
    if (isDescendant(pages, targetPage.id, draggedPageId)) return
    e.preventDefault()
    e.stopPropagation()
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const ratio = (e.clientY - rect.top) / Math.max(rect.height, 1)
    let position: DropPosition = 'inside'
    if (ratio < 0.28) position = 'before'
    else if (ratio > 0.72) position = 'after'
    setDropGroupId(null)
    setDropTarget({ pageId: targetPage.id, position })
  }

  const handleDropOnPage = async (e: DragEvent, targetPage: PageTreeNode) => {
    e.preventDefault()
    e.stopPropagation()
    const sourceId = draggedPageId || e.dataTransfer.getData('text/plain')
    const currentDrop = dropTarget
    setDraggedPageId(null)
    setDropTarget(null)
    setDropGroupId(null)

    if (!sourceId || sourceId === targetPage.id) return
    if (isDescendant(pages, targetPage.id, sourceId)) return

    const pos = currentDrop?.pageId === targetPage.id ? currentDrop.position : 'inside'

    if (pos === 'inside') {
      const existingKids = pages
        .filter((p) => p.parent_id === targetPage.id && p.id !== sourceId)
        .sort((a, b) => a.sort_order - b.sort_order)
      const nextOrder =
        existingKids.length > 0 ? existingKids[existingKids.length - 1].sort_order + 1000 : 1000
      updateExpandedPages((prev) => ({ ...prev, [targetPage.id]: true }))
      await onMovePage({
        id: sourceId,
        target_group_id: targetPage.group_id,
        target_parent_id: targetPage.id,
        target_sort_order: nextOrder,
      })
      return
    }

    const siblings = pages
      .filter(
        (p) =>
          p.group_id === targetPage.group_id &&
          p.parent_id === targetPage.parent_id &&
          p.id !== sourceId
      )
      .sort((a, b) => a.sort_order - b.sort_order)
    const idx = siblings.findIndex((s) => s.id === targetPage.id)
    let nextOrder = targetPage.sort_order
    if (pos === 'before') {
      const prevSibling = idx > 0 ? siblings[idx - 1] : null
      nextOrder = prevSibling
        ? (prevSibling.sort_order + targetPage.sort_order) / 2
        : targetPage.sort_order - 500
    } else {
      const nextSibling = idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null
      nextOrder = nextSibling
        ? (targetPage.sort_order + nextSibling.sort_order) / 2
        : targetPage.sort_order + 500
    }

    await onMovePage({
      id: sourceId,
      target_group_id: targetPage.group_id,
      target_parent_id: targetPage.parent_id,
      target_sort_order: nextOrder,
    })
  }

  const handleDropOnGroup = async (e: DragEvent, groupId: string) => {
    e.preventDefault()
    const sourceId = draggedPageId || e.dataTransfer.getData('text/plain')
    setDraggedPageId(null)
    setDropTarget(null)
    setDropGroupId(null)
    if (!sourceId) return
    const roots = pages
      .filter((p) => p.group_id === groupId && p.parent_id === null && p.id !== sourceId)
      .sort((a, b) => a.sort_order - b.sort_order)
    const nextOrder = roots.length > 0 ? roots[roots.length - 1].sort_order + 1000 : 1000
    await onMovePage({
      id: sourceId,
      target_group_id: groupId,
      target_parent_id: null,
      target_sort_order: nextOrder,
    })
  }

  const renderNode = (node: PageTreeNode, depth: number) => {
    const hasKids = node.children.length > 0
    const isExpanded = expandedPages[node.id] ?? true
    const isActive = node.id === activePageId
    const isRenaming = renamingId === node.id
    const isDropHere = dropTarget?.pageId === node.id

    return (
      <li
        key={node.id}
        data-page-id={node.id}
        data-expanded={hasKids ? String(isExpanded) : undefined}
        className="select-none"
      >
        <div
          draggable={!isRenaming}
          onDragStart={(e) => handleDragStart(e, node.id)}
          onDragEnd={() => {
            setDraggedPageId(null)
            setDropTarget(null)
            setDropGroupId(null)
          }}
          onDragOver={(e) => handleDragOverPage(e, node)}
          onDragLeave={() => {
            if (dropTarget?.pageId === node.id) setDropTarget(null)
          }}
          onDrop={(e) => handleDropOnPage(e, node)}
          onClick={() => onSelectPage(node.id)}
          onDoubleClick={(e) => {
            e.stopPropagation()
            setRenamingId(node.id)
            setRenameDraft(node.name)
          }}
          style={{ paddingLeft: `${8 + depth * 14}px` }}
          className={cn(
            'group relative flex h-8 cursor-pointer items-center gap-1 rounded-xl border border-transparent pr-1.5 text-[13.5px] transition-all',
            isActive
              ? 'nb-glass-active font-medium text-[var(--nb-text)]'
              : 'text-[var(--nb-text-secondary)] hover:bg-black/[0.04] hover:text-[var(--nb-text)] dark:hover:bg-white/[0.07]',
            isDropHere && dropTarget?.position === 'inside' && 'ring-2 ring-[var(--nb-accent)]/70',
            draggedPageId === node.id && 'opacity-45'
          )}
        >
          {isDropHere && dropTarget?.position === 'before' && (
            <span className="pointer-events-none absolute inset-x-2 top-0 h-0.5 rounded-full bg-[var(--nb-accent)]" />
          )}
          {isDropHere && dropTarget?.position === 'after' && (
            <span className="pointer-events-none absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-[var(--nb-accent)]" />
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              if (hasKids) toggleExpand(node.id)
            }}
            className={cn(
              'nb-glass-micro flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--nb-muted)]',
              !hasKids && 'pointer-events-none opacity-0'
            )}
            aria-label={isExpanded ? '收起子页面' : '展开子页面'}
          >
            {isExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </button>

          <PageIcon
            icon={node.icon}
            size={15}
            className="opacity-85"
          />

          {isRenaming ? (
            <input
              autoFocus
              value={renameDraft}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => commitPageRename(node.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitPageRename(node.id)
                if (e.key === 'Escape') setRenamingId(null)
              }}
              className="min-w-0 flex-1 rounded-md bg-[var(--nb-bg)] px-1.5 py-0.5 text-[13px] text-[var(--nb-text)] outline-none ring-1 ring-[var(--nb-accent)]"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate">{node.name}</span>
          )}

          {!isRenaming && (
            <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
              <button
                type="button"
                title="新建子页面"
                onClick={(e) => {
                  e.stopPropagation()
                  updateExpandedPages((prev) => ({ ...prev, [node.id]: true }))
                  void onCreatePage(node.group_id, node.id)
                }}
                className="nb-glass-micro flex h-5 w-5 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:text-[var(--nb-text)]"
              >
                <Plus className="size-3.5" />
              </button>
              <button
                type="button"
                title="重命名"
                onClick={(e) => {
                  e.stopPropagation()
                  setRenamingId(node.id)
                  setRenameDraft(node.name)
                }}
                className="nb-glass-micro flex h-5 w-5 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:text-[var(--nb-text)]"
              >
                <Pencil className="size-3" />
              </button>
              <button
                type="button"
                title="移入回收站"
                onClick={(e) => {
                  e.stopPropagation()
                  void onDeletePage(node.id)
                }}
                className="nb-glass-micro flex h-5 w-5 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:border-red-400/35 hover:bg-red-500/15 hover:text-[var(--nb-danger)]"
              >
                <Trash2 className="size-3" />
              </button>
            </div>
          )}
        </div>

        {hasKids && isExpanded && (
          <ul className="mt-0.5 space-y-0.5">{node.children.map((c) => renderNode(c, depth + 1))}</ul>
        )}
      </li>
    )
  }

  return (
    <aside
      ref={asideRef}
      aria-label="页面导航栏"
      aria-hidden={!open}
      style={{ width: open ? `${width}px` : '0px' }}
      className={cn(
        'nb-chrome-sidebar h-full shrink-0 overflow-hidden text-[var(--nb-text)]',
        skipMotion
          ? 'transition-none'
          : 'transition-[width] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
        open ? 'border-r border-[var(--nb-border)]' : 'pointer-events-none border-r-0'
      )}
    >
      {/* Fixed-width inner column prevents text wrap jitter during smooth slide/fade */}
      <div
        style={{ width: `${width}px` }}
        className={cn(
          'flex h-full flex-col',
          skipMotion
            ? 'transition-none'
            : 'transition-[transform,opacity] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
          open ? 'translate-x-0 opacity-100' : '-translate-x-3 opacity-0'
        )}
      >
      {/* Top workspace brand + 3 independent Liquid Glass buttons (8px gap, solo hover swell) */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-3">
        <div className="flex items-center gap-2 font-semibold tracking-tight">
          <BrandMark size={24} className="shadow-xs" />
          <span className="text-[14px]">NoteBook</span>
        </div>

        <div className="flex shrink-0 items-center gap-2" role="toolbar" aria-label="侧栏操作">
          {defaultGroupId && (
            <AdaptiveGlassButton
              glassEnabled={glassActive}
              material="clear"
              size="sm"
              pull={true}
              title="新建页面"
              aria-label="新建页面"
              onClick={() => void onCreatePage(defaultGroupId, null)}
              className="aspect-square! h-8! w-8! min-w-8! shrink-0! p-0! [&_svg]:size-3.5!"
            >
              <FilePlus className="size-3.5" />
            </AdaptiveGlassButton>
          )}
          <AdaptiveGlassButton
            glassEnabled={glassActive}
            material="clear"
            size="sm"
            pull={true}
            title="新建分组"
            aria-label="新建分组"
            onClick={() => setCreatingGroup(true)}
            className="aspect-square! h-8! w-8! min-w-8! shrink-0! p-0! [&_svg]:size-3.5!"
          >
            <FolderPlus className="size-3.5" />
          </AdaptiveGlassButton>
          <AdaptiveGlassButton
            glassEnabled={glassActive}
            material="clear"
            size="sm"
            pull={true}
            title="收起侧边栏"
            aria-label="收起侧边栏"
            aria-expanded={open}
            onClick={onCollapseSidebar}
            className="aspect-square! h-8! w-8! min-w-8! shrink-0! p-0! [&_svg]:size-3.5!"
          >
            <PanelLeftClose className="size-3.5" />
          </AdaptiveGlassButton>
        </div>
      </div>

      {/* Authentic GlassButton Search trigger (native swell + gel pull + sharp DirectWrite text) */}
      <div className="px-2.5 pb-3">
        <AdaptiveGlassButton
          glassEnabled={glassActive}
          material="clear"
          size="md"
          pull={true}
          onClick={onOpenSearch}
          aria-label="全局搜索笔记与公式"
          className="h-9 w-full justify-between px-3 text-[13px] font-medium"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Search className="size-3.5 shrink-0 opacity-75" />
            <span className="truncate">搜索笔记与公式…</span>
          </span>
          <kbd className="nb-glass-chip shrink-0 rounded-full px-2 py-0.5 font-mono text-[11px] font-medium leading-none opacity-80">
            {searchShortcutLabel}
          </kbd>
        </AdaptiveGlassButton>
      </div>

      {/* Scrollable tree area (pure DOM semantics) */}
      <nav className="nb-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {creatingGroup && (
          <div className="mb-2 px-1">
            <input
              autoFocus
              placeholder="输入分组名称后回车…"
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              onBlur={commitNewGroup}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void commitNewGroup()
                if (e.key === 'Escape') {
                  setCreatingGroup(false)
                  setNewGroupName('')
                }
              }}
              className="h-8 w-full rounded-xl border border-[var(--nb-accent)] bg-[var(--nb-bg)] px-2.5 text-[13px] text-[var(--nb-text)] outline-none"
            />
          </div>
        )}

        <div className="space-y-3">
          {groups.map((group) => {
            const roots = treesByGroup[group.id] ?? []
            const isRenamingThisGroup = renamingGroupId === group.id
            return (
              <section
                key={group.id}
                onDragOver={(e) => {
                  if (!draggedPageId) return
                  e.preventDefault()
                  setDropGroupId(group.id)
                }}
                onDragLeave={() => {
                  if (dropGroupId === group.id) setDropGroupId(null)
                }}
                onDrop={(e) => handleDropOnGroup(e, group.id)}
                className={cn(
                  'rounded-xl transition-colors',
                  dropGroupId === group.id && 'bg-[var(--nb-accent-soft)]'
                )}
              >
                <div className="group flex h-7 items-center gap-1 px-1.5 text-[11.5px] font-semibold text-[var(--nb-muted)]">
                  <button
                    type="button"
                    onClick={() => void onToggleGroupCollapse(group.id, !group.collapsed)}
                    className="nb-glass-micro flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md hover:text-[var(--nb-text)]"
                    aria-label={group.collapsed ? '展开分组' : '折叠分组'}
                  >
                    {group.collapsed ? (
                      <ChevronRight className="size-3.5" />
                    ) : (
                      <ChevronDown className="size-3.5" />
                    )}
                  </button>

                  {isRenamingThisGroup ? (
                    <input
                      autoFocus
                      value={groupDraft}
                      onChange={(e) => setGroupDraft(e.target.value)}
                      onBlur={() => void commitGroupRename(group.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void commitGroupRename(group.id)
                        if (e.key === 'Escape') setRenamingGroupId(null)
                      }}
                      className="min-w-0 flex-1 rounded bg-[var(--nb-bg)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--nb-text)] outline-none ring-1 ring-[var(--nb-accent)]"
                    />
                  ) : (
                    <span
                      onDoubleClick={() => {
                        setRenamingGroupId(group.id)
                        setGroupDraft(group.name)
                      }}
                      className="min-w-0 flex-1 cursor-pointer truncate tracking-wide hover:text-[var(--nb-text)]"
                      onClick={() => void onToggleGroupCollapse(group.id, !group.collapsed)}
                    >
                      {group.name}
                    </span>
                  )}

                  {!isRenamingThisGroup && (
                    <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                      <button
                        type="button"
                        title="在分组内新建页面"
                        onClick={() => void onCreatePage(group.id, null)}
                        className="nb-glass-micro flex h-5 w-5 cursor-pointer items-center justify-center rounded-md hover:text-[var(--nb-text)]"
                      >
                        <FilePlus className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        title="重命名分组"
                        onClick={() => {
                          setRenamingGroupId(group.id)
                          setGroupDraft(group.name)
                        }}
                        className="nb-glass-micro flex h-5 w-5 cursor-pointer items-center justify-center rounded-md hover:text-[var(--nb-text)]"
                      >
                        <Pencil className="size-3" />
                      </button>
                      {groups.length > 1 && (
                        <button
                          type="button"
                          title="删除分组（移入回收站）"
                          onClick={() => void onDeleteGroup(group.id)}
                          className="nb-glass-micro flex h-5 w-5 cursor-pointer items-center justify-center rounded-md hover:border-red-400/35 hover:bg-red-500/15 hover:text-[var(--nb-danger)]"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {!group.collapsed && (
                  <ul className="mt-0.5 space-y-0.5">
                    {roots.length === 0 ? (
                      <li className="px-3 py-1.5">
                        <AdaptiveGlassButton
                          glassEnabled={glassActive}
                          material="clear"
                          size="sm"
                          pull={true}
                          icon={<Plus className="size-3.5" />}
                          iconPosition="start"
                          onClick={() => void onCreatePage(group.id, null)}
                          className="h-8 px-3.5 text-xs font-medium"
                        >
                          新建第一篇笔记
                        </AdaptiveGlassButton>
                      </li>
                    ) : (
                      roots.map((node) => renderNode(node, 0))
                    )}
                  </ul>
                )}
              </section>
            )
          })}
        </div>
      </nav>

      {/* Bottom 3 independent Liquid Glass buttons: Trash | Import/Export | Settings (8px gap, solo hover swell) */}
      <footer className="shrink-0 border-t border-[var(--nb-border)] px-2.5 py-2.5">
        <div className="flex w-full items-center gap-2" role="toolbar" aria-label="底部功能栏">
          <AdaptiveGlassButton
            glassEnabled={glassActive}
            size="sm"
            material="clear"
            pull={true}
            onClick={onOpenTrash}
            title="回收站（保留 30 天）"
            className="h-8! flex-auto! justify-center gap-1! px-2! text-[11.5px]! font-medium whitespace-nowrap [&_svg]:size-3.5!"
          >
            <Trash2 className="size-3.5 shrink-0" />
            <span>回收站</span>
            {trashCount > 0 && (
              <span className="nb-glass-chip rounded-full px-1 py-0.5 font-mono text-[10px] leading-none">
                {trashCount}
              </span>
            )}
          </AdaptiveGlassButton>

          <AdaptiveGlassButton
            glassEnabled={glassActive}
            size="sm"
            material="clear"
            pull={true}
            onClick={onOpenTransfer}
            title="导入与导出"
            className="h-8! flex-auto! justify-center gap-1! px-2! text-[11.5px]! font-medium whitespace-nowrap [&_svg]:size-3.5!"
          >
            <ArrowDownUp className="size-3.5 shrink-0" />
            <span>导入导出</span>
          </AdaptiveGlassButton>

          <AdaptiveGlassButton
            glassEnabled={glassActive}
            size="sm"
            material="clear"
            pull={true}
            onClick={() =>
              availableUpdateVersion && onOpenUpdate ? onOpenUpdate() : onOpenSettings()
            }
            title={
              availableUpdateVersion
                ? `发现新版本 v${availableUpdateVersion}（点击查看更新）`
                : '偏好设置'
            }
            className="h-8! flex-auto! justify-center gap-1! px-2! text-[11.5px]! font-medium whitespace-nowrap [&_svg]:size-3.5!"
          >
            <Settings className="size-3.5 shrink-0" />
            <span>设置</span>
            {availableUpdateVersion && (
              <span
                aria-label={`发现新版本 v${availableUpdateVersion}`}
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--nb-accent)]"
              />
            )}
          </AdaptiveGlassButton>
        </div>
      </footer>
      </div>
    </aside>
  )
}
