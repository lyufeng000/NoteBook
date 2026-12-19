import katex from 'katex'
import { Download, Keyboard, Paintbrush, Palette, RefreshCw, RotateCcw, Sliders, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { RangeSlider } from '@/components/liquid-glass/controls/RangeSlider'
import { Switch } from '@/components/liquid-glass/controls/Switch'
import {
  BLOCK_COLOR_PRESETS,
  hexToHighlightRgba,
  normalizeHexColor,
  resolveBlockBgVars,
  resolveReadableAccentHex,
  type CustomColorBucket,
} from '@/lib/colors'
import { notebookApi } from '@/lib/ipc'
import {
  eventToShortcutString,
  findShortcutConflict,
  formatShortcutDisplay,
  isModifierKey,
  isReservedSystemShortcut,
} from '@/lib/shortcuts'
import {
  DEFAULT_APP_CONFIG,
  type AppConfig,
  type AppInfo,
  type BlockColorsConfig,
  type CaretBlinkStyle,
  type LineHeightDensity,
  type ShortcutConfig,
  type ThemeMode,
  type UpdateCheckResult,
  type UpdateProgressEvent,
} from '@/lib/types'
import { cn } from '@/lib/utils'
import { BrandMark } from './BrandMark'
import { CustomColorControl } from './CustomColorControl'
import {
  AdaptiveGlassActionButton,
  AdaptiveGlassButton,
  AdaptiveGlassDialog,
  AdaptiveGlassSelect,
  AdaptiveGlassSlideToConfirm,
  AdaptiveGlassTabs,
} from './GlassSurface'

export type SettingsTab = 'appearance' | 'colors' | 'editor' | 'shortcuts'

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

function getShortcutLabel(key: keyof ShortcutConfig): string {
  return SHORTCUT_ITEMS.find((item) => item.key === key)?.label ?? key
}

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
  const [shortcutError, setShortcutError] = useState<string | null>(null)

  const glassEnabled = config.appearance.liquid_glass_enabled

  useEffect(() => {
    if (!open) {
      setRecordingKey(null)
      setShortcutError(null)
      return
    }
    setTab(initialTab)
    setShortcutError(null)
    void notebookApi.listSystemFonts().then(setSystemFonts)
  }, [open, initialTab])

  useEffect(() => {
    if (!recordingKey) return
    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.isComposing || e.keyCode === 229 || e.key === 'Process' || e.key === 'Dead' || e.key === 'Unidentified') {
        setShortcutError('请切换至英文输入法后再录制快捷键')
        return
      }
      if (e.key === 'Escape') {
        setRecordingKey(null)
        setShortcutError(null)
        return
      }
      if (isModifierKey(e.key)) return
      const combo = eventToShortcutString(e)
      if (!combo) {
        setShortcutError(
          '请使用 Ctrl、Alt 或 Meta 组合键；Shift 单独修饰普通字符无效。F1–F24 可直接设置。'
        )
        return
      }
      if (isReservedSystemShortcut(combo)) {
        setShortcutError(
          `快捷键 ${formatShortcutDisplay(combo)} 为系统或编辑器保留快捷键，不能覆盖绑定`
        )
        return
      }
      const conflictKey = findShortcutConflict(combo, config.shortcuts, recordingKey)
      if (conflictKey) {
        setShortcutError(
          `快捷键 ${formatShortcutDisplay(combo)} 已被「${getShortcutLabel(conflictKey)}」占用，未保存更改。请换一个组合键，或按 Esc 取消。`
        )
        return
      }
      onChangeConfig({
        ...config,
        shortcuts: { ...config.shortcuts, [recordingKey]: combo },
      })
      setShortcutError(null)
      setRecordingKey(null)
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [recordingKey, config, onChangeConfig])

  const clearShortcut = (key: keyof ShortcutConfig) => {
    onChangeConfig({
      ...config,
      shortcuts: { ...config.shortcuts, [key]: '' },
    })
    setShortcutError(null)
    if (recordingKey === key) setRecordingKey(null)
  }

  const restoreShortcut = (key: keyof ShortcutConfig) => {
    const fallback = DEFAULT_APP_CONFIG.shortcuts[key]
    const conflictKey = findShortcutConflict(fallback, config.shortcuts, key)
    if (conflictKey) {
      setShortcutError(
        `默认快捷键 ${formatShortcutDisplay(fallback)} 已被「${getShortcutLabel(conflictKey)}」占用，此项未恢复。请先为占用它的动作更换快捷键。`
      )
      return
    }
    setShortcutError(null)
    onChangeConfig({
      ...config,
      shortcuts: { ...config.shortcuts, [key]: fallback },
    })
  }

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

  const blockColors = config.block_colors ?? DEFAULT_APP_CONFIG.block_colors

  const updateBlockColor = <K extends keyof BlockColorsConfig>(key: K, value: string) => {
    onChangeConfig({
      ...config,
      block_colors: {
        ...blockColors,
        [key]: value,
      },
    })
  }

  const resetAllBlockColors = () => {
    onChangeConfig({
      ...config,
      block_colors: { ...DEFAULT_APP_CONFIG.block_colors },
    })
  }

  const fontSelectOptions = useMemo(() => {
    const base = new Set<string>(['system-ui', config.appearance.font_family, ...systemFonts])
    return Array.from(base)
      .filter(Boolean)
      .map((f) => ({
        value: f,
        label: f === 'system-ui' ? '系统默认 (system-ui)' : f,
      }))
  }, [systemFonts, config.appearance.font_family])

  const monoFontSelectOptions = useMemo(() => {
    const base = new Set<string>([
      'JetBrains Mono',
      'Cascadia Code',
      'Fira Code',
      'Consolas',
      config.appearance.code_font_family,
      ...systemFonts,
    ])
    return Array.from(base)
      .filter(Boolean)
      .map((f) => ({ value: f, label: f }))
  }, [systemFonts, config.appearance.code_font_family])

  const codeLanguageOptions = useMemo(
    () => CODE_LANGUAGES.map((lang) => ({ value: lang, label: lang })),
    []
  )

  return (
    <AdaptiveGlassDialog
      open={open}
      onOpenChange={onOpenChange}
      glassEnabled={glassEnabled}
      dismissible={!updateInstalling}
      title="偏好设置"
      description="配置实时写入同目录 data/config.json；底层维护参数可通过 nb config 调整。"
      maxWidthClass="w-[min(46rem,calc(100vw-2rem))]"
      footer={
        <AdaptiveGlassButton
          glassEnabled={glassEnabled}
          material="tinted"
          size="sm"
          pull={true}
          disabled={updateInstalling}
          onClick={() => onOpenChange(false)}
          className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
        >
          完成
        </AdaptiveGlassButton>
      }
    >
      {/* Official GlassTabs */}
      <div className="mb-5 flex justify-center">
        <AdaptiveGlassTabs
          glassEnabled={glassEnabled}
          aria-label="设置分组"
          value={tab}
          onValueChange={(next) => {
            setRecordingKey(null)
            setShortcutError(null)
            setTab(next)
          }}
          options={[
            { value: 'appearance', label: '外观与排版', icon: <Palette className="size-3.5" /> },
            { value: 'colors', label: '重点颜色', icon: <Paintbrush className="size-3.5" /> },
            { value: 'editor', label: '编辑器手感', icon: <Sliders className="size-3.5" /> },
            { value: 'shortcuts', label: '快捷键与重置', icon: <Keyboard className="size-3.5" /> },
          ]}
        />
      </div>

      {/* Group 1: 外观与排版 */}
      {tab === 'appearance' && (
        <div className="min-w-0 space-y-4">
          <SettingRow label="主题模式" desc="浅色（默认） / 深色 / 自动跟随 Windows 系统">
            <AdaptiveGlassTabs<ThemeMode>
              glassEnabled={glassEnabled}
              aria-label="主题模式"
              size="sm"
              value={config.appearance.theme}
              onValueChange={(v) => updateAppearance('theme', v)}
              options={[
                { value: 'light', label: '浅色' },
                { value: 'dark', label: '深色' },
                { value: 'system', label: '跟随系统' },
              ]}
            />
          </SettingRow>

          {/* Official Liquid GlassSelect for system body & code fonts */}
          <div className="grid min-w-0 grid-cols-1 gap-3.5 rounded-2xl border border-black/8 bg-[#f5f7fb] p-4 sm:grid-cols-2 dark:border-white/10 dark:bg-[#1e222b]">
            <AdaptiveGlassSelect
              glassEnabled={glassEnabled}
              label="正文字体（已枚举本机系统字体）"
              value={config.appearance.font_family}
              onValueChange={(v) => v && updateAppearance('font_family', v)}
              options={fontSelectOptions}
              className="w-full"
            />
            <AdaptiveGlassSelect
              glassEnabled={glassEnabled}
              label="等宽代码字体"
              value={config.appearance.code_font_family}
              onValueChange={(v) => v && updateAppearance('code_font_family', v)}
              options={monoFontSelectOptions}
              className="w-full"
            />
          </div>

          <div className="min-w-0 rounded-2xl border border-black/8 bg-[#f5f7fb] p-3.5 dark:border-white/10 dark:bg-[#1e222b]">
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
            <div className="mt-2.5 flex items-center gap-2 rounded-xl bg-[var(--nb-bg)]/85 px-3 py-2 text-sm text-[var(--nb-text)]">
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
            <div className="rounded-2xl border border-black/8 bg-[#f5f7fb] p-3 dark:border-white/10 dark:bg-[#1e222b]">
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
            <div className="rounded-2xl border border-black/8 bg-[#f5f7fb] p-3 dark:border-white/10 dark:bg-[#1e222b]">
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
            <AdaptiveGlassTabs<LineHeightDensity>
              glassEnabled={glassEnabled}
              aria-label="行高与段落密度"
              size="sm"
              value={config.appearance.line_height_density}
              onValueChange={(v) => updateAppearance('line_height_density', v)}
              options={[
                { value: 'compact', label: '紧凑' },
                { value: 'standard', label: '标准' },
                { value: 'relaxed', label: '宽松' },
              ]}
            />
          </SettingRow>

          <div className="rounded-2xl border border-black/8 bg-[#f5f7fb] p-3 dark:border-white/10 dark:bg-[#1e222b]">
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
            desc="仅作用于弹窗、搜索框与外围控件；关闭后降级为纯 CSS 轻量界面（零 WebGL）"
            checked={config.appearance.liquid_glass_enabled}
            onChange={(v) => {
              // Defer mode swap past the current pointerup->click turn so Liquid Glass Switch
              // stays mounted long enough to cancel its own trailing click event.
              window.setTimeout(() => updateAppearance('liquid_glass_enabled', v), 0)
            }}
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

      {/* Group 2: 重点颜色 */}
      {tab === 'colors' && (
        <BlockColorsSettingsPanel
          glassEnabled={glassEnabled}
          theme={resolvedTheme}
          blockColors={blockColors}
          onUpdateColor={updateBlockColor}
          onResetAll={resetAllBlockColors}
        />
      )}

      {/* Group 3: 编辑器与写作手感 */}
      {tab === 'editor' && (
        <div className="min-w-0 space-y-4">
          <SettingToggleRow
            glassEnabled={glassEnabled}
            theme={resolvedTheme}
            label="平滑光标（Smooth Caret）"
            desc="同行打字丝滑缓动并随字高自适应伸缩，跨大段点击直接吸附，兼容中文 IME"
            checked={config.editor.smooth_caret_enabled}
            onChange={(v) => updateEditor('smooth_caret_enabled', v)}
          />

          {config.editor.smooth_caret_enabled && (
            <div className="min-w-0 space-y-3 rounded-2xl border border-black/8 bg-[#f5f7fb] p-3.5 dark:border-white/10 dark:bg-[#1e222b]">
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
                <AdaptiveGlassTabs<CaretBlinkStyle>
                  glassEnabled={glassEnabled}
                  aria-label="光标闪烁样式"
                  size="sm"
                  value={config.editor.smooth_caret_blink}
                  onValueChange={(v) => updateEditor('smooth_caret_blink', v)}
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

          <div className="min-w-0 rounded-2xl border border-black/8 bg-[#f5f7fb] p-4 dark:border-white/10 dark:bg-[#1e222b]">
            <AdaptiveGlassSelect
              glassEnabled={glassEnabled}
              label="代码块默认语法高亮语言"
              value={config.editor.default_code_language}
              onValueChange={(v) => v && updateEditor('default_code_language', v)}
              options={codeLanguageOptions}
              className="w-full"
            />
          </div>

          <SettingRow label="Tab 缩进宽度" desc="代码块与嵌套结构使用的空格缩进宽度">
            <AdaptiveGlassTabs<'2' | '4'>
              glassEnabled={glassEnabled}
              aria-label="Tab 缩进宽度"
              size="sm"
              value={String(config.editor.tab_size) as '2' | '4'}
              onValueChange={(v) => updateEditor('tab_size', v === '4' ? 4 : 2)}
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

      {/* Group 3: 快捷键与重置 (strictly 3 groups total) */}
      {tab === 'shortcuts' && (
        <div className="min-w-0 space-y-4">
          <div className="min-w-0 divide-y divide-black/8 overflow-hidden rounded-2xl border border-black/8 dark:divide-white/10 dark:border-white/10">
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
                    {current && !isRecording && (
                      <button
                        type="button"
                        title="清空快捷键"
                        aria-label={`清空${item.label}快捷键`}
                        onClick={() => clearShortcut(item.key)}
                        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/10"
                      >
                        <X className="size-3.5" />
                      </button>
                    )}
                    {isCustom && !isRecording && (
                      <button
                        type="button"
                        title="恢复该项默认快捷键"
                        aria-label={`恢复${item.label}默认快捷键`}
                        onClick={() => restoreShortcut(item.key)}
                        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--nb-muted)] hover:bg-black/8 hover:text-[var(--nb-text)] dark:hover:bg-white/10"
                      >
                        <RotateCcw className="size-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setShortcutError(null)
                        setRecordingKey(isRecording ? null : item.key)
                      }}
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

          {shortcutError && (
            <div
              role="alert"
              aria-live="assertive"
              className="min-w-0 rounded-2xl border border-red-500/20 bg-[#fef2f2] px-3.5 py-2.5 text-xs leading-relaxed break-words text-red-600 dark:border-red-400/20 dark:bg-[#2a1b1f] dark:text-red-300"
            >
              {shortcutError}
            </div>
          )}

          {/* Official Liquid GlassSlideToConfirm for destructive Reset Defaults */}
          <div className="min-w-0 space-y-3 rounded-2xl border border-red-500/20 bg-[#fef2f2] px-4 py-3.5 dark:border-red-400/20 dark:bg-[#2a1b1f]">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--nb-text)]">
                一键恢复全部默认设置
              </div>
              <div className="text-xs text-[var(--nb-muted)]">
                仅重置界面偏好与快捷键，绝不会影响任何笔记与附件数据
              </div>
            </div>
            <AdaptiveGlassSlideToConfirm
              glassEnabled={glassEnabled}
              size="sm"
              fillClassName="bg-red-500 text-white"
              pendingLabel="正在重置默认设置…"
              successLabel="已恢复默认设置"
              resetAfter={1800}
              onConfirm={onResetConfig}
              className="w-full"
            >
              滑动以恢复全部默认设置
            </AdaptiveGlassSlideToConfirm>
          </div>

          {/* Compact Version & Auto-Update section with authentic GlassActionButton gooey droplet */}
          <div className="min-w-0 rounded-2xl border border-black/8 bg-[#f5f7fb] px-4 py-3.5 dark:border-white/10 dark:bg-[#1e222b]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <BrandMark size={36} className="shadow-xs" />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--nb-text)]">版本与更新</span>
                    <span className="rounded-full bg-black/8 px-2 py-0.5 font-mono text-[11px] text-[var(--nb-text-secondary)] dark:bg-white/10">
                      NoteBook v{appInfo.version}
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
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                <AdaptiveGlassActionButton
                  glassEnabled={glassEnabled}
                  material="tinted"
                  size="sm"
                  icon={<RefreshCw className="size-3.5" />}
                  pendingLabel="检查中…"
                  successLabel="检查完成"
                  errorLabel="检查失败"
                  resetAfter={2200}
                  disabled={updateChecking || updateInstalling}
                  onAction={onCheckForUpdates}
                  className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
                >
                  检查更新
                </AdaptiveGlassActionButton>

                {updateInfo?.available && (
                  <AdaptiveGlassActionButton
                    glassEnabled={glassEnabled}
                    material="tinted"
                    size="sm"
                    icon={<Download className="size-3.5" />}
                    pendingLabel="正在更新…"
                    successLabel="即将重启"
                    errorLabel="重试更新"
                    resetAfter={2500}
                    disabled={updateInstalling}
                    onAction={onInstallUpdate}
                    className="bg-blue-600 text-white"
                  >
                    立即更新并重启
                  </AdaptiveGlassActionButton>
                )}
              </div>
            </div>

            {updateInfo?.available && updateInfo.body && (
              <div
                data-release-notes="true"
                className="mt-3 min-w-0 rounded-xl border border-black/6 bg-[var(--nb-bg)]/85 px-3.5 py-3 text-xs leading-relaxed text-[var(--nb-text-secondary)] break-words dark:border-white/8"
              >
                <ReleaseNotesMarkdown body={updateInfo.body} />
              </div>
            )}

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
    case 'ready':
      return '更新包下载完成，正在准备安装…'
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

const RELEASE_INLINE_TOKEN_RE =
  /`([^`\n]+)`|\[([^\]\n]+)\]\(((?:\([^)\s]*\)|[^)\s])+)\)|\*\*([^\n]+?)\*\*|\*([^*\n]+)\*/g

function isSafeExternalUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim())
}

function renderReleaseInline(
  text: string,
  keyPrefix: string,
  depth = 0
): React.ReactNode[] {
  if (!text) return []
  const nodes: React.ReactNode[] = []
  const re = new RegExp(RELEASE_INLINE_TOKEN_RE.source, 'g')
  let lastIndex = 0
  let tokenIdx = 0
  let match: RegExpExecArray | null

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const key = `${keyPrefix}-${tokenIdx++}`
    if (match[1] !== undefined) {
      nodes.push(
        <code
          key={key}
          className="rounded-md bg-black/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-[var(--nb-text)] break-words [overflow-wrap:anywhere] dark:bg-white/[0.1]"
        >
          {match[1]}
        </code>
      )
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2]
      const href = match[3].trim()
      const labelContent =
        depth < 2 ? renderReleaseInline(label, `${key}-l`, depth + 1) : label
      if (isSafeExternalUrl(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-[var(--nb-accent)] underline decoration-[var(--nb-accent)]/40 underline-offset-2 break-words hover:decoration-[var(--nb-accent)]"
          >
            {labelContent}
          </a>
        )
      } else {
        nodes.push(<span key={key}>{labelContent}</span>)
      }
    } else if (match[4] !== undefined) {
      nodes.push(
        <strong key={key} className="font-semibold text-[var(--nb-text)]">
          {depth < 2 ? renderReleaseInline(match[4], `${key}-b`, depth + 1) : match[4]}
        </strong>
      )
    } else if (match[5] !== undefined) {
      nodes.push(
        <em key={key} className="italic">
          {depth < 2 ? renderReleaseInline(match[5], `${key}-i`, depth + 1) : match[5]}
        </em>
      )
    }
    lastIndex = re.lastIndex
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}

function isReleaseBlockBoundary(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return true
  if (/^```/.test(trimmed)) return true
  if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) return true
  if (/^#{1,4}\s+/.test(trimmed)) return true
  if (/^>\s?/.test(trimmed)) return true
  if (/^[-*+]\s+/.test(trimmed)) return true
  if (/^\d+\.\s+/.test(trimmed)) return true
  return false
}

function ReleaseNotesMarkdown({ body }: { body: string }) {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const blocks: React.ReactNode[] = []
  let i = 0
  let blockKey = 0

  while (i < lines.length) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code block
    if (/^```/.test(trimmed)) {
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push(
        <pre
          key={`b-${blockKey++}`}
          className="overflow-x-hidden rounded-lg bg-black/[0.05] px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-[var(--nb-text)] dark:bg-white/[0.07]"
        >
          <code>{codeLines.join('\n')}</code>
        </pre>
      )
      continue
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push(
        <hr
          key={`b-${blockKey++}`}
          className="my-2 border-0 border-t border-black/10 dark:border-white/12"
        />
      )
      i += 1
      continue
    }

    // ATX Headings (# to ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+?)(?:\s+#+\s*)?$/)
    if (headingMatch) {
      const level = headingMatch[1].length
      const content = headingMatch[2].trim()
      const key = `b-${blockKey++}`
      const headingCls =
        level === 1
          ? 'pt-1 text-[13.5px] font-semibold leading-snug text-[var(--nb-text)] first:pt-0 break-words'
          : level === 2
            ? 'pt-1 text-[13px] font-semibold leading-snug text-[var(--nb-text)] first:pt-0 break-words'
            : level === 3
              ? 'pt-0.5 text-[12.5px] font-semibold leading-snug text-[var(--nb-text)] first:pt-0 break-words'
              : 'pt-0.5 text-[12px] font-semibold leading-snug text-[var(--nb-text)] first:pt-0 break-words'
      blocks.push(
        <div key={key} role="heading" aria-level={level + 2} className={headingCls}>
          {renderReleaseInline(content, key)}
        </div>
      )
      i += 1
      continue
    }

    // Blockquote (> ...)
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i += 1
      }
      const key = `b-${blockKey++}`
      blocks.push(
        <blockquote
          key={key}
          className="space-y-1 border-l-2 border-[var(--nb-accent)]/45 pl-2.5 text-[11.5px] leading-relaxed text-[var(--nb-muted)] break-words"
        >
          {quoteLines.map((ql, idx) => (
            <p key={`${key}-q-${idx}`}>{renderReleaseInline(ql, `${key}-q-${idx}`)}</p>
          ))}
        </blockquote>
      )
      continue
    }

    // Unordered list (- / * / +)
    if (/^\s*[-*+]\s+/.test(rawLine)) {
      const items: string[] = []
      while (i < lines.length) {
        const ulMatch = lines[i].match(/^\s*[-*+]\s+(.+)$/)
        if (ulMatch) {
          items.push(ulMatch[1].trim())
          i += 1
        } else if (/^\s{2,}\S/.test(lines[i]) && !isReleaseBlockBoundary(lines[i]) && items.length > 0) {
          items[items.length - 1] += ` ${lines[i].trim()}`
          i += 1
        } else {
          break
        }
      }
      const key = `b-${blockKey++}`
      blocks.push(
        <ul
          key={key}
          className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-[var(--nb-text-secondary)] marker:text-[var(--nb-muted)]"
        >
          {items.map((item, idx) => (
            <li key={`${key}-li-${idx}`} className="break-words">
              {renderReleaseInline(item, `${key}-li-${idx}`)}
            </li>
          ))}
        </ul>
      )
      continue
    }

    // Ordered list (1. ...)
    if (/^\s*\d+\.\s+/.test(rawLine)) {
      const items: string[] = []
      while (i < lines.length) {
        const olMatch = lines[i].match(/^\s*\d+\.\s+(.+)$/)
        if (olMatch) {
          items.push(olMatch[1].trim())
          i += 1
        } else if (/^\s{2,}\S/.test(lines[i]) && !isReleaseBlockBoundary(lines[i]) && items.length > 0) {
          items[items.length - 1] += ` ${lines[i].trim()}`
          i += 1
        } else {
          break
        }
      }
      const key = `b-${blockKey++}`
      blocks.push(
        <ol
          key={key}
          className="list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-[var(--nb-text-secondary)] marker:text-[var(--nb-muted)]"
        >
          {items.map((item, idx) => (
            <li key={`${key}-ol-${idx}`} className="break-words">
              {renderReleaseInline(item, `${key}-ol-${idx}`)}
            </li>
          ))}
        </ol>
      )
      continue
    }

    // Plain paragraph
    const paraLines: string[] = []
    while (i < lines.length && !isReleaseBlockBoundary(lines[i])) {
      paraLines.push(lines[i].trim())
      i += 1
    }
    const key = `b-${blockKey++}`
    blocks.push(
      <p key={key} className="text-xs leading-relaxed text-[var(--nb-text-secondary)] break-words">
        {renderReleaseInline(paraLines.join(' '), key)}
      </p>
    )
  }

  return <div className="min-w-0 space-y-2">{blocks}</div>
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
        'flex min-w-0 flex-wrap items-center justify-between gap-4',
        !compact &&
          'rounded-2xl border border-black/8 bg-[#f5f7fb] px-3.5 py-2.5 dark:border-white/10 dark:bg-[#1e222b]'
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
  const pointerDownRef = useRef(false)
  return (
    <SettingRow label={label} desc={desc}>
      {glassEnabled ? (
        <Switch checked={checked} onChange={onChange} label="" ariaLabel={label} size="sm" theme={theme} />
      ) : (
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={label}
          onPointerDown={() => {
            pointerDownRef.current = true
          }}
          onClick={(e) => {
            if (e.detail > 0 && !pointerDownRef.current) return
            pointerDownRef.current = false
            onChange(!checked)
          }}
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

function ColorPresetRow({
  label,
  bucket,
  value,
  defaultHex,
  onChange,
  onReset,
}: {
  label: string
  bucket: CustomColorBucket
  value: string
  defaultHex: string
  onChange: (hex: string) => void
  onReset: () => void
}) {
  const normalized = normalizeHexColor(value)

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-[var(--nb-text)]">{label}</span>
          <span className="rounded-md bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--nb-muted)] dark:bg-white/[0.08]">
            {normalized ?? '默认'}
          </span>
        </div>
        <button
          type="button"
          onClick={onReset}
          disabled={!normalized}
          className={cn(
            'rounded-lg border px-2 py-0.5 text-[11px] font-medium transition',
            normalized
              ? 'cursor-pointer border-black/10 bg-[var(--nb-bg)] text-[var(--nb-text-secondary)] hover:text-[var(--nb-text)] dark:border-white/12'
              : 'cursor-default border-transparent text-[var(--nb-muted)] opacity-50'
          )}
        >
          恢复默认
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {BLOCK_COLOR_PRESETS.map((preset) => {
            const active = normalized === preset.value.toLowerCase()
            return (
              <button
                key={preset.value}
                type="button"
                title={`${label}：${preset.label} (${preset.value})`}
                aria-label={`预设${label} ${preset.label}`}
                aria-pressed={active}
                onClick={() => onChange(preset.value)}
                className={cn(
                  'h-5 w-5 shrink-0 cursor-pointer rounded-full border transition-transform hover:scale-110',
                  active
                    ? 'border-[var(--nb-text)] ring-2 ring-[var(--nb-accent)]/45 ring-offset-1 ring-offset-transparent'
                    : 'border-black/15 dark:border-white/20'
                )}
                style={{ backgroundColor: preset.value }}
              />
            )
          })}
        </div>

        <CustomColorControl
          compact
          liveApply
          bucket={bucket}
          label={label}
          value={normalized ?? ''}
          defaultHex={defaultHex}
          onApply={onChange}
          className="min-w-0 flex-1 sm:flex-initial"
        />
      </div>
    </div>
  )
}

function BlockColorSettingCard({
  title,
  desc,
  label,
  value,
  defaultHex,
  theme,
  defaultPreviewBg,
  defaultPreviewBorder,
  previewText,
  previewMonospace = false,
  onChange,
  onReset,
}: {
  title: string
  desc: string
  label: string
  value: string
  defaultHex: string
  theme: 'light' | 'dark'
  defaultPreviewBg: string
  defaultPreviewBorder: string
  previewText: string
  previewMonospace?: boolean
  onChange: (hex: string) => void
  onReset: () => void
}) {
  const vars = resolveBlockBgVars(value, theme)

  return (
    <div className="min-w-0 space-y-3 rounded-2xl border border-black/8 bg-[#f5f7fb] p-4 dark:border-white/10 dark:bg-[#1e222b]">
      <div className="min-w-0">
        <div className="text-[13.5px] font-semibold text-[var(--nb-text)]">{title}</div>
        <div className="text-xs text-[var(--nb-muted)]">{desc}</div>
      </div>

      <div
        className={cn(
          'rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed text-[var(--nb-text)] transition-colors',
          previewMonospace && 'font-mono'
        )}
        style={{
          backgroundColor: vars?.bg ?? defaultPreviewBg,
          borderColor: vars?.border ?? defaultPreviewBorder,
        }}
      >
        {previewText}
      </div>

      <ColorPresetRow
        label={label}
        bucket="blockBg"
        value={value}
        defaultHex={defaultHex}
        onChange={onChange}
        onReset={onReset}
      />
    </div>
  )
}

function BlockColorsSettingsPanel({
  glassEnabled,
  theme,
  blockColors,
  onUpdateColor,
  onResetAll,
}: {
  glassEnabled: boolean
  theme: 'light' | 'dark'
  blockColors: BlockColorsConfig
  onUpdateColor: <K extends keyof BlockColorsConfig>(key: K, value: string) => void
  onResetAll: () => void
}) {
  const quoteVars = resolveBlockBgVars(blockColors.quote_bg, theme)
  const quoteBarColor =
    resolveReadableAccentHex(blockColors.quote_border, theme) ??
    (theme === 'dark' ? '#60a5fa' : '#2563eb')
  const inlineCodeColor =
    resolveReadableAccentHex(blockColors.inline_code_color, theme) ??
    (theme === 'dark' ? '#ff8a80' : '#eb5757')
  const highlightHex = normalizeHexColor(blockColors.highlight_bg)
  const highlightBg = highlightHex
    ? hexToHighlightRgba(highlightHex, theme === 'dark' ? 0.34 : 0.42)
    : theme === 'dark'
      ? 'rgba(251, 191, 36, 0.28)'
      : 'rgba(254, 240, 138, 0.65)'

  const hasAnyCustom = Object.values(blockColors).some((v) => Boolean(normalizeHexColor(v)))

  return (
    <div className="min-w-0 space-y-4">
      {/* Quote Card */}
      <div className="min-w-0 space-y-3 rounded-2xl border border-black/8 bg-[#f5f7fb] p-4 dark:border-white/10 dark:bg-[#1e222b]">
        <div className="min-w-0">
          <div className="text-[13.5px] font-semibold text-[var(--nb-text)]">引用块（Quote）</div>
          <div className="text-xs text-[var(--nb-muted)]">
            自定义默认引用块底色与左侧 4px 重点竖条，同时保持四角 12px 对称圆角；单块仍可在工具栏独立覆盖
          </div>
        </div>

        <div
          className="relative overflow-hidden rounded-xl border px-4 py-2.5 text-xs leading-relaxed text-[var(--nb-text-secondary)] transition-colors"
          style={{
            backgroundColor:
              quoteVars?.bg ??
              (theme === 'dark' ? 'rgba(255, 255, 255, 0.04)' : 'rgba(15, 23, 42, 0.03)'),
            borderColor:
              quoteVars?.border ??
              (theme === 'dark' ? 'rgba(255, 255, 255, 0.1)' : 'rgba(15, 23, 42, 0.1)'),
          }}
        >
          <span
            aria-hidden="true"
            className="absolute inset-y-0 left-0 w-1"
            style={{ backgroundColor: quoteBarColor }}
          />
          引用块示例：默认引用块随设置实时换色，四边圆角对称贴合。
        </div>

        <div className="space-y-3 pt-0.5">
          <ColorPresetRow
            label="引用背景色"
            bucket="blockBg"
            value={blockColors.quote_bg}
            defaultHex="#64748b"
            onChange={(hex) => onUpdateColor('quote_bg', hex)}
            onReset={() => onUpdateColor('quote_bg', '')}
          />
          <ColorPresetRow
            label="引用竖条色"
            bucket="text"
            value={blockColors.quote_border}
            defaultHex="#2563eb"
            onChange={(hex) => onUpdateColor('quote_border', hex)}
            onReset={() => onUpdateColor('quote_border', '')}
          />
        </div>
      </div>

      {/* Callout Card */}
      <BlockColorSettingCard
        title="提示框（Callout）"
        desc="未单独指定色调的默认提示框与新插入提示框使用此配色"
        label="提示框底色"
        value={blockColors.callout_bg}
        defaultHex="#2563eb"
        theme={theme}
        defaultPreviewBg={theme === 'dark' ? 'rgba(59, 130, 246, 0.14)' : 'rgba(37, 99, 235, 0.08)'}
        defaultPreviewBorder={
          theme === 'dark' ? 'rgba(59, 130, 246, 0.3)' : 'rgba(37, 99, 235, 0.25)'
        }
        previewText="提示框示例：重要结论、架构摘要与警告信息一目了然。"
        onChange={(hex) => onUpdateColor('callout_bg', hex)}
        onReset={() => onUpdateColor('callout_bg', '')}
      />

      {/* CodeBlock & MathBlock */}
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        <BlockColorSettingCard
          title="代码块（CodeBlock）"
          desc="设置代码块默认容器底色与边框，不影响语法高亮"
          label="代码块底色"
          value={blockColors.code_bg}
          defaultHex="#64748b"
          theme={theme}
          defaultPreviewBg={theme === 'dark' ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.03)'}
          defaultPreviewBorder={
            theme === 'dark' ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)'
          }
          previewText="fn main() { println!(&quot;NoteBook&quot;); }"
          previewMonospace
          onChange={(hex) => onUpdateColor('code_bg', hex)}
          onReset={() => onUpdateColor('code_bg', '')}
        />

        <BlockColorSettingCard
          title="公式块（MathBlock）"
          desc="设置独立 LaTeX 公式块的默认容器背景与边框"
          label="公式块底色"
          value={blockColors.math_bg}
          defaultHex="#0ea5e9"
          theme={theme}
          defaultPreviewBg={
            theme === 'dark' ? 'rgba(255, 255, 255, 0.04)' : 'rgba(241, 245, 249, 0.72)'
          }
          defaultPreviewBorder={
            theme === 'dark' ? 'rgba(255, 255, 255, 0.12)' : 'rgba(148, 163, 184, 0.32)'
          }
          previewText="E = mc²   ·   ∫ e^{-x²} dx = √π"
          onChange={(hex) => onUpdateColor('math_bg', hex)}
          onReset={() => onUpdateColor('math_bg', '')}
        />
      </div>

      {/* Inline Code & Highlight */}
      <div className="min-w-0 space-y-3 rounded-2xl border border-black/8 bg-[#f5f7fb] p-4 dark:border-white/10 dark:bg-[#1e222b]">
        <div className="min-w-0">
          <div className="text-[13.5px] font-semibold text-[var(--nb-text)]">
            行内代码与默认重点高亮
          </div>
          <div className="text-xs text-[var(--nb-muted)]">
            作用于正文中的 `行内代码` 文字色，以及未指定独立颜色的默认高亮标记（导出 HTML 同步生效）
          </div>
        </div>

        <div className="rounded-xl border border-black/8 bg-[var(--nb-bg)]/90 px-3.5 py-2.5 text-xs leading-relaxed text-[var(--nb-text)] dark:border-white/10">
          <span>行内效果预览：调用 </span>
          <code
            className="rounded bg-black/[0.06] px-1.5 py-0.5 font-mono text-[11.5px] dark:bg-white/[0.1]"
            style={{ color: inlineCodeColor }}
          >
            notebook_config()
          </code>
          <span> 后，</span>
          <mark
            className="rounded px-1 py-0.5 text-[var(--nb-text)]"
            style={{ backgroundColor: highlightBg }}
          >
            重点结论将保持清晰可读
          </mark>
          <span>。</span>
        </div>

        <div className="space-y-3 pt-0.5">
          <ColorPresetRow
            label="行内代码色"
            bucket="text"
            value={blockColors.inline_code_color}
            defaultHex="#eb5757"
            onChange={(hex) => onUpdateColor('inline_code_color', hex)}
            onReset={() => onUpdateColor('inline_code_color', '')}
          />
          <ColorPresetRow
            label="重点高亮底色"
            bucket="highlight"
            value={blockColors.highlight_bg}
            defaultHex="#eab308"
            onChange={(hex) => onUpdateColor('highlight_bg', hex)}
            onReset={() => onUpdateColor('highlight_bg', '')}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-xs text-[var(--nb-muted)]">
          所有自定义配色自动保存到本地 config.json，深浅色模式会自动柔化高亮度底色。
        </span>
        <AdaptiveGlassButton
          glassEnabled={glassEnabled}
          type="button"
          disabled={!hasAnyCustom}
          onClick={onResetAll}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-xl border border-black/10 px-3 py-1.5 text-xs font-medium dark:border-white/12',
            !hasAnyCustom && 'cursor-not-allowed opacity-50'
          )}
        >
          <RotateCcw className="size-3.5" />
          恢复全部默认配色
        </AdaptiveGlassButton>
      </div>
    </div>
  )
}
