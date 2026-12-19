export function normalizeKeyName(key: string): string {
  if (key === ' ') return 'Space'
  if (key.length === 1) return key.toUpperCase()
  return key
}

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta'])
const FUNCTION_KEY_RE = /^F(?:[1-9]|1[0-9]|2[0-4])$/
const PRIMARY_MODIFIER_TOKENS = new Set([
  'mod',
  'ctrl',
  'control',
  'cmd',
  'command',
  'meta',
])
const ALT_MODIFIER_TOKENS = new Set(['alt', 'option'])
const SHIFT_MODIFIER_TOKENS = new Set(['shift'])
const NAMED_KEY_NAMES = new Map<string, string>([
  ['space', 'Space'],
  ['arrowleft', 'ArrowLeft'],
  ['arrowright', 'ArrowRight'],
  ['arrowup', 'ArrowUp'],
  ['arrowdown', 'ArrowDown'],
  ['enter', 'Enter'],
  ['escape', 'Escape'],
  ['esc', 'Escape'],
  ['tab', 'Tab'],
  ['backspace', 'Backspace'],
  ['delete', 'Delete'],
  ['insert', 'Insert'],
  ['home', 'Home'],
  ['end', 'End'],
  ['pageup', 'PageUp'],
  ['pagedown', 'PageDown'],
  ['capslock', 'CapsLock'],
  ['numlock', 'NumLock'],
  ['scrolllock', 'ScrollLock'],
  ['printscreen', 'PrintScreen'],
  ['pause', 'Pause'],
  ['contextmenu', 'ContextMenu'],
])

export function isModifierKey(key: string): boolean {
  return MODIFIER_KEYS.has(key)
}

/** F1–F24 are the only keys accepted without Ctrl/Meta/Alt. */
export function isFunctionKey(key: string): boolean {
  return FUNCTION_KEY_RE.test(key)
}

const RESERVED_SHORTCUTS = new Set([
  'Mod+S',
  'Mod+C',
  'Mod+V',
  'Mod+X',
  'Mod+Z',
  'Mod+Shift+Z',
  'Mod+Y',
  'Mod+A',
  'Mod+W',
  'Mod+Q',
  'Alt+F4',
])

export function isReservedSystemShortcut(shortcut: string): boolean {
  const norm = normalizeShortcut(shortcut)
  return Boolean(norm && RESERVED_SHORTCUTS.has(norm))
}

export function eventToShortcutString(e: KeyboardEvent): string | null {
  if (e.isComposing || e.keyCode === 229) return null
  if (e.key === 'Process' || e.key === 'Dead' || e.key === 'Unidentified') return null
  if (isModifierKey(e.key)) return null
  const hasPrimaryModifier = e.ctrlKey || e.metaKey || e.altKey
  if (!hasPrimaryModifier && !isFunctionKey(e.key)) return null
  const parts: string[] = []
  if (e.ctrlKey || e.metaKey) parts.push('Mod')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  parts.push(normalizeKeyName(e.key))
  return parts.join('+')
}

function splitShortcutTokens(shortcut: string): string[] {
  const raw = shortcut.trim()
  if (!raw) return []
  if (raw === '+') return ['+']
  if (raw.endsWith('++')) {
    const modifiers = raw
      .slice(0, -2)
      .split('+')
      .map((token) => token.trim())
      .filter(Boolean)
    return [...modifiers, '+']
  }
  return raw
    .split('+')
    .map((token) => token.trim())
    .filter(Boolean)
}

function normalizeShortcutKeyToken(token: string): string | null {
  const key = token.trim()
  if (!key) return null
  const lower = key.toLowerCase()
  if (
    PRIMARY_MODIFIER_TOKENS.has(lower) ||
    ALT_MODIFIER_TOKENS.has(lower) ||
    SHIFT_MODIFIER_TOKENS.has(lower)
  ) {
    return null
  }
  if (key.length === 1) return normalizeKeyName(key)
  if (/^f(?:[1-9]|1[0-9]|2[0-4])$/i.test(key)) return key.toUpperCase()
  return NAMED_KEY_NAMES.get(lower) ?? key
}

/** Canonical form used only to compare bindings; display/matching keep their original format. */
export function normalizeShortcut(shortcut: string): string | null {
  const tokens = splitShortcutTokens(shortcut)
  if (tokens.length === 0) return null
  const key = normalizeShortcutKeyToken(tokens[tokens.length - 1])
  if (!key) return null

  let hasPrimary = false
  let hasAlt = false
  let hasShift = false
  for (const token of tokens.slice(0, -1)) {
    const lower = token.toLowerCase()
    if (PRIMARY_MODIFIER_TOKENS.has(lower)) hasPrimary = true
    else if (ALT_MODIFIER_TOKENS.has(lower)) hasAlt = true
    else if (SHIFT_MODIFIER_TOKENS.has(lower)) hasShift = true
  }

  const parts: string[] = []
  if (hasPrimary) parts.push('Mod')
  if (hasAlt) parts.push('Alt')
  if (hasShift) parts.push('Shift')
  parts.push(key)
  return parts.join('+')
}

/** Returns the other action already using this shortcut, comparing canonical combinations. */
export function findShortcutConflict<Action extends string>(
  shortcut: string,
  bindings: Partial<Record<Action, string>>,
  currentAction?: Action
): Action | null {
  const normalized = normalizeShortcut(shortcut)
  if (!normalized) return null
  for (const action of Object.keys(bindings) as Action[]) {
    if (action === currentAction) continue
    const existing = bindings[action]
    if (existing && normalizeShortcut(existing) === normalized) return action
  }
  return null
}

export function matchesShortcut(e: KeyboardEvent, shortcut: string): boolean {
  if (!shortcut || e.isComposing || e.keyCode === 229) return false
  const tokens = splitShortcutTokens(shortcut)
  if (tokens.length === 0) return false

  let needMod = false
  let needAlt = false
  let needShift = false
  for (const token of tokens.slice(0, -1)) {
    const lower = token.toLowerCase()
    if (PRIMARY_MODIFIER_TOKENS.has(lower)) needMod = true
    else if (ALT_MODIFIER_TOKENS.has(lower)) needAlt = true
    else if (SHIFT_MODIFIER_TOKENS.has(lower)) needShift = true
  }
  const keyToken = tokens[tokens.length - 1]
  if (!keyToken || normalizeShortcutKeyToken(keyToken) === null) return false

  const hasMod = e.ctrlKey || e.metaKey
  if (hasMod !== needMod) return false
  if (e.altKey !== needAlt) return false
  if (e.shiftKey !== needShift) return false

  const pressed = normalizeKeyName(e.key)
  const expected = normalizeKeyName(keyToken)
  if (pressed === expected) return true
  if (expected === '\\' && (e.code === 'Backslash' || e.key === '\\')) return true
  return false
}

export function formatShortcutDisplay(shortcut: string): string {
  if (!shortcut) return '未设置'
  return shortcut
    .replace(/Mod/g, 'Ctrl')
    .replace(/ArrowLeft/g, '←')
    .replace(/ArrowRight/g, '→')
    .replace(/ArrowUp/g, '↑')
    .replace(/ArrowDown/g, '↓')
}
