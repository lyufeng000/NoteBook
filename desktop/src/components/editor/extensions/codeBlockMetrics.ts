/**
 * Per-code-block line-height cache.
 *
 * Entries are only reused while the layout signature (content width plus every
 * font metric that affects wrapping/line height) is unchanged. A changed
 * signature drops all old entries so the next resolve reports every line as missing.
 */
export class LineHeightCache {
  private signature: string | null = null
  private entries = new Map<string, number>()

  get size(): number {
    return this.entries.size
  }

  reset(): void {
    this.signature = null
    this.entries.clear()
  }

  resolve(lines: readonly string[], signature: string): { missing: string[]; invalidated: boolean } {
    let invalidated = false
    if (this.signature !== signature) {
      this.reset()
      this.signature = signature
      invalidated = true
    }

    const queued = new Set<string>()
    const missing: string[] = []
    for (const line of lines) {
      if (this.entries.has(line) || queued.has(line)) continue
      queued.add(line)
      missing.push(line)
    }
    return { missing, invalidated }
  }

  get(line: string): number | undefined {
    return this.entries.get(line)
  }

  record(line: string, height: number): void {
    this.entries.set(line, height)
  }

  prune(lines: readonly string[]): void {
    const active = new Set(lines)
    for (const key of this.entries.keys()) {
      if (!active.has(key)) this.entries.delete(key)
    }
  }
}
