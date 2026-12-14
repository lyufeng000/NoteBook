import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, NodeSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import type { CaretBlinkStyle } from '@/lib/types'

export interface SmoothCaretSettings {
  enabled: boolean
  /** 1 (silky slow) ~ 10 (snappy fast) */
  speed: number
  /** Caret thickness in px (1.5 ~ 3.5) */
  width: number
  blink: CaretBlinkStyle
  reducedMotion: boolean
}

export const smoothCaretRuntimeConfig: SmoothCaretSettings = {
  enabled: true,
  speed: 6,
  width: 2,
  blink: 'smooth',
  reducedMotion: false,
}

const smoothCaretPluginKey = new PluginKey('nbSmoothCaret')

export function refreshSmoothCaret(view: EditorView | null | undefined) {
  if (!view || view.isDestroyed) return
  view.dispatch(view.state.tr.setMeta(smoothCaretPluginKey, { refresh: true }))
}

function isFocusedInsideEditableSurface(view: EditorView): boolean {
  if (!view.hasFocus()) return false
  const active = document.activeElement
  if (!active) return false
  const tag = active.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false
  return view.dom.contains(active)
}

/**
 * Custom Smooth Caret ProseMirror Plugin:
 * - Hides native browser caret (`caret-color: transparent`) via `.nb-smooth-caret-active`
 * - Drives a single detached virtual caret DOM element via `transform: translate3d`
 *   with ZERO React re-renders
 * - Adapts height smoothly across paragraphs, H1–H4 headings, and code blocks
 * - Glides smoothly while typing/navigating locally, snaps immediately on far jumps
 * - Hides automatically on non-empty selections, NodeSelection, blur, or inner inputs
 * - Compatible with Windows Chinese IME composition
 */
