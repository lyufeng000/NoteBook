use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{CoreError, CoreResult};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HtmlWidthMode {
    /// Relative percentage of the reading/content column (e.g. 100%).
    #[default]
    #[serde(alias = "content")]
    ContentPct,
    /// Break out of the reading column, relative to editor viewport width (e.g. 85% / 100%).
    #[serde(alias = "viewport")]
    ViewportPct,
}

impl HtmlWidthMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            HtmlWidthMode::ContentPct => "content_pct",
            HtmlWidthMode::ViewportPct => "viewport_pct",
        }
    }
}

/// Backward-compatible alias for `HtmlWidthMode`.
pub type HtmlWidthScope = HtmlWidthMode;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HtmlHeightMode {
    /// Keep proportional scaling via aspect ratio (e.g. 16:9, 4:3, 1:1).
    #[default]
    AspectRatio,
    /// Relative percentage of editor visible viewport height (e.g. 60%, 80%).
    ViewportPct,
    /// Content-driven automatic height synced to parent frame via ResizeObserver + postMessage.
    AutoHeight,
}

impl HtmlHeightMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            HtmlHeightMode::AspectRatio => "aspect_ratio",
            HtmlHeightMode::ViewportPct => "viewport_pct",
            HtmlHeightMode::AutoHeight => "auto_height",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HtmlTemplateRequest {
    pub title: Option<String>,
    /// Width percentage relative to `width_mode` (clamped 20..=100, default 100).
    #[serde(default = "default_width_pct")]
    pub width_pct: u8,
    #[serde(default, alias = "width_scope")]
    pub width_mode: HtmlWidthMode,
    #[serde(default)]
    pub height_mode: HtmlHeightMode,
    /// Used when `height_mode == AspectRatio`, e.g. `"16:9"`, `"4:3"`, `"1:1"`.
    pub aspect_ratio: Option<String>,
    /// Used when `height_mode == ViewportPct`, clamped 20..=100 (default 65).
    pub viewport_height_pct: Option<u8>,
    /// Initial theme hint: `"light"`, `"dark"`, or `"auto"` (default `"auto"`).
    pub theme: Option<String>,
    #[serde(default, alias = "allow_external_network")]
    pub allow_external_cdn: bool,
}

fn default_width_pct() -> u8 {
    100
}

