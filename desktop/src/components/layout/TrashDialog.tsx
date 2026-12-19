import { Folder, RotateCcw, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { notebookApi } from '@/lib/ipc'
import type { TrashItem } from '@/lib/types'
import { formatRelativeTime } from '@/lib/utils'
import {
  AdaptiveGlassActionButton,
  AdaptiveGlassButton,
  AdaptiveGlassDialog,
  AdaptiveGlassSlideToConfirm,
} from './GlassSurface'
import { PageIcon } from './PageIcon'

export interface TrashDialogProps {
  open: boolean
  glassEnabled: boolean
  retentionDays?: number
  onOpenChange: (open: boolean) => void
  onChanged: () => Promise<void>
  onNotify: (msg: string, variant?: 'info' | 'success' | 'warning' | 'error') => void
  /** Flush pending editor edits before emptying trash + running asset GC; false aborts. */
  beforeAction?: () => Promise<boolean>
}

export function TrashDialog({
  open,
  glassEnabled,
  retentionDays = 30,
  onOpenChange,
  onChanged,
  onNotify,
  beforeAction,
}: TrashDialogProps) {
  const [items, setItems] = useState<TrashItem[]>([])
  const [loading, setLoading] = useState(false)
  const [confirmPurgeKey, setConfirmPurgeKey] = useState<string | null>(null)
  const [purgingKey, setPurgingKey] = useState<string | null>(null)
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

  const load = async () => {
    setLoading(true)
    setConfirmPurgeKey(null)
    clearConfirmTimer()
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
      void load()
    } else {
      setConfirmPurgeKey(null)
      clearConfirmTimer()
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
      throw err
    }
  }

  const handlePurge = async (item: TrashItem) => {
    const key = `${item.kind}-${item.id}`
    if (purgingKey === key) return
    if (confirmPurgeKey !== key) {
      setConfirmPurgeKey(key)
      clearConfirmTimer()
      confirmTimerRef.current = window.setTimeout(() => {
        confirmTimerRef.current = null
        setConfirmPurgeKey(null)
      }, 4000)
      return
    }
    setConfirmPurgeKey(null)
    clearConfirmTimer()
    setPurgingKey(key)
    try {
      await notebookApi.purgeTrashItem(item.kind, item.id)
      await load()
      await onChanged()
      onNotify(`已永久删除「${item.name}」`, 'info')
    } catch (err) {
      onNotify(`永久删除失败：${String(err)}`, 'error')
    } finally {
      setPurgingKey(null)
    }
  }

  const handleEmptyTrash = async () => {
    try {
      if (beforeAction) {
        const flushed = await beforeAction().catch(() => false)
        if (!flushed) {
          const msg = '当前页面保存失败或存在版本冲突，已取消清空回收站，以免刚粘贴的附件被误清理'
          onNotify(msg, 'error')
          throw new Error(msg)
        }
      }
      const res = await notebookApi.emptyTrash()
      await load()
      await onChanged()
      onNotify(`已清空回收站（清理 ${res.purged_count} 项并整理孤立附件空间）`, 'success')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('已取消清空回收站')) {
        onNotify(`清空回收站失败：${msg}`, 'error')
      }
      throw err
    }
  }

  const daysRemaining = (expiresAt: number) =>
    Math.max(1, Math.ceil((expiresAt - Date.now()) / 86400_000))

  return (
    <AdaptiveGlassDialog
      open={open}
      onOpenChange={onOpenChange}
      glassEnabled={glassEnabled}
      dismissible={!purgingKey}
      title="回收站"
      description={`删除的页面与分组默认保留 ${retentionDays} 天，可随时恢复；清空回收站将同时触发孤立附件 GC 与空间整理。`}
      maxWidthClass="w-[min(40rem,calc(100vw-2rem))]"
      footer={
        <AdaptiveGlassButton
          glassEnabled={glassEnabled}
          material="tinted"
          size="sm"
          pull={true}
          disabled={Boolean(purgingKey)}
          onClick={() => onOpenChange(false)}
          className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
        >
          关闭
        </AdaptiveGlassButton>
      }
    >
      {loading ? (
        <div className="py-12 text-center text-sm text-[var(--nb-muted)]">正在加载回收站…</div>
      ) : items.length === 0 ? (
        <div className="py-12 text-center text-sm text-[var(--nb-muted)]">回收站为空</div>
      ) : (
        <div className="space-y-4">
          <ul className="space-y-2">
            {items.map((item) => {
              const key = `${item.kind}-${item.id}`
              const isConfirmingPurge = confirmPurgeKey === key
              const isPurging = purgingKey === key
              return (
                <li
                  key={key}
                  className="flex items-center justify-between gap-3 rounded-2xl border border-black/8 bg-[#f5f7fb] px-3.5 py-2.5 dark:border-white/10 dark:bg-[#1e222b]"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className="flex aspect-square h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-black/6 text-[var(--nb-muted)] dark:bg-white/8">
                      {item.kind === 'group' ? (
                        <Folder className="size-4" />
                      ) : (
                        <PageIcon icon={item.icon ?? null} size={16} />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium text-[var(--nb-text)]">
                        {item.name}
                      </div>
                      <div className="mt-0.5 text-[11.5px] text-[var(--nb-muted)]">
                        {item.kind === 'group' ? '分组' : '页面'}
                        {(item.child_page_count ?? 0) > 0 && ` · 含 ${item.child_page_count} 个子页面`} · 删除于{' '}
                        {formatRelativeTime(item.deleted_at)} · 剩余 {daysRemaining(item.expires_at)}{' '}
                        天
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <AdaptiveGlassActionButton
                      glassEnabled={glassEnabled}
                      material="tinted"
                      size="sm"
                      icon={<RotateCcw className="size-3.5" />}
                      pendingLabel="恢复中…"
                      successLabel="已恢复"
                      disabled={Boolean(purgingKey)}
                      onAction={() => handleRestore(item)}
                      className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
                    >
                      恢复
                    </AdaptiveGlassActionButton>
                    <AdaptiveGlassButton
                      glassEnabled={glassEnabled}
                      material="tinted"
                      size="sm"
                      pull={true}
                      disabled={isPurging}
                      title={isConfirmingPurge ? '再次点击确认永久删除' : '永久删除'}
                      aria-label={isConfirmingPurge ? `确认永久删除 ${item.name}` : `永久删除 ${item.name}`}
                      onClick={() => void handlePurge(item)}
                      className={
                        isConfirmingPurge
                          ? 'h-8! shrink-0! px-2.5! text-[11.5px]! font-semibold! bg-red-600 text-white'
                          : 'aspect-square! h-8! w-8! min-w-8! shrink-0! p-0! bg-red-50 text-red-600 dark:bg-red-950 dark:text-red-300'
                      }
                    >
                      {isPurging ? (
                        '删除中…'
                      ) : isConfirmingPurge ? (
                        '确认删除'
                      ) : (
                        <Trash2 className="size-3.5" />
                      )}
                    </AdaptiveGlassButton>
                  </div>
                </li>
              )
            })}
          </ul>

          {/* Official Liquid GlassSlideToConfirm on solid card backing (zero underlying page bleed-through) */}
          <div className="rounded-2xl border border-red-500/20 bg-[#fef2f2] p-3.5 dark:border-red-400/20 dark:bg-[#2a1b1f]">
            <AdaptiveGlassSlideToConfirm
              glassEnabled={glassEnabled}
              size="sm"
              fillClassName="bg-red-500 text-white"
              pendingLabel="正在清空并整理附件空间…"
              successLabel="回收站已清空"
              resetAfter={1400}
              onConfirm={handleEmptyTrash}
              className="w-full"
            >
              滑动清空回收站并执行空间回收
            </AdaptiveGlassSlideToConfirm>
          </div>
        </div>
      )}
    </AdaptiveGlassDialog>
  )
}
