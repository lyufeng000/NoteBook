import { Camera, Clock, RotateCcw, Terminal, User } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { notebookApi } from '@/lib/ipc'
import type { Page, PageDetail, PageSnapshot } from '@/lib/types'
import { formatDateTime, formatRelativeTime } from '@/lib/utils'
import {
  AdaptiveGlassActionButton,
  AdaptiveGlassButton,
  AdaptiveGlassDialog,
} from './GlassSurface'

export interface SnapshotsDialogProps {
  open: boolean
  glassEnabled: boolean
  page: Page | null
  maxSnapshots?: number
  onOpenChange: (open: boolean) => void
  onRestored: (detail: PageDetail) => void
  onNotify: (msg: string, variant?: 'info' | 'success' | 'warning' | 'error') => void
  /** Flush pending editor edits before snapshotting or rolling back; false aborts the action. */
  beforeAction?: () => Promise<boolean>
}

export function SnapshotsDialog({
  open,
  glassEnabled,
  page,
  maxSnapshots = 20,
  onOpenChange,
  onRestored,
  onNotify,
  beforeAction,
}: SnapshotsDialogProps) {
  const [snapshots, setSnapshots] = useState<PageSnapshot[]>([])
  const [loading, setLoading] = useState(false)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null)
  const reqSeqRef = useRef(0)
  const confirmTimerRef = useRef<number | null>(null)

  const clearConfirmTimer = () => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
  }

  useEffect(() => {
    return () => clearConfirmTimer()
  }, [])

  const refresh = async () => {
    if (!page) return
    const seq = ++reqSeqRef.current
    setLoading(true)
    try {
      const list = await notebookApi.listSnapshots(page.id)
      if (seq !== reqSeqRef.current) return
      setSnapshots(list)
    } catch (err) {
      if (seq !== reqSeqRef.current) return
      onNotify(`读取历史快照失败：${String(err)}`, 'error')
    } finally {
      if (seq === reqSeqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    setConfirmRestoreId(null)
    clearConfirmTimer()
    setSnapshots([])
    if (open && page) {
      void refresh()
    } else {
      reqSeqRef.current += 1
      setLoading(false)
    }
  }, [open, page?.id])

  const handleCreateManual = async () => {
    if (!page || restoringId) return
    if (beforeAction) {
      const saved = await beforeAction().catch(() => false)
      if (!saved) {
        const message = '当前页面存在未保存的修改，已取消创建快照'
        onNotify(message, 'error')
        throw new Error(message)
      }
    }
    try {
      await notebookApi.createSnapshot(page.id, '手动创建的恢复点')
      await refresh()
      onNotify('已为当前页面创建历史快照', 'success')
    } catch (err) {
      onNotify(`创建快照失败：${String(err)}`, 'error')
      throw err
    }
  }

  const handleRestore = async (snapshotId: string) => {
    if (!page || restoringId) return
    if (confirmRestoreId !== snapshotId) {
      setConfirmRestoreId(snapshotId)
      clearConfirmTimer()
      confirmTimerRef.current = window.setTimeout(() => {
        confirmTimerRef.current = null
        setConfirmRestoreId(null)
      }, 4000)
      return { __nbCancelled: true } as unknown as void
    }
    setConfirmRestoreId(null)
    clearConfirmTimer()
    setRestoringId(snapshotId)
    if (beforeAction) {
      const saved = await beforeAction().catch(() => false)
      if (!saved) {
        setRestoringId(null)
        const message = '当前页面存在未保存的修改，已取消回滚历史快照'
        onNotify(message, 'error')
        throw new Error(message)
      }
    }
    try {
      const detail = await notebookApi.restoreSnapshot(page.id, snapshotId)
      onRestored(detail)
      onOpenChange(false)
      onNotify('已回滚至所选历史快照', 'success')
    } catch (err) {
      onNotify(`回滚快照失败：${String(err)}`, 'error')
      throw err
    } finally {
      setRestoringId(null)
    }
  }

  return (
    <AdaptiveGlassDialog
      open={open}
      onOpenChange={onOpenChange}
      glassEnabled={glassEnabled}
      dismissible={!restoringId}
      title="页面历史快照"
      description={
        page
          ? `「${page.name}」每页独立滚动保留最新 ${maxSnapshots} 条 zstd 压缩快照（CLI 写入前自动强制留档）`
          : undefined
      }
      maxWidthClass="w-[min(40rem,calc(100vw-2rem))]"
      footer={
        <>
          <AdaptiveGlassActionButton
            glassEnabled={glassEnabled}
            material="tinted"
            size="sm"
            icon={<Camera className="size-3.5" />}
            pendingLabel="保存中…"
            successLabel="已保存快照"
            errorLabel="保存失败"
            resetAfter={2000}
            disabled={!page || Boolean(restoringId)}
            onAction={handleCreateManual}
            className="bg-[var(--nb-accent)] text-[var(--nb-accent-contrast)]"
          >
            立即打快照
          </AdaptiveGlassActionButton>
          <AdaptiveGlassButton
            glassEnabled={glassEnabled}
            material="tinted"
            size="sm"
            pull={true}
            disabled={Boolean(restoringId)}
            onClick={() => onOpenChange(false)}
            className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
          >
            关闭
          </AdaptiveGlassButton>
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
            const badge =
              snap.source === 'cli'
                ? {
                    label: 'CLI 写前留档',
                    icon: <Terminal className="size-3" />,
                    cls: 'bg-[var(--nb-accent-soft)] text-[var(--nb-accent-text)]',
                  }
                : snap.source === 'manual'
                  ? {
                      label: '手动快照',
                      icon: <User className="size-3" />,
                      cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
                    }
                  : {
                      label: '自动节流',
                      icon: <Clock className="size-3" />,
                      cls: 'bg-neutral-500/15 text-[var(--nb-text-secondary)]',
                    }

            return (
              <li
                key={snap.id}
                className="flex items-center justify-between gap-3 rounded-2xl border border-black/8 bg-[#f5f7fb] px-3.5 py-2.5 dark:border-white/10 dark:bg-[#1e222b]"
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
                  <AdaptiveGlassActionButton
                    glassEnabled={glassEnabled}
                    material="tinted"
                    size="sm"
                    icon={<RotateCcw className="size-3.5" />}
                    pendingLabel="回滚中…"
                    successLabel="已回滚"
                    disabled={Boolean(restoringId)}
                    onAction={() => handleRestore(snap.id)}
                    className={
                      confirmRestoreId === snap.id
                        ? 'bg-[var(--nb-accent)] text-[var(--nb-accent-contrast)]'
                        : 'bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100'
                    }
                  >
                    {confirmRestoreId === snap.id ? '确认回滚' : '回滚'}
                  </AdaptiveGlassActionButton>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </AdaptiveGlassDialog>
  )
}
