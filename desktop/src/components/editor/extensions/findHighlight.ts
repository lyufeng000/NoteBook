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

function buildFindDecorations(
  doc: ProseMirrorNode,
  query: string,
  activeMatch: PageFindMatch | null,
  flashBlockId: string | null
): DecorationSet {
  const trimmed = query.trim()
  const qLower = trimmed.toLowerCase()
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

  // Walk every block and decorate inline text matches
  const matchCountByBlock = new Map<string, number>()

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    const blockId = findEnclosingBlockId(doc, pos)
    // Collect continuous text runs with doc position mapping
    let fullText = ''
    const posMap: number[] = []
    node.forEach((child, offset) => {
      const childPos = pos + 1 + offset
      if (child.isText && child.text) {
        for (let i = 0; i < child.text.length; i++) {
          fullText += child.text[i]
          posMap.push(childPos + i)
        }
      } else {
        // Atomic inline node (e.g., inlineMath): pad 1 char so indices stay aligned
        fullText += '\ufffc'
        posMap.push(childPos)
      }
    })

    const lower = fullText.toLowerCase()
    let fromIdx = 0
    while (fromIdx < lower.length) {
      const hit = lower.indexOf(qLower, fromIdx)
      if (hit === -1) break
      const docFrom = posMap[hit]
      const docTo = posMap[hit + qLower.length - 1] + 1
      const currentIdxInBlock = matchCountByBlock.get(blockId) ?? 0
      matchCountByBlock.set(blockId, currentIdxInBlock + 1)

      const isActive =
        activeMatch !== null &&
        activeMatch.block_id === blockId &&
        activeMatch.match_index_in_block === currentIdxInBlock

      decos.push(
        Decoration.inline(docFrom, docTo, {
          class: isActive ? 'nb-find-match nb-find-match-active' : 'nb-find-match',
        })
      )
      fromIdx = hit + Math.max(1, qLower.length)
    }

    // Also match inlineMath latex inside textblocks
    node.forEach((child, offset) => {
      if (child.type.name === 'inlineMath') {
        const latex = String(child.attrs.latex ?? '').toLowerCase()
        if (latex.includes(qLower)) {
          const childPos = pos + 1 + offset
          const isActive = activeMatch !== null && activeMatch.block_id === blockId
          decos.push(
            Decoration.node(childPos, childPos + child.nodeSize, {
              class: isActive ? 'nb-find-match nb-find-match-active' : 'nb-find-match',
            })
          )
        }
      }
    })

    return false
  })

  return DecorationSet.create(doc, decos)
}

function findEnclosingBlockId(doc: ProseMirrorNode, pos: number): string {
  const $pos = doc.resolve(pos)
  for (let d = $pos.depth; d >= 0; d--) {
    const n = $pos.node(d)
    if (typeof n.attrs?.blockId === 'string' && n.attrs.blockId) {
      return n.attrs.blockId
    }
  }
  const direct = doc.nodeAt(pos)
  if (typeof direct?.attrs?.blockId === 'string') return direct.attrs.blockId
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
