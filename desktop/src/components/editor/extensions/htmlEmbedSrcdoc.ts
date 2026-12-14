export type HtmlEmbedTheme = 'light' | 'dark'

export const HTML_EMBED_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none';"

const EMPTY_PLACEHOLDER_STYLE =
  'html,body{box-sizing:border-box;}body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:var(--nb-surface);color:var(--nb-muted);font-size:13px;padding:24px;text-align:center;}'

const EMPTY_PLACEHOLDER_TEXT =
  '暂无 HTML 源码 · 点击上方「一键生成模板」或切换「源码 / 分屏」开始编写'

const AUTO_RESIZE_SCRIPT = `
(function(){
  if (window.__nbResizeBridgeInstalled) return;
  window.__nbResizeBridgeInstalled = true;
  var lastH = 0;
  var growthStreak = 0;
  var lastPostAt = 0;
  var pausedByLoop = false;
  function measureNaturalHeight(){
    var body = document.body;
    if (!body) return 0;
    var bodyRect = body.getBoundingClientRect();
    var cs = window.getComputedStyle ? window.getComputedStyle(body) : null;
    var padB = cs ? (parseFloat(cs.paddingBottom) || 0) : 0;
    var maxBottom = 0;
    for (var i = 0; i < body.children.length; i++) {
      var el = body.children[i];
      var tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'META') continue;
      var r = el.getBoundingClientRect();
      if (r.height > 0 || el.scrollHeight > 0) {
        var b = (r.bottom - bodyRect.top) + padB;
        if (b > maxBottom) maxBottom = b;
      }
    }
    if (maxBottom > 0) return Math.ceil(maxBottom);
    return Math.ceil(body.scrollHeight || 0);
  }
  function postHeight(){
    if (pausedByLoop) return;
    try {
      var h = measureNaturalHeight();
      if (h > 0 && Math.abs(h - lastH) >= 2) {
        var now = Date.now();
        if (h > lastH && now - lastPostAt < 180) {
          growthStreak++;
          if (growthStreak >= 4) {
            pausedByLoop = true;
            return;
          }
        } else {
          growthStreak = 0;
        }
        lastH = h;
        lastPostAt = now;
        window.parent.postMessage({ type: 'nb-html-embed-resize', height: h }, '*');
      }
    } catch (_) {}
  }
  window.addEventListener('DOMContentLoaded', function(){
    if (!document.body) return;
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(postHeight).observe(document.body);
    }
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(function(){
        pausedByLoop = false;
        growthStreak = 0;
        postHeight();
      }).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    }
    postHeight();
  });
  window.addEventListener('load', postHeight);
  setTimeout(postHeight, 80);
})();
`

function buildThemeVarsCss(theme: HtmlEmbedTheme): string {
  const textColor = theme === 'dark' ? '#f1f5f9' : '#0f172a'
  return [
    ':root {',
    `  color-scheme: ${theme};`,
    `  --nb-bg: ${theme === 'dark' ? '#0f172a' : '#ffffff'};`,
    `  --nb-surface: ${theme === 'dark' ? '#161b22' : '#f8fafc'};`,
    `  --nb-text: ${textColor};`,
    `  --nb-fg: ${textColor};`,
    `  --nb-muted: ${theme === 'dark' ? '#94a3b8' : '#475569'};`,
    `  --nb-border: ${theme === 'dark' ? 'rgba(148, 163, 184, 0.24)' : 'rgba(148, 163, 184, 0.32)'};`,
    `  --nb-accent: ${theme === 'dark' ? '#60a5fa' : '#2563eb'};`,
    '}',
  ].join('\n')
}

function serializeDocument(doc: Document): string {
  const serializer = new XMLSerializer()
  let hasDoctype = false
  const parts: string[] = []

  for (const child of Array.from(doc.childNodes)) {
    if (child.nodeType === Node.DOCUMENT_TYPE_NODE) {
      hasDoctype = true
      parts.push(serializer.serializeToString(child))
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      parts.push((child as Element).outerHTML)
    } else if (child.nodeType === Node.COMMENT_NODE || child.nodeType === Node.PROCESSING_INSTRUCTION_NODE) {
      parts.push(serializer.serializeToString(child))
    }
  }
  if (!hasDoctype) parts.unshift('<!doctype html>')
  return parts.join('')
}

/**
 * Build a sandboxed iframe srcdoc from arbitrary user HTML using the real HTML parser.
 * Host CSP/theme nodes are inserted as the first children of the real <head>, and the
 * resize bridge is appended as the last child of the real <body>, before serialization.
 */
export function buildSandboxedSrcdoc(
  rawHtml: string,
  theme: HtmlEmbedTheme,
  allowExternalCdn: boolean
): string {
  const doc = new DOMParser().parseFromString(rawHtml, 'text/html')
  const head = doc.head
  const body = doc.body
  if (!head || !body) return ''

  const firstHeadChild = head.firstChild
  if (!allowExternalCdn) {
    for (const meta of Array.from(doc.querySelectorAll('meta[http-equiv]'))) {
      if (/^refresh$/i.test(meta.getAttribute('http-equiv') || '')) {
        meta.remove()
      }
    }
    const cspMeta = doc.createElement('meta')
    cspMeta.setAttribute('http-equiv', 'Content-Security-Policy')
    cspMeta.setAttribute('content', HTML_EMBED_STRICT_CSP)
    cspMeta.setAttribute('data-nb-host-csp', 'true')
    head.insertBefore(cspMeta, firstHeadChild)
  }

  const themeStyle = doc.createElement('style')
  themeStyle.id = 'nb-host-theme-vars'
  themeStyle.textContent = buildThemeVarsCss(theme)
  head.insertBefore(themeStyle, firstHeadChild)

  if (!rawHtml.trim()) {
    body.textContent = ''
    const placeholderStyle = doc.createElement('style')
    placeholderStyle.textContent = EMPTY_PLACEHOLDER_STYLE
    head.appendChild(placeholderStyle)
    const placeholder = doc.createElement('div')
    placeholder.textContent = EMPTY_PLACEHOLDER_TEXT
    body.appendChild(placeholder)
  }

  const resizeScript = doc.createElement('script')
  resizeScript.id = 'nb-host-resize-bridge'
  resizeScript.textContent = AUTO_RESIZE_SCRIPT
  body.appendChild(resizeScript)

  return serializeDocument(doc)
}
