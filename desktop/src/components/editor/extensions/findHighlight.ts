import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { PageFindMatch } from '@/lib/types'

export interface FindHighlightState {
  query: string
  activeMatch: PageFindMatch | null
  flashBlockId: string | null
  decorations: DecorationSet
}

export const findHighlightPluginKey = new PluginKey<FindHighlightState>('nbFindHighlight')

export function setFindHighlightState(
  view: EditorView | null | undefined,
  params: { query?: string; activeMatch?: PageFindMatch | null; flashBlockId?: string | null }
) {
  if (!view || view.isDestroyed) return
  view.dispatch(view.state.tr.setMeta(findHighlightPluginKey, params))
}

type UnitMapEntry =
  | { kind: 'text'; docStart: number; docEnd: number }
  | { kind: 'math'; nodePos: number; nodeEnd: number }

function appendLoweredUnits(
  raw: string,
  makeEntry: (rawUtf16Offset: number, rawUtf16Len: number) => UnitMapEntry,
  unitMap: UnitMapEntry[]
): string {
  let out = ''
  for (let i = 0; i < raw.length; ) {
    const cp = raw.codePointAt(i)!
    const rawLen = cp > 0xffff ? 2 : 1
    const lowered = raw.slice(i, i + rawLen).toLowerCase()
    const entry = makeEntry(i, rawLen)
    for (let k = 0; k < lowered.length; k++) {
      unitMap.push(entry)
    }
    out += lowered
    i += rawLen
  }
  return out
}

function buildFindDecorations(
  doc: ProseMirrorNode,
  query: string,
  activeMatch: PageFindMatch | null,
  flashBlockId: string | null
): DecorationSet {
  const qLower = query.toLowerCase()
  const decos: Decoration[] = []

  // Flash block highlight (e.g. TOC jump)
  if (flashBlockId) {
    doc.descendants((node, pos) => {
      if (node.attrs?.blockId === flashBlockId) {
        decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'nb-block-flash' }))
        return false
      }
      return true
    })
  }

  if (!qLower && !activeMatch) {
    return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty
  }

  // Highlight active block frame (helpful especially for atomic blocks like mathBlock / htmlEmbed)
  if (activeMatch?.block_id) {
    doc.descendants((node, pos) => {
      if (node.attrs?.blockId === activeMatch.block_id) {
        decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'nb-find-block-active' }))
        return false
      }
      return true
    })
  }

  if (!qLower) {
    return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty
  }

  // Walk every block and decorate inline text + inlineMath matches in exact document order
  const matchCountByBlock = new Map<string, number>()

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    const ownerIds = collectEnclosingBlockIds(doc, pos)
    let lowerText = ''
    const unitMap: UnitMapEntry[] = []

    node.forEach((child, offset) => {
      const childPos = pos + 1 + offset
      if (child.isText && child.text) {
        lowerText += appendLoweredUnits(
          child.text,
          (rawOffset, rawLen) => ({
            kind: 'text',
            docStart: childPos + rawOffset,
            docEnd: childPos + rawOffset + rawLen,
          }),
          unitMap
        )
      } else if (child.type.name === 'inlineMath') {
        const latex = String(child.attrs.latex ?? '')
        const nodeEnd = childPos + child.nodeSize
        lowerText += appendLoweredUnits(
          latex,
          () => ({
            kind: 'math',
            nodePos: childPos,
            nodeEnd,
          }),
          unitMap
        )
      } else {
        lowerText += '\ufffc'
        unitMap.push({ kind: 'text', docStart: childPos, docEnd: childPos + child.nodeSize })
      }
    })

    let fromIdx = 0
    while (fromIdx < lowerText.length) {
      const hit = lowerText.indexOf(qLower, fromIdx)
      if (hit === -1) break
      const startMeta = unitMap[hit]
      const endMeta = unitMap[hit + qLower.length - 1]
      if (!startMeta || !endMeta) break

      let isActive = false
      for (const ownerId of ownerIds) {
        const currentIdxInOwner = matchCountByBlock.get(ownerId) ?? 0
        matchCountByBlock.set(ownerId, currentIdxInOwner + 1)
        if (
          activeMatch !== null &&
          activeMatch.block_id === ownerId &&
          activeMatch.match_index_in_block === currentIdxInOwner
        ) {
          isActive = true
        }
      }
      const cls = isActive ? 'nb-find-match nb-find-match-active' : 'nb-find-match'

      if (
        startMeta.kind === 'math' &&
        endMeta.kind === 'math' &&
        startMeta.nodePos === endMeta.nodePos
      ) {
        decos.push(Decoration.node(startMeta.nodePos, startMeta.nodeEnd, { class: cls }))
      } else {
        const docFrom = startMeta.kind === 'text' ? startMeta.docStart : startMeta.nodePos
        const docTo = endMeta.kind === 'text' ? endMeta.docEnd : endMeta.nodeEnd
        if (docTo > docFrom) {
          decos.push(Decoration.inline(docFrom, docTo, { class: cls }))
        }
      }
      fromIdx = hit + Math.max(1, qLower.length)
    }

    return false
  })

  return DecorationSet.create(doc, decos)
}

/**
 * Collect all enclosing block IDs from innermost textblock outward up to (but not crossing)
 * `toggleBody`, so matches inside `bulletList`, `orderedList`, `table`, `blockquote`, and
 * `callout` match both their container block ID (how SQLite persists lists/tables/first-para)
 * and their own block ID (how SQLite persists child paragraphs).
 */
function collectEnclosingBlockIds(doc: ProseMirrorNode, pos: number): string[] {
  const ids: string[] = []
  const pushUnique = (id: unknown) => {
    if (typeof id === 'string' && id && !ids.includes(id)) {
      ids.push(id)
    }
  }
  const direct = doc.nodeAt(pos)
  if (direct) {
    pushUnique(direct.attrs?.blockId)
  }
  const $pos = doc.resolve(pos)
  for (let d = $pos.depth; d >= 1; d--) {
    const n = $pos.node(d)
    if (n.type.name === 'toggleBody') {
      break
    }
    pushUnique(n.attrs?.blockId)
  }
  return ids
}

export const FindHighlightExtension = Extension.create({
  name: 'findHighlight',

  addProseMirrorPlugins() {
    return [
      new Plugin<FindHighlightState>({
        key: findHighlightPluginKey,
        state: {
          init(): FindHighlightState {
            return {
              query: '',
              activeMatch: null,
              flashBlockId: null,
              decorations: DecorationSet.empty,
            }
          },
          apply(tr, prev): FindHighlightState {
            const meta = tr.getMeta(findHighlightPluginKey) as
              | { query?: string; activeMatch?: PageFindMatch | null; flashBlockId?: string | null }
              | undefined
            if (!meta && !tr.docChanged) {
              return prev
            }
            const nextQuery = meta?.query !== undefined ? meta.query : prev.query
            const nextMatch = meta?.activeMatch !== undefined ? meta.activeMatch : prev.activeMatch
            const nextFlash = meta?.flashBlockId !== undefined ? meta.flashBlockId : prev.flashBlockId
            if (!meta && tr.docChanged && !nextQuery && !nextMatch && !nextFlash) {
              return prev
            }
            return {
              query: nextQuery,
              activeMatch: nextMatch,
              flashBlockId: nextFlash,
              decorations: buildFindDecorations(tr.doc, nextQuery, nextMatch, nextFlash),
            }
          },
        },
        props: {
          decorations(state) {
            return findHighlightPluginKey.getState(state)?.decorations ?? DecorationSet.empty
          },
        },
      }),
    ]
  },
})
