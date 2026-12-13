import { FileText, Folder, RotateCcw, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { notebookApi } from '@/lib/ipc'
import type { TrashItem } from '@/lib/types'
import { formatRelativeTime } from '@/lib/utils'
import { AdaptiveActionButton, AdaptiveGlassDialog } from './GlassSurface'

export interface TrashDialogProps {
  open: boolean
  glassEnabled: boolean
  onOpenChange: (open: boolean) => void
  onChanged: () => Promise<void>
  onNotify: (msg: string, variant?: 'info' | 'success' | 'warning' | 'error') => void
}

export function TrashDialog({
  open,
  glassEnabled,
  onOpenChange,
  onChanged,
  onNotify,
}: TrashDialogProps) {
  const [items, setItems] = useState<TrashItem[]>([])
  const [loading, setLoading] = useState(false)
  const [confirmEmpty, setConfirmEmpty] = useState(false)

  const load = async () => {
    setLoading(true)
    try {
      const list = await notebookApi.listTrash()
      setItems(list)
    } catch (err) {
      onNotify(`加载回收站失败：${String(err)}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (open) {
      setConfirmEmpty(false)
      void load()
    }
  }, [open])

  const handleRestore = async (item: TrashItem) => {
    try {
      await notebookApi.restoreTrashItem(item.kind, item.id)
      await load()
      await onChanged()
      onNotify(`已恢复「${item.name}」`, 'success')
    } catch (err) {
      onNotify(`恢复失败：${String(err)}`, 'error')
    }
  }

  const handlePurge = async (item: TrashItem) => {
    try {
      await notebookApi.purgeTrashItem(item.kind, item.id)
      await load()
      await onChanged()
      onNotify(`已永久删除「${item.name}」`, 'info')
    } catch (err) {
      onNotify(`永久删除失败：${String(err)}`, 'error')
    }
  }

  const handleEmptyTrash = async () => {
    try {
      const res = await notebookApi.emptyTrash()
      setConfirmEmpty(false)
      await load()
      await onChanged()
      onNotify(`已清空回收站（清理 ${res.purged_count} 项并整理孤立附件空间）`, 'success')
    } catch (err) {
      onNotify(`清空回收站失败：${String(err)}`, 'error')
    }
  }

  const daysRemaining = (expiresAt: number) =>
    Math.max(1, Math.ceil((expiresAt - Date.now()) / 86400_000))

  return (
    <AdaptiveGlassDialog
      open={open}
      onOpenChange={onOpenChange}
      glassEnabled={glassEnabled}
      title="回收站"
      description="删除的页面与分组默认保留 30 天，可随时恢复；清空回收站将同时触发孤立附件 GC 与空间整理。"
      maxWidthClass="w-[min(38rem,calc(100vw-2rem))]"
      footer={
        <>
          {items.length > 0 &&
            (confirmEmpty ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-[var(--nb-danger)]">确认彻底清空？</span>
                <AdaptiveActionButton
                  glassEnabled={glassEnabled}
                  variant="danger"
                  onClick={() => void handleEmptyTrash()}
                >
                  确认清空并 GC
                </AdaptiveActionButton>
                <AdaptiveActionButton
                  glassEnabled={glassEnabled}
                  onClick={() => setConfirmEmpty(false)}
                >
                  取消
                </AdaptiveActionButton>
              </div>
            ) : (
              <AdaptiveActionButton
                glassEnabled={glassEnabled}
                variant="danger"
                onClick={() => setConfirmEmpty(true)}
              >
                <Trash2 className="size-3.5" />
                <span>清空回收站</span>
              </AdaptiveActionButton>
            ))}
          <AdaptiveActionButton glassEnabled={glassEnabled} onClick={() => onOpenChange(false)}>
            关闭
          </AdaptiveActionButton>
        </>
      }
    >
      {loading ? (
        <div className="py-12 text-center text-sm text-[var(--nb-muted)]">正在加载回收站…</div>
      ) : items.length === 0 ? (
        <div className="py-12 text-center text-sm text-[var(--nb-muted)]">回收站为空</div>
      ) : (
        <ul className="space-y-2">
          {items.map((item) => (
            <li
              key={`${item.kind}-${item.id}`}
              className="flex items-center justify-between gap-3 rounded-xl border border-black/8 bg-black/[0.025] px-3.5 py-2.5 dark:border-white/10 dark:bg-white/[0.04]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-black/6 text-[var(--nb-muted)] dark:bg-white/8">
                  {item.kind === 'group' ? (
                    <Folder className="size-4" />
                  ) : (
                    <FileText className="size-4" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium text-[var(--nb-text)]">
                    {item.name}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--nb-muted)]">
                    {item.kind === 'group' ? '分组' : '页面'} · 删除于{' '}
                    {formatRelativeTime(item.deleted_at)} · 剩余 {daysRemaining(item.expires_at)} 天
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleRestore(item)}
                  className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full border border-black/10 px-3 text-xs font-medium hover:bg-black/8 dark:border-white/15 dark:hover:bg-white/10"
                >
                  <RotateCcw className="size-3.5" />
                  <span>恢复</span>
                </button>
                <button
                  type="button"
                  title="永久删除"
                  onClick={() => void handlePurge(item)}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--nb-muted)] hover:bg-red-500/15 hover:text-[var(--nb-danger)]"
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </AdaptiveGlassDialog>
  )
}
