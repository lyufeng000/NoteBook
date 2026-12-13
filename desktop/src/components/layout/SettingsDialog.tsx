import katex from 'katex'
import { Download, Keyboard, Loader2, Palette, RefreshCw, RotateCcw, Sliders } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { RangeSlider } from '@/components/liquid-glass/controls/RangeSlider'
import { Switch } from '@/components/liquid-glass/controls/Switch'
import { GlassTabs } from '@/components/liquid-glass/glass-tabs'
import { notebookApi } from '@/lib/ipc'
import { eventToShortcutString, formatShortcutDisplay } from '@/lib/shortcuts'
import {
  DEFAULT_APP_CONFIG,
  type AppConfig,
  type AppInfo,
  type CaretBlinkStyle,
  type LineHeightDensity,
  type ShortcutConfig,
  type ThemeMode,
  type UpdateCheckResult,
  type UpdateProgressEvent,
} from '@/lib/types'
import { cn } from '@/lib/utils'
import { AdaptiveActionButton, AdaptiveGlassDialog } from './GlassSurface'

export type SettingsTab = 'appearance' | 'editor' | 'shortcuts'

export interface SettingsDialogProps {
  open: boolean
  initialTab?: SettingsTab
  config: AppConfig
  resolvedTheme: 'light' | 'dark'
  appInfo: AppInfo
  updateInfo: UpdateCheckResult | null
  updateChecking: boolean
  updateInstalling: boolean
  updateProgress: UpdateProgressEvent | null
  updateCheckedManually: boolean
  onOpenChange: (open: boolean) => void
  onChangeConfig: (next: AppConfig) => void
  onResetConfig: () => Promise<void>
  onCheckForUpdates: () => Promise<void>
  onInstallUpdate: () => Promise<void>
}

const SHORTCUT_ITEMS: Array<{ key: keyof ShortcutConfig; label: string; desc: string }> = [
  { key: 'global_search', label: '全局模糊搜索', desc: '按页面名、正文、代码与公式原文检索' },
  { key: 'page_find', label: '页内穿透查找', desc: '检索当前页全量块并自动展开命中折叠块' },
  { key: 'nav_back', label: '历史后退', desc: '返回上一篇浏览的笔记（同时支持鼠标侧键）' },
  { key: 'nav_forward', label: '历史前进', desc: '前往下一篇历史记录（同时支持鼠标侧键）' },
  { key: 'toggle_all_folds', label: '全部展开 / 折叠', desc: '切换当前页所有可折叠标题与折叠块' },
  { key: 'inline_math', label: '插入行内公式', desc: '在光标处快速插入行内 LaTeX 公式' },
  { key: 'toggle_sidebar', label: '切换左侧栏', desc: '收起或展开左侧页面树导航栏' },
  { key: 'toggle_toc', label: '切换目录大纲', desc: '显示或隐藏右侧 H1–H4 自动目录' },
]

const CODE_LANGUAGES = [
  'plaintext',
  'typescript',
  'javascript',
  'rust',
  'python',
  'cpp',
  'c',
  'java',
  'go',
  'sql',
  'bash',
  'json',
  'html',
  'css',
  'markdown',
]