export const SmoothCaretExtension = Extension.create({
  name: 'smoothCaret',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: smoothCaretPluginKey,
        view(editorView) {
          const caretEl = document.createElement('div')
          caretEl.className = 'nb-smooth-caret'
          caretEl.setAttribute('aria-hidden', 'true')
          caretEl.style.opacity = '0'

          let hostEl: HTMLElement | null = null
          const attachCaret = () => {
            const parent = editorView.dom.parentElement
            if (parent && parent !== hostEl) {
              hostEl = parent
              if (getComputedStyle(parent).position === 'static') {
                parent.style.position = 'relative'
              }
              parent.appendChild(caretEl)
            }
          }
          attachCaret()

          let curX = 0
          let curY = 0
          let curH = 20
          let targetX = 0
          let targetY = 0
          let targetH = 20
          let visible = false
          let hasInitializedPos = false
          let composing = false
          let destroyed = false
          let rafId: number | null = null
          const pendingSyncRafs = new Set<number>()
          let lastFrameTime = 0
          let blinkTimeout: number | null = null

          const applyVisualProps = () => {
            if (destroyed || editorView.isDestroyed) return
            const cfg = smoothCaretRuntimeConfig
            // Reveal native caret during IME composition so Windows IME sub-caret aligns cleanly
            const active = cfg.enabled && !composing
            editorView.dom.classList.toggle('nb-smooth-caret-active', active)
            caretEl.style.width = `${Math.max(1.5, Math.min(4, cfg.width))}px`
            caretEl.dataset.blink = cfg.blink
          }

          const pauseBlinkTemporarily = () => {
            caretEl.classList.add('is-typing')
            if (blinkTimeout !== null) {
              window.clearTimeout(blinkTimeout)
            }
            blinkTimeout = window.setTimeout(() => {
              caretEl.classList.remove('is-typing')
              blinkTimeout = null
            }, 460)
          }

          const hideCaret = () => {
            visible = false
            caretEl.style.opacity = '0'
            caretEl.classList.remove('is-visible')
            if (rafId !== null) {
              cancelAnimationFrame(rafId)
              rafId = null
            }
          }

          const paintCaret = () => {
            caretEl.style.transform = `translate3d(${curX.toFixed(2)}px, ${curY.toFixed(2)}px, 0)`
            caretEl.style.height = `${curH.toFixed(1)}px`
          }

          const stepAnimation = (now: number) => {
            if (!visible) {
              rafId = null
              return
            }
            const dt = lastFrameTime ? Math.min(0.05, (now - lastFrameTime) / 1000) : 0.016
            lastFrameTime = now

            const speed = Math.max(1, Math.min(10, smoothCaretRuntimeConfig.speed))
            // Exponential damping rate: 1 -> 12/s (silky), 6 -> 28/s (balanced), 10 -> 50/s (snappy)
            const lambda = 9 + speed * 4.1
            const alpha = smoothCaretRuntimeConfig.reducedMotion ? 1 : 1 - Math.exp(-lambda * dt)

            curX += (targetX - curX) * alpha
            curY += (targetY - curY) * alpha
            curH += (targetH - curH) * alpha

            const done =
              Math.abs(targetX - curX) < 0.2 &&
              Math.abs(targetY - curY) < 0.2 &&
              Math.abs(targetH - curH) < 0.2

            if (done) {
              curX = targetX
              curY = targetY
              curH = targetH
              paintCaret()
              rafId = null
              return
            }

            paintCaret()
            rafId = requestAnimationFrame(stepAnimation)
          }

          const isClippedByHorizontalContainer = (
            pos: number,
            coords: { left: number; top: number; bottom: number }
          ): boolean => {
            try {
              const domAt = editorView.domAtPos(pos)
              let cur: HTMLElement | null =
                domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement
              while (cur && cur !== editorView.dom && cur !== hostEl) {
                const style = getComputedStyle(cur)
                if (
                  (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
                  cur.scrollWidth > cur.clientWidth + 1
                ) {
                  const box = cur.getBoundingClientRect()
                  if (coords.left < box.left - 1 || coords.left > box.right + 1) {
                    return true
                  }
                }
                cur = cur.parentElement
              }
            } catch {
              return false
            }
            return false
          }

          const resolveCaretCoords = (pos: number) => {
            let assoc = 1
            try {
              const domSel = window.getSelection()
              if (domSel && domSel.isCollapsed && domSel.rangeCount > 0) {
                const rangeRect = domSel.getRangeAt(0).getBoundingClientRect()
                if (rangeRect.height > 0 && (rangeRect.left !== 0 || rangeRect.top !== 0)) {
                  const cPos = editorView.coordsAtPos(pos, 1)
                  const cNeg = editorView.coordsAtPos(pos, -1)
                  const dPos = Math.abs(cPos.top - rangeRect.top) + Math.abs(cPos.left - rangeRect.left)
                  const dNeg = Math.abs(cNeg.top - rangeRect.top) + Math.abs(cNeg.left - rangeRect.left)
                  if (dNeg < dPos) assoc = -1
                }
              }
            } catch {
              // Ignore DOM selection range issues and default assoc = 1
            }
            return editorView.coordsAtPos(pos, assoc)
          }

          const syncCaretPosition = (forceSnap = false, resetBlink = true) => {
            if (destroyed || editorView.isDestroyed) {
              hideCaret()
              return
            }
            attachCaret()
            applyVisualProps()

            const cfg = smoothCaretRuntimeConfig
            if (!cfg.enabled || composing || !hostEl || editorView.isDestroyed) {
              hideCaret()
              return
            }

            const { selection } = editorView.state
            if (
              !selection.empty ||
              selection instanceof NodeSelection ||
              !isFocusedInsideEditableSurface(editorView)
            ) {
              hideCaret()
              return
            }

            let coords: { left: number; right: number; top: number; bottom: number }
            try {
              coords = resolveCaretCoords(selection.head)
            } catch {
              hideCaret()
              return
            }

            if (isClippedByHorizontalContainer(selection.head, coords)) {
              hideCaret()
              return
            }

            const hostRect = hostEl.getBoundingClientRect()
            const nextX = coords.left - hostRect.left
            const nextY = coords.top - hostRect.top
            const nextH = Math.max(14, Math.min(64, coords.bottom - coords.top || 20))

            if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) {
              hideCaret()
              return
            }

            const dist = Math.hypot(nextX - curX, nextY - curY)
            const dy = Math.abs(nextY - curY)
            // Snap immediately on first focus, reduced motion, IME composing, or far click across paragraphs
            const shouldSnap =
              forceSnap ||
              !hasInitializedPos ||
              !visible ||
              cfg.reducedMotion ||
              composing ||
              dist > 180 ||
              dy > 72

            targetX = nextX
            targetY = nextY
            targetH = nextH

            if (shouldSnap) {
              curX = targetX
              curY = targetY
              curH = targetH
              hasInitializedPos = true
            }

            visible = true
            caretEl.style.opacity = ''
            caretEl.classList.add('is-visible')
            if (resetBlink) {
              pauseBlinkTemporarily()
            }
            paintCaret()

            if (!shouldSnap && rafId === null) {
              lastFrameTime = 0
              rafId = requestAnimationFrame(stepAnimation)
            }
          }

          const scheduleSync = (forceSnap: boolean, resetBlink: boolean) => {
            if (destroyed || editorView.isDestroyed) return
            const id = requestAnimationFrame(() => {
              pendingSyncRafs.delete(id)
              if (destroyed || editorView.isDestroyed) return
              syncCaretPosition(forceSnap, resetBlink)
            })
            pendingSyncRafs.add(id)
          }

          const handleFocus = () => syncCaretPosition(true, true)
          const handleBlur = () => hideCaret()
          const handleCompositionStart = () => {
            composing = true
            syncCaretPosition(true, true)
          }
          const handleCompositionUpdate = () => {
            composing = true
            scheduleSync(true, true)
          }
          const handleCompositionEnd = () => {
            composing = false
            scheduleSync(false, true)
          }
          const handleResizeOrScroll = () => {
            if (visible) syncCaretPosition(true, false)
          }

          const hostObserver =
            typeof ResizeObserver !== 'undefined'
              ? new ResizeObserver(() => {
                  if (visible) syncCaretPosition(true, false)
                })
              : null
          if (hostEl && hostObserver) {
            hostObserver.observe(hostEl)
          }

          editorView.dom.addEventListener('focus', handleFocus)
          editorView.dom.addEventListener('blur', handleBlur)
          editorView.dom.addEventListener('compositionstart', handleCompositionStart)
          editorView.dom.addEventListener('compositionupdate', handleCompositionUpdate)
          editorView.dom.addEventListener('compositionend', handleCompositionEnd)
          window.addEventListener('resize', handleResizeOrScroll)
          window.addEventListener('scroll', handleResizeOrScroll, true)

          applyVisualProps()

          return {
            update(view, prevState) {
              const selectionChanged = !prevState.selection.eq(view.state.selection)
              const docChanged = !prevState.doc.eq(view.state.doc)
              scheduleSync(false, selectionChanged || docChanged)
            },
            destroy() {
              destroyed = true
              if (rafId !== null) cancelAnimationFrame(rafId)
              for (const id of pendingSyncRafs) cancelAnimationFrame(id)
              pendingSyncRafs.clear()
              if (blinkTimeout !== null) window.clearTimeout(blinkTimeout)
              hostObserver?.disconnect()
              editorView.dom.classList.remove('nb-smooth-caret-active')
              editorView.dom.removeEventListener('focus', handleFocus)
              editorView.dom.removeEventListener('blur', handleBlur)
              editorView.dom.removeEventListener('compositionstart', handleCompositionStart)
              editorView.dom.removeEventListener('compositionupdate', handleCompositionUpdate)
              editorView.dom.removeEventListener('compositionend', handleCompositionEnd)
              window.removeEventListener('resize', handleResizeOrScroll)
              window.removeEventListener('scroll', handleResizeOrScroll, true)
              caretEl.remove()
            },
          }
        },
      }),
    ]
  },
})
