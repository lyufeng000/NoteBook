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
    const blockId = findEnclosingBlockId(doc, pos)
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

      const currentIdxInBlock = matchCountByBlock.get(blockId) ?? 0
      matchCountByBlock.set(blockId, currentIdxInBlock + 1)

      const isActive =
        activeMatch !== null &&
        activeMatch.block_id === blockId &&
        activeMatch.match_index_in_block === currentIdxInBlock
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

function findEnclosingBlockId(doc: ProseMirrorNode, pos: number): string {
  const direct = doc.nodeAt(pos)
  if (typeof direct?.attrs?.blockId === 'string' && direct.attrs.blockId) {
    return direct.attrs.blockId
  }
  const $pos = doc.resolve(pos)
  for (let d = $pos.depth; d >= 0; d--) {
    const n = $pos.node(d)
    if (typeof n.attrs?.blockId === 'string' && n.attrs.blockId) {
      return n.attrs.blockId
    }
  }
  return ''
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
