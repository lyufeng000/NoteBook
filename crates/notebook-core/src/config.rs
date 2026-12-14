use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{CoreError, CoreResult};
use crate::html_template::HtmlHeightMode;
use crate::id::new_short_id;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeMode {
    #[default]
    Light,
    Dark,
    System,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LineHeightDensity {
    Compact,
    #[default]
    Standard,
    Relaxed,
}

/// Alias for `LineHeightDensity`.
pub type ParagraphDensity = LineHeightDensity;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaretBlinkStyle {
    #[default]
    Smooth,
    Phase,
    Solid,
    Blink,
}

/// Normalize a 3- or 6-digit hex color string (with or without `#`) into canonical `#rrggbb`.
pub fn normalize_hex_color(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let hex = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    match hex.len() {
        3 => {
            let mut out = String::with_capacity(7);
            out.push('#');
            for ch in hex.chars() {
                let lower = ch.to_ascii_lowercase();
                out.push(lower);
                out.push(lower);
            }
            Some(out)
        }
        6 => Some(format!("#{}", hex.to_ascii_lowercase())),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct AppearanceConfig {
    pub theme: ThemeMode,
    /// UI/body font family (`"system-ui"` or installed system font name).
    pub font_family: String,
    /// Monospace code font family.
    pub code_font_family: String,
    /// Relative LaTeX formula scale (default 1.05, UI range 0.90..=1.30).
    pub math_scale: f64,
    pub font_size: u16,
    pub code_font_size: u16,
    pub line_height_density: LineHeightDensity,
    /// Max centered reading column width in px.
    pub content_max_width: u16,
    pub default_full_width: bool,
    pub liquid_glass_enabled: bool,
    pub reduced_motion: bool,
}

impl Default for AppearanceConfig {
    fn default() -> Self {
        Self {
            theme: ThemeMode::Light,
            font_family: "system-ui".to_string(),
            code_font_family: "JetBrains Mono".to_string(),
            math_scale: 1.05,
            font_size: 16,
            code_font_size: 14,
            line_height_density: LineHeightDensity::Standard,
            content_max_width: 780,
            default_full_width: false,
            liquid_glass_enabled: true,
            reduced_motion: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct EditorConfig {
    pub smooth_caret_enabled: bool,
    /// Smooth caret speed / damping scale (`1.0` slow/silky .. `10.0` snappy, default `6.0`).
    pub smooth_caret_speed: f64,
    /// Caret thickness in px (`1.0` .. `4.0`, default `2.0`).
    pub smooth_caret_width: f64,
    pub smooth_caret_blink: CaretBlinkStyle,
    pub auto_pair_math: bool,
    pub default_code_language: String,
    pub code_show_line_numbers: bool,
    pub code_word_wrap: bool,
    pub tab_size: u8,
    pub remember_fold_state: bool,
    pub smart_paste_markdown: bool,
}

impl Default for EditorConfig {
    fn default() -> Self {
        Self {
            smooth_caret_enabled: true,
            smooth_caret_speed: 6.0,
            smooth_caret_width: 2.0,
            smooth_caret_blink: CaretBlinkStyle::Smooth,
            auto_pair_math: true,
            default_code_language: "typescript".to_string(),
            code_show_line_numbers: true,
            code_word_wrap: false,
            tab_size: 2,
            remember_fold_state: true,
            smart_paste_markdown: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ShortcutsConfig {
    pub global_search: String,
    pub page_find: String,
    pub nav_back: String,
    pub nav_forward: String,
    pub toggle_all_folds: String,
    pub inline_math: String,
    pub toggle_sidebar: String,
    pub toggle_toc: String,
}

impl Default for ShortcutsConfig {
    fn default() -> Self {
        Self {
            global_search: "Mod+K".to_string(),
            page_find: "Mod+F".to_string(),
            nav_back: "Alt+ArrowLeft".to_string(),
            nav_forward: "Alt+ArrowRight".to_string(),
            toggle_all_folds: "Mod+Shift+L".to_string(),
            inline_math: "Mod+Shift+E".to_string(),
            toggle_sidebar: "Mod+\\".to_string(),
            toggle_toc: "Mod+Shift+O".to_string(),
        }
    }
}

/// Hidden advanced settings stored in `data/config.json` (editable manually or via `nb config`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct AdvancedConfig {
    pub snapshot_max_per_page: u32,
    pub manual_snapshot_interval_sec: u64,
    pub trash_retention_days: u32,
    pub html_default_aspect_ratio: String,
    pub html_default_width_pct: u8,
    pub html_default_height_mode: HtmlHeightMode,
    pub html_default_viewport_height_pct: u8,
    pub html_allow_external_cdn: bool,
    pub cli_prewrite_snapshot: bool,
    pub hot_reload_enabled: bool,
    pub auto_gc_on_empty_trash: bool,
}

impl Default for AdvancedConfig {
    fn default() -> Self {
        Self {
            snapshot_max_per_page: 20,
            manual_snapshot_interval_sec: 600,
            trash_retention_days: 30,
            html_default_aspect_ratio: "16:9".to_string(),
            html_default_width_pct: 100,
            html_default_height_mode: HtmlHeightMode::AspectRatio,
            html_default_viewport_height_pct: 65,
            html_allow_external_cdn: false,
            cli_prewrite_snapshot: true,
            hot_reload_enabled: true,
            auto_gc_on_empty_trash: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct BlockColorsConfig {
    pub quote_bg: String,
    pub quote_border: String,
    pub callout_bg: String,
    pub code_bg: String,
    pub math_bg: String,
    pub inline_code_color: String,
    pub highlight_bg: String,
}

impl BlockColorsConfig {
    fn sanitize_field(raw: &mut String) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            raw.clear();
            return;
        }
        *raw = normalize_hex_color(trimmed).unwrap_or_default();
    }

    pub fn sanitize(&mut self) {
        Self::sanitize_field(&mut self.quote_bg);
        Self::sanitize_field(&mut self.quote_border);
        Self::sanitize_field(&mut self.callout_bg);
        Self::sanitize_field(&mut self.code_bg);
        Self::sanitize_field(&mut self.math_bg);
        Self::sanitize_field(&mut self.inline_code_color);
        Self::sanitize_field(&mut self.highlight_bg);
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct AppConfig {
    pub appearance: AppearanceConfig,
    pub block_colors: BlockColorsConfig,
    pub editor: EditorConfig,
    pub shortcuts: ShortcutsConfig,
    pub advanced: AdvancedConfig,
}

impl AppConfig {
    /// Clamp out-of-range numeric preferences to safe engineering bounds.
    pub fn sanitize(&mut self) {
        if !self.appearance.math_scale.is_finite() {
            self.appearance.math_scale = AppearanceConfig::default().math_scale;
        }
        self.appearance.math_scale = self.appearance.math_scale.clamp(0.7, 1.8);
        self.appearance.font_size = self.appearance.font_size.clamp(12, 28);
        self.appearance.code_font_size = self.appearance.code_font_size.clamp(11, 24);
        self.appearance.content_max_width = self.appearance.content_max_width.clamp(520, 1400);

        self.block_colors.sanitize();

        let editor_defaults = EditorConfig::default();
        if !self.editor.smooth_caret_speed.is_finite() {
            self.editor.smooth_caret_speed = editor_defaults.smooth_caret_speed;
        }
        if !self.editor.smooth_caret_width.is_finite() {
            self.editor.smooth_caret_width = editor_defaults.smooth_caret_width;
        }
        self.editor.smooth_caret_speed = self.editor.smooth_caret_speed.clamp(1.0, 10.0);
        self.editor.smooth_caret_width = self.editor.smooth_caret_width.clamp(1.0, 4.0);
        if self.editor.tab_size != 2 && self.editor.tab_size != 4 {
            self.editor.tab_size = 2;
        }

        self.advanced.snapshot_max_per_page = self.advanced.snapshot_max_per_page.clamp(1, 200);
        // 0 disables throttle; upper bound is one year (in seconds).
        self.advanced.manual_snapshot_interval_sec =
            self.advanced.manual_snapshot_interval_sec.min(31_536_000);
        self.advanced.trash_retention_days = self.advanced.trash_retention_days.clamp(1, 365);
        self.advanced.html_default_aspect_ratio =
            crate::html_template::validate_aspect_ratio(&self.advanced.html_default_aspect_ratio)
                .map(|(_, _, norm)| norm)
                .unwrap_or_else(|_| AdvancedConfig::default().html_default_aspect_ratio);
        self.advanced.html_default_width_pct = self.advanced.html_default_width_pct.clamp(20, 100);
        self.advanced.html_default_viewport_height_pct = self
            .advanced
            .html_default_viewport_height_pct
            .clamp(20, 100);
    }
}

/// Load `data/config.json`; returns defaults if the file does not exist yet.
pub fn load_config(path: &Path) -> CoreResult<AppConfig> {
    if !path.exists() {
        return Ok(AppConfig::default());
    }
    let raw = fs::read_to_string(path)?;
    if raw.trim().is_empty() {
        return Ok(AppConfig::default());
    }
    let mut cfg: AppConfig = serde_json::from_str(&raw)
        .map_err(|e| CoreError::Config(format!("Failed to parse {}: {e}", path.display())))?;
    cfg.sanitize();
    Ok(cfg)
}

/// Load `data/config.json`, writing defaults to disk if the file does not exist yet.
pub fn load_or_create_config(path: &Path) -> CoreResult<AppConfig> {
    if !path.exists() {
        let cfg = AppConfig::default();
        save_config(path, &cfg)?;
        return Ok(cfg);
    }
    load_config(path)
}

/// Atomically persist `data/config.json` in the target directory.
pub fn save_config(path: &Path, config: &AppConfig) -> CoreResult<()> {
    let mut sanitized = config.clone();
    sanitized.sanitize();

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let json = serde_json::to_string_pretty(&sanitized)?;
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config.json"),
        new_short_id("tmp")
    );
    let tmp_path = path
        .parent()
        .map(|p| p.join(&tmp_name))
        .unwrap_or_else(|| Path::new(&tmp_name).to_path_buf());
    let write_res = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        f.write_all(json.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    Ok(())
}

/// Reset `data/config.json` to factory defaults.
pub fn reset_config(path: &Path) -> CoreResult<AppConfig> {
    let cfg = AppConfig::default();
    save_config(path, &cfg)?;
    Ok(cfg)
}

/// Update a single nested config field addressed by dot path (e.g. `advanced.snapshot_max_per_page`).
pub fn patch_config_value(path: &Path, dot_path: &str, value: Value) -> CoreResult<AppConfig> {
    let current = load_config(path)?;
    let mut root = serde_json::to_value(&current)?;
    let segments: Vec<&str> = dot_path
        .split('.')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() {
        return Err(CoreError::Config("Config key path cannot be empty".into()));
    }

    let mut cursor = &mut root;
    for seg in &segments[..segments.len() - 1] {
        cursor = cursor.get_mut(*seg).ok_or_else(|| {
            CoreError::Config(format!(
                "Unknown config path segment '{seg}' in '{dot_path}'"
            ))
        })?;
    }
    let leaf = segments[segments.len() - 1];
    let obj = cursor
        .as_object_mut()
        .ok_or_else(|| CoreError::Config(format!("Parent of '{dot_path}' is not a JSON object")))?;
    if !obj.contains_key(leaf) {
        return Err(CoreError::Config(format!(
            "Unknown config key '{dot_path}'"
        )));
    }
    obj.insert(leaf.to_string(), value);

    let mut updated: AppConfig = serde_json::from_value(root)
        .map_err(|e| CoreError::Config(format!("Invalid value for '{dot_path}': {e}")))?;
    updated.sanitize();
    save_config(path, &updated)?;
    Ok(updated)
}
