import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileArchive,
  FileCode2,
  FileText,
  FolderInput,
  FolderOpen,
  Upload,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { isTauriEnv, notebookApi } from '@/lib/ipc'
import type { Group, Page, TransferResult } from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  AdaptiveGlassActionButton,
  AdaptiveGlassButton,
  AdaptiveGlassDialog,
  AdaptiveGlassInput,
  AdaptiveGlassSelect,
  AdaptiveGlassTabs,
} from './GlassSurface'

export interface TransferDialogProps {
  open: boolean
  glassEnabled: boolean
  activePage: Page | null
  groups: Group[]
  onOpenChange: (open: boolean) => void
  onImported: () => Promise<void>
  onNotify: (msg: string, variant?: 'info' | 'success' | 'warning' | 'error') => void
  /** Flush pending editor edits before exporting; false aborts the action. */
  beforeAction?: () => Promise<boolean>
}

function sanitizeFilename(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
  return cleaned || fallback
}

export function TransferDialog({
  open,
  glassEnabled,
  activePage,
  groups,
  onOpenChange,
  onImported,
  onNotify,
  beforeAction,
}: TransferDialogProps) {
  const [tab, setTab] = useState<'export' | 'import'>('export')
  const [busy, setBusy] = useState(false)
  const [exportScope, setExportScope] = useState<'all' | 'subtree'>('all')
  const [exportPrefix, setExportPrefix] = useState('')
  const [targetGroupId, setTargetGroupId] = useState<string>(groups[0]?.id ?? '')
  const [importUnderActive, setImportUnderActive] = useState(false)
  const [lastResult, setLastResult] = useState<TransferResult | null>(null)

  useEffect(() => {
    if (!open) return
    setLastResult(null)
    if (groups.length > 0 && !groups.some((g) => g.id === targetGroupId)) {
      setTargetGroupId(activePage?.group_id ?? groups[0].id)
    }
  }, [open, groups, targetGroupId, activePage?.group_id])

  useEffect(() => {
    if (!activePage && exportScope === 'subtree') {
      setExportScope('all')
    }
  }, [activePage, exportScope])

  const groupSelectOptions = useMemo(
    () => groups.map((g) => ({ value: g.id, label: g.name })),
    [groups]
  )

  const runExport = async (format: 'nb_full' | 'nb_subtree' | 'markdown' | 'html') => {
    setBusy(true)
    setLastResult(null)
    try {
      if (beforeAction) {
        const saved = await beforeAction().catch(() => false)
        if (!saved) throw new Error('当前编辑尚未保存，已取消导出')
      }
      const useSubtree =
        format === 'nb_subtree' ||
        ((format === 'markdown' || format === 'html') && exportScope === 'subtree')
      const rootPageId = useSubtree ? (activePage?.id ?? null) : null
      const baseName = sanitizeFilename(
        exportPrefix.trim() || (useSubtree ? activePage?.name || 'subtree' : 'notebook'),
        'notebook'
      )

      let outputPath: string | null = null
      if (isTauriEnv()) {
        if (format === 'markdown') {
          outputPath = await notebookApi.pickDirectory(
            useSubtree ? '选择当前子树 Markdown 导出目录' : '选择整库 Markdown 导出目录'
          )
        } else {
          const filePresets: Record<
            'nb_full' | 'nb_subtree' | 'html',
            { title: string; name: string; ext: string; filterName: string }
          > = {
            nb_full: {
              title: '保存完整单文件副本 (.nb)',
              name: `${baseName}-backup.nb`,
              ext: 'nb',
              filterName: 'NoteBook 单文件',
            },
            nb_subtree: {
              title: '保存子页面树单文件 (.nb)',
              name: `${baseName}.nb`,
              ext: 'nb',
              filterName: 'NoteBook 子树文件',
            },
            html: {
              title: '保存独立静态 HTML 网页',
              name: `${baseName}.html`,
              ext: 'html',
              filterName: '静态 HTML 网页',
            },
          }
          const preset = filePresets[format]
          outputPath = await notebookApi.pickSavePath({
            title: preset.title,
            default_name: preset.name,
            filters: [{ name: preset.filterName, extensions: [preset.ext] }],
          })
        }
        if (!outputPath) {
          setBusy(false)
          return { __nbCancelled: true } as unknown as void
        }
      }

      const res = await notebookApi.exportNotebook({
        format,
        root_page_id: rootPageId,
        output_path: outputPath,
      })
      setLastResult(res)
      onNotify(res.message, res.ok ? 'success' : 'error')
      if (!res.ok) throw new Error(res.message)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setLastResult({ ok: false, message: msg })
      onNotify(msg, 'error')
      throw err
    } finally {
      setBusy(false)
    }
  }

  const runImport = async (format: 'notion' | 'obsidian' | 'nb', pickMode: 'file' | 'directory') => {
    setBusy(true)
    setLastResult(null)
    try {
      if (beforeAction) {
        const saved = await beforeAction().catch(() => false)
        if (!saved) throw new Error('当前编辑尚未保存，已取消导入')
      }
      let sourcePath = ''
      if (isTauriEnv()) {
        const picked =
          pickMode === 'directory'
            ? await notebookApi.pickDirectory(
                format === 'obsidian' ? '选择 Obsidian Vault 目录' : '选择已解压的 Notion 导出目录'
              )
            : await notebookApi.pickFile({
                title: format === 'notion' ? '选择 Notion 导出 ZIP 压缩包' : '选择外部 .nb 笔记文件',
                directory: false,
                filters:
                  format === 'notion'
                    ? [{ name: 'Notion 导出包', extensions: ['zip'] }]
                    : [{ name: 'NoteBook 单文件', extensions: ['nb'] }],
              })
        if (!picked) {
          setBusy(false)
          return { __nbCancelled: true } as unknown as void
        }
        sourcePath = picked
      } else {
        sourcePath = `mock://${format}-${pickMode}`
      }

      const effectiveGroupId =
        importUnderActive && activePage
          ? activePage.group_id
          : targetGroupId || groups[0]?.id || null
      const effectiveParentId = importUnderActive && activePage ? activePage.id : null

      const res = await notebookApi.importNotebook({
        format,
        source_path: sourcePath,
        target_group_id: effectiveGroupId,
        target_parent_page_id: effectiveParentId,
      })
      setLastResult(res)
      if (res.ok) await onImported()
      onNotify(res.message, res.ok ? 'success' : 'error')
      if (!res.ok) throw new Error(res.message)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setLastResult({ ok: false, message: msg })
      onNotify(msg, 'error')
      throw err
    } finally {
      setBusy(false)
    }
  }

  return (
    <AdaptiveGlassDialog
      open={open}
      onOpenChange={onOpenChange}
      glassEnabled={glassEnabled}
      dismissible={!busy}
      title="导入与导出"
      description="支持单文件 .nb 无损备份与子树分享（VACUUM INTO）、Markdown 目录 / 独立静态 HTML 导出，以及 Notion / Obsidian 迁移。"
      maxWidthClass="w-[min(42rem,calc(100vw-2rem))]"
      footer={
        <AdaptiveGlassButton
          glassEnabled={glassEnabled}
          material="tinted"
          size="sm"
          pull={true}
          disabled={busy}
          onClick={() => onOpenChange(false)}
          className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
        >
          关闭
        </AdaptiveGlassButton>
      }
    >
      <div className="mb-4 flex justify-center">
        <AdaptiveGlassTabs
          glassEnabled={glassEnabled}
          aria-label="导入导出切换"
          value={tab}
          onValueChange={(next) => {
            setTab(next)
            setLastResult(null)
          }}
          options={[
            { value: 'export', label: '导出备份与分享', icon: <Download className="size-3.5" /> },
            { value: 'import', label: '迁移与合并导入', icon: <Upload className="size-3.5" /> },
          ]}
        />
      </div>

      {lastResult && (
        <div
          className={cn(
            'mb-3.5 flex items-start gap-2 rounded-2xl border px-3.5 py-2.5 text-xs',
            lastResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              : 'border-red-500/30 bg-red-500/10 text-[var(--nb-danger)]'
          )}
        >
          {lastResult.ok ? (
            <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
          ) : (
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
          )}
          <div className="min-w-0 flex-1 break-all">
            <div>{lastResult.message}</div>
            {lastResult.output_path && (
              <div className="mt-1 font-mono text-[11px] opacity-80">{lastResult.output_path}</div>
            )}
          </div>
        </div>
      )}

      {tab === 'export' ? (
        <div className="space-y-3">
          {/* Official Liquid GlassInput for optional export file prefix */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-black/8 bg-[#f5f7fb] px-3.5 py-2.5 dark:border-white/10 dark:bg-[#1e222b]">
            <span className="text-xs font-medium text-[var(--nb-text)]">默认导出文件名</span>
            <AdaptiveGlassInput
              glassEnabled={glassEnabled}
              material="tinted"
              size="sm"
              clearable
              clearLabel="清空文件名"
              value={exportPrefix}
              onValueChange={(val) => setExportPrefix(val)}
              placeholder={activePage?.name || 'notebook'}
              className="w-60 bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
            />
          </div>

          <div className="grid gap-2.5">
            <TransferActionRow
              glassEnabled={glassEnabled}
              icon={<FileArchive className="size-4" />}
              title="导出完整单文件副本（.nb）"
              desc="通过 SQLite VACUUM INTO 导出整理过碎片的完整单文件备份。"
              actionLabel="导出 .nb"
              disabled={busy}
              onAction={() => runExport('nb_full')}
            />
            <TransferActionRow
              glassEnabled={glassEnabled}
              icon={<FileArchive className="size-4" />}
              title="导出当前页及子页面树（.nb）"
              desc={
                activePage
                  ? `仅打包「${activePage.name}」及其全部嵌套子页面与关联附件。`
                  : '请先选择一篇页面'
              }
              actionLabel="导出子树"
              disabled={busy || !activePage}
              onAction={() => runExport('nb_subtree')}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-black/8 px-3.5 py-2 text-xs dark:border-white/10">
            <span className="font-medium text-[var(--nb-text)]">Markdown / HTML 导出范围</span>
            <AdaptiveGlassTabs<'all' | 'subtree'>
              glassEnabled={glassEnabled}
              aria-label="导出范围"
              size="sm"
              value={exportScope}
              onValueChange={(v) => {
                if (v === 'subtree' && !activePage) return
                setExportScope(v)
              }}
              options={[
                { value: 'all', label: '整个笔记本' },
                { value: 'subtree', label: '仅当前页及子树' },
              ]}
            />
          </div>

          <div className="grid gap-2.5">
            <TransferActionRow
              glassEnabled={glassEnabled}
              icon={<FileText className="size-4" />}
              title="导出标准 Markdown + 附件目录"
              desc="选择目标文件夹，输出层级 Markdown 文件及相对路径 assets/ 图片目录。"
              actionLabel="选目录导出"
              disabled={busy}
              onAction={() => runExport('markdown')}
            />
            <TransferActionRow
              glassEnabled={glassEnabled}
              icon={<FileCode2 className="size-4" />}
              title="导出独立静态 HTML 网页"
              desc="输出浏览器离线直开的单文件 HTML（含折叠交互、KaTeX 公式与 HTML 挂载块）。"
              actionLabel="导出 HTML"
              disabled={busy}
              onAction={() => runExport('html')}
            />
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {groups.length > 0 && (
            <div className="space-y-2.5 rounded-2xl border border-black/8 bg-[#f5f7fb] p-3.5 text-xs dark:border-white/10 dark:bg-[#1e222b]">
              <AdaptiveGlassSelect
                glassEnabled={glassEnabled}
                label="导入目标分组"
                value={targetGroupId || groups[0]?.id}
                disabled={importUnderActive && Boolean(activePage)}
                onValueChange={(v) => v && setTargetGroupId(v)}
                options={groupSelectOptions}
                className="w-full"
              />

              {activePage && (
                <label className="flex cursor-pointer items-center justify-between gap-2 pt-1 text-[11.5px] text-[var(--nb-muted)]">
                  <span>作为当前页「{activePage.name}」的子页面导入</span>
                  <input
                    type="checkbox"
                    checked={importUnderActive}
                    onChange={(e) => setImportUnderActive(e.target.checked)}
                    className="h-3.5 w-3.5 accent-[var(--nb-accent)]"
                  />
                </label>
              )}
            </div>
          )}

          <div className="grid gap-2.5">
            <div className="flex flex-col gap-3 rounded-2xl border border-black/8 bg-[#f5f7fb] p-3.5 dark:border-white/10 dark:bg-[#1e222b]">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--nb-accent-soft)] text-[var(--nb-accent)]">
                  <FolderInput className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-medium text-[var(--nb-text)]">
                    导入 Notion 导出包（ZIP 或已解压目录）
                  </div>
                  <div className="mt-0.5 text-xs leading-relaxed text-[var(--nb-muted)]">
                    自动剥离 32 位 ID、还原页面层级、折叠块、Callout、公式与表格，并将本地图片去重打包入库。
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5 pl-11">
                <AdaptiveGlassActionButton
                  glassEnabled={glassEnabled}
                  material="tinted"
                  size="sm"
                  icon={<FileArchive className="size-3.5" />}
                  pendingLabel="导入中…"
                  successLabel="已导入"
                  resetAfter={2200}
                  disabled={busy}
                  onAction={() => runImport('notion', 'file')}
                  className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
                >
                  选择 ZIP 包
                </AdaptiveGlassActionButton>
                <AdaptiveGlassActionButton
                  glassEnabled={glassEnabled}
                  material="tinted"
                  size="sm"
                  icon={<FolderOpen className="size-3.5" />}
                  pendingLabel="导入中…"
                  successLabel="已导入"
                  resetAfter={2200}
                  disabled={busy}
                  onAction={() => runImport('notion', 'directory')}
                  className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
                >
                  选择已解压目录
                </AdaptiveGlassActionButton>
              </div>
            </div>

            <TransferActionRow
              glassEnabled={glassEnabled}
              icon={<FolderOpen className="size-4" />}
              title="导入 Obsidian Vault 目录"
              desc="目录映射为层级页面树，转换 [[双链]] 与 > [!callout] 并内嵌图片。"
              actionLabel="选择 Vault"
              disabled={busy}
              onAction={() => runImport('obsidian', 'directory')}
            />
            <TransferActionRow
              glassEnabled={glassEnabled}
              icon={<FileArchive className="size-4" />}
              title="合并导入外部 .nb 文件"
              desc="安全重映射 ID 与内部引用并去重合并至目标位置。"
              actionLabel="选择 .nb"
              disabled={busy}
              onAction={() => runImport('nb', 'file')}
            />
          </div>
        </div>
      )}
    </AdaptiveGlassDialog>
  )
}

function TransferActionRow({
  glassEnabled,
  icon,
  title,
  desc,
  actionLabel,
  disabled,
  onAction,
}: {
  glassEnabled: boolean
  icon: React.ReactNode
  title: string
  desc: string
  actionLabel: string
  disabled?: boolean
  onAction: () => Promise<void>
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-black/8 bg-[#f5f7fb] p-3.5 dark:border-white/10 dark:bg-[#1e222b]">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--nb-accent-soft)] text-[var(--nb-accent)]">
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-medium text-[var(--nb-text)]">{title}</div>
          <div className="mt-0.5 text-xs leading-relaxed text-[var(--nb-muted)]">{desc}</div>
        </div>
      </div>
      <div className="shrink-0">
        <AdaptiveGlassActionButton
          glassEnabled={glassEnabled}
          material="tinted"
          size="sm"
          pendingLabel="执行中…"
          successLabel="已完成"
          errorLabel="重试"
          resetAfter={2200}
          disabled={disabled}
          onAction={onAction}
          className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
        >
          {actionLabel}
        </AdaptiveGlassActionButton>
      </div>
    </div>
  )
}