export function SettingsDialog({
  open,
  initialTab = 'appearance',
  config,
  resolvedTheme,
  appInfo,
  updateInfo,
  updateChecking,
  updateInstalling,
  updateProgress,
  updateCheckedManually,
  onOpenChange,
  onChangeConfig,
  onResetConfig,
  onCheckForUpdates,
  onInstallUpdate,
}: SettingsDialogProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab)
  const [systemFonts, setSystemFonts] = useState<string[]>([])
  const [recordingKey, setRecordingKey] = useState<keyof ShortcutConfig | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)

  const glassEnabled = config.appearance.liquid_glass_enabled

  useEffect(() => {
    if (!open) {
      setRecordingKey(null)
      setConfirmReset(false)
      return
    }
    setTab(initialTab)
    void notebookApi.listSystemFonts().then(setSystemFonts)
  }, [open, initialTab])

  // Keyboard capture when recording a custom shortcut
  useEffect(() => {
    if (!recordingKey) return
    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecordingKey(null)
        return
      }
      const combo = eventToShortcutString(e)
      if (!combo) return
      onChangeConfig({
        ...config,
        shortcuts: { ...config.shortcuts, [recordingKey]: combo },
      })
      setRecordingKey(null)
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [recordingKey, config, onChangeConfig])

  const mathPreviewHtml = useMemo(() => {
    try {
      return katex.renderToString(
        '\\int_0^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
        { throwOnError: false, displayMode: false }
      )
    } catch {
      return ''
    }
  }, [])

  const updateAppearance = <K extends keyof AppConfig['appearance']>(
    key: K,
    value: AppConfig['appearance'][K]
  ) => {
    onChangeConfig({
      ...config,
      appearance: { ...config.appearance, [key]: value },
    })
  }

  const updateEditor = <K extends keyof AppConfig['editor']>(
    key: K,
    value: AppConfig['editor'][K]
  ) => {
    onChangeConfig({
      ...config,
      editor: { ...config.editor, [key]: value },
    })
  }

  const fontOptions = useMemo(() => {
    const base = new Set<string>(['system-ui', config.appearance.font_family, ...systemFonts])
    return Array.from(base).filter(Boolean)
  }, [systemFonts, config.appearance.font_family])

  const monoFontOptions = useMemo(() => {
    const base = new Set<string>([
      'JetBrains Mono',
      'Cascadia Code',
      'Fira Code',
      'Consolas',
      config.appearance.code_font_family,
      ...systemFonts,
    ])
    return Array.from(base).filter(Boolean)
  }, [systemFonts, config.appearance.code_font_family])

  return (
    <AdaptiveGlassDialog
      open={open}
      onOpenChange={onOpenChange}
      glassEnabled={glassEnabled}
      title="偏好设置"
      description="配置实时写入同目录 data/config.json；底层维护参数可通过 nb config 调整。"
      maxWidthClass="w-[min(44rem,calc(100vw-2rem))]"
      footer={
        <AdaptiveActionButton glassEnabled={glassEnabled} onClick={() => onOpenChange(false)}>
          完成
        </AdaptiveActionButton>
      }
    >
      {/* 3-Group Tabs */}
      <div className="mb-5 flex justify-center">
        {glassEnabled ? (
          <GlassTabs
            aria-label="设置分组"
            value={tab}
            onValueChange={setTab}
            options={[
              { value: 'appearance', label: '外观与排版', icon: <Palette className="size-3.5" /> },
              { value: 'editor', label: '编辑器手感', icon: <Sliders className="size-3.5" /> },
              { value: 'shortcuts', label: '快捷键与重置', icon: <Keyboard className="size-3.5" /> },
            ]}
          />
        ) : (
          <div className="inline-flex rounded-full bg-[var(--nb-surface)] p-1">
            {(
              [
                ['appearance', '外观与排版'],
                ['editor', '编辑器手感'],
                ['shortcuts', '快捷键与重置'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setTab(k)}
                className={cn(
                  'h-8 cursor-pointer rounded-full px-4 text-xs font-medium transition-colors',
                  tab === k
                    ? 'bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-sm'
                    : 'text-[var(--nb-muted)] hover:text-[var(--nb-text)]'
                )}
              >
                {lbl}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Group 1: 外观与排版 */}
      {tab === 'appearance' && (
        <div className="space-y-4">
          <SettingRow label="主题模式" desc="浅色 / 深色 / 自动跟随 Windows 系统">
            <SegmentPills<ThemeMode>
              value={config.appearance.theme}
              onChange={(v) => updateAppearance('theme', v)}
              options={[
                { value: 'light', label: '浅色' },
                { value: 'dark', label: '深色' },
                { value: 'system', label: '跟随系统' },
              ]}
            />
          </SettingRow>

          <SettingRow label="正文字体" desc="已自动枚举本机系统字体">
            <select
              value={config.appearance.font_family}
              onChange={(e) => updateAppearance('font_family', e.target.value)}
              className="h-8 w-52 rounded-lg border border-[var(--nb-border)] bg-[var(--nb-bg)] px-2.5 text-xs text-[var(--nb-text)] outline-none focus:border-[var(--nb-accent)]"
            >
              {fontOptions.map((f) => (
                <option key={f} value={f} style={{ fontFamily: f }}>
                  {f === 'system-ui' ? '系统默认 (system-ui)' : f}
                </option>
              ))}
            </select>
          </SettingRow>

          <SettingRow label="等宽代码字体" desc="用于代码块与行内代码片段">
            <select
              value={config.appearance.code_font_family}
              onChange={(e) => updateAppearance('code_font_family', e.target.value)}
              className="h-8 w-52 rounded-lg border border-[var(--nb-border)] bg-[var(--nb-bg)] px-2.5 text-xs text-[var(--nb-text)] outline-none focus:border-[var(--nb-accent)]"
            >
              {monoFontOptions.map((f) => (
                <option key={f} value={f} style={{ fontFamily: f }}>
                  {f}
                </option>
              ))}
            </select>
          </SettingRow>

          <div className="rounded-xl border border-black/8 bg-black/[0.02] p-3.5 dark:border-white/10 dark:bg-white/[0.03]">
            <SettingSlider
              glassEnabled={glassEnabled}
              theme={resolvedTheme}
              label={`LaTeX 公式相对缩放（${Math.round(config.appearance.math_scale * 100)}%）`}
              min={90}
              max={130}
              step={5}
              value={Math.round(config.appearance.math_scale * 100)}
              onChange={(v) => updateAppearance('math_scale', Number((v / 100).toFixed(2)))}
            />
            <div className="mt-2.5 flex items-center gap-2 rounded-lg bg-[var(--nb-bg)]/85 px-3 py-2 text-sm text-[var(--nb-text)]">
              <span className="text-xs text-[var(--nb-muted)]">混排预览：</span>
              <span>高斯积分</span>
              <span
                style={{ fontSize: `${config.appearance.math_scale}em` }}
                dangerouslySetInnerHTML={{ __html: mathPreviewHtml }}
              />
              <span>视觉对齐</span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-black/8 bg-black/[0.02] p-3 dark:border-white/10 dark:bg-white/[0.03]">
              <SettingSlider
                glassEnabled={glassEnabled}
                theme={resolvedTheme}
                label={`正文字号 (${config.appearance.font_size}px)`}
                min={13}
                max={22}
                step={1}
                value={config.appearance.font_size}
                onChange={(v) => updateAppearance('font_size', v)}
              />
            </div>
            <div className="rounded-xl border border-black/8 bg-black/[0.02] p-3 dark:border-white/10 dark:bg-white/[0.03]">
              <SettingSlider
                glassEnabled={glassEnabled}
                theme={resolvedTheme}
                label={`代码字号 (${config.appearance.code_font_size}px)`}
                min={12}
                max={18}
                step={1}
                value={config.appearance.code_font_size}
                onChange={(v) => updateAppearance('code_font_size', v)}
              />
            </div>
          </div>

          <SettingRow label="行高与段落密度" desc="调节长公式与长文本的阅读节奏">
            <SegmentPills<LineHeightDensity>
              value={config.appearance.line_height_density}
              onChange={(v) => updateAppearance('line_height_density', v)}
              options={[
                { value: 'compact', label: '紧凑' },
                { value: 'standard', label: '标准' },
                { value: 'relaxed', label: '宽松' },
              ]}
            />
          </SettingRow>

          <div className="rounded-xl border border-black/8 bg-black/[0.02] p-3 dark:border-white/10 dark:bg-white/[0.03]">
            <SettingSlider
              glassEnabled={glassEnabled}
              theme={resolvedTheme}
              label={`标准正文栏宽上限 (${config.appearance.content_max_width}px)`}
              min={640}
              max={1080}
              step={20}
              value={config.appearance.content_max_width}
              onChange={(v) => updateAppearance('content_max_width', v)}
            />
          </div>

          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="新建页面默认宽幅"
            desc="开启后新创建的页面默认使用全宽视图"
            checked={config.appearance.default_full_width}
            onChange={(v) => updateAppearance('default_full_width', v)}
          />

          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="Liquid Glass 液态玻璃效果"
            desc="仅作用于弹窗、搜索框与悬浮控件；关闭后降级为纯 CSS 轻量毛玻璃"
            checked={config.appearance.liquid_glass_enabled}
            onChange={(v) => updateAppearance('liquid_glass_enabled', v)}
          />

          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="减弱动效（Reduced Motion）"
            desc="减少弹性过渡与微动效，适合低功耗或极致专注模式"
            checked={config.appearance.reduced_motion}
            onChange={(v) => updateAppearance('reduced_motion', v)}
          />
        </div>
      )}

      {/* Group 2: 编辑器与写作手感 */}
      {tab === 'editor' && (
        <div className="space-y-4">
          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="平滑光标（Smooth Caret）"
            desc="同行打字丝滑缓动并随字高自适应伸缩，跨大段点击直接吸附，兼容中文 IME"
            checked={config.editor.smooth_caret_enabled}
            onChange={(v) => updateEditor('smooth_caret_enabled', v)}
          />

          {config.editor.smooth_caret_enabled && (
            <div className="space-y-3 rounded-xl border border-black/8 bg-black/[0.02] p-3.5 dark:border-white/10 dark:bg-white/[0.03]">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <SettingSlider
                  glassEnabled={glassEnabled}
                  theme={resolvedTheme}
                  label={`光标滑行速度 (${config.editor.smooth_caret_speed}/10)`}
                  min={1}
                  max={10}
                  step={1}
                  value={config.editor.smooth_caret_speed}
                  onChange={(v) => updateEditor('smooth_caret_speed', v)}
                />
                <SettingSlider
                  glassEnabled={glassEnabled}
                  theme={resolvedTheme}
                  label={`光标粗细 (${config.editor.smooth_caret_width.toFixed(1)}px)`}
                  min={1.5}
                  max={3.5}
                  step={0.5}
                  value={config.editor.smooth_caret_width}
                  onChange={(v) => updateEditor('smooth_caret_width', v)}
                />
              </div>
              <SettingRow label="光标闪烁样式" desc="调节虚拟光标在静止时的呼吸节律" compact>
                <SegmentPills<CaretBlinkStyle>
                  value={config.editor.smooth_caret_blink}
                  onChange={(v) => updateEditor('smooth_caret_blink', v)}
                  options={[
                    { value: 'smooth', label: '柔和呼吸' },
                    { value: 'phase', label: '经典闪烁' },
                    { value: 'solid', label: '常亮不闪' },
                  ]}
                />
              </SettingRow>
            </div>
          )}

          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="输入 $ 自动成对补全"
            desc="输入单个 $ 自动补齐闭合符号并置中光标，加速行内 LaTeX 录入"
            checked={config.editor.auto_pair_math}
            onChange={(v) => updateEditor('auto_pair_math', v)}
          />

          <SettingRow label="代码块默认语言" desc="插入新代码块时默认选中的语法高亮语言">
            <select
              value={config.editor.default_code_language}
              onChange={(e) => updateEditor('default_code_language', e.target.value)}
              className="h-8 w-44 rounded-lg border border-[var(--nb-border)] bg-[var(--nb-bg)] px-2.5 font-mono text-xs text-[var(--nb-text)] outline-none focus:border-[var(--nb-accent)]"
            >
              {CODE_LANGUAGES.map((lang) => (
                <option key={lang} value={lang}>
                  {lang}
                </option>
              ))}
            </select>
          </SettingRow>

          <SettingRow label="Tab 缩进宽度" desc="代码块与嵌套结构使用的空格缩进宽度">
            <SegmentPills<'2' | '4'>
              value={String(config.editor.tab_size) as '2' | '4'}
              onChange={(v) => updateEditor('tab_size', v === '4' ? 4 : 2)}
              options={[
                { value: '2', label: '2 空格' },
                { value: '4', label: '4 空格' },
              ]}
            />
          </SettingRow>

          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="代码块显示行号"
            desc="在代码块左侧展示行号标尺"
            checked={config.editor.code_show_line_numbers}
            onChange={(v) => updateEditor('code_show_line_numbers', v)}
          />

          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="代码块自动换行"
            desc="长代码行自动折行，避免横向滚动"
            checked={config.editor.code_word_wrap}
            onChange={(v) => updateEditor('code_word_wrap', v)}
          />

          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="记住折叠块展开/收起状态"
            desc="持久化保存折叠标题与 Toggle 的折叠状态，便于长文档懒渲染秒开"
            checked={config.editor.remember_fold_state}
            onChange={(v) => updateEditor('remember_fold_state', v)}
          />

          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="粘贴 Markdown 自动解析为结构化块"
            desc="从 AI 对话或文档复制含公式、表格、标题的 Markdown 时自动拆块转换"
            checked={config.editor.smart_paste_markdown}
            onChange={(v) => updateEditor('smart_paste_markdown', v)}
          />
        </div>
      )}

      {/* Group 3: 快捷键与重置 */}
      {tab === 'shortcuts' && (
        <div className="space-y-4">
          <div className="divide-y divide-black/8 overflow-hidden rounded-xl border border-black/8 dark:divide-white/10 dark:border-white/10">
            {SHORTCUT_ITEMS.map((item) => {
              const isRecording = recordingKey === item.key
              const current = config.shortcuts[item.key]
              const isCustom = current !== DEFAULT_APP_CONFIG.shortcuts[item.key]
              return (
                <div
                  key={item.key}
                  className="flex items-center justify-between gap-4 px-3.5 py-2.5"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--nb-text)]">
                      {item.label}
                    </div>
                    <div className="text-[11.5px] text-[var(--nb-muted)]">{item.desc}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {isCustom && !isRecording && (
                      <button
                        type="button"
                        title="恢复该项默认快捷键"
                        onClick={() =>
                          onChangeConfig({
                            ...config,
                            shortcuts: {
                              ...config.shortcuts,
                              [item.key]: DEFAULT_APP_CONFIG.shortcuts[item.key],
                            },
                          })
                        }
                        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/10"
                      >
                        <RotateCcw className="size-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setRecordingKey(isRecording ? null : item.key)}
                      className={cn(
                        'min-w-[104px] cursor-pointer rounded-lg border px-2.5 py-1 font-mono text-xs transition-colors',
                        isRecording
                          ? 'border-[var(--nb-accent)] bg-[var(--nb-accent-soft)] text-[var(--nb-accent)]'
                          : 'border-[var(--nb-border)] bg-[var(--nb-surface)] text-[var(--nb-text)] hover:border-[var(--nb-muted)]'
                      )}
                    >
                      {isRecording ? '按下组合键…' : formatShortcutDisplay(current)}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="flex items-center justify-between rounded-xl border border-red-500/20 bg-red-500/[0.04] px-4 py-3">
            <div>
              <div className="text-[13px] font-medium text-[var(--nb-text)]">
                一键恢复全部默认设置
              </div>
              <div className="text-xs text-[var(--nb-muted)]">
                仅重置界面偏好与快捷键，绝不会影响任何笔记与附件数据
              </div>
            </div>
            {confirmReset ? (
              <div className="flex items-center gap-1.5">
                <AdaptiveActionButton
                  glassEnabled={glassEnabled}
                  variant="danger"
                  onClick={async () => {
                    await onResetConfig()
                    setConfirmReset(false)
                  }}
                >
                  确认重置
                </AdaptiveActionButton>
                <AdaptiveActionButton
                  glassEnabled={glassEnabled}
                  onClick={() => setConfirmReset(false)}
                >
                  取消
                </AdaptiveActionButton>
              </div>
            ) : (
              <AdaptiveActionButton
                glassEnabled={glassEnabled}
                variant="danger"
                onClick={() => setConfirmReset(true)}
              >
                <RotateCcw className="size-3.5" />
                <span>恢复默认</span>
              </AdaptiveActionButton>
            )}
          </div>

          {/* Compact Version & Auto-Update section inside Group 3 */}
          <div className="rounded-xl border border-black/8 bg-black/[0.02] px-4 py-3 dark:border-white/10 dark:bg-white/[0.03]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-medium text-[var(--nb-text)]">版本与更新</span>
                  <span className="rounded-full bg-black/8 px-2 py-0.5 font-mono text-[11px] text-[var(--nb-text-secondary)] dark:bg-white/10">
                    v{appInfo.version}
                  </span>
                  {updateInfo?.available && updateInfo.latest_version && (
                    <span className="rounded-full bg-[var(--nb-accent-soft)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--nb-accent)]">
                      新版本 v{updateInfo.latest_version}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--nb-muted)]">
                  更新源：GitHub · lyufeng000/NoteBook
                  {updateInfo?.date && updateInfo.available ? ` · ${updateInfo.date.slice(0, 10)}` : ''}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <AdaptiveActionButton
                  glassEnabled={glassEnabled}
                  disabled={updateChecking || updateInstalling}
                  onClick={() => void onCheckForUpdates()}
                >
                  {updateChecking ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="size-3.5" />
                  )}
                  <span>{updateChecking ? '检查中…' : '检查更新'}</span>
                </AdaptiveActionButton>

                {updateInfo?.available && (
                  <AdaptiveActionButton
                    glassEnabled={glassEnabled}
                    variant="primary"
                    disabled={updateInstalling}
                    onClick={() => void onInstallUpdate()}
                  >
                    {updateInstalling ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Download className="size-3.5" />
                    )}
                    <span>{updateInstalling ? '更新中…' : '立即更新并重启'}</span>
                  </AdaptiveActionButton>
                )}
              </div>
            </div>

            {/* Release notes when update available */}
            {updateInfo?.available && updateInfo.body && (
              <div className="nb-scroll mt-2.5 max-h-28 overflow-y-auto whitespace-pre-wrap rounded-lg bg-[var(--nb-bg)]/80 px-3 py-2 text-xs leading-relaxed text-[var(--nb-text-secondary)]">
                {updateInfo.body}
              </div>
            )}

            {/* Download / install progress */}
            {(updateInstalling || (updateProgress && updateProgress.stage !== 'idle')) && (
              <div className="mt-2.5 space-y-1.5">
                <div className="flex items-center justify-between text-[11.5px] text-[var(--nb-text-secondary)]">
                  <span>{formatUpdateStage(updateProgress)}</span>
                  {updateProgress && updateProgress.total && updateProgress.total > 0 ? (
                    <span className="font-mono text-[11px] text-[var(--nb-muted)]">
                      {Math.min(100, Math.round((updateProgress.downloaded / updateProgress.total) * 100))}%
                      {' · '}
                      {(updateProgress.downloaded / 1048576).toFixed(1)} /{' '}
                      {(updateProgress.total / 1048576).toFixed(1)} MB
                    </span>
                  ) : updateProgress && updateProgress.downloaded > 0 ? (
                    <span className="font-mono text-[11px] text-[var(--nb-muted)]">
                      {(updateProgress.downloaded / 1048576).toFixed(1)} MB
                    </span>
                  ) : null}
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
                  <div
                    className={cn(
                      'h-full rounded-full bg-[var(--nb-accent)] transition-[width] duration-150',
                      (!updateProgress?.total || updateProgress.total <= 0) && 'animate-pulse'
                    )}
                    style={{
                      width:
                        updateProgress?.total && updateProgress.total > 0
                          ? `${Math.min(100, Math.round((updateProgress.downloaded / updateProgress.total) * 100))}%`
                          : updateProgress?.stage === 'restarting' || updateProgress?.stage === 'installing'
                            ? '100%'
                            : '45%',
                    }}
                  />
                </div>
              </div>
            )}

            {/* Up-to-date or offline hint after manual check */}
            {!updateInstalling && !updateChecking && updateCheckedManually && updateInfo && !updateInfo.available && (
              <div
                title={updateInfo.error ?? undefined}
                className="mt-2 text-[11.5px] text-[var(--nb-muted)]"
              >
                {updateInfo.error
                  ? '暂时无法连接更新源，请稍后重试（不影响离线使用）'
                  : '当前已是最新版本'}
              </div>
            )}
          </div>
        </div>
      )}
    </AdaptiveGlassDialog>
  )
}

function formatUpdateStage(progress: UpdateProgressEvent | null): string {
  if (!progress) return '正在准备更新并落盘当前笔记…'
  if (progress.message) return progress.message
  switch (progress.stage) {
    case 'checking':
      return '正在校验更新包…'
    case 'downloading':
      return '正在下载新版本安装包…'
    case 'installing':
      return '正在落盘数据库并安装更新…'
    case 'restarting':
      return '更新完成，正在重启 NoteBook…'
    case 'error':
      return '更新未能完成，请稍后重试'
    default:
      return '正在更新…'
  }
}

function SettingRow({
  label,
  desc,
  compact,
  children,
}: {
  label: string
  desc?: string
  compact?: boolean
  children: React.ReactNode
}) {
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-4',
        !compact &&
          'rounded-xl border border-black/8 bg-black/[0.02] px-3.5 py-2.5 dark:border-white/10 dark:bg-white/[0.03]'
      )}
    >
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-[var(--nb-text)]">{label}</div>
        {desc && <div className="mt-0.5 text-[11.5px] text-[var(--nb-muted)]">{desc}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

function SettingToggleRow({
  glassEnabled,
  theme,
  label,
  desc,
  checked,
  onChange,
}: {
  glassEnabled: boolean
  theme: 'light' | 'dark'
  label: string
  desc?: string
  checked: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <SettingRow label={label} desc={desc}>
      {glassEnabled ? (
        <Switch checked={checked} onChange={onChange} label="" size="sm" theme={theme} />
      ) : (
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={label}
          onClick={() => onChange(!checked)}
          className={cn(
            'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors',
            checked ? 'bg-[var(--nb-accent)]' : 'bg-black/15 dark:bg-white/20'
          )}
        >
          <span
            className={cn(
              'inline-block h-5 w-5 rounded-full bg-white shadow transition-transform',
              checked ? 'translate-x-5.5' : 'translate-x-0.5'
            )}
          />
        </button>
      )}
    </SettingRow>
  )
}

function SettingSlider({
  glassEnabled,
  theme,
  label,
  min,
  max,
  step,
  value,
  onChange,
}: {
  glassEnabled: boolean
  theme: 'light' | 'dark'
  label: string
  min: number
  max: number
  step: number
  value: number
  onChange: (next: number) => void
}) {
  if (glassEnabled) {
    return (
      <RangeSlider
        label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={onChange}
        size="sm"
        theme={theme}
        showValue={false}
      />
    )
  }
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-[var(--nb-text)]">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full cursor-pointer accent-[var(--nb-accent)]"
      />
    </label>
  )
}

function SegmentPills<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T
  onChange: (next: T) => void
  options: Array<{ value: T; label: string }>
}) {
  return (
    <div className="inline-flex rounded-full bg-black/6 p-0.5 dark:bg-white/10">
      {options.map((o) => {
        const active = o.value === value
        return (
          <button
            key={o.value}
            type="button"
            onClick={() => onChange(o.value)}
            className={cn(
              'h-7 cursor-pointer rounded-full px-3 text-xs font-medium transition-colors',
              active
                ? 'bg-[var(--nb-bg)] text-[var(--nb-text)] shadow-xs'
                : 'text-[var(--nb-muted)] hover:text-[var(--nb-text)]'
            )}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}
