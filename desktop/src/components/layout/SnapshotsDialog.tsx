import { Camera, Clock, RotateCcw, Terminal, User } from 'lucide-react'
import { useEffect, useState } from 'react'
import { notebookApi } from '@/lib/ipc'
import type { Page, PageDetail, PageSnapshot } from '@/lib/types'
import { formatDateTime, formatRelativeTime } from '@/lib/utils'
import { AdaptiveActionButton, AdaptiveGlassDialog } from './GlassSurface'

export interface SnapshotsDialogProps {
  open: boolean
  glassEnabled: boolean
  page: Page | null
  onOpenChange: (open: boolean) => void
  onRestored: (detail: PageDetail) => void
  onNotify: (msg: string, variant?: 'info' | 'success' | 'warning' | 'error') => void
}

export function SnapshotsDialog({
  open,
  glassEnabled,
  page,
  onOpenChange,
  onRestored,
  onNotify,
}: SnapshotsDialogProps) {
  const [snapshots, setSnapshots] = useState<PageSnapshot[]>([])
  const [loading, setLoading] = useState(false)
  const [creating, setCreating] = useState(false)
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null)

  const refresh = async () => {
    if (!page) return
    setLoading(true)
    try {
      const list = await notebookApi.listSnapshots(page.id)
      setSnapshots(list)
    } catch (err) {
      onNotify(`读取历史快照失败：${String(err)}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (open && page) {
      setConfirmRestoreId(null)
      void refresh()
    }
  }, [open, page?.id])

  const handleCreateManual = async () => {
    if (!page) return
    setCreating(true)
    try {
      await notebookApi.createSnapshot(page.id, '手动创建的恢复点')
      await refresh()
      onNotify('已为当前页面创建历史快照', 'success')
    } catch (err) {
      onNotify(`创建快照失败：${String(err)}`, 'error')
    } finally {
      setCreating(false)
    }
  }

  const handleRestore = async (snapshotId: string) => {
    if (!page) return
    try {
      const detail = await notebookApi.restoreSnapshot(page.id, snapshotId)
      onRestored(detail)
      onOpenChange(false)
      onNotify('已回滚至所选历史快照', 'success')
    } catch (err) {
      onNotify(`回滚快照失败：${String(err)}`, 'error')
    }
  }

  return (
    <AdaptiveGlassDialog
      open={open}
      onOpenChange={onOpenChange}
      glassEnabled={glassEnabled}
      title="页面历史快照"
      description={
        page
          ? `「${page.name}」每页独立滚动保留最新 20 条 zstd 压缩快照（CLI 写入前自动强制留档）`
          : undefined
      }
      maxWidthClass="w-[min(38rem,calc(100vw-2rem))]"
      footer={
        <>
          <AdaptiveActionButton
            glassEnabled={glassEnabled}
            variant="primary"
            disabled={!page || creating}
            onClick={() => void handleCreateManual()}
          >
            <Camera className="size-3.5" />
            <span>{creating ? '保存中…' : '立即打快照'}</span>
          </AdaptiveActionButton>
          <AdaptiveActionButton glassEnabled={glassEnabled} onClick={() => onOpenChange(false)}>
            关闭
          </AdaptiveActionButton>
        </>
      }
    >
      {loading ? (
        <div className="py-12 text-center text-sm text-[var(--nb-muted)]">正在读取快照列表…</div>
      ) : snapshots.length === 0 ? (
        <div className="py-12 text-center text-sm text-[var(--nb-muted)]">
          当前页面暂无历史快照，可点击下方「立即打快照」留档。
        </div>
      ) : (
        <ul className="space-y-2">
          {snapshots.map((snap) => {
            const isConfirming = confirmRestoreId === snap.id
            const badge =
              snap.source === 'cli'
                ? { label: 'CLI 写前留档', icon: <Terminal className="size-3" />, cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-400' }
                : snap.source === 'manual'
                  ? { label: '手动快照', icon: <User className="size-3" />, cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400' }
                  : { label: '自动节流', icon: <Clock className="size-3" />, cls: 'bg-neutral-500/15 text-[var(--nb-text-secondary)]' }

            return (
              <li
                key={snap.id}
                className="flex items-center justify-between gap-3 rounded-xl border border-black/8 bg-black/[0.025] px-3.5 py-2.5 dark:border-white/10 dark:bg-white/[0.04]"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}
                    >
                      {badge.icon}
                      {badge.label}
                    </span>
                    <span className="text-xs font-medium text-[var(--nb-text)]">
                      {formatRelativeTime(snap.created_at)}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--nb-muted)]">
                      {formatDateTime(snap.created_at)}
                    </span>
                  </div>
                  <div className="mt-1 truncate text-xs text-[var(--nb-muted)]">
                    {snap.note || '无备注'}
                    {snap.block_count !== undefined && ` · ${snap.block_count} 个块`}
                  </div>
                </div>

                <div className="shrink-0">
                  {isConfirming ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleRestore(snap.id)}
                        className="h-7 cursor-pointer rounded-full bg-[var(--nb-accent)] px-3 text-xs font-medium text-white hover:brightness-110"
                      >
                        确认回滚
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRestoreId(null)}
                        className="h-7 cursor-pointer rounded-full bg-black/8 px-2.5 text-xs hover:bg-black/14 dark:bg-white/10"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmRestoreId(snap.id)}
                      className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-black/10 px-3 text-xs font-medium transition-colors hover:bg-black/8 dark:border-white/15 dark:hover:bg-white/10"
                    >
                      <RotateCcw className="size-3.5" />
                      <span>回滚</span>
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </AdaptiveGlassDialog>
  )
}
