export function normalizeKeyName(key: string): string {
  if (key === ' ') return 'Space'
  if (key.length === 1) return key.toUpperCase()
  return key
}

export function eventToShortcutString(e: KeyboardEvent): string | null {
  const ignored = new Set(['Control', 'Shift', 'Alt', 'Meta'])
  if (ignored.has(e.key)) return null
  const parts: string[] = []
  if (e.ctrlKey || e.metaKey) parts.push('Mod')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  parts.push(normalizeKeyName(e.key))
  return parts.join('+')
}

export function matchesShortcut(e: KeyboardEvent, shortcut: string): boolean {
  if (!shortcut) return false
  const tokens = shortcut
    .split('+')
    .map((s) => s.trim())
    .filter(Boolean)
  if (tokens.length === 0) return false

  const needMod = tokens.includes('Mod') || tokens.includes('Ctrl') || tokens.includes('Cmd')
  const needAlt = tokens.includes('Alt')
  const needShift = tokens.includes('Shift')
  const keyToken = tokens[tokens.length - 1]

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