impl Default for HtmlTemplateRequest {
    fn default() -> Self {
        Self {
            title: None,
            width_pct: 100,
            width_mode: HtmlWidthMode::ContentPct,
            height_mode: HtmlHeightMode::AspectRatio,
            aspect_ratio: Some("16:9".to_string()),
            viewport_height_pct: Some(65),
            theme: Some("auto".to_string()),
            allow_external_cdn: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HtmlTemplateOutput {
    pub html: String,
    pub width_pct: u8,
    pub width_mode: HtmlWidthMode,
    pub height_mode: HtmlHeightMode,
    pub aspect_ratio: Option<String>,
    pub viewport_height_pct: Option<u8>,
    /// Ready-to-store JSON props matching the `html_embed` block contract.
    pub block_props: Value,
}

/// Parse and validate an aspect ratio string such as `"16:9"`, `"4:3"`, `"1:1"`, `"21:9"`.
pub fn validate_aspect_ratio(raw: &str) -> CoreResult<(u32, u32, String)> {
    let trimmed = raw.trim();
    let sep = if trimmed.contains(':') { ':' } else { '/' };
    let parts: Vec<&str> = trimmed.split(sep).collect();
    if parts.len() != 2 {
        return Err(CoreError::Validation(format!(
            "Invalid aspect_ratio '{raw}': expected format 'W:H' such as '16:9'"
        )));
    }
    let w: u32 = parts[0]
        .trim()
        .parse()
        .map_err(|_| CoreError::Validation(format!("Invalid aspect_ratio width in '{raw}'")))?;
    let h: u32 = parts[1]
        .trim()
        .parse()
        .map_err(|_| CoreError::Validation(format!("Invalid aspect_ratio height in '{raw}'")))?;
    if w == 0 || h == 0 || w > 100 || h > 100 {
        return Err(CoreError::Validation(format!(
            "aspect_ratio values in '{raw}' must be between 1 and 100"
        )));
    }
    Ok((w, h, format!("{w}:{h}")))
}

fn escape_html_text(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Generate a responsive, zero-fixed-pixel standalone HTML mount template with
/// light/dark CSS variables, host theme sync listener, optional ResizeObserver auto-height
/// bridge, and viewport adaptation guidance comments.
pub fn generate_responsive_html_template(
    req: &HtmlTemplateRequest,
) -> CoreResult<HtmlTemplateOutput> {
    let width_pct = req.width_pct.clamp(20, 100);
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Interactive Widget");
    let escaped_title = escape_html_text(title);

    let theme_hint = match req.theme.as_deref().unwrap_or("auto") {
        "light" => "light",
        "dark" => "dark",
        _ => "auto",
    };

    let (aspect_ratio, viewport_height_pct, mode_summary, stage_height_css, auto_height_script) =
        match req.height_mode {
            HtmlHeightMode::AspectRatio => {
                let raw = req.aspect_ratio.as_deref().unwrap_or("16:9");
                let (_, _, norm) = validate_aspect_ratio(raw)?;
                let summary = format!("height_mode = aspect_ratio ({norm})");
                let css = "      min-height: 100vh;\n      height: 100%;".to_string();
                (Some(norm), None, summary, css, String::new())
            }
            HtmlHeightMode::ViewportPct => {
                let pct = req.viewport_height_pct.unwrap_or(65).clamp(20, 100);
                let summary = format!("height_mode = viewport_pct ({pct}% of editor viewport)");
                let css = "      min-height: 100vh;\n      height: 100%;".to_string();
                (None, Some(pct), summary, css, String::new())
            }
            HtmlHeightMode::AutoHeight => {
                let summary =
                    "height_mode = auto_height (ResizeObserver -> postMessage sync)".to_string();
                let css = "      height: auto;\n      min-height: 12rem;".to_string();
                let script = r#"
    // Sync content height back to NoteBook host iframe to eliminate double scrollbars
    (function setupAutoHeight() {
      if (window.__nbResizeBridgeInstalled) return;
      window.__nbResizeBridgeInstalled = true;
      let rafId = 0;
      let lastHeight = -1;
      function reportHeight() {
        rafId = 0;
        const root = document.getElementById("nb-root") || document.body;
        const nextHeight = Math.ceil(Math.max(root.scrollHeight, document.documentElement.scrollHeight));
        if (nextHeight > 0 && nextHeight !== lastHeight) {
          lastHeight = nextHeight;
          window.parent.postMessage({ type: "nb-html-embed-resize", height: nextHeight }, "*");
        }
      }
      function scheduleReport() {
        if (!rafId) rafId = window.requestAnimationFrame(reportHeight);
      }
      if (typeof ResizeObserver !== "undefined") {
        const ro = new ResizeObserver(scheduleReport);
        ro.observe(document.documentElement);
        if (document.body) ro.observe(document.body);
      }
      window.addEventListener("load", scheduleReport);
      window.addEventListener("resize", scheduleReport);
      scheduleReport();
    })();"#
                    .to_string();
                (None, None, summary, css, script)
            }
        };

    let data_theme_attr = if theme_hint == "auto" {
        String::new()
    } else {
        format!(r#" data-nb-theme="{theme_hint}""#)
    };

    let body_overflow_y = match req.height_mode {
        HtmlHeightMode::AutoHeight => "hidden",
        _ => "auto",
    };

    let html = format!(
        r#"<!--
  NoteBook Responsive HTML Mount Template
  ============================================================
  Title        : {escaped_title}
  Width        : {width_pct}% ({width_mode} scope)
  Height       : {mode_summary}
  Network      : {network_policy}
  Viewport Fit : Designed to adapt fluidly across windowed (~560x360 to ~960x600)
                 and maximized (~1100x680 to ~1680x960) host iframe viewports.
  Layout Rules :
    - NEVER hardcode fixed pixel container dimensions; use %, vw, vh, rem, clamp(), flex/grid.
    - Consume host CSS variables (--nb-bg, --nb-surface, --nb-text / --nb-fg, --nb-muted, --nb-border, --nb-accent).
    - Host broadcasts live theme changes via postMessage({{ type: "nb:theme", theme: "light" | "dark" }}).
-->
<!DOCTYPE html>
<html lang="zh-CN"{data_theme_attr}>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{escaped_title}</title>
  <style>
    /* Default theme tokens live in a lower-precedence cascade layer so unlayered host-injected
       `:root` variables (`#nb-host-theme-vars`) always win cleanly regardless of <head> order. */
    @layer nb-defaults {{
      :root {{
        color-scheme: light dark;
        --nb-bg: #ffffff;
        --nb-surface: #f6f7f9;
        --nb-text: #18191c;
        --nb-fg: var(--nb-text);
        --nb-muted: #5c6370;
        --nb-border: rgba(24, 25, 28, 0.12);
        --nb-accent: #2563eb;
        --nb-accent-soft: rgba(37, 99, 235, 0.12);
        --nb-radius: 0.75rem;
        --nb-font-sans: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        --nb-font-mono: ui-monospace, "Cascadia Code", Consolas, monospace;
      }}

      @media (prefers-color-scheme: dark) {{
        :root:not([data-nb-theme="light"]) {{
          --nb-bg: #16181d;
          --nb-surface: #1f232b;
          --nb-text: #eef1f6;
          --nb-fg: var(--nb-text);
          --nb-muted: #9aa3b2;
          --nb-border: rgba(238, 241, 246, 0.14);
          --nb-accent: #60a5fa;
          --nb-accent-soft: rgba(96, 165, 250, 0.16);
        }}
      }}

      :root[data-nb-theme="dark"] {{
        --nb-bg: #16181d;
        --nb-surface: #1f232b;
        --nb-text: #eef1f6;
        --nb-fg: var(--nb-text);
        --nb-muted: #9aa3b2;
        --nb-border: rgba(238, 241, 246, 0.14);
        --nb-accent: #60a5fa;
        --nb-accent-soft: rgba(96, 165, 250, 0.16);
      }}
    }}

    *, *::before, *::after {{
      box-sizing: border-box;
    }}

    html, body {{
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow-x: hidden;
      overflow-y: {body_overflow_y};
      background: var(--nb-bg);
      color: var(--nb-text, var(--nb-fg));
      font-family: var(--nb-font-sans);
      line-height: 1.5;
    }}

    .nb-stage {{
      width: 100%;
{stage_height_css}
      padding: clamp(0.75rem, 2.5vw, 1.5rem);
      display: grid;
      grid-template-rows: auto 1fr;
      gap: clamp(0.625rem, 2vw, 1rem);
    }}

    .nb-header {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding-bottom: 0.5rem;
      border-bottom: 1px solid var(--nb-border);
    }}

    .nb-title {{
      margin: 0;
      font-size: clamp(0.95rem, 1.8vw, 1.15rem);
      font-weight: 600;
    }}

    .nb-badge {{
      font-family: var(--nb-font-mono);
      font-size: 0.75rem;
      padding: 0.2rem 0.55rem;
      border-radius: 999rem;
      background: var(--nb-accent-soft);
      color: var(--nb-accent);
    }}

    .nb-canvas {{
      width: 100%;
      min-height: 0;
      border-radius: var(--nb-radius);
      background: var(--nb-surface);
      border: 1px solid var(--nb-border);
      padding: clamp(0.75rem, 2vw, 1.25rem);
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      gap: 0.75rem;
      text-align: center;
    }}

    .nb-muted {{
      margin: 0;
      color: var(--nb-muted);
      font-size: clamp(0.82rem, 1.5vw, 0.92rem);
      max-width: 56ch;
    }}
  </style>
</head>
<body>
  <main id="nb-root" class="nb-stage">
    <header class="nb-header">
      <h1 class="nb-title">{escaped_title}</h1>
      <span class="nb-badge">{width_pct}% · {height_mode_str}</span>
    </header>
    <section class="nb-canvas" aria-label="Mount workspace">
      <p class="nb-muted">Replace this section with your responsive visualization, Canvas/SVG diagram, or interactive widget.</p>
    </section>
  </main>

  <script>
    // Receive live theme & design token updates from NoteBook host
    window.addEventListener("message", function (event) {{
      const msg = event && event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "nb:theme") {{
        if (msg.theme === "light" || msg.theme === "dark") {{
          document.documentElement.setAttribute("data-nb-theme", msg.theme);
        }}
        if (msg.tokens && typeof msg.tokens === "object") {{
          const style = document.documentElement.style;
          for (const [k, v] of Object.entries(msg.tokens)) {{
            if (typeof k === "string" && k.startsWith("--nb-") && typeof v === "string") {{
              style.setProperty(k, v);
            }}
          }}
        }}
      }}
    }});{auto_height_script}
  </script>
</body>
</html>
"#,
        width_mode = req.width_mode.as_str(),
        network_policy = if req.allow_external_cdn {
            "external CDN allowed by user config"
        } else {
            "strictly offline / sandboxed"
        },
        height_mode_str = req.height_mode.as_str(),
    );

    let block_props = serde_json::json!({
        "html_embed": {
            "title": title,
            "html": html,
            "width_mode": req.width_mode,
            "width_pct": width_pct,
            "height_mode": req.height_mode,
            "aspect_ratio": aspect_ratio,
            "viewport_height_pct": viewport_height_pct,
            "lock_fixed_px": false,
            "allow_external_cdn": req.allow_external_cdn,
        }
    });

    Ok(HtmlTemplateOutput {
        html,
        width_pct,
        width_mode: req.width_mode,
        height_mode: req.height_mode,
        aspect_ratio,
        viewport_height_pct,
        block_props,
    })
}
