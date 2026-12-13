import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { generateShortId } from '@/lib/utils'

const BLOCK_NODE_TYPES = [
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'blockquote',
  'horizontalRule',
  'table',
  'codeBlock',
  'toggleHeading',
  'toggleBlock',
  'callout',
  'mathBlock',
  'imageBlock',
  'subpageLink',
  'tocBlock',
  'htmlEmbed',
]

const BLOCK_NODE_SET = new Set(BLOCK_NODE_TYPES)
const blockIdPluginKey = new PluginKey('nbBlockId')

/**
 * Adds a persistent `blockId` attribute (`data-block-id`) to every block-level node
 * and guarantees uniqueness across splits, copies, and pastes.
 */
export const BlockIdExtension = Extension.create({
  name: 'blockId',

  addGlobalAttributes() {
    return [
      {
        types: BLOCK_NODE_TYPES,
        attributes: {
          blockId: {
            default: null,
            parseHTML: (element) => element.getAttribute('data-block-id') || null,
            renderHTML: (attributes) => {
              if (!attributes.blockId) return {}
              return { 'data-block-id': attributes.blockId }
            },
          },
        },
      },
    ]
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: blockIdPluginKey,
        appendTransaction(transactions, _oldState, newState) {
          const docChanged = transactions.some((tr) => tr.docChanged)
          if (!docChanged) return null

          const seen = new Set<string>()
          const tr = newState.tr
          let modified = false

          newState.doc.descendants((node, pos) => {
            if (!BLOCK_NODE_SET.has(node.type.name)) return true
            const currentId = typeof node.attrs.blockId === 'string' ? node.attrs.blockId : ''
            if (!currentId || seen.has(currentId)) {
              let nextId = generateShortId('blk')
              while (seen.has(nextId)) {
                nextId = generateShortId('blk')
              }
              seen.add(nextId)
              tr.setNodeMarkup(pos, undefined, {
                ...node.attrs,
                blockId: nextId,
              })
              modified = true
            } else {
              seen.add(currentId)
            }
            return true
          })

          if (!modified) return null
          tr.setMeta('addToHistory', false)
          return tr
        },
      }),
    ]
  },
})
