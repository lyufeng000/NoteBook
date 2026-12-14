export type NamedBlockBgColor =
  | 'default'
  | 'gray'
  | 'brown'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'blue'
  | 'purple'
  | 'pink'
  | 'red'

export type CustomColorBucket = 'text' | 'highlight' | 'blockBg'

export const NAMED_BLOCK_BG_COLORS: ReadonlyArray<NamedBlockBgColor> = [
  'default',
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
]

export const BLOCK_COLOR_PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '浅灰', value: '#94a3b8' },
  { label: '暖棕', value: '#b45309' },
  { label: '浅橙', value: '#ea580c' },
  { label: '浅黄', value: '#eab308' },
  { label: '翠绿', value: '#10b981' },
  { label: '天蓝', value: '#2563eb' },
  { label: '靛紫', value: '#7c3aed' },
  { label: '玫粉', value: '#e11d48' },
]

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s <= 0) {
    const v = Math.round(l * 255)
    return [v, v, v]
  }
  const hue2rgb = (p: number, q: number, tRaw: number) => {
    let t = tRaw
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ]
}

export function resolveBlockBgVars(
  rawHex: string | undefined,
  theme: 'light' | 'dark'
): { bg: string; border: string } | null {
  const hex = normalizeHexColor(rawHex)
  if (!hex) return null
  const bg =
    theme === 'light' && isPastelHex(hex)
      ? hex
      : `color-mix(in srgb, ${hex} ${theme === 'dark' ? 20 : 14}%, var(--nb-bg))`
  const border = `color-mix(in srgb, ${hex} 32%, var(--nb-border))`
  return { bg, border }
}

export function resolveReadableAccentHex(
  rawHex: string | undefined,
  theme: 'light' | 'dark'
): string | null {
  const hex = normalizeHexColor(rawHex)
  if (!hex) return null
  if (theme === 'dark') {
    const rgb = hexToRgb(hex)
    if (rgb) {
      const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2])
      if (l < 0.58) {
        const [dr, dg, db] = hslToRgb(h, Math.min(0.92, s), 0.66)
        return rgbToHex(dr, dg, db)
      }
    }
  }
  return hex
}

const RECENT_COLORS_STORAGE_KEY = 'notebook.custom_colors.v1'
const MAX_RECENT_COLORS = 8

type RecentColorMap = Record<CustomColorBucket, string[]>

/**
 * Normalize `#rgb` / `#rrggbb` / `rrggbb` into lowercase `#rrggbb`.
 * Returns `null` when invalid.
 */
export function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const hex = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
  if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$/i.test(hex)) return null
  if (hex.length === 3) {
    const r = hex[0].toLowerCase()
    const g = hex[1].toLowerCase()
    const b = hex[2].toLowerCase()
    return `#${r}${r}${g}${g}${b}${b}`
  }
  return `#${hex.toLowerCase()}`
}

export function isCustomHexColor(val: unknown): val is string {
  return typeof val === 'string' && /^#[0-9a-f]{6}$/i.test(val.trim())
}

export function hexToRgb(hex: string): [number, number, number] | null {
  const norm = normalizeHexColor(hex)
  if (!norm) return null
  const r = Number.parseInt(norm.slice(1, 3), 16)
  const g = Number.parseInt(norm.slice(3, 5), 16)
  const b = Number.parseInt(norm.slice(5, 7), 16)
  return [r, g, b]
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) =>
    Math.min(255, Math.max(0, Math.round(n)))
      .toString(16)
      .padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) {
    h = (gn - bn) / d + (gn < bn ? 6 : 0)
  } else if (max === gn) {
    h = (bn - rn) / d + 2
  } else {
    h = (rn - gn) / d + 4
  }
  return [h / 6, s, l]
}

export function relativeLuminance(r: number, g: number, b: number): number {
  const linearize = (channel: number) => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
}

/**
 * Extract `#rrggbb` from `#rgb`, `#rrggbb`, `rgb(...)`, or `rgba(...)` strings.
 */
export function extractHexFromCssColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const norm = normalizeHexColor(raw)
  if (norm) return norm
  const m = raw
    .trim()
    .match(/^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/i)
  if (!m) return null
  return rgbToHex(Number(m[1]), Number(m[2]), Number(m[3]))
}

export function isPastelHex(hex: string): boolean {
  const rgb = hexToRgb(hex)
  if (!rgb) return false
  const [, , l] = rgbToHsl(rgb[0], rgb[1], rgb[2])
  return l >= 0.84 || relativeLuminance(rgb[0], rgb[1], rgb[2]) >= 0.76
}

export function hexToHighlightRgba(hex: string, alpha = 0.34): string {
  const rgb = hexToRgb(hex)
  if (!rgb) return `rgba(250, 204, 21, ${alpha})`
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`
}

function emptyRecentMap(): RecentColorMap {
  return {
    text: [],
    highlight: [],
    blockBg: [],
  }
}

function readRecentMap(): RecentColorMap {
  try {
    if (typeof localStorage === 'undefined') return emptyRecentMap()
    const raw = localStorage.getItem(RECENT_COLORS_STORAGE_KEY)
    if (!raw) return emptyRecentMap()
    const parsed = JSON.parse(raw) as Partial<RecentColorMap>
    const cleanList = (arr: unknown): string[] => {
      if (!Array.isArray(arr)) return []
      const seen = new Set<string>()
      const out: string[] = []
      for (const item of arr) {
        const hex = normalizeHexColor(item)
        if (hex && !seen.has(hex)) {
          seen.add(hex)
          out.push(hex)
        }
        if (out.length >= MAX_RECENT_COLORS) break
      }
      return out
    }
    return {
      text: cleanList(parsed.text),
      highlight: cleanList(parsed.highlight),
      blockBg: cleanList(parsed.blockBg),
    }
  } catch {
    return emptyRecentMap()
  }
}

export function loadRecentColors(bucket: CustomColorBucket): string[] {
  return readRecentMap()[bucket]
}

export function pushRecentColor(bucket: CustomColorBucket, rawHex: string): string[] {
  const hex = normalizeHexColor(rawHex)
  const map = readRecentMap()
  if (!hex) return map[bucket]
  const next = [hex, ...map[bucket].filter((c) => c !== hex)].slice(0, MAX_RECENT_COLORS)
  map[bucket] = next
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RECENT_COLORS_STORAGE_KEY, JSON.stringify(map))
    }
  } catch {
    // ignore storage quota errors
  }
  return next
}
