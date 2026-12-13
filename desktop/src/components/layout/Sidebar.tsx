import {
  ArrowDownUp,
  ChevronDown,
  ChevronRight,
  FilePlus,
  FileText,
  FolderPlus,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useState, type DragEvent } from 'react'
import type { Group, Page, PageTreeNode } from '@/lib/types'
import { cn } from '@/lib/utils'

type DropPosition = 'before' | 'inside' | 'after'

interface DragTargetState {
  pageId: string
  position: DropPosition
}

export interface SidebarProps {
  width: number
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
  onTogglePinPage: (id: string, pinned: boolean) => Promise<void>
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
  width,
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
  onTogglePinPage,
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
  const [expandedPages, setExpandedPages] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {}
    for (const p of pages) {
      if (pages.some((c) => c.parent_id === p.id)) init[p.id] = true
    }
    return init
  })
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null)
  const [groupDraft, setGroupDraft] = useState('')
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')

  const [draggedPageId, setDraggedPageId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<DragTargetState | null>(null)
  const [dropGroupId, setDropGroupId] = useState<string | null>(null)

  // Ensure ancestor chain of the active page is expanded in the sidebar tree
  useEffect(() => {
    if (!activePageId) return
    const byId = new Map(pages.map((p) => [p.id, p]))
    const toExpand: string[] = []
    let cur = byId.get(activePageId)
    const visited = new Set<string>()
    while (cur?.parent_id && !visited.has(cur.parent_id)) {
      visited.add(cur.parent_id)
      toExpand.push(cur.parent_id)
      cur = byId.get(cur.parent_id)
    }
    if (toExpand.length > 0) {
      setExpandedPages((prev) => {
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
  }, [activePageId, pages])

  const pinnedPages = useMemo(
    () =>
      pages
        .filter((p) => p.pinned && p.deleted_at === null)
        .sort((a, b) => a.sort_order - b.sort_order),
    [pages]
  )

  const treesByGroup = useMemo(() => {
    const out: Record<string, PageTreeNode[]> = {}
    for (const g of groups) {
      out[g.id] = buildTreeForGroup(pages, g.id)
    }
    return out
  }, [groups, pages])

  const toggleExpand = (pageId: string) => {
    setExpandedPages((prev) => ({ ...prev, [pageId]: !(prev[pageId] ?? true) }))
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
      setExpandedPages((prev) => ({ ...prev, [targetPage.id]: true }))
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
      <li key={node.id} className="select-none">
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
            'group relative flex h-8 cursor-pointer items-center gap-1 rounded-md pr-1.5 text-[13.5px] transition-colors',
            isActive
              ? 'bg-[var(--nb-surface-active)] font-medium text-[var(--nb-text)]'
              : 'text-[var(--nb-text-secondary)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]',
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
              'flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--nb-muted)] hover:bg-black/6 dark:hover:bg-white/10',
              !hasKids && 'pointer-events-none opacity-0'
            )}
            aria-label={isExpanded ? '收起子页面' : '展开子页面'}
          >
            {isExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </button>

          <span className="flex w-4 shrink-0 items-center justify-center text-[13px] opacity-80">
            {node.icon ? node.icon : <FileText className="size-3.5 text-[var(--nb-muted)]" />}
          </span>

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
              className="min-w-0 flex-1 rounded bg-[var(--nb-bg)] px-1.5 py-0.5 text-[13px] text-[var(--nb-text)] outline-none ring-1 ring-[var(--nb-accent)]"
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
                  setExpandedPages((prev) => ({ ...prev, [node.id]: true }))
                  void onCreatePage(node.group_id, node.id)
                }}
                className="flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/12"
              >
                <Plus className="size-3.5" />
              </button>
              <button
                type="button"
                title={node.pinned ? '取消置顶' : '置顶到常用页'}
                onClick={(e) => {
                  e.stopPropagation()
                  void onTogglePinPage(node.id, !node.pinned)
                }}
                className="flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/12"
              >
                {node.pinned ? <PinOff className="size-3" /> : <Pin className="size-3" />}
              </button>
              <button
                type="button"
                title="重命名"
                onClick={(e) => {
                  e.stopPropagation()
                  setRenamingId(node.id)
                  setRenameDraft(node.name)
                }}
                className="flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/12"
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
                className="flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--nb-muted)] hover:bg-red-500/15 hover:text-[var(--nb-danger)]"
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
      aria-label="页面导航栏"
      style={{ width: `${width}px` }}
      className="flex h-full shrink-0 flex-col border-r border-[var(--nb-border)] bg-[var(--nb-sidebar-bg)] text-[var(--nb-text)]"
    >
      {/* Top workspace brand + collapse */}
      <div className="flex h-11 shrink-0 items-center justify-between px-3">
        <div className="flex items-center gap-2 font-semibold tracking-tight">
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[var(--nb-text)] text-xs font-bold text-[var(--nb-bg)]">
            N
          </span>
          <span className="text-[14px]">NoteBook</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="新建分组"
            onClick={() => setCreatingGroup(true)}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
          >
            <FolderPlus className="size-4" />
          </button>
          <button
            type="button"
            title="收起侧边栏"
            onClick={onCollapseSidebar}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
          >
            <PanelLeftClose className="size-4" />
          </button>
        </div>
      </div>

      {/* Quick Search trigger */}
      <div className="px-2.5 pb-2">
        <button
          type="button"
          onClick={onOpenSearch}
          className="flex h-8 w-full cursor-pointer items-center justify-between rounded-lg border border-[var(--nb-border)] bg-[var(--nb-bg)]/80 px-2.5 text-[13px] text-[var(--nb-muted)] transition-colors hover:border-[var(--nb-muted)]/40 hover:text-[var(--nb-text)]"
        >
          <span className="flex items-center gap-2">
            <Search className="size-3.5" />
            <span>搜索笔记与公式…</span>
          </span>
          <kbd className="rounded bg-[var(--nb-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--nb-muted)]">
            {searchShortcutLabel}
          </kbd>
        </button>
      </div>

      {/* Scrollable tree area */}
      <nav className="nb-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {/* Pinned / Favorites */}
        {pinnedPages.length > 0 && (
          <section className="mb-3">
            <div className="px-2 py-1 text-[11px] font-semibold tracking-wider text-[var(--nb-muted)] uppercase">
              常用置顶
            </div>
            <ul className="space-y-0.5">
              {pinnedPages.map((p) => (
                <li key={`pin-${p.id}`}>
                  <div
                    onClick={() => onSelectPage(p.id)}
                    className={cn(
                      'group flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-[13.5px] transition-colors',
                      p.id === activePageId
                        ? 'bg-[var(--nb-surface-active)] font-medium text-[var(--nb-text)]'
                        : 'text-[var(--nb-text-secondary)] hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]'
                    )}
                  >
                    <span className="flex w-4 shrink-0 items-center justify-center text-[13px]">
                      {p.icon || <Pin className="size-3 text-[var(--nb-accent)]" />}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    <button
                      type="button"
                      title="取消置顶"
                      onClick={(e) => {
                        e.stopPropagation()
                        void onTogglePinPage(p.id, false)
                      }}
                      className="hidden h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] group-hover:flex dark:hover:bg-white/10"
                    >
                      <PinOff className="size-3" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Inline new group input */}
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
              className="h-8 w-full rounded-md border border-[var(--nb-accent)] bg-[var(--nb-bg)] px-2 text-[13px] text-[var(--nb-text)] outline-none"
            />
          </div>
        )}

        {/* Groups & infinite hierarchy page trees */}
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
                  'rounded-lg transition-colors',
                  dropGroupId === group.id && 'bg-[var(--nb-accent-soft)]'
                )}
              >
                <div className="group flex h-7 items-center gap-1 px-1.5 text-[11.5px] font-semibold text-[var(--nb-muted)]">
                  <button
                    type="button"
                    onClick={() => void onToggleGroupCollapse(group.id, !group.collapsed)}
                    className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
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
                      className="min-w-0 flex-1 rounded bg-[var(--nb-bg)] px-1 py-0.5 text-[12px] font-medium text-[var(--nb-text)] outline-none ring-1 ring-[var(--nb-accent)]"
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
                        className="flex h-5 w-5 cursor-pointer items-center justify-center rounded hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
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
                        className="flex h-5 w-5 cursor-pointer items-center justify-center rounded hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
                      >
                        <Pencil className="size-3" />
                      </button>
                      {groups.length > 1 && (
                        <button
                          type="button"
                          title="删除分组（移入回收站）"
                          onClick={() => void onDeleteGroup(group.id)}
                          className="flex h-5 w-5 cursor-pointer items-center justify-center rounded hover:bg-red-500/15 hover:text-[var(--nb-danger)]"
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
                      <li className="px-6 py-1.5 text-xs text-[var(--nb-muted)]">
                        <button
                          type="button"
                          onClick={() => void onCreatePage(group.id, null)}
                          className="cursor-pointer hover:text-[var(--nb-text)] hover:underline"
                        >
                          + 新建第一篇笔记
                        </button>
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

      {/* Bottom minimalist bar: Trash, Import/Export, Settings */}
      <footer className="flex shrink-0 items-center justify-between border-t border-[var(--nb-border)] px-2 py-1.5 text-[12.5px] text-[var(--nb-muted)]">
        <button
          type="button"
          onClick={onOpenTrash}
          className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2 transition-colors hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
          title="回收站（保留 30 天）"
        >
          <Trash2 className="size-3.5" />
          <span>回收站</span>
          {trashCount > 0 && (
            <span className="rounded-full bg-[var(--nb-surface-active)] px-1.5 text-[11px] font-medium text-[var(--nb-text-secondary)]">
              {trashCount}
            </span>
          )}
        </button>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onOpenTransfer}
            className="flex h-8 cursor-pointer items-center gap-1 rounded-md px-2 transition-colors hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
            title="导入与导出"
          >
            <ArrowDownUp className="size-3.5" />
            <span className="hidden xl:inline">导入导出</span>
          </button>
          <button
            type="button"
            onClick={() => (availableUpdateVersion && onOpenUpdate ? onOpenUpdate() : onOpenSettings())}
            className="relative flex h-8 cursor-pointer items-center gap-1 rounded-md px-2 transition-colors hover:bg-[var(--nb-surface-hover)] hover:text-[var(--nb-text)]"
            title={
              availableUpdateVersion
                ? `发现新版本 v${availableUpdateVersion}（点击查看更新）`
                : '偏好设置'
            }
          >
            <Settings className="size-3.5" />
            <span>设置</span>
            {availableUpdateVersion && (
              <span
                aria-label={`发现新版本 v${availableUpdateVersion}`}
                className="h-1.5 w-1.5 rounded-full bg-[var(--nb-accent)]"
              />
            )}
          </button>
        </div>
      </footer>
    </aside>
  )
}
