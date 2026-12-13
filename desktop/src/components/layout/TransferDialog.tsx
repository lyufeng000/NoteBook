import {
  CheckCircle2,
  Download,
  FileArchive,
  FileCode2,
  FileText,
  FolderInput,
  FolderOpen,
  Upload,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { GlassTabs } from '@/components/liquid-glass/glass-tabs'
import { isTauriEnv, notebookApi } from '@/lib/ipc'
import type { Group, Page, TransferResult } from '@/lib/types'
import { cn } from '@/lib/utils'
import { AdaptiveActionButton, AdaptiveGlassDialog } from './GlassSurface'

export interface TransferDialogProps {
  open: boolean
  glassEnabled: boolean
  activePage: Page | null
  groups: Group[]
  onOpenChange: (open: boolean) => void
  onImported: () => Promise<void>
  onNotify: (msg: string, variant?: 'info' | 'success' | 'warning' | 'error') => void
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
}: TransferDialogProps) {
  const [tab, setTab] = useState<'export' | 'import'>('export')
  const [busy, setBusy] = useState(false)
  const [exportScope, setExportScope] = useState<'all' | 'subtree'>('all')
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

  const runExport = async (format: 'nb_full' | 'nb_subtree' | 'markdown' | 'html') => {
    setBusy(true)
    setLastResult(null)
    try {
      const useSubtree =
        format === 'nb_subtree' || ((format === 'markdown' || format === 'html') && exportScope === 'subtree')
      const rootPageId = useSubtree ? (activePage?.id ?? null) : null
      const safePageName = sanitizeFilename(activePage?.name || 'notebook', 'notebook')

      let outputPath: string | null = null
      if (isTauriEnv()) {
        if (format === 'markdown') {
          // Markdown export outputs a folder with .md files + relative assets/ directory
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
              name: 'notebook-backup.nb',
              ext: 'nb',
              filterName: 'NoteBook 单文件',
            },
            nb_subtree: {
              title: '保存子页面树单文件 (.nb)',
              name: `${safePageName}.nb`,
              ext: 'nb',
              filterName: 'NoteBook 子树文件',
            },
            html: {
              title: '保存独立静态 HTML 网页',
              name: `${useSubtree ? safePageName : 'notebook'}.html`,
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
          return
        }
      }

      const res = await notebookApi.exportNotebook({
        format,
        root_page_id: rootPageId,
        output_path: outputPath,
      })
      setLastResult(res)
      onNotify(res.message, res.ok ? 'success' : 'error')
    } catch (err) {
      const msg = `导出失败：${String(err)}`
      setLastResult({ ok: false, message: msg })
      onNotify(msg, 'error')
    } finally {
      setBusy(false)
    }
  }

  const runImport = async (format: 'notion' | 'obsidian' | 'nb', pickMode: 'file' | 'directory') => {
    setBusy(true)
    setLastResult(null)
    try {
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
          return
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
    } catch (err) {
      const msg = `导入失败：${String(err)}`
      setLastResult({ ok: false, message: msg })
      onNotify(msg, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <AdaptiveGlassDialog
      open={open}
      onOpenChange={onOpenChange}
      glassEnabled={glassEnabled}
      title="导入与导出"
      description="支持单文件 .nb 无损备份与子树分享（VACUUM INTO）、Markdown 目录 / 独立静态 HTML 导出，以及 Notion / Obsidian 迁移。"
      maxWidthClass="w-[min(38rem,calc(100vw-2rem))]"
      footer={
        <AdaptiveActionButton glassEnabled={glassEnabled} onClick={() => onOpenChange(false)}>
          关闭
        </AdaptiveActionButton>
      }
    >
      <div className="mb-4 flex justify-center">
        {glassEnabled ? (
          <GlassTabs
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
        ) : (
          <div className="inline-flex rounded-full bg-[var(--nb-surface)] p-1">
            {(['export', 'import'] as const).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setTab(k)
                  setLastResult(null)
                }}
                className={cn(
                  'h-8 cursor-pointer rounded-full px-4 text-xs font-medium transition-colors',
                  tab === k
                    ? 'bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-sm'
                    : 'text-[var(--nb-muted)] hover:text-[var(--nb-text)]'
                )}
              >
                {k === 'export' ? '导出备份与分享' : '迁移与合并导入'}
              </button>
            ))}
          </div>
        )}
      </div>

      {lastResult && (
        <div
          className={cn(
            'mb-3.5 flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-xs',
            lastResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              : 'border-red-500/30 bg-red-500/10 text-[var(--nb-danger)]'
          )}
        >
          <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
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
          <div className="grid gap-2.5">
            <TransferOptionCard
              icon={<FileArchive className="size-4" />}
              title="导出完整单文件副本（.nb）"
              desc="选择保存路径，通过 SQLite VACUUM INTO 导出整理过碎片的完整单文件备份。"
              badge="选文件"
              disabled={busy}
              onClick={() => void runExport('nb_full')}
            />
            <TransferOptionCard
              icon={<FileArchive className="size-4" />}
              title="导出当前页及子页面树（.nb）"
              desc={
                activePage
                  ? `选择保存路径，仅打包「${activePage.name}」及其全部嵌套子页面与关联附件。`
                  : '请先选择一篇页面'
              }
              badge="选文件"
              disabled={busy || !activePage}
              onClick={() => void runExport('nb_subtree')}
            />
          </div>

          {/* Scope selector for Markdown & HTML */}
          <div className="flex items-center justify-between rounded-xl border border-black/8 px-3.5 py-2 text-xs dark:border-white/10">
            <span className="font-medium text-[var(--nb-text)]">Markdown / HTML 导出范围</span>
            <div className="inline-flex rounded-full bg-black/6 p-0.5 dark:bg-white/10">
              <button
                type="button"
                onClick={() => setExportScope('all')}
                className={cn(
                  'h-6 cursor-pointer rounded-full px-2.5 text-[11.5px] font-medium transition-colors',
                  exportScope === 'all'
                    ? 'bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-xs'
                    : 'text-[var(--nb-muted)] hover:text-[var(--nb-text)]'
                )}
              >
                整个笔记本
              </button>
              <button
                type="button"
                disabled={!activePage}
                onClick={() => setExportScope('subtree')}
                className={cn(
                  'h-6 cursor-pointer rounded-full px-2.5 text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                  exportScope === 'subtree'
                    ? 'bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-xs'
                    : 'text-[var(--nb-muted)] hover:text-[var(--nb-text)]'
                )}
              >
                仅当前页及子树
              </button>
            </div>
          </div>

          <div className="grid gap-2.5">
            <TransferOptionCard
              icon={<FileText className="size-4" />}
              title="导出标准 Markdown + 附件目录"
              desc="选择目标文件夹，输出层级 Markdown 文件及相对路径 assets/ 图片目录。"
              badge="选目录"
              disabled={busy}
              onClick={() => void runExport('markdown')}
            />
            <TransferOptionCard
              icon={<FileCode2 className="size-4" />}
              title="导出独立静态 HTML 网页"
              desc="选择保存路径，输出浏览器离线直开的单文件 HTML（含折叠交互、KaTeX 公式与 HTML 挂载块）。"
              badge="选文件"
              disabled={busy}
              onClick={() => void runExport('html')}
            />
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {groups.length > 0 && (
            <div className="space-y-2 rounded-xl border border-black/8 px-3.5 py-2.5 text-xs dark:border-white/10">
              <label className="flex items-center justify-between gap-3">
                <span className="font-medium text-[var(--nb-text)]">导入目标分组</span>
                <select
                  value={targetGroupId || groups[0]?.id}
                  disabled={importUnderActive && Boolean(activePage)}
                  onChange={(e) => setTargetGroupId(e.target.value)}
                  className="rounded-lg border border-[var(--nb-border)] bg-[var(--nb-bg)] px-2.5 py-1 text-xs text-[var(--nb-text)] outline-none disabled:opacity-50"
                >
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </label>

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
            {/* Notion: supports both ZIP file and unzipped folder */}
            <div className="flex flex-col gap-2.5 rounded-xl border border-black/8 bg-black/[0.02] p-3.5 dark:border-white/10 dark:bg-white/[0.03]">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--nb-accent-soft)] text-[var(--nb-accent)]">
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
              <div className="flex flex-wrap items-center gap-2 pl-11">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runImport('notion', 'file')}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-black/12 bg-[var(--nb-bg)] px-3 text-xs font-medium text-[var(--nb-text)] transition-colors hover:bg-black/6 disabled:opacity-45 dark:border-white/15 dark:hover:bg-white/10"
                >
                  <FileArchive className="size-3.5 text-[var(--nb-accent)]" />
                  <span>选择 Notion ZIP 包</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runImport('notion', 'directory')}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-black/12 bg-[var(--nb-bg)] px-3 text-xs font-medium text-[var(--nb-text)] transition-colors hover:bg-black/6 disabled:opacity-45 dark:border-white/15 dark:hover:bg-white/10"
                >
                  <FolderOpen className="size-3.5 text-[var(--nb-accent)]" />
                  <span>选择已解压目录</span>
                </button>
              </div>
            </div>

            <TransferOptionCard
              icon={<FolderOpen className="size-4" />}
              title="导入 Obsidian Vault 目录"
              desc="选择本地 Vault 文件夹，目录映射为层级页面树，转换 [[双链]] 与 > [!callout] 并内嵌图片。"
              badge="选目录"
              disabled={busy}
              onClick={() => void runImport('obsidian', 'directory')}
            />
            <TransferOptionCard
              icon={<FileArchive className="size-4" />}
              title="合并导入外部 .nb 文件"
              desc="选择外部 .nb 笔记文件，安全重映射 ID 与内部引用并去重合并至目标位置。"
              badge="选文件"
              disabled={busy}
              onClick={() => void runImport('nb', 'file')}
            />
          </div>
        </div>
      )}
    </AdaptiveGlassDialog>
  )
}

function TransferOptionCard({
  icon,
  title,
  desc,
  badge,
  disabled,
  onClick,
}: {
  icon: React.ReactNode
  title: string
  desc: string
  badge?: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex w-full cursor-pointer items-start gap-3 rounded-xl border border-black/8 bg-black/[0.02] p-3.5 text-left transition-colors hover:bg-black/[0.055] disabled:cursor-not-allowed disabled:opacity-45 dark:border-white/10 dark:bg-white/[0.03] dark:hover:bg-white/[0.07]"
    >
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--nb-accent-soft)] text-[var(--nb-accent)]">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13.5px] font-medium text-[var(--nb-text)]">{title}</span>
          {badge && (
            <span className="shrink-0 rounded-full bg-black/6 px-2 py-0.5 text-[10.5px] text-[var(--nb-muted)] dark:bg-white/10">
              {badge}
            </span>
          )}
        </div>
        <div className="mt-0.5 text-xs leading-relaxed text-[var(--nb-muted)]">{desc}</div>
      </div>
    </button>
  )
}
